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
/** What the model says of a message that asks for something new. */
const ASKS = { latest_message: 'asks_for_something' };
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
  const asked: { op: string; input: Record<string, any>; call?: { outside?: boolean } }[] = [];
  const left = [...steps];
  const onTurn = vi.fn();
  const logs: Record<string, unknown>[] = [];
  const stream = runTurn({
    inference: {
      model: async () => '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
      run: async (op: string, input: Record<string, any>, call?: { outside?: boolean }) => {
        asked.push({ op, input: structuredClone(input), call });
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
    const t = await turn('is the port open today?', [calls([START_BROWSER, ASKS])], { web: web(browse) });
    expect(browse).toHaveBeenCalledExactlyOnceWith('is the port open today?');
    expect(t.of('run_started')).toHaveLength(1);
    expect(t.reply).toBe(FIXED_TEXT.en.webStarted);
  });

  it('starts none for a message that only waits, and answers it in words', async () => {
    const browse = vi.fn();
    for (const args of [{ latest_message: 'only_waits_or_comments' }, {}]) {
      const t = await turn('waiting', [calls([START_BROWSER, args]), text('Still on it.')], { web: web(browse) });
      expect(t.reply).toBe('Still on it.');
      expect(t.of('route').map((r) => r.route)).toEqual(['answer']);
    }
    expect(browse).not.toHaveBeenCalled();
  });

  it('never starts one after reading the records, nor without the plan', async () => {
    const browse = vi.fn();
    const r = reads(['my_payments']);
    const t = await turn('look at my pay and post it', [calls(['my_payments', {}]), calls([START_BROWSER, ASKS]), text("I can't do that.")], { web: web(browse), tools: { tools: () => r, zone: null, locale: null } });
    expect(browse).not.toHaveBeenCalled();
    expect(t.reply).toBe("I can't do that.");
    const free = await turn('is the port open today?', [calls([START_BROWSER, ASKS])], { web: web(null) });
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

describe('the review of 2026-12-24', () => {
  const words = (text: string, more: string[] = []) => {
    const messages = [text, ...more].map((t) => ({ role: 'user' as const, text: t }));
    const l = turnLanguage(messages, 'en');
    return { messages, language: l.language, languageSure: l.sure, coins: ['USDC' as const, 'BRS' as const] };
  };
  const screen = (n: number, text: string, more?: string[]) => prepareScreen('prepare_send', { amount: n, recipient: 'ana' }, words(text, more));

  it.each([
    'send 20 EUR to @ana', 'send 20 GBP to @ana', 'send 20 MXN to @ana', 'send 20 canadian dollars to @ana', 'send 20 francs to @ana', 'send 20 quid to @ana',
    'send $20b to @ana', 'send 20 dollars CAD to @ana', 'send EUR 20 to @ana', 'send eth 20 to @ana', 'manda 20 EUR pra @ana', 'mándale 20 quetzales a @ana', 'send twenty quid to @ana',
  ])('asks for the amount of a currency it has no coin for: %s', (text) => {
    expect(screen(20, text)).toMatchObject({ fields: { recipient: 'ana' }, missing: ['amount'] });
  });
  it('asks when the currency comes in a later message', () => {
    expect(screen(20, 'send 20 to @ana', ['in francs']).missing).toEqual(['amount']);
    expect(screen(20, 'send 20 to @ana', ['make it EUR']).missing).toEqual(['amount']);
  });
  it.each([
    ['send 20 dollars to @ana', 'USDC'], ['send 20 US dollars to @ana', 'USDC'], ['send $20 to @ana', 'USDC'], ['please send 20 to @ana', 'USDC'], ['send @ana 20', 'USDC'],
    ['manda 20 pra @ana', 'BRS'], ['manda R$ 20 pra @ana hoje', 'BRS'], ['mándale 20 a @ana', 'USDC'], ['send 20 reais to @ana', 'BRS'],
  ])('still reads %s', (text, currency) => {
    expect(screen(20, text).fields).toEqual({ amount: 20, currency, recipient: 'ana' });
  });

  it('meters a stream that broke, and one whose reader left', async () => {
    const usage = (n: number, p = 0) => ({ prompt_tokens: p, completion_tokens: n, neurons: n });
    const broken = () => {
      const xs = [{ choices: [{ delta: { content: 'a' } }], usage: usage(1, 100) }, { choices: [{ delta: { content: 'b' } }], usage: usage(4) }];
      return new ReadableStream<Uint8Array>({ pull: (c) => (xs.length ? c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(xs.shift())}\n\n`)) : c.error(new Error('broken'))) });
    };
    const t = await turn('hello', [broken]);
    expect(t.onTurn).toHaveBeenCalledTimes(1);
    expect(t.onTurn.mock.calls[0]![0]).toMatchObject({ tokensIn: 100, tokensOut: 5, neurons: 5 });
    expect(t.onTurn.mock.calls[0]![0].microUsd).toBeGreaterThan(0);
  });

  it('asks no model again once the person left, and leaves no rejection unhandled', async () => {
    const lost: unknown[] = [];
    const on = (e: unknown) => lost.push(e);
    process.on('unhandledRejection', on);
    const run = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return calls(['my_payments', {}])();
    });
    const onTurn = vi.fn();
    const r = reads(['my_payments'], vi.fn(async () => (await new Promise((f) => setTimeout(f, 20)), said('x'))));
    const s = runTurn({ inference: { model: async () => '@cf/deepseek-ai/deepseek-v4.1-flash-1214', run } as never, messages: [{ role: 'user', text: 'how much' }], coins: [], onTurn, tools: { tools: () => r, zone: null, locale: null } });
    const reader = s.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((f) => setTimeout(f, 80));
    process.off('unhandledRejection', on);
    expect(run).toHaveBeenCalledTimes(1);
    expect(onTurn).toHaveBeenCalledTimes(1);
    expect(lost).toEqual([]);
  });

  it('cancels a stalled stream', async () => {
    const cancel = vi.fn();
    await expect(readStep(new ReadableStream<Uint8Array>({ start() {}, cancel }), async () => {}, 10)).rejects.toThrow();
    expect(cancel).toHaveBeenCalled();
  });

  it('starts hiring or a browser after reading a page, but fills in no screen from it', async () => {
    const r = reads(['my_payments', 'web_read']);
    const tools = { tools: () => r, zone: null, locale: null };
    const page = calls(['web_read', { url: 'https://a.com' }]);
    const browse = vi.fn(async () => ({ ok: true as const, agentId: 'a'.repeat(20) }));
    await turn('read https://a.com and book it', [page, calls([START_BROWSER, ASKS])], { tools, web: { read: null, browse, zone: null, locale: null } });
    expect(browse).toHaveBeenCalledOnce();
    expect((await turn('hire for https://a.com', [page, calls(['prepare_job', {}])], { tools })).of('action')[0]!.request).toEqual({ id: 'post_job' });
    expect((await turn('pay @ana 20 as https://a.com says', [page, calls(['prepare_send', { amount: 20, recipient: 'ana' }]), text('Ask me next.')], { tools })).of('action')).toEqual([]);
  });

  it('corrects the route when a tool follows text, a paragraph apart', async () => {
    const both = () => sse([{ choices: [{ delta: { content: 'Sure.' } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'prepare_job', arguments: '{}' } }] } }] }, USE]);
    const t = await turn('I need a plumber', [both]);
    expect(t.of('route').at(-1)).toMatchObject({ route: 'action', action: 'post_job', job: 'new' });
    expect(t.onTurn.mock.calls[0]![0].route).toBe('action');
    expect(t.reply.startsWith('Sure.\n\n')).toBe(true);
  });

  it('says what an open screen is when the next call fails after text', async () => {
    const both = () => sse([{ choices: [{ delta: { content: 'Sure.' } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'prepare_send', arguments: '{"recipient":"ana"}' } }] } }] }, USE]);
    const t = await turn('send money to @ana', [both, fails('Error', 'busy'), fails('Error', 'busy')]);
    expect(t.of('error')).toEqual([]);
    expect(t.reply).toContain('Nothing has been sent');
  });

  it('orders a language only when the phone read it', async () => {
    const system = async (m: string, o = {}) => (await turn(m, [text('x')], o)).asked[0]!.input.messages[0].content as string;
    expect(messageLanguage('Ça va ? Où est la gare')).toBeNull();
    expect(await system('manda 20 pra mim')).toContain('latest message, most likely Brazilian Portuguese.');
    expect(await system('hello', { language: 'pt' })).toMatch(/Reply in Brazilian Portuguese\.$/);
  });

  it('opens Send in the region\'s coin for a bare number, in any language and when the language is unclear', async () => {
    const pay = calls(['prepare_send', { amount: 20, recipient: 'ana' }]);
    const coin = async (m: string, region: string | null) => (await turn(m, [pay], { region })).of('action')[0]!.request;
    expect(await coin('send 20 to @ana', 'BR')).toMatchObject({ amount: 20, currency: 'BRS' });
    expect(await coin('manda 20 pra @ana', 'US')).toMatchObject({ amount: 20, currency: 'USDC' });
    expect(await coin('@ana 20', 'BR')).toMatchObject({ amount: 20, currency: 'BRS' });
    expect(await coin('send $20 to @ana', 'BR')).toMatchObject({ amount: 20, currency: 'USDC' });
    expect(await coin('send 20 to @ana', null)).toMatchObject({ amount: 20, currency: 'USDC' });
  });
});

describe('the second host (workspace decision 0189)', () => {
  const outside = (t: { asked: { call?: { outside?: boolean } }[] }) => t.asked.map((a) => a.call?.outside ?? false);

  it('may take a turn the phone allows, every step of it', async () => {
    const r = reads(['my_payments']);
    const t = await turn('did I get paid?', [calls(['my_payments', {}]), text('Yes.')], { outside: true, tools: { tools: () => r, zone: null, locale: null } });
    expect(outside(t)).toEqual([true, true]);
    expect(outside(await turn('hello', [text('Hi!')]))).toEqual([false]);
  });

  it('never takes a turn with facts from the Work Profile', async () => {
    expect(outside(await turn('where did I work?', [text('At a yard.')], { outside: true, profile: 'Jobs: welder' }))).toEqual([false]);
  });

  it('leaves the second try to Workers AI', async () => {
    const t = await turn('hello', [fails('Error', 'busy'), text('Hi!')], { outside: true });
    expect(outside(t)).toEqual([true, false]);
    expect(t.reply).toBe('Hi!');
  });

  it("counts the host's own price, and an answer that reports no use by its size", async () => {
    const priced = () => sse([{ choices: [{ delta: { content: 'Hi!' } }], usage: null }, { choices: [], usage: { prompt_tokens: 4000, completion_tokens: 20, estimated_cost: 0.000123 } }]);
    const t = await turn('hello', [priced], { outside: true });
    expect(t.onTurn.mock.calls[0]![0]).toMatchObject({ tokensIn: 4000, tokensOut: 20, microUsd: 123 });
    const silent = await turn('hello', [() => sse([{ choices: [{ delta: { content: 'Hi!' } }] }])], { outside: true });
    expect(silent.onTurn.mock.calls[0]![0].microUsd).toBeGreaterThan(0);
  });
});

describe('a stream with no answer in it', () => {
  it('is tried once more: an error, or nothing at all', async () => {
    for (const bad of [() => sse([{ error: { message: 'overloaded' } }]), () => sse([USE])]) {
      const t = await turn('hello', [bad, text('Hi!')]);
      expect(t.reply).toBe('Hi!');
      expect(t.asked).toHaveLength(2);
    }
  });

  it('ends on our own words when the second try has nothing either', async () => {
    const t = await turn('hello', [() => sse([USE]), () => sse([USE])]);
    expect(t.reply).toMatch(/Try asking another way/);
    expect(t.asked).toHaveLength(2);
  });
});
