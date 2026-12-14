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
 *    and, for the plane, in the hub named `plane:global`, each one check-and-insert inside its object, so two runs at
 *    once cannot both pass on the same room. A reservation lives `RESERVATION_TTL_MS` at most, so one a crash left
 *    behind frees itself.
 *  - **The arithmetic for Free** (`CHAT_MONTHLY_USD_CAP` 0.06, 60,000 micro-dollars; DeepSeek V4.1 Flash 1214 at
 *    $0.30 in and $1.20 out a million): a step reserves at most 3,000 × 0.3 + 1,200 × 1.2 = 2,340; a typical daily run
 *    of two steps (1,600 and 2,400 tokens in, 550 out) costs about 1,860 uncached, so 31 runs come to about 57,700 and
 *    the 31st still finds its 2,340 of room. Reserving the whole run up front (three steps, 7,020 at today's estimate,
 *    9,720 at the old one) stopped the routine some days before the month's end. The chat shares the allowance, so a
 *    person who also chats can run out sooner; the test "fits a daily routine in Free's month" holds the figures.
 *  - **Refusals**, before any model call: the plane's month past `AI_MONTHLY_BUDGET_USD` with what is reserved answers
 *    `503 ai_budget_reached`; the account's past `CHAT_MONTHLY_USD_CAP` (the one allowance, "AI and automation")
 *    `429 fair_use_cap`. A meter that cannot be read refuses (`503 meter_unavailable`): policy fails closed.
 *  - **Settling** records the run to the existing `ChatUsageDO` meter, the account's row and `plane:global`, as a
 *    model row named `agent-run` with no turns (`capEstimate` keeps it out of the cost of a chat turn), priced call by
 *    call (`run.ts` `callMicroUsd`: a call's neurons when it reported some, else its tokens; zero neurons with tokens
 *    is priced by its tokens), then both reservations are released.
 */

import type { Address } from 'viem';

import { MICRO_USD_PER_NEURON, monthResetsAt, type ChatUsageDelta, type ChatUsageStore } from '../chatUsageStore.js';
import { MODEL_PRICES, modelCostMicroUsd } from '../inference/index.js';
import { AGENT_MAX_TOKENS, AGENT_STEP_INPUT_TOKENS, type AgentRunUsage } from './run.js';

export const RESERVATION_TTL_MS = 15 * 60_000;
/** The meter's model row for agent runs. */
export const AGENT_RUN_METER_MODEL = 'agent-run';
/** The hub that holds the plane's reservations; accounts' hubs are named by address, so it cannot collide. */
export const GLOBAL_HUB_NAME = 'plane:global';

/** The worst-case cost of one step in micro-dollars, or null when the model has no price. */
export function estimateStepMicroUsd(model: string, inputTokens: number = AGENT_STEP_INPUT_TOKENS): number | null {
  const price = MODEL_PRICES[model];
  if (!price) return null;
  return Math.ceil(Math.max(0, inputTokens) * price.input + AGENT_MAX_TOKENS * price.output);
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
  /** `CHAT_MONTHLY_USD_CAP` in micro-dollars, or null. */
  cap: number | null;
  /** `AI_MONTHLY_BUDGET_USD` in micro-dollars, or null. */
  budget: number | null;
}

export interface RunMeter {
  /** Reserves the run's first step (`stepCap` only has to be at least one), or the refusal. */
  reserve(id: string, model: string, stepCap: number): Promise<{ ok: true } | MeterRefusal>;
  /**
   * Before a later step: raises the run's hold to `spentMicroUsd` plus the step's estimate at `inputTokens`, or the
   * refusal (the run then stops; what it spent is still settled).
   */
  reserveStep(id: string, model: string, spentMicroUsd: number, inputTokens: number): Promise<{ ok: true } | MeterRefusal>;
  /** Records what the run used and releases its reservation; never throws. */
  settle(id: string, usage: AgentRunUsage | null): Promise<void>;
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
  /** Each run's hold, as last reserved, so raising it does not count the run's own hold twice. */
  const held = new Map<string, number>();
  const take = async (id: string, microUsd: number): Promise<{ ok: true } | MeterRefusal> => {
    const resetsAt = monthResetsAt(opts.now()).toISOString();
    let spent: number;
    let used: number;
    try {
      [spent, used] = await Promise.all([
        limits.budget != null ? usage.readGlobal(month).then((r) => r?.estimatedMicroUsd ?? 0) : Promise.resolve(0),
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
  return {
    async reserve(id, model) {
      const estimate = estimateStepMicroUsd(model);
      if (estimate == null) return { ok: false, status: 503, error: 'unpriced_model' };
      return take(id, estimate);
    },
    async reserveStep(id, model, spentMicroUsd, inputTokens) {
      const estimate = estimateStepMicroUsd(model, inputTokens);
      if (estimate == null) return { ok: false, status: 503, error: 'unpriced_model' };
      return take(id, Math.max(0, Math.round(spentMicroUsd)) + estimate);
    },
    async settle(id, run) {
      try {
        if (run && run.calls > 0) {
          const delta = runDelta(run, opts.now());
          await Promise.all([usage.record(account, month, delta), usage.recordGlobal(month, delta)]);
        }
      } catch (err) {
        log({ event: 'agent_meter_settle_failed', reason: err instanceof Error ? err.name : 'error' });
      } finally {
        held.delete(id);
        await Promise.allSettled([hold.release('global', id), hold.release('account', id)]);
      }
    },
  };
}
