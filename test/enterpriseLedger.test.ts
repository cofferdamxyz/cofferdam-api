// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The unlock ledger (decision 0103 rule 6, decision 0106 rules 12, 13 and 16;
 * build plan D1), as ruled 2026-12-02 (0103 questions 6 and 7, 0106 question
 * 9: one unlock per role), on an in-memory Postgres with the real migrations.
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
import { enterpriseDb, makeCompany, makeMember, type EnterpriseDb } from './fixtures/enterprise/pglite.js';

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

/** A company with one recruiter, the member who posts its roles. */
async function company(market: 'us' | 'br' | 'mx' = 'us') {
  const anchor = await makeCompany(db, market);
  const recruiter = await makeMember(db, anchor, ['recruiter']);
  return { anchor, recruiter };
}

let n = 0;
function newRole(): string {
  n += 1;
  return `role-${n}`;
}

async function hold(c: { anchor: string; recruiter: string }, at: Date, role = newRole()) {
  return { role, result: await ledger.holdForRole({ companyAnchor: c.anchor, roleRef: role, memberPseudonym: c.recruiter, source: 'app', now: at }) };
}

async function accept(anchor: string, role: string, at: Date, worker = `worker-${role}`) {
  return ledger.spendForRole({ companyAnchor: anchor, roleRef: role, counterpartRef: worker, source: 'app', now: at });
}

