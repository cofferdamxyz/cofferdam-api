// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Plans, prices and the AI limit (decision 0106 rules 12, 16 and 17; build plan
 * D1), and the plan store on PGlite.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import {
  LAUNCH_PRICES,
  MODEL_WORK,
  PLAN_LIMITS,
  aiBudget,
  hasFeature,
  limitsFor,
  listPrice,
  mayRun,
  overageFor,
  priceForCompany,
  seatCheck,
  type ActionKind,
  type EnterpriseContract,
} from '../src/services/enterprise/plans.js';
import { PgPlanStore } from '../src/services/enterprise/planStore.js';
import { enterpriseDb, makeCompany, type EnterpriseDb } from './fixtures/enterprise/pglite.js';

describe('plan limits', () => {
  it('match the build plan: members, AI credits, included unlocks', () => {
    expect([PLAN_LIMITS.free.members, PLAN_LIMITS.team.members, PLAN_LIMITS.enterprise.members]).toEqual([1, 10, 100]);
    expect([PLAN_LIMITS.free.aiCreditsMonth, PLAN_LIMITS.team.aiCreditsMonth, PLAN_LIMITS.enterprise.aiCreditsMonth]).toEqual([
      1_000, 20_000, 1_000_000,
    ]);
    expect(PLAN_LIMITS.free.aiCreditsDay).toBe(100);
    expect([
      PLAN_LIMITS.free.includedUnlocksMonth,
      PLAN_LIMITS.team.includedUnlocksMonth,
      PLAN_LIMITS.enterprise.includedUnlocksMonth,
    ]).toEqual([0, 5, 50]);
    expect(PLAN_LIMITS.enterprise.overagePer2000Credits).toBeNull();
  });

  it('each plan has its predecessor’s features and more', () => {
    for (const f of PLAN_LIMITS.free.features) expect(hasFeature(PLAN_LIMITS.team, f)).toBe(true);
    for (const f of PLAN_LIMITS.team.features) expect(hasFeature(PLAN_LIMITS.enterprise, f)).toBe(true);
    expect(hasFeature(PLAN_LIMITS.team, 'sso')).toBe(false);
    expect(hasFeature(PLAN_LIMITS.team, 'audit_log')).toBe(true);
    expect(hasFeature(PLAN_LIMITS.free, 'company_connections')).toBe(false);
    expect(hasFeature(PLAN_LIMITS.enterprise, 'scim')).toBe(true);
  });

  it('an Enterprise contract replaces the defaults only while it runs, and only on Enterprise', () => {
    const contract: EnterpriseContract = {
      membersLimit: 500,
      aiCreditsMonth: 2_000_000,
      unlocksMonth: 80,
      overagePer2000Credits: { currency: 'USD', minor: 80 },
      startsAt: new Date('2027-01-01T00:00:00Z'),
      endsAt: new Date('2028-01-01T00:00:00Z'),
    };
    const inside = limitsFor('enterprise', contract, new Date('2027-06-01T00:00:00Z'));
    expect([inside.members, inside.aiCreditsMonth, inside.includedUnlocksMonth]).toEqual([500, 2_000_000, 80]);
    // A price alone cannot authorize spend (0159).
    expect(limitsFor('enterprise', contract)).toBe(PLAN_LIMITS.enterprise);
    for (const limits of [inside, limitsFor('enterprise'), ...['2026-12-31', '2028-01-01', 'invalid'].map(
      date => limitsFor('enterprise', contract, new Date(date)),
    )]) {
      expect(aiBudget(limits, { month: limits.aiCreditsMonth, day: 0 }).state).toBe('stopped');
      expect(overageFor(limits, limits.aiCreditsMonth + 1)).toBeNull();
    }
    expect(limitsFor('enterprise', contract, new Date('2028-01-01T00:00:00Z'))).toBe(PLAN_LIMITS.enterprise);
    expect(limitsFor('team', contract, new Date('2027-06-01T00:00:00Z'))).toBe(PLAN_LIMITS.team);
  });

  it('a contract without an overage rate stops at its budget, never billed at the USD default', () => {
    const contract: EnterpriseContract = {
      membersLimit: null,
      aiCreditsMonth: 300_000,
      unlocksMonth: 20,
      overagePer2000Credits: null,
      startsAt: new Date('2027-01-01T00:00:00Z'),
      endsAt: new Date('2028-01-01T00:00:00Z'),
    };
    const limits = limitsFor('enterprise', contract, new Date('2027-06-01T00:00:00Z'));
    expect(limits).toMatchObject({ overagePer2000Credits: null, atAiLimit: 'stop' });
    expect(overageFor(limits, 400_000)).toBeNull();
    expect(aiBudget(limits, { month: 300_000, day: 0 }).state).toBe('stopped');
  });

  it('seats count members and open invitations', () => {
    expect(seatCheck(PLAN_LIMITS.team, { members: 8, openInvitations: 1 })).toEqual({ ok: true, left: 0 });
    expect(seatCheck(PLAN_LIMITS.team, { members: 8, openInvitations: 2 })).toEqual({ ok: false, reason: 'member_limit', limit: 10 });
    expect(seatCheck(PLAN_LIMITS.free, { members: 1, openInvitations: 0 })).toMatchObject({ ok: false });
    expect(seatCheck(PLAN_LIMITS.enterprise, { members: 98, openInvitations: 1 })).toEqual({ ok: true, left: 0 });
    expect(seatCheck(PLAN_LIMITS.enterprise, { members: 99, openInvitations: 1 })).toEqual({ ok: false, reason: 'member_limit', limit: 100 });
    const unlimited = limitsFor('enterprise', {
      membersLimit: null,
      aiCreditsMonth: 1_000_000,
      unlocksMonth: 50,
      overagePer2000Credits: { currency: 'USD', minor: 100 },
      startsAt: new Date('2027-01-01T00:00:00Z'),
      endsAt: new Date('2028-01-01T00:00:00Z'),
    }, new Date('2027-06-01T00:00:00Z'));
    expect(seatCheck(unlimited, { members: 10_000, openInvitations: 500 }, 100)).toEqual({ ok: true, left: null });
    expect(() => seatCheck(PLAN_LIMITS.team, { members: 0, openInvitations: 0 }, 0)).toThrow(RangeError);
  });
});

