// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `/v1/agents`: a person's agents (workspace decision 0133 rules 5 to 7; one Durable Object per agent, as Coworkers
 * keeps its bots). A 404 unless `AGENTS_ENABLED` is exactly `"true"` (`"false"` in `wrangler.jsonc`).
 *
 *   GET    /v1/agents/templates?lang=en|pt|es     the templates (`templates.ts`), Coffy first; no session, no account
 *   GET    /v1/agents?account=0x…                 the agents (each with its `template`), the plan's caps and `coffy`
 *                                                 (and `features` while COMPUTER_USE or X402_PAYMENTS is "on", `featuresOf`)
 *   POST   /v1/agents                             { account, template?, name?, instruction?, routine?, push?, locale?, zone? }
 *   GET    /v1/agents/:id?account=0x…
 *   PATCH  /v1/agents/:id                         { account, name?, instruction?, routine?, push?, locale?, zone? }
 *   DELETE /v1/agents?account=0x…                 every agent of the account (Forget this account)
 *   DELETE /v1/agents/:id?account=0x…
 *   POST   /v1/agents/:id/run                     { account }: one run now, answered as its `agent_run` card
 *   GET    /v1/agents/:id/results?account=0x…     the last 20 cards, newest first
 *   POST   /v1/agents/:id/stop                    { account }: stop the running run (`cancelled`), closing its browser
 *
 * Computer use (workspace decision 0136 C2.4, proposed): only while `COMPUTER_USE` is exactly "on", `/stop` exists and
 * `PATCH` accepts `computerUse: { on, routines }`, read strictly and then ignored: the per-bot opt-in (C3.1, C2.6) is
 * retired (the founder, 2026-12-15; every run may browse while the flag and the plan allow), and the key stays only so
 * older apps that still send it are not refused. The agent view no longer carries it. With the flag off `computerUse`
 * is an unknown key (`400`) and `/stop` a `404`, as before.
 *
 * x402 payments (workspace decision 0136 rules 2 to 6 and C6, proposed; build step 7). Every route below answers
 * `404 not_found` unless `X402_PAYMENTS` is exactly "on", before the body is read, and otherwise passes the same gate
 * and the agent's ownership check (`404 not_found` for an agent the account's root does not hold). Amounts are decimal
 * strings of USDC (at most six decimals, as the cards carry them). `:ref` is the ask's opaque ref from the run card's
 * ask (`asks[].ref`, 8 to 64 of `[A-Za-z0-9_-]`, else `400 bad_ref`); a ref lives in its bot's object only, so another
 * bot's ref is `404 ref_unknown`.
 *
 *   GET   /v1/agents/:id/payments?account=0x…
 *         → { ok, limits, payments: [{ ref, state, card }] }   newest 20; `card` an `x402_payment@1` while open, an
 *           `x402_receipt@1` once signed, null once declined or expired; `state` shown|quoted|signed|settled|expired|declined
 *         `limits` = { daily, weekly, left: { today, week }, account: { daily, weekly, left: { today, week } } | null }
 *   PATCH /v1/agents/:id/payments/limits        { account, daily, weekly }   the bot's limits (rule 3; 10 and 50 by
 *         default), 0 to 1000, daily ≤ weekly (`400 bad_limits`) → { ok, limits }
 *   GET   /v1/agents/:id/payments/:ref?account=0x…
 *         → { ok, state, card, resumable }   `card` null once declined or expired, and for a signed ask whose paid
 *           retry the merchant refused or failed, until the watcher settles or expires it
 *   POST  /v1/agents/:id/payments/:ref/quote    { account }   the re-quote when the person taps Pay (C6.4): the plane
 *         fetches the resource again (https, the host checks, no redirect) and runs the policy and the holds again
 *         → { ok, card, changed, paymentRequired, accepted, resource }
 *           `changed`: amount, payee or network differ from the card shown, show `card` again before signing;
 *           `paymentRequired`: the merchant's `PAYMENT-REQUIRED` value as fetched now (for the phone's own policy,
 *           cofferdam-app `src/lib/x402/requirements.ts`); `accepted`: the one requirement quoted, which the phone signs
 *           (`authorization.ts`, `sign.ts`) and echoes unchanged as the payload's `accepted` (`payload.ts`)
 *   POST  /v1/agents/:id/payments/:ref          { account, paymentSignature }   `paymentSignature` is
 *         `encodePaymentSignatureHeader(buildPaymentPayload(…))`, from the session's own account, for the quote just
 *         answered; the plane checks it against the quote, marks the ref used and retries the resource with it unchanged
 *         → { ok, receipt, resumable, status, resume? }   `receipt` an `x402_receipt@1` (`state: 'reported'` until the
 *           authorization is seen used on Base); `resume` = { ran, card? , reason? }, the `resume` run's `agent_run` card
 *   POST  /v1/agents/:id/payments/:ref/decline  { account }   releases the hold → { ok }
 *   POST  /v1/agents/:id/payments/:ref/resume   { account }   runs the `resume` run again → { ok, ran, card?, reason? }
 *
 * Errors: `404 ref_unknown`, `409 ref_used | declined | not_quoted | host_changed | not_402`, `410 ref_expired`,
 * `422 policy_refused | over_limit | over_account_limit | payment_mismatch` (with `reason`), `502 quote_refused |
 * payment_refused | merchant_failed`, `503 x402_unavailable`. The quote's answer carries the merchant's payee address
 * (`accepted.payTo`, and inside the raw `paymentRequired`), which the phone needs to sign; no card does. The paying
 * address, the nonce and the signature never come back from these routes, and no log line carries them, the payee, the
 * host or the amount.
 *
 * `routine` is `{ cron, zone, enabled }` or null; `push` is the phone's sealed push address (decision 0131) or null.
 * `template` is a template id: the name and instruction come from it, in the language of `locale`, unless the body
 * gives its own. `locale` (BCP 47) and `zone` (IANA) are the person's, kept with the agent sealed (null forgets one),
 * so a run's "today" and "this week" are theirs.
 *
 * Coffy is the agent made from template `coffy` (decision 0135): each agent answers the template it came from (a
 * fixed id, never the person's; null without one), and the list answers `coffy`: `present` (one exists), `dismissed`
 * (one was made and the person deleted it, `DELETE /v1/agents/:id`) or `absent`. The app makes Coffy only on `absent`.
 * Forget (`DELETE /v1/agents`) clears the dismissal. One Coffy per account: `POST` with template `coffy` while one is
 * present makes none and answers that Coffy (`200`, `existing: true`; `409 coffy_pending` while its first create runs).
 *
 * The gate is the chat's: `CHAT_IP_RL` first, then a fast `csa1:` session pinned to the account (a v2 token with its
 * `DPoP` proof, or a v1 bearer token while those last), an active High on the account, remembered five minutes
 * (`authorityMemo`), the account's root (decision 0114; a moved account answers `409 account_moved`), then `CHAT_RL`
 * on `agents:<account>`. Development never admits a request without a token: these routes keep state per account.
 * Then: `503 agents_unprovisioned` without both objects bound, `503 agent_key_unprovisioned` without `AGENT_KEY`.
 *
 * Every request is read strictly (no unknown key; a name of at most 60 characters, an instruction of at most 2,000,
 * neither carrying an address-like identifier). The plan's caps answer `403 agent_limit`, `403 routine_limit` and a
 * routine's `400 too_frequent` or `400 over_plan`; a run's meter `429 fair_use_cap` (the plan's monthly allowance,
 * `plans.ts` `monthlyCapMicro`) or `503 ai_budget_reached`.
 *
 * Routines are a paid feature; Free has a routine trial (`plans.ts` `ROUTINE_TRIAL_RUNS` runs within `ROUTINE_TRIAL_MS`,
 * the founder, 2026-12-15). On Free, `POST` with `routine.enabled` and any `PATCH` whose routine is enabled start the
 * trial the first time and, once it is over, answer `403 { ok: false, error: 'routine_trial_over' }` and enable nothing
 * (a `POST` then makes no agent). Each routine run the alarm makes takes one trial run; Run now never does. When the
 * trial is over the alarm switches the routine off (`agent_routine_off`, reason `trial_over`, no card). The list's
 * `plan` answers `{ id, maxAgents, maxRoutines, maxRunsPerDay, monthlyUsd, routineTrial }`: `monthlyUsd` the account's
 * monthly AI allowance in dollars (Free's `CHAT_MONTHLY_USD_CAP`, null when unset; Pro 2, Max 8, Ultra 30) and
 * `routineTrial` null on a paid plan, else `{ runsLeft, endsAt, over }` (`endsAt` epoch ms, null before it starts).
 * No log line carries a name, an instruction, a result or the account.
 */

import { Hono, type Context } from 'hono';
import { getAddress } from 'viem';

import type { Env } from '../env.js';
import { accountRootOf, rootRefusal } from '../services/accountSuccession.js';
import { checkOnChainAuthority, type AuthorityCheck } from '../services/authorityCheck.js';
import { TIER } from '../services/ceremony.js';
import { createAuthorityMemo, type AuthorityMemo } from '../services/chat/authorityMemo.js';
import type { AgentPlace, AgentResult, AgentView, CoreError, CreateInput, StartTaskResult, UpdateInput } from '../services/agents/core.js';
import { COFFY_TEMPLATE } from '../services/agents/store.js';
import type { AgentRunCard, RunTrigger } from '../services/agents/card.js';
import type { MeterRefusal } from '../services/agents/meter.js';
import { monthlyCapMicro, planFor, primeDevPro, type AgentPlan } from '../services/agents/plans.js';
import { checkRoutine, RoutineError, type Routine } from '../services/agents/routine.js';
import { INSTRUCTION_MAX_CHARS, NAME_MAX_CHARS } from '../services/agents/run.js';
import { agentKey } from '../services/agents/seal.js';
import type { CoffyState, HubAddResult, HubAgent, RoutineTrialView } from '../services/agents/store.js';
import { agentTemplate, agentTemplates, isTemplateId, templateLang } from '../services/agents/templates.js';
import { isSealedAddress } from '../services/notify.js';
import { envReplayStore, type ReplayStore } from '../services/popReplayStore.js';
import type { PasskeySession } from '../services/sessionAttestation.js';
import { checkSession, isRefusal } from '../services/sessionGate.js';
import { findIdentifier } from '../tools/identifiers.js';
import { flagOn } from '../services/browse/contract.js';
import type { ComputerUseOptIn } from '../services/agents/core.js';
import type { Limits } from '../services/x402/ledger.js';
import { PAYMENT_REF, type LimitsView, type PaymentError, type PaymentView, type QuoteAnswer } from '../services/x402/payments.js';
import { usdcBaseUnits } from '../services/x402/policy.js';

type C = Context<{ Bindings: Env }>;

/**
 * What the app may show of decision 0136 (build step 8): `features: { computerUse, x402 }` on `GET /v1/agents` and
 * `GET /v1/agents/:id`, only while at least one of `COMPUTER_USE` and `X402_PAYMENTS` is exactly "on". With both off
 * the answers carry no `features` key, as before, and the app shows none of it.
 */
export function featuresOf(env: Pick<Env, 'COMPUTER_USE' | 'X402_PAYMENTS'>): { features?: { computerUse: boolean; x402: boolean } } {
  const computerUse = flagOn(env.COMPUTER_USE);
  const x402 = flagOn(env.X402_PAYMENTS);
  return computerUse || x402 ? { features: { computerUse, x402 } } : {};
}

/** The account's hub, as the routes call it. */
export interface HubPort {
  list(): Promise<HubAgent[]>;
  /** Template `coffy` while one is present: adds nothing and answers the present Coffy's id. */
  add(id: string, now: number, max: number, template?: string | null): Promise<HubAddResult>;
  has(id: string): Promise<boolean>;
  /** `dismiss`: the person's delete, which records a deleted Coffy; a rollback or Forget passes nothing. */
  remove(id: string, dismiss?: boolean): Promise<boolean>;
  coffy(): Promise<CoffyState>;
  clearCoffy(): Promise<void>;
  setRoutine(id: string, on: boolean, max: number): Promise<'ok' | 'routine_limit' | 'not_found'>;
  /** Free's routine trial (`plans.ts`): starts it the first time; `over` refuses the enable. */
  trialStart(now: number): Promise<'ok' | 'over'>;
  trial(now: number): Promise<RoutineTrialView>;
}

/** One agent's object, as the routes call it. */
export interface AgentPort {
  create(input: CreateInput): Promise<AgentView | CoreError>;
  get(): Promise<AgentView | CoreError>;
  update(patch: UpdateInput): Promise<AgentView | CoreError>;
  remove(): Promise<boolean>;
  results(limit?: number): Promise<AgentResult[] | CoreError>;
  run(trigger: RunTrigger): Promise<{ ok: true; card: AgentRunCard } | { ok: false; refusal: MeterRefusal } | CoreError>;
  /** The app's stop (decision 0136 C2.4); absent on an object that predates it. */
  stop?(): Promise<'stopped' | 'idle'>;
  /** A browsing task from the chat (the founder, 2026-12-15; `routes/chat.ts`): accepted at once, run by the object's alarm. */
  startTask?(task: string): Promise<StartTaskResult>;
  // x402 (decision 0136 C6): each answers 'not_found' while `X402_PAYMENTS` is off in the object.
  paymentList?(): Promise<{ limits: LimitsView; payments: unknown[] } | 'not_found'>;
  paymentLimits?(set?: Limits): Promise<LimitsView | 'bad_limits' | 'not_found'>;
  paymentCard?(ref: string): Promise<PaymentView | PaymentError | 'not_found'>;
  paymentQuote?(ref: string): Promise<QuoteAnswer | PaymentError | 'not_found'>;
  paymentPay?(ref: string, account: string, paymentSignature: string): Promise<unknown>;
  paymentDecline?(ref: string): Promise<true | PaymentError | 'not_found'>;
  paymentResume?(ref: string): Promise<unknown>;
}

export interface AgentPorts {
  hub(root: string): HubPort;
  agent(root: string, id: string): AgentPort;
}

export interface AgentRouteDeps {
  attestationMaxAgeMs: number;
  now(): number;
  authorityCheck(env: Env, att: PasskeySession): Promise<AuthorityCheck>;
  authorityMemo: AuthorityMemo;
  /** The objects, or null when either namespace is unbound (default: from the env). */
  ports?(env: Env): AgentPorts | null;
  /** The account's root (default: the succession store). */
  rootOf?(env: Env, account: string): Promise<string>;
  replayStore?(env: Env): ReplayStore | null;
}

export function envAgentPorts(env: Env): AgentPorts | null {
  const hubs = env.AGENT_HUB_DO;
  const agents = env.AGENT_DO;
  if (!hubs || !agents) return null;
  return {
    hub: (root) => hubs.getByName(root) as unknown as HubPort,
    agent: (root, id) => agents.getByName(`${root}:${id}`) as unknown as AgentPort,
  };
}

export const defaultAgentRouteDeps: AgentRouteDeps = {
  attestationMaxAgeMs: 60 * 60 * 1000,
  now: () => Date.now(),
  authorityCheck: (env, att) => checkOnChainAuthority(att, env),
  authorityMemo: createAuthorityMemo(),
  ports: envAgentPorts,
};

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify(fields));
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const AGENT_ID = /^[a-f0-9]{20}$/;
// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

