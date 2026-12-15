// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a signed authorization was used on Base (workspace decision 0136 C6.6 and C6.7): USDC (FiatToken v2.2)
 * emits `AuthorizationUsed(authorizer, nonce)` when `transferWithAuthorization` spends one, and answers the same through
 * `authorizationState(authorizer, nonce)`. A receipt says "settled" only after this says used; until then it says
 * "reported by the merchant". The same answer feeds the ledger: used counts as spent for good, unused after
 * `valid_before` releases the hold.
 *
 * `rpcAuthorizationWatcher` reads `authorizationState` through a viem client on the pinned network's node; it finds no
 * transaction hash (that needs a log search over a block range), so a settled receipt keeps the merchant's reported
 * transaction for the app's own lookup. Nothing here reaches a model or a card (rule 6).
 *
 * `authorizationState` is also true after `cancelAuthorization(authorizer, nonce, …)`, so it cannot tell a used nonce
 * from a cancelled one. Only the authorizer can cancel (the call carries its signature over the nonce), and Cofferdam's
 * app never builds a cancellation (`cofferdam-app/src/lib/x402` signs only `TransferWithAuthorization`), so for our
 * rows true is read as used. Should a cancel path ever be added, "settled" must wait for an `AuthorizationUsed` log
 * (C6.7) instead of this state.
 */

import { createPublicClient, http, type Address, type Hex } from 'viem';

import type { Env } from '../../env.js';
import { PINNED_USDC, X402_NETWORK } from './policy.js';

/** `used: null` when the chain could not be read: nothing changes then. */
export interface AuthorizationWatcher {
  used(token: Address, authorizer: Address, nonce: Hex): Promise<{ used: boolean; tx?: string | null } | null>;
}

export const AUTHORIZATION_STATE_ABI = [
  {
    type: 'function',
    name: 'authorizationState',
    stateMutability: 'view',
    inputs: [
      { name: 'authorizer', type: 'address' },
      { name: 'nonce', type: 'bytes32' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

/** The slice of a viem public client the watcher reads with. */
export interface ContractReader {
  readContract(args: { address: Address; abi: typeof AUTHORIZATION_STATE_ABI; functionName: 'authorizationState'; args: readonly [Address, Hex] }): Promise<boolean>;
}

export function rpcAuthorizationWatcher(reader: ContractReader): AuthorizationWatcher {
  return {
    async used(token, authorizer, nonce) {
      try {
        const used = await reader.readContract({ address: token, abi: AUTHORIZATION_STATE_ABI, functionName: 'authorizationState', args: [authorizer, nonce] });
        return { used: used === true, tx: null };
      } catch {
        return null;
      }
    },
  };
}

/** The env's watcher on the pinned network: Base Sepolia's node (`BASE_SEPOLIA_RPC_URL`); none for a network not enabled. */
export function envAuthorizationWatcher(env: Pick<Env, 'BASE_SEPOLIA_RPC_URL'>): AuthorizationWatcher | null {
  if (X402_NETWORK !== 'eip155:84532' || !PINNED_USDC[X402_NETWORK]?.enabled || !env.BASE_SEPOLIA_RPC_URL) return null;
  const client = createPublicClient({ transport: http(env.BASE_SEPOLIA_RPC_URL, { timeout: 5_000 }) });
  return rpcAuthorizationWatcher(client as unknown as ContractReader);
}
