// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { Hono } from 'hono';
import { getAddress, type Address } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultChatRouteDeps } from '../src/routes/chat.js';
import {
  audioBody,
  createSpeakRoutes,
  defaultSpeakRouteDeps,
  SPEAK_LIMITS,
  SPEAK_METER_MODEL,
  type SpeakInference,
  type SpeakRouteDeps,
} from '../src/routes/speak.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { GLOBAL_USAGE_NAME, monthOf, type ChatMonthUsage, type ChatUsageDelta, type ChatUsageStore } from '../src/services/chatUsageStore.js';
import { aiOptions, MODEL_PRICES, OPS, type InferenceOp, type InferenceVariant } from '../src/services/inference/index.js';
import fixtures from './fixtures/sdk-attestations.json';

const fxAccount = fixtures.fields.accountAddress as string;
const issuedAt = fixtures.fields.issuedAt as number;
const bearer = { authorization: `Bearer ${fixtures.p256.token}` };
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: fxAccount as `0x${string}`, tier: 3 };
const now = issuedAt + 5_000;
const month = monthOf(now);
const MP3 = new Uint8Array([0xff, 0xfb, 0x90, 0x44, 1, 2, 3]);

function row(estimatedMicroUsd: number, voiceMicroUsd = 0): ChatMonthUsage {
  return {
    month,
    turns: 3,
    tokensIn: 100,
    tokensOut: 10,
    routerCalls: 3,
    estimatedMicroUsd,
    lastTurnAt: now - 1,
    models: voiceMicroUsd ? [{ model: SPEAK_METER_MODEL, turns: 0, tokensIn: 1, tokensOut: 0, estimatedMicroUsd: voiceMicroUsd }] : [],
  };
}

function fakeStore(rows: { account?: ChatMonthUsage; global?: ChatMonthUsage; paid?: ChatMonthUsage } = {}, opts: { fail?: boolean } = {}) {
  const recorded: { who: Address | 'global'; delta: ChatUsageDelta }[] = [];
  const sides: string[] = [];
  const store: ChatUsageStore = {
    async record(account, _m, delta) {
      recorded.push({ who: account, delta });
    },
    async read() {
      if (opts.fail) throw new Error('object unreachable');
      return rows.account ?? null;
    },
    async recordGlobal(_m, delta, side = 'free') {
      recorded.push({ who: 'global', delta });
      sides.push(side);
    },
    async readGlobal(m, side = 'free') {
      if (opts.fail) throw new Error('object unreachable');
      expect(m).toBe(month);
      return (side === 'paid' ? rows.paid : rows.global) ?? null;
    },
  };
  return { store, recorded, sides, name: GLOBAL_USAGE_NAME };
}

function fakeInference(behaviour: (input: Record<string, unknown>) => unknown = () => new Response(MP3).body) {
  const calls: { op: InferenceOp; input: Record<string, unknown>; variant?: InferenceVariant }[] = [];
  const inference: SpeakInference = {
    async model(op, variant) {
      expect(op).toBe('chat-speak');
      return variant === 'es' ? '@cf/deepgram/aura-2-es' : '@cf/deepgram/aura-2-en';
    },
    async run(op, input, call) {
      calls.push({ op, input, variant: call?.variant });
      return behaviour(input);
    },
  };
  return { inference, calls };
}

function limiter(deny: (key: string) => boolean = () => false) {
  const keys: string[] = [];
  return { keys, limit: async ({ key }: { key: string }) => (keys.push(key), { success: !deny(key) }) };
}

function app(env: Record<string, unknown>, deps: Partial<SpeakRouteDeps> = {}) {
  const authorityChecks: number[] = [];
  const h = new Hono();
  h.route(
    '/v1/chat/speak',
    createSpeakRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => now,
      authorityCheck: async () => (authorityChecks.push(1), HIGH),
      authorityMemo: createAuthorityMemo({ edge: null }),
      inference: () => fakeInference().inference,
      usageStore: () => fakeStore().store,
      ...deps,
    }),
  );
  return {
    authorityChecks,
    speak: (body: Record<string, unknown>, headers: Record<string, string> = bearer) =>
      h.request(
        '/v1/chat/speak',
        { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ account: fxAccount, ...body }) },
        { ENVIRONMENT: 'staging', ...env } as never,
      ),
  };
}

const EN = { text: 'Your payment of forty dollars arrived this morning.', language: 'en' };

