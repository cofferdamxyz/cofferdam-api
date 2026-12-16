// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * POST /v1/chat/speak — one sentence of Coffy's spoken reply (workspace decision 0135 rules 10 and 11), as
 * `audio/mpeg` from Workers AI's Aura-2 through the strict AI Gateway (the inference op `chat-speak`).
 *
 *   Authorization: DPoP csa1:…  (or Bearer csa1:… while v1 tokens last), DPoP: <proof>
 *   { "account": "0x…", "text": "…", "language": "en" | "es" }
 *
 * The phone splits a reply into sentences, gates each again (the reply on screen has the hidden values put back) and
 * asks for them one by one, never more than 600 characters a reply; any refusal here is spoken by the phone's own voice.
 *
 *  - **Languages:** `en` (`@cf/deepgram/aura-2-en`) and `es` (its `es` variant, `aura-2-es`); anything else answers
 *    `400 unsupported_language`, so Portuguese speaks with the phone's voice.
 *  - **Length:** at most `SPEAK_LIMITS.textChars` (300) characters a request, `400 text_too_long` past it.
 *  - **The gate:** the chat's, the same checks in the same order (`routes/chat.ts`): a fast session pinned to the
 *    account, an active High on Base remembered for five minutes in the chat's own memo (a pass on either route counts
 *    for both), and the account's root. Limits: the per-IP ceiling `CHAT_IP_RL` (its own key) before the gate,
 *    `CHAT_SPEAK_RL` (30 a minute per account) after it, so knowing an address is not enough to use up its voice.
 *  - **The meter:** the chat's (`ChatUsageDO`, the same month row). A sentence costs its characters at Aura's price in
 *    `MODEL_PRICES` ($0.03 per 1,000), checked before the call and recorded after the stream starts, as a model row
 *    named `chat-speak` with no turns (`capEstimate` keeps it out of the cost of a chat turn). Voice may spend at most
 *    half of the account's monthly allowance (`plans.ts` `monthlyCapMicro`: Free's `CHAT_MONTHLY_USD_CAP`, a
 *    paid plan's own), and never past the whole cap: past either, `402 voice_allowance`. The plane's
 *    month past `AI_MONTHLY_BUDGET_USD` answers `503 ai_budget_reached`. Unlike the chat's turn, an unreadable or
 *    unbound meter refuses (`503 meter_unavailable`): the refusal costs nothing, the phone speaks.
 *  - **Privacy:** the text never reaches a log line or a store; the strict gateway keeps no log and skips its cache,
 *    and its DLP block answers `422 strict_blocked`. The answer carries `cache-control: no-store`.
 */

import { Hono, type Context } from 'hono';
import { getAddress } from 'viem';

import type { Env } from '../env.js';
import { rootRefusal } from '../services/accountSuccession.js';
import { accountCapMicro } from '../services/agents/plans.js';
import { type AuthorityCheck } from '../services/authorityCheck.js';
import { TIER } from '../services/ceremony.js';
import { type AuthorityMemo } from '../services/chat/authorityMemo.js';
import { isStrictBlock } from '../services/chat/run.js';
import { monthOf, monthResetsAt, parseUsdMicro, type ChatUsageDelta, type ChatUsageStore } from '../services/chatUsageStore.js';
import { InferenceTimeout, MODEL_PRICES, modelCostMicroUsd, type Inference } from '../services/inference/index.js';
import {
  GEMINI_AUDIO,
  geminiSpeechModel,
  isGeminiVoice,
  type GeminiVoice,
  geminiSpeechReady,
  pcmFromSse,
  streamGeminiSpeech,
  strictGatewayRun,
  type GatewayRun,
} from '../services/inference/vertexSpeech.js';
import { envReplayStore, type ReplayStore } from '../services/popReplayStore.js';
import { type PasskeySession } from '../services/sessionAttestation.js';
import { checkSession, isRefusal } from '../services/sessionGate.js';
import { defaultChatRouteDeps, GLOBAL_SPEND_TTL_MS } from './chat.js';

/** Every language a sentence may ask for; Portuguese only while Gemini speaks (`geminiSpeechReady`), Aura having none. */
export const SPEAK_LANGUAGES = ['en', 'es', 'pt'] as const;
export type SpeakLanguage = (typeof SPEAK_LANGUAGES)[number];

export const SPEAK_LIMITS = {
  /** Characters a request: a sentence or a few (the phone splits longer sentences at a comma). */
  textChars: 300,
} as const;

/** The meter's model row for spoken replies. */
export const SPEAK_METER_MODEL = 'chat-speak';

/**
 * Aura-2's voice per language: English keeps the model's default (Luna, heard in the 2026-12-14 test), Spanish takes
 * Celeste, the voice the founder heard in the same test.
 */
