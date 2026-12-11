// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Creating a job's escrow (`docs/product/work-wallet.md`, Matching and award step 3; workspace decisions 0087
 * question 23 and 0103 question 3): the plane, the factory's only authorized caller, creates a `CofferdamSpotEscrow`
 * through `EscrowFactory.createSpotEscrow` for a hirer whose phone has already written the job's terms. The phone
 * funds and awards it itself, with its own passkey; the plane never holds the money.
 *
 * - **The policy** is the consumer shape: the hirer's account (the session's, never one the body names) is funder,
 *   recruiter and witness, so the escrow is `selfWitnessed`; the arbiter is the chain's configured one (Cofferdam Inc.
 *   during the bootstrap phase, decision 0027), or `NO_ARBITER` while none is configured; `workerNullifier` is zero (a nullifier there would publish a person's
 *   identifier beside the job, decision 0059); the agreed `amount` and the `termsHash` are the phone's; the timeouts
 *   and the kill fee are chosen from the contract's selectable sets (`SPOT_ESCROW_RULES.md` 7.1), with this file's
 *   defaults.
 * - **The salt** is derived from the terms' hash (`escrowSalt`), and the terms carry a fresh nonce, so one job has one
 *   address: a retry after a lost answer finds the escrow already there and sends nothing.
 * - **The plane never reads the terms.** It checks only that the hash is 32 bytes; the worker's phone checks the
 *   terms against the escrow, and the hirer's phone checks the policy before it funds.
 */

import { concat, encodeFunctionData, getAddress, keccak256, parseAbi, stringToHex, type Address, type Hex } from 'viem';

/**
 * The tokens a job may be priced in, by the symbol the app shows, with their decimals on Base Sepolia, the one chain
 * the route serves: pBRL, Sepolia's BRS, has 18; mainnet's BRS has 6, so a chain added here takes its own table
 * (`readEscrowRequest` is Sepolia's until then).
 */
export const ESCROW_TOKENS = { USDC: 6, BRS: 18 } as const;
export type EscrowToken = keyof typeof ESCROW_TOKENS;

/** The selectable windows (`SPOT_ESCROW_RULES.md` 7.1), in seconds. */
export const CHECK_IN_CHOICES = { '1h': 3_600, '6h': 21_600, '24h': 86_400, '3d': 259_200 } as const;
export const CHECK_OUT_CHOICES = { '1h': 3_600, '8h': 28_800, '24h': 86_400 } as const;
export const DISPUTE_CHOICES = { '24h': 86_400, '7d': 604_800 } as const;
/** The kill fee's choices in basis points; the contract takes 500 to 2,500. */
export const KILL_FEE_CHOICES = [500, 1000, 1500, 2500] as const;

/**
 * The defaults a job escrow takes when the phone names none: the session's choice, provisional until the founder
 * rules consumer defaults. A day to check in from the start, a day after check-in before the worker may claim an
 * unconfirmed job, seven days for the arbiter, a 10% kill fee (the contract's recommended default).
 */
export const ESCROW_DEFAULTS = { checkIn: '24h', checkOut: '24h', dispute: '7d', killFeeBps: 1000 } as const;

/** The most a job escrow holds, in whole units of its token; the smallest is one unit. */
export const MAX_ESCROW_UNITS = 1_000_000n;
/** How far ahead a start may be. */
export const MAX_START_AHEAD_S = 366 * 86_400;

const SALT_PREFIX = 'cofferdam-escrow-salt-v1:';
const WORD = /^0x[0-9a-fA-F]{64}$/;
const ZERO_WORD = `0x${'00'.repeat(32)}` as Hex;

export const ESCROW_FACTORY_ABI = parseAbi([
  'struct SpotPolicy { address funder; address recruiter; bytes32 workerNullifier; uint32 checkInTimeout; uint32 checkOutTimeout; address witness; address arbiter; uint16 killFeeBps; uint256 amount; bytes32 termsHash; uint64 jobStartTime; uint32 disputeWindow; }',
  'function createSpotEscrow(address token, SpotPolicy policy, bytes32 salt) returns (address)',
  'function predictSpotEscrowAddress(address token, SpotPolicy policy, bytes32 salt) view returns (address)',
  'function authorizedCallers(address) view returns (bool)',
]);