afterEach(() => vi.restoreAllMocks());

describe('the chat-speak op', () => {
  it('runs Aura-2 through the strict gateway with no cache and no log, priced per character', () => {
    expect(OPS['chat-speak'].model).toBe('@cf/deepgram/aura-2-en');
    expect(OPS['chat-speak'].variants?.es?.model).toBe('@cf/deepgram/aura-2-es');
    const opts = aiOptions({ AI_GATEWAY_ID: 'cofferdam-strict', AI_GATEWAY_DOCUMENTS_ID: 'cofferdam-documents' }, 'chat-speak', new AbortController().signal) as {
      gateway: Record<string, unknown>;
    };
    expect(opts.gateway).toEqual({ id: 'cofferdam-strict', skipCache: true, collectLog: false, metadata: { op: 'chat-speak' } });
    // $0.03 per 1,000 characters = 30 micro-dollars a character.
    expect(MODEL_PRICES['@cf/deepgram/aura-2-en']).toEqual({ input: 30, output: 0 });
    expect(MODEL_PRICES['@cf/deepgram/aura-2-es']).toEqual({ input: 30, output: 0 });
  });

  it('shares the chat’s authority memo by default', () => {
    expect(defaultSpeakRouteDeps.authorityMemo).toBe(defaultChatRouteDeps.authorityMemo);
  });
});