export const SPEAK_VOICES: Record<'en' | 'es', string> = { en: 'luna', es: 'celeste' };

/** The share of the account's monthly allowance voice may spend: half (the founder, 2026-12-14). */
export const VOICE_SHARE_OF_CAP = 0.5;

/** The slice of the inference seam the route uses; the tests pass a fake. */
export type SpeakInference = Pick<Inference, 'run' | 'model'>;

export interface SpeakRouteDeps {
  attestationMaxAgeMs: number;
  now(): number;
  authorityCheck(env: Env, att: PasskeySession): Promise<AuthorityCheck>;
  /** The chat's memo by default, so a check passed on either route counts for both. */
  authorityMemo: AuthorityMemo;
  inference(env: Env): SpeakInference | null;
  /** The strict gateway's run for Gemini's voice (decision 0137); the binding's by default. */
  gatewayRun?(env: Env): GatewayRun | null;
  usageStore(env: Env): ChatUsageStore | null;
  replayStore?(env: Env): ReplayStore | null;
}

export const defaultSpeakRouteDeps: SpeakRouteDeps = {
  attestationMaxAgeMs: defaultChatRouteDeps.attestationMaxAgeMs,
  now: () => Date.now(),
  authorityCheck: (env, att) => defaultChatRouteDeps.authorityCheck(env, att),
  authorityMemo: defaultChatRouteDeps.authorityMemo,
  inference: (env) => defaultChatRouteDeps.inference(env),
  usageStore: (env) => defaultChatRouteDeps.usageStore?.(env) ?? null,
};

/** A request as parsed, or the refusal's error code. */
export type SpeakRequest = {
  account: `0x${string}`;
  text: string;
  language: SpeakLanguage;
  /** The phone plays raw PCM (a build with React Native Audio API, decision 0137): only then may Gemini speak. */
  pcm: boolean;
  /** The bot's voice the person picked (`GEMINI_VOICES`), for Gemini; unset, the plane's default. */
  voice?: GeminiVoice;
};

export function parseSpeakRequest(body: unknown): SpeakRequest | { error: 'bad_request' | 'unsupported_language' | 'text_too_long'; message: string } {
  if (!body || typeof body !== 'object') return { error: 'bad_request', message: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  if (typeof b.account !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(b.account)) {
    return { error: 'bad_request', message: 'account must be a 0x address' };
  }
  if (typeof b.language !== 'string' || !(SPEAK_LANGUAGES as readonly string[]).includes(b.language)) {
    return { error: 'unsupported_language', message: 'language must be en, es or pt; the phone speaks any other' };
  }
  if (typeof b.text !== 'string' || b.text.trim() === '') return { error: 'bad_request', message: 'text must be a non-empty string' };
  if (b.text.length > SPEAK_LIMITS.textChars) {
    return { error: 'text_too_long', message: `text must be at most ${SPEAK_LIMITS.textChars} characters` };
  }
  if (b.audio !== undefined && b.audio !== 'pcm' && b.audio !== 'mp3') return { error: 'bad_request', message: 'audio must be pcm or mp3' };
  if (b.voice !== undefined && !isGeminiVoice(b.voice)) return { error: 'bad_request', message: 'voice must be one of the offered voices' };
  return {
    account: getAddress(b.account),
    text: b.text,
    language: b.language as SpeakLanguage,
    pcm: b.audio === 'pcm',
    ...(b.voice !== undefined ? { voice: b.voice } : {}),
  };
}

/** The voice's spend this month: its own model row (the store keeps a month's models, the router never one). */
export function voiceSpentMicroUsd(usage: { models?: { model: string; estimatedMicroUsd: number }[] } | null): number {
  return (usage?.models ?? []).filter((m) => m.model === SPEAK_METER_MODEL).reduce((n, m) => n + m.estimatedMicroUsd, 0);
}

/** Aura's answer as a body: the binding's stream, a raw response's body, bytes, or base64 `audio`; null otherwise. */
export function audioBody(out: unknown): ReadableStream<Uint8Array> | Uint8Array | null {
  if (out instanceof ReadableStream) return out as ReadableStream<Uint8Array>;
  if (out instanceof Response) return out.body;
  if (out instanceof Uint8Array) return out;
  if (out instanceof ArrayBuffer) return new Uint8Array(out);
  if (out && typeof out === 'object' && typeof (out as { audio?: unknown }).audio === 'string') {
    const bin = atob((out as { audio: string }).audio);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  return null;
}

/** Gemini's first event must arrive within this; it took 1.3 to 1.8 s through the gateway on 2026-12-16. */
export const GEMINI_FIRST_BYTE_MS = 8_000;

class SpeakTimeout extends Error {
  override name = 'SpeakTimeout';
}

/** The response, or a `SpeakTimeout` when its headers take longer than `ms`. */
async function withFirstByteTimeout(p: Promise<Response>, ms: number): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SpeakTimeout()), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Never the text: the event and its numbers only. */
const log = (fields: Record<string, unknown>) => console.log(JSON.stringify(fields));

async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    const { success } = await rl.limit({ key });
    return !success;
  } catch {
    return false;
  }
}

