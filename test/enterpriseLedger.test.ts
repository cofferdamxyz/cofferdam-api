// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The unlock ledger (decision 0103 rule 6, decision 0106 rules 12, 13 and 16;
 * build plan D1) on an in-memory Postgres with the real migrations.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { PgUnlockStore } from '../src/services/enterprise/pgUnlockStore.js';
import {
  FREE_GRANT_UNLOCKS,
  LedgerError,
  UnlockLedger,
  addMonths,
  balanceOf,
  refundCheck,
  spendOrder,
  type UnlockLot,
} from '../src/services/enterprise/unlocks.js';
import { enterpriseDb, makeCompany, type EnterpriseDb } from './fixtures/enterprise/pglite.js';

const T0 = new Date('2027-01-10T12:00:00Z');
const day = (n: number) => new Date(T0.getTime() + n * 86_400_000);
const ADDRESS = '0x' + '12'.repeat(20);

let db: EnterpriseDb;
let store: PgUnlockStore;
let ledger: UnlockLedger;

beforeAll(async () => {
  db = await enterpriseDb();
  store = new PgUnlockStore(db.client);
  ledger = new UnlockLedger(store);
});

let n = 0;
async function spend(anchor: string, at: Date, opts: { job?: string; worker?: string; key?: string } = {}) {
  n += 1;
  return ledger.spend({
    companyAnchor: anchor,
    jobRef: opts.job ?? 'job-1',
    counterpartRef: opts.worker ?? `worker-${n}`,
    idempotencyKey: opts.key ?? `hs-${n}`,
    now: at,
  });
}

async function buyPack(anchor: string, size: number, at: Date, ref = `cs_${Math.random().toString(36).slice(2)}`) {
  const prices: Record<number, number> = { 5: 5_000, 15: 12_500, 40: 29_900 };
  return ledger.recordPackPurchase({
    companyAnchor: anchor,
    size,
    price: { currency: 'USD', minor: prices[size] ?? 0 },
    launchPrice: true,
    stripeRef: ref,
    now: at,
  });
}

/** Every lot's `remaining` equals the sum of its journal's deltas. */
async function expectJournalBalances(anchor: string) {
  const { rows } = await db.pg.query<{ lot_id: string; remaining: number; sum: number }>(
    `SELECT l.lot_id, l.remaining, COALESCE(sum(e.delta), 0)::int AS sum
       FROM unlock_lots l LEFT JOIN unlock_entries e ON e.lot_id = l.lot_id
      WHERE l.company_anchor = $1 GROUP BY l.lot_id, l.remaining`,
    [anchor],
  );
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) expect(r.sum, r.lot_id).toBe(r.remaining);
}

describe('the free grant', () => {
  it('is 5 unlocks, once per company, never expiring', async () => {
    const anchor = await makeCompany(db);
    const first = await ledger.grantFreeUnlocks(anchor, T0);
    expect(first.status).toBe('granted');
    expect(await ledger.grantFreeUnlocks(anchor, day(30))).toEqual({ status: 'already_granted', lotId: first.lotId });
    const balance = await ledger.balance(anchor, day(3650));
    expect(balance).toEqual({ total: FREE_GRANT_UNLOCKS, bySource: { grant: 5, plan: 0, pack: 0, review_credit: 0 }, nextExpiry: null });
    await expectJournalBalances(anchor);
  });

  it('needs a company that exists', async () => {
    await expect(ledger.grantFreeUnlocks('0x' + '9'.repeat(64), T0)).rejects.toMatchObject({ code: 'unknown_company' });
  });
});

