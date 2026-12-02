// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The ledger tools as typed stubs (workspace build plan B3): `get_unlocks`,
 * `get_plan` and `get_usage`. The unlock ledger and the plans are built in
 * parallel (build plan B4 and D1, branch `cofferdam-ai/ledger`), so the tools
 * here fix only their shapes and their grant checks, and read through the
 * `LedgerReader` seam, which answers `not_built` until that work is wired in
 * (`ToolDeps.ledger`). TODO(B4/D1): implement `LedgerReader` over the
 * enterprise Postgres services and pass it in `defaultToolDeps`, and add the
 * units open roles hold (`UnlockBalance.held` of `services/enterprise/unlocks.ts`,
 * one per role since 0106 question 9 was ruled) to the card below.
 *
 * What the three never answer (0106 rules 11 and 12): an address, a treasury
 * figure, tokens of AI use (a company sees a percentage), another company's
 * figures. Prices are the launch prices of 0106 rule 16 as the plan states
 * them, in the company's market currency.
 */

import type { ToolContext, ToolDef, ToolOutcome } from './types.js';
import type { JsonSchema } from './schema.js';

export type PlanName = 'free' | 'team' | 'enterprise';
export type MarketCurrency = 'USD' | 'BRL' | 'MXN';

/** What `get_unlocks` answers: the company's balance by source, in the order they are spent (0103 rule 6). */
export interface UnlockBalance {
  card: 'unlock_balance';
  v: 1;
  /** Unlocks the company can spend now. */
  available: number;
  /** The one-time grant of 5 (0103), what is left of it. */
  grant: number;
  /** This month's plan unlocks (Team: 5, rolled over once, spent first). */
  plan: { included: number; left: number; rolledOver: number; expiresOn: string | null };
  /** Bought packs, spent by earliest expiry; `YYYY-MM-DD`. */
  packs: { left: number; expiresOn: string }[];
  /** How many unlocks the company spent this month. */
  spentThisMonth: number;
}

/** What `get_plan` answers. */
export interface PlanView {
  card: 'plan_usage';
  v: 1;
  plan: PlanName;
  /** The price the company pays, its launch price kept (0106 rule 16); null on Free and Enterprise. */
  price: { amount: number; currency: MarketCurrency; interval: 'month' | 'year' } | null;
  limits: { members: number | null; unlocksPerMonth: number; aiCreditsPerMonth: number };
  renewsOn: string | null;
}

/** What `get_usage` answers: AI use as a share of the month's credits, never tokens (0106 rule 12). */
export interface UsageView {
  card: 'plan_usage';
  v: 1;
  month: string;
  /** 0 to 100 and over for Enterprise overage. */
  aiUsedPercent: number;
  /** True once the limit stopped model work this month (Free and Team). */
  stopped: boolean;
  resetsOn: string;
}

/** The seam the ledger implements; every method is scoped to one company. */
export interface LedgerReader {
  unlocks(companyAnchor: string, now: number): Promise<UnlockBalance>;
  plan(companyAnchor: string, now: number): Promise<PlanView>;
  usage(companyAnchor: string, now: number): Promise<UsageView>;
}

const DAY = '^\\d{4}-\\d{2}-\\d{2}$';
const count: JsonSchema = { type: 'integer', minimum: 0 };
const day: JsonSchema = { type: 'string', pattern: DAY };

export const UNLOCK_BALANCE_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['card', 'v', 'available', 'grant', 'plan', 'packs', 'spentThisMonth'],
  properties: {
    card: { const: 'unlock_balance' },
    v: { const: 1 },
    available: count,
    grant: count,
    plan: {
      type: 'object',
      additionalProperties: false,
      required: ['included', 'left', 'rolledOver', 'expiresOn'],
      properties: { included: count, left: count, rolledOver: count, expiresOn: { type: ['string', 'null'], pattern: DAY } },
    },
    packs: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['left', 'expiresOn'], properties: { left: count, expiresOn: day } },
    },
    spentThisMonth: count,
  },
};

