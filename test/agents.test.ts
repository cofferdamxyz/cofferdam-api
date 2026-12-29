// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Agents (workspace decision 0133 rules 5 to 7): the stores on node:sqlite, sealing, the routine's schedule across
 * clock changes, the gateway's policy, a run's loop and guards, the meter's reservations and refusals, and one agent's
 * core with its alarm.
 */

// Node has no Temporal yet; Workers has it natively under the `temporal` flag (wrangler.jsonc).
import 'temporal-polyfill/global';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

import { AgentDO, DISABLED_RETRY_MS } from '../src/services/agents/agentDO.js';
import { buildRunCard, RUN_CARD_LIMITS } from '../src/services/agents/card.js';
import { AgentCore, RUN_LEASE_MS, type ExecuteInput, type ExecuteResult } from '../src/services/agents/core.js';
import { createExecutor, envBrowseSlots, envExecutor, envReservations } from '../src/services/agents/execute.js';
import { capResult, LoopGuard, MAX_IDENTICAL_CALLS, MAX_TOOL_RESULT_CHARS } from '../src/services/agents/guards.js';
import { createRunMeter, estimateRunMicroUsd, runDelta, type ReservationPort } from '../src/services/agents/meter.js';
import { AGENT_PLANS } from '../src/services/agents/plans.js';
import { decide } from '../src/services/agents/policy.js';
import { alarmDecision, checkRoutine, MAX_FAILURES, MISSED_GRACE_MS, nextRun, parseCron, RoutineError } from '../src/services/agents/routine.js';
import { runAgent, STEP_CAP_FAILED_LINE, type AgentRunUsage, type AgentTools } from '../src/services/agents/run.js';
import { agentKey, open, seal, sealContext } from '../src/services/agents/seal.js';
import {
  addHubAgent,
  addResult,
  heldMicroUsd,
  listHubAgents,
  listResults,
  migrateAgentTables,
  migrateHubTables,
  readAgentRow,
  release,
  reserve,
  RESULTS_KEPT,
  setHubRoutine,
  writeAgentRow,
  type AgentSql,
} from '../src/services/agents/store.js';
import type { ChatMonthUsage, ChatUsageDelta, ChatUsageStore } from '../src/services/chatUsageStore.js';
import { clearHostRest } from '../src/services/inference/deepinfra.js';
import type { InferenceOp } from '../src/services/inference/index.js';
import type { ToolDescriptor, ToolResult } from '../src/tools/types.js';

const SECRET = 'a-test-secret-that-is-long-enough-1234';
const ROOT = '0x' + 'ab'.repeat(20);
const DEEPSEEK = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString().slice(0, 16));

export function sqlite(): AgentSql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

describe('the hub’s SQL', () => {
  it('holds the plan’s caps on agents and routines', () => {
    const sql = sqlite();
    migrateHubTables(sql);
    expect(addHubAgent(sql, 'a1', 1, 1)).toBe('ok');
    expect(addHubAgent(sql, 'a2', 2, 1)).toBe('agent_limit');
    expect(listHubAgents(sql)).toEqual([{ id: 'a1', createdAt: 1, routineOn: false, template: null }]);
    expect(addHubAgent(sql, 'a2', 2, 2)).toBe('ok');
    expect(setHubRoutine(sql, 'a1', true, 1)).toBe('ok');
    expect(setHubRoutine(sql, 'a1', true, 1)).toBe('ok');
    expect(setHubRoutine(sql, 'a2', true, 1)).toBe('routine_limit');
    expect(setHubRoutine(sql, 'nope', false, 1)).toBe('not_found');
    expect(setHubRoutine(sql, 'a1', false, 1)).toBe('ok');
    expect(setHubRoutine(sql, 'a2', true, 1)).toBe('ok');
  });

  it('reserves against a limit with what is held, and forgets a stale reservation', () => {
    const sql = sqlite();
    migrateHubTables(sql);
    expect(reserve(sql, 'account', 'r1', 40, 100, 50, 0)).toBe(true);
    expect(reserve(sql, 'account', 'r2', 20, 100, 50, 0)).toBe(false);
    expect(reserve(sql, 'global', 'r2', 20, null, 10_000, 0)).toBe(true);
    expect(heldMicroUsd(sql, 'account')).toBe(40);
    release(sql, 'account', 'r1');
    expect(reserve(sql, 'account', 'r2', 20, 100, 50, 0)).toBe(true);
    // Fifteen minutes on, a reservation a crash left behind no longer holds room.
    expect(reserve(sql, 'account', 'r3', 45, 100, 50, 16 * 60_000)).toBe(true);
    expect(heldMicroUsd(sql, 'account')).toBe(45);
  });

  it('keeps the last twenty results, newest first', () => {
    const sql = sqlite();
    migrateAgentTables(sql);
    for (let i = 0; i < RESULTS_KEPT + 5; i++) addResult(sql, { at: i, trigger: 'manual', status: 'done', sealed: `s${i}` });
    const rows = listResults(sql);
    expect(rows).toHaveLength(RESULTS_KEPT);
    expect(rows[0]!.sealed).toBe(`s${RESULTS_KEPT + 4}`);
    expect(rows.at(-1)!.sealed).toBe('s5');
  });
});

describe('sealing at rest', () => {
  it('needs a secret of 32 characters', () => {
    expect(agentKey(undefined)).toBeNull();
    expect(agentKey('short')).toBeNull();
    expect(agentKey(SECRET)).not.toBeNull();
  });

  it('opens only under the same key, agent and field', async () => {
    const key = await agentKey(SECRET)!;
    const ctx = sealContext(`${ROOT}:a1`, 'instruction');
    const blob = await seal(key, 'Check new jobs near me', ctx);
    expect(blob).not.toContain('jobs');
    expect(await open(key, blob, ctx)).toBe('Check new jobs near me');
    expect(await open(key, blob, sealContext(`${ROOT}:a2`, 'instruction'))).toBeNull();
    expect(await open(key, blob, sealContext(`${ROOT}:a1`, 'name'))).toBeNull();
    expect(await open(await agentKey(SECRET + 'x')!, blob, ctx)).toBeNull();
    expect(await open(key, 'v1.garbage', ctx)).toBeNull();
  });
});