class BadRequest extends Error {
  constructor(
    message: string,
    readonly error: string = 'bad_request',
  ) {
    super(message);
  }
}

async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    return !(await rl.limit({ key })).success;
  } catch {
    return false;
  }
}

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== 'string') throw new BadRequest(`${field} must be a string`);
  const t = v.trim();
  if (!t || t.length > max) throw new BadRequest(`${field} must be 1 to ${max} characters`);
  if (CONTROL.test(t)) throw new BadRequest(`${field} has control characters`);
  if (findIdentifier(t)) throw new BadRequest(`${field} must not carry an address or another long identifier`, 'identifier_in_input');
  return t;
}

function routineInput(v: unknown, plan: AgentPlan, now: number): Routine | null {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new BadRequest('routine must be an object or null');
  const r = v as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!['cron', 'zone', 'enabled'].includes(k)) throw new BadRequest(`unknown key routine.${k}`);
  if (typeof r.cron !== 'string' || typeof r.zone !== 'string' || typeof r.enabled !== 'boolean') {
    throw new BadRequest('routine needs cron, zone and enabled');
  }
  try {
    return checkRoutine({ cron: r.cron, zone: r.zone, enabled: r.enabled }, { maxRunsPerDay: plan.maxRunsPerDay }, now);
  } catch (err) {
    if (err instanceof RoutineError) throw new BadRequest(err.message, err.code);
    throw err;
  }
}

