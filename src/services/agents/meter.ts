// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Metering an agent run (workspace decision 0133 rule 7; 0112 rule 11): reserve before each step, settle what the run
 * used after, so a run cannot overspend an allowance and a small allowance is not locked up by a worst case that
 * almost never happens.
 *
 *  - **The estimate** is one step's worst case: `AGENT_STEP_INPUT_TOKENS` in (or, for a later step, what the run will
 *    actually send, `run.ts` `estimateInputTokens`) and `AGENT_MAX_TOKENS` out, at the pinned model's list price. A
 *    model with no price is refused (`unpriced_model`).
 *  - **The reservation** is per step: `reserve` holds the first step; `reserveStep`, before each later step, raises the
 *    run's hold to what it has spent so far plus the next step's estimate. It is held in the account's `AgentHubDO`
 *    and, for the plane, in the hub `globalHubName` gives (`plane:global`, one for both sides while they share a limit;
 *    a hub of its own for paid use once it has one), each one check-and-insert inside its object, so two runs at
 *    once cannot both pass on the same room. A reservation lives `RESERVATION_TTL_MS` at most, so one a crash left
 *    behind frees itself.
 *  - **The arithmetic for Free** (`CHAT_MONTHLY_USD_CAP` 0.06, 60,000 micro-dollars; DeepSeek V4.1 Flash 1214 at
 *    $0.30 in and $1.20 out a million): a step reserves at most 3,200 × 0.3 + 1,200 × 1.2 = 2,400; a typical daily run
 *    of two steps (1,600 and 2,400 tokens in, 550 out) costs about 1,860 uncached, so 31 runs come to about 57,700 and
 *    the 31st still finds its 2,400 of room. Reserving the whole run up front (three steps, 7,200 at today's estimate,
 *    9,720 at the old one) stopped the routine some days before the month's end. The chat shares the allowance, so a
 *    person who also chats can run out sooner; the test "fits a daily routine in Free's month" holds the figures.
 *  - **Refusals**, before any model call: the plane's month past its brake for the account's side
 *    (`chatUsageStore.ts` `globalBudget`) with what is reserved answers
 *    `503 ai_budget_reached`; the account's past its plan's monthly allowance (`plans.ts` `monthlyCapMicro`: Free's
 *    `CHAT_MONTHLY_USD_CAP`, Pro's $2, Max's $8, Ultra's $30; the one allowance, "AI and automation")
 *    `429 fair_use_cap`. A meter that cannot be read refuses (`503 meter_unavailable`): policy fails closed.
 *  - **Settling** records the run to the existing `ChatUsageDO` meter, the account's row and its side's plane-wide row, as a
 *    model row named `agent-run` with no turns (`capEstimate` keeps it out of the cost of a chat turn), priced call by
 *    call (`run.ts` `callMicroUsd`: a call's neurons when it reported some, else its tokens; zero neurons with tokens
 *    is priced by its tokens), then both reservations are released.
 *  - **Browser seconds** (workspace decision 0136 C5.5, proposed; only a browsing run, so never while `COMPUTER_USE` is
 *    off): `reserveBrowser` adds the run's whole browser time at `BROWSER_MICRO_USD_PER_SECOND` (Browser Run's $0.09 a
 *    browser-hour) to the run's hold before the browser opens, under the same two checks; later steps keep it in the
 *    hold. `settle` with the seconds the browser was open records them as a row of their own, `browser-run`, no turns,
 *    with `browserSeconds` (`chatUsageStore.ts`), to the account and its side's plane-wide row, then releases the hold.
 */

import type { Address } from 'viem';

import { globalSpent, MICRO_USD_PER_NEURON, monthResetsAt, type ChatUsageDelta, type ChatUsageStore, type GlobalBudget, type UsageSide } from '../chatUsageStore.js';
import { MODEL_PRICES, modelCostMicroUsd } from '../inference/index.js';
import { AGENT_MAX_TOKENS, AGENT_STEP_INPUT_TOKENS, type AgentRunUsage } from './run.js';

export const RESERVATION_TTL_MS = 15 * 60_000;
/** The meter's model row for agent runs. */
export const AGENT_RUN_METER_MODEL = 'agent-run';
/** The meter's row for a browsing run's browser time (C5.5). */
export const BROWSER_METER_MODEL = 'browser-run';
/** Browser Run at $0.09 a browser-hour: 25 micro-dollars a second (C5.5; re-check against Cloudflare's pricing page). */
export const BROWSER_MICRO_USD_PER_SECOND = 25;

