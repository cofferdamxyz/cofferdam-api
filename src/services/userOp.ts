// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * ERC-4337 UserOperation relay — the pure half (`routes/aa.ts` is the HTTP
 * half). The app signs a `PackedUserOperation` with its passkey and POSTs it
 * here; the plane's relayer key submits `EntryPoint.handleOps` and is refunded
 * from the paymaster's deposit. A not-yet-deployed account arrives with
 * `initCode`, so the first sponsored op is the deployment (decision 0012).
 *
 * Policy, before anything is simulated or sent (workspace decision 0114: per
 * account generation, each its own EntryPoint, paymaster and factory):
 *   - the op's EntryPoint and the paymaster named in `paymasterAndData` are
 *     one listed generation's (we only front gas a Cofferdam paymaster
 *     refunds, through its own EntryPoint);
 *   - `initCode`, when present, starts with that generation's factory;
 *   - gas limits and fees stay under caps, so one op cannot drain the deposit.
 * The EntryPoint enforces the rest (signature, nonce, AA14 sender/initCode).
 */

import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';

/** ERC-4337 EntryPoint v0.7 (preinstalled on Base): Base Sepolia's first generation and the mainnet test generation. */
export const ENTRY_POINT_V07: Address = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
/** ERC-4337 EntryPoint v0.9 (release v0.9.0, preinstalled on Base): every generation from decision 0114 on. */
export const ENTRY_POINT_V09: Address = '0x433709009B8330FDa32311DF1C2AFA402eD8D009';

/** One account generation the relay serves: its EntryPoint, the paymaster that sponsors it and its factory. */
export interface RelayGeneration {
  readonly id: string;
  readonly entryPoint: Address;
  /** The only paymaster this relayer fronts gas for, for this generation. */
  readonly paymaster: Address;
  /** The only factory an `initCode` may name, for this generation. */
  readonly factory: Address;
}

/** Packed operation as the SDK signs it (bigints parsed from decimal strings). */
export interface PackedUserOperationWire {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  accountGasLimits: Hex;
  preVerificationGas: bigint;
  gasFees: Hex;
  paymasterAndData: Hex;
  signature: Hex;
}

export class UserOpRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'UserOpRequestError';
  }
}

export interface UserOpPolicy {
  /** The generations the relay serves, current first (`chain/generations.ts`). */
  generations: readonly RelayGeneration[];
  maxVerificationGas: bigint;
  maxCallGas: bigint;
  maxPreVerificationGas: bigint;
  /** Cap on `maxFeePerGas` (wei). */
  maxFeePerGas: bigint;
  /** Cap on the paymaster's prefund for one op (wei): Σ gas limits × maxFeePerGas. */
  maxPrefund: bigint;
}

/** Permissive testnet caps: a deployment op is ~3.5M gas at a few Mwei. */
export const DEFAULT_USER_OP_POLICY: Omit<UserOpPolicy, 'generations'> = {
  maxVerificationGas: 5_000_000n,
  maxCallGas: 5_000_000n,
  maxPreVerificationGas: 1_000_000n,
  maxFeePerGas: 10_000_000_000n, // 10 gwei
  maxPrefund: 2_000_000_000_000_000n, // 0.002 ETH
};

const ABI = {
  entryPoint: [
    {
      type: 'function',
      name: 'handleOps',
      stateMutability: 'nonpayable',
      inputs: [
        {
          name: 'ops',
          type: 'tuple[]',
          components: [
            { name: 'sender', type: 'address' },
            { name: 'nonce', type: 'uint256' },
            { name: 'initCode', type: 'bytes' },
            { name: 'callData', type: 'bytes' },
            { name: 'accountGasLimits', type: 'bytes32' },
            { name: 'preVerificationGas', type: 'uint256' },
            { name: 'gasFees', type: 'bytes32' },
            { name: 'paymasterAndData', type: 'bytes' },
            { name: 'signature', type: 'bytes' },
          ],
        },
        { name: 'beneficiary', type: 'address' },
      ],
      outputs: [],
    },
    {
      type: 'error',
      name: 'FailedOp',
      inputs: [
        { name: 'opIndex', type: 'uint256' },
        { name: 'reason', type: 'string' },
      ],
    },
    {
      type: 'error',
      name: 'FailedOpWithRevert',
      inputs: [
        { name: 'opIndex', type: 'uint256' },
        { name: 'reason', type: 'string' },
        { name: 'inner', type: 'bytes' },
      ],
    },
  ],
} as const;

/** `handleOps` + the EntryPoint's failure errors, for simulation and submission. */
export const ENTRY_POINT_ABI = ABI.entryPoint;

function bigintField(v: unknown, name: string): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^(0x[0-9a-fA-F]+|\d+)$/.test(v)) return BigInt(v);
  throw new UserOpRequestError('bad_user_op', `${name}: expected a non-negative integer (decimal or 0x hex)`);
}

