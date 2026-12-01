// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The plane's side of `CofferdamHandleAnchor` (workspace decision 0086, rule 3;
 * base-contracts `contracts/handles/CofferdamHandleAnchor.sol`): reading a
 * record, and sending the calls the registrar relays. The registrar is a hot key
 * on the plane, on the anchor's Safe-owned registrar list: the raw key
 * `HANDLE_REGISTRAR_KEY` (the founder's `wrangler secret put`; no session reads
 * it), or under `HANDLE_REGISTRAR_SIGNER=cdp` a CDP Server Wallet account
 * (`HANDLE_REGISTRAR_CDP_ADDRESS`; workspace decision 0090 item 4, runbook
 * cdp-setup.md E4), through `services/hotSigner.ts`.
 *
 * ASSUMPTION(0086 ruling P): the registrar key also pays the gas of the calls it
 * relays (one secret, one hot key, never the M2 test relayer key and never
 * `RELAYER_PRIVATE_KEY`, whose nonce the AA relay owns). Its signatures are in
 * the calldata anyway, so sending from it reveals nothing more. A separate relay
 * key is a later choice under 0017's key table.
 *
 * Everything here goes through the `AnchorChain` interface, so the routes, the
 * relay and the tests share it; `rpcAnchorChain` is the deployed one.
 */

import { BaseError, ContractFunctionRevertedError, createPublicClient, encodeFunctionData, http, type Address, type Hex, type PublicClient, type TypedDataDefinition } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

import { chainRpcUrl } from '../../chain/chains.js';
import type { Env } from '../../env.js';
import { hotSigner, signerSpecOf, type SignerSpec } from '../hotSigner.js';
import { keyBudgetOf, receiptGasWei } from '../keyBudgetStore.js';
import { SendRefusedError } from '../relaySend.js';
import { HANDLES_CHAIN_ID } from './config.js';

const bytes32 = { type: 'bytes32' } as const;

/** The anchor's ABI, the functions the plane calls. */
export const HANDLE_ANCHOR_ABI = [
  {
    type: 'function',
    name: 'recordOf',
    stateMutability: 'view',
    inputs: [{ name: 'handleId', ...bytes32 }],
    outputs: [
      {
        name: '',
        type: 'tuple',
        components: [
          { name: 'owner', type: 'address' },
          { name: 'serial', type: 'uint32' },
          { name: 'nonce', type: 'uint64' },
          { name: 'frozenUntil', type: 'uint48' },
          { name: 'releasedAt', type: 'uint48' },
          { name: 'pendingReadyAt', type: 'uint48' },
          { name: 'pendingKind', type: 'uint8' },
          { name: 'quarantineWaived', type: 'bool' },
          { name: 'pendingNonce', type: 'uint64' },
          { name: 'pendingOwner', type: 'address' },
          { name: 'metaAddress', type: 'bytes' },
          { name: 'pendingMetaAddress', type: 'bytes' },
        ],
      },
    ],
  },
  {
    type: 'function',
    name: 'claim',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'handleId', ...bytes32 },
      { name: 'handleOwner', type: 'address' },
      { name: 'metaAddress', type: 'bytes' },
      { name: 'deadline', type: 'uint64' },
      { name: 'registrarSig', type: 'bytes' },
      { name: 'ownerSig', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'release',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'handleId', ...bytes32 },
      { name: 'deadline', type: 'uint64' },
      { name: 'ownerSig', type: 'bytes' },
    ],
    outputs: [],
  },
  { type: 'function', name: 'applyChange', stateMutability: 'nonpayable', inputs: [{ name: 'handleId', ...bytes32 }], outputs: [] },
  {
    type: 'function',
    name: 'advance',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'handleId', ...bytes32 },
      { name: 'newOwner', type: 'address' },
      { name: 'newMetaAddress', type: 'bytes' },
      { name: 'deadline', type: 'uint64' },
      { name: 'ownerSig', type: 'bytes' },
      { name: 'newOwnerSig', type: 'bytes' },
      { name: 'registrarSig', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'hold',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'handleId', ...bytes32 },
      { name: 'deadline', type: 'uint64' },
      { name: 'registrarSig', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'renewHold',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'handleId', ...bytes32 },
      { name: 'frozenUntil', type: 'uint64' },
      { name: 'deadline', type: 'uint64' },
      { name: 'registrarSig', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'veto',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'handleId', ...bytes32 },
      { name: 'pendingNonce', type: 'uint256' },
      { name: 'deadline', type: 'uint64' },
      { name: 'registrarSig', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'unfreeze',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'handleId', ...bytes32 },
      { name: 'frozenUntil', type: 'uint64' },
      { name: 'deadline', type: 'uint64' },
      { name: 'ownerSig', type: 'bytes' },
      { name: 'registrarSig', type: 'bytes' },
    ],
    outputs: [],
  },
] as const;