describe('spending', () => {
  it('takes plan unlocks first, then the grant, then packs and credits by earliest expiry', async () => {
    const anchor = await makeCompany(db);
    await ledger.grantFreeUnlocks(anchor, T0);
    const packLate = await buyPack(anchor, 5, day(2));
    const packEarly = await buyPack(anchor, 5, day(1));
    const plan = await ledger.issuePlanUnlocks({
      companyAnchor: anchor,
      periodStart: new Date('2027-01-01T00:00:00Z'),
      quantity: 5,
      now: day(3),
    });
    expect(plan.status).toBe('issued');

    const sources: string[] = [];
    for (let i = 0; i < 15; i++) {
      const r = await spend(anchor, day(4));
      if (r.status !== 'spent') throw new Error('expected a spend');
      sources.push(r.source + (r.lotId === packEarly.lotId ? ':early' : r.lotId === packLate.lotId ? ':late' : ''));
    }
    expect(sources).toEqual([
      ...Array(5).fill('plan'),
      ...Array(5).fill('grant'),
      ...Array(5).fill('pack:early'),
    ]);
    expect((await ledger.balance(anchor, day(4))).bySource).toEqual({ grant: 0, plan: 0, pack: 5, review_credit: 0 });
    await expectJournalBalances(anchor);
  });

  it('answers insufficient when nothing is left, and spends nothing', async () => {
    const anchor = await makeCompany(db);
    expect(await spend(anchor, T0)).toEqual({ status: 'insufficient' });
    const { rows } = await db.pg.query('SELECT 1 FROM unlock_entries WHERE company_anchor = $1', [anchor]);
    expect(rows).toEqual([]);
  });

  it('is idempotent by handshake, and a key reused for another spend is refused', async () => {
    const anchor = await makeCompany(db);
    await ledger.grantFreeUnlocks(anchor, T0);
    const a = await spend(anchor, T0, { key: 'hs-same', job: 'job-a', worker: 'w-a' });
    const b = await spend(anchor, day(1), { key: 'hs-same', job: 'job-a', worker: 'w-a' });
    expect(a).toMatchObject({ status: 'spent', replayed: false });
    expect(b).toMatchObject({ status: 'spent', replayed: true, entryId: (a as { entryId: number }).entryId });
    expect((await ledger.balance(anchor, day(1))).total).toBe(4);
    await expect(spend(anchor, day(1), { key: 'hs-same', job: 'job-b', worker: 'w-a' })).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
  });

  // PGlite runs one connection and queues transactions, so this proves the
  // result under interleaved calls, not Postgres's row lock: a check against a
  // real Postgres (the development PS-5) comes before any route spends.
  it('never overspends under concurrent accepts', async () => {
    const anchor = await makeCompany(db);
    await ledger.grantFreeUnlocks(anchor, T0);
    const results = await Promise.all(Array.from({ length: 12 }, () => spend(anchor, day(1))));
    expect(results.filter((r) => r.status === 'spent')).toHaveLength(5);
    expect(results.filter((r) => r.status === 'insufficient')).toHaveLength(7);
    expect((await ledger.balance(anchor, day(1))).total).toBe(0);
    await expectJournalBalances(anchor);
  });

  it('refuses an address as the job or the worker', async () => {
    const anchor = await makeCompany(db);
    await ledger.grantFreeUnlocks(anchor, T0);
    await expect(spend(anchor, T0, { worker: ADDRESS })).rejects.toBeInstanceOf(LedgerError);
    await expect(spend(anchor, T0, { job: `escrow-${ADDRESS}` })).rejects.toMatchObject({ code: 'bad_input' });
    expect((await ledger.balance(anchor, T0)).total).toBe(5);
  });

  it('lists what was spent, by job', async () => {
    const anchor = await makeCompany(db);
    await ledger.grantFreeUnlocks(anchor, T0);
    await spend(anchor, day(1), { job: 'job-x' });
    await spend(anchor, day(2), { job: 'job-x' });
    await spend(anchor, day(3), { job: 'job-y' });
    const byJob = await ledger.spendsByJob(anchor);
    expect(byJob.map((j) => [j.jobRef, j.unlocks])).toEqual([
      ['job-x', 2],
      ['job-y', 1],
    ]);
    expect(byJob[0]?.lastAt).toEqual(day(2));
  });
});

