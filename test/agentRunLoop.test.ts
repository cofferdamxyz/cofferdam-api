// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The honest, parallel agent loop (workspace decision 0133 rules 5 to 7): one step's reads run at once and answer in
 * the model's order; an invented tool is refused and never reaches the card; `finish` ends a run `cant_do` or
 * `nothing_new`; failed tools end it `tool_failed`; a call that reports tokens but zero neurons is priced from its
 * tokens; the allowance is reserved step by step, so Free's daily routine fits its month; the system prompt carries
 * the person's day, zone, locale and the tools the agent has; and the core's routine outcomes (a run already going,
 * the failure streak, which runs push).
 */

import 'temporal-polyfill/global';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import { buildRunCard, type RunStatus } from '../src/services/agents/card.js';
import { AgentCore, type AgentResult, type ExecuteInput, type ExecuteResult } from '../src/services/agents/core.js';
import { createRunMeter, estimateRunMicroUsd, estimateStepMicroUsd, type ReservationPort } from '../src/services/agents/meter.js';
import {
  AGENT_MAX_TOKENS,
  AGENT_STEP_INPUT_TOKENS,
  agentGrant,
  agentSystem,
  callMicroUsd,
  estimateInputTokens,
  FINISH_TOOL,
  INSTRUCTION_MAX_CHARS,
  runAgent,
  usageOf,
  ZONE_RULE,
  type AgentRunUsage,
  type AgentTools,
} from '../src/services/agents/run.js';
import { agentKey } from '../src/services/agents/seal.js';
import { heldMicroUsd, migrateAgentTables, migrateHubTables, release, reserve, type AgentSql } from '../src/services/agents/store.js';
import type { ChatMonthUsage, ChatUsageDelta, ChatUsageStore } from '../src/services/chatUsageStore.js';
import { MODEL_PRICES, OPS, type InferenceOp } from '../src/services/inference/index.js';
import { checkGrant } from '../src/tools/grants.js';
import { describe as describeTool, TOOLS } from '../src/tools/registry.js';
import type { ToolDescriptor, ToolResult } from '../src/tools/types.js';

const MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
const ROOT = '0x' + 'cd'.repeat(20);
const SECRET = 'a-test-secret-that-is-long-enough-1234';

function sqlite(): AgentSql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

type Answer = { content?: string; calls?: { name: string; args?: unknown; id?: string }[]; usage?: Record<string, unknown> };