/** `ChangeKind` in the contract. */
export const CHANGE_KIND = { None: 0, TransferOwner: 1, SetMetaAddress: 2, Release: 3 } as const;

/** An anchor record, as `recordOf` answers it (times in unix seconds). */
export interface AnchorRecord {
  owner: Address;
  serial: number;
  nonce: bigint;
  frozenUntil: number;
  releasedAt: number;
  pendingReadyAt: number;
  pendingKind: number;
  pendingNonce: bigint;
  pendingOwner: Address;
  metaAddress: Hex;
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;

/** A call the registrar sends. */
export type AnchorCall =
  | { functionName: 'claim'; args: readonly [Hex, Address, Hex, bigint, Hex, Hex] }
  | { functionName: 'release'; args: readonly [Hex, bigint, Hex] }
  | { functionName: 'applyChange'; args: readonly [Hex] }
  | { functionName: 'advance'; args: readonly [Hex, Address, Hex, bigint, Hex, Hex, Hex] }
  | { functionName: 'hold'; args: readonly [Hex, bigint, Hex] }
  | { functionName: 'renewHold'; args: readonly [Hex, bigint, bigint, Hex] }
  | { functionName: 'veto'; args: readonly [Hex, bigint, bigint, Hex] }
  | { functionName: 'unfreeze'; args: readonly [Hex, bigint, bigint, Hex, Hex] };

export type ReceiptStatus = 'success' | 'reverted' | 'pending';

export interface AnchorChain {
  readonly chainId: number;
  readonly anchor: Address;
  /** The registrar, which signs and sends (a raw key or a CDP account). */
  readonly registrar: TypedDataSigner;
  record(handleId: Hex): Promise<AnchorRecord>;
  /** Simulate, then sign and send; resolves with the transaction hash. A revert in the simulation throws `AnchorRevert`. */
  send(call: AnchorCall): Promise<Hex>;
  receipt(hash: Hex): Promise<ReceiptStatus>;
  /** The receipt, waited for up to `timeoutMs`; `pending` when it does not come in time. */
  waitReceipt(hash: Hex, timeoutMs: number): Promise<ReceiptStatus>;
  /**
   * Whether `account` already had code `seconds` ago (rule 3: a claim never
   * shares the hour of its account's deployment). False when it did not, and
   * when the node cannot say (a pruned state, an error): the caller then waits
   * the whole gap, so a failure only delays a claim.
   */
  deployedBefore(account: Address, seconds: number): Promise<boolean>;
}

/** The registrar's daily hard stop (decision 0090 item 11): not a contract refusal, so callers wait and retry. */
export class RegistrarBudgetStop extends Error {
  constructor() {
    super("the registrar's daily budget is spent");
    this.name = 'RegistrarBudgetStop';
  }
}

/** A send that failed and may have gone out (no answer, or one that does not say): counted, and the relay sends no more in that run. */
export class RegistrarSendUncertain extends Error {
  constructor(cause: unknown) {
    super("the registrar's transaction may have been sent", { cause });
    this.name = 'RegistrarSendUncertain';
  }
}

/** A call the simulation refused: the contract's error name only, never its arguments. */
export class AnchorRevert extends Error {
  constructor(readonly reason: string) {
    super(`anchor reverted: ${reason}`);
    this.name = 'AnchorRevert';
  }
}

/** What signs typed data for the anchor: a key's account or a hot signer. */
export interface TypedDataSigner {
  readonly address: Address;
  signTypedData(typedData: TypedDataDefinition): Promise<Hex>;
}

/**
 * The registrar `HANDLE_REGISTRAR_SIGNER` picks (`HANDLE_REGISTRAR_KEY` by
 * default, a CDP account under `cdp`), or null while it is not configured.
 */
export function registrarOf(env: Env): SignerSpec | null {
  return signerSpecOf(env, 'registrar');
}

/**
 * `HANDLE_STATEMENT_KEY` as an account: the key of the plane's own statements
 * (the same-identity statement, rule 7, and the Verified statement, rule 9),
 * apart from the registrar's (the review of 2026-11-19, M5). Null while unset,
 * malformed, or the registrar key itself.
 */
export function statementSignerOf(env: Env): PrivateKeyAccount | null {
  const raw = env.HANDLE_STATEMENT_KEY?.trim();
  if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw)) return null;
  if (raw.toLowerCase() === env.HANDLE_REGISTRAR_KEY?.trim().toLowerCase()) return null;
  let account: PrivateKeyAccount;
  try {
    account = privateKeyToAccount(raw as Hex);
  } catch {
    return null;
  }
  // Under a CDP registrar the raw keys can't be compared: compare the addresses.
  const registrar = registrarOf(env);
  return registrar && registrar.address.toLowerCase() === account.address.toLowerCase() ? null : account;
}