describe('the AI limit stops only model work (0106 rule 12)', () => {
  const NEVER_STOPPED: ActionKind[] = [
    'hand_off',
    'signature',
    'escrow_fund',
    'escrow_release',
    'escrow_dispute',
    'withdrawal',
    'spend_unlock',
    'read_unlocks',
    'read_grants',
    'read_invoices',
    'read_audit_log',
    'tool_read',
  ];

  it('a stopped budget stops chat turns, drafts and matching runs', () => {
    expect([...MODEL_WORK].sort()).toEqual(['chat_turn', 'draft', 'matching_run']);
    for (const a of MODEL_WORK) expect(mayRun(a, 'stopped')).toBe(false);
  });

  it('and never a person’s own action', () => {
    for (const a of NEVER_STOPPED) for (const s of ['ok', 'alert', 'stopped', 'overage'] as const) expect(mayRun(a, s)).toBe(true);
  });

  it('Free stops at its daily cap or its month; Team at its month; Enterprise defaults to stopping', () => {
    expect(aiBudget(PLAN_LIMITS.free, { month: 300, day: 100 }).state).toBe('stopped');
    expect(aiBudget(PLAN_LIMITS.free, { month: 1_000, day: 0 }).state).toBe('stopped');
    expect(aiBudget(PLAN_LIMITS.free, { month: 799, day: 10 })).toEqual({ state: 'ok', percentOfMonth: 79, alertCrossed: null });
    expect(aiBudget(PLAN_LIMITS.free, { month: 800, day: 10 })).toEqual({ state: 'alert', percentOfMonth: 80, alertCrossed: 0.8 });
    expect(aiBudget(PLAN_LIMITS.team, { month: 12_400, day: 5_000 })).toEqual({ state: 'ok', percentOfMonth: 62, alertCrossed: null });
    expect(aiBudget(PLAN_LIMITS.team, { month: 20_000, day: 0 }).state).toBe('stopped');
    expect(aiBudget(PLAN_LIMITS.enterprise, { month: 1_000_000, day: 0 })).toEqual({ state: 'stopped', percentOfMonth: 100, alertCrossed: 1 });
    expect(mayRun('chat_turn', aiBudget(PLAN_LIMITS.enterprise, { month: 4_500_000, day: 0 }).state)).toBe(false);
  });

  it('rounds an illustrative Enterprise quote once per period in 2,000-credit blocks', () => {
    const quote = { ...PLAN_LIMITS.enterprise, atAiLimit: 'overage' as const,
      overagePer2000Credits: { currency: 'USD' as const, minor: 100 } };
    expect(overageFor(quote, 750_000)).toEqual({ currency: 'USD', minor: 0 });
    expect(overageFor(quote, 1_000_001)).toEqual({ currency: 'USD', minor: 100 });
    expect(overageFor(quote, 1_004_000)).toEqual({ currency: 'USD', minor: 200 });
    expect(overageFor(PLAN_LIMITS.team, 50_000)).toBeNull();
  });
});

