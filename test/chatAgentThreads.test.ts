// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Agent threads on `/v1/chat` (workspace decision 0135 phase 2): `agentId` in the body loads the agent of the session
 * account's root, and its sealed instruction joins the system prompt as the bot's brief. Another account's agent, or
 * agents switched off, is a 404 before any model call; neither the id nor the account reaches a model.
 */

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createChatRoutes } from '../src/routes/chat.js';
import type { AgentPort, AgentPorts, HubPort } from '../src/routes/agents.js';
import type { AgentView } from '../src/services/agents/core.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { agentBrief, answerSystem, BRIEF_RULE, CHAT_LIMITS, ChatRequestError, parseChatRequest, type ChatEvent, type ChatInference } from '../src/services/chat/run.js';
import { OPS, type InferenceOp } from '../src/services/inference/index.js';

const ACCOUNT = '0x' + 'ab'.repeat(20);
const OTHER = '0x' + 'cd'.repeat(20);
const AGENT_ID = 'a1b2c3d4e5f6a7b8c9d0';
const INSTRUCTION = 'Every Monday, tell me what came in last week and which shifts I have next.';

const user = (text: string) => [{ role: 'user' as const, text }];

function view(instruction = INSTRUCTION): AgentView {
  const at = new Date(0).toISOString();
  return {
    id: AGENT_ID,
    template: null,
    name: 'Week ahead',
    instruction,
    locale: null,
    zone: null,
    routine: null,
    nextRunAt: null,
    failures: 0,
    stepCap: 4,
    pushOn: false,
    running: false,
    createdAt: at,
    updatedAt: at,
    lastRunAt: null,
  };
}

/** Fake objects: the agents each root holds, and the roots and ids every object was reached with. */
function ports(held: Record<string, Record<string, AgentView>>, reached: string[] = []): AgentPorts {
  return {
    hub: (root) => ({ has: async (id: string) => Boolean(held[root]?.[id]) }) as unknown as HubPort,
    agent: (root, id) => {
      reached.push(`${root}:${id}`);
      return { get: async () => held[root]?.[id] ?? 'not_found' } as unknown as AgentPort;
    },
  };
}

interface Call {
  op: InferenceOp;
  input: Record<string, unknown>;
}

/** A plain answer turn: Clef routes `answer`, the answer model says "ok". */
function fakeInference(calls: Call[]): ChatInference {
  return {
    async model(op) {
      return OPS[op].model;
    },
    async run(op, input) {
      calls.push({ op, input });
      if (op === 'chat-router') {
        return {
          answers: {
            action: { choice: 'none', probabilities: { none: 0.9 } },
            depth: { choice: 'short', probabilities: { short: 0.9 } },
            harmful: { noul: 0.01 },
            injection: { noul: 0.01 },
            language: { choice: 'en', probabilities: { en: 0.97 } },
          },
        };
      }
      return { response: 'ok' };
    },
  };
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<ChatEvent[]> {
  const text = await new Response(stream).text();
  return text.split('\n\n').filter(Boolean).map((l) => JSON.parse(l.replace(/^data: /, '')) as ChatEvent);
}

function app(env: Record<string, unknown>, agentPorts: AgentPorts | null, calls: Call[], logs: string[] = []) {
  const h = new Hono();
  h.route(
    '/v1/chat',
    createChatRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => Date.now(),
      authorityCheck: async () => ({ status: 'not_found' }),
      authorityMemo: createAuthorityMemo({ edge: null }),
      inference: () => fakeInference(calls),
      usageStore: () => null,
      agentPorts: () => agentPorts,
    }),
  );
  const original = console.log;
  return async (body: unknown) => {
    console.log = (line: unknown) => void logs.push(String(line));
    try {
      const res = await h.request('/v1/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { ENVIRONMENT: 'development', ...env } as never);
      if (res.body && res.status === 200) await collect(res.clone().body!);
      return res;
    } finally {
      console.log = original;
    }
  };
}

const ON = { AGENTS_ENABLED: 'true' };
const systemOf = (c: Call) => ((c.input.messages as { role: string; content: string }[]) ?? [])[0]?.content ?? '';

describe('the request: agentId', () => {
  it('takes an agent id and refuses anything else', () => {
    expect(parseChatRequest({ account: ACCOUNT, messages: user('hi') }).agentId).toBeNull();
    expect(parseChatRequest({ account: ACCOUNT, messages: user('hi'), agentId: AGENT_ID }).agentId).toBe(AGENT_ID);
    for (const bad of ['coffy', AGENT_ID.toUpperCase(), `${AGENT_ID}0`, 12, ACCOUNT]) {
      expect(() => parseChatRequest({ account: ACCOUNT, messages: user('hi'), agentId: bad })).toThrow(ChatRequestError);
    }
  });
});

