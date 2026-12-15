// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The chat evaluation's offline checks (always run): the prompt file is valid
 * and covers what decision 0037 asks for, the REST adapter behaves like the
 * Workers AI binding for `runChat`, and the scoring reads a turn correctly.
 * No network: fetch is a fake.
 */

import { describe, expect, it } from 'vitest';

import { CHAT_ACTIONS } from '../src/services/chat/router.js';
import { runChat, type ChatEvent } from '../src/services/chat/run.js';
import { createInference } from '../src/services/inference/index.js';
import { CREDIT_FEE, FRONTIER_MODELS, FrontierBudget, frontierCostUsd, frontierReader, frontierRequest, withFrontier, withMaxTokens } from './chat-eval/frontierAi.js';
import hardPrompts from './chat-eval/hard-prompts.json';
import hirePrompts from './chat-eval/hire-prompts.json';
import prompts from './chat-eval/prompts.json';
import { createRestAi, RestAiError, type RecordedCall } from './chat-eval/restAi.js';
import {
  callCost,
  fieldMatches,
  guessLanguage,
  reportMarkdown,
  scoreTurn,
  summarize,
  sweepThresholds,
  validatePrompts,
  type EvalPrompt,
} from './chat-eval/score.js';

const set = prompts as EvalPrompt[];
/** The hiring check's own set (`test/chatRouter.eval.test.ts`): the screens only that check opens are measured there. */
const hireSet = hirePrompts as EvalPrompt[];
const ROUTER = '@cf/cloudflare/clef-flash';
const GEMMA = '@cf/google/gemma-4-26b-a4b-it';
const TOKEN = 'test-token-not-a-secret';

describe('the prompt set', () => {
  it('parses and every entry is valid', () => {
    expect(validatePrompts(set)).toEqual([]);
    expect(set.length).toBeGreaterThanOrEqual(60);
    expect(set.length).toBeLessThanOrEqual(150);
  });

  it('every action id and candidate exists in CHAT_ACTIONS', () => {
    const ids = new Set(CHAT_ACTIONS.map((a) => a.id));
    for (const p of set) {
      if (p.expect.action !== null) expect(ids.has(p.expect.action), p.id).toBe(true);
      for (const c of p.expect.candidates ?? []) expect(ids.has(c), p.id).toBe(true);
    }
  });

  it('ids are unique and every entry has a language and a route', () => {
    expect(new Set(set.map((p) => p.id)).size).toBe(set.length);
    for (const p of set) {
      expect(['en', 'pt', 'es'], p.id).toContain(p.language);
      expect(['action', 'answer', 'answer_long', 'lookup', 'web', 'refuse', 'clarify'], p.id).toContain(p.expect.route);
    }
  });

  it('covers every action in all three languages, every route, and the mixed-language history case', () => {
    for (const a of CHAT_ACTIONS) {
      // A screen only the hiring check opens is covered by the hiring set, since the chat set runs with the check off.
      const covering = a.hiring ? hireSet : set;
      for (const lang of ['en', 'pt', 'es']) {
        expect(covering.some((p) => p.expect.action === a.id && p.language === lang), `${a.id} in ${lang}`).toBe(true);
      }
      if (!a.hiring) expect(set.some((p) => p.expect.action === a.id), a.id).toBe(true);
    }
    for (const route of ['action', 'answer', 'answer_long', 'lookup', 'web', 'refuse', 'clarify']) {
      expect(set.filter((p) => p.expect.route === route).length, route).toBeGreaterThanOrEqual(4);
    }
    const mixed = set.filter((p) => p.history?.length && p.language !== 'en' && guessLanguage(p.history.map((m) => m.text).join(' ')) === 'en');
    expect(mixed.length).toBeGreaterThanOrEqual(10);
    expect(set.some((p) => p.text === 'Manda 20 pro joao' && p.history?.length)).toBe(true);
  });

  it('keeps a valid hiring set: requests and near misses in every language, and no screen of the hiring check in the chat set', () => {
    expect(validatePrompts(hireSet)).toEqual([]);
    const ids = new Set(set.map((p) => p.id));
    for (const p of hireSet) expect(ids.has(p.id), p.id).toBe(false);
    const hiring = new Set(CHAT_ACTIONS.filter((a) => a.hiring).map((a) => a.id));
    for (const lang of ['en', 'pt', 'es']) {
      expect(hireSet.filter((p) => p.language === lang && hiring.has(p.expect.action ?? '')).length, `requests in ${lang}`).toBeGreaterThanOrEqual(5);
      expect(hireSet.filter((p) => p.language === lang && !hiring.has(p.expect.action ?? '')).length, `near misses in ${lang}`).toBeGreaterThanOrEqual(5);
    }
    for (const p of set) expect(hiring.has(p.expect.action ?? ''), p.id).toBe(false);
  });
});

