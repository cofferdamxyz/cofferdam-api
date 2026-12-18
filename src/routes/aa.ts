// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * /v1/aa routes — the ERC-4337 UserOperation relay (decision 0012).
 *
 *   POST /v1/aa/user-operation
 *     Body: `{ entryPoint?, userOp }` — a `PackedUserOperation` signed by the
 *     account's passkey (bigints as decimal strings, bytes as hex; see
 *     `@cofferdam/sdk` `serializeUserOperation`). The Worker checks the policy
 *     in `services/userOp.ts` (one listed account generation's EntryPoint,
 *     paymaster and factory, workspace decision 0114; gas and fee caps),
 *     refuses `initCode` on a sender that already has code (v0.9 would ignore
 *     it; the relay keeps one meaning: `initCode` deploys),
 *     simulates `handleOps` from the relayer so a failing op costs nothing,
 *     then runs the execution pre-flight: the same `handleOps` through
 *     `eth_simulateV1`, whose logs say whether the op's own call succeeded
 *     (the EntryPoint catches a revert inside `account.execute`, so the
 *     first simulation passes a bind the registry will refuse; decision 0080,
 *     `services/userOpOutcome.ts`). It then submits with
 *     `RELAYER_PRIVATE_KEY`, waits up to `RECEIPT_WAIT_MS` for the receipt,
 *     reads the op's `UserOperationEvent`, and answers
 *       202 { ok: true, txHash, entryPoint, receipt: 'success' | 'pending' | 'unknown' }
 *     `pending` when the receipt has not come in time, `unknown` when
 *     `handleOps` itself reverted (the op may have run in an earlier send):
 *     the client still waits for the receipt and checks the op's own success. A not-yet-deployed account's
 *     first op carries `initCode`, so this is also how accounts get deployed:
 *     no app ever holds a funded key.
 *
 *     Errors: 400 bad_user_op | bad_entry_point | paymaster_* | factory_not_ours
 *     | init_code_on_deployed
 *     | gas_limit_exceeded | fee_too_high | prefund_too_high | simulation_failed
 *     (with the EntryPoint's AAxx reason) | execution_reverted (with the
 *     revert's error name; nothing sent), 422 user_op_reverted (mined, and the
 *     op's call reverted; with `txHash` and the error name), 429 rate_limited
 *     (the relay's limits, or the node refused every send as rate-limited:
 *     nothing was sent), 403 not_test_account (the mainnet test lane) |
 *     relay_refused (every send refused with nothing taken: CDP's policy, or the
 *     node's answer when the gas estimate passed), 503 relayer_not_configured | preflight_unavailable
 *     (the node cannot run `eth_simulateV1`), 502 relay_failed (the send may
 *     have reached the node).
 *
 *   The op is self-authenticating (the EntryPoint verifies the passkey
 *   signature), so there is no session gate; the paymaster's deposit is what
 *   the policy and the rate limits protect. Limits, in order: a global brake,
 *   a generous per-IP ceiling, then the per-sender bucket, counted only once
 *   policy and the simulation pass, so knowing an address is not enough to
 *   lock its owner out. The relayer
 *   EOA's nonce is read per request (`pending`), which is fine at this volume;
 *   serialise it through a Durable Object before real traffic. The signed
 *   transaction is sent with one retry (`services/relaySend.ts`): the same
 *   bytes again on a transient node error, a fresh nonce on a nonce or fee
 *   clash; every refused attempt and every failed simulation is logged.
 */

import { Hono } from 'hono';
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  encodeFunctionData,
  getAddress,
  isAddress,
  type Address,
  type Chain,
  type Hex,
} from 'viem';
import { base, baseSepolia } from 'viem/chains';

import { getBaseClient, getBaseSepoliaClient, type ChainClient } from '../chain/client.js';
import { DEFAULT_BASE_SEPOLIA_RPC_URL, chainRpcUrl } from '../chain/chains.js';
import { BASE_MAINNET_CHAIN_ID, BASE_SEPOLIA_CHAIN_ID, SEPOLIA_DEPLOYMENTS } from '../chain/deployments.js';
import { SEPOLIA_GENERATIONS } from '../chain/generations.js';
import type { Env } from '../env.js';
import {
  DEFAULT_USER_OP_POLICY,
  ENTRY_POINT_ABI,
  ENTRY_POINT_V07,
  ENTRY_POINT_V09,
  UserOpRequestError,
  checkUserOperationsPolicy,
  parseUserOperationsBody,
  type PackedUserOperationWire,
  type UserOpPolicy,
} from '../services/userOp.js';
import { identityLogLine } from '../services/identityLog.js';
import { FIXTURE_ONE_TIME_FACTORY } from '../services/handles/stealth.js';
import { hotSigner, keySpec, signerMissing, signerSpecOf, type SignerSpec } from '../services/hotSigner.js';
import { keyBudgetOf, receiptGasWei } from '../services/keyBudgetStore.js';
import { SendRefusedError } from '../services/relaySend.js';
import {
  GAS_PRICE_ORACLE,
  GAS_PRICE_ORACLE_ABI,
  IDENTITY_REGISTRY_CHECK_ABI,
  checkTestRelayPolicy,
  effectiveGasPrice,
  registryCheckCall,
  requiredPreVerificationGas,
  testRelayConfig,
  unsignedHandleOpsTx,
  type TestRelayConfig,
} from '../services/testRelay.js';
import { unpackGasFees } from '../services/userOp.js';
import { opOutcome, revertName, type OutcomeLog } from '../services/userOpOutcome.js';

export class UserOpSubmitError extends Error {
  constructor(
    readonly code:
      | 'simulation_failed'
      | 'init_code_on_deployed'
      | 'execution_reverted'
      | 'identity_check_failed'
      | 'fee_too_low'
      | 'pre_verification_gas_too_low'
      | 'preflight_unavailable'
      | 'relay_failed'
      | 'relay_refused'
      | 'rate_limited'
      | 'budget_exhausted'
      | 'user_op_reverted',
    message: string,
    /** The mined transaction, for `user_op_reverted`. */
    readonly txHash?: Hex,
  ) {
    super(message);
    this.name = 'UserOpSubmitError';
  }
}

/**
 * A sent op: its transaction, and what its receipt showed in time: the op's
 * own success, no receipt yet (`pending`), or a `handleOps` that reverted
 * (`unknown`: the op did not run in this transaction, but a resend after a
 * nonce clash means it may have run in the first one).
 */
export interface RelayOutcome {
  txHash: Hex;
  receipt: 'success' | 'pending' | 'unknown';
}

export interface AaRouteDeps {
  policy: UserOpPolicy;
  /**
   * Simulate, pre-flight and submit `handleOps([op], relayer)`; resolves with
   * the tx hash and what the receipt showed. `admit` must be awaited once the
   * simulation and the pre-flight pass and before the send; it throws
   * `rate_limited` to refuse. A reverted op throws `user_op_reverted`.
   */
  submit: (
    env: Env,
    op: PackedUserOperationWire,
    admit: () => Promise<void>,
    lane: RelayLane,
    defer?: (work: Promise<unknown>) => void,
  ) => Promise<RelayOutcome>;
  /** Optional multi-op batch submitter for `userOps[]` (1..MAX_BUNDLE_OPS in one `EntryPoint.handleOps`). */
  submitBatch?: (
    env: Env,
    ops: readonly PackedUserOperationWire[],
    admit: () => Promise<void>,
    lane: RelayLane,
    defer?: (work: Promise<unknown>) => void,
  ) => Promise<RelayOutcome>;
}

/**
 * Where an op is relayed. Base Sepolia's lane is the relay as it always was;
 * the Base mainnet test lane (decision 0080, M2) adds the registry's `check`
 * pre-flight and makes the op pay the L1 data fee.
 */
export interface RelayLane {
  readonly chainId: typeof BASE_SEPOLIA_CHAIN_ID | typeof BASE_MAINNET_CHAIN_ID;
  /** The EntryPoint of the op's generation: simulated, sent to and read from (workspace decision 0114). */
  readonly entryPoint: Address;
  readonly rpcUrl: string;
  /** Who signs and sends `handleOps`: a raw key or a CDP account (`services/hotSigner.ts`). */
  readonly signer: SignerSpec;
  /** The identity registry whose `check` view pre-flights a bind, relink or rebind (none on Sepolia). */
  readonly identityRegistry?: Address;
  /** The op repays the L1 data fee through `preVerificationGas`, and the relayer signs at the op's own price. */
  readonly opPaysL1?: boolean;
}

/**
 * Base Sepolia's lane: `BASE_SEPOLIA_RPC_URL` and the relayer `RELAYER_SIGNER`
 * picks (`RELAYER_PRIVATE_KEY` by default, a CDP account under `cdp`), nothing
 * added. Null while that signer is not configured.
 */
export function sepoliaLane(env: Env, entryPoint: Address = SEPOLIA_GENERATIONS[0]!.entryPoint): RelayLane | null {
  const signer = signerSpecOf(env, 'relayer');
  if (!signer) return null;
  return {
    chainId: BASE_SEPOLIA_CHAIN_ID,
    entryPoint,
    rpcUrl: env.BASE_SEPOLIA_RPC_URL ?? DEFAULT_BASE_SEPOLIA_RPC_URL,
    signer,
  };
}

/** The Base mainnet test lane, or null while the key or the mainnet switch is off. */
export function testLane(env: Env, config: TestRelayConfig): RelayLane | null {
  const rpcUrl = chainRpcUrl(env, BASE_MAINNET_CHAIN_ID);
  // The M2 test lane keeps its own raw key: it ends with M2 and never moves to CDP.
  const signer = keySpec(env.RELAYER_MAINNET_TEST_PRIVATE_KEY);
  if (!rpcUrl || !signer) return null;
  return {
    chainId: BASE_MAINNET_CHAIN_ID,
    // The test generation zkp-test-1 pins v0.7 (testRelay.ts).
    entryPoint: ENTRY_POINT_V07,
    rpcUrl,
    signer,
    identityRegistry: config.registry,
    opPaysL1: true,
  };
}

/** How long the relay waits for the receipt before answering `pending` (Base mines every 2 s; iOS gives up at 60 s). */
export const RECEIPT_WAIT_MS = 20_000;

/** How long a late receipt is waited for after the answer, for the budget (waitUntil allows 30 s). */
const LATE_RECEIPT_WAIT_MS = 25_000;

/** Polling budget (2 s), independent of Base's 200 ms block time. */
const RECEIPT_POLL_MS = 2_000;

const GLOBAL_KEY = 'aa:global';
/** The mainnet test lane's own brake, counted with its per-sender bucket once the gate passes. */
const TEST_GLOBAL_KEY = 'aa-test:global';

/**
 * The chain the body names (`chainId`, Base Sepolia when absent, so every op
 * the SDK sends today keeps its path), or null when it is not a positive
 * safe integer.
 */
export function relayChainId(body: unknown): number | null {
  const raw = body && typeof body === 'object' ? (body as Record<string, unknown>).chainId : undefined;
  if (raw === undefined) return BASE_SEPOLIA_CHAIN_ID;
  const n = typeof raw === 'string' && /^\d{1,16}$/.test(raw) ? Number(raw) : raw;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    const { success } = await rl.limit({ key });
    return !success;
  } catch {
    return false;
  }
}