/**
 * A simulation's contract revert as `AnchorRevert` with the error's name, never
 * its message (which carries the call's arguments); null for anything else (a
 * node or transport error), which the caller rethrows so that a node outage is
 * never taken for the contract's refusal.
 */
export function contractRevert(err: unknown): AnchorRevert | null {
  if (!(err instanceof BaseError)) return null;
  const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(reverted instanceof ContractFunctionRevertedError)) return null;
  return new AnchorRevert(reverted.data?.errorName ?? 'reverted');
}

/**
 * The transaction a registrar call sends: to the anchor, with the call encoded.
 * Built here rather than from `simulateContract`'s `request`, which names the
 * contract as `address` with `abi`, `functionName` and `args`: handed to
 * `prepareTransactionRequest`, that request loses both, and the key signs a
 * contract creation with no code (what the relay sent on 2026-11-22 until this
 * fix, `test/handlesAnchorSend.test.ts`).
 */
export function anchorTransaction(anchor: Address, call: AnchorCall): { to: Address; data: Hex } {
  const data = encodeFunctionData({ abi: HANDLE_ANCHOR_ABI, ...call } as never);
  if (!/^0x[0-9a-f]{8}/i.test(data)) throw new Error('anchor: empty call data');
  return { to: anchor, data };
}

async function readRecord(client: PublicClient, anchor: Address, handleId: Hex): Promise<AnchorRecord> {
  const r = await client.readContract({ address: anchor, abi: HANDLE_ANCHOR_ABI, functionName: 'recordOf', args: [handleId] });
  return {
    owner: r.owner,
    serial: Number(r.serial),
    nonce: r.nonce,
    frozenUntil: Number(r.frozenUntil),
    releasedAt: Number(r.releasedAt),
    pendingReadyAt: Number(r.pendingReadyAt),
    pendingKind: Number(r.pendingKind),
    pendingNonce: r.pendingNonce,
    pendingOwner: r.pendingOwner,
    metaAddress: r.metaAddress,
  };
}

/** Reads the anchor's records with no registrar key, from a node that says it serves the handles' chain; null while the anchor is unset. */
export function anchorRecordReader(env: Env, anchor: Address | null): ((handleId: Hex) => Promise<AnchorRecord>) | null {
  const rpcUrl = chainRpcUrl(env, HANDLES_CHAIN_ID);
  if (!anchor || !rpcUrl) return null;
  const client = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) }) as PublicClient;
  return async (handleId) => {
    if ((await client.getChainId()) !== HANDLES_CHAIN_ID) throw new Error('anchor: the node serves another chain');
    return readRecord(client, anchor, handleId);
  };
}

