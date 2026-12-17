// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's tool step (workspace decision 0134 rule 5 (b), phase 2): the router's lookup check, the `lookup` turn on
 * the agents' loop over `chat-tool`, the tools a tier is offered, the request's zone and locale, the meter's price and
 * the route behind `CHAT_TOOLS`. Every fact is the agent eval's made-up person (`agent-eval/fixtures.ts`).
 */

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import type { Env } from '../src/env.js';
import { chatToolStep, chatToolsOn, createChatRoutes } from '../src/routes/chat.js';
import { toolOwnerOf } from '../src/services/agents/execute.js';
import type { AgentTools } from '../src/services/agents/run.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { asksToShow, CHAT_ACTIONS, decideRoute, LOOKUP_QUESTION, ROUTER_THRESHOLDS, routerQuestions } from '../src/services/chat/router.js';
import { ChatRequestError, parseChatRequest, runChat, type ChatEvent, type ChatInference, type ChatTurnUsage } from '../src/services/chat/run.js';
import { CHAT_TOOL_LIMITS, CHAT_TOOL_NAMES, LOOKUP_RULES, lookupSystem, nowLine, ORDINARY_TOOL_NAMES } from '../src/services/chat/tools.js';
import { usageDelta, type ChatUsageDelta, type ChatUsageStore } from '../src/services/chatUsageStore.js';
import { createInference, InferenceTimeout, OPS, resolveModel, type InferenceCall, type InferenceOp } from '../src/services/inference/index.js';
import type { ToolResult } from '../src/tools/types.js';
import type { ToolDeps } from '../src/tools/types.js';
import { fixtureSources, nowIn, OWNER_ROOT } from './agent-eval/fixtures.js';

const ACCOUNT = '0x' + 'ab'.repeat(20);
const ZONE = 'America/Sao_Paulo';
const NOW = nowIn(ZONE);
const ENV = { ENVIRONMENT: 'development' } as unknown as Env;

const user = (text: string) => [{ role: 'user' as const, text }];

function clef(lookup: number, action = 'none', actionP = 0.8) {
  return {
    answers: {
      action: { choice: action, probabilities: { [action]: actionP } },
      depth: { choice: 'short', probabilities: { short: 0.9 } },
      harmful: { noul: 0.01 },
      injection: { noul: 0.01 },
      language: { choice: 'en', probabilities: { en: 0.97 } },
      lookup: { noul: lookup },
    },
  };
}

function toolCall(name: string, args: unknown, id = `c_${name}`) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}
const stepCalls = (...calls: ReturnType<typeof toolCall>[]) => ({
  choices: [{ message: { content: '', tool_calls: calls } }],
  usage: { prompt_tokens: 1_000, completion_tokens: 50 },
});
const stepText = (text: string) => ({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 1_200, completion_tokens: 80 } });

interface Call {
  op: InferenceOp;
  input: Record<string, unknown>;
  variant?: string;
}

/** The strict gateway's DLP block as the Workers AI binding throws it (`isStrictBlock`). */
function dlpBlock(): Error {
  const err = new Error('2030: Request content blocked due to DLP policy violations');
  err.name = 'AiGatewayError';
  return err;
}

