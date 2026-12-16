// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSpeakRoutes, type SpeakRouteDeps } from '../src/routes/speak.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { monthOf, type ChatUsageDelta, type ChatUsageStore } from '../src/services/chatUsageStore.js';
import { MODEL_PRICES } from '../src/services/inference/index.js';
import { audioOfEvent, geminiSpeechReady, pcmFromSse, speechRequest, type GatewayRun } from '../src/services/inference/vertexSpeech.js';
import fixtures from './fixtures/sdk-attestations.json';

const fxAccount = fixtures.fields.accountAddress as string;
const now = (fixtures.fields.issuedAt as number) + 5_000;
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: fxAccount as `0x${string}`, tier: 3 };
const bearer = { authorization: `Bearer ${fixtures.p256.token}` };
const GEMINI = {
  SPEAK_PROVIDER: 'gemini',
  VERTEX_PROJECT: 'cofferdam-vertex-ai',
  VERTEX_BYOK_ALIAS: 'vertex-ai-key',
  AI_GATEWAY_ID: 'cofferdam-strict',
  AI: {},
};

const b64 = (bytes: number[]) => Buffer.from(bytes).toString('base64');
const event = (bytes: number[]) =>
  `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ inlineData: { mimeType: 'audio/l16; rate=24000; channels=1', data: b64(bytes) } }] } }] })}\r\n\r\n`;

function sse(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
}

async function bytes(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  return [...new Uint8Array(await new Response(stream).arrayBuffer())];
}

function fakeStore() {
  const recorded: ChatUsageDelta[] = [];
  const store: ChatUsageStore = {
    async record(_a, _m, delta) {
      recorded.push(delta);
    },
    async read() {
      return null;
    },
    async recordGlobal() {},
    async readGlobal() {
      return null;
    },
  };
  return { store, recorded };
}

function app(run: GatewayRun, env: Record<string, unknown> = GEMINI, deps: Partial<SpeakRouteDeps> = {}) {
  const h = new Hono();
  const { store, recorded } = fakeStore();
  h.route(
    '/v1/chat/speak',
    createSpeakRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => now,
      authorityCheck: async () => HIGH,
      authorityMemo: createAuthorityMemo({ edge: null }),
      inference: () => null,
      usageStore: () => store,
      gatewayRun: () => run,
      ...deps,
    }),
  );
  return {
    recorded,
    speak: (body: Record<string, unknown>) =>
      h.request(
        '/v1/chat/speak',
        { method: 'POST', headers: { 'content-type': 'application/json', ...bearer }, body: JSON.stringify({ account: fxAccount, audio: 'pcm', ...body }) },
        { ENVIRONMENT: 'staging', ...env } as never,
      ),
  };
}

afterEach(() => vi.restoreAllMocks());