function hexField(v: unknown, name: string, bytes?: number): Hex {
  if (typeof v !== 'string' || !isHex(v, { strict: true })) {
    throw new UserOpRequestError('bad_user_op', `${name}: expected 0x-prefixed hex`);
  }
  if (bytes !== undefined && (v.length - 2) / 2 !== bytes) {
    throw new UserOpRequestError('bad_user_op', `${name}: expected ${bytes} bytes`);
  }
  return v as Hex;
}

function addressField(v: unknown, name: string): Address {
  if (typeof v !== 'string' || !isAddress(v)) {
    throw new UserOpRequestError('bad_user_op', `${name}: expected an address`);
  }
  return getAddress(v);
}

/** Maximum UserOperations accepted in one atomic `handleOps` bundle (e.g. `A -> F`, `B -> F`, `F -> target`). */
export const MAX_BUNDLE_OPS = 8;

/**
 * Maximum handle-announcing operations permitted in one `handleOps` bundle
 * (matches `MAX_KEPT_PER_TX` in `services/handles/announcements.ts` so the
 * announcement indexer never drops paid handle announcements in a relayed tx).
 * OT2 single-op multi-source settlement emits at most 1 announcement per op.
 */
export const MAX_ANNOUNCING_BUNDLE_OPS = 4;
const ERC5564_ANNOUNCER_HEX = '55649e01b5df198d18d95b5cc5051630cfd45564';

function parseOneUserOp(op: unknown): PackedUserOperationWire {
  if (!op || typeof op !== 'object') throw new UserOpRequestError('bad_user_op', 'userOp must be an object');
  const o = op as Record<string, unknown>;
  return {
    sender: addressField(o.sender, 'sender'),
    nonce: bigintField(o.nonce, 'nonce'),
    initCode: hexField(o.initCode, 'initCode'),
    callData: hexField(o.callData, 'callData'),
    accountGasLimits: hexField(o.accountGasLimits, 'accountGasLimits', 32),
    preVerificationGas: bigintField(o.preVerificationGas, 'preVerificationGas'),
    gasFees: hexField(o.gasFees, 'gasFees', 32),
    paymasterAndData: hexField(o.paymasterAndData, 'paymasterAndData'),
    signature: hexField(o.signature, 'signature'),
  };
}

/**
 * Parse `{ entryPoint?, userOp }`. `entryPoint` is null when the body names
 * none: the policy then takes the generation whose paymaster the op names.
 * Throws `UserOpRequestError('bad_user_op')`; an EntryPoint no generation
 * pins is the policy's `bad_entry_point`.
 */
export function parseUserOperationBody(body: unknown): { entryPoint: Address | null; userOp: PackedUserOperationWire } {
  if (!body || typeof body !== 'object') throw new UserOpRequestError('bad_user_op', 'body must be a JSON object');
  const b = body as Record<string, unknown>;
  const entryPoint = b.entryPoint === undefined ? null : addressField(b.entryPoint, 'entryPoint');
  return { entryPoint, userOp: parseOneUserOp(b.userOp) };
}

/**
 * Parse either `{ entryPoint?, userOp }` (single op) or
 * `{ entryPoint?, userOps: PackedUserOperation[] }` (1..MAX_BUNDLE_OPS ops
 * submitted atomically in one `EntryPoint.handleOps` call).
 */
export function parseUserOperationsBody(body: unknown): {
  entryPoint: Address | null;
  userOps: PackedUserOperationWire[];
} {
  if (!body || typeof body !== 'object') throw new UserOpRequestError('bad_user_op', 'body must be a JSON object');
  const b = body as Record<string, unknown>;
  const entryPoint = b.entryPoint === undefined ? null : addressField(b.entryPoint, 'entryPoint');
  const hasSingle = b.userOp !== undefined;
  const hasBatch = b.userOps !== undefined;
  if (hasSingle && hasBatch) {
    throw new UserOpRequestError('bad_user_op', 'provide either userOp or userOps, not both');
  }
  if (hasBatch) {
    if (!Array.isArray(b.userOps) || b.userOps.length === 0) {
      throw new UserOpRequestError('bad_user_op', 'userOps must be a non-empty array');
    }
    if (b.userOps.length > MAX_BUNDLE_OPS) {
      throw new UserOpRequestError('bad_user_op', `userOps may contain at most ${MAX_BUNDLE_OPS} operations`);
    }
    return { entryPoint, userOps: b.userOps.map(parseOneUserOp) };
  }
  return { entryPoint, userOps: [parseOneUserOp(b.userOp)] };
}

/** v0.7 (and v0.9) pack two uint128 into a bytes32: high half first. */
function unpackPair(packed: Hex): [bigint, bigint] {
  const hex = packed.slice(2);
  return [BigInt('0x' + hex.slice(0, 32)), BigInt('0x' + hex.slice(32, 64))];
}

export function unpackGasLimits(accountGasLimits: Hex): { verificationGasLimit: bigint; callGasLimit: bigint } {
  const [verificationGasLimit, callGasLimit] = unpackPair(accountGasLimits);
  return { verificationGasLimit, callGasLimit };
}