/** A fake seam: Clef's answers, then the `chat-tool` steps in order (an Error step throws); any other op answers plain text. */
function fakeInference(router: unknown, steps: unknown[], calls: Call[] = []): ChatInference {
  const queue = [...steps];
  return {
    async model(op, variant) {
      return variant ? OPS[op].variants![variant]!.model : OPS[op].model;
    },
    async run(op, input, call: InferenceCall = {}) {
      calls.push({ op, input, ...(call.variant ? { variant: call.variant } : {}) });
      if (op === 'chat-router') return router;
      if (op === 'chat-tool') {
        const next = queue.shift() ?? stepText('');
        if (next instanceof Error) throw next;
        return next;
      }
      return { response: 'plain answer' };
    },
  };
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<ChatEvent[]> {
  const text = await new Response(stream).text();
  return text.split('\n\n').filter(Boolean).map((l) => JSON.parse(l.replace(/^data: /, '')) as ChatEvent);
}
const texts = (evs: ChatEvent[]) => evs.flatMap((e) => (e.type === 'text' ? [e.delta] : [])).join('');

function deps(): ToolDeps {
  return {
    now: () => NOW,
    inference: () => null,
    stores: () => ({ registry: null, listings: null, tokenIndex: null, listingIndex: null }) as never,
    usageStore: () => null,
    ledger: () => null,
    person: () => fixtureSources(ZONE, 'week'),
    waitUntil: () => {},
    log: () => {},
  };
}

/** The real tool step over the gateway and the made-up person. */
const realStep = () => chatToolStep(ENV, deps(), { ...toolOwnerOf(OWNER_ROOT), zone: ZONE, locale: 'pt-BR' }, () => NOW);

describe('the router: the lookup check', () => {
  it('asks the lookup question only when the tool step is on', () => {
    expect(routerQuestions(CHAT_ACTIONS)).not.toHaveProperty('lookup');
    expect(routerQuestions(CHAT_ACTIONS, { lookup: true }).lookup).toEqual({ type: 'noul', instructions: LOOKUP_QUESTION });
  });

  it('routes a question about the person’s own records to lookup at its floor', () => {
    expect(decideRoute(clef(0.8).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true })).toMatchObject({ route: 'lookup', action: null, confidence: 0.8 });
    expect(decideRoute(clef(ROUTER_THRESHOLDS.lookup - 0.01).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true }).route).toBe('answer');
  });

  it('ignores the lookup answer when the tool step is off, so the measured routes stand', () => {
    expect(decideRoute(clef(0.99, 'my_schedule', 0.9).answers).route).toBe('action');
    expect(decideRoute(clef(0.99).answers).route).toBe('answer');
  });

  it('routes retired shortcut actions to lookup/answer when CHAT_TOOLS is on', () => {
    expect(decideRoute(clef(0.8, 'my_schedule', 0.9).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true }).route).toBe('lookup');
    expect(decideRoute(clef(0.8, 'filter_activity', 0.9).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true }).route).toBe('lookup');
    expect(decideRoute(clef(0.8, 'send', 0.9).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true }).route).toBe('lookup');
    expect(decideRoute(clef(0.2, 'send', 0.9).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true }).route).toBe('answer');
  });

  it('refuses before it looks up', () => {
    const a = clef(0.9).answers;
    expect(decideRoute({ ...a, harmful: { noul: 0.9 } }, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true }).route).toBe('refuse');
  });
});

/**
 * The founder's rule (2026-12-15, workspace decision 0134's change log): with the tool step on, a request to SEE
 * something opens the screen, a QUESTION about the person's records is answered in the chat. At least ten of each per
 * language family; the prompts the live eval runs are in `test/chat-eval/prompts.json` (`show-*`, `ask-*`).
 */
