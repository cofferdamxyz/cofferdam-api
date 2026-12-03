// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The succession statement (workspace decisions 0025 (3) and 0114, Q2): a
 * user's previous-generation account says, through ERC-1271, that an account
 * of the current generation succeeds it, and the plane moves what it keys on
 * the account to the successor: today the handles map (`identity_accounts`).
 *
 * The statement is `@cofferdam/sdk` `AccountSuccession`, EIP-712 under
 * ("Cofferdam Succession", "1", chainId); the previous account signs its
 * digest the way it signs any ERC-1271 hash. The plane accepts it when:
 *   - it is fresh (`issuedAt` at most `MAX_AGE_S` old, at most `SKEW_S` ahead);
 *   - `successorFactory` is the current generation's factory;
 *   - the signature's own authority id (its first word, which the account
 *     reads) is the statement's `authorityId`, that authority is an active
 *     High of the generation's WebAuthn module, and
 *     `isValidSignature(digest, signature)` answers the ERC-1271 magic value;
 *   - a previous generation's factory derives `previous` from that authority's
 *     module and config, no permission and `salt`, and the current factory
 *     derives `successor` from the same: the same genesis passkey on both
 *     sides (decision 0025's same-genesis check, made off-chain here).
 * Nothing on-chain changes; a statement only re-points the plane's records.
 */

import { getAddress, hashTypedData, isAddress, isHex, type Address, type Hex } from 'viem';

import type { PlaneGeneration } from '../chain/generations.js';

export const SUCCESSION_TYPES = {
  AccountSuccession: [
    { name: 'previous', type: 'address' },
    { name: 'successor', type: 'address' },
    { name: 'successorFactory', type: 'address' },
    { name: 'salt', type: 'bytes32' },
    { name: 'authorityId', type: 'uint256' },
    { name: 'issuedAt', type: 'uint48' },
  ],
} as const;

/** How old a statement may be. */
export const MAX_AGE_S = 10 * 60;
/** How far ahead of the plane's clock a statement may be. */
export const SKEW_S = 60;
/** `Tier.High` in `IAuthorityModule.sol`. */
const TIER_HIGH = 3;
const ERC1271_MAGIC = '0x1626ba7e';

export interface AccountSuccession {
  previous: Address;
  successor: Address;
  successorFactory: Address;
  salt: Hex;
  authorityId: bigint;
  issuedAt: number;
}

export class SuccessionError extends Error {
  constructor(
    readonly code:
      | 'bad_request'
      | 'no_previous_generation'
      | 'stale'
      | 'not_current_generation'
      | 'not_a_high'
      | 'bad_signature'
      | 'not_same_genesis'
      | 'chain_unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'SuccessionError';
  }
}

/** Parse `{ statement, signature }` (the SDK's `serializeSuccession` and the signature). Throws `bad_request`. */
export function parseSuccessionBody(body: unknown): { statement: AccountSuccession; signature: Hex } {
  const bad = (field: string): never => {
    throw new SuccessionError('bad_request', `${field} is missing or malformed`);
  };
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('body');
  const b = body as Record<string, unknown>;
  const s = (b.statement && typeof b.statement === 'object' ? b.statement : bad('statement')) as Record<string, unknown>;
  const addr = (k: string): Address => (typeof s[k] === 'string' && isAddress(s[k] as string, { strict: false }) ? getAddress(s[k] as string) : bad(k));
  const salt = typeof s.salt === 'string' && isHex(s.salt) && s.salt.length === 66 ? (s.salt.toLowerCase() as Hex) : bad('salt');
  const authorityId = typeof s.authorityId === 'string' && /^\d{1,78}$/.test(s.authorityId) ? BigInt(s.authorityId) : bad('authorityId');
  const issuedAt = typeof s.issuedAt === 'number' && Number.isSafeInteger(s.issuedAt) && s.issuedAt >= 0 && s.issuedAt < 2 ** 48 ? s.issuedAt : bad('issuedAt');
  const signature = typeof b.signature === 'string' && isHex(b.signature) && b.signature.length >= 66 && b.signature.length <= 4098 ? (b.signature as Hex) : bad('signature');
  return {
    statement: { previous: addr('previous'), successor: addr('successor'), successorFactory: addr('successorFactory'), salt, authorityId, issuedAt },
    signature,
  };
}

/** The statement's EIP-712 digest, as the SDK's `successionDigest`. */
export function successionDigest(chainId: number, s: AccountSuccession): Hex {
  return hashTypedData({
    domain: { name: 'Cofferdam Succession', version: '1', chainId },
    types: SUCCESSION_TYPES,
    primaryType: 'AccountSuccession',
    message: { ...s, issuedAt: s.issuedAt },
  });
}

/** What the check reads from Base. */
export interface SuccessionChain {
  /** `getAuthority(authorityId)` on `account`. */
  authority(account: Address, authorityId: bigint): Promise<{ module: Address; tier: number; active: boolean; config: Hex }>;
  /** Whether `account.isValidSignature(digest, signature)` answers the ERC-1271 magic value. */
  isValidSignature(account: Address, digest: Hex, signature: Hex): Promise<boolean>;
  /** `factory.getAddress(module, config, no permission, salt)`. */
  derive(factory: Address, module: Address, config: Hex, salt: Hex): Promise<Address>;
}

export { ERC1271_MAGIC };

/**
 * Check a succession statement; answers the previous generation it moves out
 * of. Throws `SuccessionError`. `generations` is current first.
 */
export async function checkSuccession(
  chain: SuccessionChain,
  generations: readonly PlaneGeneration[],
  chainId: number,
  statement: AccountSuccession,
  signature: Hex,
  nowS: number,
): Promise<PlaneGeneration> {
  if (statement.issuedAt < nowS - MAX_AGE_S || statement.issuedAt > nowS + SKEW_S) {
    throw new SuccessionError('stale', 'the statement is too old or from the future: sign it again');
  }
  const [current, ...previous] = generations;
  // Nothing to succeed while one generation is listed: refused before any read of Base.
  if (previous.length === 0) throw new SuccessionError('no_previous_generation', 'no earlier account generation is listed');
  if (!current || getAddress(current.factory) !== statement.successorFactory) {
    throw new SuccessionError('not_current_generation', 'the successor is not of the current generation');
  }
  if (statement.previous === statement.successor) throw new SuccessionError('not_same_genesis', 'an account cannot succeed itself');
  // The account takes the signing authority from the signature's first word: it must be the one the statement names.
  if (BigInt(signature.slice(0, 66)) !== statement.authorityId) {
    throw new SuccessionError('bad_signature', 'the signature is not by the authority the statement names');
  }
  const read = async <T>(p: Promise<T>): Promise<T> => {
    try {
      return await p;
    } catch {
      throw new SuccessionError('chain_unavailable', 'Base could not be read; retry');
    }
  };
  const a = await read(chain.authority(statement.previous, statement.authorityId));
  if (!a.active || a.tier !== TIER_HIGH) throw new SuccessionError('not_a_high', 'the signing authority is not an active High passkey');
  const digest = successionDigest(chainId, statement);
  if (!(await read(chain.isValidSignature(statement.previous, digest, signature)))) {
    throw new SuccessionError('bad_signature', 'the previous account does not sign this statement');
  }
  // The previous account is a listed earlier generation's for this passkey and salt...
  let from: PlaneGeneration | null = null;
  for (const g of previous) {
    if (getAddress(g.passkeyModule) !== getAddress(a.module)) continue;
    if ((await read(chain.derive(g.factory, a.module, a.config, statement.salt))) === statement.previous) {
      from = g;
      break;
    }
  }
  if (!from) throw new SuccessionError('not_same_genesis', 'the previous account is no listed earlier generation’s for this passkey');
  // ...and the successor is the current generation's for the same passkey and salt.
  const successor = await read(chain.derive(current.factory, current.passkeyModule, a.config, statement.salt));
  if (successor !== statement.successor) throw new SuccessionError('not_same_genesis', 'the successor does not carry the same genesis passkey');
  return from;
}