describe('the brief', () => {
  it('follows the rules and the help notes, and comes before the Work Profile', () => {
    expect(answerSystem(null, null, null, 'Brief.')).toBe(`${answerSystem()}\n\n${BRIEF_RULE}\n\nBrief.`);
    expect(answerSystem(null, null, 'Notes.', 'Brief.').endsWith('Notes.\n\n' + BRIEF_RULE + '\n\nBrief.')).toBe(true);
    expect(answerSystem('Profile.', 'en', null, 'Brief.').endsWith('Brief.\n\n' + answerSystem('Profile.', 'en').slice(answerSystem().length + 2))).toBe(true);
    expect(answerSystem(null, null, null, null)).toBe(answerSystem());
  });

  it('is cut to its limit, and dropped when it carries an identifier', () => {
    expect(agentBrief('  Watch my week.  ')).toBe('Watch my week.');
    expect(agentBrief('x'.repeat(CHAT_LIMITS.briefChars + 50))).toHaveLength(CHAT_LIMITS.briefChars);
    expect(agentBrief(`Pay ${OTHER} each Friday.`)).toBeNull();
    expect(agentBrief('')).toBeNull();
    expect(agentBrief(null)).toBeNull();
  });
});

describe('POST /v1/chat with agentId', () => {
  it('adds the agent’s instruction to the answer’s system prompt, never the id or the account', async () => {
    const calls: Call[] = [];
    const logs: string[] = [];
    const res = await app(ON, ports({ [ACCOUNT]: { [AGENT_ID]: view() } }), calls, logs)({ account: ACCOUNT, messages: user('what is on this week?'), agentId: AGENT_ID });
    expect(res.status).toBe(200);
    const answer = calls.find((c) => c.op === 'chat-answer')!;
    expect(systemOf(answer)).toContain(`${BRIEF_RULE}\n\n${INSTRUCTION}`);
    // The router never reads the brief.
    expect(JSON.stringify(calls.find((c) => c.op === 'chat-router')!.input)).not.toContain(INSTRUCTION);
    const sent = JSON.stringify(calls);
    expect(sent).not.toContain(AGENT_ID);
    expect(sent).not.toContain(ACCOUNT.slice(2, 12));
    const logged = logs.join('\n');
    expect(logged).not.toContain(AGENT_ID);
    expect(logged).not.toContain(INSTRUCTION);
    expect(logged).toContain('"bot":true');
  });

  it('refuses another account’s agent with a 404 before any model call, and never wakes its object', async () => {
    const calls: Call[] = [];
    const reached: string[] = [];
    const res = await app(ON, ports({ [OTHER]: { [AGENT_ID]: view() } }, reached), calls)({ account: ACCOUNT, messages: user('hi'), agentId: AGENT_ID });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'not_found' });
    expect(calls).toHaveLength(0);
    expect(reached).toHaveLength(0);
  });

  it('answers 404 with agents switched off, and 503 with the objects unbound', async () => {
    const calls: Call[] = [];
    const held = ports({ [ACCOUNT]: { [AGENT_ID]: view() } });
    expect((await app({}, held, calls)({ account: ACCOUNT, messages: user('hi'), agentId: AGENT_ID })).status).toBe(404);
    const unbound = await app(ON, null, calls)({ account: ACCOUNT, messages: user('hi'), agentId: AGENT_ID });
    expect(unbound.status).toBe(503);
    expect(await unbound.json()).toEqual({ ok: false, error: 'agents_unprovisioned' });
    expect(calls).toHaveLength(0);
  });

  it('drops a brief that carries an identifier, and keeps the turn', async () => {
    const calls: Call[] = [];
    const res = await app(ON, ports({ [ACCOUNT]: { [AGENT_ID]: view(`Pay ${OTHER} on Fridays.`) } }), calls)({ account: ACCOUNT, messages: user('hi'), agentId: AGENT_ID });
    expect(res.status).toBe(200);
    expect(systemOf(calls.find((c) => c.op === 'chat-answer')!)).not.toContain(BRIEF_RULE);
    expect(JSON.stringify(calls)).not.toContain(OTHER.slice(2, 12));
  });

  it('runs without a brief when no agentId is sent, without touching the agents', async () => {
    const calls: Call[] = [];
    const reached: string[] = [];
    const res = await app(ON, ports({ [ACCOUNT]: { [AGENT_ID]: view() } }, reached), calls)({ account: ACCOUNT, messages: user('hi') });
    expect(res.status).toBe(200);
    expect(systemOf(calls.find((c) => c.op === 'chat-answer')!)).toBe(answerSystem());
    expect(reached).toHaveLength(0);
  });
});
