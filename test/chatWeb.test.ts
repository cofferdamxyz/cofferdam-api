// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's web step (the founder, 2026-12-15: "we need the browser session to be triggered from chat too, not just
 * routines"): the router's web check and its `web` route, asked only while `COMPUTER_USE` or `WEB_READ` is "on"; a
 * `web` turn that reads its links inline with `web_read`, or starts a browsing run of the thread's bot (its `agentId`,
 * else the account's Coffy) and answers at once with `run_started`; the plan's line on Free; the bot's object accepting
 * the task and running it from its alarm, browsing with the bot's opt-in off and never with the person's own reads; and
 * no log line carrying the message, a link or a host.
 */

import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  RpcTarget: class {},
}));

import { createChatRoutes, startChatBrowse } from '../src/routes/chat.js';
import { AgentDO } from '../src/services/agents/agentDO.js';
import type { AgentPort, AgentPorts, HubPort } from '../src/routes/agents.js';
import { buildRunCard } from '../src/services/agents/card.js';
import { AgentCore, CHAT_TASK_LEAD, chatTaskInstruction, RUN_LEASE_MS, type ExecuteInput } from '../src/services/agents/core.js';
import { agentKey } from '../src/services/agents/seal.js';
import { migrateAgentTables, readAgentRow, readChatTask, type AgentSql } from '../src/services/agents/store.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import {
  asksOnlyToRead,
  CHAT_ACTIONS,
  decideRoute,
  publicLinks,
  ROUTER_THRESHOLDS,
  routerQuestions,
  WEB_QUESTION,
} from '../src/services/chat/router.js';
import { FIXED_TEXT, runChat, type ChatBrowseOutcome, type ChatEvent, type ChatInference, type ChatWebStep } from '../src/services/chat/run.js';
import { OPS, type InferenceOp } from '../src/services/inference/index.js';
import type { AgentTools } from '../src/services/agents/run.js';
import type { ToolDescriptor } from '../src/tools/types.js';

const ACCOUNT = '0x' + 'ab'.repeat(20);
const ROOT = ACCOUNT.toLowerCase();
const COFFY_ID = 'c0ffee00c0ffee00c0ff';
const BOT_ID = 'a1b2c3d4e5f6a7b8c9d0';
const ASK = 'find the opening hours of the Museu do Amanhã on their website';
const LINK_ASK = 'summarise this https://news.example.com/offshore-wind for me';
const T0 = Date.UTC(2026, 11, 15, 12);

const user = (text: string) => [{ role: 'user' as const, text }];

function clef(o: { web?: number; lookup?: number; hire?: number; action?: string; actionP?: number; lang?: 'en' | 'pt' | 'es'; harmful?: number } = {}) {
  const action = o.action ?? 'none';
  return {
    answers: {
      action: { choice: action, probabilities: { [action]: o.actionP ?? 0.8 } },
      depth: { choice: 'short', probabilities: { short: 0.9 } },
      harmful: { noul: o.harmful ?? 0.01 },
      injection: { noul: 0.01 },
      language: { choice: o.lang ?? 'en', probabilities: { [o.lang ?? 'en']: 0.97 } },
      ...(o.web !== undefined ? { web: { noul: o.web } } : {}),
      ...(o.lookup !== undefined ? { lookup: { noul: o.lookup } } : {}),
      ...(o.hire !== undefined ? { hire: { noul: o.hire } } : {}),
    },
  };
}