function pushInput(v: unknown): string | null {
  if (v === null) return null;
  if (!isSealedAddress(v)) throw new BadRequest('push must be a sealed push address or null');
  return v;
}

const LOCALE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

function localeInput(v: unknown): string | null {
  if (v === null) return null;
  if (typeof v !== 'string' || v.length > 35 || !LOCALE.test(v)) throw new BadRequest('locale must be a BCP 47 tag or null');
  return v;
}

function zoneInput(v: unknown): string | null {
  if (v === null) return null;
  if (typeof v !== 'string' || !v || v.length > 64) throw new BadRequest('zone must be an IANA time zone or null');
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: v }).resolvedOptions().timeZone;
  } catch {
    throw new BadRequest('zone must be an IANA time zone or null');
  }
}

/** The body's place over the one kept (`kept` is the agent's, for a PATCH that names one of the two). */
function placeInput(b: Record<string, unknown>, kept: AgentPlace | null): AgentPlace | undefined {
  if (b.locale === undefined && b.zone === undefined) return undefined;
  return {
    locale: b.locale === undefined ? (kept?.locale ?? null) : localeInput(b.locale),
    zone: b.zone === undefined ? (kept?.zone ?? null) : zoneInput(b.zone),
  };
}

/** The retired opt-in as an older app sends it: validated, so a malformed body is still a `400`, then dropped. */
function computerUseInput(v: unknown): ComputerUseOptIn {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new BadRequest('computerUse must be an object');
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'on' && k !== 'routines') throw new BadRequest(`unknown key computerUse.${k}`);
  if (typeof o.on !== 'boolean' || (o.routines !== undefined && typeof o.routines !== 'boolean')) throw new BadRequest('computerUse needs on, and routines as a boolean');
  return { on: o.on, routines: o.on && o.routines === true };
}