const SHOW = {
  en: [
    'show my payments',
    'open my schedule',
    'show my schedule for this week',
    'Show me my shifts',
    'can you show my payments from Uber?',
    'please open the payments',
    'pull up my schedule for next week',
    'I want to see my payments',
    'can I see my schedule?',
    'display my shifts for this month',
    'yes, show me my payments from August',
    'list my payments from September',
    'take me to my schedule',
    'view my schedule',
  ],
  pt: [
    'mostra minha escala',
    'mostra meus pagamentos do iFood',
    'abre minha escala do mês',
    'me mostra meus turnos da semana',
    'abre os pagamentos',
    'quero ver minha escala',
    'posso ver meus pagamentos?',
    'por favor, abre minha escala',
    'sim, mostra meus pagamentos de agosto',
    'exibe minha escala de dezembro',
    'lista meus pagamentos de setembro',
    'me mostre a minha escala da semana que vem',
    'mostra o calendário',
  ],
  es: [
    'muéstrame mi horario de esta semana',
    'ver mis pagos de Rappi',
    'abre mi horario',
    'sí, muéstrame mis pagos de agosto',
    'muestra mis turnos del mes',
    'enséñame mis pagos',
    'quiero ver mi horario',
    '¿me muestras mis pagos de septiembre?',
    'por favor abre mis pagos',
    'ábreme el horario de la semana',
    'mira mis pagos de noviembre',
    '¿puedes mostrarme mi horario?',
  ],
} as const;
const ASK = {
  en: [
    'how much money did we make last week?',
    'am I working Saturday?',
    'how much did I get paid this week',
    'when is my next shift?',
    'do I work tomorrow?',
    'what did I earn in March?',
    'did I get paid today?',
    'is Saturday a day off for me?',
    'when am I next off',
    'how many hours am I working this week?',
    'what needs me',
    "can you check if I'm working Saturday?",
    'show me how much I made this week',
    'where can I see my shifts?',
  ],
  pt: [
    'quanto recebi essa semana?',
    'quanto dinheiro eu ganhei essa semana?',
    'eu trabalho no sábado?',
    'trabalho amanhã?',
    'quando é meu próximo turno?',
    'qual é minha próxima folga?',
    'o que está precisando de mim?',
    'quanto eu recebi em março?',
    'recebi alguma coisa hoje?',
    'estou de folga no domingo?',
    'mostra quanto eu ganhei essa semana',
    'vê se eu trabalho sábado',
    'como vejo minha escala?',
  ],
  es: [
    '¿cuánto dinero gané esta semana?',
    '¿trabajo el sábado?',
    '¿cuándo es mi próximo turno?',
    '¿qué tengo pendiente?',
    '¿cuánto me pagaron este mes?',
    '¿tengo turno mañana?',
    '¿estoy libre el domingo?',
    '¿cuál es mi próximo día libre?',
    '¿me pagaron hoy?',
    'a ver si trabajo el sábado',
    'muéstrame cuánto gané esta semana',
    '¿dónde veo mis pagos?',
  ],
} as const;