/** A role posted and accepted at once: its spend. */
async function spendOne(c: { anchor: string; recruiter: string }, at: Date, worker?: string) {
  const h = await hold(c, at);
  if (h.result.status !== 'held') throw new Error(`expected a hold, got ${h.result.status}`);
  return accept(c.anchor, h.role, at, worker);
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

/** Every lot's `remaining` equals the sum of its journal's deltas, and `held` is within it. */
async function expectJournalBalances(anchor: string) {
  const { rows } = await db.pg.query<{ lot_id: string; remaining: number; held: number; sum: number }>(
    `SELECT l.lot_id, l.remaining, l.held, COALESCE(sum(e.delta), 0)::int AS sum
       FROM unlock_lots l LEFT JOIN unlock_entries e ON e.lot_id = l.lot_id
      WHERE l.company_anchor = $1 GROUP BY l.lot_id, l.remaining, l.held`,
    [anchor],
  );
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) expect(r.sum, r.lot_id).toBe(r.remaining);
  const holds = await db.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM unlock_holds WHERE company_anchor = $1 AND status = 'held'`, [anchor]);
  expect(rows.reduce((s, r) => s + r.held, 0)).toBe(holds.rows[0]!.n);
}

describe('the free grant', () => {
  it('is 5 unlocks, once per company, never expiring', async () => {
    const { anchor } = await company();
    const first = await ledger.grantFreeUnlocks(anchor, T0);
    expect(first.status).toBe('granted');
    expect(await ledger.grantFreeUnlocks(anchor, day(30))).toEqual({ status: 'already_granted', lotId: first.lotId });
    expect(await ledger.balance(anchor, day(3650))).toEqual({
      total: FREE_GRANT_UNLOCKS,
      bySource: { grant: 5, plan: 0, pack: 0, review_credit: 0 },
      held: 0,
      nextExpiry: null,
    });
    await expectJournalBalances(anchor);
  });

  it('needs a company that exists', async () => {
    await expect(ledger.grantFreeUnlocks('0x' + '9'.repeat(64), T0)).rejects.toMatchObject({ code: 'unknown_company' });
  });
});

describe('one unlock per role (0106 question 9)', () => {
  it('holds when the role is posted, spends at the first accept, and later accepts cost nothing', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const { role, result } = await hold(c, T0);
    expect(result).toMatchObject({ status: 'held', source: 'grant', replayed: false });
    expect(await ledger.balance(c.anchor, T0)).toMatchObject({ total: 4, held: 1 });
    const first = await accept(c.anchor, role, day(1), 'w-first');
    expect(first).toMatchObject({ status: 'spent', replayed: false });
    const second = await accept(c.anchor, role, day(2), 'w-second');
    expect(second).toMatchObject({ status: 'spent', replayed: true, entryId: (first as { entryId: number }).entryId });
    expect(await ledger.balance(c.anchor, day(2))).toMatchObject({ total: 4, held: 0 });
    const spend = await db.pg.query(`SELECT counterpart_ref, job_ref FROM unlock_entries WHERE kind = 'spend' AND company_anchor = $1`, [c.anchor]);
    expect(spend.rows).toEqual([{ counterpart_ref: 'w-first', job_ref: role }]);
    await expectJournalBalances(c.anchor);
  });

  it('a hold is idempotent by role, and a role that ended cannot hold again', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const a = await hold(c, T0);
    const b = await hold(c, day(1), a.role);
    expect(b.result).toMatchObject({ status: 'held', replayed: true });
    expect(await ledger.balance(c.anchor, day(1))).toMatchObject({ total: 4, held: 1 });
    expect(await ledger.releaseForRole({ companyAnchor: c.anchor, roleRef: a.role, source: 'app', now: day(2) })).toEqual({
      status: 'released',
      replayed: false,
    });
    expect((await hold(c, day(3), a.role)).result).toEqual({ status: 'refused', reason: 'role_ended' });
    expect(await accept(c.anchor, a.role, day(3))).toEqual({ status: 'refused', reason: 'role_ended' });
  });

  it('a role that ends with no accept gives its unit back; a spent one cannot be released', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const a = await hold(c, T0);
    await ledger.releaseForRole({ companyAnchor: c.anchor, roleRef: a.role, source: 'plane', now: day(1) });
    expect(await ledger.balance(c.anchor, day(1))).toMatchObject({ total: 5, held: 0 });
    const b = await hold(c, day(1));
    await accept(c.anchor, b.role, day(2));
    expect(await ledger.releaseForRole({ companyAnchor: c.anchor, roleRef: b.role, source: 'app', now: day(3) })).toEqual({
      status: 'refused',
      reason: 'already_spent',
    });
    expect(await ledger.releaseForRole({ companyAnchor: c.anchor, roleRef: 'role-never', source: 'app', now: day(3) })).toEqual({
      status: 'refused',
      reason: 'no_hold',
    });
    expect(await accept(c.anchor, 'role-never', day(3))).toEqual({ status: 'refused', reason: 'no_hold' });
    await expectJournalBalances(c.anchor);
  });

  it('only an active recruiter or it_admin holds for the company', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const viewer = await makeMember(db, c.anchor, ['viewer', 'finance']);
    const gone = await makeMember(db, c.anchor, ['recruiter'], 'deactivated');
    const admin = await makeMember(db, c.anchor, ['it_admin']);
    const other = await company();
    const as = (memberPseudonym: string) =>
      ledger.holdForRole({ companyAnchor: c.anchor, roleRef: newRole(), memberPseudonym, source: 'app', now: T0 });
    expect(await as(viewer)).toEqual({ status: 'refused', reason: 'not_authorized' });
    expect(await as(gone)).toEqual({ status: 'refused', reason: 'not_authorized' });
    expect(await as(other.recruiter)).toEqual({ status: 'refused', reason: 'not_authorized' });
    expect(await as(admin)).toMatchObject({ status: 'held' });
    // A replay of another member's role answers only to a member who may spend.
    const posted = await hold(c, T0);
    expect(
      await ledger.holdForRole({ companyAnchor: c.anchor, roleRef: posted.role, memberPseudonym: viewer, source: 'app', now: T0 }),
    ).toEqual({ status: 'refused', reason: 'not_authorized' });
  });

  it('answers insufficient when nothing is left, and holds nothing', async () => {
    const c = await company();
    expect((await hold(c, T0)).result).toEqual({ status: 'insufficient' });
    const { rows } = await db.pg.query('SELECT 1 FROM unlock_holds WHERE company_anchor = $1', [c.anchor]);
    expect(rows).toEqual([]);
  });

  // PGlite runs one connection and queues transactions, so this proves the
  // result under interleaved calls, not Postgres's row lock: a check against a
  // real Postgres (the development PS-5) comes before any route spends.
  it('never holds more than the company has under concurrent postings', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const results = await Promise.all(Array.from({ length: 12 }, () => hold(c, day(1))));
    expect(results.filter((r) => r.result.status === 'held')).toHaveLength(5);
    expect(results.filter((r) => r.result.status === 'insufficient')).toHaveLength(7);
    expect(await ledger.balance(c.anchor, day(1))).toMatchObject({ total: 0, held: 5 });
    await expectJournalBalances(c.anchor);
  });

  it('refuses an address as the role, the member or the worker', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    await expect(hold(c, T0, `role-${ADDRESS}`)).rejects.toBeInstanceOf(LedgerError);
    await expect(
      ledger.holdForRole({ companyAnchor: c.anchor, roleRef: newRole(), memberPseudonym: ADDRESS, source: 'app', now: T0 }),
    ).rejects.toMatchObject({ code: 'bad_input' });
    const h = await hold(c, T0);
    await expect(accept(c.anchor, h.role, T0, ADDRESS)).rejects.toMatchObject({ code: 'bad_input' });
    expect(await ledger.balance(c.anchor, T0)).toMatchObject({ total: 4, held: 1 });
  });

  it('logs every hold, spend and release for the company, never the worker', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const a = await hold(c, T0);
    await accept(c.anchor, a.role, day(1), 'w-secret');
    const b = await hold(c, day(1));
    await ledger.releaseForRole({ companyAnchor: c.anchor, roleRef: b.role, source: 'plane', now: day(2) });
    const { rows } = await db.pg.query<{ action: string; actor_ref: string; detail: Record<string, unknown> }>(
      'SELECT action, actor_ref, detail FROM audit_log WHERE company_anchor = $1 ORDER BY audit_id',
      [c.anchor],
    );
    expect(rows.map((r) => r.action)).toEqual(['unlock.hold', 'unlock.spend', 'unlock.hold', 'unlock.release']);
    expect(rows.every((r) => r.actor_ref === c.recruiter)).toBe(true);
    expect(rows[3]?.detail).toEqual({ role_ref: b.role, source: 'plane' });
    expect(JSON.stringify(rows)).not.toContain('w-secret');
  });

  it('lists what was spent, by role', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const a = await hold(c, day(1));
    await accept(c.anchor, a.role, day(2));
    await accept(c.anchor, a.role, day(3));
    const b = await hold(c, day(1));
    await accept(c.anchor, b.role, day(4));
    const byJob = await ledger.spendsByJob(c.anchor);
    expect(byJob.map((j) => [j.jobRef, j.unlocks])).toEqual([
      [a.role, 1],
      [b.role, 1],
    ]);
    expect(byJob[0]?.lastAt).toEqual(day(2));
  });
});

describe('the order units are held in (ruled 2026-12-02)', () => {
  it('plan lots first, then packs and credits by earliest expiry, then the grant last', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const packLate = await buyPack(c.anchor, 5, day(2));
    const packEarly = await buyPack(c.anchor, 5, day(1));
    await ledger.issuePlanUnlocks({ companyAnchor: c.anchor, periodStart: new Date('2027-01-01T00:00:00Z'), quantity: 5, now: day(3) });
    const sources: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await hold(c, day(4));
      if (r.result.status !== 'held') throw new Error('expected a hold');
      const lotId = r.result.lotId;
      sources.push(r.result.source + (lotId === packEarly.lotId ? ':early' : lotId === packLate.lotId ? ':late' : ''));
    }
    expect(sources).toEqual([
      ...Array(5).fill('plan'),
      ...Array(5).fill('pack:early'),
      ...Array(5).fill('pack:late'),
      ...Array(5).fill('grant'),
    ]);
    expect(await ledger.balance(c.anchor, day(4))).toMatchObject({ total: 0, held: 20 });
    await expectJournalBalances(c.anchor);
  });
});

describe('plan unlocks roll over once', () => {
  it('a month’s unlocks last 60 days, so they cover the next month and lapse after', async () => {
    const c = await company();
    const jan = new Date('2027-01-01T00:00:00Z');
    const feb = new Date('2027-02-01T00:00:00Z');
    await ledger.issuePlanUnlocks({ companyAnchor: c.anchor, periodStart: jan, quantity: 5, now: jan });
    await ledger.issuePlanUnlocks({ companyAnchor: c.anchor, periodStart: feb, quantity: 5, now: feb });
    const midFeb = new Date('2027-02-15T00:00:00Z');
    expect((await ledger.balance(c.anchor, midFeb)).bySource.plan).toBe(10);
    // January's go first: they lapse first.
    const r = await spendOne(c, midFeb);
    const lots = await store.lots(c.anchor);
    expect(r).toMatchObject({ status: 'spent', lotId: lots.find((l) => l.periodStart?.getTime() === jan.getTime())?.lotId });
    const lapse = new Date('2027-03-02T00:00:00Z');
    expect((await ledger.balance(c.anchor, lapse)).bySource.plan).toBe(5);
    expect(await ledger.expire(c.anchor, lapse)).toEqual({ lots: 1, unlocks: 4 });
    expect(await ledger.expire(c.anchor, lapse)).toEqual({ lots: 0, unlocks: 0 });
    await expectJournalBalances(c.anchor);
  });

  it('once per month, nothing for a plan with none, never for a lapsed period, and a period starts a UTC month', async () => {
    const { anchor } = await company();
    const p = new Date('2027-01-01T00:00:00Z');
    const a = await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: p, quantity: 5, now: p });
    // A switch from monthly to yearly billing inside January issues nothing more.
    expect(await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: p, quantity: 5, now: day(1) })).toEqual({
      status: 'already_issued',
      lotId: (a as { lotId: string }).lotId,
    });
    expect(await ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: p, quantity: 0, now: p })).toEqual({ status: 'none' });
    await expect(
      ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: p, quantity: 5, now: new Date('2027-04-01T00:00:00Z') }),
    ).rejects.toMatchObject({ code: 'bad_input' });
    await expect(
      ledger.issuePlanUnlocks({ companyAnchor: anchor, periodStart: new Date('2027-01-15T00:00:00Z'), quantity: 5, now: T0 }),
    ).rejects.toMatchObject({ code: 'bad_input' });
  });

  it('a lot issued ahead of its month cannot be held before it starts', async () => {
    const c = await company();
    const next = new Date('2027-02-01T00:00:00Z');
    await ledger.issuePlanUnlocks({ companyAnchor: c.anchor, periodStart: next, quantity: 5, now: new Date('2027-01-31T00:00:00Z') });
    expect((await hold(c, new Date('2027-01-31T12:00:00Z'))).result).toEqual({ status: 'insufficient' });
    expect((await hold(c, next)).result).toMatchObject({ status: 'held', source: 'plan' });
  });
});

describe('a held unit and its lot’s expiry (question 2)', () => {
  it('is spent as if its lot had not expired, and only the rest lapses', async () => {
    const c = await company();
    const jan = new Date('2027-01-01T00:00:00Z');
    await ledger.issuePlanUnlocks({ companyAnchor: c.anchor, periodStart: jan, quantity: 5, now: jan });
    const a = await hold(c, jan);
    const lapse = new Date('2027-03-02T00:00:00Z');
    expect(await ledger.expire(c.anchor, lapse)).toEqual({ lots: 1, unlocks: 4 });
    expect(await ledger.balance(c.anchor, lapse)).toMatchObject({ total: 0, held: 1 });
    expect(await accept(c.anchor, a.role, day(60))).toMatchObject({ status: 'spent' });
    expect(await ledger.expire(c.anchor, day(61))).toEqual({ lots: 0, unlocks: 0 });
    const [lot] = await store.lots(c.anchor);
    expect(lot).toMatchObject({ remaining: 0, held: 0, closedReason: 'expired' });
    await expectJournalBalances(c.anchor);
  });

  it('is released into its expired lot, and lapses at the next sweep', async () => {
    const c = await company();
    const jan = new Date('2027-01-01T00:00:00Z');
    await ledger.issuePlanUnlocks({ companyAnchor: c.anchor, periodStart: jan, quantity: 5, now: jan });
    const a = await hold(c, jan);
    const lapse = new Date('2027-03-02T00:00:00Z');
    await ledger.expire(c.anchor, lapse);
    await ledger.releaseForRole({ companyAnchor: c.anchor, roleRef: a.role, source: 'plane', now: day(60) });
    expect(await ledger.balance(c.anchor, day(60))).toMatchObject({ total: 0, held: 0 });
    expect(await ledger.expire(c.anchor, day(61))).toEqual({ lots: 1, unlocks: 1 });
    await expectJournalBalances(c.anchor);
  });
});

describe('packs', () => {
  it('last 12 months, then expire', async () => {
    const c = await company();
    const bought = await buyPack(c.anchor, 15, T0);
    expect(bought.expiresAt).toEqual(addMonths(T0, 12));
    expect((await ledger.balance(c.anchor, addMonths(T0, 12))).total).toBe(0);
    expect((await ledger.balance(c.anchor, day(364))).total).toBe(15);
    expect((await hold(c, addMonths(T0, 12))).result).toEqual({ status: 'insufficient' });
    expect(await ledger.expire(c.anchor, addMonths(T0, 12))).toEqual({ lots: 1, unlocks: 15 });
    await expectJournalBalances(c.anchor);
  });

  it('are recorded once per Stripe object, at the price paid, in the company’s market currency', async () => {
    const { anchor } = await company();
    const a = await buyPack(anchor, 40, T0, 'cs_once');
    expect(await buyPack(anchor, 40, day(1), 'cs_once')).toEqual({ status: 'already_recorded', lotId: a.lotId, expiresAt: a.expiresAt });
    const [lot] = await store.lots(anchor);
    expect(lot).toMatchObject({ source: 'pack', quantity: 40, price: { currency: 'USD', minor: 29_900 }, launchPrice: true });
    await expect(buyPack(anchor, 15, day(1), 'cs_once')).rejects.toMatchObject({ code: 'idempotency_conflict' });
    const other = await company();
    await expect(buyPack(other.anchor, 40, T0, 'cs_once')).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(buyPack(anchor, 7, T0)).rejects.toMatchObject({ code: 'bad_input' });
    const br = await company('br');
    await expect(buyPack(br.anchor, 5, T0)).rejects.toMatchObject({ code: 'bad_input' });
  });

  it('a unique violation the company lock cannot prevent is an idempotency conflict', async () => {
    const a = await company();
    const b = await company();
    await buyPack(a.anchor, 5, T0, 'cs_race');
    // As if company b's transaction had read before company a's committed.
    await expect(
      store.transaction(async (tx) => {
        await tx.lockCompany(b.anchor);
        await tx.insertLot({
          companyAnchor: b.anchor,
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

  it('an untouched pack is refundable within 14 days (0103 question 6)', async () => {
    const c = await company();
    const pack = await buyPack(c.anchor, 5, T0);
    expect(await ledger.refundPack({ companyAnchor: c.anchor, lotId: pack.lotId, now: day(13) })).toEqual({
      status: 'refunded',
      refund: { currency: 'USD', minor: 5_000 },
      unlocks: 5,
      replayed: false,
    });
    expect(await ledger.refundPack({ companyAnchor: c.anchor, lotId: pack.lotId, now: day(13) })).toMatchObject({ replayed: true });
    expect((await hold(c, day(13))).result).toEqual({ status: 'insufficient' });
    await expectJournalBalances(c.anchor);
  });

  it('a held unit counts as used: a pack with a hold, a spent one, a late one, another company’s and a grant are not refundable', async () => {
    const c = await company();
    const heldPack = await buyPack(c.anchor, 5, T0);
    const h = await hold(c, day(1));
    expect(await ledger.refundPack({ companyAnchor: c.anchor, lotId: heldPack.lotId, now: day(2) })).toEqual({ status: 'refused', reason: 'touched' });
    await ledger.releaseForRole({ companyAnchor: c.anchor, roleRef: h.role, source: 'app', now: day(2) });
    const late = await buyPack(c.anchor, 5, T0);
    expect(await ledger.refundPack({ companyAnchor: c.anchor, lotId: late.lotId, now: day(14) })).toEqual({
      status: 'refused',
      reason: 'window_closed',
    });
    const other = await company();
    expect(await ledger.refundPack({ companyAnchor: other.anchor, lotId: late.lotId, now: day(1) })).toEqual({ status: 'refused', reason: 'unknown_lot' });
    const grant = await ledger.grantFreeUnlocks(other.anchor, T0);
    expect(await ledger.refundPack({ companyAnchor: other.anchor, lotId: grant.lotId, now: day(1) })).toEqual({
      status: 'refused',
      reason: 'not_a_pack',
    });
    // Released, the pack is untouched again.
    expect(await ledger.refundPack({ companyAnchor: c.anchor, lotId: heldPack.lotId, now: day(3) })).toMatchObject({ status: 'refunded' });
  });
});

describe('a leaver’s role re-posted (question 6)', () => {
  /** A role the company's recruiter posted and spent, then the recruiter left. */
  async function spentRole(leave = true) {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const admin = await makeMember(db, c.anchor, ['it_admin']);
    const a = await hold(c, T0);
    await accept(c.anchor, a.role, day(1));
    if (leave) await db.pg.query(`UPDATE members SET status = 'deactivated' WHERE pseudonym = $1`, [c.recruiter]);
    return { c, admin, from: a.role };
  }
  const carry = (c: { anchor: string }, from: string, to: string, member: string, closedAt: Date, now: Date) =>
    ledger.carrySpentUnlock({ companyAnchor: c.anchor, fromRoleRef: from, toRoleRef: to, memberPseudonym: member, roleClosedAt: closedAt, source: 'app', now });

  it('within 14 days of closing carries the spent unlock, once, at no new cost', async () => {
    const { c, admin, from } = await spentRole();
    const to = newRole();
    expect(await carry(c, from, to, admin, day(5), day(18))).toMatchObject({ status: 'carried', replayed: false });
    expect(await carry(c, from, to, admin, day(5), day(18))).toMatchObject({ status: 'carried', replayed: true });
    expect(await carry(c, from, newRole(), admin, day(5), day(18))).toEqual({ status: 'refused', reason: 'already_carried' });
    // The new role's accept answers the carried spend; nothing more is spent.
    expect(await accept(c.anchor, to, day(19))).toMatchObject({ status: 'spent', replayed: true });
    expect(await ledger.balance(c.anchor, day(19))).toMatchObject({ total: 4, held: 0 });
    await expectJournalBalances(c.anchor);
  });

  it('not after 14 days, not for a role never spent, not by a member who may not spend', async () => {
    const { c, admin, from } = await spentRole();
    expect(await carry(c, from, newRole(), admin, day(5), day(19))).toEqual({ status: 'refused', reason: 'window_closed' });
    const viewer = await makeMember(db, c.anchor, ['viewer']);
    expect(await carry(c, from, newRole(), viewer, day(5), day(6))).toEqual({ status: 'refused', reason: 'not_authorized' });
    const open = await hold({ anchor: c.anchor, recruiter: admin }, day(2));
    expect(await carry(c, open.role, newRole(), admin, day(5), day(6))).toEqual({ status: 'refused', reason: 'not_spent' });
    expect(await carry(c, from, open.role, admin, day(5), day(6))).toEqual({ status: 'refused', reason: 'role_exists' });
  });

  it('only a leaver’s role: one whose poster is still a member is not carried', async () => {
    const { c, admin, from } = await spentRole(false);
    expect(await carry(c, from, newRole(), admin, day(5), day(6))).toEqual({ status: 'refused', reason: 'poster_still_member' });
  });
});

describe('credits back: one per spent unlock (0103 question 7)', () => {
  it('a review gives one unlock back, once per spend', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const s = await spendOne(c, day(1));
    if (s.status !== 'spent') throw new Error('expected a spend');
    expect(await ledger.creditBackForReview({ companyAnchor: c.anchor, spendEntryId: s.entryId, now: day(5) })).toMatchObject({
      status: 'credited',
      replayed: false,
    });
    expect(await ledger.creditBackForReview({ companyAnchor: c.anchor, spendEntryId: s.entryId, now: day(6) })).toMatchObject({ replayed: true });
    expect((await ledger.balance(c.anchor, day(6))).bySource).toEqual({ grant: 4, plan: 0, pack: 0, review_credit: 1 });
    const other = await company();
    expect(await ledger.creditBackForReview({ companyAnchor: other.anchor, spendEntryId: s.entryId, now: day(6) })).toEqual({
      status: 'refused',
      reason: 'not_a_spend',
    });
    await expectJournalBalances(c.anchor);
  });

  it('ends at stage 2: the policy turned off refuses a new review credit', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const s = await spendOne(c, day(1));
    if (s.status !== 'spent') throw new Error('expected a spend');
    const stage2 = new UnlockLedger(store, { reviewCreditBack: false });
    expect(await stage2.creditBackForReview({ companyAnchor: c.anchor, spendEntryId: s.entryId, now: day(2) })).toEqual({
      status: 'refused',
      reason: 'review_credit_ended',
    });
  });

  it('a funded escrow with the role’s first worker turns a bought unlock into fee credit, never cash', async () => {
    const c = await company();
    await buyPack(c.anchor, 15, T0); // US$125 for 15: 833 cents an unlock
    const s = await spendOne(c, day(1), 'w-fee');
    if (s.status !== 'spent') throw new Error('expected a spend');
    const fee = (worker: string, job: string, at: Date) =>
      ledger.recordEscrowFeeCredit({ companyAnchor: c.anchor, spendEntryId: s.entryId, counterpartRef: worker, jobRef: job, now: at });
    expect(await fee('w-other', 'job-fee', day(2))).toEqual({ status: 'refused', reason: 'other_worker' });
    expect(await fee('w-fee', 'job-fee', day(2))).toMatchObject({
      status: 'credited',
      replayed: false,
      credit: { amount: { currency: 'USD', minor: 833 }, status: 'open' },
    });
    expect(await fee('w-fee', 'job-fee', day(3))).toMatchObject({ status: 'credited', replayed: true });
    expect(await fee('w-fee', 'job-2', day(3))).toEqual({ status: 'refused', reason: 'already_credited' });
    expect((await ledger.balance(c.anchor, day(3))).total).toBe(14);
  });

  it('an unlock that cost nothing earns no fee credit', async () => {
    const c = await company();
    await ledger.grantFreeUnlocks(c.anchor, T0);
    const s = await spendOne(c, day(1), 'w-g');
    if (s.status !== 'spent') throw new Error('expected a spend');
    expect(
      await ledger.recordEscrowFeeCredit({ companyAnchor: c.anchor, spendEntryId: s.entryId, counterpartRef: 'w-g', jobRef: 'job-1', now: day(2) }),
    ).toEqual({ status: 'refused', reason: 'unpaid_unlock' });
  });

  it('never both a review credit and fee credit for one unlock', async () => {
    const c = await company();
    await buyPack(c.anchor, 5, T0);
    const s1 = await spendOne(c, day(1), 'w-1');
    const s2 = await spendOne(c, day(1), 'w-2');
    if (s1.status !== 'spent' || s2.status !== 'spent') throw new Error('expected spends');
    await ledger.creditBackForReview({ companyAnchor: c.anchor, spendEntryId: s1.entryId, now: day(2) });
    expect(
      await ledger.recordEscrowFeeCredit({ companyAnchor: c.anchor, spendEntryId: s1.entryId, counterpartRef: 'w-1', jobRef: 'job-1', now: day(2) }),
    ).toEqual({ status: 'refused', reason: 'review_credited' });
    await ledger.recordEscrowFeeCredit({ companyAnchor: c.anchor, spendEntryId: s2.entryId, counterpartRef: 'w-2', jobRef: 'job-1', now: day(2) });
    expect(await ledger.creditBackForReview({ companyAnchor: c.anchor, spendEntryId: s2.entryId, now: day(3) })).toEqual({
      status: 'refused',
      reason: 'fee_credited',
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
    held: 0,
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

  it('the order puts the grant last and breaks ties by grant time, then id; a lot fully held is skipped', () => {
    const order = spendOrder(
      [
        lot({ lotId: 'b', source: 'review_credit', expiresAt: day(100) }),
        lot({ lotId: 'a', source: 'pack', expiresAt: day(100) }),
        lot({ lotId: 'g', source: 'grant', expiresAt: null }),
        lot({ lotId: 'x', source: 'pack', expiresAt: day(50), remaining: 0 }),
        lot({ lotId: 'h', source: 'pack', expiresAt: day(40), remaining: 2, held: 2 }),
        lot({ lotId: 'p', source: 'plan', expiresAt: day(60) }),
      ],
      T0,
    );
    expect(order.map((l) => l.lotId)).toEqual(['p', 'a', 'b', 'g']);
  });

  it('the balance counts what can be held, the held units apart, and names the next expiry', () => {
    const b = balanceOf(
      [lot({ lotId: '1', expiresAt: day(10), remaining: 2 }), lot({ lotId: '2', expiresAt: day(10), remaining: 3, held: 1 }), lot({ lotId: '3', expiresAt: day(20) })],
      T0,
    );
    expect(b).toMatchObject({ total: 9, held: 1, nextExpiry: { at: day(10), unlocks: 4 } });
  });

  it('the refund window is 14 days to the millisecond, and a held unit touches the pack', () => {
    expect(refundCheck(lot({}), new Date(day(14).getTime() - 1))).toEqual({ ok: true });
    expect(refundCheck(lot({}), day(14))).toEqual({ ok: false, reason: 'window_closed' });
    expect(refundCheck(lot({ held: 1 }), day(1))).toEqual({ ok: false, reason: 'touched' });
  });
});