function strictKeys(b: Record<string, unknown>, allowed: string[]): void {
  for (const k of Object.keys(b)) if (!allowed.includes(k)) throw new BadRequest(`unknown key ${k}`);
}

async function jsonBody(c: C): Promise<Record<string, unknown>> {
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > 16_384) throw new BadRequest('the body is too large');
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new BadRequest('invalid JSON body');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequest('the body must be an object');
  return raw as Record<string, unknown>;
}

const CORE_STATUS: Record<CoreError, { status: 404 | 409 | 503; error: string }> = {
  not_found: { status: 404, error: 'not_found' },
  agent_key_unprovisioned: { status: 503, error: 'agent_key_unprovisioned' },
  unreadable: { status: 409, error: 'agent_unreadable' },
  busy: { status: 409, error: 'agent_busy' },
};

const isCoreError = (v: unknown): v is CoreError => typeof v === 'string';

/**
 * The list's `plan`: the caps, `monthlyUsd` (the account's monthly AI allowance in dollars, `monthlyCapMicro`; Free's
 * `CHAT_MONTHLY_USD_CAP`, null when unset) and `routineTrial` (null on a paid plan; on Free the runs left, when it ends,
 * null before it starts, and whether it is over).
 */
function planView(env: Env, root: string, plan: AgentPlan, routineTrial: RoutineTrialView | null) {
  const cap = monthlyCapMicro(env, root);
  return {
    id: plan.id,
    maxAgents: plan.maxAgents,
    maxRoutines: plan.maxRoutines,
    maxRunsPerDay: plan.maxRunsPerDay,
    monthlyUsd: cap == null ? null : cap / 1_000_000,
    routineTrial,
  };
}

const TRIAL_OVER = { ok: false, error: 'routine_trial_over' } as const;

