// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** The chat's second host (workspace decision 0189; `src/services/inference/deepinfra.ts`). */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { dataUses } from '../src/routes/privacy.js';
import { callMicroUsd, usageOf } from '../src/services/agents/run.js';
import { isStrictBlock } from '../src/services/chat/run.js';
import { clearHostRest, DEEPINFRA_MODELS, HOST_REST_MS, HOST_START_MS, OUTSIDE_OPS } from '../src/services/inference/deepinfra.js';
import { clearPinCache, createInference, DOCUMENT_OPS, OPS, outsideHostOf, type AiBinding, type InferenceEnv, type InferenceOp } from '../src/services/inference/index.js';

const ON: InferenceEnv = { AI_GATEWAY_ID: 'cofferdam-strict', AI_GATEWAY_DOCUMENTS_ID: 'cofferdam-documents', CHAT_HOST: 'deepinfra' };
const answer = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 10, completion_tokens: 2, estimated_cost: 0.000004 } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const BLOCK = { success: false, name: 'AiGatewayError', httpCode: 424, internalCode: 2030, message: 'Request content blocked due to DLP policy violations' };

beforeEach(() => {
  clearHostRest();
  clearPinCache();
});

function seam(fetched: (init: RequestInit) => Response | Promise<Response>, env = ON, o: { outside?: boolean } = { outside: true }) {
  const out: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const home: string[] = [];
  const logs: Record<string, unknown>[] = [];
  let at = 1_000_000;
  const ai = {
    run: async (model: string) => {
      home.push(model);
      return answer('from Workers AI');
    },
    fetch: async (url: string, init: RequestInit) => {
      out.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) as Record<string, unknown> });
      return fetched(init);
    },
  } as unknown as AiBinding;
  const inference = createInference(env, { ai, now: () => at, log: (f) => logs.push(f), ...o })!;
  return { inference, out, home, logs, pass: (ms: number) => (at += ms) };
}

const text = (r: unknown) => (r as ReturnType<typeof answer>).choices[0]!.message.content;

