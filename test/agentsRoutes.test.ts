// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** `/v1/agents` (workspace decision 0133): the switch, the gate, strict requests, the plan's caps and the meter's refusals. */

import 'temporal-polyfill/global';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createAgentRoutes, type AgentPort, type AgentPorts, type HubPort } from '../src/routes/agents.js';
import { buildRunCard } from '../src/services/agents/card.js';
import { AgentCore, type ExecuteResult } from '../src/services/agents/core.js';
import { agentKey } from '../src/services/agents/seal.js';
import {
  addHubAgent,
  clearHubCoffy,
  hasHubAgent,
  hubCoffy,
  listHubAgents,
  migrateAgentTables,
  migrateHubTables,
  removeHubAgent,
  readTrial,
  setHubRoutine,
  trialStart,
  trialView,
  type AgentSql,
} from '../src/services/agents/store.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import fixtures from './fixtures/sdk-attestations.json';

const SECRET = 'a-test-secret-that-is-long-enough-1234';
const account = fixtures.fields.accountAddress as string;
const root = account.toLowerCase();
const issuedAt = fixtures.fields.issuedAt as number;
const bearer = { authorization: `Bearer ${fixtures.p256.token}` };
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: account as `0x${string}`, tier: 3 };
const ENV = { ENVIRONMENT: 'staging', AGENTS_ENABLED: 'true', AGENT_KEY: SECRET };

function sqlite(): AgentSql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