describe('launch prices', () => {
  it('are 0106 rule 16’s and 0103 rule 6’s', () => {
    expect(listPrice('team_month', 'us')).toEqual({ currency: 'USD', minor: 4_900 });
    expect(listPrice('team_month', 'br')).toEqual({ currency: 'BRL', minor: 19_990 });
    expect(listPrice('team_month', 'mx')).toEqual({ currency: 'MXN', minor: 74_900 });
    expect(listPrice('team_year', 'br')).toEqual({ currency: 'BRL', minor: 199_900 });
    expect(LAUNCH_PRICES.pack_5).toEqual({ us: 5_000, br: 12_500, mx: 75_000 });
    expect(LAUNCH_PRICES.pack_15).toEqual({ us: 12_500, br: 31_900, mx: 189_900 });
    expect(LAUNCH_PRICES.pack_40).toEqual({ us: 29_900, br: 74_900, mx: 449_000 });
    expect(LAUNCH_PRICES.unlock).toEqual({ us: 1_000, br: 2_500, mx: 15_000 });
  });

  it('packs sit at about 0, 15 and 25 % off the unlock', () => {
    for (const m of ['us', 'br', 'mx'] as const) {
      const unit = LAUNCH_PRICES.unlock[m];
      const off = (size: 5 | 15 | 40) => 1 - LAUNCH_PRICES[`pack_${size}`][m] / (unit * size);
      expect(off(5)).toBeCloseTo(0, 5);
      expect(off(15)).toBeGreaterThan(0.14);
      expect(off(15)).toBeLessThan(0.18);
      expect(off(40)).toBeGreaterThan(0.24);
      expect(off(40)).toBeLessThan(0.26);
    }
  });

  it('a company keeps the lower of its locked price and the list (down-only)', () => {
    const later = { ...LAUNCH_PRICES, team_month: { us: 5_900, br: 24_990, mx: 89_900 } };
    expect(priceForCompany('team_month', 'us', { currency: 'USD', minor: 4_900 }, later)).toEqual({ currency: 'USD', minor: 4_900 });
    expect(priceForCompany('team_month', 'us', null, later)).toEqual({ currency: 'USD', minor: 5_900 });
    const cheaper = { ...LAUNCH_PRICES, team_month: { us: 3_900, br: 15_990, mx: 59_900 } };
    expect(priceForCompany('team_month', 'us', { currency: 'USD', minor: 4_900 }, cheaper)).toEqual({ currency: 'USD', minor: 3_900 });
    expect(() => priceForCompany('team_month', 'br', { currency: 'USD', minor: 1 })).toThrow(/price lock/);
  });
});

