// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A company's plan as the enterprise Postgres records it
 * (`migrations/enterprise/0002_plans.sql`): its live subscription, an
 * Enterprise contract's terms, the prices it has locked, its seats, and the
 * audit entry every contract change writes (build plan D1). The rules are
 * `plans.ts`; nothing here is routed yet.
 */

import { asDate, asInt, assertOpaqueRef, type SqlClient, type SqlQueryable } from './sql.js';
import {
  MARKET_CURRENCY,
  limitsFor,
  type Currency,
  type EnterpriseContract,
  type Market,
  type Money,
  type PlanId,
  type PlanLimits,
  type Product,
  type SeatUsage,
} from './plans.js';

type Row = Record<string, unknown>;

export interface Subscription {
  subscriptionId: string;
  plan: Exclude<PlanId, 'free'>;
  interval: 'month' | 'year';
  market: Market;
  price: Money;
  launchPrice: boolean;
  status: 'active' | 'past_due';
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
}

export interface CompanyPlan {
  plan: PlanId;
  subscription: Subscription | null;
  contract: EnterpriseContract | null;
  limits: PlanLimits;
}

/** An audit entry (`audit_log`): who and what, never a prompt, an email or an address. */
export interface AuditEntry {
  companyAnchor: string;
  at: Date;
  actorKind: 'member' | 'connection' | 'founder' | 'stripe' | 'system';
  actorRef: string | null;
  connectionId?: string | null;
  action: string;
  tool?: string | null;
  resultBytes?: number | null;
  detail?: Record<string, string | number | boolean | null>;
}