export function unpackGasFees(gasFees: Hex): { maxPriorityFeePerGas: bigint; maxFeePerGas: bigint } {
  const [maxPriorityFeePerGas, maxFeePerGas] = unpackPair(gasFees);
  return { maxPriorityFeePerGas, maxFeePerGas };
}

/** `paymasterAndData` = paymaster (20) ++ verificationGas (16) ++ postOpGas (16) ++ data. */
export function unpackPaymasterAndData(
  paymasterAndData: Hex,
): { paymaster: Address; verificationGasLimit: bigint; postOpGasLimit: bigint } | null {
  const hex = paymasterAndData.slice(2);
  if (hex.length < 104) return null;
  return {
    paymaster: getAddress('0x' + hex.slice(0, 40)),
    verificationGasLimit: BigInt('0x' + hex.slice(40, 72)),
    postOpGasLimit: BigInt('0x' + hex.slice(72, 104)),
  };
}

/**
 * Refuse anything the relayer should not front gas for, and answer the
 * generation the op belongs to: the one whose EntryPoint (`entryPoint`, or any
 * when null) and paymaster the op names. Throws `UserOpRequestError`.
 */
export function checkUserOperationPolicy(op: PackedUserOperationWire, policy: UserOpPolicy, entryPoint: Address | null): RelayGeneration {
  if (entryPoint && !policy.generations.some((g) => getAddress(g.entryPoint) === entryPoint)) {
    throw new UserOpRequestError('bad_entry_point', `EntryPoint ${entryPoint} is no Cofferdam generation's`);
  }
  const pm = unpackPaymasterAndData(op.paymasterAndData);
  if (!pm) throw new UserOpRequestError('paymaster_required', 'the op must be sponsored by the Cofferdam paymaster');
  const generation = policy.generations.find(
    (g) => getAddress(g.paymaster) === pm.paymaster && (!entryPoint || getAddress(g.entryPoint) === entryPoint),
  );
  if (!generation) {
    throw new UserOpRequestError('paymaster_not_ours', `paymaster ${pm.paymaster} is not the Cofferdam paymaster for this EntryPoint`);
  }
  if (op.initCode !== '0x') {
    if (op.initCode.length < 42) throw new UserOpRequestError('bad_user_op', 'initCode shorter than a factory address');
    const factory = getAddress(op.initCode.slice(0, 42));
    if (factory !== getAddress(generation.factory)) {
      throw new UserOpRequestError('factory_not_ours', `initCode factory ${factory} is not the Cofferdam factory of this generation`);
    }
  }
  const { verificationGasLimit, callGasLimit } = unpackGasLimits(op.accountGasLimits);
  const { maxFeePerGas } = unpackGasFees(op.gasFees);
  if (verificationGasLimit > policy.maxVerificationGas) throw new UserOpRequestError('gas_limit_exceeded', 'verificationGasLimit over cap');
  if (callGasLimit > policy.maxCallGas) throw new UserOpRequestError('gas_limit_exceeded', 'callGasLimit over cap');
  if (op.preVerificationGas > policy.maxPreVerificationGas) throw new UserOpRequestError('gas_limit_exceeded', 'preVerificationGas over cap');
  if (maxFeePerGas > policy.maxFeePerGas) throw new UserOpRequestError('fee_too_high', 'maxFeePerGas over cap');
  const prefund =
    (verificationGasLimit + callGasLimit + op.preVerificationGas + pm.verificationGasLimit + pm.postOpGasLimit) * maxFeePerGas;
  if (prefund > policy.maxPrefund) throw new UserOpRequestError('prefund_too_high', 'the op would prefund more than the per-op cap');
  return generation;
}

/**
 * Check policy for every op in a bundle and require all ops to share one
 * EntryPoint so they can execute atomically in a single `handleOps` call.
 */
export function checkUserOperationsPolicy(
  ops: readonly PackedUserOperationWire[],
  policy: UserOpPolicy,
  entryPoint: Address | null,
): RelayGeneration[] {
  if (ops.length === 0) throw new UserOpRequestError('bad_user_op', 'userOps must be a non-empty array');
  const generations = ops.map((op) => checkUserOperationPolicy(op, policy, entryPoint));
  const sharedEntryPoint = getAddress(generations[0]!.entryPoint);
  let announcingOps = 0;
  for (let i = 0; i < generations.length; i++) {
    const g = generations[i]!;
    if (getAddress(g.entryPoint) !== sharedEntryPoint) {
      throw new UserOpRequestError('bad_entry_point', 'every op in a bundle must target the same EntryPoint');
    }
    if (ops[i]!.callData.toLowerCase().includes(ERC5564_ANNOUNCER_HEX)) {
      announcingOps++;
    }
  }
  if (announcingOps > MAX_ANNOUNCING_BUNDLE_OPS) {
    throw new UserOpRequestError(
      'too_many_announcements',
      `a bundle may carry at most ${MAX_ANNOUNCING_BUNDLE_OPS} handle-announcing operations`,
    );
  }
  return generations;
}
