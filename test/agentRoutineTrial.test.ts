// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The founder's rulings of 2026-12-15 (workspace decisions 0112, 0133, 0136): the monthly AI allowance by plan
 * (`monthlyCapMicro`: Free's `CHAT_MONTHLY_USD_CAP`, Pro's $2 for the development accounts of `DEV_PRO_ROOTS`), and
 * Free's routine trial (seven routine runs within seven days, kept in the account's hub; paid plans never consult it).
 */

import 'temporal-polyfill/global';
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

import { createAgentRoutes, type AgentPort, type AgentPorts, type HubPort } from '../src/routes/agents.js';
import { AgentDO } from '../src/services/agents/agentDO.js';
import { buildRunCard } from '../src/services/agents/card.js';
import { AgentCore, type ExecuteInput, type ExecuteResult } from '../src/services/agents/core.js';
import { createRunMeter, type ReservationPort } from '../src/services/agents/meter.js';
import { accountCapMicro, AGENT_PLANS, monthlyCapMicro, planFor, primeDevPro, ROUTINE_TRIAL_MS, ROUTINE_TRIAL_RUNS } from '../src/services/agents/plans.js';
import { agentKey } from '../src/services/agents/seal.js';
import {
  addHubAgent,
  clearHubCoffy,
  hasHubAgent,
  hubCoffy,
  listHubAgents,
  migrateAgentTables,
  migrateHubTables,
  readTrial,
  release,
  removeHubAgent,
  reserve,
  setHubRoutine,
  trialStart,
  trialTake,
  trialView,
  type AgentSql,
} from '../src/services/agents/store.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import type { ChatMonthUsage, ChatUsageDelta, ChatUsageStore } from '../src/services/chatUsageStore.js';
import fixtures from './fixtures/sdk-attestations.json';

const SECRET = 'a-test-secret-that-is-long-enough-1234';
const ROOT = '0x' + 'ab'.repeat(20);
const DAY = 24 * 60 * 60_000;
const MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';

function sqlite(): AgentSql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

function hubSql(): AgentSql {
  const sql = sqlite();
  migrateHubTables(sql);
  return sql;
}

// ── The allowance by plan ────────────────────────────────────────────────────

class MemoryUsage implements ChatUsageStore {
  rows = new Map<string, ChatMonthUsage>();
  set(a: string, micro: number) {
    this.rows.set(a.toLowerCase(), { month: '2026-12', turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd: micro, lastTurnAt: 0, models: [] });
  }
  async record(_a: string, _m: string, _d: ChatUsageDelta) {}
  async recordGlobal(_m: string, _d: ChatUsageDelta) {}
  async read(a: string) {
    return this.rows.get(a.toLowerCase()) ?? null;
  }
  async readGlobal() {
    return null;
  }
}

function memoryHold(): ReservationPort {
  const sql = hubSql();
  return {
    reserve: async (scope, id, micro, limit, used, now) => reserve(sql, scope, id, micro, limit, used, now),
    release: async (scope, id) => release(sql, scope, id),
  };
}

