// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's per-account usage meter: one row per account and month
 * (`YYYY-MM`, UTC) with turns, tokens and an estimated cost, so the founder
 * can see cost per user and `CHAT_MONTHLY_USD_CAP` can stop an account that
 * goes past fair use. Caps are in dollars, not tokens, so a model change does
 * not change what a cap (or, later, a plan) buys.
 *
 * This module holds the store interface, the Durable Object adapter, the
 * object's SQL and the pure arithmetic; the class itself lives in
 * `chatUsageDO.ts` because it imports `cloudflare:workers`, which the route
 * tests cannot load (the same split as `bundleStore.ts` and `bindBundleDO.ts`).
 * The tests run the same SQL on `node:sqlite`.
 *
 * Each month is also split per model (the `month_models` table, from
 * 2026-10-20): the turns a model answered or filled an action's fields for,
 * its tokens and its own share of the cost. The router is not an entry. It
 * runs on every turn and is a step of the turn, not a model that answers;
 * its tokens are an estimate the totals never count. As an entry it would
 * count every question twice and break the sum of the tokens. Its calls and
 * its cost stay in the month's totals only, so the models' tokens add up to
 * the totals' and their costs to the total less the router's. A turn that
 * sent only fixed text (a refusal, say) is in the totals and in no model.
 *
 * The same object class also keeps two plane-wide rows per month, the sum of
 * every account's spend by side (workspace decision 0112 rule 11): free use in
 * the object named `plane:global` (all use, before the split) and paid use in
 * `plane:global:paid`. The global brakes read them (`globalBudget`). Every
 * hosted AI op reports to the account's row and to its side's: the chat and,
 * from 2026-10-24, the Work routes' document calls, which record with no turns
 * (`capEstimate` keeps their spend out of the cost of a turn, and in the cap).
 * The plane-wide rows are split per model the same way; no route reads that yet.
 *
 * Counted: every completed turn, the routed model's tokens when it reports
 * them, and the router's input tokens estimated from the length of its state.
 * Not counted: a failed turn, an early answer cancelled unread, and a model
 * that reports no usage. The cap counts the estimated cost: the routed
 * model's tokens and the router's estimate, priced.
 */

import type { Address } from 'viem';

import type { ChatTurnUsage } from './chat/run.js';
import type { ChatUsageDO } from './chatUsageDO.js';
import { modelCostMicroUsd } from './inference/index.js';

/** What one turn adds to its month. Integers only; cost in millionths of a dollar. */
export interface ChatUsageDelta {
  turns: number;
  /** The routed model's tokens; the router's estimate is priced but never counted here. */
  tokensIn: number;
  tokensOut: number;
  routerCalls: number;
  /** The whole turn: the routed model and the router. */
  estimatedMicroUsd: number;
  /** The model that wrote the answer or filled the action's fields; null when the turn sent only fixed text. */
  model: string | null;
  /** That model's own share of `estimatedMicroUsd`, without the router's. */
  modelMicroUsd: number;
  /**
   * Browser seconds a browsing run kept a browser open (workspace decision 0136 C5.5, proposed): priced into
   * `estimatedMicroUsd` by the caller (`agents/meter.ts` `browserDelta`) and counted in the month's `browserSeconds`.
   * Absent on every other delta.
   */
  browserSeconds?: number;
  /** Unix milliseconds. */
  at: number;
}

/** One model's part of a month (the router is never one; see the module comment). */
export interface ChatModelUsage {
  model: string;
  /** Turns this model answered or filled an action's fields for. */
  turns: number;
  tokensIn: number;
  tokensOut: number;
  /** This model's own cost, without the router's. */
  estimatedMicroUsd: number;
}

