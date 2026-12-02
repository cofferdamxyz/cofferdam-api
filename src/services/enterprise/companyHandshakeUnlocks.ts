// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * How a company member's match-only role in the Cofferdam app spends the
 * company's unlock: decision 0106 question 9, ruled 2026-12-02 by the founder
 * with every recommendation of the workspace's
 * `docs/product/cofferdam-ai-company-unlocks.md`.
 *
 * **Design C, the job carries its payer.** The company is fixed when the member
 * posts the match-only role, and the role's one unlock is held from that
 * company's ledger when its waves start, spent at the first worker's accept and
 * released when the role ends with no accept. The ledger side is built:
 * `UnlockLedger.holdForRole`, `spendForRole`, `releaseForRole` and
 * `carrySpentUnlock` (`unlocks.ts`), with who may hold (an active `recruiter` or
 * `it_admin`) checked there.
 *
 * **Not built, and the interface below is its seam:**
 * - the app-side membership link (§2 of the reference design): a tag keyed per
 *   company on the identity the plane migrates by (question 7), never an address,
 *   a nullifier or a binding, through which the plane knows the member's company
 *   pseudonym when they post from the app;
 * - the role's payer in the job request's store, and its outbox calling the
 *   ledger with the role as the key until acknowledged (§4);
 * - an optional monthly cap per member or per department, set by `it_admin`
 *   (question 4);
 * - what the worker sees before accepting: the company's verified name from its
 *   domain proof and the company's own hirer record (question 5);
 * - closing a leaver's open roles at the membership's end (question 6), and the
 *   company-scoped inbox a member hires from after the choice (question 8),
 *   checked against XMTP 8's identity model before any build.
 */

import type { HoldResult, ReleaseResult, RoleSpendResult } from './unlocks.js';

export interface CompanyRole {
  /** The match-only role, opaque: the idempotency key of its hold, spend and release. */
  roleRef: string;
  /** The company it was posted for (design C: fixed at posting). */
  companyAnchor: string;
}

/**
 * The app's side of a company role, over the membership link: resolves who is
 * posting and drives the ledger at the role's events. No implementation until
 * the membership link exists.
 */
export interface CompanyRoleUnlocks {
  /** The member posts the role and its waves start: no unlock, no posting. */
  onRolePosted(role: CompanyRole, now: Date): Promise<HoldResult | { status: 'not_a_member' }>;
  /** A worker accepts: the first spends the held unit, the rest cost nothing. */
  onAccept(role: CompanyRole, counterpartRef: string, now: Date): Promise<RoleSpendResult>;
  /** The role ends with no accept, or its poster leaves the company. */
  onRoleEnded(role: CompanyRole, now: Date): Promise<ReleaseResult>;
}