function fakeInference(answers: Answer[]) {
  const seen: Record<string, unknown>[] = [];
  let i = 0;
  return {
    seen,
    model: async (_op: InferenceOp) => MODEL,
    run: async (_op: InferenceOp, input: Record<string, unknown>) => {
      seen.push(JSON.parse(JSON.stringify(input)) as Record<string, unknown>);
      const a = answers[Math.min(i++, answers.length - 1)]!;
      return {
        choices: [
          {
            message: {
              content: a.content ?? '',
              tool_calls: (a.calls ?? []).map((c, n) => ({ id: c.id ?? `c${n}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
            },
          },
        ],
        usage: a.usage ?? { prompt_tokens: 100, completion_tokens: 20, neurons: 10 },
      };
    },
  };
}

const descriptor = (name: string, mark: 'read' | 'draft' = 'read', title = name): ToolDescriptor => ({
  name,
  title,
  description: 'd',
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  annotations: { readOnlyHint: mark === 'read', destructiveHint: false, idempotentHint: true, openWorldHint: false },
  mark,
  budget: 'none',
  card: null,
});

const ok = (text: string): ToolResult => ({ status: 'ok', content: [{ type: 'text', text }], card: null });
const failed: ToolResult = { status: 'error', content: [{ type: 'text', text: 'Unavailable.' }], isError: true, error: 'unavailable', card: null };

/** Tools that answer through `answer`, each call recorded with its arguments. */
function tools(answer: (name: string, args: unknown) => Promise<ToolResult>, all = [descriptor('my_schedule', 'read', 'Your schedule'), descriptor('my_payments', 'read', 'Your payments'), descriptor('draft_job', 'draft')]) {
  const calls: { name: string; args: unknown }[] = [];
  const t: AgentTools = {
    list: () => all,
    markOf: (n) => all.find((d) => d.name === n)?.mark ?? (n === 'get_plan' ? 'read' : null),
    titleOf: (n) => all.find((d) => d.name === n)?.title ?? null,
    call: async (name, args) => {
      calls.push({ name, args });
      return answer(name, args);
    },
  };
  return { t, calls };
}

const input = (over: Partial<ExecuteInput> = {}): ExecuteInput => ({
  agentId: 'a1',
  name: 'Coffy',
  instruction: 'How much money did we make this week?',
  background: false,
  stepCap: 3,
  trigger: 'manual',
  zone: 'America/Sao_Paulo',
  locale: 'pt-BR',
  ...over,
});

const deps = (inference: ReturnType<typeof fakeInference>, t: AgentTools, extra: Partial<Parameters<typeof runAgent>[0]> = {}) => ({
  inference,
  tools: t,
  now: () => Date.UTC(2026, 11, 14, 2, 30), // Sunday 23:30 in São Paulo, Monday in UTC
  log: () => {},
  ...extra,
});

describe('the loop', () => {
  it('answers "how much money did we make this week" from my_payments, with no address anywhere', async () => {
    const { t, calls } = tools(async () => ok('Received this week: 1,250.00 USDC in 3 payments.'));
    const inference = fakeInference([
      { calls: [{ name: 'my_payments', args: { period: 'week', direction: 'in' } }] },
      { content: 'This week you received 1,250.00 USDC in 3 payments.' },
    ]);
    const out = await runAgent(deps(inference, t), input());
    expect(calls).toEqual([{ name: 'my_payments', args: { period: 'week', direction: 'in' } }]);
    expect(out.card).toMatchObject({ status: 'done', reason: null, lines: ['This week you received 1,250.00 USDC in 3 payments.'] });
    expect(JSON.stringify(inference.seen)).not.toMatch(/0x[0-9a-fA-F]{40}/);
  });

  it('runs one step’s reads at once and answers them in the model’s order', async () => {
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { t } = tools(async (name) => {
      started += 1;
      if (started === 2) release();
      await gate; // each waits until both have started: only concurrent calls finish
      return ok(name === 'my_schedule' ? 'Tomorrow 08:00 to 16:00, on site.' : 'Received 10 USDC.');
    });
    const inference = fakeInference([
      { calls: [{ name: 'my_payments', args: { period: 'today' }, id: 'pay' }, { name: 'my_schedule', args: { range: 'tomorrow' }, id: 'sched' }] },
      { content: 'Busy tomorrow; 10 USDC in today.' },
    ]);
    const out = await runAgent(deps(inference, t), input());
    expect(out.card.status).toBe('done');
    const toolMsgs = (inference.seen[1]!.messages as { role: string; tool_call_id?: string; content: string }[]).filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(['pay', 'sched']);
    expect(toolMsgs[0]!.content).toContain('Received 10 USDC.');
    expect(toolMsgs[1]!.content).toContain('on site');
  });

  it('blocks an invented tool and a read it was not offered, and never puts either on the card', async () => {
    const logs: Record<string, unknown>[] = [];
    const { t, calls } = tools(async () => ok('x'));
    const inference = fakeInference([{ calls: [{ name: 'send_money', args: { to: 'bob' } }, { name: 'get_plan' }] }, { content: 'I cannot send money.' }]);
    const out = await runAgent(deps(inference, t, { log: (f) => logs.push(f) }), input());
    expect(calls).toEqual([]);
    expect(out.card).toMatchObject({ status: 'cant_do', asks: [] });
    expect(JSON.stringify(out.card)).not.toContain('send_money');
    expect(logs.map((l) => [l.tool, l.policy])).toEqual([
      ['unknown', 'block'],
      ['get_plan', 'block'],
    ]);
  });

  it('ends cant_do and nothing_new through finish, without another model call', async () => {
    const { t } = tools(async () => ok('x'));
    const cant = fakeInference([{ calls: [{ name: FINISH_TOOL, args: { outcome: 'cant_do', line: 'I cannot read single transactions; I can total what came in this week.' } }] }]);
    const a = await runAgent(deps(cant, t), input({ instruction: 'Who paid me on Tuesday?' }));
    expect(a.card).toMatchObject({ status: 'cant_do', needsYou: false, lines: ['I cannot read single transactions; I can total what came in this week.'] });
    expect(cant.seen).toHaveLength(1);
    const quiet = fakeInference([{ calls: [{ name: 'my_schedule', args: { range: 'today' } }] }, { calls: [{ name: FINISH_TOOL, args: { outcome: 'nothing_new', line: 'Nothing new today.' } }] }]);
    const b = await runAgent(deps(quiet, t), input({ background: true, trigger: 'routine' }));
    expect(b.card).toMatchObject({ status: 'nothing_new', lines: ['Nothing new today.'] });
    // An outcome finish does not know is not an ending: the text answers.
    const odd = fakeInference([{ content: 'Here it is.', calls: [{ name: FINISH_TOOL, args: { outcome: 'done', line: 'x' } }] }]);
    expect((await runAgent(deps(odd, t), input())).card.status).toBe('done');
  });

  it('is tool_failed when every tool it needed failed, done when some answered, failed on an empty answer', async () => {
    const down = tools(async () => failed);
    const all = await runAgent(deps(fakeInference([{ calls: [{ name: 'my_payments', args: { period: 'week' } }] }, { content: 'I could not read your payments.' }]), down.t), input());
    expect(all.card).toMatchObject({ status: 'tool_failed', reason: 'tool_failed' });
    const thrown = tools(async () => Promise.reject(new Error('boom')));
    expect((await runAgent(deps(fakeInference([{ calls: [{ name: 'my_payments' }] }, { content: 'No.' }]), thrown.t), input())).card.status).toBe('tool_failed');
    const half = tools(async (n) => (n === 'my_payments' ? failed : ok('Free all day.')));
    const some = await runAgent(deps(fakeInference([{ calls: [{ name: 'my_payments' }, { name: 'my_schedule' }] }, { content: 'Free all day; payments unavailable.' }]), half.t), input());
    expect(some.card).toMatchObject({ status: 'done', reason: null });
    const empty = await runAgent(deps(fakeInference([{ content: '' }]), half.t), input());
    expect(empty.card).toMatchObject({ status: 'failed', reason: 'model_failed' });
  });

  it('writes a system prompt with the person’s day, zone and locale, and only the tools it has', async () => {
    const { t } = tools(async () => ok('x'));
    const inference = fakeInference([{ content: 'Ok.' }]);
    await runAgent(deps(inference, t), input());
    const system = (inference.seen[0]!.messages as { role: string; content: string }[])[0]!.content;
    expect(system).toContain('Sunday, December 13, 2026');
    // The zone in plain words, never the id (the id is only in the tools' structured values).
    expect(system).toContain("the person's own time (Sao Paulo time)");
    expect(system).not.toMatch(/^Now: .*America\/Sao_Paulo/m);
    expect(system).toContain(ZONE_RULE);
    expect(system).toContain('(pt-BR)');
    expect(system).toContain('my_schedule (Your schedule)');
    expect(system).toContain('my_payments (Your payments)');
    expect(system).not.toContain('draft_job');
    expect(inference.seen[0]!.reasoning_effort).toBe('low');
    // An unknown zone falls back to UTC; a malformed locale is left out.
    const plain = agentSystem({ zone: 'Mars/Olympus', locale: 'x' }, Date.UTC(2026, 11, 14, 2, 30), []);
    expect(plain).toContain('Monday, December 14, 2026');
    expect(plain).toContain("the person's own time (UTC)");
    expect(plain).toContain('You have no tools');
    expect(plain).not.toMatch(/person's language \(/);
  });
});

describe('pricing a step', () => {
  it('prices zero neurons with tokens from the tokens, and cached prompt tokens at the cached rate', () => {
    const zero = usageOf({ usage: { prompt_tokens: 1_000, completion_tokens: 100, neurons: 0 } });
    expect(zero.neurons).toBeNull();
    expect(callMicroUsd(MODEL, zero)).toBe(1_000 * 0.3 + 100 * 1.2);
    const cached = usageOf({ usage: { prompt_tokens: 1_000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } } });
    expect(callMicroUsd(MODEL, cached)).toBe(Math.round(200 * 0.3 + 800 * 0.006 + 100 * 1.2));
    expect(callMicroUsd(MODEL, usageOf({ usage: { prompt_tokens: 1_000, completion_tokens: 100, neurons: 20 } }))).toBe(220);
    expect(usageOf({ usage: { neurons: 0 } }).neurons).toBe(0);
  });

  it('pins agent-run to the 1214 snapshot, priced, and leaves the Thinking tier on 1017', () => {
    expect(OPS['agent-run'].model).toBe(MODEL);
    expect(MODEL_PRICES[MODEL]).toMatchObject({ input: 0.3, output: 1.2 });
    expect(OPS['chat-reasoning'].model).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1017');
    expect(OPS['work-job-profile'].model).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1017');
  });

  it('bounds the first step by AGENT_STEP_INPUT_TOKENS, with the real tools and the longest instruction', () => {
    const grant = agentGrant('a1', 0);
    const real = TOOLS.filter((d) => d.mark === 'read' && checkGrant(grant, d, 0).ok).map(describeTool);
    const defs = real.map((d) => ({ type: 'function', function: { name: d.name, description: d.description, parameters: d.inputSchema } }));
    const finishDef = { type: 'function', function: { name: FINISH_TOOL, description: 'x'.repeat(420), parameters: { type: 'object', properties: { outcome: {}, line: {} } } } };
    const messages = [
      { role: 'system', content: agentSystem({ zone: 'America/Sao_Paulo', locale: 'pt-BR' }, 0, real) },
      { role: 'user', content: 'é'.repeat(INSTRUCTION_MAX_CHARS) },
    ];
    expect(estimateInputTokens(messages, [...defs, finishDef])).toBeLessThanOrEqual(AGENT_STEP_INPUT_TOKENS);
  });
});

// ── The meter, step by step ─────────────────────────────────────────────────

class MemoryUsage implements ChatUsageStore {
  rows = new Map<string, ChatMonthUsage>();
  private add(k: string, month: string, d: ChatUsageDelta) {
    const r = this.rows.get(k) ?? { month, turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd: 0, lastTurnAt: 0, models: [] };
    r.estimatedMicroUsd += d.estimatedMicroUsd;
    this.rows.set(k, r);
  }
  async record(a: string, m: string, d: ChatUsageDelta) {
    this.add(a.toLowerCase(), m, d);
  }
  async recordGlobal(m: string, d: ChatUsageDelta) {
    this.add('global', m, d);
  }
  async read(a: string) {
    return this.rows.get(a.toLowerCase()) ?? null;
  }
  async readGlobal() {
    return this.rows.get('global') ?? null;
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

const meterFor = (usage: MemoryUsage, hold: ReservationPort, cap: number | null, budget: number | null = null) =>
  createRunMeter({ account: ROOT as `0x${string}`, month: '2026-12', now: () => Date.UTC(2026, 11, 14), limits: { cap, budget }, usage, hold, log: () => {} });

describe('reserving step by step', () => {
  const step = estimateStepMicroUsd(MODEL)!;

  it('holds one step first, then raises the hold to what was spent plus the next step, never counting itself twice', async () => {
    expect(step).toBe(AGENT_STEP_INPUT_TOKENS * 0.3 + AGENT_MAX_TOKENS * 1.2);
    const usage = new MemoryUsage();
    const hold = memoryHold();
    const m = meterFor(usage, hold, 10_000, 1_000_000);
    expect(await m.reserve('r1', MODEL, 3)).toEqual({ ok: true });
    expect(heldMicroUsd(hold.sql, 'account')).toBe(step);
    // 780 spent and a 3,000-token step: 780 + 2,340, though the old hold plus the new would pass 10,000 only later.
    expect(await m.reserveStep('r1', MODEL, 780, AGENT_STEP_INPUT_TOKENS)).toEqual({ ok: true });
    expect(heldMicroUsd(hold.sql, 'account')).toBe(780 + step);
    expect(await m.reserveStep('r1', MODEL, 2_000, AGENT_STEP_INPUT_TOKENS)).toEqual({ ok: true });
    expect(heldMicroUsd(hold.sql, 'account')).toBe(2_000 + step);
    // A step past the allowance is refused, and both hubs keep the hold they had.
    expect(await m.reserveStep('r1', MODEL, 9_000, 3_000)).toMatchObject({ ok: false, status: 429, error: 'fair_use_cap' });
    expect(heldMicroUsd(hold.sql, 'account')).toBe(2_000 + step);
    expect(heldMicroUsd(hold.sql, 'global')).toBe(2_000 + step);
    await m.settle('r1', { model: MODEL, calls: 2, tokensIn: 0, tokensOut: 0, neurons: null, microUsd: 2_000 });
    expect(heldMicroUsd(hold.sql, 'account') + heldMicroUsd(hold.sql, 'global')).toBe(0);
    expect(usage.rows.get(ROOT)!.estimatedMicroUsd).toBe(2_000);
  });

  it('stops a run whose next step the allowance refuses, as skipped, and settles what it spent', async () => {
    const { t } = tools(async () => ok('x'));
    const asked: [number, number][] = [];
    const inference = fakeInference([{ content: 'Looking.', calls: [{ name: 'my_schedule' }] }, { content: 'never' }]);
    const acc: AgentRunUsage = { model: '', calls: 0, tokensIn: 0, tokensOut: 0, neurons: 0 };
    const out = await runAgent(
      deps(inference, t, {
        reserveStep: async (spent, tokens) => (asked.push([spent, tokens]), { ok: false, status: 429, error: 'fair_use_cap' }),
      }),
      input(),
      acc,
    );
    expect(out.card).toMatchObject({ status: 'skipped', reason: 'fair_use_cap', lines: ['Looking.'] });
    expect(inference.seen).toHaveLength(1);
    expect(asked).toHaveLength(1);
    expect(asked[0]![0]).toBe(110); // 10 neurons × 11
    expect(asked[0]![1]).toBeGreaterThan(0);
    expect(acc.microUsd).toBe(110);
  });

  it('fits a daily routine in Free’s month (CHAT_MONTHLY_USD_CAP 0.06), where a whole-run reservation did not', async () => {
    const cap = 60_000;
    // A typical routine: two steps, 1,600 then 2,400 tokens in, 250 then 300 out, no neurons reported, no cache.
    const run: AgentRunUsage = { model: MODEL, calls: 2, tokensIn: 4_000, tokensOut: 550, neurons: null };
    const perRun = 4_000 * 0.3 + 550 * 1.2;
    expect(perRun).toBe(1_860);
    const month = async (wholeRun: boolean) => {
      const usage = new MemoryUsage();
      const m = meterFor(usage, memoryHold(), cap);
      let days = 0;
      for (let day = 1; day <= 31; day++) {
        const id = `d${day}`;
        if (!(await m.reserve(id, MODEL, 3)).ok) break;
        if (wholeRun) {
          // The old reservation: three worst-case steps at the old 6,000-token estimate, before the run.
          const old = 3 * (6_000 * 0.3 + AGENT_MAX_TOKENS * 1.2);
          const used = (await usage.read(ROOT))?.estimatedMicroUsd ?? 0;
          if (used + old > cap) {
            await m.settle(id, null);
            break;
          }
        } else if (!(await m.reserveStep(id, MODEL, 1_600 * 0.3 + 250 * 1.2, 3_000)).ok) {
          break;
        }
        await m.settle(id, run);
        days += 1;
      }
      return days;
    };
    expect(await month(false)).toBe(31);
    expect(await month(true)).toBeLessThan(31);
    expect(estimateRunMicroUsd(MODEL, 3)).toBe(3 * step);
  });
});

// ── The core's routine outcomes ─────────────────────────────────────────────

async function makeCore(execute: (i: ExecuteInput) => Promise<ExecuteResult>, now: () => number) {
  const sql = sqlite();
  migrateAgentTables(sql);
  const pushes: string[] = [];
  const alarms: (number | null)[] = [];
  const core = new AgentCore({
    sql,
    objectName: `${ROOT}:a1`,
    key: await agentKey(SECRET),
    now,
    setAlarm: async (at) => void alarms.push(at),
    execute,
    routineOff: async () => {},
    notify: async (push, id) => void pushes.push(`${push}:${id}`),
    log: () => {},
  });
  return { core, sql, pushes, alarms };
}

const PUSH = 'p'.repeat(60);
const daily = { cron: '0 9 * * *', zone: 'America/Sao_Paulo', enabled: true };
const cardOf = (i: ExecuteInput, status: RunStatus) => ({
  ok: true as const,
  card: buildRunCard({ agentId: i.agentId, title: i.name, text: 'x', status, trigger: i.trigger, at: 0 }),
});

describe('routine outcomes', () => {
  it('records a routine run that meets Run now as skipped (busy)', async () => {
    let now = Date.UTC(2026, 11, 13, 11, 55); // Run now starts five minutes before the routine, inside its lease
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = await makeCore(async (i) => (i.trigger === 'manual' ? (await gate, cardOf(i, 'done')) : cardOf(i, 'done')), () => now);
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Coffy', instruction: 'x', routine: daily, stepCap: 3, push: PUSH });
    const manual = h.core.run('manual');
    await new Promise((r) => setTimeout(r, 5));
    now = Date.UTC(2026, 11, 13, 12, 0, 5); // 09:00 in São Paulo
    await h.core.alarm();
    release();
    await manual;
    const results = (await h.core.results()) as AgentResult[];
    expect(results.map((r) => [r.trigger, r.status, r.card?.reason])).toEqual(
      expect.arrayContaining([
        ['routine', 'skipped', 'busy'],
        ['manual', 'done', null],
      ]),
    );
    expect(h.pushes).toEqual([]);
    expect(await h.core.get()).toMatchObject({ failures: 0 });
  });

  it('counts tool_failed toward the streak but never cant_do, without a push; nothing_new resets it without a push; done pushes', async () => {
    let now = Date.UTC(2026, 11, 13, 11);
    const statuses: RunStatus[] = ['cant_do', 'tool_failed', 'nothing_new', 'done'];
    let n = 0;
    const seen: ExecuteInput[] = [];
    const h = await makeCore(async (i) => (seen.push(i), cardOf(i, statuses[n++]!)), () => now);
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Coffy', instruction: 'x', routine: daily, stepCap: 3, push: PUSH });
    const failures: number[] = [];
    for (let k = 0; k < statuses.length; k++) {
      now = h.alarms.at(-1)!;
      await h.core.alarm();
      failures.push(((await h.core.get()) as { failures: number }).failures);
    }
    // cant_do is the model's choice, which injected text could steer: it leaves the count as it was (core.ts).
    expect(failures).toEqual([0, 1, 0, 0]);
    expect(h.pushes).toEqual([`${PUSH}:a1`]);
    expect(seen[0]).toMatchObject({ zone: 'America/Sao_Paulo', background: true });
  });
});