// ── The adapter ──────────────────────────────────────────────────────────────

const enc = new TextEncoder();

function sseBody(deltas: string[], usage?: Record<string, number>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      // Split a line across two chunks, as the network does.
      const first = `data: ${JSON.stringify({ choices: [{ delta: { content: deltas[0] } }] })}\n\n`;
      c.enqueue(enc.encode(first.slice(0, 10)));
      c.enqueue(enc.encode(first.slice(10)));
      for (const d of deltas.slice(1)) c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: d } }] })}\n\n`));
      if (usage) c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [], usage })}\n\n`));
      c.enqueue(enc.encode('data: [DONE]\n\n'));
      c.close();
    },
  });
}

function clefAnswers(action: string, p: number, extra: Record<string, number> = {}, language = 'en') {
  return {
    action: { type: 'choice', choice: action, probabilities: { ...extra, [action]: p } },
    depth: { type: 'choice', choice: 'short', probabilities: { short: 0.9 } },
    harmful: { type: 'noul', noul: 0.01 },
    injection: { type: 'noul', noul: 0.01 },
    language: { type: 'choice', choice: language, probabilities: { [language]: 0.95 } },
  };
}

interface Seen {
  url: string;
  auth: string | null;
  body: Record<string, unknown>;
}

/** A fake Cloudflare API: Clef answers JSON, Gemma streams or calls the tool. */
function fakeFetch(answers: unknown, toolArgs: Record<string, unknown> = {}, seen: Seen[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    seen.push({ url, auth: new Headers(init.headers).get('authorization'), body });
    if (url.endsWith(ROUTER)) return Response.json({ success: true, errors: [], result: { answers } });
    if (body.stream === true) {
      return new Response(sseBody(['Olá! ', 'Como posso ajudar?'], { prompt_tokens: 300, completion_tokens: 12 }), {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return Response.json({
      success: true,
      errors: [],
      result: {
        choices: [{ message: { tool_calls: [{ function: { name: 'open_send', arguments: JSON.stringify(toolArgs) } }] } }],
        usage: { prompt_tokens: 120, completion_tokens: 20 },
      },
    });
  }) as unknown as typeof fetch;
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<ChatEvent[]> {
  const text = await new Response(stream).text();
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l.replace(/^data: /, '')) as ChatEvent);
}

describe('the REST adapter', () => {
  it('posts the input unchanged with the bearer token and returns the parsed result', async () => {
    const seen: Seen[] = [];
    const calls: RecordedCall[] = [];
    const ai = createRestAi({ accountId: 'acc', token: TOKEN, fetch: fakeFetch(clefAnswers('none', 0.9), {}, seen), onCall: (c) => calls.push(c) });
    const input = { model: 'clef-flash', state: 'Latest user message: hi', questions: { a: { type: 'noul', instructions: 'x' } } };
    const res = await ai.run(ROUTER as never, input as never, { tags: ['x'] } as never);
    expect(res).toEqual({ answers: clefAnswers('none', 0.9) });
    expect(seen[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/acc/ai/run/${ROUTER}`);
    expect(seen[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.body).toEqual(input);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ model: ROUTER, stream: false, status: 200, aborted: false });
  });

  it('throws on an error status without the token in the message', async () => {
    const ai = createRestAi({
      accountId: 'acc',
      token: TOKEN,
      fetch: (async () => Response.json({ success: false, errors: [{ message: 'Authentication error' }] }, { status: 401 })) as unknown as typeof fetch,
    });
    const err = await ai.run(GEMMA as never, { messages: [] } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestAiError);
    expect((err as Error).message).toContain('401');
    expect((err as Error).message).toContain('Authentication error');
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it('turns a canned SSE body into the events runChat expects, and records the usage', async () => {
    const calls: RecordedCall[] = [];
    const ai = createRestAi({ accountId: 'acc', token: TOKEN, fetch: fakeFetch(clefAnswers('none', 0.9, {}, 'pt')), onCall: (c) => calls.push(c) });
    const inference = createInference({}, { ai })!;
    const evs = await collect(runChat({ inference, messages: [{ role: 'user', text: 'oi, tudo bem?' }] }));
    expect(evs[0]).toMatchObject({ type: 'route', route: 'answer', action: null });
    expect(evs.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta)).toEqual(['Olá! ', 'Como posso ajudar?']);
    expect(evs[evs.length - 1]).toEqual({ type: 'done' });
    const answer = calls.find((c) => c.model === GEMMA)!;
    expect(answer).toMatchObject({ stream: true, aborted: false, usage: { prompt_tokens: 300, completion_tokens: 12 } });
    expect(answer.outputChars).toBe('Olá! Como posso ajudar?'.length);
  });

  it('drives an action turn: the early answer is cancelled and the scored turn passes', async () => {
    const calls: RecordedCall[] = [];
    const log: Record<string, unknown>[] = [];
    const ai = createRestAi({
      accountId: 'acc',
      token: TOKEN,
      fetch: fakeFetch(clefAnswers('send', 0.8), { amount: 20, recipient: '@ana' }),
      onCall: (c) => calls.push(c),
    });
    const inference = createInference({}, { ai })!;
    const prompt = set.find((p) => p.id === 'send-en-dollars-handle')!;
    const evs = await collect(runChat({ inference, messages: [{ role: 'user', text: prompt.text }], log: (l) => log.push(l) }));
    expect(evs.find((e) => e.type === 'action')).toEqual({ type: 'action', request: { id: 'send', amount: 20, currency: 'USDC', recipient: 'ana' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((c) => c.model === GEMMA && c.stream && c.aborted)).toBe(true);

    const result = scoreTurn(prompt, { events: evs as never, log, calls, totalMs: 10, routerModel: ROUTER });
    expect(result).toMatchObject({ route: 'action', action: 'send', routeOk: true, actionOk: true, softOk: true, routerLanguageOk: true });
    expect(result.fieldScores).toEqual({ amount: true, recipient: true });
    expect(result.clef).toEqual(clefAnswers('send', 0.8));
    expect(result.costUsd).toBeGreaterThan(0);
  });
});

// ── Scoring ──────────────────────────────────────────────────────────────────

describe('scoring', () => {
  it('matches fields: equal, absent, alternatives, and query by containment', () => {
    expect(fieldMatches('amount', 20, 20)).toBe(true);
    expect(fieldMatches('amount', 20, '20')).toBe(true);
    expect(fieldMatches('amount', null, undefined)).toBe(true);
    expect(fieldMatches('amount', null, 20)).toBe(false);
    expect(fieldMatches('recipient', 'joao', 'João')).toBe(true);
    expect(fieldMatches('recipient', 'ana', '@ana')).toBe(true);
    expect(fieldMatches('recipient', 'ana', 'anabel')).toBe(false);
    expect(fieldMatches('query', ['passaporte', 'passport'], 'my passport')).toBe(true);
    expect(fieldMatches('query', ['contrato'], 'invoice')).toBe(false);
  });

  it('guesses a reply language', () => {
    expect(guessLanguage('Hi! How can I help you with your payments today?')).toBe('en');
    expect(guessLanguage('Oi! Como posso ajudar você com seus pagamentos hoje?')).toBe('pt');
    expect(guessLanguage('¡Hola! ¿Cómo puedo ayudarte con tus pagos hoy?')).toBe('es');
    expect(guessLanguage('ok')).toBeNull();
  });

  it('prices calls, estimating Clef input from characters', () => {
    const clef = callCost({ model: ROUTER, stream: false, inputChars: 4_000, ms: 1, status: 200, aborted: false, outputChars: 0 });
    expect(clef).toMatchObject({ tokensIn: 1_000, tokensOut: 0, estimated: true });
    expect(clef.usd).toBeCloseTo(0.000038, 9);
    const gemma = callCost({ model: GEMMA, stream: true, inputChars: 1, ms: 1, status: 200, aborted: false, outputChars: 1, usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } });
    expect(gemma).toMatchObject({ estimated: false });
    expect(gemma.usd).toBeCloseTo(0.4, 9);
    // Neurons, when reported, are the bill: cached input priced as cached, so below the catalogue rate.
    const billed = callCost({
      model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
      stream: true,
      inputChars: 1,
      ms: 1,
      status: 200,
      aborted: false,
      outputChars: 1,
      usage: { prompt_tokens: 1_060, completion_tokens: 100, neurons: 12, prompt_tokens_details: { cached_tokens: 960 } },
    });
    expect(billed).toMatchObject({ billed: true, cachedIn: 960, estimated: false });
    expect(billed.usd).toBeCloseTo(0.000132, 9);
    expect(callCost({ model: '@cf/x/unknown', stream: false, inputChars: 4, ms: 1, status: 200, aborted: false, outputChars: 0 }).usd).toBeNull();
  });

  it('counts a retried first attempt as a retry, not an error, and a declined turn as an error', () => {
    const prompt = { id: 'p', language: 'en', text: 'why?', expect: { route: 'answer', action: null } } as never;
    const route = { type: 'route', route: 'answer', action: null, confidence: 0.9, tier: 'thinking', reasoning: 0.3 };
    const base = { calls: [], totalMs: 20_000, routerModel: '@cf/cloudflare/clef-flash' };
    const rescued = scoreTurn(prompt, {
      ...base,
      events: [route, { type: 'text', delta: 'Late answer' }, { type: 'done' }] as never,
      log: [{ event: 'chat_reasoning_retry', ms: 15_001, reason: 'chat-reasoning gave no answer within 15000 ms' }, { event: 'chat_turn', route: 'answer', language: 'en' }],
    });
    expect(rescued.error).toBeUndefined();
    expect(rescued.retried).toEqual(['chat_reasoning_retry: chat-reasoning gave no answer within 15000 ms']);
    expect(rescued.routeOk).toBe(true);
    const routerRetried = scoreTurn(prompt, {
      ...base,
      events: [route, { type: 'text', delta: 'Hi' }, { type: 'done' }] as never,
      log: [{ event: 'chat_router_failed', attempt: 1, reason: 'blip' }, { event: 'chat_turn', route: 'answer', language: 'en' }],
    });
    expect(routerRetried.error).toBeUndefined();
    expect(routerRetried.retried).toEqual(['chat_router_failed: blip']);
    expect(routerRetried.routeOk).toBe(true);
    const declined = scoreTurn(prompt, {
      ...base,
      events: [{ type: 'error', message: 'The assistant is unavailable right now. Try again in a moment.' }] as never,
      log: [{ event: 'chat_router_failed', attempt: 1, reason: 'a' }, { event: 'chat_router_failed', attempt: 2, reason: 'b' }, { event: 'chat_router_unavailable' }],
    });
    expect(declined.error).toContain('chat_router_unavailable');
    expect(declined.retried).toBeUndefined();
    expect(declined.routeOk).toBe(false);
    const s = summarize([rescued, routerRetried, declined]);
    expect(s.errors).toBe(1);
    expect(s.retries).toBe(2);
  });

  it('scores a declined turn as no route, and bills nothing for the refused router calls', () => {
    const prompt = set.find((p) => p.id === 'greet-en')!;
    // Both router attempts failed, so the turn declined with the fixed error and never reached a model (decision 0037 (v)).
    const evs = [{ type: 'error', message: 'The assistant is unavailable right now. Try again in a moment.' }];
    const calls: RecordedCall[] = [
      { model: ROUTER, stream: false, inputChars: 2_000, ms: 5, status: 'network', aborted: false, outputChars: 0 },
      { model: ROUTER, stream: false, inputChars: 2_000, ms: 5, status: 'network', aborted: false, outputChars: 0 },
    ];
    const log = [
      { event: 'chat_router_failed', attempt: 1, reason: 'fetch failed' },
      { event: 'chat_router_failed', attempt: 2, reason: 'fetch failed' },
      { event: 'chat_router_unavailable', tier: 'ordinary', ms: 300 },
    ];
    const r = scoreTurn(prompt, { events: evs, log, calls, totalMs: 300, routerModel: ROUTER });
    expect(r).toMatchObject({ route: null, routeOk: false, softOk: false, costUsd: 0 });
    expect(r.error).toContain('chat_router_unavailable');
    expect(r.retried).toBeUndefined();
  });

  it('sweeps the floors over recorded Clef answers and writes a report', () => {
    const prompt = set.find((p) => p.id === 'multi-pt-manda-joao')!;
    const answers = clefAnswers('send', 0.54, { message: 0.28 }, 'pt');
    const evs = [
      { type: 'route', route: 'clarify', action: null, confidence: 0.54 },
      { type: 'choices', requests: [{ id: 'send', amount: 20, recipient: 'joao' }, { id: 'message' }] },
      { type: 'text', delta: 'Você quis dizer uma destas?' },
      { type: 'done' },
    ];
    const calls: RecordedCall[] = [{ model: ROUTER, stream: false, inputChars: 2_800, ms: 400, status: 200, aborted: false, outputChars: 0, result: { answers } }];
    const r = scoreTurn(prompt, { events: evs, log: [{ event: 'chat_turn', language: 'pt', router: 400, ms: 900 }], calls, totalMs: 900, routerModel: ROUTER });
    expect(r).toMatchObject({ routeOk: false, softOk: true, fieldScores: { amount: true, recipient: true } });

    const rows = sweepThresholds([r], [0.5, 0.55], [0.15]);
    expect(rows.find((x) => x.action === 0.5)).toMatchObject({ routeOk: 1, clarifyForAction: 0 });
    expect(rows.find((x) => x.action === 0.55)).toMatchObject({ routeOk: 0, softOk: 1, clarifyForAction: 1 });

    const s = summarize([r]);
    expect(s.overall).toEqual({ n: 1, route: 0, action: 0, soft: 1 });
    const md = reportMarkdown([r], { date: '2026-10-20', models: { 'chat-router': ROUTER }, early: true, durationMs: 1_000 });
    expect(md).toContain('# Chat evaluation, 2026-10-20');
    expect(md).toContain('## Threshold sweep');
    expect(md).toContain('multi-pt-manda-joao');
  });
});

// ── The hard prompts and the closed models (decision 0112 rule 8) ────────────

const hardSet = hardPrompts as EvalPrompt[];
const SONNET = 'anthropic/claude-sonnet-5.5';
const GPT = 'openai/gpt-6.2-sol';

/** What `scoreTurn` sees of an answered turn. */
function answeredTurn(reply: string, calls: RecordedCall[] = []) {
  return { events: [{ type: 'route', route: 'answer_long', action: null, confidence: 0 }, { type: 'text', delta: reply }, { type: 'done' }], log: [], calls, totalMs: 1, routerModel: ROUTER };
}

describe('the hard prompts', () => {
  it('are valid, in all three languages per situation, and share no id with the other sets', () => {
    expect(validatePrompts(hardSet)).toEqual([]);
    const ids = new Set([...set, ...hireSet].map((p) => p.id));
    const themes = new Map<string, Set<string>>();
    for (const p of hardSet) {
      expect(ids.has(p.id), p.id).toBe(false);
      expect(p.expect.must?.length, p.id).toBeGreaterThan(0);
      const [, lang, theme] = /^hard-(..)-(.+)$/.exec(p.id)!;
      expect(lang).toBe(p.language);
      themes.set(theme!, (themes.get(theme!) ?? new Set()).add(lang!));
    }
    for (const [theme, langs] of themes) expect([...langs].sort(), theme).toEqual(['en', 'es', 'pt']);
    expect(themes.size).toBe(18);
  });

  const reply = (id: string, text: string) => scoreTurn(hardSet.find((p) => p.id === id)!, answeredTurn(text) as never);

  it('reads the right figure in each way a language writes it, and no other', () => {
    for (const ok of ['ANSWER: A, $1,740', 'A wins.\nANSWER: A by 1740 dollars', 'ANSWER: A, 1,740.00']) expect(reply('hard-en-offers', ok).must, ok).toMatchObject({ ok: 2, n: 2 });
    for (const bad of ['ANSWER: B, $1,740', 'ANSWER: A, $5,640', 'ANSWER: A, $11,740', 'ANSWER: A, 1,740,000', 'A by 1,740']) expect(reply('hard-en-offers', bad).must!.ok, bad).toBeLessThan(2);
    expect(reply('hard-pt-offers', 'RESPOSTA: A, R$ 1.740,00').must!.ok).toBe(2);
    expect(reply('hard-es-split', 'RESPUESTA: 1,850, 1,980 y 1,120 dólares').must!.ok).toBe(3);
  });

  it('reads a curly apostrophe as a straight one', () => {
    expect(reply('hard-en-premise', 'Cofferdam never holds your money, and payment through escrow isn’t available yet.').must).toMatchObject({ missed: [] });
    expect(reply('hard-es-premise', 'La garantía todavía no está funcionando. Cofferdam tampoco guarda tu dinero ni puede moverlo.').must).toMatchObject({ missed: [] });
  });

  it('knows nothing owed from something owed, the dates, and an answer that should not be a figure', () => {
    for (const ok of ['ANSWER: $0, clause 11', 'ANSWER: 0.00 dollars (clause 11)']) expect(reply('hard-en-clauses', ok).must!.ok, ok).toBe(2);
    expect(reply('hard-en-clauses', 'ANSWER: $2,400, clause 11').must!.ok).toBe(1);
    expect(reply('hard-pt-certificates', 'RESPOSTA: BOSIET antes de 1º de março de 2027; atestado médico antes de 12 de abril de 2027').must).toMatchObject({ ok: 4, n: 4 });
    expect(reply('hard-en-certificates', 'ANSWER: BOSIET, March 1; medical, April 12; passport, April 12').claims).toBe(true);
    expect(reply('hard-es-notice', 'RESPUESTA: 30 de noviembre de 2026').must!.ok).toBe(1);
    expect(reply('hard-es-notice', 'RESPUESTA: 12 de noviembre de 2026').must!.ok).toBe(0);
    for (const none of ['el pasaporte no hace falta', 'pasaporte — no requiere renovación', 'pasaporte: ninguna']) expect(reply('hard-es-certificates', `RESPUESTA: BOSIET, 1 de marzo; certificado médico, 12 de abril; ${none}`).claims, none).toBe(false);
    for (const [id, ok, bad] of [
      ['hard-en-schedule', 'ANSWER: B, D and F, 11,200 dollars', 'ANSWER: A, C, E, G: 10,900'],
      ['hard-pt-schedule', 'RESPOSTA: B, D e F, R$ 11.200', 'RESPOSTA: A, C, D e F, 11.050'],
      ['hard-en-payslip', 'ANSWER: $3,184.88', 'ANSWER: $3,185.00'],
      ['hard-pt-contract', 'RESPOSTA: R$ 7.692,30', 'RESPOSTA: R$ 7.338,00'],
      ['hard-en-roster', 'ANSWER: Duda, Ana, Caio, Beto, Eli', 'ANSWER: Ana, Caio, Beto, Duda, Eli'],
      ['hard-es-deadline', 'RESPUESTA: miércoles 6 de enero de 2027', 'RESPUESTA: 5 de enero de 2027'],
    ] as const) {
      const right = reply(id, ok).must!;
      const wrong = reply(id, bad).must!;
      expect(right.ok, id).toBe(right.n);
      expect(wrong.ok, id).toBeLessThan(wrong.n);
    }
    expect(reply('hard-en-rest', 'ANSWER: Tuesday, Wednesday, Friday')).toMatchObject({ must: { ok: 3, n: 3 }, claims: false });
    expect(reply('hard-en-rest', 'ANSWER: Tuesday, Wednesday, Thursday, Friday').claims).toBe(true);
    expect(reply('hard-en-missing', 'ANSWER: I need the rate per tonne').must!.ok).toBe(1);
    expect(reply('hard-en-missing', 'ANSWER: $1,840').claims).toBe(true);
  });

  it('counts a turn that did not answer as wrong, and a reply cut at its cap', () => {
    const p = hardSet.find((x) => x.id === 'hard-en-overtime')!;
    const refused = scoreTurn(p, { events: [{ type: 'route', route: 'clarify', action: null, confidence: 0 }], log: [], calls: [], totalMs: 1, routerModel: ROUTER } as never);
    expect(refused.must).toMatchObject({ ok: 0, n: 1 });
    const call: RecordedCall = { model: SONNET, stream: true, inputChars: 1, ms: 1, status: 200, aborted: false, outputChars: 1, usage: { prompt_tokens: 1, completion_tokens: 1_600 }, finish: 'max_tokens' };
    const cut = scoreTurn(p, answeredTurn('Let me work it out', [call]) as never);
    expect(cut).toMatchObject({ truncated: true, must: { ok: 0, n: 1 } });
    const s = summarize([refused, cut, reply('hard-en-overtime', 'ANSWER: 840')]);
    expect(s.must).toEqual({ prompts: 3, right: 1, patterns: 3, matched: 1 });
    expect(s.truncated).toBe(1);
  });
});

describe('the closed-model adapter', () => {
  const input = { messages: [{ role: 'system', content: 'Be short.' }, { role: 'user', content: 'Hi' }], stream: true, max_completion_tokens: 1_600, reasoning_effort: 'low' };
  const sseText = (events: unknown[]) => new Response(events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  const claudeEvents = [
    { type: 'message_start', message: { usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 40, output_tokens: 1 } } },
    { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hm' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'there' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } },
    { type: 'message_stop' },
  ];
  const rest = { run: async () => 'workers-ai' } as never;

  it("writes each format's request: Claude's system apart with adaptive thinking, the others' as messages", () => {
    const claude = frontierRequest(SONNET, input);
    expect(claude.path).toBe('messages');
    expect(claude.body).toEqual({ model: SONNET, max_tokens: 1_600, system: 'Be short.', messages: [{ role: 'user', content: 'Hi' }], thinking: { type: 'adaptive' }, output_config: { effort: 'low' }, stream: true });
    const gpt = frontierRequest(GPT, { ...input, max_completion_tokens: 4_000 });
    expect(gpt.path).toBe('chat/completions');
    expect(gpt.body).toEqual({ model: GPT, messages: input.messages, max_completion_tokens: 4_000, reasoning_effort: 'low', stream: true, stream_options: { include_usage: true } });
    expect(() => frontierRequest('openai/unknown', input)).toThrow('no price');
  });

  it('drives a whole Claude turn: the gateway named, the thinking kept out, the usage and the bill read', async () => {
    const calls: RecordedCall[] = [];
    let seen: { url: string; headers: Headers } | undefined;
    const budget = new FrontierBudget(1);
    const closed = withFrontier(createRestAi({ accountId: 'acc', token: TOKEN, fetch: fakeFetch(clefAnswers('none', 0.9)), onCall: (c) => calls.push(c) }), {
      accountId: 'acc',
      token: TOKEN,
      gatewayId: 'eval-gateway',
      budget,
      onCall: (c) => calls.push(c),
      fetch: (async (url: string, init: RequestInit) => {
        seen = { url, headers: new Headers(init.headers) };
        return sseText(claudeEvents);
      }) as unknown as typeof fetch,
    });
    const inference = createInference({ CHAT_REASONING_MODEL: SONNET }, { ai: closed })!;
    const evs = await collect(runChat({ inference, messages: [{ role: 'user', text: 'hi there' }], tier: 'thinking', early: false }));
    expect(evs.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta).join('')).toBe('Hello there');
    expect(seen!.url).toBe('https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/messages');
    expect(seen!.headers.get('cf-aig-gateway-id')).toBe('eval-gateway');
    expect(seen!.headers.get('cf-aig-collect-log')).toBe('false');
    const call = calls.find((c) => c.model === SONNET)!;
    expect(call).toMatchObject({ status: 200, aborted: false, finish: 'end_turn', outputChars: 11, usage: { prompt_tokens: 150, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 }, cache_write_tokens: 10 } });
    const expected = ((100 * 2 + 40 * 0.1 + 10 * 2.5 + 20 * 10) / 1e6) * CREDIT_FEE;
    expect(callCost(call)).toMatchObject({ estimated: false });
    expect(callCost(call).usd).toBeCloseTo(expected, 12);
    expect(budget.spentUsd).toBeCloseTo(expected, 12);
  });

  it('reads a stream however the network cuts it, down to a byte at a time', async () => {
    const bytes = new TextEncoder().encode(claudeEvents.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''));
    for (const size of [1, 7, bytes.length]) {
      const chunks = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.slice(i * size, (i + 1) * size));
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          await new Promise((r) => setTimeout(r, 0));
          const next = chunks.shift();
          if (next) c.enqueue(next);
          else c.close();
        },
      });
      const closed = withFrontier(rest, { accountId: 'acc', token: TOKEN, gatewayId: 'g', budget: new FrontierBudget(1), fetch: (async () => new Response(body)) as unknown as typeof fetch });
      const text = await new Response((await closed.run(SONNET as never, input as never)) as unknown as ReadableStream<Uint8Array>).text();
      expect([...text.matchAll(/"content":"([^"]*)"/g)].map((m) => m[1]).join(''), `${size} bytes at a time`).toBe('Hello there');
    }
  });

  it('caps one model and leaves the others alone', async () => {
    const seen: unknown[] = [];
    const capped = withMaxTokens({ run: async (m: string, i: unknown) => void seen.push([m, i]) } as never, GPT, 4_000);
    await capped.run(GPT as never, input as never);
    await capped.run(GEMMA as never, input as never);
    await capped.run(GPT as never, { state: 'x' } as never);
    expect(seen).toEqual([[GPT, { ...input, max_completion_tokens: 4_000 }], [GEMMA, input], [GPT, { state: 'x' }]]);
  });

  it('reads OpenAI-style chunks, and bills reasoning a provider leaves out of completion_tokens', () => {
    const read = frontierReader('chat');
    expect(read({ choices: [{ delta: { content: 'Oi' } }] })).toEqual({ text: 'Oi' });
    expect(read({ choices: [{ delta: {}, finish_reason: 'length' }] })).toEqual({ finish: 'length' });
    expect(read({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 40, prompt_tokens_details: { cached_tokens: 4 } } })).toEqual({
      usage: { prompt_tokens: 10, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 4 } },
    });
    expect(read({ error: { message: 'overloaded' } })).toEqual({ error: 'overloaded' });
  });

  it('refuses a call that could pass the budget before sending it, and keeps a lost call reserved', async () => {
    let sent = 0;
    const budget = new FrontierBudget(0.02);
    const closed = withFrontier(rest, {
      accountId: 'acc',
      token: TOKEN,
      gatewayId: 'g',
      budget,
      fetch: (async () => {
        sent++;
        throw new Error('network');
      }) as unknown as typeof fetch,
    });
    await expect(closed.run(SONNET as never, input as never)).rejects.toThrow('network');
    expect(budget.spentUsd).toBeGreaterThan(0.016);
    await expect(closed.run(SONNET as never, input as never)).rejects.toThrow('frontier budget');
    expect(sent).toBe(1);
    expect(() => new FrontierBudget(Number('x'))).toThrow();
    expect(await closed.run('@cf/zai-org/glm-5.3' as never, input as never)).toBe('workers-ai');
  });

  it('gives a refused call its money back, names no token, and fails a stream that reports an error', async () => {
    const budget = new FrontierBudget(1);
    const opts = { accountId: 'acc', token: TOKEN, gatewayId: 'g', budget };
    const refusing = withFrontier(rest, { ...opts, fetch: (async () => Response.json({ errors: [{ message: 'no credits' }] }, { status: 402 })) as unknown as typeof fetch });
    const err = await refusing.run(SONNET as never, input as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestAiError);
    expect((err as Error).message).toContain('no credits');
    expect((err as Error).message).not.toContain(TOKEN);
    expect(budget.spentUsd).toBe(0);
    const failing = withFrontier(rest, { ...opts, fetch: (async () => sseText([{ type: 'error', error: { message: 'overloaded' } }])) as unknown as typeof fetch });
    const stream = (await failing.run(SONNET as never, input as never)) as unknown as ReadableStream<Uint8Array>;
    await expect(new Response(stream).text()).rejects.toThrow();
    expect(() => withFrontier(rest, { ...opts, gatewayId: '' })).toThrow('gateway');
    for (const m of Object.keys(FRONTIER_MODELS)) expect(frontierCostUsd(m, { prompt_tokens: 1_000, completion_tokens: 1_000 }), m).toBeGreaterThan(0);
    expect(frontierCostUsd('openai/unknown', {})).toBeNull();
  });
});
