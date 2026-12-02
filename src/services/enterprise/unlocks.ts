// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The unlock ledger (workspace decision 0103 rule 6, decision 0106 rules 12, 13
 * and 16; build plan `docs/runbooks/cofferdam-ai-build.md`, step D1), as the
 * founder ruled it on 2026-12-02 (0103 questions 6 and 7; 0106 question 9 with
 * every recommendation of `docs/product/cofferdam-ai-company-unlocks.md`).
 *
 * A company holds unlocks in lots (`migrations/enterprise/0003_unlock_ledger.sql`):
 * - **grant**: 0103's one-time grant of 5 per company, never renewed, never expiring;
 * - **plan**: a calendar month's included unlocks (Team 5, Enterprise by
 *   contract), valid for 60 days, so each month's roll over once;
 * - **pack**: a bought pack of 5, 15 or 40, valid 12 months, refundable within
 *   14 days while untouched (0103 question 6);
 * - **review_credit**: one unlock back when the company reviews the worker a role
 *   unlocked, valid 12 months, until stage 2 of the go to market (0103 question 7).
 *
 * **One unlock per role** (0106 question 9, question 1 (d)): a match-only role
 * holds one unit when it is posted and its waves start (`holdForRole`; no unlock,
 * no posting), spends it at the first worker's accept (`spendForRole`; later
 * accepts on the role cost nothing) and releases it when the role ends with no
 * accept (`releaseForRole`). Only an active `recruiter` or `it_admin` holds for a
 * company (question 4). A held unit is spent or released as if its lot had not
 * expired, and counts as used for a pack's refund (question 2). A leaver's role
 * re-posted within 14 days carries its spent unlock (`carrySpentUnlock`,
 * question 6). Every hold, spend, release, carry and credit is in the audit log
 * with the member's pseudonym, the role, the time and the source, never the
 * worker.
 *
 * **The order units are held in:** plan lots by earliest expiry, then packs and
 * review credits by earliest expiry, then the grant last, since it never
 * expires (the founder's choice of 2026-12-02).
 *
 * **Credit back:** one per spent unlock, a review's or escrow-fee credit, never
 * both (0103 question 7's "also to rule"). Escrow-fee credit is the pack's unit
 * price, for a bought unlock followed by a funded escrow with the same worker:
 * never a refund, never paid out (0106 rule 13).
 *
 * The rules are pure functions below; `UnlockLedger` applies them over a
 * repository (`pgUnlockStore.ts` on Postgres) in one transaction per change that
 * locks the company's row, each change idempotent by its key. What ties a member's
 * role to their company in the app is not here: `companyHandshakeUnlocks.ts`.
 *
 * Wallet isolation: roles, workers and jobs are opaque references, never an
 * address (`assertOpaqueRef`, and the schema's `opaque_ref` domain).
 */

import { assertOpaqueRef, EnterpriseInputError } from './sql.js';
import { MARKET_CURRENCY, isPackSize, type Market, type Money, type PackSize } from './plans.js';

// ─────────────────────────────────────────────────────────────────────
// The numbers
// ─────────────────────────────────────────────────────────────────────

/** 0103 rule 6, ruled 2026-11-27. */
export const FREE_GRANT_UNLOCKS = 5;
/** A month's plan unlocks last 60 days: rolled over once (0106 rule 16). */
export const PLAN_LOT_DAYS = 60;
/** 0103 question 6, ruled 2026-12-02: bought unlocks last 12 months. */
export const PACK_VALIDITY_MONTHS = 12;
/** 0103 question 6, ruled 2026-12-02: an untouched pack is refundable within 14 days. */
export const PACK_REFUND_DAYS = 14;
/** Ruled 2026-12-02: a review credit lasts as long as a bought unlock. */
export const REVIEW_CREDIT_VALIDITY_MONTHS = 12;
/** 0106 question 9 (question 6 of the reference design): a re-post within 14 days carries the spent unlock. */
export const CARRY_DAYS = 14;
/** 0106 question 9 (question 4): who may hold a company's unlocks. */
export const SPENDING_ROLES = ['recruiter', 'it_admin'] as const;

export interface LedgerPolicy {
  /**
   * Whether a review gives an unlock back. True until stage 2 of the go to market
   * (0103 question 7, ruled 2026-12-02); after it a review returns escrow-fee
   * credit instead, which is not built, so turning this off refuses the credit.
   */
  reviewCreditBack: boolean;
}

export const DEFAULT_LEDGER_POLICY: LedgerPolicy = { reviewCreditBack: true };

// ─────────────────────────────────────────────────────────────────────
// Records
// ─────────────────────────────────────────────────────────────────────

export type LotSource = 'grant' | 'plan' | 'pack' | 'review_credit';

export interface UnlockLot {
  lotId: string;
  companyAnchor: string;
  source: LotSource;
  quantity: number;
  /** Units not yet spent, expired or refunded, held ones included. */
  remaining: number;
  /** Units held by roles waiting for their first accept. */
  held: number;
  grantedAt: Date;
  /** Null for the grant, which never expires. */
  expiresAt: Date | null;
  periodStart: Date | null;
  /** A pack's purchase: what the whole pack cost, and whether at a launch price. */
  price: Money | null;
  launchPrice: boolean | null;
  stripeRef: string | null;
  closedAt: Date | null;
  closedReason: 'expired' | 'refunded' | null;
}

export type NewLot = Omit<UnlockLot, 'lotId' | 'remaining' | 'held' | 'closedAt' | 'closedReason'>;

export type EntryKind = 'grant' | 'plan_issue' | 'pack_purchase' | 'review_credit' | 'spend' | 'expire' | 'refund';

export interface LedgerEntry {
  entryId: number;
  companyAnchor: string;
  lotId: string;
  kind: EntryKind;
  delta: number;
  idempotencyKey: string;
  /** A spend's role. */
  jobRef: string | null;
  /** A spend's worker: the role's first accept. */
  counterpartRef: string | null;
  spendEntryId: number | null;
  createdAt: Date;
}

export type NewEntry = Omit<LedgerEntry, 'entryId'>;

export type HoldStatus = 'held' | 'spent' | 'released';

export interface UnlockHold {
  holdId: string;
  companyAnchor: string;
  roleRef: string;
  lotId: string;
  memberPseudonym: string;
  status: HoldStatus;
  heldAt: Date;
  settledAt: Date | null;
  spendEntryId: number | null;
  carriedFrom: string | null;
}

export type NewHold = Omit<UnlockHold, 'holdId'>;

export interface FeeCredit {
  creditId: string;
  companyAnchor: string;
  spendEntryId: number;
  counterpartRef: string;
  jobRef: string;
  amount: Money;
  status: 'open' | 'applied' | 'void';
  createdAt: Date;
}

export type NewFeeCredit = Omit<FeeCredit, 'creditId' | 'status'>;

/** Where a hold, spend or release came from, for the audit log. */
export type LedgerSource = 'app' | 'partner';

/** One audit line of a ledger change: never the worker, never an address. */
export interface LedgerAudit {
  companyAnchor: string;
  at: Date;
  /** The member's company pseudonym, or null for the plane itself (an expiry, a sweep). */
  memberPseudonym: string | null;
  action: 'unlock.hold' | 'unlock.spend' | 'unlock.release' | 'unlock.carry' | 'unlock.review_credit' | 'unlock.fee_credit';
  roleRef: string | null;
  source: LedgerSource | 'plane';
}

// ─────────────────────────────────────────────────────────────────────
// Pure rules
// ─────────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;

export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * DAY_MS);
}

/** Calendar months in UTC, the day clamped to the target month's last (31 Jan + 1 = 28/29 Feb). */
export function addMonths(d: Date, months: number): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()),
  );
}