describe('the router: a request to see against a question (asksToShow)', () => {
  for (const lang of ['en', 'pt', 'es'] as const) {
    it(`reads ${lang} requests to see as show`, () => {
      expect(SHOW[lang].length).toBeGreaterThanOrEqual(10);
      expect(SHOW[lang].filter((t) => !asksToShow(t))).toEqual([]);
    });
    it(`reads ${lang} questions as not show`, () => {
      expect(ASK[lang].length).toBeGreaterThanOrEqual(10);
      expect(ASK[lang].filter((t) => asksToShow(t))).toEqual([]);
    });
  }

  it('reads nothing into empty or wordless text', () => {
    expect(asksToShow('')).toBe(false);
    expect(asksToShow('?!')).toBe(false);
    expect(asksToShow('ok')).toBe(false);
  });

  it('opens the native schedule card when asked to show schedule, and routes payments show requests to lookup', () => {
    // decision 0134's eval: "show my schedule for this week" scored lookup 0.92 with my_schedule 0.94.
    expect(decideRoute(clef(0.92, 'my_schedule', 0.94).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true, show: true })).toMatchObject({ route: 'action', action: 'my_schedule', confidence: 0.94 });
    // Payments show/list requests route to `lookup` (`my_payments` tool), never the retired `filter_activity` pill.
    expect(decideRoute(clef(0.88, 'filter_activity', 0.97).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true, show: true }).route).toBe('lookup');
    expect(decideRoute(clef(0.2, 'filter_activity', 0.97).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true, show: true }).route).toBe('lookup');
    // A question about the same records stays a lookup ("am I working Saturday?": lookup 0.89, my_schedule 0.96).
    expect(decideRoute(clef(0.89, 'my_schedule', 0.96).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true, show: false }).route).toBe('lookup');
  });

  it('never opens a screen by itself: below the action floor, or with no screen chosen, a show request is still a lookup', () => {
    expect(decideRoute(clef(0.8, 'my_schedule', 0.4).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true, show: true }).route).toBe('lookup');
    expect(decideRoute(clef(0.8).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true, show: true }).route).toBe('lookup');
    // Under the lookup floor, only the native schedule card opens; retired pills do not.
    expect(decideRoute(clef(0.3, 'my_schedule', 0.94).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true, show: true })).toMatchObject({ route: 'action', action: 'my_schedule' });
    expect(decideRoute(clef(0.8, 'send', 0.9).answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, { lookup: true, show: true }).route).toBe('lookup');
  });

  it('opens the screen in a real turn for a show request and answers a question with the tool step', async () => {
    const calls: Call[] = [];
    const shown = await collect(runChat({ inference: fakeInference(clef(0.92, 'my_schedule', 0.94), [], calls), messages: user('show my schedule for this week'), tier: 'ordinary', tools: realStep(), now: () => NOW }));
    expect(shown[0]).toMatchObject({ type: 'route', route: 'action', action: 'my_schedule' });
    expect(calls.some((c) => c.op === 'chat-tool')).toBe(false);

    const asked = await collect(runChat({ inference: fakeInference(clef(0.89, 'my_schedule', 0.96), [stepText('Yes, 09:00 to 13:00.')]), messages: user('am I working Saturday?'), tier: 'ordinary', tools: realStep(), now: () => NOW }));
    expect(asked[0]).toMatchObject({ type: 'route', route: 'lookup', action: null });
    expect(texts(asked)).toBe('Yes, 09:00 to 13:00.');
  });

  it('keeps the measured routes when the tool step is off, whatever the words', async () => {
    const evs = await collect(runChat({ inference: fakeInference(clef(0.89, 'my_schedule', 0.96), []), messages: user('am I working Saturday?'), tier: 'ordinary', now: () => NOW }));
    expect(evs[0]).toMatchObject({ type: 'route', route: 'action', action: 'my_schedule' });
  });
});

describe('the request: zone and locale', () => {
  const base = { account: ACCOUNT, messages: user('hi') };
  it('takes an IANA zone and a BCP 47 locale, both optional', () => {
    expect(parseChatRequest(base)).toMatchObject({ zone: null, locale: null });
    expect(parseChatRequest({ ...base, zone: 'America/Sao_Paulo', locale: 'pt-BR' })).toMatchObject({ zone: 'America/Sao_Paulo', locale: 'pt-BR' });
  });
  it('refuses what is not one', () => {
    for (const zone of ['Mars/Olympus', 7, '../etc', 'x'.repeat(65)]) expect(() => parseChatRequest({ ...base, zone })).toThrow(ChatRequestError);
    for (const locale of ['pt_BR!', 3, 'english please']) expect(() => parseChatRequest({ ...base, locale })).toThrow(ChatRequestError);
  });
});

describe('the seam: chat-tool and its Ordinary variant', () => {
  it('runs Thinking on DeepSeek and Ordinary on Gemma, each pinned apart', async () => {
    expect(await resolveModel({}, 'chat-tool')).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1214');
    expect(await resolveModel({}, 'chat-tool', 0, 'ordinary')).toBe('@cf/google/gemma-4-26b-a4b-it');
    expect(await resolveModel({ CHAT_TOOL_ORDINARY_MODEL: '@cf/x/y' }, 'chat-tool', 0, 'ordinary')).toBe('@cf/x/y');
    // An op with no variant keeps its own model.
    expect(await resolveModel({}, 'chat-answer', 0, 'ordinary')).toBe(OPS['chat-answer'].model);
  });

  it('calls the variant’s model through the strict gateway, cache skipped and no log kept, tagged with the op', async () => {
    const seen: { model: string; options: Record<string, any> }[] = [];
    const inference = createInference({ AI_GATEWAY_ID: 'strict' }, { ai: { run: async (model: string, _i: unknown, options: unknown) => (seen.push({ model, options: options as Record<string, any> }), {}) } as never })!;
    await inference.run('chat-tool', {}, { variant: 'ordinary' });
    expect(seen[0]!.model).toBe('@cf/google/gemma-4-26b-a4b-it');
    expect(seen[0]!.options.gateway).toMatchObject({ id: 'strict', skipCache: true, collectLog: false });
    expect(seen[0]!.options.tags).toContain('op:chat-tool');
  });
});

