// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The one gateway (workspace decision 0134 rules 1, 3 and 7): the spec ↔ runner bijection, the sessions each consumer
 * builds, the policy per origin and background, the rate key on the account root, the run budget (parallel calls
 * included), model-tool calls metered to the account, and the versioned list and surface the entrypoint serves.
 */

import { CATALOGUE, catalogueHash, CONTRACT_VERSION, findIdentifier } from '@cofferdam/tools';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env.js';
import { call, list, offeredSpecs, rateKeyOf, TOOLS } from '../src/tools/gateway.js';
import { RUNNERS } from '../src/tools/run/index.js';
import { agentSession, chatSession, connectorSession, newRunBudget, sessionOf, type ToolSession } from '../src/tools/sessions.js';
import { policyFor } from '../src/tools/policy.js';
import type { ToolDeps, ToolOwner } from '../src/tools/types.js';
import { memoryUsageStore, type FakeCall } from './fixtures/work/fakes.js';
import { clefSays, intentAnswer, workWorld } from './fixtures/work/world.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

const NOW = Date.UTC(2026, 10, 28, 12);
const STAGING = { ENVIRONMENT: 'staging', AI_GATEWAY_ID: 'cofferdam-strict' } as unknown as Env;
const ROOT = '0x52908400098527886e0f7030069857d2e4169ee7';
const OWNER: ToolOwner = { root: ROOT, zone: 'America/Sao_Paulo', locale: 'pt-BR' };
const SINK = 'My kitchen sink is leaking under the cabinet, need someone today after 2pm. I’ll pay $120.';
const DRAFT = { description: SINK, area: { region: 'us-tx', label: 'Austin 78704' }, language: 'en', today: '2026-11-28' };

function limiter() {
  const keys: string[] = [];
  return { keys, limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }) };
}

async function world() {
  const calls: FakeCall[] = [];
  const w = await workWorld({ 'work-intent': intentAnswer(), 'work-classify': clefSays(/plumber|leak/) }, calls);
  const usage = memoryUsageStore();
  const logs: Record<string, unknown>[] = [];
  const pending: Promise<unknown>[] = [];
  const person = {
    schedule: async () => ({ ok: true as const, assignments: [] }),
    jobs: async () => ({ ok: true as const, hirer: [], worker: [] }),
    payments: async () => ({ ok: true as const, rows: [], truncated: false, beforeRecord: false, uncovered: [] }),
  };
  const deps: ToolDeps = {
    now: () => NOW,
    inference: () => w.inference,
    stores: () => w.stores,
    usageStore: () => usage.store,
    ledger: () => null,
    person: () => person,
    waitUntil: (p) => void pending.push(p),
    log: (f) => void logs.push(f),
  };
  return { ...w, calls, usage, logs, pending, deps };
}

describe('specs and runners', () => {
  it('pairs exactly one runner with each spec and one spec with each runner', () => {
    expect(Object.keys(RUNNERS).sort()).toEqual(CATALOGUE.map((s) => s.name).sort());
    expect(TOOLS.map((t) => t.name)).toEqual(CATALOGUE.map((s) => s.name));
    for (const t of TOOLS) {
      expect(t.spec).toBe(CATALOGUE.find((s) => s.name === t.name));
      expect(t).toHaveProperty('run', RUNNERS[t.name]);
    }
  });
});