function background(c: Context<{ Bindings: Env }>, p: Promise<unknown>): void {
  const settled = p.catch((err) => log({ event: 'speak_usage_failed', reason: err instanceof Error ? err.name : 'unknown' }));
  try {
    c.executionCtx.waitUntil(settled);
  } catch {
    // no ExecutionContext (tests): the promise runs on its own
  }
}

export function createSpeakRoutes(deps: SpeakRouteDeps = defaultSpeakRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();

  async function authority(env: Env, att: PasskeySession): Promise<AuthorityCheck> {
    const remembered = await deps.authorityMemo.get(att);
    if (remembered) return remembered;
    const check = await deps.authorityCheck(env, att);
    if (check.status === 'active' && check.tier === TIER.High) await deps.authorityMemo.put(att, check);
    return check;
  }

  /** The chat's gate (`routes/chat.ts` `gate`), check for check: the refusal, or null to go on. */
  async function gate(c: Context<{ Bindings: Env }>, account: `0x${string}`): Promise<Response | null> {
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
    const check = await authority(c.env, result.session);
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
    const moved = await rootRefusal(c.env, account);
    if (moved) return c.json(moved.body, moved.status);
    return null;
  }

  let globalSpend: { month: string; microUsd: number; until: number } | null = null;
  /** The plane-wide spend this month, read at most every `GLOBAL_SPEND_TTL_MS` per isolate (throws when unreadable). */
  async function spentThisMonth(store: ChatUsageStore, month: string, now: number): Promise<number> {
    if (globalSpend && globalSpend.month === month && globalSpend.until > now) return globalSpend.microUsd;
    const row = await store.readGlobal(month);
    globalSpend = { month, microUsd: row?.estimatedMicroUsd ?? 0, until: now + GLOBAL_SPEND_TTL_MS };
    return globalSpend.microUsd;
  }

  routes.post('/', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: 'bad_request', message: 'invalid JSON body' }, 400);
    }
    const parsed = parseSpeakRequest(body);
    if ('error' in parsed) return c.json({ ok: false, error: parsed.error, message: parsed.message }, 400);
    // Gemini speaks every language when it is on (decision 0137); otherwise Aura, which has no Portuguese: refused
    // before the gate, so it costs nothing and the phone speaks.
    const gemini = parsed.pcm && geminiSpeechReady(c.env);
    if (!gemini && parsed.language === 'pt') {
      return c.json({ ok: false, error: 'unsupported_language', message: 'Portuguese is spoken by the phone' }, 400);
    }

    const ip = c.req.header('cf-connecting-ip');
    if (ip && (await overLimit(c.env.CHAT_IP_RL, `chat-speak-ip:${ip}`))) {
      return c.json({ ok: false, error: 'rate_limited', message: 'too many requests from this network; retry shortly' }, 429);
    }
    const { account, text, language } = parsed;
    const refused = await gate(c, account);
    if (refused) return refused;
    if (await overLimit(c.env.CHAT_SPEAK_RL, `chat-speak:${account.toLowerCase()}`)) {
      return c.json({ ok: false, error: 'rate_limited', message: 'slow down a little; retry shortly' }, 429);
    }

    const inference = gemini ? null : deps.inference(c.env);
    if (!gemini && !inference) return c.json({ ok: false, error: 'ai_unprovisioned' }, 503);
    const variant = language === 'es' ? 'es' : undefined;
    const model = gemini ? geminiSpeechModel(c.env) : await inference!.model('chat-speak', variant);
    // Priced before the call, so the check is exact; a voice with no price is refused rather than spoken for free.
    if (!MODEL_PRICES[model]) {
      log({ event: 'speak_unpriced_model', model });
      return c.json({ ok: false, error: 'unpriced_model' }, 503);
    }
    const chars = text.length;
    const cost = modelCostMicroUsd(model, chars, 0, log);

    // The meter, before any model call; unlike the chat's turn, it fails closed.
    const store = deps.usageStore(c.env);
    if (!store) return c.json({ ok: false, error: 'meter_unavailable' }, 503);
    const now = deps.now();
    const month = monthOf(now);
    const cap = await accountCapMicro(c.env, account);
    const budget = parseUsdMicro(c.env.AI_MONTHLY_BUDGET_USD);
    let usage: Awaited<ReturnType<ChatUsageStore['read']>>;
    let spent: number;
    try {
      [usage, spent] = await Promise.all([store.read(account, month), budget != null ? spentThisMonth(store, month, now) : 0]);
    } catch (err) {
      log({ event: 'speak_meter_unreadable', reason: err instanceof Error ? err.name : 'unknown' });
      return c.json({ ok: false, error: 'meter_unavailable' }, 503);
    }
    const resetsAt = monthResetsAt(now);
    const retryAfter = String(Math.max(1, Math.ceil((resetsAt.getTime() - now) / 1000)));
    if (budget != null && spent >= budget) {
      log({ event: 'speak_budget_reached', month });
      c.header('retry-after', retryAfter);
      return c.json({ ok: false, error: 'ai_budget_reached', resetsAt: resetsAt.toISOString() }, 503);
    }
    if (cap != null) {
      const used = usage?.estimatedMicroUsd ?? 0;
      const voice = voiceSpentMicroUsd(usage);
      if (voice + cost > Math.floor(cap * VOICE_SHARE_OF_CAP) || used + cost > cap) {
        c.header('retry-after', retryAfter);
        return c.json({ ok: false, error: 'voice_allowance', resetsAt: resetsAt.toISOString() }, 402);
      }
    }

    // Once the call leaves for the model, the sentence is metered whatever follows (a timeout, a failure, a client
    // that hangs up before the first byte): Aura may have billed it. Only the strict gateway's refusal, which never
    // reaches the model, goes unrecorded.
    const delta: ChatUsageDelta = {
      turns: 0,
      tokensIn: chars,
      tokensOut: 0,
      routerCalls: 0,
      estimatedMicroUsd: cost,
      model: SPEAK_METER_MODEL,
      modelMicroUsd: cost,
      at: now,
    };
    const meter = () => background(c, Promise.all([store.record(account, month, delta), store.recordGlobal(month, delta)]));

    if (gemini) {
      const run = (deps.gatewayRun ?? strictGatewayRun)(c.env);
      if (!run) return c.json({ ok: false, error: 'ai_unprovisioned' }, 503);
      let res: Response;
      try {
        res = await withFirstByteTimeout(streamGeminiSpeech(run, c.env, text, c.req.raw.signal, parsed.voice), GEMINI_FIRST_BYTE_MS);
      } catch (err) {
        meter();
        const timeout = err instanceof SpeakTimeout;
        log({ event: 'speak_failed', language, provider: 'gemini', reason: timeout ? 'timeout' : err instanceof Error ? err.name : 'unknown' });
        return c.json({ ok: false, error: timeout ? 'speak_timeout' : 'speak_failed' }, timeout ? 504 : 502);
      }
      if (!res.ok || !res.body) {
        // The strict gateway's DLP answers its block (code 2030) before Google is reached: not metered.
        const detail = await res.text().catch(() => '');
        if (/"code"\s*:\s*2030\b/.test(detail)) {
          log({ event: 'speak_strict_blocked', language, provider: 'gemini' });
          return c.json({ ok: false, error: 'strict_blocked' }, 422);
        }
        meter();
        log({ event: 'speak_failed', language, provider: 'gemini', reason: `status_${res.status}` });
        return c.json({ ok: false, error: 'speak_failed' }, 502);
      }
      meter();
      log({ event: 'speak', language, provider: 'gemini', chars, micro_usd: cost });
      return new Response(pcmFromSse(res.body as ReadableStream<Uint8Array>), {
        headers: { 'content-type': GEMINI_AUDIO.contentType, 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
      });
    }

    let out: unknown;
    try {
      out = await inference!.run('chat-speak', { text, speaker: SPEAK_VOICES[language === 'es' ? 'es' : 'en'], encoding: 'mp3' }, { variant, signal: c.req.raw.signal });
    } catch (err) {
      if (isStrictBlock(err)) {
        log({ event: 'speak_strict_blocked', language });
        return c.json({ ok: false, error: 'strict_blocked' }, 422);
      }
      meter();
      const timeout = err instanceof InferenceTimeout;
      log({ event: 'speak_failed', language, reason: timeout ? 'timeout' : err instanceof Error ? err.name : 'unknown' });
      return c.json({ ok: false, error: timeout ? 'speak_timeout' : 'speak_failed' }, timeout ? 504 : 502);
    }
    meter();
    const audio = audioBody(out);
    if (!audio) {
      log({ event: 'speak_failed', language, reason: 'no_audio' });
      return c.json({ ok: false, error: 'speak_failed' }, 502);
    }
    log({ event: 'speak', language, chars, micro_usd: cost });

    return new Response(audio, {
      headers: {
        'content-type': 'audio/mpeg',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      },
    });
  });

  return routes;
}

export const speakRoutes = createSpeakRoutes();