/** One account's month as stored. */
export interface ChatMonthUsage {
  month: string;
  turns: number;
  tokensIn: number;
  tokensOut: number;
  routerCalls: number;
  estimatedMicroUsd: number;
  /** Unix milliseconds of the last recorded turn. */
  lastTurnAt: number;
  /** Browser seconds this month (decision 0136 C5.5); present only once a browsing run recorded some. */
  browserSeconds?: number;
  /** The month per model, most-used first: by turns, then tokens, then id. */
  models: ChatModelUsage[];
}

/**
 * Which plane-wide total a call counts in (workspace decision 0112 rule 11): `paid` for an account on a paid plan, else
 * `free`. `agents/plans.ts` tells it (`sideOf`).
 */
export type UsageSide = 'free' | 'paid';

export interface ChatUsageStore {
  record(account: Address, month: string, delta: ChatUsageDelta): Promise<void>;
  /** Null when the account has no turn that month. */
  read(account: Address, month: string): Promise<ChatMonthUsage | null>;
  /** A side's plane-wide row: the spend of every account on that side added together; without `side`, the free one. */
  recordGlobal(month: string, delta: ChatUsageDelta, side?: UsageSide): Promise<void>;
  readGlobal(month: string, side?: UsageSide): Promise<ChatMonthUsage | null>;
}

/** The Durable Object name of the free side's plane-wide row; accounts are named by address, so it cannot collide. */
export const GLOBAL_USAGE_NAME = 'plane:global';
/** The paid side's. */
export const GLOBAL_PAID_USAGE_NAME = 'plane:global:paid';

export const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The UTC month a time falls in, `YYYY-MM`. */
export function monthOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

/** The first instant of the next UTC month, when a month's cap resets. */
export function monthResetsAt(ms: number): Date {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}

/**
 * A dollar amount from a variable (`CHAT_MONTHLY_USD_CAP`,
 * `AI_MONTHLY_BUDGET_USD`, `AI_MONTHLY_PAID_BUDGET_USD`; decimals allowed) in micro-dollars; unset, empty,
 * zero or invalid means none.
 */
export function parseUsdMicro(raw: string | undefined): number | null {
  if (raw == null || raw.trim() === '') return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1_000_000) : null;
}

/** The global brake as one side meets it. */
export interface GlobalBudget {
  /** The side the call counts in. */
  side: UsageSide;
  /** The rows added up and held against `limit`. */
  rows: readonly UsageSide[];
  /** In micro-dollars; null for no brake. */
  limit: number | null;
}

/**
 * Which rows and which limit hold a side. While `AI_MONTHLY_PAID_BUDGET_USD` is unset (or no usable amount: empty, zero,
 * not a number), both rows together against `AI_MONTHLY_BUDGET_USD`, so the plane's total never grows and paid use is
 * never without a brake. Once it is set, each side its own row against its own amount.
 */
export function globalBudget(
  env: { AI_MONTHLY_BUDGET_USD?: string; AI_MONTHLY_PAID_BUDGET_USD?: string },
  side: UsageSide,
): GlobalBudget {
  const free = parseUsdMicro(env.AI_MONTHLY_BUDGET_USD);
  const paid = parseUsdMicro(env.AI_MONTHLY_PAID_BUDGET_USD);
  if (paid == null) return { side, rows: ['free', 'paid'], limit: free };
  return { side, rows: [side], limit: side === 'paid' ? paid : free };
}

/**
 * What a budget's rows have spent this month. An unreadable row throws, unless the rows that were read already reach the
 * limit: a second row that fails never opens a brake the first one closes.
 */
export async function globalSpent(store: ChatUsageStore, month: string, budget: Pick<GlobalBudget, 'rows' | 'limit'>): Promise<number> {
  const reads = await Promise.allSettled(budget.rows.map((side) => store.readGlobal(month, side)));
  let spent = 0;
  let failed: PromiseRejectedResult | null = null;
  for (const r of reads) {
    if (r.status === 'fulfilled') spent += r.value?.estimatedMicroUsd ?? 0;
    else failed ??= r;
  }
  if (failed && !(budget.limit != null && spent >= budget.limit)) throw failed.reason;
  return spent;
}