describe('the monthly AI allowance by plan', () => {
  it('writes down the plans’ figures (decision 0112) and the trial on Free alone', () => {
    expect(Object.values(AGENT_PLANS).map((p) => [p.id, p.monthlyUsd, p.routineTrial])).toEqual([
      ['free', null, true],
      ['pro', 2, false],
      ['max', 8, false],
      ['ultra', 30, false],
    ]);
  });

  it('gives Free the env’s cap (or none), and a DEV_PRO_ROOTS root Pro’s $2 whatever the env says', async () => {
    expect(monthlyCapMicro({ CHAT_MONTHLY_USD_CAP: '0.06' }, ROOT)).toBe(60_000);
    expect(monthlyCapMicro({}, ROOT)).toBeNull();
    expect(monthlyCapMicro({ CHAT_MONTHLY_USD_CAP: '0.06', DEV_PRO_ROOTS: ` x, ${ROOT.toUpperCase().replace('0X', '0x')} ` }, ROOT)).toBe(2_000_000);
    expect(monthlyCapMicro({ DEV_PRO_ROOTS: ROOT }, ROOT)).toBe(2_000_000);
    // Without a succession store the account is its own root.
    expect(await accountCapMicro({ CHAT_MONTHLY_USD_CAP: '0.06', DEV_PRO_ROOTS: ROOT } as never, ROOT)).toBe(2_000_000);
    expect(await accountCapMicro({ CHAT_MONTHLY_USD_CAP: '0.06' } as never, ROOT)).toBe(60_000);
  });

  it('lets a DEV_PRO_ROOTS account’s agent run past Free’s $0.06, and holds Free there', async () => {
    const usage = new MemoryUsage();
    usage.set(ROOT, 60_000);
    const meter = (cap: number | null) =>
      createRunMeter({ account: ROOT as `0x${string}`, month: '2026-12', now: () => Date.UTC(2026, 11, 15), limits: { cap, budget: null }, usage, hold: memoryHold(), log: () => {} });
    const free = monthlyCapMicro({ CHAT_MONTHLY_USD_CAP: '0.06' }, ROOT);
    const pro = monthlyCapMicro({ CHAT_MONTHLY_USD_CAP: '0.06', DEV_PRO_ROOTS: ROOT }, ROOT);
    expect(await meter(free).reserve('r1', MODEL, 3)).toMatchObject({ ok: false, status: 429, error: 'fair_use_cap' });
    expect(await meter(pro).reserve('r2', MODEL, 3)).toEqual({ ok: true });
  });
});

// ── The hub's trial ──────────────────────────────────────────────────────────

describe('the routine trial in the hub', () => {
  const t0 = Date.UTC(2026, 11, 15, 9);

  it('starts once, at the first enable, and shows what is left', () => {
    const sql = hubSql();
    expect(trialView(readTrial(sql), t0)).toEqual({ runsLeft: ROUTINE_TRIAL_RUNS, endsAt: null, over: false });
    expect(trialStart(sql, t0)).toBe('ok');
    expect(trialStart(sql, t0 + DAY)).toBe('ok');
    expect(readTrial(sql)).toEqual({ startedAt: t0, runs: 0 });
    expect(trialView(readTrial(sql), t0)).toEqual({ runsLeft: 7, endsAt: t0 + ROUTINE_TRIAL_MS, over: false });
  });

  it('takes seven runs, then is over and takes nothing', () => {
    const sql = hubSql();
    for (let i = 0; i < ROUTINE_TRIAL_RUNS; i++) expect(trialTake(sql, t0 + i * 60_000)).toBe('ok');
    expect(trialTake(sql, t0 + DAY)).toBe('over');
    expect(readTrial(sql)).toEqual({ startedAt: t0, runs: 7 });
    expect(trialStart(sql, t0 + DAY)).toBe('over');
    expect(trialView(readTrial(sql), t0 + DAY)).toEqual({ runsLeft: 0, endsAt: t0 + ROUTINE_TRIAL_MS, over: true });
  });

  it('is over seven days after it started, runs left or not', () => {
    const sql = hubSql();
    expect(trialStart(sql, t0)).toBe('ok');
    expect(trialTake(sql, t0 + ROUTINE_TRIAL_MS - 1)).toBe('ok');
    expect(trialTake(sql, t0 + ROUTINE_TRIAL_MS)).toBe('over');
    expect(trialView(readTrial(sql), t0 + ROUTINE_TRIAL_MS)).toEqual({ runsLeft: 6, endsAt: t0 + ROUTINE_TRIAL_MS, over: true });
  });
});

// ── The alarm on Free ────────────────────────────────────────────────────────

const daily = { cron: '0 9 * * *', zone: 'UTC', enabled: true };

async function makeCore(opts: { trial?: 'hub' | 'none' | 'unavailable'; now: () => number; hub?: AgentSql }) {
  const sql = sqlite();
  migrateAgentTables(sql);
  const hub = opts.hub ?? hubSql();
  const alarms: (number | null)[] = [];
  const logs: Record<string, unknown>[] = [];
  const runs: ExecuteInput[] = [];
  let routineOff = 0;
  const core = new AgentCore({
    sql,
    objectName: `${ROOT}:a1`,
    key: await agentKey(SECRET)!,
    now: opts.now,
    setAlarm: async (at) => void alarms.push(at),
    execute: async (i) => {
      runs.push(i);
      return { ok: true, card: buildRunCard({ agentId: i.agentId, title: i.name, text: 'Nothing new.', status: 'done', trigger: i.trigger, at: 0 }) };
    },
    routineOff: async () => void routineOff++,
    ...(opts.trial === 'hub' ? { trialTake: async () => trialTake(hub, opts.now()) } : {}),
    ...(opts.trial === 'unavailable' ? { trialTake: async () => 'unavailable' as const } : {}),
    log: (f) => logs.push(f),
  });
  return { core, sql, hub, alarms, logs, runs, routineOff: () => routineOff };
}