/**
 * An EntryPoint error as the relay reports it: `FailedOp: AA23 reverted`, and
 * for `FailedOpWithRevert(opIndex, reason, inner)` the account's or the
 * factory's own revert after it, by name only (`revertName`: the registries'
 * errors carry the passport's identifier), so `AA23 reverted` says why.
 */
function entryPointFailure(name: string, args: readonly unknown[] | undefined): string {
  if (!args || args.length < 2) return name;
  const head = `${name}: ${String(args[1])}`;
  return name === 'FailedOpWithRevert' && typeof args[2] === 'string' ? `${head} (${revertName(args[2] as Hex)})` : head;
}

/** The EntryPoint's `FailedOp(opIndex, reason)` reason, if the revert decodes. */
function revertReason(err: unknown): string {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const args = revert.data?.args as readonly unknown[] | undefined;
      const name = revert.data?.errorName ?? revert.reason ?? 'revert';
      return entryPointFailure(name, args);
    }
    return err.shortMessage;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * One structured log line per refused relay step. The relay is an identity
 * route (a bind is an op of the account's own), so the line follows the
 * identity log policy (`services/identityLog.ts`): the sender and nonce, a
 * reason by name, never the op's call data, init code or signature. Until
 * 2026-10-30 the bigint nonce made it throw, so every refused send answered
 * `relay_failed` "Do not know how to serialize a BigInt" in place of the
 * node's error, and a failed simulation lost its `simulation_failed`.
 */
function logRelay(event: string, op: PackedUserOperationWire, fields: Record<string, unknown>): void {
  console.warn(identityLogLine({ event, sender: op.sender, nonce: op.nonce, ...fields }));
}

/** A node that cannot run `eth_simulateV1`: JSON-RPC's method-not-found, or the method named as missing. */
function simulateUnsupported(err: unknown): boolean {
  const text = err instanceof BaseError ? `${err.shortMessage} ${err.details}` : String(err);
  return /-32601|method not found|eth_simulateV1[^]*(does not exist|not available|not supported|unsupported)/i.test(text);
}

/** `handleOps`' own revert in the pre-flight, decoded as the simulation decodes it (`FailedOp: AAxx …`). */
function handleOpsRevert(data: Hex | undefined, err: unknown): string {
  if (data && data !== '0x') {
    try {
      const decoded = decodeErrorResult({ abi: ENTRY_POINT_ABI, data });
      return entryPointFailure(decoded.errorName, decoded.args as readonly unknown[] | undefined);
    } catch {
      // not an EntryPoint error: fall through to the node's message
    }
  }
  return revertReason(err);
}

/**
 * The execution pre-flight: `handleOps([op])` again through `eth_simulateV1`,
 * whose logs carry the op's `UserOperationEvent`. A revert inside the op's own
 * call throws `execution_reverted` with the error's name; a node that cannot
 * simulate throws `preflight_unavailable`. Fails closed: the relay sends
 * nothing it could not pre-flight.
 */
async function preflightExecution(
  client: Pick<ChainClient, 'simulateBlocks'>,
  from: Hex,
  data: Hex,
  ops: readonly PackedUserOperationWire[],
  entryPoint: Address,
): Promise<void> {
  const lead = ops[0]!;
  let call;
  try {
    const [block] = await client.simulateBlocks({
      blocks: [{ calls: [{ account: from, to: entryPoint, data }] }],
    });
    call = block?.calls[0];
  } catch (err) {
    const reason = simulateUnsupported(err) ? 'eth_simulateV1 unsupported' : revertReason(err);
    logRelay('aa_preflight_unavailable', lead, { reason });
    throw new UserOpSubmitError('preflight_unavailable', reason);
  }
  if (!call) {
    logRelay('aa_preflight_unavailable', lead, { reason: 'no call result' });
    throw new UserOpSubmitError('preflight_unavailable', 'no call result');
  }
  if (call.status !== 'success') {
    // `handleOps` itself reverted here although `eth_call` passed: a state
    // change between the two reads. Nothing is sent.
    const reason = handleOpsRevert(call.data, call.error);
    logRelay('aa_simulation_failed', lead, { reason, preflight: true });
    throw new UserOpSubmitError('simulation_failed', reason);
  }
  const logs = (call.logs ?? []) as OutcomeLog[];
  for (const op of ops) {
    const outcome = opOutcome(logs, entryPoint, op.sender, op.nonce);
    if (outcome.status === 'success') continue;
    const reason = outcome.status === 'reverted' ? outcome.reason : 'not_executed';
    logRelay('aa_execution_reverted', op, { reason });
    throw new UserOpSubmitError('execution_reverted', reason);
  }
}

/** The revert data of a failed `eth_call`, if the node returned any. */
function revertData(err: unknown): Hex | undefined {
  if (!(err instanceof BaseError)) return undefined;
  const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
  return revert instanceof ContractFunctionRevertedError ? revert.raw : undefined;
}

/**
 * The registry's own pre-flight (`CofferdamIdentityRegistry.check`, base-contracts
 * PR #21) for an op that binds, relinks or rebinds: the same checks the call
 * will run, with no simulation of the account. A refusal answers
 * `identity_check_failed` with the error's name; the identifier `check`
 * returns, or carries in its errors, is never read, logged or answered.
 */
async function registryPreflight(client: Pick<ChainClient, 'readContract'>, registry: Address, op: PackedUserOperationWire): Promise<void> {
  const call = registryCheckCall(op.callData, registry);
  if (!call) return;
  try {
    await client.readContract({
      address: registry,
      abi: IDENTITY_REGISTRY_CHECK_ABI,
      functionName: 'check',
      args: [call.action, op.sender, call.adapter, call.evidence],
    });
  } catch (err) {
    const data = revertData(err);
    if (data !== undefined || (err instanceof BaseError && err.walk((e) => e instanceof ContractFunctionRevertedError))) {
      const reason = revertName(data);
      logRelay('aa_identity_check_failed', op, { reason });
      throw new UserOpSubmitError('identity_check_failed', reason);
    }
    const reason = revertReason(err);
    logRelay('aa_preflight_unavailable', op, { reason });
    throw new UserOpSubmitError('preflight_unavailable', reason);
  }
}

/**
 * The mainnet test lane's fee check: the op's price must reach the base fee
 * (the relayer signs at that price, so the EntryPoint repays it at what it
 * pays), and its `preVerificationGas` must repay the L1 data fee the
 * relayer's transaction pays (`requiredPreVerificationGas`). An op the SDK
 * builds with `preVerificationGas: 'l1-fee'` clears it; one sent with the
 * default 0 meets `pre_verification_gas_too_low`, whose message names the
 * least value.
 */
async function l1FeePreflight(client: Pick<ChainClient, 'getBlock' | 'readContract'>, op: PackedUserOperationWire, data: Hex): Promise<void> {
  let baseFee: bigint;
  let l1Fee: bigint;
  try {
    const [block, fee] = await Promise.all([
      client.getBlock({ blockTag: 'latest' }),
      client.readContract({ address: GAS_PRICE_ORACLE, abi: GAS_PRICE_ORACLE_ABI, functionName: 'getL1Fee', args: [unsignedHandleOpsTx(data, op)] }),
    ]);
    baseFee = block.baseFeePerGas ?? 0n;
    l1Fee = fee;
  } catch (err) {
    const reason = revertReason(err);
    logRelay('aa_preflight_unavailable', op, { reason, step: 'l1_fee' });
    throw new UserOpSubmitError('preflight_unavailable', reason);
  }
  const { maxFeePerGas } = unpackGasFees(op.gasFees);
  if (maxFeePerGas < baseFee) {
    logRelay('aa_fee_refused', op, { code: 'fee_too_low' });
    throw new UserOpSubmitError('fee_too_low', `maxFeePerGas must be at least the base fee, ${baseFee}`);
  }
  const required = requiredPreVerificationGas(l1Fee, effectiveGasPrice(op, baseFee), data);
  if (required === null || op.preVerificationGas < required) {
    logRelay('aa_fee_refused', op, { code: 'pre_verification_gas_too_low' });
    throw new UserOpSubmitError(
      'pre_verification_gas_too_low',
      required === null ? 'the op pays nothing at this price' : `preVerificationGas must be at least ${required} to repay the L1 data fee`,
    );
  }
}

/**
 * Pre-flight from the relayer, admit, submit (signed once, one retry), then read
 * the op's own outcome. In order: the registry's `check` (a lane with an
 * identity registry), the `handleOps` simulation, the L1 fee (a lane where the
 * op pays it), the execution pre-flight, the per-sender bucket, the send and
 * the receipt.
 */
export async function submitUserOperation(
  env: Env,
  op: PackedUserOperationWire,
  admit: () => Promise<void> = async () => {},
  receiptWaitMs: number = RECEIPT_WAIT_MS,
  lane: RelayLane | null = sepoliaLane(env),
  /** Work that may outlive the answer (`ExecutionContext.waitUntil`): a late receipt's gas for the budget. */
  defer: (work: Promise<unknown>) => void = () => {},
): Promise<RelayOutcome> {
  return submitUserOperations(env, [op], admit, receiptWaitMs, lane, defer);
}

/**
 * Atomic multi-op submission: pre-flights every op in `ops`, admits, submits
 * one `EntryPoint.handleOps(ops, relayer)` transaction, and verifies every
 * op's `UserOperationEvent` in the receipt.
 */
export async function submitUserOperations(
  env: Env,
  ops: readonly PackedUserOperationWire[],
  admit: () => Promise<void> = async () => {},
  receiptWaitMs: number = RECEIPT_WAIT_MS,
  lane: RelayLane | null = sepoliaLane(env),
  defer: (work: Promise<unknown>) => void = () => {},
): Promise<RelayOutcome> {
  const lead = ops[0]!;
  // Nothing was sent: the same answer the route gives for a relayer that is not configured.
  if (!lane) throw new UserOpSubmitError('preflight_unavailable', signerMissing(env, 'relayer'));
  const { rpcUrl } = lane;
  const publicClient: ChainClient =
    lane.chainId === BASE_SEPOLIA_CHAIN_ID ? (getBaseSepoliaClient(rpcUrl) as unknown as ChainClient) : getBaseClient(rpcUrl);
  const chain: Chain = lane.chainId === BASE_SEPOLIA_CHAIN_ID ? baseSepolia : base;
  const relayer = hotSigner(lane.signer, {
    chain,
    rpcUrl,
    sendRaw: (raw) => publicClient.sendRawTransaction({ serializedTransaction: raw }),
  });
  if (lane.identityRegistry) {
    for (const op of ops) await registryPreflight(publicClient, lane.identityRegistry, op);
  }
  // `initCode` deploys and nothing else: EntryPoint v0.9 ignores it on a sender
  // that has code (decision 0114 rule 5), and the test lane relaxes its policy
  // for a deployment, so an existing account never sends one.
  const deployingSenders = new Set<string>();
  for (const op of ops) {
    if (op.initCode === '0x') continue;
    const key = op.sender.toLowerCase();
    if (deployingSenders.has(key)) {
      logRelay('aa_init_code_on_deployed', op, {});
      throw new UserOpSubmitError('init_code_on_deployed', 'duplicate initCode for the same sender in one bundle');
    }
    deployingSenders.add(key);
    let code: Hex | undefined;
    try {
      code = await publicClient.getCode({ address: op.sender });
    } catch (err) {
      const reason = revertReason(err);
      logRelay('aa_preflight_unavailable', op, { reason, step: 'getCode' });
      throw new UserOpSubmitError('preflight_unavailable', reason);
    }
    if (code && code !== '0x') {
      logRelay('aa_init_code_on_deployed', op, {});
      throw new UserOpSubmitError('init_code_on_deployed', 'the sender is deployed: send the op without initCode');
    }
  }
  let request;
  try {
    ({ request } = await publicClient.simulateContract({
      address: lane.entryPoint,
      abi: ENTRY_POINT_ABI,
      functionName: 'handleOps',
      args: [ops, relayer.address],
      account: relayer.address,
    }));
  } catch (err) {
    const reason = revertReason(err);
    logRelay('aa_simulation_failed', lead, { reason });
    throw new UserOpSubmitError('simulation_failed', reason);
  }
  const data = encodeFunctionData({ abi: request.abi, functionName: request.functionName, args: request.args });
  if (lane.opPaysL1) await l1FeePreflight(publicClient, lead, data);
  await preflightExecution(publicClient, relayer.address, data, ops, lane.entryPoint);
  await admit();
  // The key's daily budget (decision 0090 item 11): refused only at the hard
  // stop, set well above normal use; counted per signer and chain.
  const budget = keyBudgetOf(env, 'relayer', lane.chainId, relayer.address);
  if (!(await budget.admit())) {
    logRelay('aa_budget_stopped', lead, { chainId: lane.chainId });
    throw new UserOpSubmitError('budget_exhausted', "the relayer's daily budget is spent; retry later");
  }
  // The mainnet test lane signs at the op's own price, so the EntryPoint's
  // repayment matches what the relayer's transaction pays for L2 gas.
  const fees = lane.opPaysL1 ? unpackGasFees(lead.gasFees) : null;
  let txHash: Hex;
  try {
    // A raw key signs once and resends the same bytes; a CDP account resends
    // under one idempotency key and never signs a second transaction.
    txHash = await relayer.sendTransaction(
      { to: request.address, data, ...(fees ? { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas } : {}) },
      { onAttemptError: (attempt, cls, reason) => logRelay('aa_send_refused', lead, { attempt, class: cls, reason }) },
    );
  } catch (err) {
    // Refused as rate-limited on every attempt: the node took nothing, so the client may report a plain failure
    // (a 4xx) instead of searching for an op that was never sent (`relay_failed`, 502, may have been sent).
    if (err instanceof SendRefusedError && err.rateLimited) {
      throw new UserOpSubmitError('rate_limited', "Base's node is busy and nothing was sent; retry shortly");
    }
    // Refused for good on every attempt with nothing taken (CDP's policy or another 4xx; a node's "insufficient
    // funds"): a 4xx too, so no client, older SDKs included, waits two minutes for an op that was never sent.
    // The Pixel's first v0.9 deploy of 2026-12-09 stayed on "Deploying" behind a CDP 403 answered as 502.
    if (err instanceof SendRefusedError && err.nothingSent) {
      throw new UserOpSubmitError('relay_refused', `the relayer could not send this op and nothing was sent: ${revertReason(err)}`);
    }
    throw new UserOpSubmitError('relay_failed', revertReason(err));
  }

  // The op's own outcome. A receipt that does not come in time, or a node
  // error reading it, is `pending`: the transaction is out, and the client
  // reads the receipt itself.
  let receipt;
  try {
    receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: receiptWaitMs, pollingInterval: RECEIPT_POLL_MS });
  } catch (err) {
    logRelay('aa_receipt_pending', lead, { txHash, reason: revertReason(err) });
    // The budget still counts its gas: read the receipt once more after the answer, within waitUntil's time.
    defer(
      publicClient
        .waitForTransactionReceipt({ hash: txHash, timeout: LATE_RECEIPT_WAIT_MS, pollingInterval: RECEIPT_POLL_MS })
        .then((late) => budget.spend(txHash, receiptGasWei(late as Parameters<typeof receiptGasWei>[0])))
        .catch(() => {}),
    );
    return { txHash, receipt: 'pending' };
  }
  await budget.spend(txHash, receiptGasWei(receipt as Parameters<typeof receiptGasWei>[0]));
  if (receipt.status !== 'success') {
    // `handleOps` itself reverted: the op did not run in this transaction. A
    // resend after a nonce clash (`relaySend.ts`) may mean it ran in the
    // first, so its fate is not ours to call reverted.
    logRelay('aa_handle_ops_reverted', lead, { txHash });
    return { txHash, receipt: 'unknown' };
  }
  const receiptLogs = receipt.logs as OutcomeLog[];
  for (const op of ops) {
    const outcome = opOutcome(receiptLogs, lane.entryPoint, op.sender, op.nonce);
    if (outcome.status === 'success') continue;
    const reason = outcome.status === 'reverted' ? outcome.reason : 'not_executed';
    logRelay('aa_user_op_reverted', op, { txHash, reason });
    throw new UserOpSubmitError('user_op_reverted', reason, txHash);
  }
  return { txHash, receipt: 'success' };
}