describe('the tools a lookup is offered', () => {
  it('offers Thinking the read tools and Ordinary the three my_* reads, through the gateway in the chat session', () => {
    const step = realStep();
    expect(step.tools('thinking').list().map((t) => t.name).sort()).toEqual([...CHAT_TOOL_NAMES].sort());
    expect(step.tools('ordinary').list().map((t) => t.name).sort()).toEqual([...ORDINARY_TOOL_NAMES].sort());
  });

  it('never offers or runs a draft, a company tool or an invented name', async () => {
    const tools = realStep().tools('thinking');
    for (const name of ['draft_job', 'get_plan', 'nope']) expect((await tools.call(name, {})).status).toBe('error');
    expect((await realStep().tools('ordinary').call('explain', { topic: 'fees' })).error).toBe('not_allowed');
  });

  it('reads the owner’s records in their zone, and answers no identifier', async () => {
    const r = await realStep().tools('ordinary').call('my_payments', { period: 'week', direction: 'in' });
    expect(r.status).toBe('ok');
    const json = JSON.stringify(r);
    expect(json).toMatch(/400\.5/);
    expect(json).not.toContain(OWNER_ROOT.slice(2, 12));
  });
});

describe('a lookup turn', () => {
  it('runs the loop on chat-tool, streams the answer as text and the reads’ cards as card events', async () => {
    const calls: Call[] = [];
    const turns: ChatTurnUsage[] = [];
    const logs: Record<string, unknown>[] = [];
    const inference = fakeInference(clef(0.9), [stepCalls(toolCall('my_payments', { period: 'week', direction: 'in' }), toolCall('hand_off', { intent: 'add_money' })), stepText('You received 400.5 USDC this week.')], calls);
    const evs = await collect(runChat({ inference, messages: user('how much money did we make this week'), tier: 'thinking', tools: realStep(), now: () => NOW, log: (l) => logs.push(l), onTurn: (u) => turns.push(u) }));
    expect(evs[0]).toMatchObject({ type: 'route', route: 'lookup', action: null, tier: 'thinking' });
    expect(texts(evs)).toBe('You received 400.5 USDC this week.');
    const cards = evs.filter((e) => e.type === 'card');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ doc: { card: 'hand_off', v: 1 } });
    expect(evs.at(-1)).toEqual({ type: 'done' });

    const tool = calls.filter((c) => c.op === 'chat-tool');
    expect(tool).toHaveLength(2);
    expect(tool[0]!.variant).toBeUndefined();
    expect(tool[0]!.input).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: CHAT_TOOL_LIMITS.thinking.maxTokens });
    // The conversation in place of an instruction, under the chat's system prompt with the lookup rules and the zone.
    const msgs = tool[0]!.input.messages as { role: string; content: string }[];
    expect(msgs[0]!.content).toContain(LOOKUP_RULES);
    expect(msgs[0]!.content).toContain(ZONE);
    expect(msgs[1]).toEqual({ role: 'user', content: 'how much money did we make this week' });
    // The owner never reaches the model.
    expect(JSON.stringify(tool.map((c) => c.input))).not.toContain(OWNER_ROOT.slice(2, 12));
    // The last step answers with the tools off; no everyday answer ran.
    expect(calls.some((c) => c.op === 'chat-answer' || c.op === 'chat-reasoning')).toBe(false);

    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ route: 'lookup', model: '@cf/deepseek-ai/deepseek-v4.1-flash-1214', tokensIn: 2_200, tokensOut: 130 });
    expect(turns[0]!.microUsd).toBe(Math.round(2_200 * 0.3 + 130 * 1.2));
    // No text, argument or result in a log line.
    const logged = JSON.stringify(logs);
    expect(logged).not.toContain('400.5');
    expect(logged).not.toContain('how much');
    expect(logs.find((l) => l.event === 'chat_turn')).toMatchObject({ route: 'lookup', lookup: 'done', tool_steps: 2 });
  });

  it('holds Ordinary to Gemma’s restricted read step: the variant, its thinking off, at most two calls', async () => {
    const calls: Call[] = [];
    const inference = fakeInference(
      clef(0.9),
      [
        stepCalls(toolCall('my_payments', { period: 'week', direction: 'in' }, 'a'), toolCall('my_schedule', { range: 'week' }, 'b'), toolCall('my_jobs', {}, 'c')),
        stepText('Done.'),
      ],
      calls,
    );
    const ran: string[] = [];
    const base = realStep();
    const step = {
      ...base,
      tools: (tier: 'ordinary' | 'thinking') => {
        const t = base.tools(tier);
        return { ...t, call: async (name: string, args: unknown): Promise<ToolResult> => (ran.push(name), t.call(name, args)) } satisfies AgentTools;
      },
    };
    const evs = await collect(runChat({ inference, messages: user('what needs me'), tier: 'ordinary', tools: step, now: () => NOW }));
    expect(texts(evs)).toBe('Done.');
    expect(ran).toEqual(['my_payments', 'my_schedule']);
    const tool = calls.filter((c) => c.op === 'chat-tool');
    expect(tool.every((c) => c.variant === 'ordinary')).toBe(true);
    expect(tool[0]!.input).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
    const offered = ((tool[0]!.input.tools as { function: { name: string } }[]) ?? []).map((t) => t.function.name);
    expect(offered).not.toContain('explain');
    expect(offered).not.toContain('hand_off');
    // Past the two calls the tools are off: the second step is told to answer.
    expect(tool[1]!.input.tools).toBeUndefined();
  });

  it('answers the fixed empty reply when the loop says nothing, and keeps the turn on a failed read', async () => {
    const inference = fakeInference(clef(0.9), [stepText('')]);
    const evs = await collect(runChat({ inference, messages: user('am I working Saturday?'), tier: 'ordinary', tools: realStep(), now: () => NOW }));
    expect(evs[0]).toMatchObject({ route: 'lookup' });
    expect(texts(evs)).toMatch(/couldn't put an answer together/);
  });

  // The security review of 2026-12-14: a lookup that threw partway was never charged, so a person could spend the loop's
  // reads for free by making its last step fail.
  for (const [name, failure] of [
    ['a timeout', () => new InferenceTimeout('chat-tool', 1)],
    ['a strict block', dlpBlock],
  ] as const) {
    it(`meters a lookup whose loop throws partway (${name}), once`, async () => {
      const turns: ChatTurnUsage[] = [];
      const inference = fakeInference(clef(0.9), [stepCalls(toolCall('my_payments', { period: 'week', direction: 'in' })), failure()]);
      const evs = await collect(runChat({ inference, messages: user('how much this week?'), tier: 'thinking', tools: realStep(), now: () => NOW, onTurn: (u) => turns.push(u) }));
      expect(evs.some((e) => e.type === 'error' || e.type === 'notice')).toBe(true);
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ route: 'lookup', model: '@cf/deepseek-ai/deepseek-v4.1-flash-1214', tokensIn: 1_000, tokensOut: 50 });
      expect(turns[0]!.microUsd).toBe(Math.round(1_000 * 0.3 + 50 * 1.2));
      expect(turns[0]!.router.called).toBe(true);
    });
  }

  it('meters an answer whose stream breaks partway, with the use it reported', async () => {
    const turns: ChatTurnUsage[] = [];
    const enc = new TextEncoder();
    const broken = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('data: {"response":"Half","usage":{"prompt_tokens":900,"completion_tokens":20}}\n\n'));
      },
      pull(c) {
        c.error(new Error('stream reset'));
      },
    });
    const inference: ChatInference = {
      async model(op, variant) {
        return variant ? OPS[op].variants![variant]!.model : OPS[op].model;
      },
      async run(op) {
        if (op === 'chat-router') return clef(0.1);
        return broken;
      },
    };
    const evs = await collect(runChat({ inference, messages: user('tell me about escrows'), early: false, onTurn: (u) => turns.push(u) }));
    expect(evs.at(-1)).toMatchObject({ type: 'error' });
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ route: 'answer', model: OPS['chat-answer'].model, tokensIn: 900, tokensOut: 20 });
    expect(usageDelta(turns[0]!, 0).estimatedMicroUsd).toBeGreaterThan(0);
  });

  it('never looks up without the tool step', async () => {
    const calls: Call[] = [];
    const inference = fakeInference(clef(0.99), [], calls);
    const evs = await collect(runChat({ inference, messages: user('how much did I make'), early: false }));
    expect(evs[0]).toMatchObject({ route: 'answer' });
    expect(calls.some((c) => c.op === 'chat-tool')).toBe(false);
    expect(calls.find((c) => c.op === 'chat-router')!.input.questions).not.toHaveProperty('lookup');
  });
});