describe('a Free routine on its alarm', () => {
  it('runs seven times, then switches off as the failures path does, with no run and no card', async () => {
    let now = Date.UTC(2026, 11, 15, 8);
    const h = await makeCore({ trial: 'hub', now: () => now });
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: daily, stepCap: 3, push: null });
    for (let i = 0; i < ROUTINE_TRIAL_RUNS; i++) {
      now = h.alarms.at(-1)!;
      await h.core.alarm();
    }
    expect(h.runs).toHaveLength(7);
    expect(readTrial(h.hub).runs).toBe(7);
    // Run now never counts, and still runs after the trial is used up.
    expect(await h.core.run('manual')).toMatchObject({ ok: true });
    expect(readTrial(h.hub).runs).toBe(7);
    now = h.alarms.at(-1)!;
    await h.core.alarm();
    expect(h.runs).toHaveLength(8);
    expect(h.runs.at(-1)).toMatchObject({ trigger: 'manual' });
    expect(await h.core.get()).toMatchObject({ routine: { enabled: false }, nextRunAt: null });
    expect(h.alarms.at(-1)).toBeNull();
    expect(h.routineOff()).toBe(1);
    expect(h.logs).toContainEqual({ event: 'agent_routine_off', reason: 'trial_over' });
    const results = await h.core.results();
    expect(Array.isArray(results) && results.map((r) => r.status)).toEqual(Array(8).fill('done'));
  });

  it('switches off once seven days have passed since the trial started, runs left or not', async () => {
    let now = Date.UTC(2026, 11, 15, 8);
    const h = await makeCore({ trial: 'hub', now: () => now });
    trialStart(h.hub, now);
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: daily, stepCap: 3, push: null });
    now = h.alarms.at(-1)!;
    await h.core.alarm();
    expect(h.runs).toHaveLength(1);
    // A week on, the next alarm (09:00 on the 22nd is past the trial's end at 08:00).
    h.sql.exec('UPDATE agent SET next_run_at = ?', Date.UTC(2026, 11, 22, 9));
    now = Date.UTC(2026, 11, 22, 9);
    await h.core.alarm();
    expect(h.runs).toHaveLength(1);
    expect(await h.core.get()).toMatchObject({ routine: { enabled: false } });
    expect(h.logs).toContainEqual({ event: 'agent_routine_off', reason: 'trial_over' });
  });

  it('takes no trial run for a missed or busy skip', async () => {
    let now = Date.UTC(2026, 11, 14, 8);
    const h = await makeCore({ trial: 'hub', now: () => now });
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: daily, stepCap: 3, push: null });
    now = Date.UTC(2026, 11, 15, 8); // yesterday's 09:00 was missed
    await h.core.alarm();
    expect(readTrial(h.hub)).toEqual({ startedAt: null, runs: 0 });
    // Run now is going when the alarm comes.
    h.sql.exec('UPDATE agent SET running_since = ?', h.alarms.at(-1)! - 1_000);
    now = h.alarms.at(-1)!;
    await h.core.alarm();
    expect(readTrial(h.hub)).toEqual({ startedAt: null, runs: 0 });
    const results = await h.core.results();
    expect(Array.isArray(results) && results.map((r) => r.card?.reason)).toEqual(['busy', 'missed']);
    expect(h.runs).toEqual([]);
  });

  it('fails closed when the hub cannot be asked: no run, the routine stays on for the next day', async () => {
    let now = Date.UTC(2026, 11, 15, 8);
    const h = await makeCore({ trial: 'unavailable', now: () => now });
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: daily, stepCap: 3, push: null });
    now = h.alarms.at(-1)!;
    await h.core.alarm();
    expect(h.runs).toEqual([]);
    expect(h.logs).toContainEqual({ event: 'agent_run', trigger: 'routine', status: 'skipped', reason: 'trial_unavailable' });
    expect(await h.core.get()).toMatchObject({ routine: { enabled: true }, nextRunAt: '2026-12-16T09:00:00.000Z' });
    expect(await h.core.results()).toEqual([]);
  });

  it('never consults a trial on a paid plan', async () => {
    let now = Date.UTC(2026, 11, 15, 8);
    const h = await makeCore({ trial: 'none', now: () => now });
    await h.core.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: daily, stepCap: 3, push: null });
    for (let i = 0; i < 10; i++) {
      now = h.alarms.at(-1)!;
      await h.core.alarm();
    }
    expect(h.runs).toHaveLength(10);
    expect(await h.core.get()).toMatchObject({ routine: { enabled: true } });
    expect(readTrial(h.hub)).toEqual({ startedAt: null, runs: 0 });
  });
});