describe('sessions', () => {
  it('puts the owner on the session, never on the grant, and a card’s session never carries one', () => {
    const a = agentSession({ agentId: 'a1', now: NOW, owner: OWNER });
    expect(a).toMatchObject({ via: 'agent', consumer: 'agent', background: false, budget: null, owner: OWNER });
    expect(JSON.stringify(a.grant)).not.toContain(ROOT);
    expect(agentSession({ agentId: 'a1', now: NOW, owner: null }).owner).toBeUndefined();
    const c = connectorSession({ kind: 'anonymous' }, { via: 'card', confirmed: 'yes' });
    expect(c).toMatchObject({ via: 'card', consumer: 'connector' });
    expect(c.confirmed).toBeUndefined();
    expect(connectorSession({ kind: 'anonymous' }, { via: 'agent' }).via).toBe('connector');
    expect(sessionOf({ grant: { kind: 'anonymous' } })).toMatchObject({ via: 'agent', consumer: 'agent', background: false, budget: null });
  });

  it('lists no person-scoped tool without an owner, and no draft in a background run', () => {
    const chat = chatSession({ personId: 'p1', now: NOW, owner: OWNER });
    const names = (s: ToolSession) => list(s, NOW).tools.map((t) => t.name);
    expect(names(chat)).toEqual(expect.arrayContaining(['draft_job', 'my_payments', 'my_jobs', 'my_schedule']));
    expect(names({ ...chat, owner: undefined })).not.toContain('my_payments');
    expect(names({ ...chat, background: true })).not.toContain('draft_job');
    expect(names({ ...chat, via: 'card' })).not.toContain('my_payments');
  });
});

describe('the policy', () => {
  it('allows reads, asks for drafts, blocks unknown names and every draft in the background', () => {
    expect(policyFor({ background: false }, 'my_payments', true)).toBe('allow');
    expect(policyFor({ background: false }, 'draft_job', true)).toBe('ask');
    expect(policyFor({ background: true }, 'draft_job', true)).toBe('block');
    expect(policyFor({ background: false }, 'send_money', true)).toBe('block');
    expect(policyFor({ background: false }, 'my_payments', new Set(['explain']))).toBe('block');
    expect(policyFor({ background: false }, 'draft_job', false)).toBe('block');
  });

  it('refuses a draft from a background session at the gateway, before any model', async () => {
    const w = await world();
    const routine: ToolSession = { ...chatSession({ personId: 'p1', now: NOW, owner: OWNER }), background: true };
    const r = await call(STAGING, w.deps, routine, 'draft_job', DRAFT);
    expect(r).toMatchObject({ status: 'error', error: 'not_allowed' });
    expect(w.calls).toHaveLength(0);
  });
});

describe('the rate key', () => {
  it('keys on the account root for every session of one person, never on the agent or the chat session', async () => {
    const w = await world();
    const rl = limiter();
    const env = { ...STAGING, WORK_RL: rl } as unknown as Env;
    await call(env, w.deps, agentSession({ agentId: 'a1', now: NOW, owner: OWNER }), 'my_jobs', {});
    await call(env, w.deps, agentSession({ agentId: 'a2', now: NOW, owner: { ...OWNER, root: ROOT.toUpperCase().replace('0X', '0x') } }), 'my_jobs', {});
    await call(env, w.deps, chatSession({ personId: 'p1', now: NOW, owner: OWNER }), 'explain', { topic: 'fees' });
    expect(rl.keys).toEqual([`tools:account:${ROOT}`, `tools:account:${ROOT}`, `tools:account:${ROOT}`]);
    expect(rl.keys.join()).not.toContain('agent:');
    expect(rateKeyOf(connectorSession({ kind: 'company', companyAnchor: 'acme.example', scopes: ['read'], expiresAt: NOW + 1 }))).toBe('tools:company:acme.example');
    // The key goes to the limiter only: no log line carries the root.
    expect(JSON.stringify(w.logs)).not.toContain(ROOT.slice(2));
  });
});

