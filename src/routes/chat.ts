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
 * Limits, in order: a global brake, a generous per-IP ceiling (carriers put
 * many phones behind one address), then the per-account bucket, counted only
 * once the token and the on-chain check pass, so knowing someone's address is
 * not enough to use up their turns. `ENVIRONMENT=development` tolerates a
 * missing token for `wrangler dev`. The text arrives already gated on the
 * phone; the plane never logs it.
 *
 * Usage: every finished turn is added to the account's month in the meter
 * (`services/chatUsageStore.ts`, the `CHAT_USAGE_DO` Durable Object) through
 * `waitUntil`, so the stream never waits on it. With `CHAT_MONTHLY_USD_CAP`
 * set, an account whose estimated spend reaches it answers `429 fair_use_cap` before any model call;
 * with `AI_MONTHLY_BUDGET_USD` set, the plane-wide month past that budget
 * answers `503 ai_budget_reached` for everyone until the month turns.
 * `GET /v1/chat/usage?account=0x…` answers the current month behind the same
 * gate, with its split per model (the router is not one). `Accept-Language`
 * (pt, es) picks the fixed replies' language when the router is unsure of it.
 */

import { rootRefusal } from '../services/accountSuccession.js';
import { accountRootOf } from '../services/accountSuccession.js';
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
import { createInference } from '../services/inference/index.js';
import { envReplayStore, type ReplayStore } from '../services/popReplayStore.js';
import { type PasskeySession } from '../services/sessionAttestation.js';
import { checkSession, isRefusal } from '../services/sessionGate.js';

export interface ChatRouteDeps {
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
   * the refusal, or null when the caller may go on.
   */
  async function gate(c: Context<{ Bindings: Env }>, account: `0x${string}`): Promise<Response | null> {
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
      if (result.body.error === 'attestation_required' && c.env.ENVIRONMENT === 'development') return null;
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
    return null;
  }

  async function overIpCeiling(c: Context<{ Bindings: Env }>): Promise<boolean> {
    const ip = c.req.header('cf-connecting-ip');
    return Boolean(ip && (await overLimit(c.env.CHAT_IP_RL, `chat-ip:${ip}`)));
  }

  routes.get('/usage', async (c) => {
    const raw = c.req.query('account') ?? '';
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
      return c.json({ ok: false, error: 'bad_request', message: 'account must be a 0x address' }, 400);
    }
    if (await overIpCeiling(c)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'too many requests from this network; retry shortly' }, 429);
    }
    const account = getAddress(raw);
    const refused = await gate(c, account);
    if (refused) return refused;
    // Its own key on the chat bucket, so reading the meter never spends a turn.
    if (await overLimit(c.env.CHAT_RL, `chat-usage:${account.toLowerCase()}`)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'slow down a little; retry shortly' }, 429);
    }
    const store = usageStore(c.env);
    if (!store) return c.json({ ok: false, error: 'usage_store_unprovisioned' }, 503);
    const now = deps.now();
    const month = monthOf(now);
    const usage = await store.read(account, month);
    const cap = parseUsdMicro(c.env.CHAT_MONTHLY_USD_CAP);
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
    if (await overLimit(c.env.CHAT_RL, GLOBAL_KEY)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'the assistant is busy; retry shortly' }, 429);
    }
    let parsed;
    try {
      parsed = parseChatRequest(await c.req.json());
    } catch (err) {
      const message = err instanceof ChatRequestError ? err.message : 'invalid JSON body';
      return c.json({ ok: false, error: 'bad_request', message }, 400);
    }
    if (await overIpCeiling(c)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'too many requests from this network; retry shortly' }, 429);
    }
    const account = getAddress(parsed.account);

    const refused = await gate(c, account);
    if (refused) return refused;
    if (await overLimit(c.env.CHAT_RL, `chat:${account.toLowerCase()}`)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'slow down a little; retry shortly' }, 429);
    }

    // The global brake and the fair-use cap, before any model call. Each is
    // read only when set; an unreadable meter lets the turn through rather
    // than lock everyone out.
    const store = usageStore(c.env);
    const cap = parseUsdMicro(c.env.CHAT_MONTHLY_USD_CAP);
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

    const stream = runChat({
      inference,
      messages: parsed.messages,
      early: c.env.CHAT_EARLY_ANSWER !== 'off',
      tier: parsed.tier,
      highFloor: parseFloor(c.env.CHAT_THINKING_HIGH_FLOOR),
      hireFloor: parseFloor(c.env.CHAT_HIRE_FLOOR),
      log,
      fallbackLanguage: headerLanguage(c.req.header('accept-language')),
      profile: parsed.profile,
      language: parsed.language,
      context: parsed.context,
      coins: parsed.coins,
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
      },
    });
  });

  return routes;
}

export const chatRoutes = createChatRoutes();