export function createAgentRoutes(deps: AgentRouteDeps = defaultAgentRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();
  const portsOf = (env: Env) => (deps.ports ?? envAgentPorts)(env);
  const rootOf = (env: Env, account: string) => (deps.rootOf ?? accountRootOf)(env, account);

  async function authority(env: Env, att: PasskeySession): Promise<AuthorityCheck> {
    const remembered = await deps.authorityMemo.get(att);
    if (remembered) return remembered;
    const check = await deps.authorityCheck(env, att);
    if (check.status === 'active' && check.tier === TIER.High) await deps.authorityMemo.put(att, check);
    return check;
  }

  /** The gate: the answer to send, or the account's root and its ports. */
  async function gate(c: C, raw: unknown): Promise<Response | { root: string; ports: AgentPorts; plan: AgentPlan }> {
    if (typeof raw !== 'string' || !ADDRESS.test(raw)) return c.json({ ok: false, error: 'bad_request', message: 'account must be a 0x address' }, 400);
    const ip = c.req.header('cf-connecting-ip');
    if (ip && (await overLimit(c.env.CHAT_IP_RL, `agents-ip:${ip}`))) {
      return c.json({ ok: false, error: 'rate_limited', message: 'too many requests from this network; retry shortly' }, 429);
    }
    const account = getAddress(raw);
    const result = await checkSession(
      { env: c.env, authorization: c.req.header('authorization'), proof: c.req.header('dpop'), method: c.req.method, url: c.req.url },
      { account, requiredTier: 'fast', v1MaxAgeMs: deps.attestationMaxAgeMs, now: deps.now(), replay: (deps.replayStore ?? envReplayStore)(c.env) },
    );
    if (isRefusal(result)) return c.json(result.body, result.status);
    const check = await authority(c.env, result.session);
    if (check.status === 'check_failed') return c.json({ ok: false, error: 'authority_check_unavailable', message: check.message }, 503);
    if (check.status !== 'active' || check.tier !== TIER.High) {
      return c.json({ ok: false, error: 'attestation_rejected', message: `the token's key is not an active High authority on ${account}` }, 401);
    }
    const moved = await rootRefusal(c.env, account);
    if (moved) return c.json(moved.body, moved.status);
    // Reads (an agent, its results, the list, the plan) are polled while a run is in flight and by several screens at
    // once, so they take a roomier bucket of their own (120 a minute, on the per-IP limiter's namespace keyed by the
    // account); writes and runs keep the chat's 20 (2026-12-16: the founder's Bot settings read 429 while polling).
    const read = c.req.method === 'GET';
    if (await overLimit(read ? c.env.CHAT_IP_RL : c.env.CHAT_RL, `${read ? 'agents-read' : 'agents'}:${account.toLowerCase()}`)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'slow down a little; retry shortly' }, 429);
    }
    const ports = portsOf(c.env);
    if (!ports) return c.json({ ok: false, error: 'agents_unprovisioned' }, 503);
    if (!agentKey(c.env.AGENT_KEY)) return c.json({ ok: false, error: 'agent_key_unprovisioned' }, 503);
    let root: string;
    try {
      root = (await rootOf(c.env, account)).toLowerCase();
    } catch {
      return c.json({ ok: false, error: 'succession_unavailable' }, 503);
    }
    await primeDevPro(c.env);
    return { root, ports, plan: planFor(root, c.env.DEV_PRO_ROOTS) };
  }

  const fail = (c: C, err: unknown) => {
    if (err instanceof BadRequest) return c.json({ ok: false, error: err.error, message: err.message }, 400);
    throw err;
  };
  const coreFail = (c: C, e: CoreError) => c.json({ ok: false, error: CORE_STATUS[e].error }, CORE_STATUS[e].status);

  // Off unless switched on: the whole family answers as a route that does not exist.
  routes.use('*', async (c, next) => {
    if (c.env.AGENTS_ENABLED !== 'true') return c.json({ ok: false, error: 'not_found' }, 404);
    await next();
    return undefined;
  });

  // Fixed strings, no person's data: no session, so the app can show them before an agent exists.
  routes.get('/templates', async (c) => {
    const ip = c.req.header('cf-connecting-ip');
    if (ip && (await overLimit(c.env.CHAT_IP_RL, `agents-ip:${ip}`))) {
      return c.json({ ok: false, error: 'rate_limited', message: 'too many requests from this network; retry shortly' }, 429);
    }
    c.header('cache-control', 'public, max-age=300');
    return c.json({ ok: true, templates: agentTemplates(templateLang(c.req.query('lang'))) });
  });

  routes.get('/', async (c) => {
    const g = await gate(c, c.req.query('account'));
    if (g instanceof Response) return g;
    const hub = g.ports.hub(g.root);
    const list = await hub.list();
    const agents = [];
    for (const a of list) {
      const view = await g.ports.agent(g.root, a.id).get();
      if (isCoreError(view)) {
        if (view === 'not_found') continue;
        agents.push({ id: a.id, template: a.template, error: CORE_STATUS[view].error });
      } else {
        agents.push(view);
      }
    }
    const coffy = await hub.coffy();
    const trial = g.plan.routineTrial ? await hub.trial(deps.now()) : null;
    return c.json({ ok: true, agents, plan: planView(c.env, g.root, g.plan, trial), coffy, ...featuresOf(c.env) });
  });

  routes.post('/', async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await jsonBody(c);
    } catch (err) {
      return fail(c, err);
    }
    const g = await gate(c, body.account);
    if (g instanceof Response) return g;
    let input: { name: string; instruction: string; routine: Routine | null; push: string | null; place: AgentPlace | null };
    let template: string | null = null;
    try {
      strictKeys(body, ['account', 'template', 'name', 'instruction', 'routine', 'push', 'locale', 'zone']);
      const place = placeInput(body, null) ?? null;
      if (body.template !== undefined) {
        if (!isTemplateId(body.template)) throw new BadRequest('template must be a template id', 'unknown_template');
        template = body.template;
      }
      const from = template && isTemplateId(template) ? agentTemplate(template, templateLang(place?.locale)) : null;
      if (!from && (body.name === undefined || body.instruction === undefined)) throw new BadRequest('name and instruction are required without a template');
      input = {
        name: text(body.name ?? from?.title, 'name', NAME_MAX_CHARS),
        instruction: text(body.instruction ?? from?.instruction, 'instruction', INSTRUCTION_MAX_CHARS),
        routine: body.routine === undefined ? null : routineInput(body.routine, g.plan, deps.now()),
        push: body.push === undefined ? null : pushInput(body.push),
        place,
      };
    } catch (err) {
      return fail(c, err);
    }
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
    const hub = g.ports.hub(g.root);
    const added = await hub.add(id, deps.now(), g.plan.maxAgents, template);
    if (added === 'agent_limit') {
      return c.json({ ok: false, error: 'agent_limit', limit: g.plan.maxAgents }, 403);
    }
    if (typeof added === 'object') {
      // One Coffy per account (decision 0135): a second phone, or a retry, gets the Coffy already made, as it is. Its
      // object may not be written yet while the first phone's create is in flight; the app tries again later.
      const view = await g.ports.agent(g.root, added.existing).get();
      if (isCoreError(view)) return c.json({ ok: false, error: 'coffy_pending' }, 409);
      return c.json({ ok: true, agent: view, existing: true }, 200);
    }
    // Free's routine trial (plans.ts): enabling a routine starts it, and once it is over enables nothing.
    if (input.routine?.enabled && g.plan.routineTrial && (await hub.trialStart(deps.now())) === 'over') {
      await hub.remove(id);
      return c.json(TRIAL_OVER, 403);
    }
    if (input.routine?.enabled && (await hub.setRoutine(id, true, g.plan.maxRoutines)) !== 'ok') {
      await hub.remove(id);
      return c.json({ ok: false, error: 'routine_limit', limit: g.plan.maxRoutines }, 403);
    }
    const view = await g.ports.agent(g.root, id).create({ id, owner: g.root, stepCap: g.plan.stepCap, template, ...input });
    if (isCoreError(view)) {
      await hub.remove(id);
      return coreFail(c, view);
    }
    log({ event: 'agent_created', routine: Boolean(input.routine?.enabled), ...(template ? { template } : {}) });
    return c.json({ ok: true, agent: view }, 201);
  });

  /** The path's agent, when the root's hub lists it. */
  async function owned(c: C, g: { root: string; ports: AgentPorts }): Promise<AgentPort | Response> {
    const id = c.req.param('id') ?? '';
    if (!AGENT_ID.test(id) || !(await g.ports.hub(g.root).has(id))) return c.json({ ok: false, error: 'not_found' }, 404);
    return g.ports.agent(g.root, id);
  }

  routes.get('/:id', async (c) => {
    const g = await gate(c, c.req.query('account'));
    if (g instanceof Response) return g;
    const agent = await owned(c, g);
    if (agent instanceof Response) return agent;
    const view = await agent.get();
    return isCoreError(view) ? coreFail(c, view) : c.json({ ok: true, agent: view, ...featuresOf(c.env) });
  });

  routes.patch('/:id', async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await jsonBody(c);
    } catch (err) {
      return fail(c, err);
    }
    const g = await gate(c, body.account);
    if (g instanceof Response) return g;
    const agent = await owned(c, g);
    if (agent instanceof Response) return agent;
    const patch: UpdateInput = {};
    try {
      // The retired opt-in is a key only while computer use is on (decision 0136 C8): off, it is unknown, as before; on,
      // it is read and ignored (the founder, 2026-12-15: no per-bot setting).
      const computerUse = flagOn(c.env.COMPUTER_USE);
      strictKeys(body, ['account', 'name', 'instruction', 'routine', 'push', 'locale', 'zone', ...(computerUse ? ['computerUse'] : [])]);
      if (computerUse && body.computerUse !== undefined) computerUseInput(body.computerUse);
      if (body.name !== undefined) patch.name = text(body.name, 'name', NAME_MAX_CHARS);
      if (body.instruction !== undefined) patch.instruction = text(body.instruction, 'instruction', INSTRUCTION_MAX_CHARS);
      if (body.routine !== undefined) patch.routine = routineInput(body.routine, g.plan, deps.now());
      if (body.push !== undefined) patch.push = pushInput(body.push);
      // Validate before any read, so a bad value never costs the agent's object a call.
      if (body.locale !== undefined) localeInput(body.locale);
      if (body.zone !== undefined) zoneInput(body.zone);
    } catch (err) {
      return fail(c, err);
    }
    if (body.locale !== undefined || body.zone !== undefined) {
      // Only one of the two named: keep the other as the agent has it.
      const kept = body.locale === undefined || body.zone === undefined ? await agent.get() : null;
      if (isCoreError(kept)) return coreFail(c, kept);
      patch.place = placeInput(body, kept ? { locale: kept.locale, zone: kept.zone } : null);
    }
    const id = c.req.param('id');
    const hub = g.ports.hub(g.root);
    // The hub's flag and the agent's row move together (the agents review, risk 9): a routine turned on takes its slot
    // first and gives it back if the update fails; one turned off frees it only after the update succeeds.
    const on = patch.routine !== undefined ? Boolean(patch.routine?.enabled) : null;
    const wasOn = on != null ? ((await hub.list()).find((a) => a.id === id)?.routineOn ?? false) : false;
    // Free's routine trial (plans.ts): any patch that leaves the routine enabled starts it, and once over is refused.
    if (on === true && g.plan.routineTrial && (await hub.trialStart(deps.now())) === 'over') return c.json(TRIAL_OVER, 403);
    if (on === true && !wasOn) {
      const set = await hub.setRoutine(id, true, g.plan.maxRoutines);
      if (set === 'routine_limit') return c.json({ ok: false, error: 'routine_limit', limit: g.plan.maxRoutines }, 403);
      if (set === 'not_found') return c.json({ ok: false, error: 'not_found' }, 404);
    }
    let view: AgentView | CoreError;
    try {
      view = await agent.update(patch);
    } catch (err) {
      if (on === true && !wasOn) await hub.setRoutine(id, false, g.plan.maxRoutines);
      throw err;
    }
    if (isCoreError(view)) {
      if (on === true && !wasOn) await hub.setRoutine(id, false, g.plan.maxRoutines);
      return coreFail(c, view);
    }
    if (on === false && wasOn) await hub.setRoutine(id, false, g.plan.maxRoutines);
    return c.json({ ok: true, agent: view });
  });

  // Forget this account: every agent of the root, each object (its row, results and alarm) before its hub entry.
  routes.delete('/', async (c) => {
    const g = await gate(c, c.req.query('account'));
    if (g instanceof Response) return g;
    const hub = g.ports.hub(g.root);
    let deleted = 0;
    for (const a of await hub.list()) {
      await g.ports.agent(g.root, a.id).remove();
      await hub.remove(a.id);
      deleted++;
    }
    // A fresh start: the next Agents gets Coffy again.
    await hub.clearCoffy();
    log({ event: 'agents_forgotten', deleted });
    return c.json({ ok: true, deleted });
  });

  routes.delete('/:id', async (c) => {
    const g = await gate(c, c.req.query('account'));
    if (g instanceof Response) return g;
    const agent = await owned(c, g);
    if (agent instanceof Response) return agent;
    // Coffy stays (the founder, 2026-12-16: live calls from Home's bar go to Coffy, decision 0137): it is never deleted
    // alone; Forget this account (`DELETE /v1/agents`) still deletes every agent, Coffy included.
    const entry = (await g.ports.hub(g.root).list()).find((a) => a.id === c.req.param('id'));
    if (entry?.template === COFFY_TEMPLATE) return c.json({ ok: false, error: 'coffy_required', message: 'Coffy cannot be deleted' }, 409);
    // The object first: a hub entry without its object is listed as gone; an object without its entry is unreachable.
    await agent.remove();
    // The person's delete: a deleted Coffy is recorded, so the app does not make it again.
    await g.ports.hub(g.root).remove(c.req.param('id'), true);
    log({ event: 'agent_deleted' });
    return c.json({ ok: true });
  });

  routes.post('/:id/run', async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await jsonBody(c);
      strictKeys(body, ['account']);
    } catch (err) {
      return fail(c, err);
    }
    const g = await gate(c, body.account);
    if (g instanceof Response) return g;
    const agent = await owned(c, g);
    if (agent instanceof Response) return agent;
    const out = await agent.run('manual');
    if (isCoreError(out)) return coreFail(c, out);
    if (!out.ok) {
      const r = out.refusal;
      if (r.resetsAt) c.header('retry-after', String(Math.max(1, Math.ceil((Date.parse(r.resetsAt) - deps.now()) / 1000))));
      return c.json({ ok: false, error: r.error, ...(r.resetsAt ? { resetsAt: r.resetsAt } : {}) }, r.status);
    }
    return c.json({ ok: true, result: out.card });
  });

  // Stop the running run (decision 0136 C2.4): a 404 unless computer use is on, so nothing changes with the flag off.
  routes.post('/:id/stop', async (c) => {
    if (!flagOn(c.env.COMPUTER_USE)) return c.json({ ok: false, error: 'not_found' }, 404);
    let body: Record<string, unknown>;
    try {
      body = await jsonBody(c);
      strictKeys(body, ['account']);
    } catch (err) {
      return fail(c, err);
    }
    const g = await gate(c, body.account);
    if (g instanceof Response) return g;
    const agent = await owned(c, g);
    if (agent instanceof Response) return agent;
    const state = agent.stop ? await agent.stop() : 'idle';
    return c.json({ ok: true, stopped: state === 'stopped' });
  });

  // ── x402 payments (decision 0136 C6): a 404 unless `X402_PAYMENTS` is "on", before anything is read ─────────────
  const PAY_STATUS: Record<PaymentError | 'not_found' | 'bad_limits', 400 | 404 | 409 | 410 | 422 | 502 | 503> = {
    not_found: 404,
    ref_unknown: 404,
    ref_used: 409,
    declined: 409,
    not_quoted: 409,
    host_changed: 409,
    not_402: 409,
    ref_expired: 410,
    policy_refused: 422,
    over_limit: 422,
    over_account_limit: 422,
    payment_mismatch: 422,
    quote_refused: 502,
    payment_refused: 502,
    merchant_failed: 502,
    x402_unavailable: 503,
    bad_limits: 400,
  };
  const payFail = (c: C, e: PaymentError | 'not_found' | 'bad_limits', reason?: string) =>
    c.json({ ok: false, error: e, ...(reason ? { reason } : {}) }, PAY_STATUS[e] ?? 400);
  const isPayError = (v: unknown): v is PaymentError | 'not_found' | 'bad_limits' => typeof v === 'string' && v in PAY_STATUS;
  const paymentsOff = (c: C) => (flagOn(c.env.X402_PAYMENTS) ? null : c.json({ ok: false, error: 'not_found' }, 404));
  const refOf = (c: C): string | null => {
    const ref = c.req.param('ref') ?? '';
    return PAYMENT_REF.test(ref) ? ref : null;
  };
  const badRef = (c: C) => c.json({ ok: false, error: 'bad_ref', message: 'ref must be 8 to 64 of [A-Za-z0-9_-]' }, 400);

  /** A POST's body, the gate and the agent, for the payment routes. */
  async function payPost(c: C, keys: string[]): Promise<Response | { agent: AgentPort; body: Record<string, unknown> }> {
    let body: Record<string, unknown>;
    try {
      body = await jsonBody(c);
      strictKeys(body, ['account', ...keys]);
    } catch (err) {
      return fail(c, err);
    }
    const g = await gate(c, body.account);
    if (g instanceof Response) return g;
    const agent = await owned(c, g);
    if (agent instanceof Response) return agent;
    return { agent, body };
  }

  routes.get('/:id/payments', async (c) => {
    const off = paymentsOff(c);
    if (off) return off;
    const g = await gate(c, c.req.query('account'));
    if (g instanceof Response) return g;
    const agent = await owned(c, g);
    if (agent instanceof Response) return agent;
    const out = agent.paymentList ? await agent.paymentList() : 'not_found';
    return out === 'not_found' ? payFail(c, out) : c.json({ ok: true, ...out });
  });

  routes.patch('/:id/payments/limits', async (c) => {
    const off = paymentsOff(c);
    if (off) return off;
    const p = await payPost(c, ['daily', 'weekly']);
    if (p instanceof Response) return p;
    const daily = usdcBaseUnits(p.body.daily);
    const weekly = usdcBaseUnits(p.body.weekly);
    if (daily == null || weekly == null) return c.json({ ok: false, error: 'bad_limits', message: 'daily and weekly must be USDC amounts as decimal strings' }, 400);
    const out = p.agent.paymentLimits ? await p.agent.paymentLimits({ daily: Number(daily), weekly: Number(weekly) }) : 'not_found';
    return isPayError(out) ? payFail(c, out) : c.json({ ok: true, limits: out });
  });

  routes.get('/:id/payments/:ref', async (c) => {
    const off = paymentsOff(c);
    if (off) return off;
    const ref = refOf(c);
    if (!ref) return badRef(c);
    const g = await gate(c, c.req.query('account'));
    if (g instanceof Response) return g;
    const agent = await owned(c, g);
    if (agent instanceof Response) return agent;
    const out = agent.paymentCard ? await agent.paymentCard(ref) : 'not_found';
    return isPayError(out) ? payFail(c, out) : c.json({ ok: true, ...out });
  });

  routes.post('/:id/payments/:ref/quote', async (c) => {
    const off = paymentsOff(c);
    if (off) return off;
    const ref = refOf(c);
    if (!ref) return badRef(c);
    const p = await payPost(c, []);
    if (p instanceof Response) return p;
    const out = p.agent.paymentQuote ? await p.agent.paymentQuote(ref) : 'not_found';
    if (isPayError(out)) return payFail(c, out);
    c.header('cache-control', 'no-store');
    return c.json(out);
  });

  routes.post('/:id/payments/:ref/decline', async (c) => {
    const off = paymentsOff(c);
    if (off) return off;
    const ref = refOf(c);
    if (!ref) return badRef(c);
    const p = await payPost(c, []);
    if (p instanceof Response) return p;
    const out = p.agent.paymentDecline ? await p.agent.paymentDecline(ref) : 'not_found';
    return out === true ? c.json({ ok: true }) : payFail(c, out);
  });

  routes.post('/:id/payments/:ref/resume', async (c) => {
    const off = paymentsOff(c);
    if (off) return off;
    const ref = refOf(c);
    if (!ref) return badRef(c);
    const p = await payPost(c, []);
    if (p instanceof Response) return p;
    const out = p.agent.paymentResume ? await p.agent.paymentResume(ref) : 'not_found';
    return isPayError(out) ? payFail(c, out) : c.json({ ok: true, ...(out as Record<string, unknown>) });
  });

  routes.post('/:id/payments/:ref', async (c) => {
    const off = paymentsOff(c);
    if (off) return off;
    const ref = refOf(c);
    if (!ref) return badRef(c);
    const p = await payPost(c, ['paymentSignature']);
    if (p instanceof Response) return p;
    const sig = p.body.paymentSignature;
    if (typeof sig !== 'string' || !sig || sig.length > 12_000) return c.json({ ok: false, error: 'bad_request', message: 'paymentSignature must be the PAYMENT-SIGNATURE value' }, 400);
    const out = p.agent.paymentPay ? await p.agent.paymentPay(ref, getAddress(p.body.account as string), sig) : 'not_found';
    if (isPayError(out)) return payFail(c, out);
    const o = out as { ok?: true; error?: PaymentError; reason?: string };
    if (o.error) return payFail(c, o.error, o.reason);
    c.header('cache-control', 'no-store');
    return c.json(out as Record<string, unknown>);
  });

  routes.get('/:id/results', async (c) => {
    const g = await gate(c, c.req.query('account'));
    if (g instanceof Response) return g;
    const agent = await owned(c, g);
    if (agent instanceof Response) return agent;
    const results = await agent.results();
    return isCoreError(results) ? coreFail(c, results) : c.json({ ok: true, results });
  });

  return routes;
}

export const agentRoutes = createAgentRoutes();