/** The answer's status per submission failure. */
const SUBMIT_STATUS = {
  simulation_failed: 400,
  init_code_on_deployed: 400,
  execution_reverted: 400,
  identity_check_failed: 400,
  fee_too_low: 400,
  pre_verification_gas_too_low: 400,
  user_op_reverted: 422,
  rate_limited: 429,
  relay_failed: 502,
  relay_refused: 403,
  budget_exhausted: 503,
  preflight_unavailable: 503,
} as const satisfies Record<UserOpSubmitError['code'], number>;

export function createAaRoutes(deps: AaRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();

  routes.post('/user-operation', async (c) => {
    if (await overLimit(c.env.AA_RELAY_RL, GLOBAL_KEY)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'the relay is busy; retry shortly' }, 429);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: 'bad_request', message: 'Invalid JSON body' }, 400);
    }
    // The chain the body names: Base Sepolia when it names none. Base mainnet
    // is the test relay (decision 0080, M2), refused unless every switch is
    // on; any other chain is refused. Both before any other limiter.
    const chainId = relayChainId(body);
    const config = chainId === BASE_MAINNET_CHAIN_ID ? testRelayConfig(c.env) : null;
    if (chainId !== BASE_SEPOLIA_CHAIN_ID && !config) {
      return c.json({ ok: false, error: 'chain_unsupported', message: 'the relay serves Base Sepolia, and Base mainnet only as the switched-on test relay' }, 400);
    }
    const ip = c.req.header('cf-connecting-ip');
    if (ip && (await overLimit(c.env.AA_RELAY_IP_RL, `aa-ip:${ip}`))) {
      return c.json({ ok: false, error: 'rate_limited', message: 'too many requests from this network; retry shortly' }, 429);
    }
    let parsed;
    let entryPoint: Address = ENTRY_POINT_V07;
    try {
      parsed = parseUserOperationsBody(body);
      if (config) {
        if (parsed.userOps.length > 1) {
          throw new UserOpRequestError('bad_user_op', 'the mainnet test relay accepts a single userOp only');
        }
        // The test generation zkp-test-1 pins v0.7.
        if (parsed.entryPoint && parsed.entryPoint !== ENTRY_POINT_V07) {
          throw new UserOpRequestError('bad_entry_point', `the mainnet test relay serves EntryPoint v0.7 (${ENTRY_POINT_V07}) only`);
        }
        checkTestRelayPolicy(parsed.userOps[0]!, config);
      } else {
        entryPoint = checkUserOperationsPolicy(
          parsed.userOps,
          policyWithOneTimePaymaster(deps.policy, c.env),
          parsed.entryPoint,
        )[0]!.entryPoint;
      }
    } catch (err) {
      if (err instanceof UserOpRequestError) {
        // On the mainnet test lane, one line per op its policy refuses, by
        // code (the relay's other lines carry the sender and nonce too), so a
        // mismatch with the SDK shows in the logs; a body that does not parse
        // as an op has none. The Sepolia lane logs none, as before, since
        // anyone can post it an op.
        if (parsed && config) logRelay('aa_policy_refused', parsed.userOps[0]!, { chainId, code: err.code });
        return c.json({ ok: false, error: err.code, message: err.message }, err.code === 'not_test_account' ? 403 : 400);
      }
      throw err;
    }
    let lane: RelayLane;
    if (config) {
      const test = testLane(c.env, config);
      if (!test) {
        return c.json({ ok: false, error: 'relayer_not_configured', message: 'RELAYER_MAINNET_TEST_PRIVATE_KEY not set' }, 503);
      }
      lane = test;
    } else {
      const sepolia = sepoliaLane(c.env, entryPoint);
      if (!sepolia) {
        return c.json({ ok: false, error: 'relayer_not_configured', message: signerMissing(c.env, 'relayer') }, 503);
      }
      lane = sepolia;
    }
    try {
      // The per-sender bucket is counted only once policy and the handleOps
      // simulation pass (the EntryPoint has checked the passkey signature):
      // sender addresses are public, so an earlier count lets anyone lock the
      // owner out of the relay.
      // The mainnet test lane counts on its own low binding (falling back to
      // the relay's while it is unbound), its own brake too, after the same
      // gate: only a validly signed op of an allowlisted account spends it,
      // and a client resending one signed op while the first is pending (each
      // copy passes the pre-flight; the later ones revert on chain with AA25 at
      // the relayer's cost) gets a few through a minute, not thirty. The
      // sender's bucket goes first, so an op it refuses spends no other
      // account's share. The relay's own brake, `aa:global`, still runs first
      // on every request, this lane's included.
      const senders = [...new Set(parsed.userOps.map((o) => o.sender.toLowerCase()))];
      const testRl = c.env.AA_TEST_RELAY_RL ?? c.env.AA_RELAY_RL;
      const admit = async () => {
        if (config) {
          const over = (await overLimit(testRl, `aa-test:${senders[0]!}`)) || (await overLimit(testRl, TEST_GLOBAL_KEY));
          if (over) throw new UserOpSubmitError('rate_limited', 'too many ops for this account; retry shortly');
          return;
        }
        for (const sender of senders) {
          if (await overLimit(c.env.AA_RELAY_RL, `aa:${sender}`)) {
            throw new UserOpSubmitError('rate_limited', 'too many ops for this account; retry shortly');
          }
        }
      };
      const defer = (work: Promise<unknown>) => {
        try {
          c.executionCtx.waitUntil(work);
        } catch {
          // No execution context (the tests): the work runs unawaited.
        }
      };
      const { txHash, receipt } =
        parsed.userOps.length === 1
          ? await deps.submit(c.env, parsed.userOps[0]!, admit, lane, defer)
          : deps.submitBatch
            ? await deps.submitBatch(c.env, parsed.userOps, admit, lane, defer)
            : await submitUserOperations(c.env, parsed.userOps, admit, RECEIPT_WAIT_MS, lane, defer);
      return c.json({ ok: true, txHash, entryPoint: lane.entryPoint, chainId: lane.chainId, receipt }, 202);
    } catch (err) {
      if (err instanceof UserOpSubmitError) {
        const status = SUBMIT_STATUS[err.code];
        return c.json(
          { ok: false, error: err.code, message: err.message, ...(err.txHash ? { txHash: err.txHash } : {}) },
          status,
        );
      }
      throw err;
    }
  });

  return routes;
}