describe('Gemini speech (decision 0137)', () => {
  it('is on only with the switch, the project, the gateway and the binding', () => {
    expect(geminiSpeechReady(GEMINI as never)).toBe(true);
    expect(geminiSpeechReady({ ...GEMINI, SPEAK_PROVIDER: 'aura' } as never)).toBe(false);
    expect(geminiSpeechReady({ ...GEMINI, AI_GATEWAY_ID: undefined } as never)).toBe(false);
    expect(geminiSpeechReady({ ...GEMINI, VERTEX_PROJECT: undefined } as never)).toBe(false);
  });

  it('asks Vertex through the gateway with the key alias, no cache and no log, the text alone', () => {
    const req = speechRequest(GEMINI as never, 'Hello there.');
    expect(req.provider).toBe('google-vertex-ai');
    expect(req.endpoint).toBe(
      'v1/projects/cofferdam-vertex-ai/locations/global/publishers/google/models/gemini-3.8-flash-lite-tts:streamGenerateContent?alt=sse',
    );
    expect(req.headers).toMatchObject({ 'cf-aig-skip-cache': 'true', 'cf-aig-collect-log': 'false', 'cf-aig-byok-alias': 'vertex-ai-key' });
    expect(req.query.contents).toEqual([{ role: 'user', parts: [{ text: 'Hello there.' }] }]);
    expect(req.query.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe('Kore');
  });

  it('turns the events into PCM bytes, across split reads and odd byte counts', async () => {
    const whole = event([1, 2, 3]) + event([4, 5, 6, 7, 8]);
    const split = [whole.slice(0, 17), whole.slice(17, 90), whole.slice(90)];
    expect(await bytes(pcmFromSse(sse(split)))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(audioOfEvent('not json')).toEqual([]);
  });

  it('prices Flash-Lite TTS per character at the 2027 rate', () => {
    expect(MODEL_PRICES['google/gemini-3.8-flash-lite-tts']).toEqual({ input: 21, output: 0 });
  });
});

describe('POST /v1/chat/speak with Gemini', () => {
  it('streams PCM, speaks Portuguese, and meters the sentence at Gemini’s price', async () => {
    const run = vi.fn<GatewayRun>(async () => new Response(sse([event([9, 8, 7, 6])]), { headers: { 'content-type': 'text/event-stream' } }));
    const a = app(run);
    const text = 'O seu pagamento chegou hoje de manhã.';
    const res = await a.speak({ text, language: 'pt' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/l16; rate=24000; channels=1');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([9, 8, 7, 6]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(a.recorded[0]).toMatchObject({ tokensIn: text.length, estimatedMicroUsd: text.length * 21, model: 'chat-speak' });
  });

  it('answers the strict gateway’s DLP block as 422, unmetered', async () => {
    const run: GatewayRun = async () => new Response(JSON.stringify({ success: false, error: [{ code: 2030, message: 'blocked' }] }), { status: 400 });
    const a = app(run);
    const res = await a.speak({ text: 'Card 4111 1111 1111 1111.', language: 'en' });
    expect(res.status).toBe(422);
    expect(a.recorded).toEqual([]);
  });

  it('answers a failed call as 502, metered', async () => {
    const run: GatewayRun = async () => new Response('nope', { status: 500 });
    const a = app(run);
    const res = await a.speak({ text: 'Hello.', language: 'en' });
    expect(res.status).toBe(502);
    expect(a.recorded).toHaveLength(1);
  });

  it('still refuses Portuguese before the gate while Aura speaks', async () => {
    const run = vi.fn<GatewayRun>();
    const a = app(run, { ...GEMINI, SPEAK_PROVIDER: 'aura' });
    const res = await a.speak({ text: 'Olá.', language: 'pt' });
    expect(res.status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  it('keeps Aura for a phone that does not ask for PCM (a build from before)', async () => {
    const run = vi.fn<GatewayRun>();
    const a = app(run, GEMINI, { inference: () => null });
    const res = await a.speak({ text: 'Hello.', language: 'en', audio: 'mp3' });
    expect(res.status).toBe(503);
    expect(run).not.toHaveBeenCalled();
  });

  it('speaks in the voice the person picked, and refuses one not offered', async () => {
    const run = vi.fn<GatewayRun>(async () => new Response(sse([event([1, 2])])));
    const ok = await app(run).speak({ text: 'Hello.', language: 'en', voice: 'Achird' });
    expect(ok.status).toBe(200);
    const sent = run.mock.calls[0]![0] as { query: { generationConfig: { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } } } } }[];
    expect(sent[0]!.query.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe('Achird');
    const bad = await app(run).speak({ text: 'Hello.', language: 'en', voice: 'Anyone' });
    expect(bad.status).toBe(400);
  });

  it('keeps the text out of every log line', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => void lines.push(args.join(' ')));
    const run: GatewayRun = async () => new Response(sse([event([1, 2])]));
    const text = 'A very private sentence about my salary.';
    await (await app(run).speak({ text, language: 'en' })).arrayBuffer();
    expect(lines.join('\n')).not.toContain('salary');
    expect(monthOf(now)).toBeTruthy();
  });
});
