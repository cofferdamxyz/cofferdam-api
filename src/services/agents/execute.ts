// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The executor `AgentDO` runs a run through (workspace decision 0133 rules 5 and 7): reserve on the meter, run the
 * agent through the inference seam with the plane's tool gateway behind the action policy, settle. Built from the
 * env inside the object; the tests build the same thing from fakes.
 *
 * A browsing run (workspace decision 0136 C10 step 5, proposed): only when the run's bot opted in
 * (`ExecuteInput.browse`), the executor has a browse provider (`envBrowseProvider`: none unless `COMPUTER_USE` is "on")
 * and `browseAllowed` passes (the flag, the plan's `computerUse`, the bot's opt-in, `agent-browse`'s model in
 * `BROWSE_MODELS`, and for a routine the bot's routines opt-in). It then runs on `agent-browse`, reserves its first step
 * at `AGENT_BROWSE_STEP_INPUT_TOKENS` and `AGENT_BROWSE_MAX_TOKENS`, gets `AgentTools.browse` (`BrowseRun`, which
 * reserves the browser seconds before it opens one), and closes the browser and settles its seconds whatever happens.
 */

import { getAddress } from 'viem';

import type { RpcTargetClass } from '@cofferdam/tools';

import { codeLayer, codeModeOn } from '../../codemode/layer.js';
import { envCodeExecutor, type CodeExecutor } from '../../codemode/runner.js';
import type { Env } from '../../env.js';
import { defaultToolDeps, list, toolOf } from '../../tools/gateway.js';
import { agentSession } from '../../tools/sessions.js';
import { webToolsFor } from '../web/gate.js';
import type { ToolDeps, ToolOwner, ToolResult } from '../../tools/types.js';
import { DurableChatUsageStore, monthOf, parseUsdMicro, type ChatUsageStore } from '../chatUsageStore.js';
import { createInference, type Inference } from '../inference/index.js';
import type { ExecuteInput, ExecuteResult } from './core.js';
import { createRunMeter, GLOBAL_HUB_NAME, type ReservationPort } from './meter.js';
import { monthlyCapMicro, planFor, type AgentPlan } from './plans.js';
import { BROWSE_RUN_SAFE_TOOLS, runAgent, type AgentRunUsage, type AgentTools } from './run.js';
import { AGENT_BROWSE_MAX_TOKENS, AGENT_BROWSE_STEP_INPUT_TOKENS, BrowseRun, PLANE_BROWSERS_AT_ONCE, type BrowseHandle, type BrowseSlots } from '../browse/agentBrowse.js';
import { browseFlags, browserFor } from '../browse/browserEnv.js';
import { BROWSE_MODELS, browseAllowed, flagOn } from '../browse/contract.js';
import { dohResolver, PrivateHostCheck } from '../browse/privateHost.js';
import type { PaymentCheck } from '../browse/executor.js';

/**
 * The gateway's tools as an agent sees them (workspace decision 0134 rules 3, 4 and 5a): the session is the agent's own
 * (`agentSession`: its grant, and the owner, so the person-scoped reads `my_schedule`, `my_jobs` and `my_payments` are
 * listed), the list is the gateway's (`list`), and every call passes through the Code Mode layer (rule 4 as ruled):
 * with Code Mode off for `agent-run` (no executor) a direct call is `codeLayer(...).direct`, one gateway `call` in the
 * agent's session with no sandbox; with it on, the model is also given `cofferdam_code`, run by the same layer. Any
 * name's mark and title come from the catalogue, for the policy and the card.
 *
 * `owner` is the agent's owner as its object knows it (`agentDO.ts`: the account root the object is named by), read at
 * each call, so the executor can set the run's zone and locale on it before the run. It goes on the session, never on
 * the grant, and never into an argument, a log line or the model's context.
 */
export function registryTools(
  env: Env,
  deps: ToolDeps,
  agentId: string,
  now: () => number,
  owner: ToolOwner | null = null,
  executor: CodeExecutor | null = null,
): AgentTools {
  // `web_read` (`WEB_READ` on and the root's plan's `webSearch`), read at each session so a flag flipped or a plan
  // primed since applies; browsing runs keep them (`run.ts` `BROWSE_RUN_SAFE_TOOLS`: they read no data of the person's).
  const session = () => agentSession({ agentId, now: now(), owner, gated: webToolsFor(env, owner?.root) });
  // Reads only, as the direct path offers; without an executor the layer is off and builds no sandbox.
  const layer = codeLayer({ env, deps, op: 'agent-run', session, codeMode: executor != null, executor, filter: (s) => s.mark === 'read' });
  const tools: AgentTools = {
    list: () => list(session(), now()).tools,
    markOf: (name) => toolOf(name)?.mark ?? null,
    titleOf: (name) => toolOf(name)?.title ?? null,
    call: (name, args) => layer.direct(name, args),
  };
  if (!layer.codeMode) return tools;
  // Code Mode on for `agent-run` (0134 rules 4 and 5a): the same session as a host-side closure; each inner call is a
  // gateway call with `via: 'code'` under the run's own fresh budget.
  tools.code = {
    offered: () => layer.specs().map((s) => ({ name: s.name, title: s.title })),
    def: () => layer.functions()[0],
    run: (args, opts) => layer.code(args, opts),
  };
  return tools;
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
  /** Browsing (decision 0136): null or absent, no run browses. */
  browse?: BrowseProvider | null;
  /** True once the person stopped the run (`AgentDO.stop`). */
  stopped?: () => boolean;
}

/** What the executor needs to give a run a browser (decision 0136); built only while `COMPUTER_USE` is "on". */
export interface BrowseProvider {
  /** `COMPUTER_USE` as it is now. */
  computerUse(): unknown;
  plan: AgentPlan;
  /** One run's browser, which reserves its seconds through `reserveSeconds` before it opens. */
  forRun(runId: string, reserveSeconds: (seconds: number) => Promise<boolean>): BrowseRun;
  /** Told when a run gets its browser and when the run ends (null), so the object can stop it. */
  live?(run: BrowseRun | null): void;
}

/**
 * A chat's task's tools (the founder, 2026-12-15): the reads a browsing run may hold (`BROWSE_RUN_SAFE_TOOLS`) and
 * nothing of the person's own, browsing or not, and no Code Mode; a call to any other name is refused here too.
 */
export function chatTaskTools(tools: AgentTools): AgentTools {
  const safe = (name: string) => BROWSE_RUN_SAFE_TOOLS.includes(name);
  return {
    list: () => tools.list().filter((t) => safe(t.name)),
    markOf: (name) => tools.markOf(name),
    titleOf: (name) => tools.titleOf(name),
    call: (name, args) =>
      safe(name)
        ? tools.call(name, args)
        : Promise.resolve<ToolResult>({ status: 'error', content: [{ type: 'text', text: 'This run was not given that tool.' }], isError: true, error: 'not_allowed', card: null }),
  };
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
    let model = await deps.inference.model('agent-run');
    // A browsing run only when every part of the gate passes (C7.2); otherwise exactly the run of before.
    let browsing = false;
    if (deps.browse && input.browse) {
      const browseModel = await deps.inference.model('agent-browse');
      browsing = browseAllowed({
        computerUse: deps.browse.computerUse(),
        planAllows: deps.browse.plan.computerUse,
        botOptedIn: true,
        modelDrivesBrowser: BROWSE_MODELS.has(browseModel),
        background: input.background,
        routinesMayBrowse: input.browse.routines,
      });
      // A chat's task (`input.chatTask`) reaches here with the bot's opt-in off too: the person's ask is the consent.
      if (browsing) model = browseModel;
      // Which part of the gate held a browsing run back (2026-12-15, the first live test): booleans and the plan's id only.
      deps.log({
        event: 'agent_browse_gate',
        browsing,
        flag: flagOn(deps.browse.computerUse()),
        plan: deps.browse.plan.id,
        planAllows: deps.browse.plan.computerUse,
        model: BROWSE_MODELS.has(browseModel),
        background: input.background,
        ...(input.chatTask ? { chatTask: true } : {}),
      });
    } else if (input.browse || deps.browse) {
      deps.log({ event: 'agent_browse_gate', browsing: false, provider: Boolean(deps.browse), optedIn: Boolean(input.browse) });
    }
    const id = crypto.randomUUID();
    const reserved = browsing
      ? await meter.reserve(id, model, input.stepCap, { inputTokens: AGENT_BROWSE_STEP_INPUT_TOKENS, maxTokens: AGENT_BROWSE_MAX_TOKENS })
      : await meter.reserve(id, model, input.stepCap);
    if (!reserved.ok) return { ok: false, refusal: reserved };
    // Ours, filled in place by the run, so the calls a run made before it threw are settled too.
    const usage: AgentRunUsage = { model, calls: 0, tokensIn: 0, tokensOut: 0, neurons: 0 };
    const tools = input.chatTask ? chatTaskTools(deps.tools) : deps.tools;
    const browse = browsing && deps.browse ? deps.browse.forRun(id, async (seconds) => (await meter.reserveBrowser(id, seconds)).ok) : null;
    if (browse) deps.browse?.live?.(browse);
    let browserSeconds = 0;
    try {
      // Every step after the first is reserved before its model call; a refusal ends the run `skipped` (`run.ts`).
      const reserveStep = browse
        ? (spentMicroUsd: number, inputTokens: number) => meter.reserveStep(id, model, spentMicroUsd, inputTokens, AGENT_BROWSE_MAX_TOKENS)
        : (spentMicroUsd: number, inputTokens: number) => meter.reserveStep(id, model, spentMicroUsd, inputTokens);
      // The last step always writes the report with the tools off, so a brief that needs every step for its reads
      // (Free's cap is 3) ends with an answer, never at `step_cap` (Coffy's run of 2026-12-15).
      const out = browse
        ? await runAgent(
            { inference: deps.inference, op: 'agent-browse', tools: { ...tools, browse }, now: deps.now, log: deps.log, reserveStep, ...(deps.stopped ? { stopped: deps.stopped } : {}) },
            { ...input, answerLast: true, maxTokens: AGENT_BROWSE_MAX_TOKENS },
            usage,
          )
        : await runAgent(
            { inference: deps.inference, tools, now: deps.now, log: deps.log, reserveStep, ...(deps.stopped ? { stopped: deps.stopped } : {}) },
            { ...input, answerLast: true },
            usage,
          );
      return { ok: true, card: out.card };
    } finally {
      // The browser closes whenever the run ends, for any reason, and its seconds settle with the run (C2.2, C5.5).
      if (browse) {
        browserSeconds = (await browse.close()).seconds;
        deps.browse?.live?.(null);
      }
      await meter.settle(id, usage, browserSeconds);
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

/**
 * The env's browse slots (C5.1, C5.2): the account's hub (browsers at once, the day's caps, the run's limits clamped to
 * the day) and then the plane's (`PLANE_BROWSERS_AT_ONCE`, swept by its alarm for the kill switch); a refusal at the
 * plane gives the account's slot back.
 */
export function envBrowseSlots(env: Env, owner: string, agent: string, plan: AgentPlan): BrowseSlots | null {
  const ns = env.AGENT_HUB_DO;
  if (!ns) return null;
  const account = () => ns.getByName(owner.toLowerCase());
  const plane = () => ns.getByName(GLOBAL_HUB_NAME);
  return {
    async acquire(runId, now, deadline) {
      const a = await account().acquireBrowse({
        runId,
        agent,
        now,
        deadline,
        max: plan.browsersAtOnce,
        daily: { stepsPerDay: plan.browseStepsPerDay, secondsPerDay: plan.browseSecondsPerDay, steps: plan.browseStepCap, seconds: plan.browseSecondsPerRun },
      });
      if (!a.ok) return { ok: false, reason: a.reason === 'busy' ? 'account_busy' : 'daily_cap' };
      const g = await plane().acquireBrowse({ runId, agent, now, deadline, max: PLANE_BROWSERS_AT_ONCE, daily: null }, true);
      if (!g.ok) {
        await account().releaseBrowse(runId, null, now);
        return { ok: false, reason: 'plane_busy' };
      }
      return a;
    },
    async release(runId, used, now) {
      await Promise.all([account().releaseBrowse(runId, used, now), plane().releaseBrowse(runId, null, now)]);
    },
  };
}

/** The env's browse provider: null unless `COMPUTER_USE` is exactly "on" and the hubs are bound, so the flag-off path builds nothing. */
export function envBrowseProvider(
  env: Env,
  owner: string,
  agentId: string,
  log: (f: Record<string, unknown>) => void,
  hooks: { handle?: BrowseHandle; live?: (run: BrowseRun | null) => void; payment?: (runId: string) => PaymentCheck | null } = {},
): BrowseProvider | null {
  if (!flagOn(env.COMPUTER_USE) || !owner) return null;
  const plan = planFor(owner, env.DEV_PRO_ROOTS);
  const slots = envBrowseSlots(env, owner, `${owner}:${agentId}`, plan);
  if (!slots) return null;
  return {
    computerUse: () => env.COMPUTER_USE,
    plan,
    forRun: (runId, reserveSeconds) =>
      new BrowseRun({
        runId,
        plan,
        slots,
        reserveSeconds,
        driver: () => browserFor(env),
        hosts: new PrivateHostCheck(dohResolver(fetch)),
        flags: () => browseFlags(env),
        log,
        now: () => Date.now(),
        ...(hooks.handle ? { handle: hooks.handle } : {}),
        // x402 (decision 0136 C6.1): only while `X402_PAYMENTS` is "on"; the executor asks the flag again at the 402.
        ...(flagOn(env.X402_PAYMENTS) && hooks.payment ? paymentDep(hooks.payment(runId)) : {}),
      }),
    ...(hooks.live ? { live: hooks.live } : {}),
  };
}

const paymentDep = (p: PaymentCheck | null): { payment?: PaymentCheck } => (p ? { payment: p } : {});

/** What `AgentDO` gives the executor for computer use: the session handle, the live run, the stop flag and, for x402, a run's payment check. */
export interface AgentBrowseHooks {
  handle?: BrowseHandle;
  live?: (run: BrowseRun | null) => void;
  stopped?: () => boolean;
  /** A run's payment check (`PaymentsCore.paymentCheck`), read only while `X402_PAYMENTS` is "on" (decision 0136 C6.1). */
  payment?: (runId: string) => PaymentCheck | null;
}

/**
 * The env's executor. `RpcTarget` is the runtime's class, which only the Worker can pass (`agentDO.ts`); with it, the
 * `LOADER` binding and `CODEMODE` listing `agent-run`, the agent writes code (the Gemma check is the run's, on the
 * model it resolves).
 */
export function envExecutor(
  env: Env,
  owner: string,
  agentId: string,
  waitUntil: (p: Promise<unknown>) => void,
  log: (f: Record<string, unknown>) => void,
  RpcTarget: RpcTargetClass | null = null,
  hooks: AgentBrowseHooks = {},
) {
  const now = () => Date.now();
  const person = owner ? toolOwnerOf(owner) : null;
  const executor = codeModeOn(env, 'agent-run') ? envCodeExecutor(env, RpcTarget) : null;
  return createExecutor(owner, {
    inference: createInference(env),
    usage: env.CHAT_USAGE_DO ? new DurableChatUsageStore(env.CHAT_USAGE_DO) : null,
    hold: envReservations(env, owner),
    tools: registryTools(env, defaultToolDeps(waitUntil), agentId, now, person, executor),
    owner: person,
    now,
    log,
    cap: monthlyCapMicro(env, owner),
    budget: parseUsdMicro(env.AI_MONTHLY_BUDGET_USD),
    strictGateway: env.ENVIRONMENT === 'development' || Boolean(env.AI_GATEWAY_ID),
    browse: envBrowseProvider(env, owner, agentId, log, hooks),
    ...(hooks.stopped ? { stopped: hooks.stopped } : {}),
  });
}