/**
 * `globalSpent`, read at most every `ttlMs` per isolate and per set of rows: with a limit for each side, one side's last
 * read never answers for the other.
 */
export function createGlobalSpend(ttlMs: number) {
  const last = new Map<string, { month: string; microUsd: number; until: number }>();
  return async (store: ChatUsageStore, month: string, now: number, budget: GlobalBudget): Promise<number> => {
    const key = budget.rows.join('+');
    const hit = last.get(key);
    if (hit && hit.month === month && hit.until > now) return hit.microUsd;
    const microUsd = await globalSpent(store, month, budget);
    last.set(key, { month, microUsd, until: now + ttlMs });
    return microUsd;
  };
}

/**
 * What a turn is assumed to cost before an account has enough turns of its
 * own: a short answer, about 1,000 tokens in and 150 out on `gemma-4` plus the
 * router (2026-10-20 estimate; re-check against the meter after launch).
 */
export const TYPICAL_TURN_MICRO_USD = 200;
/** Turns an account needs this month before its own average is used. */
export const OWN_AVERAGE_AFTER_TURNS = 10;
/** Workers AI bills in neurons, $0.011 per 1,000 (pricing page, 2026-10-21): eleven millionths of a dollar each. */
export const MICRO_USD_PER_NEURON = 11;

const DAY_MS = 86_400_000;

export interface CapEstimate {
  usd: number;
  remainingUsd: number;
  /** About how many more turns the rest of the cap buys, at this account's average or the typical cost. */
  turnsLeft: number;
  /** `turnsLeft` spread over the days left in the month, the last one included. */
  turnsPerDay: number;
  resetsAt: string;
}

/** The cap as the user reads it: what is left, in dollars and in turns. */
export function capEstimate(capMicroUsd: number, usage: ChatMonthUsage | null, now: number): CapEstimate {
  const spent = usage?.estimatedMicroUsd ?? 0;
  const remaining = Math.max(0, capMicroUsd - spent);
  const turns = usage?.turns ?? 0;
  // Hosted AI that is not a turn (a document parsed on the plane) records to a
  // model row with no turns: it counts against the cap, not in the cost of a turn.
  const turnless = (usage?.models ?? []).filter((m) => m.turns === 0).reduce((n, m) => n + m.estimatedMicroUsd, 0);
  const spentOnTurns = Math.max(0, spent - turnless);
  const perTurn = turns >= OWN_AVERAGE_AFTER_TURNS && spentOnTurns > 0 ? spentOnTurns / turns : TYPICAL_TURN_MICRO_USD;
  const turnsLeft = Math.floor(remaining / perTurn);
  const resetsAt = monthResetsAt(now);
  const daysLeft = Math.max(1, Math.ceil((resetsAt.getTime() - now) / DAY_MS));
  return {
    usd: capMicroUsd / 1_000_000,
    remainingUsd: remaining / 1_000_000,
    turnsLeft,
    turnsPerDay: Math.floor(turnsLeft / daysLeft),
    resetsAt: resetsAt.toISOString(),
  };
}

/** A count as stored: a whole number, zero for anything negative, missing or not a number. */
const int = (n: unknown) => {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
};

/**
 * What a finished turn adds to the meter: the model from the neurons it
 * reported (the bill, cached input included) and from `MODEL_PRICES` when it
 * reported none; the router from Clef's input tokens, reported or estimated,
 * at its rate.
 */