/** The first instant of `d`'s UTC month. */
export function monthStart(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

export function planLotExpiry(periodStart: Date): Date {
  return addDays(periodStart, PLAN_LOT_DAYS);
}

export function packExpiry(purchasedAt: Date): Date {
  return addMonths(purchasedAt, PACK_VALIDITY_MONTHS);
}

export function reviewCreditExpiry(creditedAt: Date): Date {
  return addMonths(creditedAt, REVIEW_CREDIT_VALIDITY_MONTHS);
}

/** Units a role can hold from this lot now: started, not closed, not expired, not already held. */
export function available(lot: UnlockLot, now: Date): number {
  if (lot.closedAt !== null || lot.grantedAt > now) return 0;
  if (lot.expiresAt !== null && lot.expiresAt <= now) return 0;
  return lot.remaining - lot.held;
}

export function isLive(lot: UnlockLot, now: Date): boolean {
  return available(lot, now) > 0;
}

function rank(source: LotSource): number {
  return source === 'plan' ? 0 : source === 'grant' ? 2 : 1;
}

/** The live lots in the order units are held from (see the header). */
export function spendOrder(lots: readonly UnlockLot[], now: Date): UnlockLot[] {
  return lots
    .filter((l) => isLive(l, now))
    .sort((a, b) => {
      const r = rank(a.source) - rank(b.source);
      if (r !== 0) return r;
      const ea = a.expiresAt?.getTime() ?? Infinity;
      const eb = b.expiresAt?.getTime() ?? Infinity;
      if (ea !== eb) return ea - eb;
      const g = a.grantedAt.getTime() - b.grantedAt.getTime();
      if (g !== 0) return g;
      return a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0;
    });
}

export interface UnlockBalance {
  /** What a new role can hold now. */
  total: number;
  bySource: Record<LotSource, number>;
  /** Units held by open roles, still the company's until their first accept or their end. */
  held: number;
  /** The soonest expiry among units that can still be held, and how many lapse then. */
  nextExpiry: { at: Date; unlocks: number } | null;
}

/** The unlock balance card (build plan B2). */
export function balanceOf(lots: readonly UnlockLot[], now: Date): UnlockBalance {
  const bySource: Record<LotSource, number> = { grant: 0, plan: 0, pack: 0, review_credit: 0 };
  let held = 0;
  let next: { at: Date; unlocks: number } | null = null;
  for (const lot of lots) {
    if (lot.closedAt === null) held += lot.held;
    const free = available(lot, now);
    if (free <= 0) continue;
    bySource[lot.source] += free;
    if (lot.expiresAt) {
      if (!next || lot.expiresAt < next.at) next = { at: lot.expiresAt, unlocks: free };
      else if (lot.expiresAt.getTime() === next.at.getTime()) next.unlocks += free;
    }
  }
  const total = bySource.grant + bySource.plan + bySource.pack + bySource.review_credit;
  return { total, bySource, held, nextExpiry: next };
}

export type RefundRefusal = 'not_a_pack' | 'touched' | 'window_closed' | 'closed';

/** 0103 question 6: a pack is refundable while untouched (nothing spent or held) and within 14 days of purchase. */
export function refundCheck(lot: UnlockLot, now: Date): { ok: true } | { ok: false; reason: RefundRefusal } {
  if (lot.source !== 'pack') return { ok: false, reason: 'not_a_pack' };
  if (lot.closedAt !== null) return { ok: false, reason: 'closed' };
  if (lot.remaining !== lot.quantity || lot.held !== 0) return { ok: false, reason: 'touched' };
  if (now.getTime() >= addDays(lot.grantedAt, PACK_REFUND_DAYS).getTime()) return { ok: false, reason: 'window_closed' };
  return { ok: true };
}

/**
 * What one unlock from this lot is worth as escrow-fee credit: the share of the
 * pack's price paid for it, rounded down. Only a bought unlock carries value;
 * the grant, a plan's included unlocks and a review credit earn none (ruled
 * 2026-12-02).
 */
export function feeCreditValue(lot: UnlockLot): Money | null {
  if (lot.source !== 'pack' || !lot.price) return null;
  const minor = Math.floor(lot.price.minor / lot.quantity);
  return minor > 0 ? { currency: lot.price.currency, minor } : null;
}

// ─────────────────────────────────────────────────────────────────────
// The repository the ledger runs over
// ─────────────────────────────────────────────────────────────────────

/** Reads and writes inside one transaction. */
export interface UnlockLedgerTx {
  /** Locks the company's row for the transaction and answers its market; null when it does not exist. */
  lockCompany(companyAnchor: string): Promise<{ market: Market } | null>;
  /** Whether the pseudonym is an active member of the company with one of `SPENDING_ROLES`. */
  memberMaySpend(companyAnchor: string, memberPseudonym: string): Promise<boolean>;
  /** Whether the pseudonym is an active member of the company, whatever their roles. */
  memberIsActive(companyAnchor: string, memberPseudonym: string): Promise<boolean>;
  entryByKey(idempotencyKey: string): Promise<LedgerEntry | null>;
  entry(entryId: number): Promise<LedgerEntry | null>;
  /** The company's lots not closed, locked for update. */
  openLots(companyAnchor: string): Promise<UnlockLot[]>;
  lot(lotId: string): Promise<UnlockLot | null>;
  lotByStripeRef(stripeRef: string): Promise<UnlockLot | null>;
  grantLot(companyAnchor: string): Promise<UnlockLot | null>;
  planLot(companyAnchor: string, periodStart: Date): Promise<UnlockLot | null>;
  insertLot(lot: NewLot): Promise<UnlockLot>;
  updateLot(lotId: string, counts: { remaining: number; held: number }, closed?: { at: Date; reason: 'expired' | 'refunded' }): Promise<void>;
  appendEntry(entry: NewEntry): Promise<LedgerEntry>;
  holdForRole(companyAnchor: string, roleRef: string): Promise<UnlockHold | null>;
  holdCarriedFrom(holdId: string): Promise<UnlockHold | null>;
  insertHold(hold: NewHold): Promise<UnlockHold>;
  settleHold(holdId: string, status: 'spent' | 'released', at: Date, spendEntryId: number | null): Promise<void>;
  reviewCreditFor(spendEntryId: number): Promise<LedgerEntry | null>;
  feeCreditFor(spendEntryId: number): Promise<FeeCredit | null>;
  insertFeeCredit(credit: NewFeeCredit): Promise<FeeCredit>;
  audit(line: LedgerAudit): Promise<void>;
}

export interface UnlockLedgerRepository {
  transaction<T>(fn: (tx: UnlockLedgerTx) => Promise<T>): Promise<T>;
  /** Every lot of the company, closed ones included. */
  lots(companyAnchor: string): Promise<UnlockLot[]>;
  /** The company's spends, oldest first. */
  spends(companyAnchor: string): Promise<LedgerEntry[]>;
}

// ─────────────────────────────────────────────────────────────────────
// The ledger
// ─────────────────────────────────────────────────────────────────────

export class LedgerError extends Error {
  constructor(
    readonly code: 'unknown_company' | 'idempotency_conflict' | 'bad_input',
    message: string,
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}

export type GrantResult = { status: 'granted' | 'already_granted'; lotId: string };
export type IssueResult = { status: 'issued' | 'already_issued'; lotId: string } | { status: 'none' };
export type PurchaseResult = { status: 'recorded' | 'already_recorded'; lotId: string; expiresAt: Date };
export type HoldResult =
  | { status: 'held' | 'spent'; holdId: string; lotId: string; source: LotSource; replayed: boolean }
  | { status: 'insufficient' }
  | { status: 'refused'; reason: 'not_authorized' | 'role_ended' };
export type RoleSpendResult =
  | { status: 'spent'; entryId: number; lotId: string; source: LotSource; replayed: boolean }
  | { status: 'refused'; reason: 'no_hold' | 'role_ended' };
export type ReleaseResult = { status: 'released'; replayed: boolean } | { status: 'refused'; reason: 'no_hold' | 'already_spent' };
export type CarryResult =
  | { status: 'carried'; holdId: string; replayed: boolean }
  | {
      status: 'refused';
      reason: 'no_hold' | 'not_spent' | 'poster_still_member' | 'window_closed' | 'not_authorized' | 'already_carried' | 'role_exists';
    };
export type ReviewCreditResult =
  | { status: 'credited'; lotId: string; entryId: number; replayed: boolean }
  | { status: 'refused'; reason: 'not_a_spend' | 'fee_credited' | 'review_credit_ended' };
export type FeeCreditResult =
  | { status: 'credited'; credit: FeeCredit; replayed: boolean }
  | { status: 'refused'; reason: 'not_a_spend' | 'other_worker' | 'already_credited' | 'review_credited' | 'unpaid_unlock' };
export type RefundResult =
  | { status: 'refunded'; refund: Money; unlocks: number; replayed: boolean }
  | { status: 'refused'; reason: RefundRefusal | 'unknown_lot' };

export class UnlockLedger {
  constructor(
    private readonly repo: UnlockLedgerRepository,
    private readonly policy: LedgerPolicy = DEFAULT_LEDGER_POLICY,
  ) {}

  /** 0103's one-time grant, at the domain proof that creates the company. Once per company, ever. */
  async grantFreeUnlocks(companyAnchor: string, now: Date): Promise<GrantResult> {
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      const existing = await tx.grantLot(companyAnchor);
      if (existing) return { status: 'already_granted', lotId: existing.lotId };
      const lot = await tx.insertLot({
        companyAnchor,
        source: 'grant',
        quantity: FREE_GRANT_UNLOCKS,
        grantedAt: now,
        expiresAt: null,
        periodStart: null,
        price: null,
        launchPrice: null,
        stripeRef: null,
      });
      await tx.appendEntry(entry(lot, 'grant', FREE_GRANT_UNLOCKS, `grant:${companyAnchor}`, now));
      return { status: 'granted', lotId: lot.lotId };
    });
  }

  /**
   * A calendar month's included unlocks (Team's 5, an Enterprise contract's
   * number), valid 60 days from the month's first instant (UTC). The caller
   * issues once for each month a subscription is live, whatever its billing
   * interval, so a yearly Team gets 5 a month and an interval switch inside a
   * month issues nothing more: once per company and month. A plan with none
   * issues nothing.
   */
  async issuePlanUnlocks(input: { companyAnchor: string; periodStart: Date; quantity: number; now: Date }): Promise<IssueResult> {
    const { companyAnchor, periodStart, quantity, now } = input;
    if (!Number.isInteger(quantity) || quantity < 0) throw new LedgerError('bad_input', 'quantity must be a whole number');
    if (periodStart.getTime() !== monthStart(periodStart).getTime()) {
      throw new LedgerError('bad_input', 'periodStart must be the first instant of a UTC month');
    }
    if (quantity === 0) return { status: 'none' };
    const expiresAt = planLotExpiry(periodStart);
    if (expiresAt <= now) throw new LedgerError('bad_input', 'the period has already lapsed');
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      const existing = await tx.planLot(companyAnchor, periodStart);
      if (existing) return { status: 'already_issued', lotId: existing.lotId };
      const lot = await tx.insertLot({
        companyAnchor,
        source: 'plan',
        quantity,
        grantedAt: periodStart,
        expiresAt,
        periodStart,
        price: null,
        launchPrice: null,
        stripeRef: null,
      });
      await tx.appendEntry(entry(lot, 'plan_issue', quantity, `plan:${companyAnchor}:${periodStart.toISOString()}`, now));
      return { status: 'issued', lotId: lot.lotId };
    });
  }

  /**
   * A pack bought through Stripe Checkout, recorded from the webhook (build plan
   * D2): `stripeRef` is the Checkout Session or Payment Intent, one lot each.
   * `price` is what was paid for the whole pack, in the company's market currency.
   */
  async recordPackPurchase(input: {
    companyAnchor: string;
    size: number;
    price: Money;
    launchPrice: boolean;
    stripeRef: string;
    now: Date;
  }): Promise<PurchaseResult> {
    const { companyAnchor, size, price, launchPrice, stripeRef, now } = input;
    if (!isPackSize(size)) throw new LedgerError('bad_input', 'a pack holds 5, 15 or 40 unlocks');
    if (!Number.isInteger(price.minor) || price.minor < 0) throw new LedgerError('bad_input', 'price must be whole minor units');
    checkRef('stripeRef', stripeRef);
    return this.repo.transaction(async (tx) => {
      const { market } = await lockOrThrow(tx, companyAnchor);
      if (price.currency !== MARKET_CURRENCY[market]) {
        throw new LedgerError('bad_input', `a company in market ${market} pays in ${MARKET_CURRENCY[market]}`);
      }
      const existing = await tx.lotByStripeRef(stripeRef);
      if (existing) {
        if (
          existing.companyAnchor !== companyAnchor ||
          existing.quantity !== size ||
          existing.price?.currency !== price.currency ||
          existing.price.minor !== price.minor
        ) {
          throw new LedgerError('idempotency_conflict', 'stripeRef was recorded for another purchase');
        }
        return { status: 'already_recorded', lotId: existing.lotId, expiresAt: existing.expiresAt ?? packExpiry(existing.grantedAt) };
      }
      const expiresAt = packExpiry(now);
      const lot = await tx.insertLot({
        companyAnchor,
        source: 'pack',
        quantity: size satisfies PackSize,
        grantedAt: now,
        expiresAt,
        periodStart: null,
        price,
        launchPrice,
        stripeRef,
      });
      await tx.appendEntry(entry(lot, 'pack_purchase', size, `pack:${stripeRef}`, now));
      return { status: 'recorded', lotId: lot.lotId, expiresAt };
    });
  }

  /**
   * Holds one unit for a match-only role when it is posted and its waves start
   * (0106 question 9). Only an active `recruiter` or `it_admin` of the company may
   * hold. Never gated by the AI budget (0106 rule 12). Idempotent by role.
   */
  async holdForRole(input: {
    companyAnchor: string;
    roleRef: string;
    memberPseudonym: string;
    source: LedgerSource;
    now: Date;
  }): Promise<HoldResult> {
    const { companyAnchor, roleRef, memberPseudonym, source, now } = input;
    checkRef('roleRef', roleRef);
    checkRef('memberPseudonym', memberPseudonym);
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      if (!(await tx.memberMaySpend(companyAnchor, memberPseudonym))) return { status: 'refused', reason: 'not_authorized' };
      const prior = await tx.holdForRole(companyAnchor, roleRef);
      if (prior) {
        if (prior.status === 'released') return { status: 'refused', reason: 'role_ended' };
        const lot = await lotOrThrow(tx, prior.lotId);
        return { status: prior.status, holdId: prior.holdId, lotId: prior.lotId, source: lot.source, replayed: true };
      }
      const [lot] = spendOrder(await tx.openLots(companyAnchor), now);
      if (!lot) return { status: 'insufficient' };
      await tx.updateLot(lot.lotId, { remaining: lot.remaining, held: lot.held + 1 });
      const hold = await tx.insertHold({
        companyAnchor,
        roleRef,
        lotId: lot.lotId,
        memberPseudonym,
        status: 'held',
        heldAt: now,
        settledAt: null,
        spendEntryId: null,
        carriedFrom: null,
      });
      await tx.audit({ companyAnchor, at: now, memberPseudonym, action: 'unlock.hold', roleRef, source });
      return { status: 'held', holdId: hold.holdId, lotId: lot.lotId, source: lot.source, replayed: false };
    });
  }

  /**
   * Spends the role's held unit at its first worker's accept (0103 rule 6 as
   * ruled 2026-12-02: "when the first matched worker accepts the role"). Later
   * accepts on the role answer the first spend and cost nothing. The unit is
   * spent even if its lot expired while held.
   */
  async spendForRole(input: { companyAnchor: string; roleRef: string; counterpartRef: string; source: LedgerSource; now: Date }): Promise<RoleSpendResult> {
    const { companyAnchor, roleRef, counterpartRef, source, now } = input;
    checkRef('roleRef', roleRef);
    checkRef('counterpartRef', counterpartRef);
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      const hold = await tx.holdForRole(companyAnchor, roleRef);
      if (!hold) return { status: 'refused', reason: 'no_hold' };
      if (hold.status === 'released') return { status: 'refused', reason: 'role_ended' };
      const lot = await lotOrThrow(tx, hold.lotId);
      if (hold.status === 'spent') {
        return { status: 'spent', entryId: hold.spendEntryId as number, lotId: hold.lotId, source: lot.source, replayed: true };
      }
      await tx.updateLot(lot.lotId, { remaining: lot.remaining - 1, held: lot.held - 1 });
      const e = await tx.appendEntry({
        ...entry(lot, 'spend', -1, `spend:${hold.holdId}`, now),
        jobRef: roleRef,
        counterpartRef,
      });
      await tx.settleHold(hold.holdId, 'spent', now, e.entryId);
      await tx.audit({ companyAnchor, at: now, memberPseudonym: hold.memberPseudonym, action: 'unlock.spend', roleRef, source });
      return { status: 'spent', entryId: e.entryId, lotId: lot.lotId, source: lot.source, replayed: false };
    });
  }

  /**
   * Releases the role's held unit: the role ended with no accept, or its poster
   * left the company (question 6). A unit released from a lot that expired while
   * it was held goes back to that lot and lapses at the next `expire`.
   */
  async releaseForRole(input: { companyAnchor: string; roleRef: string; source: LedgerSource | 'plane'; now: Date }): Promise<ReleaseResult> {
    const { companyAnchor, roleRef, source, now } = input;
    checkRef('roleRef', roleRef);
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      const hold = await tx.holdForRole(companyAnchor, roleRef);
      if (!hold) return { status: 'refused', reason: 'no_hold' };
      if (hold.status === 'spent') return { status: 'refused', reason: 'already_spent' };
      if (hold.status === 'released') return { status: 'released', replayed: true };
      const lot = await lotOrThrow(tx, hold.lotId);
      await tx.updateLot(lot.lotId, { remaining: lot.remaining, held: lot.held - 1 });
      await tx.settleHold(hold.holdId, 'released', now, null);
      await tx.audit({ companyAnchor, at: now, memberPseudonym: hold.memberPseudonym, action: 'unlock.release', roleRef, source });
      return { status: 'released', replayed: false };
    });
  }

  /**
   * A leaver's role, closed with its unlock spent, re-posted by `it_admin` under
   * another member within 14 days of closing: the new role carries the spent
   * unlock, so the company does not pay twice for one position (question 6).
   * `roleClosedAt` is when the plane closed the old role, at the membership's end;
   * a role whose poster is still an active member is refused, so only a leaver's
   * role is ever carried.
   */
  async carrySpentUnlock(input: {
    companyAnchor: string;
    fromRoleRef: string;
    toRoleRef: string;
    memberPseudonym: string;
    roleClosedAt: Date;
    source: LedgerSource;
    now: Date;
  }): Promise<CarryResult> {
    const { companyAnchor, fromRoleRef, toRoleRef, memberPseudonym, roleClosedAt, source, now } = input;
    checkRef('fromRoleRef', fromRoleRef);
    checkRef('toRoleRef', toRoleRef);
    checkRef('memberPseudonym', memberPseudonym);
    if (fromRoleRef === toRoleRef) throw new LedgerError('bad_input', 'a re-post is a new role');
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      const from = await tx.holdForRole(companyAnchor, fromRoleRef);
      if (!from) return { status: 'refused', reason: 'no_hold' };
      const existing = await tx.holdForRole(companyAnchor, toRoleRef);
      if (existing) {
        if (existing.carriedFrom === from.holdId) return { status: 'carried', holdId: existing.holdId, replayed: true };
        return { status: 'refused', reason: 'role_exists' };
      }
      if (from.status !== 'spent' || from.settledAt === null) return { status: 'refused', reason: 'not_spent' };
      if (await tx.memberIsActive(companyAnchor, from.memberPseudonym)) return { status: 'refused', reason: 'poster_still_member' };
      if (roleClosedAt < from.settledAt || roleClosedAt > now || now.getTime() >= addDays(roleClosedAt, CARRY_DAYS).getTime()) {
        return { status: 'refused', reason: 'window_closed' };
      }
      if (await tx.holdCarriedFrom(from.holdId)) return { status: 'refused', reason: 'already_carried' };
      if (!(await tx.memberMaySpend(companyAnchor, memberPseudonym))) return { status: 'refused', reason: 'not_authorized' };
      const hold = await tx.insertHold({
        companyAnchor,
        roleRef: toRoleRef,
        lotId: from.lotId,
        memberPseudonym,
        status: 'spent',
        heldAt: now,
        settledAt: now,
        spendEntryId: from.spendEntryId,
        carriedFrom: from.holdId,
      });
      await tx.audit({ companyAnchor, at: now, memberPseudonym, action: 'unlock.carry', roleRef: toRoleRef, source });
      return { status: 'carried', holdId: hold.holdId, replayed: false };
    });
  }

  /**
   * One unlock back for a review of the worker a role's spend unlocked (0103
   * rule 6), whatever the rating, until stage 2 (0103 question 7). Once per spend,
   * and never for a spend that earned escrow-fee credit. The review itself, the
   * worker's confirmation and the FTC disclosure are the review's flow.
   */
  async creditBackForReview(input: { companyAnchor: string; spendEntryId: number; now: Date }): Promise<ReviewCreditResult> {
    const { companyAnchor, spendEntryId, now } = input;
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      const spend = await tx.entry(spendEntryId);
      if (!spend || spend.kind !== 'spend' || spend.companyAnchor !== companyAnchor) return { status: 'refused', reason: 'not_a_spend' };
      const prior = await tx.reviewCreditFor(spendEntryId);
      if (prior) return { status: 'credited', lotId: prior.lotId, entryId: prior.entryId, replayed: true };
      if (!this.policy.reviewCreditBack) return { status: 'refused', reason: 'review_credit_ended' };
      if (await tx.feeCreditFor(spendEntryId)) return { status: 'refused', reason: 'fee_credited' };
      const lot = await tx.insertLot({
        companyAnchor,
        source: 'review_credit',
        quantity: 1,
        grantedAt: now,
        expiresAt: reviewCreditExpiry(now),
        periodStart: null,
        price: null,
        launchPrice: null,
        stripeRef: null,
      });
      const e = await tx.appendEntry({ ...entry(lot, 'review_credit', 1, `review:${spendEntryId}`, now), spendEntryId });
      await tx.audit({ companyAnchor, at: now, memberPseudonym: null, action: 'unlock.review_credit', roleRef: spend.jobRef, source: 'plane' });
      return { status: 'credited', lotId: lot.lotId, entryId: e.entryId, replayed: false };
    });
  }

  /**
   * Escrow-fee credit (0103 rule 6): the company funded an escrow with the worker
   * a role's spend unlocked. Credit against that escrow's protocol fee, the share
   * of the pack's price paid for the unlock; never a refund, never paid out, and
   * never for a spend that earned a review credit.
   */
  async recordEscrowFeeCredit(input: {
    companyAnchor: string;
    spendEntryId: number;
    counterpartRef: string;
    jobRef: string;
    now: Date;
  }): Promise<FeeCreditResult> {
    const { companyAnchor, spendEntryId, counterpartRef, jobRef, now } = input;
    checkRef('counterpartRef', counterpartRef);
    checkRef('jobRef', jobRef);
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      const spend = await tx.entry(spendEntryId);
      if (!spend || spend.kind !== 'spend' || spend.companyAnchor !== companyAnchor) return { status: 'refused', reason: 'not_a_spend' };
      if (spend.counterpartRef !== counterpartRef) return { status: 'refused', reason: 'other_worker' };
      const prior = await tx.feeCreditFor(spendEntryId);
      if (prior) {
        if (prior.jobRef !== jobRef) return { status: 'refused', reason: 'already_credited' };
        return { status: 'credited', credit: prior, replayed: true };
      }
      if (await tx.reviewCreditFor(spendEntryId)) return { status: 'refused', reason: 'review_credited' };
      const lot = await tx.lot(spend.lotId);
      const amount = lot ? feeCreditValue(lot) : null;
      if (!amount) return { status: 'refused', reason: 'unpaid_unlock' };
      const credit = await tx.insertFeeCredit({ companyAnchor, spendEntryId, counterpartRef, jobRef, amount, createdAt: now });
      await tx.audit({ companyAnchor, at: now, memberPseudonym: null, action: 'unlock.fee_credit', roleRef: spend.jobRef, source: 'plane' });
      return { status: 'credited', credit, replayed: false };
    });
  }

  /**
   * Refunds an untouched pack within 14 days (0103 question 6). The lot closes
   * here, in the same transaction as the check, so no role can hold from it
   * afterwards; the caller then issues the Stripe refund for `refund` (D2).
   */
  async refundPack(input: { companyAnchor: string; lotId: string; now: Date }): Promise<RefundResult> {
    const { companyAnchor, lotId, now } = input;
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      const lot = await tx.lot(lotId);
      if (!lot || lot.companyAnchor !== companyAnchor) return { status: 'refused', reason: 'unknown_lot' };
      if (lot.closedReason === 'refunded' && lot.price) {
        return { status: 'refunded', refund: lot.price, unlocks: lot.quantity, replayed: true };
      }
      const check = refundCheck(lot, now);
      if (!check.ok) return { status: 'refused', reason: check.reason };
      await tx.updateLot(lot.lotId, { remaining: 0, held: 0 }, { at: now, reason: 'refunded' });
      await tx.appendEntry(entry(lot, 'refund', -lot.quantity, `refund:${lot.lotId}`, now));
      return { status: 'refunded', refund: lot.price as Money, unlocks: lot.quantity, replayed: false };
    });
  }

  /**
   * Journals the expiry of what lots past their date still hold, and closes those
   * left empty. Units held by roles stay, to be spent or released as if they had
   * not expired; a later run takes what a release gives back. Safe to run any
   * number of times.
   */
  async expire(companyAnchor: string, now: Date): Promise<{ lots: number; unlocks: number }> {
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      let lots = 0;
      let unlocks = 0;
      for (const lot of await tx.openLots(companyAnchor)) {
        if (lot.expiresAt === null || lot.expiresAt > now) continue;
        const lapsing = lot.remaining - lot.held;
        if (lapsing > 0) {
          await tx.appendEntry(entry(lot, 'expire', -lapsing, `expire:${lot.lotId}:${lot.remaining}`, now));
          lots += 1;
          unlocks += lapsing;
        }
        const closed = lot.held === 0 ? { at: now, reason: 'expired' as const } : undefined;
        if (lapsing > 0 || closed) await tx.updateLot(lot.lotId, { remaining: lot.held, held: lot.held }, closed);
      }
      return { lots, unlocks };
    });
  }

  async balance(companyAnchor: string, now: Date): Promise<UnlockBalance> {
    return balanceOf(await this.repo.lots(companyAnchor), now);
  }

  /** What was spent, by role (0106 rule 6, the Unlocks tools and page): one per role. */
  async spendsByJob(companyAnchor: string): Promise<{ jobRef: string; unlocks: number; lastAt: Date }[]> {
    const byJob = new Map<string, { jobRef: string; unlocks: number; lastAt: Date }>();
    for (const s of await this.repo.spends(companyAnchor)) {
      const jobRef = s.jobRef as string;
      const row = byJob.get(jobRef) ?? { jobRef, unlocks: 0, lastAt: s.createdAt };
      row.unlocks += 1;
      if (s.createdAt > row.lastAt) row.lastAt = s.createdAt;
      byJob.set(jobRef, row);
    }
    return [...byJob.values()];
  }
}

async function lockOrThrow(tx: UnlockLedgerTx, companyAnchor: string): Promise<{ market: Market }> {
  const company = await tx.lockCompany(companyAnchor);
  if (!company) throw new LedgerError('unknown_company', 'no such company');
  return company;
}

async function lotOrThrow(tx: UnlockLedgerTx, lotId: string): Promise<UnlockLot> {
  const lot = await tx.lot(lotId);
  if (!lot) throw new Error('hold or entry without its lot');
  return lot;
}

function entry(lot: UnlockLot, kind: EntryKind, delta: number, idempotencyKey: string, now: Date): NewEntry {
  return {
    companyAnchor: lot.companyAnchor,
    lotId: lot.lotId,
    kind,
    delta,
    idempotencyKey,
    jobRef: null,
    counterpartRef: null,
    spendEntryId: null,
    createdAt: now,
  };
}

function checkRef(field: string, value: string): void {
  try {
    assertOpaqueRef(field, value);
  } catch (err) {
    if (err instanceof EnterpriseInputError) throw new LedgerError('bad_input', err.message);
    throw err;
  }
}