describe('the agent object’s trial wiring', () => {
  async function object(env: Record<string, unknown>) {
    const sql = sqlite();
    migrateAgentTables(sql);
    const ctx = {
      storage: { sql, setAlarm: async () => {}, deleteAlarm: async () => {}, getAlarm: async () => null },
      blockConcurrencyWhile: async (fn: () => Promise<void>) => fn(),
      waitUntil: () => {},
    };
    const agent = new AgentDO(ctx as never, { AGENTS_ENABLED: 'true', AGENT_KEY: SECRET, ...env } as never);
    await new Promise((r) => setTimeout(r, 0));
    await agent.create({ id: 'a1', owner: ROOT, name: 'Jobs', instruction: 'x', routine: { cron: '* * * * *', zone: 'UTC', enabled: true }, stepCap: 3, push: null });
    sql.exec('UPDATE agent SET next_run_at = ?', Date.now() - 1_000);
    return { agent, sql };
  }
  const routine = (sql: AgentSql) => JSON.parse(String(sql.exec('SELECT routine FROM agent').toArray()[0]!.routine)) as { enabled: boolean };
  const quiet = () => vi.spyOn(console, 'log').mockImplementation(() => {});

  it('takes the trial in the root’s hub on Free, and switches the routine off when it is over', async () => {
    const spy = quiet();
    const asked: string[] = [];
    const hubs = { getByName: (n: string) => ({ trialTake: async () => (asked.push(`take:${n}`), 'over'), setRoutine: async () => (asked.push(`off:${n}`), 'ok') }) };
    const o = await object({ AGENT_HUB_DO: hubs });
    await o.agent.alarm();
    spy.mockRestore();
    expect(asked).toEqual([`take:${ROOT}`, `off:${ROOT}`]);
    expect(routine(o.sql).enabled).toBe(false);
  });

  it('runs nothing on Free without a hub to ask, and never asks on a DEV_PRO_ROOTS root', async () => {
    const spy = quiet();
    const free = await object({});
    await free.agent.alarm();
    expect(free.sql.exec('SELECT * FROM results').toArray()).toEqual([]);
    expect(routine(free.sql).enabled).toBe(true);
    const asked: string[] = [];
    const hubs = { getByName: () => ({ trialTake: async () => (asked.push('take'), 'over'), setRoutine: async () => 'ok' }) };
    const pro = await object({ AGENT_HUB_DO: hubs, DEV_PRO_ROOTS: ROOT });
    await pro.agent.alarm();
    spy.mockRestore();
    expect(asked).toEqual([]);
    // The run went ahead (and failed here, with no model bound): a result is kept and the routine stays on.
    expect(pro.sql.exec('SELECT status FROM results').toArray()).toHaveLength(1);
    expect(routine(pro.sql).enabled).toBe(true);
  });
});

// ── The routes ───────────────────────────────────────────────────────────────

const account = fixtures.fields.accountAddress as string;
const root = account.toLowerCase();
const issuedAt = fixtures.fields.issuedAt as number;
const bearer = { authorization: `Bearer ${fixtures.p256.token}` };
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: account as `0x${string}`, tier: 3 };
const ENV = { ENVIRONMENT: 'staging', AGENTS_ENABLED: 'true', AGENT_KEY: SECRET, CHAT_MONTHLY_USD_CAP: '0.06' };