describe('POST /v1/chat/speak', () => {
  it('answers audio/mpeg with no caching and records the sentence after the call', async () => {
    const { store, recorded } = fakeStore();
    const { inference, calls } = fakeInference();
    const res = await app({}, { usageStore: () => store, inference: () => inference }).speak(EN);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(MP3);
    expect(calls).toEqual([{ op: 'chat-speak', input: { text: EN.text, speaker: 'luna', encoding: 'mp3' }, variant: undefined }]);
    const chars = EN.text.length;
    const delta: ChatUsageDelta = {
      turns: 0,
      tokensIn: chars,
      tokensOut: 0,
      routerCalls: 0,
      estimatedMicroUsd: chars * 30,
      model: SPEAK_METER_MODEL,
      modelMicroUsd: chars * 30,
      at: now,
    };
    expect(recorded).toEqual([
      { who: getAddress(fxAccount), delta },
      { who: 'global', delta },
    ]);
  });

  it('speaks Spanish on the es variant with its own voice', async () => {
    const { inference, calls } = fakeInference();
    const res = await app({}, { inference: () => inference }).speak({ text: 'Tu pago llegó esta mañana.', language: 'es' });
    expect(res.status).toBe(200);
    expect(calls[0]).toMatchObject({ variant: 'es', input: { speaker: 'celeste', encoding: 'mp3' } });
  });

  it('refuses Portuguese and any other language before the gate, so the phone speaks', async () => {
    for (const language of ['pt', 'fr', '', undefined]) {
      const { inference, calls } = fakeInference();
      const a = app({}, { inference: () => inference });
      const res = await a.speak({ text: 'Seu pagamento chegou.', language });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('unsupported_language');
      expect(calls).toHaveLength(0);
      expect(a.authorityChecks).toHaveLength(0);
    }
  });

  it('takes at most 300 characters a request', async () => {
    const { inference, calls } = fakeInference();
    const a = app({}, { inference: () => inference });
    const over = await a.speak({ text: 'a'.repeat(SPEAK_LIMITS.textChars + 1), language: 'en' });
    expect(over.status).toBe(400);
    expect(((await over.json()) as { error: string }).error).toBe('text_too_long');
    expect(calls).toHaveLength(0);
    expect((await a.speak({ text: 'a'.repeat(SPEAK_LIMITS.textChars), language: 'en' })).status).toBe(200);
    expect((await a.speak({ text: '   ', language: 'en' })).status).toBe(400);
    expect((await a.speak({ text: 'hi', language: 'en', account: 'nope' })).status).toBe(400);
  });

  it('is gated like the chat: a token pinned to the account and an active High', async () => {
    const { store, recorded } = fakeStore();
    const { inference, calls } = fakeInference();
    const deps = { usageStore: () => store, inference: () => inference };
    expect((await app({}, deps).speak(EN, {})).status).toBe(401);
    expect((await app({}, deps).speak(EN, { authorization: 'Bearer csa1:nope' })).status).toBe(401);
    const notHigh = await app({}, { ...deps, authorityCheck: async () => ({ status: 'not_found' }) }).speak(EN);
    expect(notHigh.status).toBe(401);
    expect(((await notHigh.json()) as { error: string }).error).toBe('attestation_rejected');
    const unreadable = await app({}, { ...deps, authorityCheck: async () => ({ status: 'check_failed', message: 'rpc down' }) }).speak(EN);
    expect(unreadable.status).toBe(503);
    expect(calls).toHaveLength(0);
    expect(recorded).toHaveLength(0);
  });

  it('counts the per-account bucket only after the gate, the per-IP ceiling before it', async () => {
    const speakRl = limiter();
    const refused = app({ CHAT_SPEAK_RL: speakRl }, { authorityCheck: async () => ({ status: 'not_found' }) });
    expect((await refused.speak(EN)).status).toBe(401);
    expect(speakRl.keys).toEqual([]);

    const passed = app({ CHAT_SPEAK_RL: speakRl });
    expect((await passed.speak(EN)).status).toBe(200);
    expect(speakRl.keys).toEqual([`chat-speak:${fxAccount.toLowerCase()}`]);

    const { inference, calls } = fakeInference();
    const busy = await app({ CHAT_SPEAK_RL: limiter(() => true) }, { inference: () => inference }).speak(EN);
    expect(busy.status).toBe(429);
    expect(calls).toHaveLength(0);

    const ipRl = limiter(() => true);
    const a = app({ CHAT_IP_RL: ipRl });
    const ip = await a.speak(EN, { ...bearer, 'cf-connecting-ip': '203.0.113.9' });
    expect(ip.status).toBe(429);
    expect(ipRl.keys).toEqual(['chat-speak-ip:203.0.113.9']);
    expect(a.authorityChecks).toHaveLength(0);
  });

  it('lets voice spend at most half the monthly allowance, then answers 402 voice_allowance', async () => {
    // Free: $0.06, so voice gets 30,000 micro-dollars.
    const env = { CHAT_MONTHLY_USD_CAP: '0.06' };
    const text40 = 'x'.repeat(40); // 1,200
    const text33 = 'x'.repeat(33); // 990
    const { inference, calls } = fakeInference();
    const past = await app(env, { inference: () => inference, usageStore: () => fakeStore({ account: row(29_000, 29_000) }).store }).speak({
      text: text40,
      language: 'en',
    });
    expect(past.status).toBe(402);
    expect(((await past.json()) as { error: string }).error).toBe('voice_allowance');
    expect(past.headers.get('retry-after')).toBeTruthy();
    expect(calls).toHaveLength(0);

    const fits = await app(env, { usageStore: () => fakeStore({ account: row(29_000, 29_000) }).store }).speak({ text: text33, language: 'en' });
    expect(fits.status).toBe(200);

    // The chat spent the rest of the allowance: voice never goes past the whole cap.
    const chatSpent = await app(env, { usageStore: () => fakeStore({ account: row(59_500) }).store }).speak({ text: text40, language: 'en' });
    expect(chatSpent.status).toBe(402);

    // The chat's spend alone does not count against voice's half.
    const chatHalf = await app(env, { usageStore: () => fakeStore({ account: row(40_000) }).store }).speak({ text: text40, language: 'en' });
    expect(chatHalf.status).toBe(200);
  });

  it('takes half of the plan’s allowance: a DEV_PRO_ROOTS account’s voice has $1 of Pro’s $2', async () => {
    const env = { CHAT_MONTHLY_USD_CAP: '0.06', DEV_PRO_ROOTS: fxAccount.toLowerCase() };
    const text40 = 'x'.repeat(40); // 1,200
    const over = await app(env, { usageStore: () => fakeStore({ account: row(999_000, 999_000) }).store }).speak({ text: text40, language: 'en' });
    expect(over.status).toBe(402);
    const fits = await app(env, { usageStore: () => fakeStore({ account: row(100_000, 100_000) }).store }).speak({ text: text40, language: 'en' });
    expect(fits.status).toBe(200);
  });

  it('stops everyone past the plane’s AI budget', async () => {
    const { inference, calls } = fakeInference();
    const res = await app(
      { AI_MONTHLY_BUDGET_USD: '500' },
      { inference: () => inference, usageStore: () => fakeStore({ global: row(500_000_000) }).store },
    ).speak(EN);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe('ai_budget_reached');
    expect(calls).toHaveLength(0);
  });

  it('counts and stops free and paid use apart once paid use has an amount, and together until then', async () => {
    const PAID = { DEV_PRO_ROOTS: fxAccount.toLowerCase() };
    const say = async (env: Record<string, unknown>, free: number, paid: number) => {
      const s = fakeStore({ global: row(free), paid: row(paid) });
      const res = await app({ AI_MONTHLY_BUDGET_USD: '500', ...env }, { usageStore: () => s.store }).speak(EN);
      return { status: res.status, sides: s.sides };
    };
    const both = { AI_MONTHLY_PAID_BUDGET_USD: '7' };
    expect(await say(both, 500_000_000, 0)).toEqual({ status: 503, sides: [] });
    expect(await say({ ...both, ...PAID }, 500_000_000, 0)).toEqual({ status: 200, sides: ['paid'] });
    expect(await say(both, 0, 7_000_000)).toEqual({ status: 200, sides: ['free'] });
    expect(await say({ ...both, ...PAID }, 0, 7_000_000)).toEqual({ status: 503, sides: [] });
    // No paid amount: 300 + 200 reach the one total for both.
    expect((await say({}, 300_000_000, 200_000_000)).status).toBe(503);
    expect((await say(PAID, 300_000_000, 200_000_000)).status).toBe(503);
    expect(await say(PAID, 300_000_000, 199_999_999)).toEqual({ status: 200, sides: ['paid'] });
  });

  it('fails closed when the meter cannot be read or is unbound', async () => {
    const { inference, calls } = fakeInference();
    const unreadable = await app({ CHAT_MONTHLY_USD_CAP: '0.06' }, { inference: () => inference, usageStore: () => fakeStore({}, { fail: true }).store }).speak(EN);
    expect(unreadable.status).toBe(503);
    expect(((await unreadable.json()) as { error: string }).error).toBe('meter_unavailable');
    const unbound = await app({}, { inference: () => inference, usageStore: () => null }).speak(EN);
    expect(unbound.status).toBe(503);
    expect(((await unbound.json()) as { error: string }).error).toBe('meter_unavailable');
    expect(calls).toHaveLength(0);
  });

  it('refuses a voice with no price instead of speaking for free', async () => {
    const inference: SpeakInference = { model: async () => '@cf/someone/unpriced-tts', run: async () => MP3 };
    const res = await app({}, { inference: () => inference }).speak(EN);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe('unpriced_model');
  });

  it('answers a DLP block unmetered, meters a failure that reached the model, and never logs the text', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
    const blocked = Object.assign(new Error('2030: blocked by DLP'), { name: 'AiGatewayError' });
    const { store, recorded } = fakeStore();
    const dlp = await app({}, { usageStore: () => store, inference: () => fakeInference(() => Promise.reject(blocked)).inference }).speak(EN);
    expect(dlp.status).toBe(422);
    expect(((await dlp.json()) as { error: string }).error).toBe('strict_blocked');
    const failed = await app({}, { usageStore: () => store, inference: () => fakeInference(() => Promise.reject(new Error(EN.text))).inference }).speak(EN);
    expect(failed.status).toBe(502);
    const empty = await app({}, { usageStore: () => store, inference: () => fakeInference(() => ({ nothing: true })).inference }).speak(EN);
    expect(empty.status).toBe(502);
    // The DLP refusal never reached the model; the failure and the empty answer did, so each is metered (two rows).
    expect(recorded).toHaveLength(4);
    await app({}, { usageStore: () => store }).speak(EN);
    expect(recorded).toHaveLength(6);
    expect(lines.join('\n')).not.toContain('payment of forty');
  });
});

describe('audioBody', () => {
  it('takes the binding’s stream, a raw response, bytes or base64 audio', async () => {
    const stream = new Response(MP3).body!;
    expect(audioBody(stream)).toBe(stream);
    expect(audioBody(new Uint8Array([1]))).toEqual(new Uint8Array([1]));
    expect(audioBody(new Uint8Array([1, 2]).buffer)).toEqual(new Uint8Array([1, 2]));
    expect(audioBody({ audio: btoa('\x01\x02') })).toEqual(new Uint8Array([1, 2]));
    expect(audioBody(new Response(MP3))).toBeInstanceOf(ReadableStream);
    expect(audioBody(null)).toBeNull();
    expect(audioBody('mp3')).toBeNull();
  });
});
