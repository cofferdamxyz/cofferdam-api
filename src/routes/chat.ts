// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * POST /v1/chat — one Cofferdam Cloud chat turn (workspace decisions 0024 and
 * 0037), streamed back as server-sent events (`services/chat/run.ts`).
 *
 *   Authorization: DPoP csa1:…    (a fast or slow device-bound session, decision 0055)
 *   DPoP: <proof>                  (signed by the session's device key)
 *   (or Authorization: Bearer csa1:… — a v1 token, while CSA1_V1_ACCEPTED allows it)
 *   { "account": "0x…", "messages": [{ "role": "user", "text": "…" }, …] }
 *   (and optionally "profile": the saved Work Profile's facts, gated on the phone, for the answer models only,
 *   with "language", the reply's language the phone picked: en, pt or es; workspace decision 0076)
 *
 * Workers AI spends money, so the route is gated like the bind-bundle pickup:
 * the session must verify and be pinned to the account (a v1 token at most an
 * hour old), and its key must be an active High authority on the account on Base
 * (503 when Base is unreadable). A passed check is remembered for five minutes
 * (`services/chat/authorityMemo.ts`), so only the first turn waits on Base.
 *
 * Limits, in order: a generous per-IP ceiling (carriers put many phones behind
 * one address), a global brake of its own, then the per-account bucket, counted only
 * once the token and the on-chain check pass, so knowing someone's address is
 * not enough to use up their turns. `ENVIRONMENT=development` tolerates a
 * missing token for `wrangler dev`. The text arrives already gated on the
 * phone; the plane never logs it.
 *
 * Usage: every finished turn is added to the account's month in the meter
 * (`services/chatUsageStore.ts`, the `CHAT_USAGE_DO` Durable Object) through
 * `waitUntil`, so the stream never waits on it. An account whose estimated
 * spend reaches its plan's monthly allowance (`services/agents/plans.ts`
 * `monthlyCapMicro`: Free's `CHAT_MONTHLY_USD_CAP`, a paid plan's own figure,
 * read on the account's root) answers `429 fair_use_cap` before any model call;
 * with `AI_MONTHLY_BUDGET_USD` set, the plane-wide month past that budget
 * answers `503 ai_budget_reached` for everyone until the month turns.
 * `GET /v1/chat/usage?account=0x…` answers the current month behind the same
 * gate, with its split per model (the router is not one). `Accept-Language`
 * (pt, es) picks the fixed replies' language when the router is unsure of it.
 *
 * The tool step (workspace decision 0134 rule 5 (b), phase 2): with `CHAT_TOOLS` exactly `"on"`, the turn gets the
 * gateway's read tools in a chat session built here after the gate (`chatSession`: a person grant, ten minutes, the
 * owner `accountRootOf(account)` with the body's optional `zone` and `locale`), and the router may route `lookup`. The
 * owner stays on the session: never in a prompt, an argument or a log line.
 *
 * A bot's thread (workspace decision 0135 phase 2): with `agentId` in the body, the route loads that agent after the
 * gate, from the account's root's hub and the agent's own object (`<root>:<id>`, so another account's agent is never
 * reached), and its sealed instruction joins the system prompt as the bot's brief (`agentBrief`). Not the root's agent,
 * or agents switched off (`AGENTS_ENABLED` not `"true"`): `404 not_found`, before any model call; the objects or the
 * key unbound: `503`. The chat stays on the phone; the agent's results are `GET /v1/agents/:id/results`. Neither the id
 * nor the brief reaches a log line.
 *
 * The web step (the founder, 2026-12-15: "we need the browser session to be triggered from chat too, not just
 * routines"): with `COMPUTER_USE` or `WEB_READ` exactly "on", the router also asks its web check and may route `web`. A
 * `web` turn whose message names public links and only asks to read them is read inline with `web_read` (`WEB_READ` on
 * and the plan's `webSearch`), as a lookup reads; any other is a browsing run of the thread's bot (`COMPUTER_USE` on and
 * the plan's `computerUse`): the body's `agentId`, else the account's Coffy, its object handed the latest message as
 * the run's task (`startChatBrowse`, `AgentDO.startTask`), and the turn answers at once with a fixed line and a
 * `run_started` event. The run is the bot's: recorded with its results, metered as its runs are, never offered the
 * person's own reads. Neither allowed: the plan's line.
 */

import { JOB_AREAS, HIRING_AREA_TTL, hiringAreaObject, hiringAreasOn, parseAreaReference, readHiringArea, type HiringArea } from '../services/work/hiringArea.js';
import { installedHiringPlanner, issuedHiringHost, typedHiringWords } from '../services/work/hiringHost.js';
import type { HiringReader } from '../services/work/hiringSession.js';
import { hiringReader, type HiringLookup } from '../services/work/hiringContext.js';
import { rootRefusal } from '../services/accountSuccession.js';
import { accountRootOf } from '../services/accountSuccession.js';
import { accountCapMicro, planFor, primeDevPro } from '../services/agents/plans.js';
import { COFFY_TEMPLATE } from '../services/agents/store.js';
import { flagOn } from '../services/browse/contract.js';
import { WEB_TOOL_NAMES, webToolsOn } from '../services/web/contract.js';
import { findIdentifier } from '../tools/identifiers.js';
import { Hono, type Context } from 'hono';
import { getAddress } from 'viem';

import type { Env } from '../env.js';
import { checkOnChainAuthority, type AuthorityCheck } from '../services/authorityCheck.js';
import { TIER } from '../services/ceremony.js';
import { createAuthorityMemo, type AuthorityMemo } from '../services/chat/authorityMemo.js';
import { ChatRequestError, headerLanguage, parseChatRequest, runChat, type ChatInference } from '../services/chat/run.js';
import {
  capEstimate,
  DurableChatUsageStore,
  monthOf,
  monthResetsAt,
  parseUsdMicro,
  usageDelta,
  type ChatUsageStore,
} from '../services/chatUsageStore.js';
import { runTurn } from '../services/chat/turn.js';
import { createInference, outsideHostOf } from '../services/inference/index.js';
import { chatTools, CHAT_TOOL_NAMES, ORDINARY_TOOL_NAMES } from '../services/chat/tools.js';
import type { ChatBrowseOutcome, ChatToolStep, ChatWebStep } from '../services/chat/run.js';
import { envAgentPorts, type AgentPorts } from './agents.js';
import { defaultToolDeps } from '../tools/gateway.js';
import { chatSession } from '../tools/sessions.js';
import { webToolsFor } from '../services/web/gate.js';
import type { ToolDeps, ToolOwner } from '../tools/types.js';
import { envReplayStore, type ReplayStore } from '../services/popReplayStore.js';
import { type PasskeySession } from '../services/sessionAttestation.js';
import { checkSession, isRefusal } from '../services/sessionGate.js';

export interface ChatRouteDeps {
  /** Absent until the phone can bind a verified conversation and job area to this authenticated request. */
  hiring?: HiringLookup;
  hiringFromArea?: (area: HiringArea) => HiringReader | undefined;
  /**
   * Max age of a `csa1:` v1 bearer token: one Face ID covers an hour of
   * chatting. A v2 fast token carries its own expiry (up to 24 hours,
   * workspace decision 0055).
   */
  attestationMaxAgeMs: number;
  now(): number;
  authorityCheck(env: Env, att: PasskeySession): Promise<AuthorityCheck>;
  /** Remembers a passed check for the chat only. */
  authorityMemo: AuthorityMemo;
  /** The inference seam for this request, or null when Workers AI is not bound. */
  inference(env: Env): ChatInference | null;
  /** The usage meter, or null when `CHAT_USAGE_DO` is not bound (default: from the env). */
  usageStore?(env: Env): ChatUsageStore | null;
  /** The v2 proof replay cache, or null when `POP_REPLAY_DO` is not bound (default: from the env). */
  replayStore?(env: Env): ReplayStore | null;
  /** The tool step's deps (default: the gateway's, `defaultToolDeps`); the tests pass fake person sources. */
  toolDeps?(env: Env, waitUntil: (p: Promise<unknown>) => void): ToolDeps;
  /** The agents' objects for a bot's thread, or null when unbound (default: from the env, `envAgentPorts`). */
  agentPorts?(env: Env): AgentPorts | null;
}

/** Why a bot's brief could not be loaded, as the agents' routes answer it. */
const BRIEF_REFUSAL = {
  not_found: { status: 404, error: 'not_found' },
  agents_unprovisioned: { status: 503, error: 'agents_unprovisioned' },
  agent_key_unprovisioned: { status: 503, error: 'agent_key_unprovisioned' },
  unreadable: { status: 409, error: 'agent_unreadable' },
  busy: { status: 409, error: 'agent_busy' },
  succession_unavailable: { status: 503, error: 'succession_unavailable' },
} as const;
type BriefRefusal = keyof typeof BRIEF_REFUSAL;

/**
 * A bot's brief: the agent `id` of the account's root, its instruction unsealed by its own object. The hub is asked
 * first, so an id the root does not hold never wakes an agent object; the object's name binds the root too.
 */
export async function loadAgentBrief(env: Env, ports: AgentPorts | null, account: string, id: string): Promise<{ brief: string } | BriefRefusal> {
  if (env.AGENTS_ENABLED !== 'true') return 'not_found';
  if (!ports) return 'agents_unprovisioned';
  let root: string;
  try {
    root = (await accountRootOf(env, account)).toLowerCase();
  } catch {
    return 'succession_unavailable';
  }
  if (!(await ports.hub(root).has(id))) return 'not_found';
  const view = await ports.agent(root, id).get();
  if (typeof view === 'string') return view;
  return { brief: view.instruction };
}

/** Whether the chat's tool step is on (`CHAT_TOOLS` exactly `"on"`). */
export const chatToolsOn = (env: Pick<Env, 'CHAT_TOOLS'>) => env.CHAT_TOOLS === 'on';

/**
 * The tool step of one turn: the chat's session for the account's root, the gateway's tools cut to the tier's list. The
 * grant's person id is drawn per turn (never an address); the rate key is the owner's root, shared with the person's
 * agents.
 */
export function chatToolStep(env: Env, deps: ToolDeps, owner: ToolOwner, now: () => number): ChatToolStep {
  const personId = `chat:${crypto.randomUUID()}`;
  // `web_read`, on both tiers, only with `WEB_READ` on and the root's plan's `webSearch` (the route primes the plan).
  const gated = webToolsFor(env, owner.root);
  const session = () => chatSession({ personId, now: now(), owner, gated });
  return {
    tools: (tier) => chatTools(env, deps, session, [...(tier === 'thinking' ? CHAT_TOOL_NAMES : ORDINARY_TOOL_NAMES), ...gated]),
    zone: owner.zone,
    locale: owner.locale,
  };
}

/** Whether the chat's web step is on: `COMPUTER_USE` or `WEB_READ` exactly `"on"`. */
export const chatWebOn = (env: Pick<Env, 'COMPUTER_USE' | 'WEB_READ'>) => flagOn(env.COMPUTER_USE) || webToolsOn(env);

/**
 * Starts a browsing run of the thread's bot with the chat's task: `agentId` when the thread is a bot's (the route
 * already loaded it from the root's hub), else the root's Coffy (template `coffy`). Answers at once; the run goes on in
 * the bot's object. One log line, the outcome only: never the task, the bot or the root.
 */
export async function startChatBrowse(
  env: Env,
  ports: AgentPorts | null,
  root: string,
  agentId: string | null,
  task: string,
  log: (fields: Record<string, unknown>) => void = () => {},
): Promise<ChatBrowseOutcome> {
  const done = (out: ChatBrowseOutcome) => {
    log({ event: 'chat_browse', outcome: out.ok ? 'started' : out.reason, ...(agentId ? { bot: true } : {}) });
    return out;
  };
  if (findIdentifier(task) !== null) return done({ ok: false, reason: 'identifier' });
  if (env.AGENTS_ENABLED !== 'true' || !ports) return done({ ok: false, reason: 'unavailable' });
  try {
    const id = agentId ?? (await ports.hub(root).list()).find((a) => a.template === COFFY_TEMPLATE)?.id ?? null;
    if (!id) return done({ ok: false, reason: 'no_bot' });
    const port = ports.agent(root, id);
    if (!port.startTask) return done({ ok: false, reason: 'unavailable' });
    const out = await port.startTask(task);
    if (out === 'started') return done({ ok: true, agentId: id });
    if (out === 'busy' || out === 'identifier') return done({ ok: false, reason: out });
    if (out === 'not_found') return done({ ok: false, reason: 'no_bot' });
    return done({ ok: false, reason: 'unavailable' });
  } catch {
    return done({ ok: false, reason: 'unavailable' });
  }
}

/**
 * The web step of one turn: `web_read` alone in the chat's session when the root's plan has `webSearch` (and `WEB_READ`
 * is on), and the browsing run's starter the route built (or null).
 */
export function chatWebStep(env: Env, deps: ToolDeps, owner: ToolOwner, now: () => number, browse: ChatWebStep['browse']): ChatWebStep {
  const gated = webToolsFor(env, owner.root);
  const personId = `chat:${crypto.randomUUID()}`;
  const session = () => chatSession({ personId, now: now(), owner, gated });
  return { read: gated.length ? chatTools(env, deps, session, WEB_TOOL_NAMES) : null, browse, zone: owner.zone, locale: owner.locale };
}

function envUsageStore(env: Env): ChatUsageStore | null {
  return env.CHAT_USAGE_DO ? new DurableChatUsageStore(env.CHAT_USAGE_DO, (a) => accountRootOf(env, a)) : null;
}

export const defaultChatRouteDeps: ChatRouteDeps = {
  attestationMaxAgeMs: 60 * 60 * 1000,
  now: () => Date.now(),
  authorityCheck: (env, att) => checkOnChainAuthority(att, env),
  authorityMemo: createAuthorityMemo(),
  inference: (env) => createInference(env),
  usageStore: envUsageStore,
};

const GLOBAL_KEY = 'chat:global';

/** The answer's header that names the second host while it is on, so the app can tell the person before it sends there. */
export const CHAT_HOST_HEADER = 'x-cofferdam-chat-host';

/** A floor setting (`CHAT_THINKING_HIGH_FLOOR`, `CHAT_HIRE_FLOOR`) as a number in (0, 1], or null (never). */
export function parseFloor(raw: string | undefined): number | null {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n > 0 && n <= 1 ? n : null;
}

/**
 * How long an isolate trusts its last read of the plane-wide spend. Every
 * turn would otherwise wait on one Durable Object for the whole plane; the
 * brake may overshoot by what is spent in this window.
 */
export const GLOBAL_SPEND_TTL_MS = 30_000;

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify(fields));

/** Keep a promise alive past the response; outside a Worker (tests) it simply runs. */
function background(c: Context<{ Bindings: Env }>, p: Promise<unknown>): void {
  const settled = p.catch((err) => log({ event: 'chat_usage_failed', reason: err instanceof Error ? err.message : String(err) }));
  try {
    c.executionCtx.waitUntil(settled);
  } catch {
    // no ExecutionContext: the promise runs on its own
  }
}

async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    const { success } = await rl.limit({ key });
    return !success;
  } catch {
    return false;
  }
}

export function createChatRoutes(deps: ChatRouteDeps = defaultChatRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();

  /** The on-chain check, remembered for five minutes once it passes. */
  async function authority(env: Env, att: PasskeySession): Promise<AuthorityCheck> {
    const remembered = await deps.authorityMemo.get(att);
    if (remembered) return remembered;
    const check = await deps.authorityCheck(env, att);
    if (check.status === 'active' && check.tier === TIER.High) await deps.authorityMemo.put(att, check);
    return check;
  }

  const usageStore = (env: Env) => (deps.usageStore ?? envUsageStore)(env);

  let globalSpend: { month: string; microUsd: number; until: number } | null = null;
  /** The plane-wide spend this month, read at most every `GLOBAL_SPEND_TTL_MS` per isolate. */
  async function spentThisMonth(store: ChatUsageStore, month: string, now: number): Promise<number> {
    if (globalSpend && globalSpend.month === month && globalSpend.until > now) return globalSpend.microUsd;
    const row = await store.readGlobal(month);
    globalSpend = { month, microUsd: row?.estimatedMicroUsd ?? 0, until: now + GLOBAL_SPEND_TTL_MS };
    return globalSpend.microUsd;
  }

  /**
   * The gate both routes share: the token pinned to the account and fresh,
   * then an active High on the account (remembered for five minutes). Answers
   * the refusal, or whether a successful request used a device proof.
   */
  async function gate(c: Context<{ Bindings: Env }>, account: `0x${string}`): Promise<Response | { deviceBound: boolean }> {
    // A fast route (workspace decision 0055): a device-bound v2 token of
    // either tier with its proof, or a v1 bearer token while those last.
    const result = await checkSession(
      {
        env: c.env,
        authorization: c.req.header('authorization'),
        proof: c.req.header('dpop'),
        method: c.req.method,
        url: c.req.url,
      },
      {
        account,
        requiredTier: 'fast',
        v1MaxAgeMs: deps.attestationMaxAgeMs,
        now: deps.now(),
        replay: (deps.replayStore ?? envReplayStore)(c.env),
      },
    );
    if (isRefusal(result)) {
      if (result.body.error === 'attestation_required' && c.env.ENVIRONMENT === 'development') return { deviceBound: false };
      return c.json(result.body, result.status);
    }
    const att = result.session;
    // Anyone can mint an envelope for any address; only a High passkey on
    // the account itself may spend Workers AI on its behalf.
    const check = await authority(c.env, att);
    if (check.status === 'check_failed') {
      return c.json({ ok: false, error: 'authority_check_unavailable', message: check.message }, 503);
    }
    if (check.status !== 'active' || check.tier !== TIER.High) {
      const why = check.status === 'active' ? `authority ${check.authorityId} is not High` : check.status;
      return c.json(
        { ok: false, error: 'attestation_rejected', message: `the token's key is not an active High authority on ${account} (${why})` },
        401,
      );
    }
    // The meter keys on the account's root (workspace decision 0114): a moved account, or a store that cannot be read, stops here.
    const moved = await rootRefusal(c.env, account);
    if (moved) return c.json(moved.body, moved.status);
    return { deviceBound: result.tier !== 'legacy' };
  }

  async function overIpCeiling(c: Context<{ Bindings: Env }>): Promise<boolean> {
    const ip = c.req.header('cf-connecting-ip');
    return Boolean(ip && (await overLimit(c.env.CHAT_IP_RL, `chat-ip:${ip}`)));
  }

  routes.get('/job-areas', (c) => hiringAreasOn(c.env)
    ? c.json({ areas: JOB_AREAS.map(({ id, label }) => ({ id, label })) })
    : c.json({ error: 'not_found' }, 404));

  routes.post('/job-area', async (c) => {
    if (!hiringAreasOn(c.env)) return c.json({ error: 'not_found' }, 404);
    if (await overIpCeiling(c) || await overLimit(c.env.CHAT_GLOBAL_RL, GLOBAL_KEY)) return c.json({ error: 'rate_limited' }, 429);
    const raw: unknown = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return c.json({ error: 'bad_request' }, 400);
    const body = raw as Record<string, unknown>;
    const { account: address, agentId, host, areaId } = body;
    const area = JOB_AREAS.find(item => item.id === areaId);
    if (Object.keys(body).some(key => !['account', 'agentId', 'host', 'areaId'].includes(key)) ||
        typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address) ||
        (agentId !== null && (typeof agentId !== 'string' || !/^[0-9a-f]{20}$/.test(agentId))) ||
        (host !== 'typed' && host !== 'live') || !area) return c.json({ error: 'bad_request' }, 400);
    const account = getAddress(address.toLowerCase());
    const access = await gate(c, account);
    if (!('deviceBound' in access)) return access;
    if (!access.deviceBound) return c.json({ error: 'device_proof_required' }, 401);
    if (await overLimit(c.env.CHAT_RL, `job-area:${account.toLowerCase()}`)) return c.json({ error: 'rate_limited' }, 429);
    if (agentId !== null) {
      const brief = await loadAgentBrief(c.env, (deps.agentPorts ?? envAgentPorts)(c.env), account, agentId);
      if (typeof brief === 'string') return c.json({ error: 'bot_unavailable' }, 404);
    }
    const header = c.req.header('x-cofferdam-hiring');
    const previous = parseAreaReference(header);
    if (header !== undefined && (!previous || host === 'live')) return c.json({ error: 'bad_reference' }, 400);
    const conversation = previous?.conversation ?? crypto.randomUUID();
    const selection = crypto.randomUUID();
    const expiresAt = deps.now() + HIRING_AREA_TTL;
    const record: HiringArea = { owner: { account, agentId, host }, conversation, selection, area, expiresAt };
    try {
      const saved = await hiringAreaObject(c.env, conversation)?.issue(record, previous?.selection ?? null);
      if (!saved) return c.json({ error: 'stale_selection' }, 409);
    } catch {
      return c.json({ error: 'selection_unavailable' }, 503);
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ conversation, selection, agentId, host, expiresAt });
  });

  routes.get('/usage', async (c) => {
    const raw = c.req.query('account') ?? '';
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
      return c.json({ ok: false, error: 'bad_request', message: 'account must be a 0x address' }, 400);
    }
    if (await overIpCeiling(c)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'too many requests from this network; retry shortly' }, 429);
    }
    const account = getAddress(raw);
    const access = await gate(c, account);
    if (!('deviceBound' in access)) return access;
    // Its own key on the chat bucket, so reading the meter never spends a turn.
    if (await overLimit(c.env.CHAT_RL, `chat-usage:${account.toLowerCase()}`)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'slow down a little; retry shortly' }, 429);
    }
    const store = usageStore(c.env);
    if (!store) return c.json({ ok: false, error: 'usage_store_unprovisioned' }, 503);
    const now = deps.now();
    const month = monthOf(now);
    const usage = await store.read(account, month);
    const cap = await accountCapMicro(c.env, account);
    return c.json({
      ok: true,
      month,
      turns: usage?.turns ?? 0,
      tokensIn: usage?.tokensIn ?? 0,
      tokensOut: usage?.tokensOut ?? 0,
      estimatedUsd: (usage?.estimatedMicroUsd ?? 0) / 1_000_000,
      // Most-used first, as the store keeps them; the router is not an entry.
      models: (usage?.models ?? []).map((m) => ({
        model: m.model,
        turns: m.turns,
        tokensIn: m.tokensIn,
        tokensOut: m.tokensOut,
        estimatedUsd: m.estimatedMicroUsd / 1_000_000,
      })),
      cap: cap == null ? null : capEstimate(cap, usage, now),
    });
  });

  routes.post('/', async (c) => {
    // The address first, so one network cannot spend the brake everybody near shares.
    if (await overIpCeiling(c)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'too many requests from this network; retry shortly' }, 429);
    }
    if (await overLimit(c.env.CHAT_GLOBAL_RL, GLOBAL_KEY)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'the assistant is busy; retry shortly' }, 429);
    }
    let parsed;
    try {
      parsed = parseChatRequest(await c.req.json());
    } catch (err) {
      const message = err instanceof ChatRequestError ? err.message : 'invalid JSON body';
      return c.json({ ok: false, error: 'bad_request', message }, 400);
    }
    const account = getAddress(parsed.account);

    const access = await gate(c, account);
    if (!('deviceBound' in access)) return access;
    if (await overLimit(c.env.CHAT_RL, `chat:${account.toLowerCase()}`)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'slow down a little; retry shortly' }, 429);
    }

    // The global brake and the fair-use cap, before any model call. Each is
    // read only when set; an unreadable meter lets the turn through rather
    // than lock everyone out.
    const store = usageStore(c.env);
    const cap = await accountCapMicro(c.env, account);
    const budget = parseUsdMicro(c.env.AI_MONTHLY_BUDGET_USD);
    if (store && (cap != null || budget != null)) {
      const now = deps.now();
      const month = monthOf(now);
      const quiet = <T>(p: Promise<T>, fallback: T) =>
        p.catch((err) => {
          log({ event: 'chat_usage_read_failed', reason: err instanceof Error ? err.message : String(err) });
          return fallback;
        });
      const [spent, used] = await Promise.all([
        budget != null ? quiet(spentThisMonth(store, month, now), 0) : 0,
        cap != null ? quiet(store.read(account, month).then((u) => u?.estimatedMicroUsd ?? 0), 0) : 0,
      ]);
      const resetsAt = monthResetsAt(now);
      const retryAfter = String(Math.max(1, Math.ceil((resetsAt.getTime() - now) / 1000)));
      if (budget != null && spent >= budget) {
        log({ event: 'chat_budget_reached', month, spent_micro_usd: spent, budget_micro_usd: budget });
        c.header('retry-after', retryAfter);
        return c.json({ ok: false, error: 'ai_budget_reached', resetsAt: resetsAt.toISOString() }, 503);
      }
      if (cap != null && used >= cap) {
        c.header('retry-after', retryAfter);
        return c.json({ ok: false, error: 'fair_use_cap', resetsAt: resetsAt.toISOString() }, 429);
      }
    }

    const inference = deps.inference(c.env);
    if (!inference) return c.json({ ok: false, error: 'ai_unprovisioned' }, 503);

    // A bot's thread: its brief, or the refusal, before any model call.
    let brief: string | null = null;
    if (parsed.agentId) {
      const loaded = await loadAgentBrief(c.env, (deps.agentPorts ?? envAgentPorts)(c.env), account, parsed.agentId);
      if (typeof loaded === 'string') {
        const r = BRIEF_REFUSAL[loaded];
        return c.json({ ok: false, error: r.error }, r.status);
      }
      brief = loaded.brief;
    }

    // The owner is the account's root, as the meter keys it (the gate already refused a moved account).
    let tools: ChatToolStep | undefined;
    let web: ChatWebStep | undefined;
    if (chatToolsOn(c.env) || chatWebOn(c.env)) {
      const root = (await accountRootOf(c.env, account)).toLowerCase();
      await primeDevPro(c.env);
      const waitUntil = (p: Promise<unknown>) => background(c, p);
      const toolDeps = deps.toolDeps ? deps.toolDeps(c.env, waitUntil) : defaultToolDeps(waitUntil);
      const owner: ToolOwner = {
        root,
        zone: parsed.zone,
        locale: parsed.locale,
        ...(parsed.extraAccounts.length ? { extraAccounts: parsed.extraAccounts } : {}),
      };
      if (chatToolsOn(c.env)) tools = chatToolStep(c.env, toolDeps, owner, () => deps.now());
      if (chatWebOn(c.env)) {
        const ports = (deps.agentPorts ?? envAgentPorts)(c.env);
        const browse =
          flagOn(c.env.COMPUTER_USE) && planFor(root, c.env.DEV_PRO_ROOTS).computerUse
            ? (task: string) => startChatBrowse(c.env, ports, root, parsed.agentId, task, log)
            : null;
        web = chatWebStep(c.env, toolDeps, owner, () => deps.now(), browse);
      }
    }

    const hiringHeader = c.req.header('x-cofferdam-hiring');
    const hiringOwner = { account, agentId: parsed.agentId, host: 'typed' as const };
    const area = access.deviceBound ? await readHiringArea(c.env, hiringOwner, hiringHeader) : null;
    const outsideHost = c.env.CHAT_ONE_MODEL === 'on' ? outsideHostOf(c.env) : null;
    const stream = (c.env.CHAT_ONE_MODEL === 'on' ? runTurn : runChat)({
      prepareHiring: area && installedHiringPlanner() ? async ({ job, language }) => {
        try {
          const root = (await accountRootOf(c.env, account)).toLowerCase();
          const waitUntil = (p: Promise<unknown>) => background(c, p);
          const toolDeps = deps.toolDeps ? deps.toolDeps(c.env, waitUntil) : defaultToolDeps(waitUntil);
          const host = issuedHiringHost(c.env, area, root, toolDeps, () => deps.now());
          return await host?.revise(typedHiringWords(parsed.messages, job), language) ?? null;
        } catch {
          return null;
        }
      } : undefined,
      hiring: access.deviceBound
        ? (area ? deps.hiringFromArea?.(area) : hiringReader(deps.hiring, hiringHeader, hiringOwner))
        : undefined,
      inference,
      messages: parsed.messages,
      early: c.env.CHAT_EARLY_ANSWER !== 'off',
      tier: parsed.tier,
      highFloor: parseFloor(c.env.CHAT_THINKING_HIGH_FLOOR),
      hireFloor: parseFloor(c.env.CHAT_HIRE_FLOOR),
      log,
      fallbackLanguage: headerLanguage(c.req.header('accept-language')),
      profile: parsed.profile,
      outside: parsed.outside,
      language: parsed.language,
      context: parsed.context,
      coins: parsed.coins,
      region: parsed.region,
      tools,
      web,
      brief,
      onTurn: store
        ? (usage) => {
            const at = deps.now();
            const month = monthOf(at);
            const delta = usageDelta(usage, at, log);
            background(c, Promise.all([store.record(account, month, delta), store.recordGlobal(month, delta)]));
          }
        : undefined,
    });
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
        ...(outsideHost ? { [CHAT_HOST_HEADER]: outsideHost } : {}),
      },
    });
  });

  return routes;
}

export const chatRoutes = createChatRoutes();