describe('routines', () => {
  const NY = 'America/New_York';

  it('reads cron fields and refuses bad ones', () => {
    const c = parseCron('*/15 9-17 * * 1-5');
    expect([...c.minutes]).toEqual([0, 15, 30, 45]);
    expect([...c.hours]).toHaveLength(9);
    expect([...parseCron('0 9 * * 0').weekdays]).toEqual([7]);
    for (const bad of ['', '* * * *', '60 * * * *', '* 24 * * *', '5-1 * * * *', 'a b c d e', '*/0 * * * *']) {
      expect(() => parseCron(bad)).toThrow(RoutineError);
    }
  });

  it('runs a daily routine at its wall time on both sides of a clock change', () => {
    const daily = parseCron('0 9 * * *');
    // New York springs forward on 2026-03-08 and falls back on 2026-11-01.
    const before = nextRun(daily, NY, Date.UTC(2026, 2, 7, 15));
    expect(iso(before)).toBe('2026-03-08T13:00'); // 09:00 EDT
    expect(iso(nextRun(daily, NY, Date.UTC(2026, 2, 6, 15)))).toBe('2026-03-07T14:00'); // 09:00 EST
    expect(iso(nextRun(daily, NY, Date.UTC(2026, 10, 1, 0)))).toBe('2026-11-01T14:00'); // 09:00 EST again
  });

  it('runs a skipped time at the transition, and a repeated time once', () => {
    const at230 = parseCron('30 2 * * *');
    expect(iso(nextRun(at230, NY, Date.UTC(2026, 2, 8, 0)))).toBe('2026-03-08T07:00'); // 02:30 does not exist: 03:00 EDT
    const at130 = parseCron('30 1 * * *');
    const first = nextRun(at130, NY, Date.UTC(2026, 10, 1, 0))!;
    expect(iso(first)).toBe('2026-11-01T05:30'); // the first 01:30 (EDT)
    expect(iso(nextRun(at130, NY, first))).toBe('2026-11-02T06:30'); // not the second 01:30 (EST)
  });

  it('answers null for a cron that never fires', () => {
    expect(nextRun(parseCron('0 0 31 2 *'), 'UTC', Date.UTC(2026, 0, 1))).toBeNull();
    expect(() => checkRoutine({ cron: '0 0 31 2 *', zone: 'UTC', enabled: true }, { maxRunsPerDay: null }, Date.UTC(2026, 0, 1))).toThrow(/never/);
  });

  it('holds 15 minutes between runs, and Free to one run a day', () => {
    const now = Date.UTC(2026, 11, 14);
    const free = { maxRunsPerDay: AGENT_PLANS.free.maxRunsPerDay };
    expect(checkRoutine({ cron: '0  8 * * 1-5', zone: 'Europe/Lisbon', enabled: true }, free, now)).toEqual({
      cron: '0 8 * * 1-5',
      zone: 'Europe/Lisbon',
      enabled: true,
    });
    expect(() => checkRoutine({ cron: '0 * * * *', zone: 'UTC', enabled: true }, free, now)).toThrow(expect.objectContaining({ code: 'over_plan' }));
    expect(() => checkRoutine({ cron: '*/5 * * * *', zone: 'UTC', enabled: true }, { maxRunsPerDay: null }, now)).toThrow(
      expect.objectContaining({ code: 'too_frequent' }),
    );
    expect(checkRoutine({ cron: '*/15 * * * *', zone: 'UTC', enabled: true }, { maxRunsPerDay: null }, now).cron).toBe('*/15 * * * *');
    expect(() => checkRoutine({ cron: '0 9 * * *', zone: 'Mars/Olympus', enabled: true }, free, now)).toThrow(expect.objectContaining({ code: 'bad_zone' }));
  });

  it('keeps Free’s daily routine across a fall-back day (25 hours) and a spring-forward day (23)', () => {
    const free = { maxRunsPerDay: 1 };
    expect(() => checkRoutine({ cron: '30 1 * * *', zone: NY, enabled: true }, free, Date.UTC(2026, 9, 25))).not.toThrow();
    expect(() => checkRoutine({ cron: '30 2 * * *', zone: NY, enabled: true }, free, Date.UTC(2026, 2, 1))).not.toThrow();
  });

  it('skips a run the alarm reaches too late', () => {
    expect(alarmDecision(1_000, 1_000 + MISSED_GRACE_MS)).toBe('run');
    expect(alarmDecision(1_000, 1_001 + MISSED_GRACE_MS)).toBe('missed');
  });
});

describe('the gateway’s policy', () => {
  it('runs offered reads, asks for offered writes, never writes in the background, and blocks an unknown or unoffered tool', () => {
    expect(decide({ mark: 'read', background: false, offered: true })).toBe('allow');
    expect(decide({ mark: 'read', background: true, offered: true })).toBe('allow');
    expect(decide({ mark: 'draft', background: false, offered: true })).toBe('ask');
    expect(decide({ mark: 'draft', background: true, offered: true })).toBe('block');
    expect(decide({ mark: null, background: false, offered: true })).toBe('block');
    expect(decide({ mark: null, background: true, offered: true })).toBe('block');
    expect(decide({ mark: 'read', background: false, offered: false })).toBe('block');
    expect(decide({ mark: 'draft', background: false, offered: false })).toBe('block');
  });
});

describe('guards', () => {
  it('blocks the sixth identical call, whatever the key order', () => {
    const g = new LoopGuard();
    for (let i = 0; i < MAX_IDENTICAL_CALLS; i++) expect(g.check('explain', { a: 1, b: 2 })).toBeNull();
    expect(g.check('explain', { b: 2, a: 1 })).toMatch(/Stop retrying/);
    expect(g.check('explain', { a: 2 })).toBeNull();
  });

  it('caps a tool result', () => {
    expect(capResult('x'.repeat(10))).toBe('x'.repeat(10));
    expect(capResult('x'.repeat(MAX_TOOL_RESULT_CHARS + 5))).toMatch(/Truncated/);
  });
});

describe('the run card', () => {
  it('cuts the answer into short lines and keeps only small card documents', () => {
    const card = buildRunCard({
      agentId: 'a1',
      title: 'Jobs',
      text: '## Found\n- **Two** jobs\n\n1. Welder in Porto\n' + 'y'.repeat(400),
      status: 'done',
      cards: [{ card: 'hand_off', v: 1 }, { nope: true }, { card: 'big', v: 1, pad: 'z'.repeat(RUN_CARD_LIMITS.cardBytes) }],
      trigger: 'manual',
      at: Date.UTC(2026, 11, 14),
    });
    expect(card).toMatchObject({ card: 'agent_run', v: 1, status: 'done', needsYou: false, reason: null, cards: [{ card: 'hand_off', v: 1 }] });
    expect(card.lines.slice(0, 3)).toEqual(['Found', 'Two jobs', 'Welder in Porto']);
    expect(card.lines[3]!.length).toBe(RUN_CARD_LIMITS.lineChars);
    expect(buildRunCard({ agentId: 'a1', title: 'x', text: '', status: 'needs_you', trigger: 'routine', at: 0 }).needsYou).toBe(true);
  });
});

// ── A run ────────────────────────────────────────────────────────────────────

type Answer = { content?: string; calls?: { name: string; args?: unknown }[]; neurons?: number };

