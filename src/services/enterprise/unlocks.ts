// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The unlock ledger (workspace decision 0103 rule 6, decision 0106 rules 12, 13
 * and 16; build plan `docs/runbooks/cofferdam-ai-build.md`, step D1).
 *
 * A company holds unlocks in lots (`migrations/enterprise/0003_unlock_ledger.sql`):
 * - **grant**: 0103's one-time grant of 5 per company, never renewed, never expiring;
 * - **plan**: a calendar month's included unlocks (Team 5, Enterprise by
 *   contract), valid for 60 days, so each month's roll over once, and spent
 *   before anything else;
 * - **pack**: a bought pack of 5, 15 or 40, valid 12 months, spent by earliest
 *   expiry, refundable within 14 days while untouched (expiry and refund are
 *   PROPOSED, 0103 question 6);
 * - **review_credit**: one unlock back when the company reviews the worker it
 *   unlocked (0103 rule 6).
 *
 * The spend order: plan lots by earliest expiry, then the grant, then packs and
 * review credits by earliest expiry. The grant before packs keeps a pack bought
 * early untouched, so still refundable (0106 rule 9 sells packs once the grant is
 * spent, so the two rarely coexist); plan lots first is the build plan's rule.
 *
 * An unlock spent and then followed by a funded escrow with the same worker
 * becomes escrow-fee credit: never a refund, never paid out (0106 rule 13).
 *
 * The rules are pure functions below; `UnlockLedger` applies them over a
 * repository (`pgUnlockStore.ts` on Postgres) in one transaction per change,
 * each change idempotent by its key. Spending a company's unlock from a member's
 * handshake in the app is not designed (0106 question 9): see
 * `companyHandshakeUnlocks.ts`.
 *
 * Wallet isolation: a spend names its job and the worker by opaque references,
 * never an address (`assertOpaqueRef`, and the schema's `opaque_ref` domain).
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
/** PROPOSED, 0103 question 6: bought unlocks last 12 months. */
export const PACK_VALIDITY_MONTHS = 12;
/** PROPOSED, 0103 question 6: an untouched pack is refundable within 14 days. */
export const PACK_REFUND_DAYS = 14;
/**
 * ASSUMPTION (no ruling sets it): a review credit lasts as long as a bought
 * unlock. 0103 question 7 rules when review credit-back ends.
 */
export const REVIEW_CREDIT_VALIDITY_MONTHS = 12;

export interface LedgerPolicy {
  /**
   * Whether one spent unlock may earn both a review credit and escrow-fee credit.
   * OPEN, 0103 question 7 ("Also to rule"); off until ruled, so each spend earns
   * one credit back at most.
   */
  reviewAndFeeCreditOnOneUnlock: boolean;
}

export const DEFAULT_LEDGER_POLICY: LedgerPolicy = { reviewAndFeeCreditOnOneUnlock: false };

// ─────────────────────────────────────────────────────────────────────
// Records
// ─────────────────────────────────────────────────────────────────────

export type LotSource = 'grant' | 'plan' | 'pack' | 'review_credit';

export interface UnlockLot {
  lotId: string;
  companyAnchor: string;
  source: LotSource;
  quantity: number;
  remaining: number;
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

export type NewLot = Omit<UnlockLot, 'lotId' | 'remaining' | 'closedAt' | 'closedReason'>;

export type EntryKind = 'grant' | 'plan_issue' | 'pack_purchase' | 'review_credit' | 'spend' | 'expire' | 'refund';

export interface LedgerEntry {
  entryId: number;
  companyAnchor: string;
  lotId: string;
  kind: EntryKind;
  delta: number;
  idempotencyKey: string;
  jobRef: string | null;
  counterpartRef: string | null;
  spendEntryId: number | null;
  createdAt: Date;
}

export type NewEntry = Omit<LedgerEntry, 'entryId'>;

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

export function planLotExpiry(periodStart: Date): Date {
  return addDays(periodStart, PLAN_LOT_DAYS);
}

export function packExpiry(purchasedAt: Date): Date {
  return addMonths(purchasedAt, PACK_VALIDITY_MONTHS);
}

export function reviewCreditExpiry(creditedAt: Date): Date {
  return addMonths(creditedAt, REVIEW_CREDIT_VALIDITY_MONTHS);
}

/** A lot that can be spent now: started, not closed, not expired, not empty. */
export function isLive(lot: UnlockLot, now: Date): boolean {
  return (
    lot.remaining > 0 && lot.closedAt === null && lot.grantedAt <= now && (lot.expiresAt === null || lot.expiresAt > now)
  );
}

function rank(source: LotSource): number {
  return source === 'plan' ? 0 : source === 'grant' ? 1 : 2;
}

/** The live lots in the order they are spent (see the header). */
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
  total: number;
  bySource: Record<LotSource, number>;
  /** The soonest expiry among live lots, and how many unlocks lapse then. */
  nextExpiry: { at: Date; unlocks: number } | null;
}

/** What the company can spend now: the unlock balance card (build plan B2). */
export function balanceOf(lots: readonly UnlockLot[], now: Date): UnlockBalance {
  const bySource: Record<LotSource, number> = { grant: 0, plan: 0, pack: 0, review_credit: 0 };
  let next: { at: Date; unlocks: number } | null = null;
  for (const lot of lots) {
    if (!isLive(lot, now)) continue;
    bySource[lot.source] += lot.remaining;
    if (lot.expiresAt) {
      if (!next || lot.expiresAt < next.at) next = { at: lot.expiresAt, unlocks: lot.remaining };
      else if (lot.expiresAt.getTime() === next.at.getTime()) next.unlocks += lot.remaining;
    }
  }
  const total = bySource.grant + bySource.plan + bySource.pack + bySource.review_credit;
  return { total, bySource, nextExpiry: next };
}

export type RefundRefusal = 'not_a_pack' | 'touched' | 'window_closed' | 'closed';

/** PROPOSED (0103 question 6): a pack is refundable while untouched and within 14 days of purchase. */
export function refundCheck(lot: UnlockLot, now: Date): { ok: true } | { ok: false; reason: RefundRefusal } {
  if (lot.source !== 'pack') return { ok: false, reason: 'not_a_pack' };
  if (lot.closedAt !== null) return { ok: false, reason: 'closed' };
  if (lot.remaining !== lot.quantity) return { ok: false, reason: 'touched' };
  if (now.getTime() >= addDays(lot.grantedAt, PACK_REFUND_DAYS).getTime()) return { ok: false, reason: 'window_closed' };
  return { ok: true };
}

/**
 * What one unlock from this lot is worth as escrow-fee credit: the share of the
 * pack's price paid for it, rounded down. Only a bought unlock carries value;
 * the grant, a plan's included unlocks and a review credit were not paid for one
 * by one, so they earn none (ASSUMPTION: no ruling prices them; flagged in the
 * report for 0103 question 7).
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
  entryByKey(idempotencyKey: string): Promise<LedgerEntry | null>;
  entry(entryId: number): Promise<LedgerEntry | null>;
  /** The company's lots not closed, locked for update. */
  openLots(companyAnchor: string): Promise<UnlockLot[]>;
  lot(lotId: string): Promise<UnlockLot | null>;
  lotByStripeRef(stripeRef: string): Promise<UnlockLot | null>;
  grantLot(companyAnchor: string): Promise<UnlockLot | null>;
  planLot(companyAnchor: string, periodStart: Date): Promise<UnlockLot | null>;
  insertLot(lot: NewLot): Promise<UnlockLot>;
  setRemaining(lotId: string, remaining: number, closed?: { at: Date; reason: 'expired' | 'refunded' }): Promise<void>;
  appendEntry(entry: NewEntry): Promise<LedgerEntry>;
  reviewCreditFor(spendEntryId: number): Promise<LedgerEntry | null>;
  feeCreditFor(spendEntryId: number): Promise<FeeCredit | null>;
  insertFeeCredit(credit: NewFeeCredit): Promise<FeeCredit>;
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
export type SpendResult =
  | { status: 'spent'; entryId: number; lotId: string; source: LotSource; replayed: boolean }
  | { status: 'insufficient' };
export type ReviewCreditResult =
  | { status: 'credited'; lotId: string; entryId: number; replayed: boolean }
  | { status: 'refused'; reason: 'not_a_spend' | 'already_credited' | 'fee_credited' };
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
   * `price` is what was paid for the whole pack.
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
   * Spends one unlock: a matched worker accepted the company's handshake (0103
   * rule 6). `idempotencyKey` names the handshake, so a retry spends once. Never
   * gated by the AI budget (0106 rule 12).
   */
  async spend(input: { companyAnchor: string; jobRef: string; counterpartRef: string; idempotencyKey: string; now: Date }): Promise<SpendResult> {
    const { companyAnchor, jobRef, counterpartRef, now } = input;
    checkRef('jobRef', jobRef);
    checkRef('counterpartRef', counterpartRef);
    const key = `spend:${input.idempotencyKey}`;
    checkKey(key);
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      const prior = await tx.entryByKey(key);
      if (prior) {
        if (prior.companyAnchor !== companyAnchor || prior.kind !== 'spend' || prior.jobRef !== jobRef || prior.counterpartRef !== counterpartRef) {
          throw new LedgerError('idempotency_conflict', 'the key was used for another spend');
        }
        const lot = await tx.lot(prior.lotId);
        if (!lot) throw new Error('journal entry without its lot');
        return { status: 'spent', entryId: prior.entryId, lotId: prior.lotId, source: lot.source, replayed: true };
      }
      const [lot] = spendOrder(await tx.openLots(companyAnchor), now);
      if (!lot) return { status: 'insufficient' };
      await tx.setRemaining(lot.lotId, lot.remaining - 1);
      const e = await tx.appendEntry({ ...entry(lot, 'spend', -1, key, now), jobRef, counterpartRef });
      return { status: 'spent', entryId: e.entryId, lotId: lot.lotId, source: lot.source, replayed: false };
    });
  }

  /**
   * One unlock back for a review of the worker a spend unlocked (0103 rule 6),
   * whatever the rating. Once per spend. The review itself, the worker's
   * confirmation and the FTC disclosure are the review's flow, not the ledger's.
   */
  async creditBackForReview(input: { companyAnchor: string; spendEntryId: number; now: Date }): Promise<ReviewCreditResult> {
    const { companyAnchor, spendEntryId, now } = input;
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      const spend = await tx.entry(spendEntryId);
      if (!spend || spend.kind !== 'spend' || spend.companyAnchor !== companyAnchor) return { status: 'refused', reason: 'not_a_spend' };
      const prior = await tx.reviewCreditFor(spendEntryId);
      if (prior) return { status: 'credited', lotId: prior.lotId, entryId: prior.entryId, replayed: true };
      if (!this.policy.reviewAndFeeCreditOnOneUnlock && (await tx.feeCreditFor(spendEntryId))) {
        return { status: 'refused', reason: 'fee_credited' };
      }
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
      return { status: 'credited', lotId: lot.lotId, entryId: e.entryId, replayed: false };
    });
  }

  /**
   * Escrow-fee credit (0103 rule 6): the company funded an escrow with the worker
   * a spend unlocked. Credit against that escrow's protocol fee, the share of the
   * pack's price paid for the unlock; never a refund, never paid out.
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
      if (!this.policy.reviewAndFeeCreditOnOneUnlock && (await tx.reviewCreditFor(spendEntryId))) {
        return { status: 'refused', reason: 'review_credited' };
      }
      const lot = await tx.lot(spend.lotId);
      const amount = lot ? feeCreditValue(lot) : null;
      if (!amount) return { status: 'refused', reason: 'unpaid_unlock' };
      const credit = await tx.insertFeeCredit({ companyAnchor, spendEntryId, counterpartRef, jobRef, amount, createdAt: now });
      return { status: 'credited', credit, replayed: false };
    });
  }

  /**
   * PROPOSED (0103 question 6): refunds an untouched pack within 14 days. The lot
   * closes here, in the same transaction as the check, so no spend can take from
   * it afterwards; the caller then issues the Stripe refund for `refund` (D2).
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
      await tx.setRemaining(lot.lotId, 0, { at: now, reason: 'refunded' });
      await tx.appendEntry(entry(lot, 'refund', -lot.quantity, `refund:${lot.lotId}`, now));
      return { status: 'refunded', refund: lot.price as Money, unlocks: lot.quantity, replayed: false };
    });
  }

  /**
   * Journals the expiry of every lot past its date that still holds unlocks, and
   * closes it. Balances already leave expired lots out; this makes the journal
   * say so (the Unlocks page's history). Safe to run any number of times.
   */
  async expire(companyAnchor: string, now: Date): Promise<{ lots: number; unlocks: number }> {
    return this.repo.transaction(async (tx) => {
      await lockOrThrow(tx, companyAnchor);
      let lots = 0;
      let unlocks = 0;
      for (const lot of await tx.openLots(companyAnchor)) {
        if (lot.expiresAt === null || lot.expiresAt > now || lot.remaining === 0) continue;
        await tx.setRemaining(lot.lotId, 0, { at: now, reason: 'expired' });
        await tx.appendEntry(entry(lot, 'expire', -lot.remaining, `expire:${lot.lotId}`, now));
        lots += 1;
        unlocks += lot.remaining;
      }
      return { lots, unlocks };
    });
  }

  async balance(companyAnchor: string, now: Date): Promise<UnlockBalance> {
    return balanceOf(await this.repo.lots(companyAnchor), now);
  }

  /** What was spent, by job (0106 rule 6, the Unlocks tools and page). */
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

/** The first instant of `d`'s UTC month. */
export function monthStart(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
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

function checkKey(key: string): void {
  if (key.length > 200) throw new LedgerError('bad_input', 'idempotency key too long');
}