export interface SpotPolicy {
  funder: Address;
  recruiter: Address;
  workerNullifier: Hex;
  checkInTimeout: number;
  checkOutTimeout: number;
  witness: Address;
  arbiter: Address;
  killFeeBps: number;
  amount: bigint;
  termsHash: Hex;
  jobStartTime: bigint;
  disputeWindow: number;
}

/** What the phone asks for, read strictly. */
export interface EscrowRequest {
  termsHash: Hex;
  token: EscrowToken;
  /** In the token's base units. */
  amount: bigint;
  /** Unix seconds, or 0 for the escrow's creation. */
  start: bigint;
  checkIn: keyof typeof CHECK_IN_CHOICES;
  checkOut: keyof typeof CHECK_OUT_CHOICES;
  dispute: keyof typeof DISPUTE_CHOICES;
  killFeeBps: (typeof KILL_FEE_CHOICES)[number];
}

/** The body's keys beside `account`. */
export const ESCROW_BODY_KEYS = ['termsHash', 'token', 'amount', 'start', 'checkIn', 'checkOut', 'dispute', 'killFeeBps'] as const;

export type EscrowRequestRefusal = { field: (typeof ESCROW_BODY_KEYS)[number] };

const choice = <T extends string>(v: unknown, choices: Record<T, number>, fallback: T): T | null =>
  v === undefined ? fallback : typeof v === 'string' && Object.hasOwn(choices, v) ? (v as T) : null;

/**
 * The request in a body the gate admitted (its keys already checked), or the first field that is wrong. `pastStart`
 * `'allow'` reads a start already past, for the route's look for an escrow made by an earlier request; a new escrow
 * is refused one (`startPassed`).
 */
export function readEscrowRequest(body: Record<string, unknown>, nowS: number, pastStart: 'refuse' | 'allow' = 'refuse'): EscrowRequest | EscrowRequestRefusal {
  const { termsHash, token, amount, start } = body;
  if (typeof termsHash !== 'string' || !WORD.test(termsHash) || termsHash.toLowerCase() === ZERO_WORD) return { field: 'termsHash' };
  if (typeof token !== 'string' || !Object.hasOwn(ESCROW_TOKENS, token)) return { field: 'token' };
  const decimals = ESCROW_TOKENS[token as EscrowToken];
  if (typeof amount !== 'string' || !/^[1-9]\d{0,40}$/.test(amount)) return { field: 'amount' };
  const units = BigInt(amount);
  const one = 10n ** BigInt(decimals);
  if (units < one || units > MAX_ESCROW_UNITS * one) return { field: 'amount' };
  let startS = 0n;
  if (start !== undefined && start !== null) {
    if (typeof start !== 'number' || !Number.isSafeInteger(start) || start <= 0 || start > nowS + MAX_START_AHEAD_S) return { field: 'start' };
    if (pastStart === 'refuse' && start <= nowS) return { field: 'start' };
    startS = BigInt(start);
  }
  const checkIn = choice(body.checkIn, CHECK_IN_CHOICES, ESCROW_DEFAULTS.checkIn);
  if (!checkIn) return { field: 'checkIn' };
  const checkOut = choice(body.checkOut, CHECK_OUT_CHOICES, ESCROW_DEFAULTS.checkOut);
  if (!checkOut) return { field: 'checkOut' };
  const dispute = choice(body.dispute, DISPUTE_CHOICES, ESCROW_DEFAULTS.dispute);
  if (!dispute) return { field: 'dispute' };
  const kill = body.killFeeBps === undefined ? ESCROW_DEFAULTS.killFeeBps : body.killFeeBps;
  if (!KILL_FEE_CHOICES.includes(kill as (typeof KILL_FEE_CHOICES)[number])) return { field: 'killFeeBps' };
  return {
    termsHash: termsHash.toLowerCase() as Hex,
    token: token as EscrowToken,
    amount: units,
    start: startS,
    checkIn,
    checkOut,
    dispute,
    killFeeBps: kill as (typeof KILL_FEE_CHOICES)[number],
  };
}

/** Whether a new escrow would start in the past: refused, though an escrow made earlier for the job is still answered. */
export const startPassed = (req: EscrowRequest, nowS: number): boolean => req.start !== 0n && req.start <= BigInt(nowS);