/** The deployed anchor through JSON-RPC (`BASE_SEPOLIA_RPC_URL`), or null while the anchor or the key is missing. */
export function rpcAnchorChain(env: Env, anchor: Address | null): AnchorChain | null {
  const spec = registrarOf(env);
  const rpcUrl = chainRpcUrl(env, HANDLES_CHAIN_ID);
  if (!anchor || !spec || !rpcUrl) return null;
  const publicClient = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) }) as PublicClient;
  const registrar = hotSigner(spec, {
    chain: baseSepolia,
    rpcUrl,
    sendRaw: (raw) => publicClient.sendRawTransaction({ serializedTransaction: raw }),
  });
  // The registrar's daily budget (decision 0090 item 11): its receipts are read
  // more than once (the routes, then the relay), so gas counts once per hash.
  const budget = keyBudgetOf(env, 'registrar', HANDLES_CHAIN_ID, registrar.address);
  const settled = async (r: { status: string; transactionHash: Hex }): Promise<ReceiptStatus> => {
    await budget.spend(r.transactionHash, receiptGasWei(r as Parameters<typeof receiptGasWei>[0]));
    return r.status === 'success' ? 'success' : 'reverted';
  };
  return {
    chainId: HANDLES_CHAIN_ID,
    anchor,
    registrar,
    record: (handleId) => readRecord(publicClient, anchor, handleId),
    async send(call) {
      try {
        await publicClient.simulateContract({ address: anchor, abi: HANDLE_ANCHOR_ABI, account: registrar.address, ...call } as never);
      } catch (err) {
        throw contractRevert(err) ?? err;
      }
      // At the hard stop the send fails as a node error does: a route answers
      // unavailable and the relay's job waits a minute, never a refusal.
      const admission = await budget.admit();
      if (!admission) throw new RegistrarBudgetStop();
      // A failed send is given back when nothing went out: no attempt was made (the gas estimate or the nonce
      // failed, as with an empty registrar), or every attempt was refused. Else it may have gone out and stays counted.
      let attempted = false;
      try {
        // A raw key signs once and resends the same bytes; a CDP account resends under one idempotency key.
        return await registrar.sendTransaction(anchorTransaction(anchor, call), { onAttemptError: () => (attempted = true) });
      } catch (err) {
        if (attempted && !(err instanceof SendRefusedError && err.nothingSent)) throw new RegistrarSendUncertain(err);
        await admission.release();
        throw err;
      }
    },
    async receipt(hash) {
      try {
        return await settled(await publicClient.getTransactionReceipt({ hash }));
      } catch {
        return 'pending';
      }
    },
    async waitReceipt(hash, timeoutMs) {
      try {
        return await settled(await publicClient.waitForTransactionReceipt({ hash, timeout: timeoutMs, pollingInterval: 1_000 }));
      } catch {
        return 'pending';
      }
    },
    async deployedBefore(account, seconds) {
      try {
        return await codeBefore(publicClient, account, seconds);
      } catch {
        return false;
      }
    },
  };
}

/** The reads `codeBefore` makes: a block by number or the latest, and an address's code at a block. */
export interface CodeReader {
  getBlock(args: { blockNumber: bigint } | { blockTag: 'latest' }): Promise<{ number: bigint | null; timestamp: bigint }>;
  getCode(args: { address: Address; blockNumber: bigint }): Promise<Hex | undefined>;
}

/** Blocks the block time is measured over. */
const SAMPLE_BLOCKS = 1_000n;

/**
 * Whether `account` had code at a block at least `seconds` older than the head.
 * The block time is measured on the chain (Base's blocks have been 2 s and
 * shorter), the block found is checked to be old enough, and a block that is
 * not answers false, as the caller's safe side.
 */
export async function codeBefore(reader: CodeReader, account: Address, seconds: number): Promise<boolean> {
  if (seconds <= 0) return true;
  const head = await reader.getBlock({ blockTag: 'latest' });
  if (head.number === null || head.number <= SAMPLE_BLOCKS) return false;
  const sample = await reader.getBlock({ blockNumber: head.number - SAMPLE_BLOCKS });
  const span = head.timestamp - sample.timestamp;
  if (span <= 0n) return false;
  // Blocks back for `seconds`, rounded up at the measured rate, plus one.
  const back = (BigInt(seconds) * SAMPLE_BLOCKS + span - 1n) / span + 1n;
  if (back >= head.number) return false;
  const at = await reader.getBlock({ blockNumber: head.number - back });
  if (head.timestamp - at.timestamp < BigInt(seconds)) return false;
  const code = await reader.getCode({ address: account, blockNumber: head.number - back });
  return code !== undefined && code !== '0x';
}