describe('the run budget', () => {
  it('takes each slot before the call awaits, so parallel calls cannot pass the cap together', async () => {
    const w = await world();
    const budget = newRunBudget({ maxCalls: 2, maxModelCalls: 1, maxOutputChars: 100_000 });
    const s = agentSession({ agentId: 'a1', now: NOW, owner: OWNER, budget });
    const results = await Promise.all(Array.from({ length: 50 }, () => call(STAGING, w.deps, s, 'my_jobs', {})));
    expect(results.filter((r) => r.status === 'ok')).toHaveLength(2);
    expect(results.filter((r) => r.error === 'run_limit')).toHaveLength(48);
    expect(budget.calls).toBe(2);
  });

  it('caps model tools apart, and the characters of what leaves', async () => {
    const w = await world();
    const chat = chatSession({ personId: 'p1', now: NOW, owner: OWNER, budget: newRunBudget({ maxCalls: 5, maxModelCalls: 1, maxOutputChars: 100_000 }) });
    expect((await call(STAGING, w.deps, chat, 'draft_job', DRAFT)).status).toBe('ok');
    expect((await call(STAGING, w.deps, chat, 'draft_job', DRAFT)).error).toBe('run_limit');
    expect((await call(STAGING, w.deps, chat, 'explain', { topic: 'fees' })).status).toBe('ok');
    const tight = chatSession({ personId: 'p1', now: NOW, owner: OWNER, budget: newRunBudget({ maxCalls: 5, maxModelCalls: 0, maxOutputChars: 10 }) });
    expect((await call(STAGING, w.deps, tight, 'explain', { topic: 'fees' })).error).toBe('run_limit');
  });
});

describe('the meter', () => {
  it('settles a model tool’s calls to the person’s account as well as the plane-wide row', async () => {
    const w = await world();
    const r = await call(STAGING, w.deps, chatSession({ personId: 'p1', now: NOW, owner: OWNER }), 'draft_job', DRAFT);
    expect(r.status).toBe('ok');
    await Promise.all(w.pending);
    const accounts = new Set(w.usage.recorded.map((x) => x.account));
    expect(accounts).toEqual(new Set(['global', '0x52908400098527886E0F7030069857D2E4169EE7']));
  });

  it('settles an anonymous call to the plane-wide row only', async () => {
    const w = await world();
    await call(STAGING, w.deps, connectorSession({ kind: 'anonymous' }), 'draft_job', DRAFT);
    await Promise.all(w.pending);
    expect(w.usage.recorded.length).toBeGreaterThan(0);
    expect(w.usage.recorded.every((x) => x.account === 'global')).toBe(true);
  });
});

describe('the list and the surface', () => {
  it('lists with the contract’s version and the hash of the specs listed', () => {
    const l = list(connectorSession({ kind: 'anonymous' }), NOW);
    expect(l.version).toBe(CONTRACT_VERSION);
    expect(l.tools.map((t) => t.name)).toEqual(['draft_job', 'explain']);
    expect(l.hash).toBe(catalogueHash(offeredSpecs(connectorSession({ kind: 'anonymous' }), NOW)));
    expect(l.tools.find((t) => t.name === 'draft_job')?.card).toBe('job_draft');
  });

  it('serves listTools and describeSurface over the entrypoint, with no owner, root or identifier in either', async () => {
    const { ToolsEntrypoint } = await import('../src/tools/entrypoint.js');
    const e = new (ToolsEntrypoint as unknown as new (ctx: unknown, env: unknown) => InstanceType<typeof ToolsEntrypoint>)({ waitUntil: () => {} }, STAGING);
    const listed = e.listTools({ kind: 'anonymous' });
    expect(listed).toMatchObject({ version: CONTRACT_VERSION });
    expect(e.listTools({ kind: 'token', token: 'x' })).toEqual({ version: CONTRACT_VERSION, hash: catalogueHash([]), tools: [] });
    const surface = e.describeSurface({ kind: 'anonymous' });
    expect(surface.version).toBe(CONTRACT_VERSION);
    expect(surface.hash).toBe(listed.hash);
    expect(surface.declarations).toContain('draft_job');
    expect(surface.declarations).not.toContain('my_payments');
    expect(surface.prompt).toContain(surface.declarations);
    const all = JSON.stringify({ listed, surface });
    expect(all).not.toMatch(/\bowner\b|\broot\b/);
    expect(findIdentifier({ listed, surface })).toBeNull();
    expect(e.describeSurface({ kind: 'token', token: 'x' }).declarations).not.toContain('draft_job');
  });
});
