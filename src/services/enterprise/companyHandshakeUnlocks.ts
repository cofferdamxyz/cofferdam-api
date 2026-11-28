// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * How a company member's handshake in the Cofferdam app spends the company's
 * unlock: an INTERFACE ONLY, with no implementation, until decision 0106
 * question 9 is ruled (build plan D1: "It is ruled before this step").
 *
 * What is open: the member acts in the app as themselves, with their own
 * identity, and the plane must tie that handshake to a company's balance without
 * putting a company or worker address anywhere a consumer surface reads it, and
 * without letting one identity spend for a company it does not belong to.
 * The design write-up is the workspace's
 * `docs/product/cofferdam-ai-company-unlocks.md` (Session E of 2026-11-28).
 *
 * What an implementation will do once ruled: resolve the handshake to the
 * company and check the member may spend for it (by the rule the founder
 * picks), then call `UnlockLedger.spend` with the handshake as the idempotency
 * key, so a retried accept spends once. Nothing here is routed.
 */

import type { SpendResult } from './unlocks.js';

export interface HandshakeUnlockRequest {
  /** The handshake the worker accepted: the spend's idempotency key. Opaque. */
  handshakeRef: string;
  /** The job the handshake was for. Opaque, never an escrow address. */
  jobRef: string;
  /** The worker it unlocks, as the handshake names them. Opaque, never an address. */
  counterpartRef: string;
}

export type HandshakeUnlockOutcome =
  | ({ companyAnchor: string } & SpendResult)
  /** The handshake was the member's own, not on behalf of a company. */
  | { status: 'not_company_handshake' }
  /** The member may not spend this company's unlocks. */
  | { status: 'not_authorized' };

export interface CompanyHandshakeUnlocks {
  spendForAcceptedHandshake(request: HandshakeUnlockRequest, now: Date): Promise<HandshakeUnlockOutcome>;
}
