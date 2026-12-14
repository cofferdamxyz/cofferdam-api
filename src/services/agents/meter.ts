// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Metering an agent run (workspace decision 0133 rule 7; 0112 rule 11): reserve the run's estimated cost before it
 * starts, settle what it used after, so a run cannot overspend an allowance.
 *
 *  - **The estimate** is the worst case: every step of the plan's cap at `AGENT_STEP_INPUT_TOKENS` in and
 *    `AGENT_MAX_TOKENS` out, at the pinned model's list price. A model with no price is refused (`unpriced_model`).
 *  - **The reservation** is held in the account's `AgentHubDO` and, for the plane, in the hub named `plane:global`,
 *    each one check-and-insert inside its object, so two runs at once cannot both pass on the same room. A
 *    reservation lives `RESERVATION_TTL_MS` at most, so one a crash left behind frees itself.
 *  - **Refusals**, before any model call: the plane's month past `AI_MONTHLY_BUDGET_USD` with what is reserved answers
 *    `503 ai_budget_reached`; the account's past `CHAT_MONTHLY_USD_CAP` (the one allowance, "AI and automation")
 *    `429 fair_use_cap`. A meter that cannot be read refuses (`503 meter_unavailable`): policy fails closed.
 *  - **Settling** records the run to the existing `ChatUsageDO` meter, the account's row and `plane:global`, as a
 *    model row named `agent-run` with no turns (`capEstimate` keeps it out of the cost of a chat turn), priced from
 *    the neurons the calls reported, else `MODEL_PRICES`; then both reservations are released.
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

/** The worst-case cost of a run in micro-dollars, or null when the model has no price. */
export function estimateRunMicroUsd(model: string, stepCap: number): number | null {
  const price = MODEL_PRICES[model];
  if (!price) return null;
  return Math.ceil(stepCap * (AGENT_STEP_INPUT_TOKENS * price.input + AGENT_MAX_TOKENS * price.output));
}

/** What a run adds to the meter. */
export function runDelta(usage: AgentRunUsage, at: number): ChatUsageDelta {
  const cost =
    usage.neurons != null && usage.calls > 0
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
  /** Reserves the run, or the refusal. */
  reserve(id: string, model: string, stepCap: number): Promise<{ ok: true } | MeterRefusal>;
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
  return {
    async reserve(id, model, stepCap) {
      const estimate = estimateRunMicroUsd(model, stepCap);
      if (estimate == null) return { ok: false, status: 503, error: 'unpriced_model' };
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
      try {
        if (!(await hold.reserve('global', id, estimate, limits.budget, spent, opts.now()))) {
          return { ok: false, status: 503, error: 'ai_budget_reached', resetsAt };
        }
        if (!(await hold.reserve('account', id, estimate, limits.cap, used, opts.now()))) {
          await hold.release('global', id);
          return { ok: false, status: 429, error: 'fair_use_cap', resetsAt };
        }
      } catch (err) {
        log({ event: 'agent_meter_reserve_failed', reason: err instanceof Error ? err.name : 'error' });
        await Promise.allSettled([hold.release('global', id), hold.release('account', id)]);
        return { ok: false, status: 503, error: 'meter_unavailable' };
      }
      return { ok: true };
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
        await Promise.allSettled([hold.release('global', id), hold.release('account', id)]);
      }
    },
  };
}