function memoryPorts(execute: () => Promise<ExecuteResult>): AgentPorts & { names: string[] } {
  const hubs = new Map<string, HubPort>();
  const agents = new Map<string, AgentPort>();
  const names: string[] = [];
  return {
    names,
    hub(r) {
      let hub = hubs.get(r);
      if (!hub) {
        const sql = sqlite();
        migrateHubTables(sql);
        hub = {
          list: async () => listHubAgents(sql),
          add: async (id, now, max, template) => addHubAgent(sql, id, now, max, template ?? null),
          has: async (id) => hasHubAgent(sql, id),
          remove: async (id, dismiss) => removeHubAgent(sql, id, dismiss ?? false, issuedAt),
          coffy: async () => hubCoffy(sql),
          clearCoffy: async () => clearHubCoffy(sql),
          setRoutine: async (id, on, max) => setHubRoutine(sql, id, on, max),
          trialStart: async (now) => trialStart(sql, now),
          trial: async (now) => trialView(readTrial(sql), now),
        };
        hubs.set(r, hub);
      }
      return hub;
    },
    agent(r, id) {
      const name = `${r}:${id}`;
      let agent = agents.get(name);
      if (!agent) {
        names.push(name);
        const sql = sqlite();
        migrateAgentTables(sql);
        let core: AgentCore | null = null;
        const get = async () =>
          (core ??= new AgentCore({
            sql,
            objectName: name,
            key: await agentKey(SECRET)!,
            now: () => issuedAt + 5_000,
            setAlarm: async () => {},
            execute,
            routineOff: async () => {},
            log: () => {},
          }));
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
}

const done = async (): Promise<ExecuteResult> => ({
  ok: true,
  card: buildRunCard({ agentId: 'x', title: 'Jobs', text: 'Nothing new today.', status: 'done', trigger: 'manual', at: issuedAt }),
});

function app(env: Record<string, unknown> = ENV, opts: { authority?: AuthorityCheck; execute?: () => Promise<ExecuteResult>; noPorts?: boolean } = {}) {
  const ports = memoryPorts(opts.execute ?? done);
  const h = new Hono();
  h.route(
    '/v1/agents',
    createAgentRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => issuedAt + 5_000,
      authorityCheck: async () => opts.authority ?? HIGH,
      authorityMemo: createAuthorityMemo({ edge: null }),
      ports: () => (opts.noPorts ? null : ports),
      rootOf: async (_e, a) => a,
    }),
  );
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = bearer) =>
    h.request(
      `/v1/agents${path}`,
      { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      env as never,
    );
  return { call, ports };
}

const q = `?account=${account}`;

describe('/v1/agents', () => {
  it('is a 404 until AGENTS_ENABLED is "true"', async () => {
    for (const v of [undefined, 'false', 'TRUE']) {
      const res = await app({ ...ENV, AGENTS_ENABLED: v }).call('GET', q);
      expect(res.status).toBe(404);
    }
  });

  it('needs a session, even in development, and an active High', async () => {
    expect((await app({ ...ENV, ENVIRONMENT: 'development' }).call('GET', q, undefined, {})).status).toBe(401);
    const notHigh = await app(ENV, { authority: { status: 'not_found' } }).call('GET', q);
    expect(notHigh.status).toBe(401);
    expect((await app().call('GET', '?account=nope')).status).toBe(400);
  });

  it('counts reads on their own roomier bucket and writes on the chat’s, per account', async () => {
    const keys: { rl: string; key: string }[] = [];
    const limiter = (rl: string, deny: boolean) => ({ limit: async ({ key }: { key: string }) => (keys.push({ rl, key }), { success: !deny }) });
    // The writes' bucket is spent, the reads' is not: a read still answers, a write is refused.
    const env = { ...ENV, CHAT_RL: limiter('chat', true), CHAT_IP_RL: limiter('ip', false) };
    const read = await app(env).call('GET', q);
    expect(read.status).toBe(200);
    expect(keys.some((k) => k.rl === 'ip' && k.key.startsWith('agents-read:0x'))).toBe(true);
    const write = await app(env).call('POST', '', { account, name: 'Jobs', instruction: 'Read my jobs.' });
    expect(write.status).toBe(429);
    expect(keys.some((k) => k.rl === 'chat' && k.key.startsWith('agents:0x'))).toBe(true);
  });

  it('answers 503 without its objects or its key', async () => {
    expect(await (await app(ENV, { noPorts: true }).call('GET', q)).json()).toMatchObject({ error: 'agents_unprovisioned' });
    const res = await app({ ...ENV, AGENT_KEY: 'short' }).call('GET', q);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'agent_key_unprovisioned' });
  });

  it('makes, reads, updates, runs and deletes an agent, keyed under the account’s root', async () => {
    const { call, ports } = app();
    const made = await call('POST', '', { account, name: ' Jobs ', instruction: 'Find welding jobs near Porto', routine: { cron: '0 9 * * *', zone: 'Europe/Lisbon', enabled: true } });
    expect(made.status).toBe(201);
    const { agent } = (await made.json()) as { agent: { id: string; name: string; nextRunAt: string } };
    expect(agent).toMatchObject({ name: 'Jobs', instruction: 'Find welding jobs near Porto', routine: { enabled: true } });
    expect(ports.names).toEqual([`${root}:${agent.id}`]);

    const list = (await (await call('GET', q)).json()) as { agents: unknown[]; plan: unknown };
    expect(list).toMatchObject({ ok: true, agents: [{ id: agent.id, name: 'Jobs' }], plan: { id: 'free', maxAgents: 1, maxRoutines: 1, maxRunsPerDay: 1 } });

    const patched = await call('PATCH', `/${agent.id}`, { account, name: 'Welding', routine: null });
    expect(await patched.json()).toMatchObject({ agent: { name: 'Welding', routine: null, nextRunAt: null } });

    const run = await call('POST', `/${agent.id}/run`, { account });
    expect(run.status).toBe(200);
    expect(await run.json()).toMatchObject({ ok: true, result: { card: 'agent_run', v: 1, status: 'done', lines: ['Nothing new today.'] } });
    expect(await (await call('GET', `/${agent.id}/results${q}`)).json()).toMatchObject({ results: [{ trigger: 'manual', card: { card: 'agent_run' } }] });

    expect((await call('DELETE', `/${agent.id}${q}`)).status).toBe(200);
    expect((await call('GET', `/${agent.id}${q}`)).status).toBe(404);
    expect(await (await call('GET', q)).json()).toMatchObject({ agents: [] });
  });

  it('holds Free to one agent with a daily routine at most', async () => {
    const { call } = app();
    const hourly = await call('POST', '', { account, name: 'A', instruction: 'x', routine: { cron: '0 * * * *', zone: 'UTC', enabled: true } });
    expect(hourly.status).toBe(400);
    expect(await hourly.json()).toMatchObject({ error: 'over_plan' });
    expect((await call('POST', '', { account, name: 'A', instruction: 'x' })).status).toBe(201);
    const second = await call('POST', '', { account, name: 'B', instruction: 'y' });
    expect(second.status).toBe(403);
    expect(await second.json()).toMatchObject({ error: 'agent_limit', limit: 1 });
  });

  it('reads requests strictly', async () => {
    const { call } = app();
    const bad = async (body: Record<string, unknown>, error = 'bad_request') => {
      const res = await call('POST', '', { account, name: 'A', instruction: 'x', ...body });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error });
    };
    await bad({ extra: 1 });
    await bad({ name: '' });
    await bad({ name: 'n'.repeat(61) });
    await bad({ instruction: 'i'.repeat(2_001) });
    await bad({ instruction: `pay 0x${'12'.repeat(20)}` }, 'identifier_in_input');
    await bad({ routine: { cron: '0 9 * * *', zone: 'UTC' } });
    await bad({ routine: { cron: '0 9 * * *', zone: 'Mars/Olympus', enabled: true } }, 'bad_zone');
    await bad({ push: 'short' });
    expect((await call('GET', `/zz${q}`)).status).toBe(404);
  });

  it('answers the meter’s refusals with when they reset', async () => {
    const { call } = app(ENV, { execute: async () => ({ ok: false, refusal: { ok: false, status: 429, error: 'fair_use_cap', resetsAt: '2025-07-01T00:00:00.000Z' } }) });
    const { agent } = (await (await call('POST', '', { account, name: 'A', instruction: 'x' })).json()) as { agent: { id: string } };
    const res = await call('POST', `/${agent.id}/run`, { account });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBeTruthy();
    expect(await res.json()).toEqual({ ok: false, error: 'fair_use_cap', resetsAt: '2025-07-01T00:00:00.000Z' });
    const broke = app(ENV, { execute: async () => ({ ok: false, refusal: { ok: false, status: 503, error: 'ai_budget_reached' } }) });
    const made = (await (await broke.call('POST', '', { account, name: 'A', instruction: 'x' })).json()) as { agent: { id: string } };
    expect((await broke.call('POST', `/${made.agent.id}/run`, { account })).status).toBe(503);
  });

  it('never reaches another root’s agent', async () => {
    const { call, ports } = app();
    const other = ports.hub('0x' + 'cd'.repeat(20));
    await other.add('0123456789abcdef0123', 0, 1);
    expect((await call('GET', `/0123456789abcdef0123${q}`)).status).toBe(404);
    expect(ports.names).toEqual([]);
  });
});