describe('plan unlocks roll over once', () => {
  it('a month’s unlocks last 60 days, so they cover the next month and lapse after', async () => {
    const anchor = await makeCompany(db);
    const jan = new Date('2027-01-01T00:00:00Z');
    const feb = new Date('2027-02-01T00:00:00Z');
    await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: jan, quantity: 5, now: jan });
    await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: feb, quantity: 5, now: feb });
    const midFeb = new Date('2027-02-15T00:00:00Z');
    expect((await ledger.balance(anchor, midFeb)).bySource.plan).toBe(10);
    // January's go first: they lapse first.
    const r = await spend(anchor, midFeb);
    const lots = await store.lots(anchor);
    expect(r).toMatchObject({ status: 'spent', lotId: lots.find((l) => l.periodStart?.getTime() === jan.getTime())?.lotId });
    const lapse = new Date('2027-03-02T00:00:00Z');
    expect((await ledger.balance(anchor, lapse)).bySource.plan).toBe(5);
    expect(await ledger.expire(anchor, lapse)).toEqual({ lots: 1, unlocks: 4 });
    expect(await ledger.expire(anchor, lapse)).toEqual({ lots: 0, unlocks: 0 });
    await expectJournalBalances(anchor);
  });

  it('once per period, nothing for a plan with none, and never for a lapsed period', async () => {
    const anchor = await makeCompany(db);
    const p = new Date('2027-01-01T00:00:00Z');
    const a = await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: p, quantity: 5, now: p });
    expect(await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: p, quantity: 5, now: day(1) })).toEqual({
      status: 'already_issued',
      lotId: (a as { lotId: string }).lotId,
    });
    expect(await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: p, quantity: 0, now: p })).toEqual({ status: 'none' });
    await expect(
      ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: p, quantity: 5, now: new Date('2027-04-01T00:00:00Z') }),
    ).rejects.toMatchObject({ code: 'bad_input' });
  });

  it('is keyed by calendar month: a period must start a UTC month, and a second issue in it is the first', async () => {
    const anchor = await makeCompany(db);
    await expect(
      ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: new Date('2027-01-15T00:00:00Z'), quantity: 5, now: T0 }),
    ).rejects.toMatchObject({ code: 'bad_input' });
    const jan = new Date('2027-01-01T00:00:00Z');
    const first = await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: jan, quantity: 5, now: T0 });
    // A switch from monthly to yearly billing inside January issues nothing more.
    expect(await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: jan, quantity: 5, now: day(5) })).toEqual({
      status: 'already_issued',
      lotId: (first as { lotId: string }).lotId,
    });
  });

  it('a lot issued ahead of its period cannot be spent before it starts', async () => {
    const anchor = await makeCompany(db);
    const next = new Date('2027-02-01T00:00:00Z');
    await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: next, quantity: 5, now: new Date('2027-01-31T00:00:00Z') });
    expect(await spend(anchor, new Date('2027-01-31T12:00:00Z'))).toEqual({ status: 'insufficient' });
    expect(await spend(anchor, next)).toMatchObject({ status: 'spent', source: 'plan' });
  });
});