export function usageDelta(
  usage: ChatTurnUsage,
  at: number,
  log?: (fields: Record<string, unknown>) => void,
): ChatUsageDelta {
  const tokensIn = int(usage.tokensIn);
  const tokensOut = int(usage.tokensOut);
  const routerIn = usage.router.called ? int(usage.router.tokensIn) : 0;
  const billed = typeof usage.neurons === 'number' && usage.neurons >= 0;
  // A lookup turn's loop is priced call by call already (`ChatTurnUsage.microUsd`), cached input at its own rate.
  const priced = typeof usage.microUsd === 'number' && Number.isFinite(usage.microUsd) && usage.microUsd >= 0;
  const model = !usage.model
    ? 0
    : priced
      ? Math.round(usage.microUsd!)
      : billed
      ? Math.round(usage.neurons! * MICRO_USD_PER_NEURON)
      : tokensIn || tokensOut
        ? modelCostMicroUsd(usage.model, tokensIn, tokensOut, log)
        : 0;
  const router = routerIn ? modelCostMicroUsd(usage.router.model, routerIn, 0, log) : 0;
  return {
    turns: 1,
    tokensIn,
    tokensOut,
    routerCalls: usage.router.called ? 1 : 0,
    estimatedMicroUsd: model + router,
    model: usage.model || null,
    modelMicroUsd: model,
    at,
  };
}

/**
 * The slice of a Durable Object's SQLite storage (`ctx.storage.sql`) the meter
 * uses; the tests pass `node:sqlite` behind the same shape.
 */
export interface UsageSql {
  exec(query: string, ...bindings: (string | number)[]): { toArray(): Record<string, unknown>[] };
}

/** Longer ids are not split per model; the plane's own pins are far shorter. */
const MODEL_ID_MAX = 128;

/**
 * The meter's tables, created when the object starts. Idempotent: an object
 * from before 2026-10-20 has `months` only and gains `month_models` on its
 * next start, so its earlier turns are in the totals and in no model.
 */