describe('where a call goes', () => {
  it('sends the same model to DeepInfra through the strict gateway, with nothing cached or logged and no key', async () => {
    const s = seam(() => json(answer('hi')));
    expect(text(await s.inference.run('chat-tool', { messages: [], reasoning_effort: 'low' }))).toBe('hi');
    expect(s.home).toEqual([]);
    expect(s.out[0]!.url).toBe('https://workers-binding.ai/ai-gateway/gateways/cofferdam-strict/custom-deepinfra/v1/openai/chat/completions');
    expect(s.out[0]!.headers).toEqual({ 'content-type': 'application/json', 'cf-aig-skip-cache': 'true', 'cf-aig-collect-log': 'false', 'cf-aig-metadata': '{"op":"chat-tool"}' });
    expect(s.out[0]!.body).toEqual({ messages: [], reasoning_effort: 'low', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214' });
    // The model is still the pinned one to everybody who asks.
    expect(await s.inference.model('chat-tool')).toBe(OPS['chat-tool'].model);
  });

  it('stays on Workers AI unless the setting, the gateway and the caller all say so', async () => {
    const stays = async (env: InferenceEnv, o: { outside?: boolean }, call = {}) => {
      const s = seam(() => json(answer('hi')), env, o);
      await s.inference.run('chat-tool', { messages: [] }, call);
      return s.out.length === 0 && s.home.length === 1;
    };
    expect(await stays({ ...ON, CHAT_HOST: undefined }, { outside: true })).toBe(true);
    expect(await stays({ ...ON, CHAT_HOST: 'workers-ai' }, { outside: true })).toBe(true);
    expect(await stays({ ...ON, AI_GATEWAY_ID: undefined }, { outside: true })).toBe(true);
    expect(await stays(ON, {})).toBe(true);
    expect(await stays(ON, { outside: true }, { outside: false })).toBe(true);
    expect(await stays({ ...ON, CHAT_TOOL_MODEL: '@cf/other/model' }, { outside: true })).toBe(true);
    expect(await stays(ON, {}, { outside: true })).toBe(false);
    expect(outsideHostOf({ CHAT_HOST: 'deepinfra' })).toBeNull();
  });

  it('never sends a document, an embedding or any other op, whatever the caller says', async () => {
    for (const op of DOCUMENT_OPS) expect(OUTSIDE_OPS.has(op)).toBe(false);
    for (const op of Object.keys(OPS) as InferenceOp[]) {
      const s = seam(() => json(answer('hi')));
      await s.inference.run(op, { messages: [] }, { outside: true });
      expect(s.out.length, op).toBe(['chat-tool', 'agent-run', 'agent-browse'].includes(op) ? 1 : 0);
    }
  });

  it('knows the pinned model of each op it may take', () => {
    for (const op of OUTSIDE_OPS) expect(DEEPINFRA_MODELS[OPS[op].model], op).toBeTruthy();
  });
});

describe('when DeepInfra does not answer', () => {
  it.each([401, 402, 403, 408, 429, 500, 503])('moves to Workers AI on %i and leaves DeepInfra alone for a while', async (status) => {
    const s = seam(() => json({ error: { message: 'secret text' } }, status));
    expect(text(await s.inference.run('chat-tool', { messages: [] }))).toBe('from Workers AI');
    await s.inference.run('agent-run', { messages: [] });
    expect(s.out).toHaveLength(1);
    s.pass(HOST_REST_MS);
    await s.inference.run('chat-tool', { messages: [] });
    expect(s.out).toHaveLength(2);
    expect(s.logs[0]).toEqual({ event: 'host_fallback', host: 'deepinfra', op: 'chat-tool', reason: status });
  });

  it('moves one refused request, not the ones after it', async () => {
    const s = seam(() => json({ error: {} }, 400));
    await s.inference.run('chat-tool', { messages: [] });
    await s.inference.run('chat-tool', { messages: [] });
    expect([s.out.length, s.home.length]).toEqual([2, 2]);
  });

  it('moves on an empty answer, a network failure and the gateway failing', async () => {
    for (const bad of [() => json({ choices: [] }), () => json('nope'), () => Promise.reject(new TypeError('network')), () => json({ ...BLOCK, internalCode: 2006 }, 502)]) {
      clearHostRest();
      expect(text(await seam(bad).inference.run('chat-tool', { messages: [] }))).toBe('from Workers AI');
    }
  });

  it('moves when a stream does not start in time', async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const s = seam((init) => new Promise((_, no) => init.signal!.addEventListener('abort', () => ((aborted = true), no(new Error('aborted'))))));
      const got = s.inference.run('chat-tool', { messages: [], stream: true });
      await vi.advanceTimersByTimeAsync(HOST_START_MS);
      expect(text(await got)).toBe('from Workers AI');
      expect(aborted).toBe(true);
      expect(s.logs[0]).toMatchObject({ reason: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a blocked message to no other host', async () => {
    const s = seam(() => json(BLOCK, 424));
    const err = await s.inference.run('chat-tool', { messages: [] }).catch((e: unknown) => e);
    expect(isStrictBlock(err)).toBe(true);
    expect(s.home).toEqual([]);
    expect(s.logs).toEqual([]);
  });

  it('asks nobody else once the caller left', async () => {
    const ctl = new AbortController();
    const s = seam((init) => new Promise((_, no) => init.signal!.addEventListener('abort', () => no(new Error('aborted')))));
    const got = s.inference.run('chat-tool', { messages: [] }, { signal: ctl.signal }).catch((e: unknown) => e);
    await Promise.resolve();
    ctl.abort();
    expect(await got).toBeInstanceOf(Error);
    expect(s.home).toEqual([]);
  });
});

describe('a stream that does not really start', () => {
  const stream = (...parts: string[]) => new Response(parts.join(''), { headers: { 'content-type': 'text/event-stream' } });

  it.each([['nothing'], ['an error', 'data: {"error":{"message":"engine overloaded"}}\n\n', 'data: [DONE]\n\n'], ['only its end', ': ping\n\n', 'data: [DONE]\n\n']])('moves to Workers AI on %s', async (_, ...parts) => {
    const s = seam(() => stream(...parts));
    expect(text(await s.inference.run('chat-tool', { messages: [], stream: true }))).toBe('from Workers AI');
    expect(s.logs[0]).toMatchObject({ event: 'host_fallback', reason: 502 });
  });

  it('takes no keep-alive for a start, and leaves the host alone after', async () => {
    vi.useFakeTimers();
    try {
      let cancelled = false;
      const s = seam((init) => new Response(new ReadableStream({
        start: (c) => {
          c.enqueue(new TextEncoder().encode(': ping\n\n'));
          init.signal!.addEventListener('abort', () => ((cancelled = true), c.error(new Error('aborted'))));
        },
      }), { headers: { 'content-type': 'text/event-stream' } }));
      const got = s.inference.run('chat-tool', { messages: [], stream: true });
      await vi.advanceTimersByTimeAsync(HOST_START_MS);
      expect(text(await got)).toBe('from Workers AI');
      expect(cancelled).toBe(true);
      await s.inference.run('chat-tool', { messages: [], stream: true });
      expect(s.out).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('loses nothing of a stream that did start, cut anywhere', async () => {
    const whole = ': ping\n\ndata: {"choices":[{"delta":{"content":"olá"}}]}\n\ndata: [DONE]\n\n';
    const bytes = new TextEncoder().encode(whole);
    const s = seam(() => new Response(new ReadableStream({ start: (c) => (bytes.forEach((b) => c.enqueue(new Uint8Array([b]))), c.close()) }), { headers: { 'content-type': 'text/event-stream' } }));
    expect(await new Response((await s.inference.run('chat-tool', { messages: [], stream: true })) as ReadableStream).text()).toBe(whole);
  });
});

describe('streams, prices and what the person is told', () => {
  it('returns the stream and asks it to report its use', async () => {
    const s = seam(() => new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream; charset=utf-8' } }));
    expect(await s.inference.run('chat-tool', { messages: [], stream: true })).toBeInstanceOf(ReadableStream);
    expect(s.out[0]!.body.stream_options).toEqual({ include_usage: true });
  });

  it("prices a call by DeepInfra's own figure, and one without it by its tokens", async () => {
    const model = OPS['agent-run'].model;
    expect(callMicroUsd(model, usageOf(answer('hi')))).toBe(4);
    const s = seam(() => json({ choices: answer('hello there').choices }));
    expect(callMicroUsd(model, usageOf(await s.inference.run('agent-run', { messages: [{ role: 'user', content: 'x'.repeat(9_000) }] })))).toBeGreaterThan(0);
    expect(callMicroUsd(model, usageOf({ usage: { prompt_tokens: 1_000_000, completion_tokens: 0, estimated_cost: -1 } }))).toBeGreaterThan(0);
  });

  it('names DeepInfra for the chat alone, and what its terms except', () => {
    const uses = dataUses(ON);
    expect(uses.map((u) => u.host)).toEqual(['deepinfra', 'workers-ai', 'workers-ai', 'workers-ai', 'workers-ai']);
    expect(uses[0]!.kept).toMatch(/law, fraud, security or abuse/);
    expect(dataUses({ ...ON, CHAT_HOST: undefined }).every((u) => u.host === 'workers-ai' && u.kept === 'nowhere')).toBe(true);
  });
});