/**
 * Appends the `CofferdamOneTimeAccountFactory` (OT1) and optional
 * `CofferdamOT2AccountFactory` (OT2) relay generations when their paymaster
 * environment variables are configured on the plane.
 *
 * OT2 requires BOTH `ONE_TIME_OT2_FACTORY` and `ONE_TIME_OT2_PAYMASTER_ADDRESS`
 * and refuses the test fixture placeholder; partial OT2 env is ignored cleanly.
 */
export function policyWithOneTimePaymaster(
  base: UserOpPolicy,
  env: Pick<
    Env,
    'ONE_TIME_FACTORY' | 'ONE_TIME_PAYMASTER_ADDRESS' | 'ONE_TIME_OT2_FACTORY' | 'ONE_TIME_OT2_PAYMASTER_ADDRESS'
  >,
): UserOpPolicy {
  const generations = [...base.generations];
  const appendIfNew = (id: string, factory: Address, paymaster: Address) => {
    if (generations.some((g) => getAddress(g.paymaster) === paymaster && getAddress(g.factory) === factory)) return;
    generations.push({ id, entryPoint: ENTRY_POINT_V09, factory, paymaster });
  };

  const ot1Paymaster = env.ONE_TIME_PAYMASTER_ADDRESS?.trim();
  if (ot1Paymaster && isAddress(ot1Paymaster)) {
    const rawFactory = env.ONE_TIME_FACTORY?.trim();
    const factory =
      rawFactory && isAddress(rawFactory)
        ? getAddress(rawFactory)
        : SEPOLIA_DEPLOYMENTS.CofferdamOneTimeAccountFactory.address;
    appendIfNew('base-sepolia-one-time', factory, getAddress(ot1Paymaster));
  }

  const ot2FactoryRaw = env.ONE_TIME_OT2_FACTORY?.trim();
  const ot2PaymasterRaw = env.ONE_TIME_OT2_PAYMASTER_ADDRESS?.trim();
  if (ot2FactoryRaw && ot2PaymasterRaw && isAddress(ot2FactoryRaw) && isAddress(ot2PaymasterRaw)) {
    const ot2Factory = getAddress(ot2FactoryRaw);
    if (ot2Factory !== FIXTURE_ONE_TIME_FACTORY.address) {
      appendIfNew('base-sepolia-one-time-ot2', ot2Factory, getAddress(ot2PaymasterRaw));
    }
  }

  return generations.length === base.generations.length ? base : { ...base, generations };
}

export const aaRoutes = createAaRoutes({
  policy: { ...DEFAULT_USER_OP_POLICY, generations: SEPOLIA_GENERATIONS },
  submit: (env, op, admit, lane, defer) => submitUserOperation(env, op, admit, RECEIPT_WAIT_MS, lane, defer),
  submitBatch: (env, ops, admit, lane, defer) => submitUserOperations(env, ops, admit, RECEIPT_WAIT_MS, lane, defer),
});