export function migrateUsageTables(sql: UsageSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS months (
       month TEXT PRIMARY KEY,
       turns INTEGER NOT NULL DEFAULT 0,
       tokens_in INTEGER NOT NULL DEFAULT 0,
       tokens_out INTEGER NOT NULL DEFAULT 0,
       router_calls INTEGER NOT NULL DEFAULT 0,
       estimated_micro_usd INTEGER NOT NULL DEFAULT 0,
       last_turn_at INTEGER NOT NULL DEFAULT 0
     )`,
  );
  // Browser seconds (decision 0136 C5.5) came after the table: added to a table made before it, zero for earlier months.
  const cols = sql.exec('PRAGMA table_info(months)').toArray().map((r) => String(r.name));
  if (!cols.includes('browser_seconds')) sql.exec('ALTER TABLE months ADD COLUMN browser_seconds INTEGER NOT NULL DEFAULT 0');
  sql.exec(
    `CREATE TABLE IF NOT EXISTS month_models (
       month TEXT NOT NULL,
       model TEXT NOT NULL,
       turns INTEGER NOT NULL DEFAULT 0,
       tokens_in INTEGER NOT NULL DEFAULT 0,
       tokens_out INTEGER NOT NULL DEFAULT 0,
       estimated_micro_usd INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (month, model)
     )`,
  );
}

/**
 * Add one turn to its month's totals and to its model's row. The caller runs
 * it in one transaction. A delta without a usable model id (fixed text, or a
 * caller from before the split) adds to the totals only, which the cap reads.
 */
export function recordUsage(sql: UsageSql, month: string, delta: ChatUsageDelta): void {
  if (!MONTH.test(month)) throw new Error(`invalid month ${month}`);
  const estimated = int(delta.estimatedMicroUsd);
  sql.exec(
    `INSERT INTO months (month, turns, tokens_in, tokens_out, router_calls, estimated_micro_usd, last_turn_at, browser_seconds)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (month) DO UPDATE SET
       turns = turns + excluded.turns,
       tokens_in = tokens_in + excluded.tokens_in,
       tokens_out = tokens_out + excluded.tokens_out,
       router_calls = router_calls + excluded.router_calls,
       estimated_micro_usd = estimated_micro_usd + excluded.estimated_micro_usd,
       last_turn_at = MAX(last_turn_at, excluded.last_turn_at),
       browser_seconds = browser_seconds + excluded.browser_seconds`,
    month,
    int(delta.turns),
    int(delta.tokensIn),
    int(delta.tokensOut),
    int(delta.routerCalls),
    estimated,
    int(delta.at),
    int(delta.browserSeconds),
  );
  const model = delta.model;
  if (typeof model !== 'string' || model.length === 0 || model.length > MODEL_ID_MAX) return;
  sql.exec(
    `INSERT INTO month_models (month, model, turns, tokens_in, tokens_out, estimated_micro_usd)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (month, model) DO UPDATE SET
       turns = turns + excluded.turns,
       tokens_in = tokens_in + excluded.tokens_in,
       tokens_out = tokens_out + excluded.tokens_out,
       estimated_micro_usd = estimated_micro_usd + excluded.estimated_micro_usd`,
    month,
    model,
    int(delta.turns),
    int(delta.tokensIn),
    int(delta.tokensOut),
    // A model's share never exceeds the turn it is part of.
    Math.min(int(delta.modelMicroUsd), estimated),
  );
}

/** The month's totals and its models, most-used first; null before the month's first turn. */
export function readUsage(sql: UsageSql, month: string): ChatMonthUsage | null {
  const r = sql.exec('SELECT * FROM months WHERE month = ?', month).toArray()[0];
  if (!r) return null;
  const models = sql
    .exec(
      `SELECT model, turns, tokens_in, tokens_out, estimated_micro_usd FROM month_models
       WHERE month = ?
       ORDER BY turns DESC, tokens_in + tokens_out DESC, model`,
      month,
    )
    .toArray()
    .map((m) => ({
      model: String(m.model),
      turns: Number(m.turns),
      tokensIn: Number(m.tokens_in),
      tokensOut: Number(m.tokens_out),
      estimatedMicroUsd: Number(m.estimated_micro_usd),
    }));
  return {
    month: String(r.month),
    turns: Number(r.turns),
    tokensIn: Number(r.tokens_in),
    tokensOut: Number(r.tokens_out),
    routerCalls: Number(r.router_calls),
    estimatedMicroUsd: Number(r.estimated_micro_usd),
    lastTurnAt: Number(r.last_turn_at),
    ...(Number(r.browser_seconds ?? 0) > 0 ? { browserSeconds: Number(r.browser_seconds) } : {}),
    models,
  };
}

/**
 * One Durable Object per account, named by the lower-cased address of its root
 * (`root`, workspace decision 0114: an account moved to a new generation keeps
 * its month's meter); without `root`, the account itself.
 */
export class DurableChatUsageStore implements ChatUsageStore {
  constructor(
    private readonly namespace: DurableObjectNamespace<ChatUsageDO>,
    private readonly root: (account: Address) => Promise<string> = async (a) => a,
  ) {}

  private async stub(account: Address) {
    return this.namespace.getByName((await this.root(account)).toLowerCase());
  }

  private global(side: UsageSide) {
    return this.namespace.getByName(side === 'paid' ? GLOBAL_PAID_USAGE_NAME : GLOBAL_USAGE_NAME);
  }

  async recordGlobal(month: string, delta: ChatUsageDelta, side: UsageSide = 'free'): Promise<void> {
    await this.global(side).record(month, delta);
  }

  async readGlobal(month: string, side: UsageSide = 'free'): Promise<ChatMonthUsage | null> {
    const row = await this.global(side).read(month);
    return (row as ChatMonthUsage | null) ?? null;
  }

  async record(account: Address, month: string, delta: ChatUsageDelta): Promise<void> {
    await (await this.stub(account)).record(month, delta);
  }

  async read(account: Address, month: string): Promise<ChatMonthUsage | null> {
    const row = await (await this.stub(account)).read(month);
    return (row as ChatMonthUsage | null) ?? null;
  }
}
