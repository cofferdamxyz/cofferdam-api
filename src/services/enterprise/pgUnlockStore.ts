// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The unlock ledger's repository on the enterprise Postgres
 * (`migrations/enterprise/0003_unlock_ledger.sql`, `0005_unlock_holds.sql`), its
 * audit lines in `audit_log` (`0004`). Every change runs in one
 * transaction that first locks the company's row (`SELECT … FOR UPDATE`), so two
 * changes to one company's unlocks never interleave, whichever Worker runs them.
 */

import { asDate, asDateOrNull, asInt, type SqlClient, type SqlQueryable } from './sql.js';
import type { Currency, Market } from './plans.js';
import { appendAudit } from './planStore.js';
import { LedgerError, SPENDING_ROLES } from './unlocks.js';
import type {
  FeeCredit,
  LedgerAudit,
  LedgerEntry,
  NewEntry,
  NewFeeCredit,
  NewHold,
  NewLot,
  UnlockHold,
  UnlockLedgerRepository,
  UnlockLedgerTx,
  UnlockLot,
} from './unlocks.js';

const LOT_COLUMNS = `lot_id, company_anchor, source, quantity, remaining, held, granted_at, expires_at, period_start,
  currency, price_minor, launch_price, stripe_ref, closed_at, closed_reason`;

const ENTRY_COLUMNS = `entry_id, company_anchor, lot_id, kind, delta, idempotency_key, job_ref, counterpart_ref,
  spend_entry_id, created_at`;

const HOLD_COLUMNS = `hold_id, company_anchor, role_ref, lot_id, member_pseudonym, status, held_at, settled_at,
  spend_entry_id, carried_from`;

const CREDIT_COLUMNS = `credit_id, company_anchor, spend_entry_id, counterpart_ref, job_ref, currency, amount_minor,
  status, created_at`;

type Row = Record<string, unknown>;

const IDEMPOTENT_CONSTRAINTS = [
  'unlock_entries_idempotency_key_key',
  'unlock_lots_stripe_ref_key',
  'unlock_holds_company_anchor_role_ref_key',
  'unlock_holds_one_carry',
];

/** Postgres's unique_violation (23505) on one of `constraints`, as `pg` and PGlite report it. */
function isUniqueViolation(err: unknown, constraints: readonly string[]): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; constraint?: unknown; message?: unknown };
  if (e.code !== '23505') return false;
  const named = typeof e.constraint === 'string' ? e.constraint : String(e.message ?? '');
  return constraints.some((c) => named.includes(c));
}

function lotOf(r: Row): UnlockLot {
  return {
    lotId: String(r.lot_id),
    companyAnchor: String(r.company_anchor),
    source: r.source as UnlockLot['source'],
    quantity: asInt(r.quantity),
    remaining: asInt(r.remaining),
    held: asInt(r.held),
    grantedAt: asDate(r.granted_at),
    expiresAt: asDateOrNull(r.expires_at),
    periodStart: asDateOrNull(r.period_start),
    price: r.currency == null || r.price_minor == null ? null : { currency: r.currency as Currency, minor: asInt(r.price_minor) },
    launchPrice: r.launch_price == null ? null : Boolean(r.launch_price),
    stripeRef: r.stripe_ref == null ? null : String(r.stripe_ref),
    closedAt: asDateOrNull(r.closed_at),
    closedReason: (r.closed_reason ?? null) as UnlockLot['closedReason'],
  };
}

function entryOf(r: Row): LedgerEntry {
  return {
    entryId: asInt(r.entry_id),
    companyAnchor: String(r.company_anchor),
    lotId: String(r.lot_id),
    kind: r.kind as LedgerEntry['kind'],
    delta: asInt(r.delta),
    idempotencyKey: String(r.idempotency_key),
    jobRef: r.job_ref == null ? null : String(r.job_ref),
    counterpartRef: r.counterpart_ref == null ? null : String(r.counterpart_ref),
    spendEntryId: r.spend_entry_id == null ? null : asInt(r.spend_entry_id),
    createdAt: asDate(r.created_at),
  };
}

function holdOf(r: Row): UnlockHold {
  return {
    holdId: String(r.hold_id),
    companyAnchor: String(r.company_anchor),
    roleRef: String(r.role_ref),
    lotId: String(r.lot_id),
    memberPseudonym: String(r.member_pseudonym),
    status: r.status as UnlockHold['status'],
    heldAt: asDate(r.held_at),
    settledAt: asDateOrNull(r.settled_at),
    spendEntryId: r.spend_entry_id == null ? null : asInt(r.spend_entry_id),
    carriedFrom: r.carried_from == null ? null : String(r.carried_from),
  };
}

function creditOf(r: Row): FeeCredit {
  return {
    creditId: String(r.credit_id),
    companyAnchor: String(r.company_anchor),
    spendEntryId: asInt(r.spend_entry_id),
    counterpartRef: String(r.counterpart_ref),
    jobRef: String(r.job_ref),
    amount: { currency: r.currency as Currency, minor: asInt(r.amount_minor) },
    status: r.status as FeeCredit['status'],
    createdAt: asDate(r.created_at),
  };
}