describe('packs', () => {
  it('last 12 months, then expire', async () => {
    const anchor = await makeCompany(db);
    const bought = await buyPack(anchor, 15, T0);
    expect(bought.expiresAt).toEqual(addMonths(T0, 12));
    expect((await ledger.balance(anchor, addMonths(T0, 12))).total).toBe(0);
    expect((await ledger.balance(anchor, day(364))).total).toBe(15);
    expect(await spend(anchor, addMonths(T0, 12))).toEqual({ status: 'insufficient' });
    expect(await ledger.expire(anchor, addMonths(T0, 12))).toEqual({ lots: 1, unlocks: 15 });
    await expectJournalBalances(anchor);
  });

  it('are recorded once per Stripe object, at the price paid', async () => {
    const anchor = await makeCompany(db);
    const a = await buyPack(anchor, 40, T0, 'cs_once');
    const b = await buyPack(anchor, 40, day(1), 'cs_once');
    expect(b).toEqual({ status: 'already_recorded', lotId: a.lotId, expiresAt: a.expiresAt });
    const [lot] = await store.lots(anchor);
    expect(lot).toMatchObject({ source: 'pack', quantity: 40, price: { currency: 'USD', minor: 29_900 }, launchPrice: true });
    const other = await makeCompany(db);
    await expect(buyPack(other, 40, T0, 'cs_once')).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(buyPack(anchor, 7, T0)).rejects.toMatchObject({ code: 'bad_input' });
    // The same Stripe object replayed as another purchase is a conflict, not a replay.
    await expect(buyPack(anchor, 15, day(1), 'cs_once')).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('are paid in the company’s market currency', async () => {
    const anchor = await makeCompany(db, 'br');
    await expect(buyPack(anchor, 5, T0)).rejects.toMatchObject({ code: 'bad_input' });
    const ok = await ledger.recordPackPurchase({
      companyAnchor: anchor,
      size: 5,
      price: { currency: 'BRL', minor: 12_500 },
      launchPrice: true,
      stripeRef: 'cs_brl',
      now: T0,
    });
    expect(ok.status).toBe('recorded');
  });

  it('a unique violation the company lock cannot prevent is an idempotency conflict', async () => {
    const a = await makeCompany(db);
    const b = await makeCompany(db);
    await buyPack(a, 5, T0, 'cs_race');
    // As if company b's transaction had read before company a's committed.
    await expect(
      store.transaction(async (tx) => {
        await tx.lockCompany(b);
        await tx.insertLot({
          companyAnchor: b,
          source: 'pack',
          quantity: 5,
          grantedAt: T0,
          expiresAt: addMonths(T0, 12),
          periodStart: null,
          price: { currency: 'USD', minor: 5_000 },
          launchPrice: true,
          stripeRef: 'cs_race',
        });
      }),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('an untouched pack is refundable within 14 days (proposed, 0103 question 6)', async () => {
    const anchor = await makeCompany(db);
    const pack = await buyPack(anchor, 5, T0);
    const refund = await ledger.refundPack({ companyAnchor: anchor, lotId: pack.lotId, now: day(13) });
    expect(refund).toEqual({ status: 'refunded', refund: { currency: 'USD', minor: 5_000 }, unlocks: 5, replayed: false });
    expect(await ledger.refundPack({ companyAnchor: anchor, lotId: pack.lotId, now: day(13) })).toMatchObject({ replayed: true });
    expect((await ledger.balance(anchor, day(13))).total).toBe(0);
    expect(await spend(anchor, day(13))).toEqual({ status: 'insufficient' });
    await expectJournalBalances(anchor);
  });

  it('a touched pack, a late one, another company’s and a grant are not refundable', async () => {
    const anchor = await makeCompany(db);
    const touched = await buyPack(anchor, 5, T0);
    await spend(anchor, day(1));
    expect(await ledger.refundPack({ companyAnchor: anchor, lotId: touched.lotId, now: day(2) })).toEqual({
      status: 'refused',
      reason: 'touched',
    });
    const late = await buyPack(anchor, 5, T0);
    expect(await ledger.refundPack({ companyAnchor: anchor, lotId: late.lotId, now: day(14) })).toEqual({
      status: 'refused',
      reason: 'window_closed',
    });
    const other = await makeCompany(db);
    expect(await ledger.refundPack({ companyAnchor: other, lotId: late.lotId, now: day(1) })).toEqual({
      status: 'refused',
      reason: 'unknown_lot',
    });
    const grant = await ledger.grantFreeUnlocks(other, T0);
    expect(await ledger.refundPack({ companyAnchor: other, lotId: grant.lotId, now: day(1) })).toEqual({
      status: 'refused',
      reason: 'not_a_pack',
    });
  });
});

describe('credits back', () => {
  it('a review gives one unlock back, once per spend', async () => {
    const anchor = await makeCompany(db);
    await ledger.grantFreeUnlocks(anchor, T0);
    const s = await spend(anchor, day(1));
    if (s.status !== 'spent') throw new Error('expected a spend');
    const credit = await ledger.creditBackForReview({ companyAnchor: anchor, spendEntryId: s.entryId, now: day(5) });
    expect(credit).toMatchObject({ status: 'credited', replayed: false });
    expect(await ledger.creditBackForReview({ companyAnchor: anchor, spendEntryId: s.entryId, now: day(6) })).toMatchObject({
      status: 'credited',
      replayed: true,
    });
    expect((await ledger.balance(anchor, day(6))).bySource).toEqual({ grant: 4, plan: 0, pack: 0, review_credit: 1 });
    const other = await makeCompany(db);
    expect(await ledger.creditBackForReview({ companyAnchor: other, spendEntryId: s.entryId, now: day(6) })).toEqual({
      status: 'refused',
      reason: 'not_a_spend',
    });
    await expectJournalBalances(anchor);
  });

  it('a funded escrow with the same worker turns a bought unlock into fee credit, never cash', async () => {
    const anchor = await makeCompany(db);
    await buyPack(anchor, 15, T0); // US$125 for 15: 833 cents an unlock
    const s = await spend(anchor, day(1), { worker: 'w-fee', job: 'job-fee' });
    if (s.status !== 'spent') throw new Error('expected a spend');
    expect(
      await ledger.recordEscrowFeeCredit({ companyAnchor: anchor, spendEntryId: s.entryId, counterpartRef: 'w-other', jobRef: 'job-fee', now: day(2) }),
    ).toEqual({ status: 'refused', reason: 'other_worker' });
    const r = await ledger.recordEscrowFeeCredit({
      companyAnchor: anchor,
      spendEntryId: s.entryId,
      counterpartRef: 'w-fee',
      jobRef: 'job-fee',
      now: day(2),
    });
    expect(r).toMatchObject({ status: 'credited', replayed: false, credit: { amount: { currency: 'USD', minor: 833 }, status: 'open' } });
    expect(
      await ledger.recordEscrowFeeCredit({ companyAnchor: anchor, spendEntryId: s.entryId, counterpartRef: 'w-fee', jobRef: 'job-fee', now: day(3) }),
    ).toMatchObject({ status: 'credited', replayed: true });
    expect(
      await ledger.recordEscrowFeeCredit({ companyAnchor: anchor, spendEntryId: s.entryId, counterpartRef: 'w-fee', jobRef: 'job-2', now: day(3) }),
    ).toEqual({ status: 'refused', reason: 'already_credited' });
    // Fee credit changes no unlock balance.
    expect((await ledger.balance(anchor, day(3))).total).toBe(14);
  });

  it('an unlock that cost nothing earns no fee credit', async () => {
    const anchor = await makeCompany(db);
    await ledger.grantFreeUnlocks(anchor, T0);
    const s = await spend(anchor, day(1), { worker: 'w-g' });
    if (s.status !== 'spent') throw new Error('expected a spend');
    expect(
      await ledger.recordEscrowFeeCredit({ companyAnchor: anchor, spendEntryId: s.entryId, counterpartRef: 'w-g', jobRef: 'job-1', now: day(2) }),
    ).toEqual({ status: 'refused', reason: 'unpaid_unlock' });
  });

  it('one credit back per unlock until 0103 question 7 rules otherwise', async () => {
    const anchor = await makeCompany(db);
    await buyPack(anchor, 5, T0);
    const s1 = await spend(anchor, day(1), { worker: 'w-1' });
    const s2 = await spend(anchor, day(1), { worker: 'w-2' });
    if (s1.status !== 'spent' || s2.status !== 'spent') throw new Error('expected spends');
    await ledger.creditBackForReview({ companyAnchor: anchor, spendEntryId: s1.entryId, now: day(2) });
    expect(
      await ledger.recordEscrowFeeCredit({ companyAnchor: anchor, spendEntryId: s1.entryId, counterpartRef: 'w-1', jobRef: 'job-1', now: day(2) }),
    ).toEqual({ status: 'refused', reason: 'review_credited' });
    await ledger.recordEscrowFeeCredit({ companyAnchor: anchor, spendEntryId: s2.entryId, counterpartRef: 'w-2', jobRef: 'job-1', now: day(2) });
    expect(await ledger.creditBackForReview({ companyAnchor: anchor, spendEntryId: s2.entryId, now: day(3) })).toEqual({
      status: 'refused',
      reason: 'fee_credited',
    });

    const both = new UnlockLedger(store, { reviewAndFeeCreditOnOneUnlock: true });
    expect(await both.creditBackForReview({ companyAnchor: anchor, spendEntryId: s2.entryId, now: day(3) })).toMatchObject({
      status: 'credited',
    });
  });
});

describe('the pure rules', () => {
  const lot = (over: Partial<UnlockLot>): UnlockLot => ({
    lotId: over.lotId ?? 'l',
    companyAnchor: 'c',
    source: 'pack',
    quantity: 5,
    remaining: 5,
    grantedAt: T0,
    expiresAt: addMonths(T0, 12),
    periodStart: null,
    price: { currency: 'USD', minor: 5_000 },
    launchPrice: true,
    stripeRef: 'cs',
    closedAt: null,
    closedReason: null,
    ...over,
  });

  it('months clamp to the month’s last day', () => {
    expect(addMonths(new Date('2027-01-31T10:00:00Z'), 1)).toEqual(new Date('2027-02-28T10:00:00Z'));
    expect(addMonths(new Date('2028-02-29T00:00:00Z'), 12)).toEqual(new Date('2029-02-28T00:00:00Z'));
  });

  it('the order breaks ties by grant time, then id', () => {
    const order = spendOrder(
      [
        lot({ lotId: 'b', source: 'review_credit', expiresAt: day(100) }),
        lot({ lotId: 'a', source: 'pack', expiresAt: day(100) }),
        lot({ lotId: 'g', source: 'grant', expiresAt: null }),
        lot({ lotId: 'x', source: 'pack', expiresAt: day(50), remaining: 0 }),
        lot({ lotId: 'p', source: 'plan', expiresAt: day(60) }),
      ],
      T0,
    );
    expect(order.map((l) => l.lotId)).toEqual(['p', 'g', 'a', 'b']);
  });

  it('the balance names the next expiry', () => {
    const b = balanceOf([lot({ lotId: '1', expiresAt: day(10), remaining: 2 }), lot({ lotId: '2', expiresAt: day(10), remaining: 3 }), lot({ lotId: '3', expiresAt: day(20) })], T0);
    expect(b.nextExpiry).toEqual({ at: day(10), unlocks: 5 });
    expect(b.total).toBe(10);
  });

  it('the refund window is 14 days to the millisecond', () => {
    expect(refundCheck(lot({}), new Date(day(14).getTime() - 1))).toEqual({ ok: true });
    expect(refundCheck(lot({}), day(14))).toEqual({ ok: false, reason: 'window_closed' });
  });
});