function fakeInference(answers: Answer[], seen: Record<string, unknown>[] = []) {
  let i = 0;
  return {
    seen,
    model: async (_op: InferenceOp) => DEEPSEEK,
    run: async (op: InferenceOp, input: Record<string, unknown>) => {
      expect(op).toBe('agent-run');
      seen.push(JSON.parse(JSON.stringify(input)) as Record<string, unknown>);
      const a = answers[Math.min(i++, answers.length - 1)]!;
      return {
        choices: [
          {
            message: {
              content: a.content ?? '',
              tool_calls: (a.calls ?? []).map((c, n) => ({ id: `c${n}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 20, ...(a.neurons != null ? { neurons: a.neurons } : {}) },
      };
    },
  };
}

function fakeTools(called: string[] = []): AgentTools {
  const descriptor = (name: string, mark: 'read' | 'draft'): ToolDescriptor => ({
    name,
    title: name === 'draft_job' ? 'Draft a job' : 'Explain',
    description: 'd',
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object' },
    annotations: { readOnlyHint: mark === 'read', destructiveHint: false, idempotentHint: true, openWorldHint: false },
    mark,
    budget: 'none',
    card: null,
  });
  const all = [descriptor('explain', 'read'), descriptor('draft_job', 'draft')];
  return {
    list: () => all,
    markOf: (n) => all.find((t) => t.name === n)?.mark ?? null,
    titleOf: (n) => all.find((t) => t.name === n)?.title ?? null,
    call: async (name): Promise<ToolResult> => {
      called.push(name);
      return { status: 'ok', content: [{ type: 'text', text: 'Escrow holds pay.' }], structuredContent: { card: 'hand_off', v: 1, intent: 'x' }, card: 'hand_off' };
    },
  };
}

const input = (over: Partial<ExecuteInput> = {}): ExecuteInput => ({
  agentId: 'a1',
  name: 'Helper',
  instruction: 'What is escrow?',
  background: false,
  stepCap: 3,
  trigger: 'manual',
  ...over,
});

describe('a run', () => {
  it('offers read tools only, runs a read, and draws its card', async () => {
    const called: string[] = [];
    const logs: Record<string, unknown>[] = [];
    const inference = fakeInference([{ calls: [{ name: 'explain', args: { topic: 'escrow' } }], neurons: 10 }, { content: 'Escrow holds the pay.', neurons: 5 }]);
    const out = await runAgent({ inference, tools: fakeTools(called), now: () => 0, log: (f) => logs.push(f) }, input());
    expect(called).toEqual(['explain']);
    expect((inference.seen[0]!.tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual(['explain', 'finish']);
    expect(out.card).toMatchObject({ status: 'done', lines: ['Escrow holds the pay.'], cards: [{ card: 'hand_off' }] });
    expect(out.usage).toEqual({ model: DEEPSEEK, calls: 2, tokensIn: 200, tokensOut: 40, neurons: 15, microUsd: 165 });
    expect(logs).toEqual([{ event: 'agent_tool', tool: 'explain', policy: 'allow', outcome: 'ok', bytes: 17 }]);
    expect(JSON.stringify(logs)).not.toContain('escrow');
  });

  it('turns a write into a step for the person, and never runs it', async () => {
    const called: string[] = [];
    const inference = fakeInference([{ calls: [{ name: 'draft_job', args: {} }] }, { content: 'I would draft a welder job.' }]);
    const out = await runAgent({ inference, tools: fakeTools(called), now: () => 0, log: () => {} }, input());
    expect(called).toEqual([]);
    expect(out.card).toMatchObject({ status: 'needs_you', needsYou: true, reason: 'write_wanted', asks: [{ tool: 'draft_job', title: 'Draft a job' }] });
  });

  it('refuses a write and an unknown tool in a routine, with no step for anyone', async () => {
    const logs: Record<string, unknown>[] = [];
    const inference = fakeInference([{ calls: [{ name: 'draft_job' }, { name: 'send_money' }] }, { content: 'Done.' }]);
    const out = await runAgent({ inference, tools: fakeTools(), now: () => 0, log: (f) => logs.push(f) }, input({ background: true, trigger: 'routine' }));
    // Only refusals and no read: a refusal is never `done`.
    expect(out.card).toMatchObject({ status: 'cant_do', asks: [] });
    expect(logs.map((l) => [l.tool, l.policy])).toEqual([
      ['draft_job', 'block'],
      ['unknown', 'block'],
    ]);
    const toolMsgs = (inference.seen[1]!.messages as { role: string; content: string }[]).filter((m) => m.role === 'tool');
    expect(toolMsgs[0]!.content).toMatch(/never changes anything/);
    expect(toolMsgs[1]!.content).toMatch(/no tool called that/);
  });

  it('pauses at the step cap and asks', async () => {
    const inference = fakeInference([{ content: 'Looking.', calls: [{ name: 'explain', args: { n: 1 } }] }]);
    const out = await runAgent({ inference, tools: fakeTools(), now: () => 0, log: () => {} }, input({ stepCap: 2 }));
    expect(out.card).toMatchObject({ status: 'needs_you', reason: 'step_cap', lines: ['Looking.'] });
    expect(out.usage.calls).toBe(2);
  });

  it('ends tool_failed with the plane’s line at the step cap when every read failed', async () => {
    const tools = fakeTools();
    tools.call = async () => ({ status: 'error', content: [{ type: 'text', text: 'The tool failed.' }], isError: true, error: 'unavailable', card: null });
    const inference = fakeInference([
      { content: 'Retrying.', calls: [{ name: 'explain', args: { n: 1 } }] },
      { content: 'Retrying.', calls: [{ name: 'explain', args: { n: 2 } }] },
    ]);
    const out = await runAgent({ inference, tools, now: () => 0, log: () => {} }, input({ stepCap: 2 }));
    expect(out.card).toMatchObject({ status: 'tool_failed', reason: 'tool_failed', lines: [STEP_CAP_FAILED_LINE] });
  });

  it('still pauses at the step cap when one read succeeded beside a failed one', async () => {
    const tools = fakeTools();
    const ok = fakeTools();
    let n = 0;
    tools.call = async (name, args) =>
      n++ === 0 ? { status: 'error', content: [{ type: 'text', text: 'The tool failed.' }], isError: true, error: 'unavailable', card: null } : ok.call(name, args);
    const inference = fakeInference([
      { content: 'Looking.', calls: [{ name: 'explain', args: { n: 1 } }] },
      { content: 'Looking.', calls: [{ name: 'explain', args: { n: 2 } }] },
    ]);
    const out = await runAgent({ inference, tools, now: () => 0, log: () => {} }, input({ stepCap: 2 }));
    expect(out.card).toMatchObject({ status: 'needs_you', reason: 'step_cap' });
  });

  it('takes the tools away past five minutes', async () => {
    let t = 0;
    const inference = fakeInference([{ calls: [{ name: 'explain' }] }, { content: 'Here is what I have.' }]);
    const tools = fakeTools();
    const call = tools.call.bind(tools);
    tools.call = async (n, a) => ((t += 6 * 60_000), call(n, a));
    const out = await runAgent({ inference, tools, now: () => t, log: () => {} }, input());
    expect(inference.seen[1]!.tools).toBeUndefined();
    expect(out.card.status).toBe('done');
  });
});

// ── The meter ────────────────────────────────────────────────────────────────

class MemoryUsage implements ChatUsageStore {
  rows = new Map<string, ChatMonthUsage>();
  fail = false;
  private add(k: string, month: string, d: ChatUsageDelta) {
    const r = this.rows.get(k) ?? { month, turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd: 0, lastTurnAt: 0, models: [] };
    r.estimatedMicroUsd += d.estimatedMicroUsd;
    r.turns += d.turns;
    this.rows.set(k, r);
  }
  async record(a: string, m: string, d: ChatUsageDelta) {
    this.add(a.toLowerCase(), m, d);
  }
  async recordGlobal(m: string, d: ChatUsageDelta, side: 'free' | 'paid' = 'free') {
    this.add(side === 'paid' ? 'global:paid' : 'global', m, d);
  }
  async read(a: string) {
    if (this.fail) throw new Error('down');
    return this.rows.get(a.toLowerCase()) ?? null;
  }
  async readGlobal(_m: string, side: 'free' | 'paid' = 'free') {
    if (this.fail) throw new Error('down');
    return this.rows.get(side === 'paid' ? 'global:paid' : 'global') ?? null;
  }
}

function memoryHold(): ReservationPort & { sql: AgentSql } {
  const sql = sqlite();
  migrateHubTables(sql);
  return {
    sql,
    reserve: async (scope, id, micro, limit, used, now) => reserve(sql, scope, id, micro, limit, used, now),
    release: async (scope, id) => release(sql, scope, id),
  };
}

describe('the meter', () => {
  const estimate = estimateRunMicroUsd(DEEPSEEK, 3)!;
  const meter = (usage: MemoryUsage, hold: ReservationPort, cap: number | null, budget: number | null) =>
    createRunMeter({ account: ROOT as `0x${string}`, month: '2026-12', now: () => Date.UTC(2026, 11, 14), limits: { cap, budget }, usage, hold, log: () => {} });

  it('estimates the worst case and refuses a model with no price', async () => {
    expect(estimate).toBe(3 * (3_200 * 0.3 + 1_200 * 1.2));
    expect(estimateRunMicroUsd('@cf/acme/unknown', 3)).toBeNull();
    expect(await meter(new MemoryUsage(), memoryHold(), null, null).reserve('r', '@cf/acme/unknown', 3)).toMatchObject({ error: 'unpriced_model', status: 503 });
  });

  it('refuses past the account’s allowance with what is reserved, and past the plane’s budget', async () => {
    const usage = new MemoryUsage();
    const hold = memoryHold();
    const m = meter(usage, hold, 60_000, 500_000_000);
    await usage.record(ROOT, '2026-12', { ...runDelta({ model: DEEPSEEK, calls: 1, tokensIn: 0, tokensOut: 0, neurons: 5_200 }, 0) });
    expect(await m.reserve('r1', DEEPSEEK, 3)).toEqual({ ok: true }); // 57,200 used + 2,400 (one step) ≤ 60,000
    const second = await m.reserve('r2', DEEPSEEK, 3);
    expect(second).toMatchObject({ ok: false, status: 429, error: 'fair_use_cap', resetsAt: '2027-01-01T00:00:00.000Z' });
    // The refused one gave its global place back.
    expect(heldMicroUsd(hold.sql, 'global')).toBe(estimate / 3);
    const broke = meter(usage, memoryHold(), null, 1_000);
    expect(await broke.reserve('r3', DEEPSEEK, 3)).toMatchObject({ status: 503, error: 'ai_budget_reached' });
  });

  it('settles what the run used to the account and the plane, as an agent row with no turns, and releases', async () => {
    const usage = new MemoryUsage();
    const hold = memoryHold();
    const m = meter(usage, hold, 60_000, null);
    await m.reserve('r1', DEEPSEEK, 3);
    await m.settle('r1', { model: DEEPSEEK, calls: 2, tokensIn: 100, tokensOut: 10, neurons: 100 });
    expect(usage.rows.get(ROOT)).toMatchObject({ estimatedMicroUsd: 1_100, turns: 0 });
    expect(usage.rows.get('global')).toMatchObject({ estimatedMicroUsd: 1_100 });
    expect(heldMicroUsd(hold.sql, 'account') + heldMicroUsd(hold.sql, 'global')).toBe(0);
    expect(runDelta({ model: DEEPSEEK, calls: 1, tokensIn: 1_000, tokensOut: 100, neurons: null }, 0)).toMatchObject({ model: 'agent-run', estimatedMicroUsd: 420 });
  });

  it('holds and settles a run on its own side, or on both together while they share a limit', async () => {
    // One step of DeepSeek holds 2,400 micro-dollars.
    const spent = (micro: number) => ({ turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd: micro, model: null, modelMicroUsd: 0, at: 0 });
    const run = async (limits: { budget: number; side: 'free' | 'paid'; budgetRows: ('free' | 'paid')[] }, free: number, paid: number) => {
      const usage = new MemoryUsage();
      await usage.recordGlobal('2026-12', spent(free), 'free');
      await usage.recordGlobal('2026-12', spent(paid), 'paid');
      const m = createRunMeter({ account: ROOT as `0x${string}`, month: '2026-12', now: () => Date.UTC(2026, 11, 14), limits: { cap: null, ...limits }, usage, hold: memoryHold(), log: () => {} });
      const r = await m.reserve('r1', DEEPSEEK, 3);
      if (r.ok) await m.settle('r1', { model: DEEPSEEK, calls: 1, tokensIn: 100, tokensOut: 10, neurons: 100 });
      return [r.ok, usage.rows.get('global')!.estimatedMicroUsd, usage.rows.get('global:paid')!.estimatedMicroUsd];
    };
    const paid = { budget: 10_000, side: 'paid' as const, budgetRows: ['paid' as const] };
    const free = { budget: 10_000, side: 'free' as const, budgetRows: ['free' as const] };
    expect(await run(paid, 10_000, 7_600)).toEqual([true, 10_000, 8_700]);
    expect(await run(paid, 0, 7_601)).toEqual([false, 0, 7_601]);
    expect(await run(free, 7_600, 10_000)).toEqual([true, 8_700, 10_000]);
    expect(await run(free, 7_601, 0)).toEqual([false, 7_601, 0]);
    const shared = ['free' as const, 'paid' as const];
    expect(await run({ ...paid, budgetRows: shared }, 4_000, 3_600)).toEqual([true, 4_000, 4_700]);
    expect(await run({ ...paid, budgetRows: shared }, 4_000, 3_601)).toEqual([false, 4_000, 3_601]);
    expect(await run({ ...free, budgetRows: shared }, 4_000, 3_601)).toEqual([false, 4_000, 3_601]);
  });

  it('holds the plane’s reservations in one hub while the sides share a limit, then one a side; browser slots in one always', async () => {
    const asked: string[] = [];
    const hub = {
      reserve: async () => true,
      release: async () => {},
      acquireBrowse: async () => ({ ok: true }),
      releaseBrowse: async () => {},
    };
    const env = (over: Record<string, string>) =>
      ({ AGENT_HUB_DO: { getByName: (n: string) => (asked.push(n), hub) }, AI_MONTHLY_BUDGET_USD: '500', ...over }) as never;
    const names = async (over: Record<string, string>) => {
      asked.length = 0;
      const port = envReservations(env(over), ROOT)!;
      await port.reserve('global', 'r', 1, null, 0, 0);
      await port.release('global', 'r');
      await port.reserve('account', 'r', 1, null, 0, 0);
      return [...asked];
    };
    const PAID = { DEV_PRO_ROOTS: ROOT };
    const both = { AI_MONTHLY_PAID_BUDGET_USD: '7' };
    expect(await names({})).toEqual(['plane:global', 'plane:global', ROOT]);
    expect(await names(PAID)).toEqual(['plane:global', 'plane:global', ROOT]);
    expect(await names(both)).toEqual(['plane:global', 'plane:global', ROOT]);
    expect(await names({ ...both, ...PAID })).toEqual(['plane:global:paid', 'plane:global:paid', ROOT]);
    asked.length = 0;
    await envBrowseSlots(env({ ...both, ...PAID }), ROOT, 'a', AGENT_PLANS.pro)!.acquire('r', 0, 1);
    expect(asked).toEqual([ROOT, 'plane:global']);
  });

  it('runs an agent of the env on its account’s side: the rows read, the hub that holds and the row recorded', async () => {
    const run = async (over: Record<string, string>, spent: Record<string, number>) => {
      const recorded: string[] = [];
      const held: string[] = [];
      const env = {
        ENVIRONMENT: 'development',
        AI: { run: async () => ({ choices: [{ message: { content: 'All good.' } }], usage: { prompt_tokens: 100, completion_tokens: 10, neurons: 100 } }) },
        CHAT_USAGE_DO: {
          getByName: (n: string) => ({
            record: async () => void recorded.push(n),
            read: async (month: string) => ({ month, turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd: spent[n] ?? 0, lastTurnAt: 0, models: [] }),
          }),
        },
        AGENT_HUB_DO: {
          getByName: (n: string) => ({
            reserve: async (_s: string, _id: string, micro: number, limit: number | null, used: number) => (held.push(n), limit == null || used + micro <= limit),
            release: async () => {},
          }),
        },
        AI_MONTHLY_BUDGET_USD: '500',
        ...over,
      };
      const out = await envExecutor(env as never, ROOT, 'a1', () => {}, () => {})(input());
      // The two rows are written at once, in no order.
      return { ok: out.ok, held, recorded: recorded.sort() };
    };
    const PAID = { DEV_PRO_ROOTS: ROOT };
    const both = { AI_MONTHLY_PAID_BUDGET_USD: '7' };
    const full = { 'plane:global': 500_000_000 };
    expect(await run({ ...both, ...PAID }, full)).toEqual({ ok: true, held: ['plane:global:paid', ROOT], recorded: [ROOT, 'plane:global:paid'] });
    expect(await run(both, full)).toEqual({ ok: false, held: ['plane:global'], recorded: [] });
    expect(await run(both, { 'plane:global:paid': 7_000_000 })).toEqual({ ok: true, held: ['plane:global', ROOT], recorded: [ROOT, 'plane:global'] });
    expect(await run({ ...both, ...PAID }, { 'plane:global:paid': 7_000_000 })).toEqual({ ok: false, held: ['plane:global:paid'], recorded: [] });
    // No paid amount: 300 + 200 reach the one total, for a paid account too.
    const shared = { 'plane:global': 300_000_000, 'plane:global:paid': 200_000_000 };
    expect(await run(PAID, shared)).toEqual({ ok: false, held: ['plane:global'], recorded: [] });
    expect(await run({}, shared)).toEqual({ ok: false, held: ['plane:global'], recorded: [] });
    expect(await run(PAID, {})).toEqual({ ok: true, held: ['plane:global', ROOT], recorded: [ROOT, 'plane:global:paid'] });
  });

  it('counts a run on the second host in its account’s row, at that host’s price', async () => {
    const run = async (over: Record<string, string>) => {
      clearHostRest();
      const asked: string[] = [];
      const held: string[] = [];
      const rows: Record<string, number> = {};
      const env = {
        ENVIRONMENT: 'staging',
        AI_GATEWAY_ID: 'cofferdam-strict',
        CHAT_HOST: 'deepinfra',
        AI: {
          run: async () => (asked.push('workers-ai'), {}),
          fetch: async () => (asked.push('deepinfra'), Response.json({ choices: [{ message: { content: 'All good.' } }], usage: { prompt_tokens: 100, completion_tokens: 10, estimated_cost: 0.001234 } })),
        },
        CHAT_USAGE_DO: {
          getByName: (n: string) => ({
            record: async (_month: string, d: ChatUsageDelta) => void (rows[n] = (rows[n] ?? 0) + d.estimatedMicroUsd),
            read: async () => null,
          }),
        },
        AGENT_HUB_DO: { getByName: (n: string) => ({ reserve: async () => (held.push(n), true), release: async () => {} }) },
        AI_MONTHLY_BUDGET_USD: '500',
        ...over,
      };
      const out = await envExecutor(env as never, ROOT, 'a1', () => {}, () => {})(input());
      return { ok: out.ok, asked, held, rows };
    };
    const PAID = { DEV_PRO_ROOTS: ROOT };
    const both = { AI_MONTHLY_PAID_BUDGET_USD: '7' };
    // US$0.001234 is 1,234 micro-dollars.
    const went = { ok: true, asked: ['deepinfra'] };
    expect(await run(both)).toEqual({ ...went, held: ['plane:global', ROOT], rows: { [ROOT]: 1_234, 'plane:global': 1_234 } });
    expect(await run({ ...both, ...PAID })).toEqual({ ...went, held: ['plane:global:paid', ROOT], rows: { [ROOT]: 1_234, 'plane:global:paid': 1_234 } });
    // No paid amount: one hub for both sides, and still each side's own row.
    expect(await run({})).toEqual({ ...went, held: ['plane:global', ROOT], rows: { [ROOT]: 1_234, 'plane:global': 1_234 } });
    expect(await run(PAID)).toEqual({ ...went, held: ['plane:global', ROOT], rows: { [ROOT]: 1_234, 'plane:global:paid': 1_234 } });
  });

  it('fails closed when the meter cannot be read', async () => {
    const usage = new MemoryUsage();
    usage.fail = true;
    expect(await meter(usage, memoryHold(), 60_000, null).reserve('r', DEEPSEEK, 3)).toMatchObject({ status: 503, error: 'meter_unavailable' });
  });

  it('runs nothing unmetered, and settles a run that threw', async () => {
    const usage = new MemoryUsage();
    const hold = memoryHold();
    const base = { usage, hold, tools: fakeTools(), now: () => Date.UTC(2026, 11, 14), log: () => {}, cap: 60_000, budget: null, strictGateway: true };
    expect(await createExecutor(ROOT, { ...base, inference: null })(input())).toMatchObject({ ok: false, refusal: { error: 'ai_unprovisioned' } });
    expect(await createExecutor(ROOT, { ...base, usage: null, inference: fakeInference([{ content: 'x' }]) as never })(input())).toMatchObject({
      ok: false,
      refusal: { error: 'meter_unavailable' },
    });
    expect(await createExecutor(ROOT, { ...base, strictGateway: false, inference: fakeInference([{ content: 'x' }]) as never })(input())).toMatchObject({
      ok: false,
      refusal: { error: 'strict_gateway_required' },
    });
    const throwing = { model: async () => DEEPSEEK, run: async () => Promise.reject(new Error('boom')) };
    await expect(createExecutor(ROOT, { ...base, inference: throwing as never })(input())).rejects.toThrow('boom');
    expect(heldMicroUsd(hold.sql, 'account')).toBe(0);
    const ok = await createExecutor(ROOT, { ...base, inference: fakeInference([{ content: 'All good.', neurons: 50 }]) as never })(input());
    expect(ok).toMatchObject({ ok: true, card: { status: 'done' } });
    expect(usage.rows.get(ROOT)!.estimatedMicroUsd).toBe(550);
  });

  it('ends an agent run with a report on its last step, never at the step cap (Coffy, 2026-12-15)', async () => {
    const seen: Record<string, unknown>[] = [];
    // A model that keeps reading: without answerLast every step asks for tools and the run stops at `step_cap`.
    const inference = fakeInference([{ calls: [{ name: 'explain' }] }, { calls: [{ name: 'explain' }] }, { content: 'Brief.' }], seen);
    const base = { usage: new MemoryUsage(), hold: memoryHold(), tools: fakeTools(), now: () => Date.UTC(2026, 11, 15), log: () => {}, cap: 60_000, budget: null, strictGateway: true };
    const out = await createExecutor(ROOT, { ...base, inference: inference as never })({ ...input(), stepCap: 3 });
    expect(out).toMatchObject({ ok: true, card: { status: 'done' } });
    expect(seen).toHaveLength(3);
    expect(seen[2]!.tools ?? []).toEqual([]);
  });

  it('settles the model calls a run made before it threw', async () => {
    const usage = new MemoryUsage();
    const hold = memoryHold();
    const good = fakeInference([{ calls: [{ name: 'explain' }], neurons: 50 }]);
    let n = 0;
    const flaky = { model: good.model, run: async (op: InferenceOp, i: Record<string, unknown>) => (n++ === 0 ? good.run(op, i) : Promise.reject(new Error('boom'))) };
    // The run itself counts into the caller's accumulator, call by call.
    const acc: AgentRunUsage = { model: '', calls: 0, tokensIn: 0, tokensOut: 0, neurons: 0 };
    const twice = { model: good.model, run: async (op: InferenceOp, i: Record<string, unknown>) => (acc.calls === 0 ? good.run(op, i) : Promise.reject(new Error('boom'))) };
    await expect(runAgent({ inference: twice, tools: fakeTools(), now: () => 0, log: () => {} }, input(), acc)).rejects.toThrow('boom');
    expect(acc).toEqual({ model: DEEPSEEK, calls: 1, tokensIn: 100, tokensOut: 20, neurons: 50, microUsd: 550 });
    await expect(
      createExecutor(ROOT, { usage, hold, tools: fakeTools(), now: () => Date.UTC(2026, 11, 14), log: () => {}, cap: 60_000, budget: null, strictGateway: true, inference: flaky as never })(input()),
    ).rejects.toThrow('boom');
    expect(usage.rows.get(ROOT)).toMatchObject({ estimatedMicroUsd: 550 });
    expect(usage.rows.get('global')).toMatchObject({ estimatedMicroUsd: 550 });
    expect(heldMicroUsd(hold.sql, 'account') + heldMicroUsd(hold.sql, 'global')).toBe(0);
  });

  it('reserves every later step before its model call, so a run cannot pass the cap', async () => {
    const usage = new MemoryUsage();
    const hold = memoryHold();
    const cap = 6_000;
    let n = 0;
    // A model that never stops asking for a read, each with new arguments so the loop guard never ends it.
    const endless = {
      model: async () => DEEPSEEK,
      run: async () => ({
        choices: [{ message: { content: '', tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'explain', arguments: JSON.stringify({ n: n++ }) } }] } }],
        usage: { prompt_tokens: 100, completion_tokens: 20, neurons: 100 },
      }),
    };
    const out = await createExecutor(ROOT, { usage, hold, tools: fakeTools(), now: () => Date.UTC(2026, 11, 14), log: () => {}, cap, budget: null, strictGateway: true, inference: endless as never })(
      input({ stepCap: 20 }),
    );
    expect(out).toMatchObject({ ok: true, card: { status: 'skipped', reason: 'fair_use_cap' } });
    expect(n).toBeGreaterThan(1);
    expect(n).toBeLessThan(20);
    expect(usage.rows.get(ROOT)!.estimatedMicroUsd).toBe(n * 1_100);
    expect(usage.rows.get(ROOT)!.estimatedMicroUsd).toBeLessThanOrEqual(cap);
    expect(heldMicroUsd(hold.sql, 'account') + heldMicroUsd(hold.sql, 'global')).toBe(0);
  });
});

// ── One agent ────────────────────────────────────────────────────────────────

async function makeCore(over: { execute?: (i: ExecuteInput) => Promise<ExecuteResult>; now?: () => number; key?: CryptoKey | null; bornAt?: number } = {}) {
  const sql = sqlite();
  migrateAgentTables(sql);
  const alarms: (number | null)[] = [];
  const pushes: string[] = [];
  const logs: Record<string, unknown>[] = [];
  let routineOff = 0;
  const runs: ExecuteInput[] = [];
  const key = over.key === undefined ? await agentKey(SECRET)! : over.key;
  const core = new AgentCore({
    sql,
    objectName: `${ROOT}:a1`,
    key,
    now: over.now ?? (() => Date.UTC(2026, 11, 14, 12)),
    ...(over.bornAt != null ? { bornAt: over.bornAt } : {}),
    setAlarm: async (at) => void alarms.push(at),
    execute:
      over.execute ??
      (async (i) => {
        runs.push(i);
        return { ok: true, card: buildRunCard({ agentId: i.agentId, title: i.name, text: 'Nothing new.', status: 'done', trigger: i.trigger, at: 0 }) };
      }),
    routineOff: async () => void routineOff++,
    notify: async (push, id) => void pushes.push(`${push}:${id}`),
    log: (f) => logs.push(f),
  });
  return { core, sql, alarms, pushes, logs, runs, routineOff: () => routineOff };
}

const PUSH = 'p'.repeat(60);
const daily = { cron: '0 9 * * *', zone: 'America/New_York', enabled: true };

describe('an agent', () => {
  it('keeps its name and instruction sealed, and plans its routine', async () => {
    const { core, sql, alarms } = await makeCore();
    const view = await core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'Find welding jobs', routine: daily, stepCap: 3, push: PUSH });
    expect(view).toMatchObject({ name: 'Jobs', instruction: 'Find welding jobs', nextRunAt: '2026-12-14T14:00:00.000Z', pushOn: true, running: false });
    expect(alarms).toEqual([Date.UTC(2026, 11, 14, 14)]);
    expect(JSON.stringify(sql.exec('SELECT * FROM agent').toArray())).not.toMatch(/Jobs|welding/);
    expect(await (await makeCore({ key: null })).core.create({ id: 'a1', owner: ROOT, name: 'J', instruction: 'x', routine: null, stepCap: 3, push: null })).toBe(
      'agent_key_unprovisioned',
    );
  });

  it('treats a lease taken before this incarnation as a dead run: not busy, not running, and clearable (2026-12-15)', async () => {
    const now = Date.UTC(2026, 11, 14, 12);
    const first = await makeCore({ now: () => now });
    await first.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: null, stepCap: 3, push: null });
    const row = readAgentRow(first.sql)!;
    writeAgentRow(first.sql, { ...row, runningSince: now - 60_000 });
    // The same storage after a reset: the lease predates this incarnation.
    const after = new AgentCore({ ...(first.core as unknown as { deps: ConstructorParameters<typeof AgentCore>[0] }).deps, bornAt: now - 1_000 });
    expect(after.leaseHeld(readAgentRow(first.sql)!, now)).toBe(false);
    expect(after.clearStaleLease()).toBe(true);
    expect(readAgentRow(first.sql)!.runningSince).toBeNull();
    // A lease taken in this incarnation still holds.
    writeAgentRow(first.sql, { ...readAgentRow(first.sql)!, runningSince: now - 500 });
    expect(after.leaseHeld(readAgentRow(first.sql)!, now)).toBe(true);
    expect(await after.run('manual')).toBe('busy');
  });

  it('runs now, keeps the card sealed, and refuses a second run while one runs', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { core, sql } = await makeCore({
      execute: async (i) => {
        await gate;
        return { ok: true, card: buildRunCard({ agentId: i.agentId, title: i.name, text: 'Two new jobs.', status: 'done', trigger: i.trigger, at: 0 }) };
      },
    });
    await core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: null, stepCap: 3, push: null });
    const first = core.run('manual');
    await new Promise((r) => setTimeout(r, 5));
    expect(await core.run('manual')).toBe('busy');
    release();
    expect(await first).toMatchObject({ ok: true, card: { lines: ['Two new jobs.'] } });
    expect(JSON.stringify(sql.exec('SELECT * FROM results').toArray())).not.toContain('Two new jobs');
    expect(await core.results()).toMatchObject([{ trigger: 'manual', status: 'done', card: { lines: ['Two new jobs.'] } }]);
  });

  it('gives a manual run the person’s kept zone and locale, so its prompt is in their day', async () => {
    const seen: Record<string, unknown>[] = [];
    const executor = createExecutor(ROOT, {
      usage: new MemoryUsage(),
      hold: memoryHold(),
      tools: fakeTools(),
      now: () => Date.UTC(2026, 11, 14, 20, 30),
      log: () => {},
      cap: 60_000,
      budget: null,
      strictGateway: true,
      inference: fakeInference([{ content: 'Nothing today.', neurons: 50 }], seen) as never,
    });
    const runs: ExecuteInput[] = [];
    const { core } = await makeCore({ execute: async (i) => (runs.push(i), executor(i)) });
    await core.create({ id: 'a1', owner: ROOT, name: 'Day', instruction: 'What is on today?', routine: null, stepCap: 3, push: null, place: { locale: 'ja-JP', zone: 'Asia/Tokyo' } });
    expect(await core.run('manual')).toMatchObject({ ok: true, card: { status: 'done' } });
    expect(runs[0]).toMatchObject({ trigger: 'manual', zone: 'Asia/Tokyo', locale: 'ja-JP' });
    const system = String((seen[0]!.messages as { content: string }[])[0]!.content);
    // 20:30 UTC on the 14th is 05:30 on Tuesday the 15th in Tokyo.
    expect(system).toContain('Tuesday, December 15, 2026');
    expect(system).toContain("the person's own time (Tokyo time)");
    expect(system).toContain('(ja-JP)');
    expect(system).toContain('explain (Explain)');
  });

  it('answers a refused manual run without keeping it, and keeps a refused routine run as skipped', async () => {
    const refusal = { ok: false as const, status: 429 as const, error: 'fair_use_cap' as const, resetsAt: '2027-01-01T00:00:00.000Z' };
    const { core } = await makeCore({ execute: async () => ({ ok: false, refusal }) });
    await core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: null, stepCap: 3, push: PUSH });
    expect(await core.run('manual')).toEqual({ ok: false, refusal });
    expect(await core.results()).toEqual([]);
    await core.run('routine');
    expect(await core.results()).toMatchObject([{ status: 'skipped', card: { reason: 'fair_use_cap' } }]);
  });

  it('runs its routine on the alarm, pushes, and plans the next run across a clock change', async () => {
    let now = Date.UTC(2026, 10, 1, 13, 0); // 2026-11-01 09:00 EDT is gone: New York fell back at 06:00Z
    const h = await makeCore({ now: () => now });
    now = Date.UTC(2026, 9, 31, 12);
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: daily, stepCap: 3, push: PUSH });
    expect(h.alarms.at(-1)).toBe(Date.UTC(2026, 9, 31, 13)); // Saturday 09:00 EDT
    now = Date.UTC(2026, 9, 31, 13, 0, 5);
    await h.core.alarm();
    expect(h.runs).toMatchObject([{ background: true, trigger: 'routine' }]);
    expect(h.pushes).toEqual([`${PUSH}:a1`]);
    expect(h.alarms.at(-1)).toBe(Date.UTC(2026, 10, 1, 14)); // Sunday 09:00 EST
  });

  it('skips a missed run and plans the next one after now', async () => {
    let now = Date.UTC(2026, 11, 13, 12);
    const h = await makeCore({ now: () => now });
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: daily, stepCap: 3, push: null });
    now = Date.UTC(2026, 11, 14, 12); // the plane slept through yesterday's 09:00
    await h.core.alarm();
    expect(h.runs).toEqual([]);
    expect(await h.core.results()).toMatchObject([{ status: 'skipped', card: { reason: 'missed' } }]);
    expect(h.alarms.at(-1)).toBe(Date.UTC(2026, 11, 14, 14));
  });

  it('turns the routine off after ten failures in a row', async () => {
    let now = Date.UTC(2026, 11, 1, 12);
    const h = await makeCore({ now: () => now, execute: async () => Promise.reject(new Error('model down')) });
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: daily, stepCap: 3, push: null });
    for (let i = 0; i < MAX_FAILURES; i++) {
      now = h.alarms.at(-1)!;
      await h.core.alarm();
    }
    const view = await h.core.get();
    expect(view).toMatchObject({ failures: MAX_FAILURES, routine: { enabled: false }, nextRunAt: null });
    expect(h.alarms.at(-1)).toBeNull();
    expect(h.routineOff()).toBe(1);
    expect(h.logs).toContainEqual({ event: 'agent_routine_off', reason: 'failures' });
    // Turning it on again starts the count afresh.
    expect(await h.core.update({ routine: daily })).toMatchObject({ failures: 0, routine: { enabled: true } });
  });

  it('never turns a routine off for cant_do, which injected text could cause, and leaves the count as it was', async () => {
    let now = Date.UTC(2026, 11, 1, 12);
    let status: 'cant_do' | 'tool_failed' = 'tool_failed';
    const h = await makeCore({
      now: () => now,
      execute: async () => ({ ok: true, card: buildRunCard({ agentId: 'a1', title: 'Jobs', text: 'x', status, trigger: 'routine', at: 0 }) }),
    });
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: daily, stepCap: 3, push: null });
    for (let i = 0; i < 3; i++) {
      now = h.alarms.at(-1)!;
      await h.core.alarm();
    }
    expect(await h.core.get()).toMatchObject({ failures: 3 });
    status = 'cant_do';
    for (let i = 0; i < MAX_FAILURES * 2; i++) {
      now = h.alarms.at(-1)!;
      await h.core.alarm();
    }
    expect(await h.core.get()).toMatchObject({ failures: 3, routine: { enabled: true } });
    expect(h.routineOff()).toBe(0);
    status = 'tool_failed';
    for (let i = 3; i < MAX_FAILURES; i++) {
      now = h.alarms.at(-1)!;
      await h.core.alarm();
    }
    expect(await h.core.get()).toMatchObject({ failures: MAX_FAILURES, routine: { enabled: false } });
    expect(h.routineOff()).toBe(1);
  });

  it('frees a run that crashed after the lease', async () => {
    let now = Date.UTC(2026, 11, 14);
    const h = await makeCore({ now: () => now });
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: null, stepCap: 3, push: null });
    h.sql.exec('UPDATE agent SET running_since = ?', now);
    expect(await h.core.run('manual')).toBe('busy');
    now += RUN_LEASE_MS;
    expect(await h.core.run('manual')).toMatchObject({ ok: true });
  });

  it('keeps nothing of a run whose agent was deleted while it ran, so its routine stays gone', async () => {
    let finish!: (r: ExecuteResult) => void;
    let now = Date.UTC(2026, 11, 13, 12);
    const h = await makeCore({ now: () => now, execute: () => new Promise<ExecuteResult>((r) => (finish = r)) });
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: daily, stepCap: 3, push: PUSH });
    now = Date.UTC(2026, 11, 13, 14, 0, 5);
    const alarm = h.core.alarm();
    await new Promise((r) => setTimeout(r, 5));
    expect(await h.core.remove()).toBe(true);
    finish({ ok: true, card: buildRunCard({ agentId: 'a1', title: 'Jobs', text: 'Two new jobs.', status: 'done', trigger: 'routine', at: 0 }) });
    await alarm;
    expect(h.sql.exec('SELECT * FROM agent').toArray()).toEqual([]);
    expect(h.sql.exec('SELECT * FROM results').toArray()).toEqual([]);
    expect(h.alarms.at(-1)).toBeNull();
    expect(h.pushes).toEqual([]);
    expect(h.logs).toContainEqual({ event: 'agent_run_orphaned', trigger: 'routine', status: 'done' });
  });
});

describe('the agent object with AGENTS_ENABLED off', () => {
  async function object(enabled: string) {
    const sql = sqlite();
    migrateAgentTables(sql);
    const alarms: (number | null)[] = [];
    const ctx = {
      storage: { sql, setAlarm: async (at: number) => void alarms.push(at), deleteAlarm: async () => void alarms.push(null) },
      blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
      waitUntil: () => {},
    };
    const env = { AGENTS_ENABLED: enabled, AGENT_KEY: SECRET };
    const agent = new AgentDO(ctx as never, env as never);
    await new Promise((r) => setTimeout(r, 0));
    return { agent, sql, alarms };
  }

  it('runs nothing, and its routine looks again in fifteen minutes', async () => {
    const o = await object('false');
    const t0 = Date.now();
    await o.agent.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: { cron: '* * * * *', zone: 'UTC', enabled: true }, stepCap: 3, push: null });
    o.sql.exec('UPDATE agent SET next_run_at = ?', t0 - 1_000);
    await o.agent.alarm();
    expect(o.alarms.at(-1)).toBeGreaterThanOrEqual(t0 + DISABLED_RETRY_MS);
    expect(await o.agent.run('manual')).toBe('not_found');
    expect(o.sql.exec('SELECT * FROM results').toArray()).toEqual([]);
    expect(o.sql.exec('SELECT running_since, last_run_at FROM agent').toArray()).toEqual([{ running_since: null, last_run_at: null }]);
  });

  it('leaves an agent with no routine on no alarm', async () => {
    const o = await object('');
    await o.agent.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: null, stepCap: 3, push: null });
    const before = o.alarms.length;
    await o.agent.alarm();
    expect(o.alarms.length).toBe(before);
  });
});
