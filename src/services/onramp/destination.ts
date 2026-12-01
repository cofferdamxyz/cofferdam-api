// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The seam where an onramp's destination is proven to be the caller's
 * (workspace decision 0100 rule 5; 0059 rules 3 to 5): the phone derives a
 * fresh funding address of its set and signs a ramp-link statement,
 * `cofferdam-ramp-link-v1`, with the keys of 0083 rule 3 as amended by 0086.
 *
 * **Nothing implements it.** The statement is in no SDK type and the one-time
 * accounts are not on mainnet, so `destinationVerifierOf` answers null and the
 * order route refuses (`503 destination_proof_unbuilt`) before any call to
 * Coinbase. No address from a body is trusted, and there is no bypass, for a
 * test order either.
 *
 * Who builds it must hold (it is the only check on where the money goes: the
 * session and its proof do not cover the body):
 * - the address is recomputed from anchored keys, never from keys in the
 *   proof; it is the identity's own, at the next unused funding index or the
 *   one a lapsed order already linked; never a canonical account, a receive
 *   address or a contract of ours or of the token;
 * - the statement binds the provider, the account's identity, the address, the
 *   chain the order is on (Base, whatever chain the session is on), an expiry
 *   and a use that is claimed atomically, so two orders never share one proof;
 *   after a failed order only the same address may follow;
 * - its domain is its own, so it replays neither as an accept proof, nor as
 *   `RegisterAddress` (`POST /v1/handles/:label/addresses`, whose arithmetic it
 *   can share), nor for another ramp; a frozen or released key signs nothing;
 * - the proof is bounded and read strictly, and no error or line carries it;
 * - the address joins 0083 R10's map with role `funding` and source `ramp`, and
 *   that map and these orders stay unjoinable by a read of either.
 */

import type { Address } from 'viem';

import type { Env } from '../../env.js';

export interface DestinationClaim {
  provider: 'cdp-onramp';
  /** The canonical account the session is pinned to. */
  account: Address;
  destination: Address;
  /** As the phone sent it: the verifier reads its shape and refuses anything else in it. */
  proof: unknown;
  now: number;
}

export interface DestinationVerifier {
  /** Exactly true when the destination is proven; anything else refuses, a throw too (503). */
  verify(claim: DestinationClaim): Promise<boolean>;
}

export function destinationVerifierOf(_env: Env): DestinationVerifier | null {
  return null;
}