/** The escrow's policy for `hirer` (the session's account) under `arbiter`. */
export function escrowPolicy(req: EscrowRequest, hirer: Address, arbiter: Address): SpotPolicy {
  return {
    funder: hirer,
    recruiter: hirer,
    workerNullifier: ZERO_WORD,
    checkInTimeout: CHECK_IN_CHOICES[req.checkIn],
    checkOutTimeout: CHECK_OUT_CHOICES[req.checkOut],
    witness: hirer,
    arbiter,
    killFeeBps: req.killFeeBps,
    amount: req.amount,
    termsHash: req.termsHash,
    jobStartTime: req.start,
    disputeWindow: DISPUTE_CHOICES[req.dispute],
  };
}

/** One job, one address: the salt is the terms' hash under a prefix of its own. */
export function escrowSalt(termsHash: Hex): Hex {
  return keccak256(concat([stringToHex(SALT_PREFIX), termsHash.toLowerCase() as Hex]));
}

/** `createSpotEscrow`'s call data. */
export function createCalldata(token: Address, policy: SpotPolicy, salt: Hex): Hex {
  return encodeFunctionData({ abi: ESCROW_FACTORY_ABI, functionName: 'createSpotEscrow', args: [token, policy, salt] });
}

/**
 * The arbiter an escrow names while no arbitration is plugged in (the founder, 2026-12-11: optional until it is): the
 * dead address, which can never call `resolveDispute`. The contract requires a non-zero arbiter, so this is how an
 * escrow has none: a dispute raised on it is never ruled, and once its `disputeWindow` (never 0 here,
 * `DISPUTE_CHOICES`) passes, `claimAfterDisputeTimeout` pays the worker in full.
 */
export const NO_ARBITER = '0x000000000000000000000000000000000000dEaD' as Address;

/** The arbiter configured for `chainId` (`ESCROW_ARBITERS`, JSON by chain id), or null. */
export function arbiterFor(raw: string | undefined, chainId: number): Address | null {
  if (!raw) return null;
  try {
    const v = (JSON.parse(raw) as Record<string, unknown>)[String(chainId)];
    return typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) ? getAddress(v) : null;
  } catch {
    return null;
  }
}

/** What creating needs of a chain, injected so the tests run it against a fake factory. */
export interface EscrowChain {
  chainId: number;
  factory: Address;
  /** The creator's address, the factory's authorized caller. */
  creator: Address;
  predict(token: Address, policy: SpotPolicy, salt: Hex): Promise<Address>;
  hasCode(address: Address): Promise<boolean>;
  /** Simulates, then sends the create (under the creator's budget); its hash. */
  send(token: Address, policy: SpotPolicy, salt: Hex): Promise<Hex>;
  waitReceipt(hash: Hex, timeoutMs: number): Promise<'success' | 'reverted' | 'pending'>;
}

export type CreateOutcome =
  | { state: 'exists' | 'created'; escrow: Address; salt: Hex; txHash?: Hex }
  | { state: 'pending'; escrow: Address; salt: Hex; txHash: Hex }
  | { state: 'reverted'; escrow: Address; salt: Hex; txHash: Hex };

/** The job's address, and whether an escrow is already there (an earlier request's: CREATE2 admits no other). */
export async function findEscrow(chain: EscrowChain, token: Address, policy: SpotPolicy, salt: Hex): Promise<{ escrow: Address; exists: boolean }> {
  const escrow = await chain.predict(token, policy, salt);
  return { escrow, exists: await chain.hasCode(escrow) };
}

/**
 * Creates the escrow, or answers the one already at its address. The address is predicted first, and the escrow
 * there (the same token, policy and salt, or CREATE2 could not have put it there) is the job's.
 */
export async function createEscrow(
  chain: EscrowChain,
  token: Address,
  policy: SpotPolicy,
  salt: Hex,
  receiptWaitMs: number,
  found?: { escrow: Address; exists: boolean },
): Promise<CreateOutcome> {
  const { escrow, exists } = found ?? (await findEscrow(chain, token, policy, salt));
  if (exists) return { state: 'exists', escrow, salt };
  const txHash = await chain.send(token, policy, salt);
  const receipt = await chain.waitReceipt(txHash, receiptWaitMs);
  if (receipt === 'success') return { state: 'created', escrow, salt, txHash };
  if (receipt === 'reverted') {
    // Another request for the same job may have landed first: the escrow at the address is still the job's.
    if (await chain.hasCode(escrow)) return { state: 'exists', escrow, salt, txHash };
    return { state: 'reverted', escrow, salt, txHash };
  }
  return { state: 'pending', escrow, salt, txHash };
}