function app(env: Record<string, unknown> = ENV) {
  const now = issuedAt + 5_000;
  const hubs = new Map<string, { port: HubPort; sql: AgentSql }>();
  const agents = new Map<string, AgentPort>();
  const done = async (): Promise<ExecuteResult> => ({
    ok: true,
    card: buildRunCard({ agentId: 'x', title: 'Jobs', text: 'Nothing new.', status: 'done', trigger: 'manual', at: now }),
  });
  const hubOf = (r: string) => {
    let h = hubs.get(r);
    if (!h) {
      const sql = hubSql();
      h = {
        sql,
        port: {
          list: async () => listHubAgents(sql),
          add: async (id, at, max, template) => addHubAgent(sql, id, at, max, template ?? null),
          has: async (id) => hasHubAgent(sql, id),
          remove: async (id, dismiss) => removeHubAgent(sql, id, dismiss ?? false, now),
          coffy: async () => hubCoffy(sql),
          clearCoffy: async () => clearHubCoffy(sql),
          setRoutine: async (id, on, max) => setHubRoutine(sql, id, on, max),
          trialStart: async (at) => trialStart(sql, at),
          trial: async (at) => trialView(readTrial(sql), at),
        },
      };
      hubs.set(r, h);
    }
    return h;
  };
  const ports: AgentPorts = {
    hub: (r) => hubOf(r).port,
    agent(r, id) {
      const name = `${r}:${id}`;
      let agent = agents.get(name);
      if (!agent) {
        const sql = sqlite();
        migrateAgentTables(sql);
        let core: AgentCore | null = null;
        const get = async () =>
          (core ??= new AgentCore({ sql, objectName: name, key: await agentKey(SECRET)!, now: () => now, setAlarm: async () => {}, execute: done, routineOff: async () => {}, log: () => {} }));
        agent = {
          create: async (i) => (await get()).create(i),
          get: async () => (await get()).get(),
          update: async (p) => (await get()).update(p),
          remove: async () => (await get()).remove(),
          results: async (l) => (await get()).results(l),
          run: async (t) => (await get()).run(t),
        };
        agents.set(name, agent);
      }
      return agent;
    },
  };
  const h = new Hono();
  h.route(
    '/v1/agents',
    createAgentRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => now,
      authorityCheck: async () => HIGH,
      authorityMemo: createAuthorityMemo({ edge: null }),
      ports: () => ports,
      rootOf: async (_e, a) => a,
    }),
  );
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await h.request(
      `/v1/agents${path}`,
      { method, headers: { 'content-type': 'application/json', ...bearer }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      env as never,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { call, hub: () => hubOf(root).sql, now: () => now };
}

const q = `?account=${account}`;
const routineBody = { cron: '0 9 * * *', zone: 'UTC', enabled: true };

describe('/v1/agents on Free’s routine trial', () => {
  it('shows the trial before and after an enable starts it, with Free’s allowance from the env', async () => {
    const a = app();
    expect((await a.call('GET', q)).body.plan).toEqual({
      id: 'free',
      maxAgents: 1,
      maxRoutines: 1,
      maxRunsPerDay: 1,
      monthlyUsd: 0.06,
      routineTrial: { runsLeft: 7, endsAt: null, over: false },
    });
    // An agent without a routine starts nothing.
    const made = await a.call('POST', '', { account, name: 'Jobs', instruction: 'x' });
    expect(made.status).toBe(201);
    expect(readTrial(a.hub()).startedAt).toBeNull();
    const id = (made.body.agent as { id: string }).id;
    expect((await a.call('PATCH', `/${id}`, { account, routine: routineBody })).status).toBe(200);
    expect((await a.call('GET', q)).body.plan).toMatchObject({ routineTrial: { runsLeft: 7, endsAt: a.now() + ROUTINE_TRIAL_MS, over: false } });
    expect((await app({ ...ENV, CHAT_MONTHLY_USD_CAP: undefined }).call('GET', q)).body.plan).toMatchObject({ monthlyUsd: null });
  });

  it('starts the trial on a create with the routine on', async () => {
    const a = app();
    expect((await a.call('POST', '', { account, name: 'Jobs', instruction: 'x', routine: routineBody })).status).toBe(201);
    expect(readTrial(a.hub())).toEqual({ startedAt: a.now(), runs: 0 });
  });

  it('refuses to enable once the trial is over, by runs or by days, and enables nothing', async () => {
    const a = app();
    const made = await a.call('POST', '', { account, name: 'Jobs', instruction: 'x', routine: routineBody });
    const id = (made.body.agent as { id: string }).id;
    for (let i = 0; i < ROUTINE_TRIAL_RUNS; i++) trialTake(a.hub(), a.now());
    // The alarm switched it off; the person turns it on again.
    expect((await a.call('PATCH', `/${id}`, { account, routine: { ...routineBody, enabled: false } })).status).toBe(200);
    const again = await a.call('PATCH', `/${id}`, { account, routine: routineBody });
    expect(again).toEqual({ status: 403, body: { ok: false, error: 'routine_trial_over' } });
    expect(listHubAgents(a.hub())).toMatchObject([{ id, routineOn: false }]);
    expect((await a.call('GET', `/${id}${q}`)).body.agent).toMatchObject({ routine: { enabled: false } });
    expect((await a.call('GET', q)).body.plan).toMatchObject({ routineTrial: { runsLeft: 0, over: true } });
    // A routine off can still be edited, and Run now still runs.
    expect((await a.call('PATCH', `/${id}`, { account, routine: { ...routineBody, cron: '0 10 * * *', enabled: false } })).status).toBe(200);
    expect((await a.call('POST', `/${id}/run`, { account })).status).toBe(200);
    expect(readTrial(a.hub()).runs).toBe(7);

    // By days: a create with the routine on, a week after the trial began.
    const b = app();
    // (The session's clock stays put, so the trial is started a week back.)
    trialStart(b.hub(), b.now() - ROUTINE_TRIAL_MS);
    const late = await b.call('POST', '', { account, name: 'Jobs', instruction: 'x', routine: routineBody });
    expect(late).toEqual({ status: 403, body: { ok: false, error: 'routine_trial_over' } });
    expect(listHubAgents(b.hub())).toEqual([]);
    expect((await b.call('POST', '', { account, name: 'Jobs', instruction: 'x' })).status).toBe(201);
  });

  it('leaves a DEV_PRO_ROOTS account (Pro) out of the trial, with Pro’s $2', async () => {
    const a = app({ ...ENV, DEV_PRO_ROOTS: root });
    expect(planFor(root, root).id).toBe('pro');
    for (let i = 0; i < 2; i++) {
      expect((await a.call('POST', '', { account, name: `Jobs ${i}`, instruction: 'x', routine: { cron: '0 * * * *', zone: 'UTC', enabled: true } })).status).toBe(201);
    }
    expect(readTrial(a.hub())).toEqual({ startedAt: null, runs: 0 });
    expect((await a.call('GET', q)).body.plan).toEqual({ id: 'pro', maxAgents: 5, maxRoutines: 5, maxRunsPerDay: null, monthlyUsd: 2, routineTrial: null });
  });
});

describe('DEV_PRO_ROOTS names any account of a chain (0136 q6)', () => {
  const OLD = '0x' + 'a'.repeat(40);
  const NEW = '0x' + 'b'.repeat(40);
  const port = {
    record: async () => undefined,
    previousOf: async (a: string) => (a.toLowerCase() === NEW ? OLD : null),
    successorOf: async (a: string) => (a.toLowerCase() === OLD ? NEW : null),
  };

  it('a listed successor gives its root Pro once primed, and only the entries match before', async () => {
    const raw = NEW.toUpperCase().replace('0X', '0x');
    expect(planFor(OLD, raw).id).toBe('free');
    await primeDevPro({ DEV_PRO_ROOTS: raw }, 0, port as never);
    expect(planFor(OLD, raw).id).toBe('pro');
    expect(planFor('0x' + 'c'.repeat(40), raw).id).toBe('free');
  });

  it('a listed root still matches, and an unreadable store grants nothing more', async () => {
    const raw = `${OLD},0x${'d'.repeat(40)}`;
    await primeDevPro({ DEV_PRO_ROOTS: raw }, 0, { ...port, previousOf: async () => { throw new Error('down'); } } as never);
    expect(planFor(OLD, raw).id).toBe('pro');
    expect(planFor('0x' + 'e'.repeat(40), raw).id).toBe('free');
  });
});