/** What a browsing run's browser time adds to the meter. */
export function browserDelta(seconds: number, at: number): ChatUsageDelta {
  const s = Math.max(0, Math.ceil(seconds));
  const cost = s * BROWSER_MICRO_USD_PER_SECOND;
  return { turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd: cost, model: BROWSER_METER_MODEL, modelMicroUsd: cost, browserSeconds: s, at };
}

/** The hub that holds the plane's reservations; accounts' hubs are named by address, so it cannot collide. */
export const GLOBAL_HUB_NAME = 'plane:global';
/** The hub of paid use's reservations, once paid use has a limit of its own. */
export const GLOBAL_PAID_HUB_NAME = 'plane:global:paid';

/** The hub a budget's reservations are held in: one for everybody while both sides share a limit, else the side's. */
export function globalHubName(budget: Pick<GlobalBudget, 'side' | 'rows'>): string {
  return budget.rows.length === 1 && budget.side === 'paid' ? GLOBAL_PAID_HUB_NAME : GLOBAL_HUB_NAME;
}

/** The worst-case cost of one step in micro-dollars, or null when the model has no price. */
export function estimateStepMicroUsd(model: string, inputTokens: number = AGENT_STEP_INPUT_TOKENS, maxTokens: number = AGENT_MAX_TOKENS): number | null {
  const price = MODEL_PRICES[model];
  if (!price) return null;
  return Math.ceil(Math.max(0, inputTokens) * price.input + Math.max(0, maxTokens) * price.output);
}

/** The worst case of a whole run at the first step's estimate (what a plan's cap could cost), or null. */
export function estimateRunMicroUsd(model: string, stepCap: number): number | null {
  const step = estimateStepMicroUsd(model);
  return step == null ? null : stepCap * step;
}

/** What a run adds to the meter. */
export function runDelta(usage: AgentRunUsage, at: number): ChatUsageDelta {
  const cost =
    usage.microUsd != null
      ? Math.round(usage.microUsd)
      : usage.neurons != null && usage.calls > 0
        ? Math.round(usage.neurons * MICRO_USD_PER_NEURON)
        : modelCostMicroUsd(usage.model, usage.tokensIn, usage.tokensOut);
  return {
    turns: 0,
    tokensIn: usage.tokensIn,
    tokensOut: usage.tokensOut,
    routerCalls: 0,
    estimatedMicroUsd: cost,
    model: AGENT_RUN_METER_MODEL,
    modelMicroUsd: cost,
    at,
  };
}

/** One hub's reservations, as the object answers them. */
export interface ReservationPort {
  /** Inserts the reservation unless `used` + what is held + `microUsd` passes `limit` (no limit: always). */
  reserve(scope: 'account' | 'global', id: string, microUsd: number, limit: number | null, used: number, now: number): Promise<boolean>;
  release(scope: 'account' | 'global', id: string): Promise<void>;
}

export type MeterRefusal = { ok: false; status: 429 | 503; error: 'fair_use_cap' | 'ai_budget_reached' | 'meter_unavailable' | 'unpriced_model' | 'strict_gateway_required' | 'ai_unprovisioned'; resetsAt?: string };

export interface MeterLimits {
  /** The account's monthly allowance in micro-dollars (`plans.ts` `monthlyCapMicro`), or null. */
  cap: number | null;
  /** The plane's brake in micro-dollars (`GlobalBudget.limit`), or null. */
  budget: number | null;
  /** The side the run counts in; absent, free. */
  side?: UsageSide;
  /** The plane-wide rows held against `budget` (`GlobalBudget.rows`); absent, the side's own. */
  budgetRows?: readonly UsageSide[];
}

export interface RunMeter {
  /**
   * Reserves the run's first step (`stepCap` only has to be at least one), or the refusal. A browsing run passes its
   * first step's input and output (`AGENT_BROWSE_STEP_INPUT_TOKENS`, `AGENT_BROWSE_MAX_TOKENS`).
   */
  reserve(id: string, model: string, stepCap: number, step?: { inputTokens: number; maxTokens: number }): Promise<{ ok: true } | MeterRefusal>;
  /**
   * Before a later step: raises the run's hold to `spentMicroUsd` plus the step's estimate at `inputTokens`, or the
   * refusal (the run then stops; what it spent is still settled).
   */
  reserveStep(id: string, model: string, spentMicroUsd: number, inputTokens: number, maxTokens?: number): Promise<{ ok: true } | MeterRefusal>;
  /** Adds the run's browser seconds to its hold before the browser opens (C5.5), or the refusal. */
  reserveBrowser(id: string, seconds: number): Promise<{ ok: true } | MeterRefusal>;
  /** Records what the run used, its browser seconds included, and releases its reservation; never throws. */
  settle(id: string, usage: AgentRunUsage | null, browserSeconds?: number): Promise<void>;
}

