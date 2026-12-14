// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The executor `AgentDO` runs a run through (workspace decision 0133 rules 5 and 7): reserve on the meter, run the
 * agent through the inference seam with the plane's tool registry behind the action gateway, settle. Built from the
 * env inside the object; the tests build the same thing from fakes.
 */

import { getAddress } from 'viem';

import type { Env } from '../../env.js';
import { checkGrant } from '../../tools/grants.js';
import { callTool, defaultToolDeps, describe, TOOLS } from '../../tools/registry.js';
import type { ToolDeps, ToolOwner } from '../../tools/types.js';
import { DurableChatUsageStore, monthOf, parseUsdMicro, type ChatUsageStore } from '../chatUsageStore.js';
import { createInference, type Inference } from '../inference/index.js';
import type { ExecuteInput, ExecuteResult } from './core.js';
import { createRunMeter, GLOBAL_HUB_NAME, type ReservationPort } from './meter.js';
import { agentGrant, runAgent, type AgentRunUsage, type AgentTools } from './run.js';

/**
 * The registry's tools as an agent sees them: the ones its grant may call, the person-scoped reads (`my_schedule`,
 * `my_jobs`, `my_payments`) included because the call carries the agent's owner; any name's mark, for the policy.
 *
 * `owner` is the agent's owner as its object knows it (`agentDO.ts`: the account root the object is named by), read at
 * each call, so the executor can set the run's zone and locale on it before the run. It goes on the call
 * (`ToolCall.owner`), never on the grant, and never into an argument, a log line or the model's context.
 */
export function registryTools(env: Env, deps: ToolDeps, agentId: string, now: () => number, owner: ToolOwner | null = null): AgentTools {
  const byName = new Map(TOOLS.map((t) => [t.name, t]));
  const call = () => ({ grant: agentGrant(agentId, now()), via: 'agent' as const, ...(owner?.root ? { owner: { ...owner } } : {}) });
  return {
    list: () => {
      const c = call();
      return TOOLS.filter((t) => checkGrant(c.grant, t, now()).ok && (!t.needsOwner || c.owner)).map(describe);
    },
    markOf: (name) => byName.get(name)?.mark ?? null,
    titleOf: (name) => byName.get(name)?.title ?? null,
    call: (name, args) => callTool(env, deps, name, args, call()),
  };
}

/** The tool owner for an agent's object: the root, lower-cased, with no zone or locale until a run sets them. */
export function toolOwnerOf(root: string): ToolOwner {
  return { root: root.toLowerCase(), zone: null, locale: null };
}

/** What of a run's input reaches the tools: the person's IANA zone and locale, when the run carries them. */
function runPlace(input: unknown): { zone: string | null; locale: string | null } {
  const i = (input ?? {}) as { zone?: unknown; locale?: unknown };
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
  return { zone: text(i.zone, 64), locale: text(i.locale, 35) };
}

export interface ExecutorDeps {
  inference: Inference | null;
  usage: ChatUsageStore | null;
  hold: ReservationPort | null;
  tools: AgentTools;
  now: () => number;
  log: (fields: Record<string, unknown>) => void;
  cap: number | null;
  budget: number | null;
  /** False outside development without the strict gateway: no run then (the Work routes' rule). */
  strictGateway: boolean;
  /**
   * The owner the tools read for (the same object `registryTools` was given), or null: each run sets its zone and
   * locale from the run's input (`ExecuteInput.zone`, `ExecuteInput.locale`, when the core passes them).
   */
  owner?: ToolOwner | null;
}

/** One run: meter, run, settle. A missing seam is a refusal, never a run unmetered. */
export function createExecutor(owner: string, deps: ExecutorDeps): (input: ExecuteInput) => Promise<ExecuteResult> {
  return async (input) => {
    if (!deps.inference) return { ok: false, refusal: { ok: false, status: 503, error: 'ai_unprovisioned' } };
    if (!deps.strictGateway) return { ok: false, refusal: { ok: false, status: 503, error: 'strict_gateway_required' } };
    if (!deps.usage || !deps.hold) return { ok: false, refusal: { ok: false, status: 503, error: 'meter_unavailable' } };
    const meter = createRunMeter({
      account: getAddress(owner),
      month: monthOf(deps.now()),
      now: deps.now,
      limits: { cap: deps.cap, budget: deps.budget },
      usage: deps.usage,
      hold: deps.hold,
      log: deps.log,
    });
    if (deps.owner) Object.assign(deps.owner, runPlace(input));
    const model = await deps.inference.model('agent-run');
    const id = crypto.randomUUID();
    const reserved = await meter.reserve(id, model, input.stepCap);
    if (!reserved.ok) return { ok: false, refusal: reserved };
    // Ours, filled in place by the run, so the calls a run made before it threw are settled too.
    const usage: AgentRunUsage = { model, calls: 0, tokensIn: 0, tokensOut: 0, neurons: 0 };
    try {
      // Every step after the first is reserved before its model call; a refusal ends the run `skipped` (`run.ts`).
      const reserveStep = (spentMicroUsd: number, inputTokens: number) => meter.reserveStep(id, model, spentMicroUsd, inputTokens);
      const out = await runAgent({ inference: deps.inference, tools: deps.tools, now: deps.now, log: deps.log, reserveStep }, input, usage);
      return { ok: true, card: out.card };
    } finally {
      await meter.settle(id, usage);
    }
  };
}

/** The env's reservation holder: the account's hub and the plane's. */
export function envReservations(env: Env, owner: string): ReservationPort | null {
  const ns = env.AGENT_HUB_DO;
  if (!ns) return null;
  const hub = (scope: 'account' | 'global') => ns.getByName(scope === 'global' ? GLOBAL_HUB_NAME : owner.toLowerCase());
  return {
    reserve: (scope, id, microUsd, limit, used, now) => hub(scope).reserve(scope, id, microUsd, limit, used, now),
    release: (scope, id) => hub(scope).release(scope, id),
  };
}

export function envExecutor(env: Env, owner: string, agentId: string, waitUntil: (p: Promise<unknown>) => void, log: (f: Record<string, unknown>) => void) {
  const now = () => Date.now();
  const person = owner ? toolOwnerOf(owner) : null;
  return createExecutor(owner, {
    inference: createInference(env),
    usage: env.CHAT_USAGE_DO ? new DurableChatUsageStore(env.CHAT_USAGE_DO) : null,
    hold: envReservations(env, owner),
    tools: registryTools(env, defaultToolDeps(waitUntil), agentId, now, person),
    owner: person,
    now,
    log,
    cap: parseUsdMicro(env.CHAT_MONTHLY_USD_CAP),
    budget: parseUsdMicro(env.AI_MONTHLY_BUDGET_USD),
    strictGateway: env.ENVIRONMENT === 'development' || Boolean(env.AI_GATEWAY_ID),
  });
}