function first<T>(rows: Row[], map: (r: Row) => T): T | null {
  const r = rows[0];
  return r ? map(r) : null;
}

class PgUnlockTx implements UnlockLedgerTx {
  constructor(private readonly db: SqlQueryable) {}

  async lockCompany(companyAnchor: string): Promise<{ market: Market } | null> {
    const { rows } = await this.db.query<Row>('SELECT market FROM companies WHERE company_anchor = $1 FOR UPDATE', [companyAnchor]);
    const r = rows[0];
    return r ? { market: r.market as Market } : null;
  }

  async memberMaySpend(companyAnchor: string, memberPseudonym: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `SELECT 1 FROM members m JOIN member_roles r ON r.member_id = m.member_id
        WHERE m.company_anchor = $1 AND m.pseudonym = $2 AND m.status = 'active' AND r.role = ANY ($3::text[])
        LIMIT 1`,
      [companyAnchor, memberPseudonym, [...SPENDING_ROLES]],
    );
    return rows.length === 1;
  }

  async memberIsActive(companyAnchor: string, memberPseudonym: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `SELECT 1 FROM members WHERE company_anchor = $1 AND pseudonym = $2 AND status = 'active'`,
      [companyAnchor, memberPseudonym],
    );
    return rows.length === 1;
  }

  async entryByKey(idempotencyKey: string): Promise<LedgerEntry | null> {
    const { rows } = await this.db.query<Row>(`SELECT ${ENTRY_COLUMNS} FROM unlock_entries WHERE idempotency_key = $1`, [idempotencyKey]);
    return first(rows, entryOf);
  }

  async entry(entryId: number): Promise<LedgerEntry | null> {
    const { rows } = await this.db.query<Row>(`SELECT ${ENTRY_COLUMNS} FROM unlock_entries WHERE entry_id = $1`, [entryId]);
    return first(rows, entryOf);
  }

  async openLots(companyAnchor: string): Promise<UnlockLot[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT ${LOT_COLUMNS} FROM unlock_lots WHERE company_anchor = $1 AND closed_at IS NULL ORDER BY granted_at, lot_id FOR UPDATE`,
      [companyAnchor],
    );
    return rows.map(lotOf);
  }

  async lot(lotId: string): Promise<UnlockLot | null> {
    const { rows } = await this.db.query<Row>(`SELECT ${LOT_COLUMNS} FROM unlock_lots WHERE lot_id = $1 FOR UPDATE`, [lotId]);
    return first(rows, lotOf);
  }

  async lotByStripeRef(stripeRef: string): Promise<UnlockLot | null> {
    const { rows } = await this.db.query<Row>(`SELECT ${LOT_COLUMNS} FROM unlock_lots WHERE stripe_ref = $1`, [stripeRef]);
    return first(rows, lotOf);
  }

  async grantLot(companyAnchor: string): Promise<UnlockLot | null> {
    const { rows } = await this.db.query<Row>(
      `SELECT ${LOT_COLUMNS} FROM unlock_lots WHERE company_anchor = $1 AND source = 'grant'`,
      [companyAnchor],
    );
    return first(rows, lotOf);
  }

  async planLot(companyAnchor: string, periodStart: Date): Promise<UnlockLot | null> {
    const { rows } = await this.db.query<Row>(
      `SELECT ${LOT_COLUMNS} FROM unlock_lots WHERE company_anchor = $1 AND source = 'plan' AND period_start = $2`,
      [companyAnchor, periodStart],
    );
    return first(rows, lotOf);
  }

  async insertLot(lot: NewLot): Promise<UnlockLot> {
    const { rows } = await this.db.query<Row>(
      `INSERT INTO unlock_lots (company_anchor, source, quantity, remaining, granted_at, expires_at, period_start,
         currency, price_minor, launch_price, stripe_ref)
       VALUES ($1, $2, $3, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING ${LOT_COLUMNS}`,
      [
        lot.companyAnchor,
        lot.source,
        lot.quantity,
        lot.grantedAt,
        lot.expiresAt,
        lot.periodStart,
        lot.price?.currency ?? null,
        lot.price?.minor ?? null,
        lot.launchPrice,
        lot.stripeRef,
      ],
    );
    return lotOf(rows[0] as Row);
  }

  async updateLot(
    lotId: string,
    counts: { remaining: number; held: number },
    closed?: { at: Date; reason: 'expired' | 'refunded' },
  ): Promise<void> {
    const { rows } = await this.db.query(
      `UPDATE unlock_lots SET remaining = $2, held = $3, closed_at = $4, closed_reason = $5 WHERE lot_id = $1 RETURNING lot_id`,
      [lotId, counts.remaining, counts.held, closed?.at ?? null, closed?.reason ?? null],
    );
    if (rows.length !== 1) throw new Error('lot vanished inside its transaction');
  }

  async appendEntry(e: NewEntry): Promise<LedgerEntry> {
    const { rows } = await this.db.query<Row>(
      `INSERT INTO unlock_entries (company_anchor, lot_id, kind, delta, idempotency_key, job_ref, counterpart_ref,
         spend_entry_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING ${ENTRY_COLUMNS}`,
      [e.companyAnchor, e.lotId, e.kind, e.delta, e.idempotencyKey, e.jobRef, e.counterpartRef, e.spendEntryId, e.createdAt],
    );
    return entryOf(rows[0] as Row);
  }

  async holdForRole(companyAnchor: string, roleRef: string): Promise<UnlockHold | null> {
    const { rows } = await this.db.query<Row>(
      `SELECT ${HOLD_COLUMNS} FROM unlock_holds WHERE company_anchor = $1 AND role_ref = $2 FOR UPDATE`,
      [companyAnchor, roleRef],
    );
    return first(rows, holdOf);
  }

  async holdCarriedFrom(holdId: string): Promise<UnlockHold | null> {
    const { rows } = await this.db.query<Row>(`SELECT ${HOLD_COLUMNS} FROM unlock_holds WHERE carried_from = $1`, [holdId]);
    return first(rows, holdOf);
  }

  async insertHold(h: NewHold): Promise<UnlockHold> {
    const { rows } = await this.db.query<Row>(
      `INSERT INTO unlock_holds (company_anchor, role_ref, lot_id, member_pseudonym, status, held_at, settled_at,
         spend_entry_id, carried_from)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING ${HOLD_COLUMNS}`,
      [h.companyAnchor, h.roleRef, h.lotId, h.memberPseudonym, h.status, h.heldAt, h.settledAt, h.spendEntryId, h.carriedFrom],
    );
    return holdOf(rows[0] as Row);
  }

  async settleHold(holdId: string, status: 'spent' | 'released', at: Date, spendEntryId: number | null): Promise<void> {
    const { rows } = await this.db.query(
      `UPDATE unlock_holds SET status = $2, settled_at = $3, spend_entry_id = $4 WHERE hold_id = $1 AND status = 'held'
       RETURNING hold_id`,
      [holdId, status, at, spendEntryId],
    );
    if (rows.length !== 1) throw new Error('hold settled twice inside its transaction');
  }

  async audit(line: LedgerAudit): Promise<void> {
    await appendAudit(this.db, {
      companyAnchor: line.companyAnchor,
      at: line.at,
      actorKind: line.memberPseudonym === null ? 'system' : 'member',
      actorRef: line.memberPseudonym,
      action: line.action,
      detail: { role_ref: line.roleRef, source: line.source },
    });
  }

  async reviewCreditFor(spendEntryId: number): Promise<LedgerEntry | null> {
    const { rows } = await this.db.query<Row>(
      `SELECT ${ENTRY_COLUMNS} FROM unlock_entries WHERE spend_entry_id = $1 AND kind = 'review_credit'`,
      [spendEntryId],
    );
    return first(rows, entryOf);
  }

  async feeCreditFor(spendEntryId: number): Promise<FeeCredit | null> {
    const { rows } = await this.db.query<Row>(`SELECT ${CREDIT_COLUMNS} FROM escrow_fee_credits WHERE spend_entry_id = $1`, [spendEntryId]);
    return first(rows, creditOf);
  }

  async insertFeeCredit(c: NewFeeCredit): Promise<FeeCredit> {
    const { rows } = await this.db.query<Row>(
      `INSERT INTO escrow_fee_credits (company_anchor, spend_entry_id, counterpart_ref, job_ref, currency, amount_minor, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${CREDIT_COLUMNS}`,
      [c.companyAnchor, c.spendEntryId, c.counterpartRef, c.jobRef, c.amount.currency, c.amount.minor, c.createdAt],
    );
    return creditOf(rows[0] as Row);
  }
}

export class PgUnlockStore implements UnlockLedgerRepository {
  constructor(private readonly db: SqlClient) {}

  /**
   * A unique violation on an idempotency key or a Stripe object (two companies
   * recording one purchase at once, each holding only its own row's lock) is the
   * ledger's `idempotency_conflict`, never a raw database error.
   */
  async transaction<T>(fn: (tx: UnlockLedgerTx) => Promise<T>): Promise<T> {
    try {
      return await this.db.transaction((q) => fn(new PgUnlockTx(q)));
    } catch (err) {
      if (isUniqueViolation(err, IDEMPOTENT_CONSTRAINTS)) {
        throw new LedgerError('idempotency_conflict', 'the key or Stripe object was recorded concurrently');
      }
      throw err;
    }
  }

  async lots(companyAnchor: string): Promise<UnlockLot[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT ${LOT_COLUMNS} FROM unlock_lots WHERE company_anchor = $1 ORDER BY granted_at, lot_id`,
      [companyAnchor],
    );
    return rows.map(lotOf);
  }

  async spends(companyAnchor: string): Promise<LedgerEntry[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT ${ENTRY_COLUMNS} FROM unlock_entries WHERE company_anchor = $1 AND kind = 'spend' ORDER BY entry_id`,
      [companyAnchor],
    );
    return rows.map(entryOf);
  }
}