const stepText = (text: string) => ({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 1_200, completion_tokens: 80 } });
const stepCall = (name: string, args: unknown) => ({
  choices: [{ message: { content: '', tool_calls: [{ id: `c_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
  usage: { prompt_tokens: 1_000, completion_tokens: 50 },
});

interface Call {
  op: InferenceOp;
  input: Record<string, unknown>;
}

function fakeInference(router: unknown, steps: unknown[] = [], calls: Call[] = []): ChatInference {
  const queue = [...steps];
  return {
    async model(op, variant) {
      return variant ? OPS[op].variants![variant]!.model : OPS[op].model;
    },
    async run(op, input) {
      calls.push({ op, input });
      if (op === 'chat-router') return router;
      if (op === 'chat-tool') return queue.shift() ?? stepText('');
      return { response: 'plain answer' };
    },
  };
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<ChatEvent[]> {
  const text = await new Response(stream).text();
  return text.split('\n\n').filter(Boolean).map((l) => JSON.parse(l.replace(/^data: /, '')) as ChatEvent);
}
const texts = (evs: ChatEvent[]) => evs.flatMap((e) => (e.type === 'text' ? [e.delta] : [])).join('');

const descriptor = (name: string, title = name): ToolDescriptor => ({
  name,
  title,
  description: 'd',
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  mark: 'read',
  budget: 'none',
  card: null,
});

/** `web_read` alone, faked: each call answers a page's text and the one-source card. */
function readTools(called: unknown[] = []): AgentTools {
  const all = [descriptor('web_read', 'Read a web page')];
  return {
    list: () => all,
    markOf: (n) => (n === 'web_read' ? 'read' : null),
    titleOf: (n) => (n === 'web_read' ? 'Read a web page' : null),
    call: async (_name, args) => {
      called.push(args);
      return {
        status: 'ok',
        content: [{ type: 'text', text: 'Offshore wind grew in 2026.' }],
        structuredContent: { card: 'web_sources', v: 1, sources: [{ host: 'news.example.com', title: 'Offshore wind' }] },
        card: null,
      };
    },
  };
}

function webStep(over: Partial<ChatWebStep> = {}, started: string[] = []): ChatWebStep {
  return {
    read: readTools(),
    browse: async (task) => (started.push(task), { ok: true, agentId: COFFY_ID }),
    zone: 'UTC',
    locale: 'en',
    ...over,
  };
}

// ── The router ───────────────────────────────────────────────────────────────

describe('the router: the web check', () => {
  const decide = (answers: unknown, opts: Parameters<typeof decideRoute>[3] = {}) => decideRoute(answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, opts);

  it('asks the web question only when the web step is on', () => {
    expect(routerQuestions(CHAT_ACTIONS)).not.toHaveProperty('web');
    expect(routerQuestions(CHAT_ACTIONS, { lookup: true })).not.toHaveProperty('web');
    expect(routerQuestions(CHAT_ACTIONS, { web: true }).web).toEqual({ type: 'noul', instructions: WEB_QUESTION });
    expect(ROUTER_THRESHOLDS.web).toBe(0.6);
  });

  it('routes web at its floor, over an answer and over a lookup', () => {
    expect(decide(clef({ web: 0.8 }).answers, { web: true })).toMatchObject({ route: 'web', action: null, confidence: 0.8 });
    expect(decide(clef({ web: 0.8, lookup: 0.95 }).answers, { web: true, lookup: true }).route).toBe('web');
    expect(decide(clef({ web: ROUTER_THRESHOLDS.web - 0.01 }).answers, { web: true }).route).toBe('answer');
    expect(decide(clef({ web: 0.5, lookup: 0.9 }).answers, { web: true, lookup: true }).route).toBe('lookup');
  });

  it('never routes web with both flags off (the check not asked), whatever the answer says', () => {
    expect(decide(clef({ web: 0.99 }).answers).route).toBe('answer');
    expect(decide(clef({ web: 0.99, lookup: 0.9 }).answers, { lookup: true }).route).toBe('lookup');
  });

  it('comes after the safety checks and the hiring check, and yields to a screen the action question chose', () => {
    expect(decide(clef({ web: 0.9, harmful: 0.9 }).answers, { web: true }).route).toBe('refuse');
    expect(decide(clef({ web: 0.9, hire: 0.9 }).answers, { web: true, hireFloor: 0.5 })).toMatchObject({ route: 'action', action: 'post_job' });
    expect(decide(clef({ web: 0.9, action: 'send', actionP: 0.8 }).answers, { web: true })).toMatchObject({ route: 'action', action: 'send' });
    expect(decide(clef({ web: 0.9, action: 'my_schedule', actionP: 0.8 }).answers, { web: true, lookup: true, show: true }).route).toBe('action');
    // Under its floor the screen is no match for a web request.
    expect(decide(clef({ web: 0.9, action: 'send', actionP: 0.3 }).answers, { web: true }).route).toBe('web');
  });
});

describe('the inline read: links and only reading', () => {
  it('finds public https links and nothing else', () => {
    expect(publicLinks(LINK_ASK)).toEqual(['https://news.example.com/offshore-wind']);
    expect(publicLinks('read https://a.example.org/x, then https://b.example.org/y.')).toHaveLength(2);
    for (const t of ['http://news.example.com/x', 'https://localhost/x', 'https://192.168.0.1/x', 'https://intranet/x', 'https://printer.local/x', 'https://u:p@site.example.com/', 'no link here']) {
      expect(publicLinks(t), t).toEqual([]);
    }
  });

  it('reads a link only when the message asks to read it, in three languages', () => {
    expect(asksOnlyToRead(LINK_ASK)).toBe(true);
    expect(asksOnlyToRead('lê esse link e me diz o que ele fala: https://example.com/edital')).toBe(true);
    expect(asksOnlyToRead('resume este artículo https://example.com/articulo')).toBe(true);
    expect(asksOnlyToRead('what are the opening hours on https://museum.example.org/visit ?')).toBe(true);
    expect(asksOnlyToRead(ASK)).toBe(false);
    expect(asksOnlyToRead('book a table for two on https://restaurant.example.com')).toBe(false);
    expect(asksOnlyToRead('entra em https://loja.example.com.br e compra uma furadeira')).toBe(false);
    expect(asksOnlyToRead('llena el formulario en https://consulado.example.org/cita')).toBe(false);
    expect(asksOnlyToRead('sign in to https://bank.example.com and check my balance')).toBe(false);
  });
});

// ── The turn ─────────────────────────────────────────────────────────────────

describe('a web turn', () => {
  async function turn(text: string, web: ChatWebStep | undefined, router = clef({ web: 0.9 }), steps: unknown[] = [], calls: Call[] = [], logs: Record<string, unknown>[] = []) {
    const evs = await collect(runChat({ inference: fakeInference(router, steps, calls), messages: user(text), early: false, web, log: (l) => logs.push(l) }));
    return { evs, calls, logs };
  }

  it('reads named links inline with web_read alone, streaming the text and the web_sources card', async () => {
    const called: unknown[] = [];
    const started: string[] = [];
    const { evs, calls } = await turn(LINK_ASK, webStep({ read: readTools(called) }, started), clef({ web: 0.9 }), [
      stepCall('web_read', { url: 'https://news.example.com/offshore-wind' }),
      stepText('The article says offshore wind grew in 2026. Source: news.example.com'),
    ]);
    expect(evs[0]).toMatchObject({ type: 'route', route: 'web' });
    expect(texts(evs)).toContain('offshore wind grew');
    expect(evs.find((e) => e.type === 'card')).toMatchObject({ doc: { card: 'web_sources', v: 1 } });
    expect(evs.some((e) => e.type === 'run_started')).toBe(false);
    expect(evs[evs.length - 1]).toEqual({ type: 'done' });
    expect(called).toHaveLength(1);
    expect(started).toEqual([]);
    const tool = calls.find((c) => c.op === 'chat-tool')!;
    const offered = ((tool.input.tools as { function: { name: string } }[]) ?? []).map((t) => t.function.name);
    expect(offered).toContain('web_read');
    for (const personal of ['my_payments', 'my_schedule', 'my_jobs']) expect(offered).not.toContain(personal);
  });

  it('starts a browsing run for anything else and answers at once with run_started before done', async () => {
    const started: string[] = [];
    const { evs, calls, logs } = await turn(ASK, webStep({}, started));
    expect(started).toEqual([ASK]);
    expect(texts(evs)).toBe(FIXED_TEXT.en.webStarted);
    const types = evs.map((e) => e.type);
    expect(types).toEqual(['route', 'text', 'run_started', 'done']);
    expect(evs[2]).toEqual({ type: 'run_started', agentId: COFFY_ID });
    expect(calls.map((c) => c.op)).toEqual(['chat-router']);
    expect(logs.find((l) => l.event === 'chat_turn')).toMatchObject({ route: 'web', web: 'run_started' });
    for (const l of logs) expect(JSON.stringify(l)).not.toMatch(/Museu|opening hours/);
  });

  it('browses a link the message asks to act on, and a link when page reads are not on the plan', async () => {
    const started: string[] = [];
    await turn('book a table on https://restaurant.example.com tonight', webStep({}, started));
    await turn(LINK_ASK, webStep({ read: null }, started));
    expect(started).toHaveLength(2);
  });

  it('answers the fixed lines in the reply’s language when the run cannot start', async () => {
    const refused = (reason: Exclude<ChatBrowseOutcome, { ok: true }>['reason']) => webStep({ browse: async () => ({ ok: false, reason }) });
    expect(texts((await turn(ASK, refused('busy'))).evs)).toBe('This bot is already running; try again in a moment.');
    expect(texts((await turn(ASK, refused('no_bot'))).evs)).toBe(FIXED_TEXT.en.webNoBot);
    expect(texts((await turn(ASK, refused('identifier'))).evs)).toBe(FIXED_TEXT.en.webIdentifier);
    expect(texts((await turn(ASK, refused('unavailable'))).evs)).toBe(FIXED_TEXT.en.unavailable);
    const pt = await turn('entra no site e vê o preço', refused('busy'), clef({ web: 0.9, lang: 'pt' }));
    expect(texts(pt.evs)).toBe(FIXED_TEXT.pt.webBusy);
    expect(pt.evs.some((e) => e.type === 'run_started')).toBe(false);
  });

  it('says browsing is part of Pro when the plan allows neither, and asks for a link when only page reads are on', async () => {
    const free = await turn(ASK, webStep({ read: null, browse: null }));
    expect(texts(free.evs)).toBe('Browsing the web is part of Pro.');
    expect(free.logs.find((l) => l.event === 'chat_turn')).toMatchObject({ web: 'pro' });
    expect(texts((await turn(ASK, webStep({ read: null, browse: null }), clef({ web: 0.9, lang: 'es' }))).evs)).toBe(FIXED_TEXT.es.webPro);
    expect(texts((await turn(ASK, webStep({ browse: null }))).evs)).toBe(FIXED_TEXT.en.webNoBrowser);
  });

  it('does not ask the web check, nor route web, without the web step', async () => {
    const { evs, calls } = await turn(ASK, undefined, clef({ web: 0.99 }));
    expect(evs[0]).toMatchObject({ route: 'answer' });
    expect((calls[0]!.input.questions as Record<string, unknown>).web).toBeUndefined();
  });
});

// ── The route ────────────────────────────────────────────────────────────────

interface World {
  hubs: Record<string, { id: string; template: string | null }[]>;
  tasks: { root: string; id: string; task: string }[];
  answer: Awaited<ReturnType<NonNullable<AgentPort['startTask']>>>;
}

function ports(w: World): AgentPorts {
  return {
    hub: (root) =>
      ({
        has: async (id: string) => (w.hubs[root] ?? []).some((a) => a.id === id),
        list: async () => (w.hubs[root] ?? []).map((a) => ({ id: a.id, createdAt: 0, routineOn: false, template: a.template })),
      }) as unknown as HubPort,
    agent: (root, id) =>
      ({
        get: async () => ({ id, instruction: 'Brief.', name: 'Bot' }),
        startTask: async (task: string) => (w.tasks.push({ root, id, task }), w.answer),
      }) as unknown as AgentPort,
  };
}

function app(env: Record<string, unknown>, w: World, calls: Call[], logs: string[], router = clef({ web: 0.9 })) {
  const h = new Hono();
  h.route(
    '/v1/chat',
    createChatRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => Date.now(),
      authorityCheck: async () => ({ status: 'not_found' }),
      authorityMemo: createAuthorityMemo({ edge: null }),
      inference: () => fakeInference(router, [stepText('read it')], calls),
      usageStore: () => null,
      agentPorts: () => ports(w),
    }),
  );
  return async (body: Record<string, unknown>) => {
    const original = console.log;
    console.log = (line: unknown) => void logs.push(String(line));
    try {
      const res = await h.request(
        '/v1/chat',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ account: ACCOUNT, ...body }) },
        { ENVIRONMENT: 'development', AGENTS_ENABLED: 'true', ...env } as never,
      );
      return await collect(res.body!);
    } finally {
      console.log = original;
    }
  };
}

const PRO = { COMPUTER_USE: 'on', DEV_PRO_ROOTS: ROOT };

describe('POST /v1/chat: the web route', () => {
  const world = (over: Partial<World> = {}): World => ({ hubs: { [ROOT]: [{ id: BOT_ID, template: null }, { id: COFFY_ID, template: 'coffy' }] }, tasks: [], answer: 'started', ...over });

  it('starts the account’s Coffy with the latest message as the task when the thread names no bot', async () => {
    const w = world();
    const logs: string[] = [];
    const evs = await app(PRO, w, [], logs)({ messages: user(ASK) });
    expect(w.tasks).toEqual([{ root: ROOT, id: COFFY_ID, task: ASK }]);
    expect(evs.find((e) => e.type === 'run_started')).toEqual({ type: 'run_started', agentId: COFFY_ID });
    expect(evs[evs.length - 1]).toEqual({ type: 'done' });
    expect(logs.some((l) => l.includes('"chat_browse"') && l.includes('"started"'))).toBe(true);
    for (const l of logs) {
      expect(l).not.toContain('Museu');
      expect(l).not.toContain(COFFY_ID);
      expect(l).not.toContain(ROOT);
    }
  });

  it('starts the thread’s own bot when the body names it', async () => {
    const w = world();
    const evs = await app(PRO, w, [], [])({ messages: user(ASK), agentId: BOT_ID });
    expect(w.tasks.map((t) => t.id)).toEqual([BOT_ID]);
    expect(evs.find((e) => e.type === 'run_started')).toEqual({ type: 'run_started', agentId: BOT_ID });
  });

  it('answers busy, and no bot when the account has no Coffy', async () => {
    const busy = await app(PRO, world({ answer: 'busy' }), [], [])({ messages: user(ASK) });
    expect(texts(busy)).toBe(FIXED_TEXT.en.webBusy);
    expect(busy.some((e) => e.type === 'run_started')).toBe(false);
    const none = world({ hubs: { [ROOT]: [{ id: BOT_ID, template: null }] } });
    expect(texts(await app(PRO, none, [], [])({ messages: user(ASK) }))).toBe(FIXED_TEXT.en.webNoBot);
    expect(none.tasks).toEqual([]);
  });

  it('refuses a task holding an identifier before any bot is reached', async () => {
    const w = world();
    const logs: string[] = [];
    const evs = await app(PRO, w, [], logs)({ messages: user(`check the balance of ${'0x' + 'ef'.repeat(20)} on a block explorer`) });
    expect(texts(evs)).toBe(FIXED_TEXT.en.webIdentifier);
    expect(w.tasks).toEqual([]);
    for (const l of logs) expect(l).not.toContain('ef'.repeat(20));
  });

  it('answers the Pro line on Free and starts nothing', async () => {
    const w = world();
    const evs = await app({ COMPUTER_USE: 'on', WEB_READ: 'on' }, w, [], [])({ messages: user(ASK) });
    expect(texts(evs)).toBe(FIXED_TEXT.en.webPro);
    expect(w.tasks).toEqual([]);
  });

  it('reads named links inline on Pro with WEB_READ on, offering web_read alone', async () => {
    const w = world();
    const calls: Call[] = [];
    const evs = await app({ WEB_READ: 'on', DEV_PRO_ROOTS: ROOT }, w, calls, [])({ messages: user(LINK_ASK) });
    expect(texts(evs)).toBe('read it');
    expect(w.tasks).toEqual([]);
    const offered = ((calls.find((c) => c.op === 'chat-tool')!.input.tools as { function: { name: string } }[]) ?? []).map((t) => t.function.name);
    expect(offered.filter((n) => n !== 'finish')).toEqual(['web_read']);
  });

  it('asks no web check with COMPUTER_USE and WEB_READ off', async () => {
    const w = world();
    const calls: Call[] = [];
    const evs = await app({ DEV_PRO_ROOTS: ROOT, COMPUTER_USE: 'off', WEB_READ: 'true' }, w, calls, [], clef({ web: 0.99 }))({ messages: user(ASK) });
    expect(evs[0]).toMatchObject({ route: 'answer' });
    expect((calls.find((c) => c.op === 'chat-router')!.input.questions as Record<string, unknown>).web).toBeUndefined();
    expect(w.tasks).toEqual([]);
  });

  it('startChatBrowse: agents off or unbound is unavailable', async () => {
    const w = world();
    expect(await startChatBrowse({ AGENTS_ENABLED: 'false' } as never, ports(w), ROOT, null, ASK)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await startChatBrowse({ AGENTS_ENABLED: 'true' } as never, null, ROOT, null, ASK)).toEqual({ ok: false, reason: 'unavailable' });
    expect(w.tasks).toEqual([]);
  });
});

// ── The bot's object ─────────────────────────────────────────────────────────

function sqlite(): AgentSql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query: string, ...bindings: (string | number | null)[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

async function makeCore() {
  const sql = sqlite();
  migrateAgentTables(sql);
  const clock = { t: T0 };
  const runs: ExecuteInput[] = [];
  const logs: Record<string, unknown>[] = [];
  const core = new AgentCore({
    sql,
    objectName: `${ROOT}:${COFFY_ID}`,
    key: await agentKey('a-test-secret-that-is-long-enough-1234')!,
    now: () => clock.t,
    setAlarm: async () => {},
    execute: async (i) => (runs.push(i), { ok: true, card: buildRunCard({ agentId: COFFY_ID, title: 'Coffy', text: 'Open 10:00 to 18:00.', status: 'done', trigger: i.trigger, at: clock.t }) }),
    routineOff: async () => {},
    log: (f) => logs.push(f),
  });
  await core.create({ id: COFFY_ID, owner: ROOT, name: 'Coffy', instruction: 'Help me with my day.', routine: null, stepCap: 3, push: null, template: null });
  return { core, sql, clock, runs, logs };
}

describe('AgentCore: a chat’s task', () => {
  it('accepts at once, claims the agent, and runs it from the alarm as a manual run with the task after the brief', async () => {
    const w = await makeCore();
    expect(await w.core.startTask(ASK)).toBe('started');
    expect(w.runs).toEqual([]);
    expect(readAgentRow(w.sql)!.runningSince).toBe(T0);
    expect(readChatTask(w.sql)!.sealed).not.toContain('Museu');
    expect(w.core.hasTask()).toBe(true);
    // Run now and a second task meet the claim.
    expect(await w.core.run('manual')).toBe('busy');
    expect(await w.core.startTask('another')).toBe('busy');
    w.clock.t += 1_000;
    expect(await w.core.runTask()).toBe('ran');
    expect(w.runs).toHaveLength(1);
    const run = w.runs[0]!;
    expect(run).toMatchObject({ trigger: 'manual', background: false, chatTask: true });
    expect(run).not.toHaveProperty('browse');
    // The request alone, under one role line from the bot's name: never the bot's brief (the live test of 2026-12-15).
    expect(run.instruction).toBe(chatTaskInstruction(run.name, ASK));
    expect(run.instruction).toContain(`${CHAT_TASK_LEAD} ${ASK}`);
    expect(run.instruction).not.toContain('Help me with my day.');
    expect(run.instruction.split('\n')[0]).toBe(`You are ${run.name}, running one task the person asked for in the chat; do only that task.`);
    expect(readAgentRow(w.sql)!.runningSince).toBeNull();
    expect(w.core.hasTask()).toBe(false);
    const results = await w.core.results();
    expect(Array.isArray(results) && results[0]).toMatchObject({ trigger: 'manual', status: 'done' });
    for (const l of w.logs) expect(JSON.stringify(l)).not.toMatch(/Museu|opening/);
  });

  it('marks only the chat’s task as one; an ordinary Run now keeps the brief', async () => {
    const w = await makeCore();
    await w.core.startTask(ASK);
    await w.core.runTask();
    expect(w.runs[0]!.chatTask).toBe(true);
    await w.core.run('manual');
    expect(w.runs[1]).not.toHaveProperty('chatTask');
    expect(w.runs[1]!.instruction).toBe('Help me with my day.');
  });

  it('refuses an identifier and an empty task, and drops a task whose claim lapsed', async () => {
    const w = await makeCore();
    expect(await w.core.startTask(`look up ${'0x' + 'ab'.repeat(20)}`)).toBe('identifier');
    expect(await w.core.startTask('   ')).toBe('empty');
    expect(w.core.hasTask()).toBe(false);
    expect(await w.core.startTask(ASK)).toBe('started');
    w.clock.t += RUN_LEASE_MS + 1;
    expect(await w.core.runTask()).toBe('stale');
    expect(w.runs).toEqual([]);
    expect(readAgentRow(w.sql)!.runningSince).toBeNull();
    expect(await w.core.startTask(ASK)).toBe('started');
    w.core.dropTask();
    expect(w.core.hasTask()).toBe(false);
    expect(readAgentRow(w.sql)!.runningSince).toBeNull();
  });

  it('is busy while another run goes, and a deleted agent forgets its task', async () => {
    const w = await makeCore();
    const row = readAgentRow(w.sql)!;
    w.sql.exec('UPDATE agent SET running_since = ? WHERE one = 1', T0 - 1_000);
    expect(await w.core.startTask(ASK)).toBe('busy');
    w.sql.exec('UPDATE agent SET running_since = NULL WHERE one = 1');
    expect(row.id).toBe(COFFY_ID);
    expect(await w.core.startTask(ASK)).toBe('started');
    await w.core.remove();
    expect(readChatTask(w.sql)).toBeNull();
    expect(await w.core.runTask()).toBe('none');
  });
});

describe('AgentDO: the task runs from the object’s alarm, never in the chat’s request', () => {
  it('accepts, sets the alarm to now, and the alarm runs the task before the routine’s turn', async () => {
    const sql = sqlite();
    migrateAgentTables(sql);
    const alarms: number[] = [];
    const ctx = {
      storage: { sql, setAlarm: async (at: number) => void alarms.push(at), deleteAlarm: async () => {}, getAlarm: async () => null },
      blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
      waitUntil: () => {
        throw new Error('the task never rides on waitUntil');
      },
    };
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const agent = new AgentDO(ctx as never, { AGENTS_ENABLED: 'true', AGENT_KEY: 'a-test-secret-that-is-long-enough-1234', DEV_PRO_ROOTS: ROOT } as never);
      await new Promise((r) => setTimeout(r, 0));
      await agent.create({ id: COFFY_ID, owner: ROOT, name: 'Coffy', instruction: 'x', routine: null, stepCap: 3, push: null });
      const before = Date.now();
      expect(await agent.startTask(ASK)).toBe('started');
      expect(alarms.at(-1)).toBeGreaterThanOrEqual(before);
      expect(sql.exec('SELECT * FROM results').toArray()).toEqual([]);
      await agent.alarm();
      // The run went ahead (and failed here, with no model bound): its card is kept, the task gone, the agent free.
      expect(sql.exec('SELECT trigger FROM results').toArray()).toEqual([{ trigger: 'manual' }]);
      expect(readChatTask(sql)).toBeNull();
      expect(readAgentRow(sql)!.runningSince).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses with agents off, and drops a waiting task if they were switched off before the alarm', async () => {
    const sql = sqlite();
    migrateAgentTables(sql);
    const env: Record<string, unknown> = { AGENTS_ENABLED: 'true', AGENT_KEY: 'a-test-secret-that-is-long-enough-1234' };
    const ctx = { storage: { sql, setAlarm: async () => {}, deleteAlarm: async () => {}, getAlarm: async () => null }, blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(), waitUntil: () => {} };
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const agent = new AgentDO(ctx as never, env as never);
      await new Promise((r) => setTimeout(r, 0));
      await agent.create({ id: COFFY_ID, owner: ROOT, name: 'Coffy', instruction: 'x', routine: null, stepCap: 3, push: null });
      expect(await agent.startTask(ASK)).toBe('started');
      env.AGENTS_ENABLED = 'false';
      expect(await agent.startTask(ASK)).toBe('not_found');
      await agent.alarm();
      expect(readChatTask(sql)).toBeNull();
      expect(readAgentRow(sql)!.runningSince).toBeNull();
      expect(sql.exec('SELECT * FROM results').toArray()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});