export async function appendAudit(db: SqlQueryable, e: AuditEntry): Promise<void> {
  if (e.actorRef !== null) assertOpaqueRef('actorRef', e.actorRef);
  await db.query(
    `INSERT INTO audit_log (company_anchor, at, actor_kind, actor_ref, connection_id, action, tool, result_bytes, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      e.companyAnchor,
      e.at,
      e.actorKind,
      e.actorRef,
      e.connectionId ?? null,
      e.action,
      e.tool ?? null,
      e.resultBytes ?? null,
      JSON.stringify(e.detail ?? {}),
    ],
  );
}

function contractOf(r: Row): EnterpriseContract {
  return {
    membersLimit: r.members_limit == null ? null : asInt(r.members_limit),
    aiCreditsMonth: asInt(r.ai_credits_month),
    unlocksMonth: asInt(r.unlocks_month),
    overagePer2000Credits:
      r.overage_minor_per_2000 == null ? null : { currency: r.currency as Currency, minor: asInt(r.overage_minor_per_2000) },
    startsAt: asDate(r.starts_at),
    endsAt: asDate(r.ends_at),
  };
}

export class PgPlanStore {
  constructor(private readonly db: SqlClient) {}

  /** The company's plan now: Free unless a subscription is live (active or past due). */
  async currentPlan(companyAnchor: string, now: Date): Promise<CompanyPlan> {
    const { rows } = await this.db.query<Row>(
      `SELECT subscription_id, plan, billing_interval, market, currency, price_minor, launch_price, status,
              current_period_start, current_period_end
         FROM subscriptions WHERE company_anchor = $1 AND status IN ('active', 'past_due')`,
      [companyAnchor],
    );
    const r = rows[0];
    const subscription: Subscription | null = r
      ? {
          subscriptionId: String(r.subscription_id),
          plan: r.plan as Subscription['plan'],
          interval: r.billing_interval as Subscription['interval'],
          market: r.market as Market,
          price: { currency: r.currency as Currency, minor: asInt(r.price_minor) },
          launchPrice: Boolean(r.launch_price),
          status: r.status as Subscription['status'],
          currentPeriodStart: asDate(r.current_period_start),
          currentPeriodEnd: asDate(r.current_period_end),
        }
      : null;
    const plan: PlanId = subscription?.plan ?? 'free';
    const contract = plan === 'enterprise' ? await this.contract(companyAnchor) : null;
    return { plan, subscription, contract, limits: limitsFor(plan, contract, now) };
  }

  async contract(companyAnchor: string): Promise<EnterpriseContract | null> {
    const { rows } = await this.db.query<Row>(
      `SELECT members_limit, ai_credits_month, unlocks_month, overage_minor_per_2000, currency, starts_at, ends_at
         FROM plan_contracts WHERE company_anchor = $1`,
      [companyAnchor],
    );
    const r = rows[0];
    return r ? contractOf(r) : null;
  }

  /**
   * Sets an Enterprise contract's terms and writes the change to the audit log in
   * the same transaction (build plan D1: the founder's route behind Cloudflare
   * Access; the route is not built).
   */
  async setContract(companyAnchor: string, terms: EnterpriseContract & { currency: Currency }, now: Date): Promise<void> {
    if (terms.endsAt <= terms.startsAt) throw new RangeError('a contract ends after it starts');
    if (terms.overagePer2000Credits && terms.overagePer2000Credits.currency !== terms.currency) {
      throw new RangeError('overage in the contract currency');
    }
    await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO plan_contracts (company_anchor, members_limit, ai_credits_month, unlocks_month,
           overage_minor_per_2000, currency, starts_at, ends_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (company_anchor) DO UPDATE SET
           members_limit = EXCLUDED.members_limit, ai_credits_month = EXCLUDED.ai_credits_month,
           unlocks_month = EXCLUDED.unlocks_month, overage_minor_per_2000 = EXCLUDED.overage_minor_per_2000,
           currency = EXCLUDED.currency, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at,
           updated_at = EXCLUDED.updated_at`,
        [
          companyAnchor,
          terms.membersLimit,
          terms.aiCreditsMonth,
          terms.unlocksMonth,
          terms.overagePer2000Credits?.minor ?? null,
          terms.currency,
          terms.startsAt,
          terms.endsAt,
          now,
        ],
      );
      await appendAudit(tx, {
        companyAnchor,
        at: now,
        actorKind: 'founder',
        actorRef: null,
        action: 'plan.contract.set',
        detail: {
          members_limit: terms.membersLimit,
          ai_credits_month: terms.aiCreditsMonth,
          unlocks_month: terms.unlocksMonth,
          overage_minor_per_2000: terms.overagePer2000Credits?.minor ?? null,
          currency: terms.currency,
          starts_at: terms.startsAt.toISOString(),
          ends_at: terms.endsAt.toISOString(),
        },
      });
    });
  }

  async priceLock(companyAnchor: string, product: Product, market: Market): Promise<Money | null> {
    const { rows } = await this.db.query<Row>(
      'SELECT currency, amount_minor FROM price_locks WHERE company_anchor = $1 AND product = $2 AND market = $3',
      [companyAnchor, product, market],
    );
    const r = rows[0];
    return r ? { currency: r.currency as Currency, minor: asInt(r.amount_minor) } : null;
  }

  /**
   * Records a price the company paid. The lock only ever moves down: a later,
   * higher price leaves the lower one in place (revenue.md's down-only rule).
   * The caller passes the price before any one-off discount (a promotion code is
   * not a price), and a zero or negative price is refused, since it would lock
   * the product at nothing for good.
   */
  async recordPricePaid(companyAnchor: string, product: Product, market: Market, paid: Money, now: Date): Promise<Money> {
    if (paid.currency !== MARKET_CURRENCY[market]) throw new RangeError(`market ${market} pays in ${MARKET_CURRENCY[market]}`);
    if (!Number.isInteger(paid.minor) || paid.minor <= 0) throw new RangeError('a locked price is a positive whole number of minor units');
    const { rows } = await this.db.query<Row>(
      `INSERT INTO price_locks (company_anchor, product, market, currency, amount_minor, locked_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (company_anchor, product, market) DO UPDATE SET
         amount_minor = LEAST(price_locks.amount_minor, EXCLUDED.amount_minor),
         locked_at = CASE WHEN EXCLUDED.amount_minor < price_locks.amount_minor THEN EXCLUDED.locked_at ELSE price_locks.locked_at END
       RETURNING currency, amount_minor`,
      [companyAnchor, product, market, paid.currency, paid.minor, now],
    );
    const r = rows[0] as Row;
    return { currency: r.currency as Currency, minor: asInt(r.amount_minor) };
  }

  /**
   * Members not deactivated, and invitations still open, not expired and naming
   * no member row yet, for `seatCheck`: an invited person is one seat, whether
   * the invite made their member row or not.
   */
  async seatUsage(companyAnchor: string, now: Date): Promise<SeatUsage> {
    const { rows } = await this.db.query<Row>(
      `SELECT
         (SELECT count(*) FROM members WHERE company_anchor = $1 AND status <> 'deactivated') AS members,
         (SELECT count(*) FROM invitations
            WHERE company_anchor = $1 AND status IN ('created', 'sent') AND expires_at > $2
              AND member_id IS NULL) AS open_invitations`,
      [companyAnchor, now],
    );
    const r = rows[0] as Row;
    return { members: asInt(r.members), openInvitations: asInt(r.open_invitations) };
  }
}