describe('the plan store', () => {
  let db: EnterpriseDb;
  let store: PgPlanStore;
  beforeAll(async () => {
    db = await enterpriseDb();
    store = new PgPlanStore(db.client);
  });
  const now = new Date('2027-02-10T12:00:00Z');

  it('a company without a live subscription is on Free', async () => {
    const anchor = await makeCompany(db);
    const plan = await store.currentPlan(anchor, now);
    expect(plan.plan).toBe('free');
    expect(plan.limits).toBe(PLAN_LIMITS.free);
    await db.pg.query(
      `INSERT INTO subscriptions (company_anchor, plan, billing_interval, market, currency, price_minor, launch_price, status,
         current_period_start, current_period_end)
       VALUES ($1, 'team', 'month', 'us', 'USD', 4900, true, 'canceled', $2, $3)`,
      [anchor, new Date('2027-01-01T00:00:00Z'), new Date('2027-02-01T00:00:00Z')],
    );
    expect((await store.currentPlan(anchor, now)).plan).toBe('free');
  });

  it('a live Team subscription gives Team, and only one can be live', async () => {
    const anchor = await makeCompany(db, 'br');
    const insert = `INSERT INTO subscriptions (company_anchor, plan, billing_interval, market, currency, price_minor, launch_price,
                      status, current_period_start, current_period_end)
                    VALUES ($1, 'team', 'month', 'br', 'BRL', 19990, true, $2, $3, $4)`;
    await db.pg.query(insert, [anchor, 'past_due', new Date('2027-02-01T00:00:00Z'), new Date('2027-03-01T00:00:00Z')]);
    const plan = await store.currentPlan(anchor, now);
    expect(plan.plan).toBe('team');
    expect(plan.subscription).toMatchObject({ price: { currency: 'BRL', minor: 19_990 }, launchPrice: true, status: 'past_due' });
    await expect(
      db.pg.query(insert, [anchor, 'active', new Date('2027-02-01T00:00:00Z'), new Date('2027-03-01T00:00:00Z')]),
    ).rejects.toThrow(/subscriptions_one_live/);
  });

  it('an Enterprise contract sets the limits and writes the audit log in the same transaction', async () => {
    const anchor = await makeCompany(db);
    await db.pg.query(
      `INSERT INTO subscriptions (company_anchor, plan, billing_interval, market, currency, price_minor, launch_price, status,
         current_period_start, current_period_end)
       VALUES ($1, 'enterprise', 'year', 'us', 'USD', 600000, true, 'active', $2, $3)`,
      [anchor, new Date('2027-01-01T00:00:00Z'), new Date('2028-01-01T00:00:00Z')],
    );
    await store.setContract(
      anchor,
      {
        membersLimit: null,
        aiCreditsMonth: 400_000,
        unlocksMonth: 30,
        overagePer2000Credits: { currency: 'USD', minor: 90 },
        currency: 'USD',
        startsAt: new Date('2027-01-01T00:00:00Z'),
        endsAt: new Date('2028-01-01T00:00:00Z'),
      },
      now,
    );
    const plan = await store.currentPlan(anchor, now);
    expect(plan.limits).toMatchObject({ members: null, aiCreditsMonth: 400_000, includedUnlocksMonth: 30 });
    const audit = await db.pg.query<{ action: string; actor_kind: string; detail: Record<string, unknown> }>(
      'SELECT action, actor_kind, detail FROM audit_log WHERE company_anchor = $1',
      [anchor],
    );
    expect(audit.rows).toEqual([
      expect.objectContaining({ action: 'plan.contract.set', actor_kind: 'founder', detail: expect.objectContaining({ unlocks_month: 30 }) }),
    ]);
    await expect(
      store.setContract(
        anchor,
        { membersLimit: 5, aiCreditsMonth: 1, unlocksMonth: 1, overagePer2000Credits: null, currency: 'USD', startsAt: now, endsAt: now },
        now,
      ),
    ).rejects.toThrow(RangeError);
  });

  it('a price lock only moves down', async () => {
    const anchor = await makeCompany(db, 'mx');
    expect(await store.priceLock(anchor, 'pack_15', 'mx')).toBeNull();
    expect(await store.recordPricePaid(anchor, 'pack_15', 'mx', { currency: 'MXN', minor: 189_900 }, now)).toEqual({
      currency: 'MXN',
      minor: 189_900,
    });
    await store.recordPricePaid(anchor, 'pack_15', 'mx', { currency: 'MXN', minor: 219_900 }, now);
    expect(await store.priceLock(anchor, 'pack_15', 'mx')).toEqual({ currency: 'MXN', minor: 189_900 });
    await store.recordPricePaid(anchor, 'pack_15', 'mx', { currency: 'MXN', minor: 159_900 }, now);
    expect(await store.priceLock(anchor, 'pack_15', 'mx')).toEqual({ currency: 'MXN', minor: 159_900 });
    await expect(store.recordPricePaid(anchor, 'pack_15', 'mx', { currency: 'USD', minor: 1 }, now)).rejects.toThrow(RangeError);
    await expect(store.recordPricePaid(anchor, 'pack_15', 'mx', { currency: 'MXN', minor: 0 }, now)).rejects.toThrow(RangeError);
    expect(await store.priceLock(anchor, 'pack_15', 'mx')).toEqual({ currency: 'MXN', minor: 159_900 });
  });

  it('seats: members not deactivated and open, unexpired invitations', async () => {
    const anchor = await makeCompany(db);
    for (const [p, s] of [
      ['p-1', 'active'],
      ['p-2', 'invited'],
      ['p-3', 'deactivated'],
    ] as const) {
      await db.pg.query('INSERT INTO members (company_anchor, pseudonym, status) VALUES ($1, $2, $3)', [anchor, p, s]);
    }
    const invite = `INSERT INTO invitations (company_anchor, email, role, token_hash, status, expires_at) VALUES ($1, $2, 'viewer', $3, $4, $5)`;
    await db.pg.query(invite, [anchor, 'a@example.com', 'a'.repeat(64), 'sent', new Date('2027-02-20T00:00:00Z')]);
    await db.pg.query(invite, [anchor, 'b@example.com', 'b'.repeat(64), 'created', new Date('2027-02-01T00:00:00Z')]);
    await db.pg.query(invite, [anchor, 'c@example.com', 'c'.repeat(64), 'bounced', new Date('2027-02-20T00:00:00Z')]);
    expect(await store.seatUsage(anchor, now)).toEqual({ members: 2, openInvitations: 1 });
    // An invite that made its member row is one seat, not two.
    const invited = await db.pg.query<{ member_id: string }>(`SELECT member_id FROM members WHERE company_anchor = $1 AND pseudonym = 'p-2'`, [anchor]);
    await db.pg.query(
      `INSERT INTO invitations (company_anchor, email, role, token_hash, status, expires_at, member_id) VALUES ($1, $2, 'viewer', $3, 'sent', $4, $5)`,
      [anchor, 'd@example.com', 'd'.repeat(64), new Date('2027-02-20T00:00:00Z'), invited.rows[0]!.member_id],
    );
    expect(await store.seatUsage(anchor, now)).toEqual({ members: 2, openInvitations: 1 });
  });
});