describe('the lookup prompt', () => {
  it('names today in the person’s zone and what the tools can read', () => {
    const at = Date.parse('2026-12-19T15:00:00Z');
    expect(nowLine('America/Sao_Paulo', at)).toContain('Saturday, December 19, 2026');
    expect(nowLine('Not/AZone', at)).toContain('UTC');
    const s = lookupSystem('BASE', null, at, [{ name: 'my_payments', title: 'My payments' }]);
    expect(s.startsWith('BASE\n\n')).toBe(true);
    expect(s).toContain('my_payments (My payments)');
  });
});

describe('the meter: a lookup priced call by call', () => {
  it('prefers the loop’s own price to the neurons and the tokens', () => {
    const base = { route: 'lookup' as const, model: '@cf/deepseek-ai/deepseek-v4.1-flash-1214', tokensIn: 10_000, tokensOut: 100, neurons: null, router: { model: '@cf/cloudflare/clef-flash', called: true, tokensIn: 100, estimated: false } };
    expect(usageDelta({ ...base, microUsd: 123 }, 0).modelMicroUsd).toBe(123);
    expect(usageDelta(base, 0).modelMicroUsd).toBe(Math.round(10_000 * 0.3 + 100 * 1.2));
  });
});

describe('POST /v1/chat with CHAT_TOOLS', () => {
  function app(env: Record<string, unknown>, inference: ChatInference) {
    const h = new Hono();
    h.route(
      '/v1/chat',
      createChatRoutes({
        attestationMaxAgeMs: 3_600_000,
        now: () => NOW,
        authorityCheck: async () => ({ status: 'not_found' }),
        authorityMemo: createAuthorityMemo({ edge: null }),
        inference: () => inference,
        toolDeps: () => deps(),
      }),
    );
    return (body: unknown) => h.request('/v1/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env as never);
  }

  it('is on only for exactly "on"', () => {
    expect(chatToolsOn({ CHAT_TOOLS: 'on' })).toBe(true);
    for (const v of [undefined, 'off', 'true', 'ON']) expect(chatToolsOn({ CHAT_TOOLS: v })).toBe(false);
  });

  it('builds the chat session after the gate and answers a lookup from the account’s own records', async () => {
    const calls: Call[] = [];
    const inference = fakeInference(clef(0.9), [stepCalls(toolCall('my_payments', { period: 'week', direction: 'in' })), stepText('400.5 USDC came in.')], calls);
    const res = await app({ ENVIRONMENT: 'development', CHAT_TOOLS: 'on' }, inference)({ account: ACCOUNT, messages: user('how much this week?'), zone: ZONE, locale: 'pt-BR' });
    expect(res.status).toBe(200);
    const evs = await collect(res.body!);
    expect(evs[0]).toMatchObject({ route: 'lookup' });
    expect(texts(evs)).toBe('400.5 USDC came in.');
    // The read's result went back to the model, reduced: totals, no account.
    const second = calls.filter((c) => c.op === 'chat-tool')[1]!.input.messages as { role: string; content: string }[];
    const toolMsg = second.find((m) => m.role === 'tool')!;
    expect(toolMsg.content).toMatch(/400\.5/);
    expect(JSON.stringify(second)).not.toContain(ACCOUNT.slice(2, 12));
  });

  it('keeps the chat as it was with CHAT_TOOLS off', async () => {
    const calls: Call[] = [];
    const inference = fakeInference(clef(0.9), [], calls);
    const res = await app({ ENVIRONMENT: 'development', CHAT_TOOLS: 'off' }, inference)({ account: ACCOUNT, messages: user('how much this week?') });
    const evs = await collect(res.body!);
    expect(evs[0]).toMatchObject({ route: 'answer' });
    expect(calls.some((c) => c.op === 'chat-tool')).toBe(false);
  });

  it('charges the account and the plane for a lookup that throws after its reads', async () => {
    const recorded: { account: string; delta: ChatUsageDelta }[] = [];
    const store: ChatUsageStore = {
      record: async (account, _m, delta) => void recorded.push({ account, delta }),
      read: async () => null,
      recordGlobal: async (_m, delta) => void recorded.push({ account: 'global', delta }),
      readGlobal: async () => null,
    };
    const inference = fakeInference(clef(0.9), [stepCalls(toolCall('my_payments', { period: 'week', direction: 'in' })), new InferenceTimeout('chat-tool', 1)]);
    const h = new Hono();
    h.route(
      '/v1/chat',
      createChatRoutes({
        attestationMaxAgeMs: 3_600_000,
        now: () => NOW,
        authorityCheck: async () => ({ status: 'not_found' }),
        authorityMemo: createAuthorityMemo({ edge: null }),
        inference: () => inference,
        toolDeps: () => deps(),
        usageStore: () => store,
      }),
    );
    const res = await h.request(
      '/v1/chat',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: ACCOUNT, messages: user('how much this week?'), zone: ZONE }) },
      { ENVIRONMENT: 'development', CHAT_TOOLS: 'on' } as never,
    );
    const evs = await collect(res.body!);
    expect(evs.at(-1)).toMatchObject({ type: 'error' });
    await new Promise((r) => setTimeout(r, 0));
    expect(recorded.map((r) => r.account.toLowerCase())).toEqual([ACCOUNT, 'global']);
    for (const r of recorded) {
      // The Ordinary loop's first step on Gemma, priced call by call, and the router's call on top.
      expect(r.delta).toMatchObject({ turns: 1, tokensIn: 1_000, tokensOut: 50, routerCalls: 1, model: OPS['chat-tool'].variants!.ordinary!.model });
      expect(r.delta.modelMicroUsd).toBeGreaterThan(0);
      expect(r.delta.estimatedMicroUsd).toBeGreaterThanOrEqual(r.delta.modelMicroUsd);
    }
  });

  it('refuses a bad zone before any model call', async () => {
    const calls: Call[] = [];
    const res = await app({ ENVIRONMENT: 'development', CHAT_TOOLS: 'on' }, fakeInference(clef(0.9), [], calls))({ account: ACCOUNT, messages: user('hi'), zone: 'Nowhere/Land' });
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
