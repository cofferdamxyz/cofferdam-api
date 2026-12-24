// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import type { ToolDescriptor, ToolResult } from '@cofferdam/tools';
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

import type { AgentTools } from '../src/services/agents/run.js';
import { messageLanguage, turnLanguage } from '../src/services/chat/language.js';
import { prepareScreen } from '../src/services/chat/prepare.js';
import { FIXED_TEXT, type ChatEvent, type ChatMessage, type RunChatOptions } from '../src/services/chat/run.js';
import { readStep, runTurn, START_BROWSER } from '../src/services/chat/turn.js';

const sse = (chunks: unknown[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const x of chunks) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(x)}\n\n`));
      c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      c.close();
    },
  });
const USE = { response: '', usage: { prompt_tokens: 100, completion_tokens: 10, neurons: 5 } };
const text = (...parts: string[]) => () => sse([...parts.map((content) => ({ choices: [{ delta: { content } }], usage: { prompt_tokens: 0 } })), USE]);
const calls = (...list: [string, unknown][]) => () =>
  sse([
    ...list.flatMap(([name, args], index) => {
      const json = JSON.stringify(args);
      const cut = Math.ceil(json.length / 2);
      return [
        { choices: [{ delta: { tool_calls: [{ index, id: `c${index}`, function: { name, arguments: '' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index, function: { arguments: json.slice(0, cut) } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index, function: { arguments: json.slice(cut) } }] } }] },
      ];
    }),
    USE,
  ]);
const fails = (name: string, message: string) => () => {
  throw Object.assign(new Error(message), { name });
};

const said = (t: string): ToolResult => ({ status: 'ok', content: [{ type: 'text', text: t }], card: null });
function reads(names: string[], call = vi.fn(async () => said('30.50 USDC in'))): AgentTools & { spy: typeof call } {
  return {
    list: () => names.map((name) => ({ name, title: name, description: name, inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, mark: 'read', budget: 'none', card: null }) as unknown as ToolDescriptor),
    markOf: (n) => (names.includes(n) ? 'read' : null),
    titleOf: (n) => n,
    call,
    spy: call,
  };
}

async function turn(messages: string | ChatMessage[], steps: (() => unknown)[], opts: Partial<RunChatOptions> = {}) {
  const asked: { op: string; input: Record<string, any> }[] = [];
  const left = [...steps];
  const onTurn = vi.fn();
  const logs: Record<string, unknown>[] = [];
  const stream = runTurn({
    inference: {
      model: async () => '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
      run: async (op: string, input: Record<string, any>) => {
        asked.push({ op, input: structuredClone(input) });
        const next = left.shift();
        if (!next) throw new Error('no step left');
        return next();
      },
    } as RunChatOptions['inference'],
    messages: typeof messages === 'string' ? [{ role: 'user', text: messages }] : messages,
    coins: ['USDC', 'BRS'],
    onTurn,
    log: (f) => logs.push(f),
    ...opts,
  });
  const raw = await new Response(stream).text();
  const events = raw.split('\n\n').filter(Boolean).map((l) => JSON.parse(l.slice(6)) as ChatEvent);
  const of = <T extends ChatEvent['type']>(type: T) => events.filter((e): e is Extract<ChatEvent, { type: T }> => e.type === type);
  return { events, of, reply: of('text').map((e) => e.delta).join(''), asked, onTurn, logs, types: events.map((e) => e.type) };
}

describe('one model answers the turn', () => {
  it('streams a plain answer with no router and one call', async () => {
    const t = await turn('what is a rotation?', [text('A rotation', ' is a cycle.')]);
    expect(t.types).toEqual(['route', 'text', 'text', 'done']);
    expect(t.reply).toBe('A rotation is a cycle.');
    expect(t.asked.map((a) => a.op)).toEqual(['chat-tool']);
    expect(t.asked[0]!.input).toMatchObject({ stream: true, reasoning_effort: 'low' });
    expect(t.onTurn).toHaveBeenCalledTimes(1);
    expect(t.onTurn.mock.calls[0]![0]).toMatchObject({ route: 'answer', tokensIn: 100, tokensOut: 10, router: { called: false } });
  });

  it('opens Send with what the person wrote and ends with the code line, asking no model again', async () => {
    const t = await turn('send 20 dollars to @ana', [calls(['prepare_send', { amount: 20, recipient: 'ana' }])]);
    expect(t.types).toEqual(['route', 'action', 'text', 'done']);
    expect(t.of('route')[0]).toMatchObject({ route: 'action', action: 'send' });
    expect(t.of('action')[0]!.request).toEqual({ id: 'send', amount: 20, currency: 'USDC', recipient: 'ana' });
    expect(t.reply).toBe('Send: 20 USDC to @ana. Nothing has been sent. Check the details and confirm there.');
    expect(t.asked).toHaveLength(1);
  });

  it('never lets the model change the amount or the person paid', async () => {
    const t = await turn('send 20 dollars to @ana', [calls(['prepare_send', { amount: 2000, recipient: 'x9' }]), text('How much, and to whom?')]);
    expect(t.of('action')[0]!.request).toEqual({ id: 'send' });
    expect(t.reply).toBe('How much, and to whom?');
  });

  it('prefills a BRS amount only for an app that lists it', async () => {
    const t = await turn('manda 50 reais pra @ana', [calls(['prepare_send', { amount: 50, recipient: 'ana' }]), text('Quanto?')], { coins: [] });
    expect(t.of('action')[0]!.request).toEqual({ id: 'send', recipient: 'ana' });
  });

  it('takes one screen a turn, even from two calls of one step', async () => {
    const t = await turn('send 20 dollars to @ana', [calls(['prepare_send', { amount: 20, recipient: 'ana' }], ['prepare_add_money', { amount: 20 }])]);
    expect(t.of('action')).toHaveLength(1);
  });

  it('answers a question from the records, telling the app the step', async () => {
    const r = reads(['my_payments', 'hand_off']);
    const t = await turn('how much did I earn this week?', [calls(['my_payments', { period: 'week' }]), text('You earned 30.50 USDC.')], { tools: { tools: () => r, zone: 'America/New_York', locale: 'en-US' } });
    expect(t.types).toEqual(['step', 'step', 'route', 'text', 'done']);
    expect(t.reply).toBe('You earned 30.50 USDC.');
    expect(t.asked[0]!.input.tools.map((x: any) => x.function.name)).not.toContain('hand_off');
    expect(t.onTurn.mock.calls[0]![0]).toMatchObject({ tokensIn: 200 });
  });

  it('still answers when it also opened a screen', async () => {
    const r = reads(['my_payments']);
    const t = await turn('how much did I earn, and send 20 dollars to @ana', [calls(['my_payments', {}], ['prepare_send', { amount: 20, recipient: 'ana' }]), text('You earned 30.50 USDC.')], { tools: { tools: () => r, zone: null, locale: null } });
    expect(t.of('action')).toHaveLength(1);
    expect(t.reply).toBe('You earned 30.50 USDC.');
  });
});

describe('hiring and the browser', () => {
  it('opens the hirer flow, with the job new on a first message', async () => {
    const t = await turn('I need a plumber', [calls(['prepare_job', { job: 'same' }])]);
    expect(t.of('route')[0]).toMatchObject({ route: 'action', action: 'post_job', job: 'new' });
    expect(t.of('action')[0]!.request).toEqual({ id: 'post_job' });
  });

  it("asks the hiring flow's own question and draws its card", async () => {
    const card = { card: 'job_draft', v: 1 };
    const t = await turn('I need a plumber', [calls(['prepare_job', {}])], { prepareHiring: async () => ({ question: 'When?', card }) as never });
    expect(t.reply).toBe('When?');
    expect(t.of('card')[0]!.doc).toEqual(card);
    expect(t.of('action')).toHaveLength(0);
  });

  const web = (browse: NonNullable<RunChatOptions['web']>['browse'], read: AgentTools | null = null) => ({ read, browse, zone: null, locale: null });

  it("gives the browser the person's own message", async () => {
    const browse = vi.fn(async () => ({ ok: true as const, agentId: 'a'.repeat(20) }));
    const t = await turn('is the port open today?', [calls([START_BROWSER, {}])], { web: web(browse) });
    expect(browse).toHaveBeenCalledExactlyOnceWith('is the port open today?');
    expect(t.of('run_started')).toHaveLength(1);
    expect(t.reply).toBe(FIXED_TEXT.en.webStarted);
  });

  it('never starts one after reading the records, nor without the plan', async () => {
    const browse = vi.fn();
    const r = reads(['my_payments']);
    const t = await turn('look at my pay and post it', [calls(['my_payments', {}]), calls([START_BROWSER, {}]), text("I can't do that.")], { web: web(browse), tools: { tools: () => r, zone: null, locale: null } });
    expect(browse).not.toHaveBeenCalled();
    expect(t.reply).toBe("I can't do that.");
    const free = await turn('is the port open today?', [calls([START_BROWSER, {}])], { web: web(null) });
    expect(free.reply).toBe(FIXED_TEXT.en.webPro);
  });
});

describe('failures', () => {
  it('tries a failed first call once more, then says it is unavailable', async () => {
    const ok = await turn('hello', [fails('Error', 'busy'), text('Hi!')]);
    expect(ok.reply).toBe('Hi!');
    const bad = await turn('hello', [fails('Error', 'busy'), fails('Error', 'busy')]);
    expect(bad.types).toEqual(['error']);
    expect(bad.onTurn.mock.calls[0]![0]).toMatchObject({ model: null });
  });

  it('tells the person when the strict gateway held the message, with no retry', async () => {
    const t = await turn('my card is …', [fails('AiGatewayError', '2030: Request content blocked due to DLP policy violations')]);
    expect(t.types).toEqual(['route', 'notice', 'text', 'done']);
    expect(t.asked).toHaveLength(1);
  });

  it('keeps an open screen when the next call fails', async () => {
    const t = await turn('send money to @ana', [calls(['prepare_send', { recipient: 'ana' }]), fails('Error', 'busy'), fails('Error', 'busy')]);
    expect(t.types).toEqual(['route', 'action', 'text', 'done']);
    expect(t.reply).toContain('Nothing has been sent');
  });

  it('fails a stream that stalls', async () => {
    await expect(readStep(new ReadableStream<Uint8Array>({ start() {} }), async () => {}, 20)).rejects.toThrow();
  });

  it('logs no text, argument or name', async () => {
    const t = await turn('send 20 dollars to @ana', [calls(['prepare_send', { amount: 20, recipient: 'ana' }])]);
    expect(JSON.stringify(t.logs)).not.toMatch(/ana|dollars|20 /);
  });
});

describe('what the person wrote', () => {
  it('reads the language from the words, and is unsure without them', () => {
    expect(messageLanguage('manda 20 pra @ana')).toBe('pt');
    expect(messageLanguage('envíale 20 a @ana')).toBe('es');
    expect(turnLanguage([{ role: 'user', text: '20' }], 'pt')).toEqual({ language: 'pt', sure: false });
  });

  it('leaves a bare amount empty while the language is unsure, and a name that is no handle', () => {
    const w = { messages: [{ role: 'user' as const, text: 'ana 20' }], language: 'en' as const, languageSure: false, coins: ['USDC' as const] };
    expect(prepareScreen('prepare_send', { amount: 20, recipient: 'ana' }, w)).toMatchObject({ fields: { recipient: 'ana' }, missing: ['amount'], dropped: 'language_unsure' });
    const name = { ...w, messages: [{ role: 'user' as const, text: 'pay João Silva 20 dollars' }], languageSure: true };
    expect(prepareScreen('prepare_send', { amount: 20, recipient: 'João Silva' }, name)).toMatchObject({ missing: ['recipient'], dropped: 'recipient_not_handle' });
  });
});