export function createRunMeter(opts: {
  account: Address;
  month: string;
  now: () => number;
  limits: MeterLimits;
  usage: ChatUsageStore;
  hold: ReservationPort;
  log: (fields: Record<string, unknown>) => void;
}): RunMeter {
  const { account, month, limits, usage, hold, log } = opts;
  const side = limits.side ?? 'free';
  const budget = { limit: limits.budget, rows: limits.budgetRows ?? [side] };
  /** Each run's hold, as last reserved, so raising it does not count the run's own hold twice. */
  const held = new Map<string, number>();
  /** The part of each run's hold that is its model's, and the part that is its browser's (a browsing run only). */
  const modelHeld = new Map<string, number>();
  const browserHeld = new Map<string, number>();
  const take = async (id: string, microUsd: number): Promise<{ ok: true } | MeterRefusal> => {
    const resetsAt = monthResetsAt(opts.now()).toISOString();
    let spent: number;
    let used: number;
    try {
      [spent, used] = await Promise.all([
        limits.budget != null ? globalSpent(usage, month, budget) : Promise.resolve(0),
        limits.cap != null ? usage.read(account, month).then((r) => r?.estimatedMicroUsd ?? 0) : Promise.resolve(0),
      ]);
    } catch (err) {
      log({ event: 'agent_meter_read_failed', reason: err instanceof Error ? err.name : 'error' });
      return { ok: false, status: 503, error: 'meter_unavailable' };
    }
    // The hub counts every hold, this run's old one included, before it replaces it with the new amount.
    const own = held.get(id) ?? 0;
    try {
      if (!(await hold.reserve('global', id, microUsd, limits.budget, spent - own, opts.now()))) {
        if (own === 0) await hold.release('global', id);
        return { ok: false, status: 503, error: 'ai_budget_reached', resetsAt };
      }
      if (!(await hold.reserve('account', id, microUsd, limits.cap, used - own, opts.now()))) {
        // The global hold goes back to what it was: released for a first step, the old amount for a later one.
        if (own === 0) await hold.release('global', id);
        else await hold.reserve('global', id, own, null, 0, opts.now());
        return { ok: false, status: 429, error: 'fair_use_cap', resetsAt };
      }
    } catch (err) {
      log({ event: 'agent_meter_reserve_failed', reason: err instanceof Error ? err.name : 'error' });
      await Promise.allSettled([hold.release('global', id), hold.release('account', id)]);
      held.delete(id);
      return { ok: false, status: 503, error: 'meter_unavailable' };
    }
    held.set(id, microUsd);
    return { ok: true };
  };
  /** The model's part of the hold set to `model`, the browser's kept; the refusal leaves both as they were. */
  const takeModel = async (id: string, model: number) => {
    const r = await take(id, model + (browserHeld.get(id) ?? 0));
    if (r.ok) modelHeld.set(id, model);
    return r;
  };
  return {
    async reserve(id, model, _stepCap, step) {
      const estimate = step ? estimateStepMicroUsd(model, step.inputTokens, step.maxTokens) : estimateStepMicroUsd(model);
      if (estimate == null) return { ok: false, status: 503, error: 'unpriced_model' };
      return takeModel(id, estimate);
    },
    async reserveStep(id, model, spentMicroUsd, inputTokens, maxTokens) {
      const estimate = estimateStepMicroUsd(model, inputTokens, maxTokens);
      if (estimate == null) return { ok: false, status: 503, error: 'unpriced_model' };
      return takeModel(id, Math.max(0, Math.round(spentMicroUsd)) + estimate);
    },
    async reserveBrowser(id, seconds) {
      const browser = Math.max(0, Math.ceil(seconds)) * BROWSER_MICRO_USD_PER_SECOND;
      const r = await take(id, (modelHeld.get(id) ?? 0) + browser);
      if (r.ok) browserHeld.set(id, browser);
      return r;
    },
    async settle(id, run, browserSeconds = 0) {
      try {
        const deltas: ChatUsageDelta[] = [];
        if (run && run.calls > 0) deltas.push(runDelta(run, opts.now()));
        if (browserSeconds > 0) deltas.push(browserDelta(browserSeconds, opts.now()));
        for (const delta of deltas) await Promise.all([usage.record(account, month, delta), usage.recordGlobal(month, delta, side)]);
      } catch (err) {
        log({ event: 'agent_meter_settle_failed', reason: err instanceof Error ? err.name : 'error' });
      } finally {
        held.delete(id);
        modelHeld.delete(id);
        browserHeld.delete(id);
        await Promise.allSettled([hold.release('global', id), hold.release('account', id)]);
      }
    },
  };
}