export const PLAN_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['card', 'v', 'plan', 'price', 'limits', 'renewsOn'],
  properties: {
    card: { const: 'plan_usage' },
    v: { const: 1 },
    plan: { enum: ['free', 'team', 'enterprise'] },
    price: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['amount', 'currency', 'interval'],
      properties: { amount: { type: 'number', minimum: 0 }, currency: { enum: ['USD', 'BRL', 'MXN'] }, interval: { enum: ['month', 'year'] } },
    },
    limits: {
      type: 'object',
      additionalProperties: false,
      required: ['members', 'unlocksPerMonth', 'aiCreditsPerMonth'],
      properties: { members: { type: ['integer', 'null'], minimum: 1 }, unlocksPerMonth: count, aiCreditsPerMonth: count },
    },
    renewsOn: { type: ['string', 'null'], pattern: DAY },
  },
};

export const USAGE_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['card', 'v', 'month', 'aiUsedPercent', 'stopped', 'resetsOn'],
  properties: {
    card: { const: 'plan_usage' },
    v: { const: 1 },
    month: { type: 'string', pattern: '^\\d{4}-\\d{2}$' },
    aiUsedPercent: { type: 'number', minimum: 0 },
    stopped: { type: 'boolean' },
    resetsOn: day,
  },
};

const NO_INPUT: JsonSchema = { type: 'object', additionalProperties: false, properties: {} };

const NEVER =
  'It never shows an address, a treasury balance, another company or a person; it never spends, buys or changes anything: buying unlocks and changing the plan happen in the console, by a person.';

const NOT_BUILT = 'The unlock ledger is not connected to the tools yet.';

/** The company the grant acts for, then the ledger, or the outcome to answer instead. */
function readLedger<O>(read: (ledger: LedgerReader, company: string) => Promise<O>, text: (o: O) => string) {
  return async (ctx: ToolContext): Promise<ToolOutcome<O>> => {
    const company = ctx.grant.kind === 'anonymous' ? null : ctx.grant.companyAnchor;
    if (!company) return { ok: false, error: 'company_required', message: 'This tool reads a company’s figures; sign in for a company.' };
    const ledger = ctx.deps.ledger(ctx.env);
    if (!ledger) return { ok: false, error: 'not_built', message: NOT_BUILT };
    const value = await read(ledger, company);
    return { ok: true, value, text: text(value) };
  };
}

export const getUnlocks: ToolDef<Record<string, never>, UnlockBalance> = {
  name: 'get_unlocks',
  title: 'Unlock balance',
  description: `The company's unlock balance: what it can spend now, the one-time grant, this month's plan unlocks and bought packs with their expiry, and how many were spent this month. ${NEVER}`,
  mark: 'read',
  budget: 'none',
  card: 'unlock_balance',
  audience: 'company',
  inputSchema: NO_INPUT,
  outputSchema: UNLOCK_BALANCE_SCHEMA,
  run: (ctx) =>
    readLedger(
      (ledger, company) => ledger.unlocks(company, ctx.deps.now()),
      (b) => `${b.available} unlocks available (grant ${b.grant}, plan ${b.plan.left} of ${b.plan.included}, packs ${b.packs.reduce((n, p) => n + p.left, 0)}).`,
    )(ctx),
};

export const getPlan: ToolDef<Record<string, never>, PlanView> = {
  name: 'get_plan',
  title: 'Plan',
  description: `The company's plan (Free, Team or Enterprise), its price and limits, and when it renews. ${NEVER}`,
  mark: 'read',
  budget: 'none',
  card: 'plan_usage',
  audience: 'company',
  inputSchema: NO_INPUT,
  outputSchema: PLAN_SCHEMA,
  run: (ctx) =>
    readLedger(
      (ledger, company) => ledger.plan(company, ctx.deps.now()),
      (p) => `Plan: ${p.plan}${p.renewsOn ? `, renews on ${p.renewsOn}` : ''}.`,
    )(ctx),
};

export const getUsage: ToolDef<Record<string, never>, UsageView> = {
  name: 'get_usage',
  title: 'AI usage',
  description: `How much of this month's AI credit the company has used, as a percentage, and when it resets. ${NEVER} It never reports tokens or what anyone asked.`,
  mark: 'read',
  budget: 'none',
  card: 'plan_usage',
  audience: 'company',
  inputSchema: NO_INPUT,
  outputSchema: USAGE_SCHEMA,
  run: (ctx) =>
    readLedger(
      (ledger, company) => ledger.usage(company, ctx.deps.now()),
      (u) => `${Math.round(u.aiUsedPercent)}% of this month's AI used; resets on ${u.resetsOn}.`,
    )(ctx),
};
