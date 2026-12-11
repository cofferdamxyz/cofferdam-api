// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * What the Verified statement's route reads about the account's passport
 * binding besides `isAccountBound` (workspace decision 0087 question 20, ruled
 * 2026-12-11; decision 0086 rule 9 and its note in Status): whether the
 * account's identifier has a re-bind pending, and the seam for 0087 rule 4's
 * Report ban. The route refuses in either case instead of signing
 * `bound: false`.
 *
 * The registry is the one `readAccountBound` reads on the same chain: that
 * chain's `CofferdamIdentityRegistry` (account → `accountToIdentifier`, a
 * bytes32, → `pendingRebind`), else its `NullifierRegistry` (Base Sepolia's
 * Self registry until the cut-over, decision 0080: `accountToNullifier`, a
 * uint256, → `pendingRebind`). The identifier is read into memory only: it is
 * never logged, kept or answered (`services/identityLog.ts`'s rule).
 */

import type { Abi, Address } from 'viem';

import { chainContext } from '../../chain/chains.js';
import { DEPLOYMENTS_BY_CHAIN } from '../../chain/deployments.js';
import type { Env } from '../../env.js';

/** The two reads, per registry: the account's identifier, then the identifier's pending re-bind. */
export const IDENTITY_REGISTRY_REBIND_ABI = [
  { type: 'function', name: 'accountToIdentifier', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'bytes32' }] },
  {
    type: 'function',
    name: 'pendingRebind',
    stateMutability: 'view',
    inputs: [{ name: 'identifier', type: 'bytes32' }],
    outputs: [
      { name: 'oldAccount', type: 'address' },
      { name: 'newAccount', type: 'address' },
      { name: 'readyAt', type: 'uint48' },
      { name: 'adapter', type: 'address' },
    ],
  },
] as const;

export const NULLIFIER_REGISTRY_REBIND_ABI = [
  { type: 'function', name: 'accountToNullifier', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint256' }] },
  {
    type: 'function',
    name: 'pendingRebind',
    stateMutability: 'view',
    inputs: [{ name: 'nullifier', type: 'uint256' }],
    outputs: [
      { name: 'newAccount', type: 'address' },
      { name: 'readyAt', type: 'uint48' },
    ],
  },
] as const;

/** The one call this file makes of a node (viem's `readContract`, narrowed so a test can fake it). */
export interface ContractReader {
  readContract(args: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }): Promise<unknown>;
}

export type IdentityRegistryKind = 'identity' | 'nullifier';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * Whether `account`'s identifier has a re-bind pending on `registry`: false
 * for an account with no identifier, true while `pendingRebind` names a new
 * account (whether or not its delay has passed: until `finalizeRebind` or
 * `cancelRebind` clears it, the passport's holder is contested). Throws when
 * the node cannot answer.
 */
export async function rebindPendingOn(reader: ContractReader, kind: IdentityRegistryKind, registry: Address, account: Address): Promise<boolean> {
  if (kind === 'identity') {
    const abi = IDENTITY_REGISTRY_REBIND_ABI as unknown as Abi;
    const identifier = (await reader.readContract({ address: registry, abi, functionName: 'accountToIdentifier', args: [account] })) as string;
    if (/^0x0*$/.test(identifier)) return false;
    const p = (await reader.readContract({ address: registry, abi, functionName: 'pendingRebind', args: [identifier] })) as readonly unknown[];
    return String(p[1]).toLowerCase() !== ZERO_ADDRESS;
  }
  const abi = NULLIFIER_REGISTRY_REBIND_ABI as unknown as Abi;
  const nullifier = (await reader.readContract({ address: registry, abi, functionName: 'accountToNullifier', args: [account] })) as bigint;
  if (nullifier === 0n) return false;
  const p = (await reader.readContract({ address: registry, abi, functionName: 'pendingRebind', args: [nullifier] })) as readonly unknown[];
  return String(p[0]).toLowerCase() !== ZERO_ADDRESS;
}

/** `rebindPendingOn` against the chain the session names, on the registry `readAccountBound` reads there; throws when it cannot be read. */
export async function readRebindPending(env: Env, account: Address, chainId: number, tables = DEPLOYMENTS_BY_CHAIN): Promise<boolean> {
  const chain = chainContext(env, chainId, tables);
  const identity = chain?.deployments.CofferdamIdentityRegistry;
  const nullifier = chain?.deployments.NullifierRegistry;
  if (!chain || (!identity && !nullifier)) throw new Error(`no identity registry on chain ${chainId}`);
  const reader = chain.client as unknown as ContractReader;
  return identity ? rebindPendingOn(reader, 'identity', identity.address, account) : rebindPendingOn(reader, 'nullifier', nullifier!.address, account);
}

/**
 * The seam for 0087 rule 4's Report ban, which is not built: an identifier a
 * reviewed Report bars gets no statement. Always false today; once the ban
 * exists it answers from it, and throws when it cannot be read.
 */
export function readReportBanned(_env: Env, _account: Address, _chainId: number): Promise<boolean> {
  return Promise.resolve(false);
}
