// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The tool layer (`src/tools/`, workspace build plan B3): the registry's
 * invariants (no `write` mark, a "never" in every description, no address in
 * any schema, argument or result), the grant checks every tool runs itself,
 * the confirmation a draft asks for when a card calls it, the AI limit that
 * stops only model work, and `draft_job`, `explain`, `hand_off` and the
 * ledger stubs on the fake Work world.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env.js';
import { GLOBAL_USAGE_NAME, monthOf, type ChatMonthUsage } from '../src/services/chatUsageStore.js';
import { draftJob, gapsOf, JOB_DRAFT_SCHEMA } from '../src/tools/draftJob.js';
import { factsFor, publishedFacts } from '../src/tools/explain.js';
import { checkGrant, resolveGrant, type Grant } from '../src/tools/grants.js';
import { appLink, HAND_OFF_INTENTS, handOff } from '../src/tools/handOff.js';
import { findIdentifier, streetAddress } from '../src/tools/identifiers.js';
import type { LedgerReader, PlanView, UnlockBalance, UsageView } from '../src/tools/ledger.js';
import { call as callSession } from '../src/tools/gateway.js';
import { callTool, listTools, TOOLS } from '../src/tools/registry.js';
import { unsupportedKeys, violation, type JsonSchema } from '../src/tools/schema.js';
import { sessionOf } from '../src/tools/sessions.js';
import { TOOL_MARKS, type ToolCall, type ToolDeps, type ToolResult } from '../src/tools/types.js';
import { memoryUsageStore, type FakeCall, type FakeResponses } from './fixtures/work/fakes.js';
import { clefSays, intentAnswer, workWorld } from './fixtures/work/world.js';

const NOW = Date.UTC(2026, 10, 28, 12);
const DAY = 86_400_000;
const STAGING = { ENVIRONMENT: 'staging', AI_GATEWAY_ID: 'cofferdam-strict' } as unknown as Env;
const ANCHOR = `0x${'ab'.repeat(32)}`;
const ADDRESS = '0x52908400098527886E0F7030069857D2E4169EE7';
const NULLIFIER = '1'.repeat(77);
const SINK = 'My kitchen sink is leaking under the cabinet, need someone today after 2pm. I’ll pay $120.';
const DRAFT = { description: SINK, area: { region: 'us-tx', label: 'Austin 78704' }, language: 'en', today: '2026-11-28' };

const anon: Grant = { kind: 'anonymous' };
const person = (over: Partial<Extract<Grant, { kind: 'person' }>> = {}): Grant => ({
  kind: 'person',
  personId: 'p_synthetic_1',
  companyAnchor: ANCHOR,
  role: 'hiring',
  scopes: ['read', 'draft'],
  expiresAt: NOW + DAY,
  ...over,
});

const BALANCE: UnlockBalance = {
  card: 'unlock_balance',
  v: 1,
  available: 12,
  grant: 2,
  plan: { included: 5, left: 5, rolledOver: 0, expiresOn: '2027-01-27' },
  packs: [{ left: 5, expiresOn: '2027-11-01' }],
  spentThisMonth: 3,
};
const PLAN: PlanView = {
  card: 'plan_usage',
  v: 1,
  plan: 'team',
  price: { amount: 199.9, currency: 'BRL', interval: 'month' },
  limits: { members: 10, unlocksPerMonth: 5, aiCreditsPerMonth: 20_000 },
  renewsOn: '2026-12-28',
};
const USAGE: UsageView = { card: 'plan_usage', v: 1, month: '2026-11', aiUsedPercent: 62, stopped: false, resetsOn: '2026-12-01' };
const fakeLedger = (over: Partial<LedgerReader> = {}): LedgerReader => ({
  unlocks: async () => BALANCE,
  plan: async () => PLAN,
  usage: async () => USAGE,
  ...over,
});

function limiter(deny: (key: string) => boolean = () => false) {
  const keys: string[] = [];
  return { keys, limit: async ({ key }: { key: string }) => (keys.push(key), { success: !deny(key) }) };
}

async function world(opts: { responses?: FakeResponses; ledger?: LedgerReader | null; rows?: Map<string, ChatMonthUsage> } = {}) {
  const calls: FakeCall[] = [];
  const w = await workWorld({ 'work-intent': intentAnswer(), 'work-classify': clefSays(/plumber|leak/), ...opts.responses }, calls);
  const usage = memoryUsageStore(opts.rows);
  const logs: Record<string, unknown>[] = [];
  const pending: Promise<unknown>[] = [];
  const deps: ToolDeps = {
    now: () => NOW,
    inference: () => w.inference,
    stores: () => w.stores,
    usageStore: () => usage.store,
    ledger: () => (opts.ledger === undefined ? fakeLedger() : opts.ledger),
    waitUntil: (p) => void pending.push(p),
    log: (f) => void logs.push(f),
  };
  const call = (name: string, args: unknown, c: ToolCall = { grant: anon }, env: Env = STAGING) => callTool(env, deps, name, args, c);
  return { ...w, calls, usage, logs, pending, deps, call };
}

/** Every schema node, with its path. */
function* nodes(schema: JsonSchema, path = '$'): Generator<[string, JsonSchema]> {
  yield [path, schema];
  for (const [k, child] of Object.entries(schema.properties ?? {})) yield* nodes(child, `${path}.${k}`);
  if (schema.items) yield* nodes(schema.items, `${path}[]`);
}

afterEach(() => vi.restoreAllMocks());

describe('the registry', () => {
  it('has no write mark: every tool reads or drafts', () => {
    expect(TOOL_MARKS).toEqual(['read', 'draft']);
    for (const t of TOOLS) expect(['read', 'draft']).toContain(t.mark);
    // A write would also show as a tool whose annotations say it is not read-only and not a draft.
    for (const d of listTools({ grant: person() }, NOW)) expect(d.annotations.readOnlyHint).toBe(d.mark === 'read');
  });

  it('names each tool once, in snake case, with a budget class and a card or text only', () => {
    expect(new Set(TOOLS.map((t) => t.name)).size).toBe(TOOLS.length);
    for (const t of TOOLS) {
      expect(t.name).toMatch(/^[a-z]+(_[a-z]+)*$/);
      expect(['model', 'none']).toContain(t.budget);
    }
    expect(TOOLS.map((t) => t.name)).toEqual(['draft_job', 'explain', 'hand_off', 'get_unlocks', 'get_plan', 'get_usage', 'my_schedule', 'my_jobs', 'my_payments']);
  });

  it('says in every description what the tool never does', () => {
    for (const t of TOOLS) {
      expect(t.description, t.name).toMatch(/\bnever\b/i);
      expect(t.description.length, t.name).toBeLessThanOrEqual(1024);
    }
    // A draft says it never posts or funds; every company read says it never shows an address.
    expect(draftJob.description).toMatch(/never posts/);
    expect(draftJob.description).toMatch(/never funds/);
    for (const t of TOOLS.filter((t) => t.audience === 'company')) expect(t.description, t.name).toMatch(/never shows an address/);
  });

  it('publishes only the schema subset it checks, closed objects in, and no field for an address', () => {
    const forbidden = /address|wallet|street|latitude|longitude|coordinates|nullifier|passport|kyc/i;
    for (const t of TOOLS) {
      expect(unsupportedKeys(t.inputSchema), t.name).toEqual([]);
      expect(unsupportedKeys(t.outputSchema), t.name).toEqual([]);
      expect(t.inputSchema.type).toBe('object');
      for (const [path, node] of [...nodes(t.inputSchema), ...nodes(t.outputSchema)]) {
        if (node.type === 'object' || (Array.isArray(node.type) && node.type.includes('object'))) expect(node.additionalProperties, `${t.name} ${path}`).toBe(false);
        for (const key of Object.keys(node.properties ?? {})) expect(key, `${t.name} ${path}.${key}`).not.toMatch(forbidden);
      }
    }
  });

  it('lists draft_job and explain to an anonymous caller, and every tool to a signed-in member of a company', () => {
    expect(listTools({ grant: anon }, NOW).map((d) => d.name)).toEqual(['draft_job', 'explain']);
    expect(listTools({ grant: person() }, NOW).map((d) => d.name)).toEqual(TOOLS.filter((t) => !t.needsOwner).map((t) => t.name));
    expect(listTools({ grant: person({ companyAnchor: null }) }, NOW).map((d) => d.name)).toEqual(['draft_job', 'explain', 'hand_off']);
    expect(listTools({ grant: person({ scopes: ['read'] }) }, NOW).map((d) => d.name)).not.toContain('draft_job');
  });
});

describe('the grant, checked by each tool', () => {
  it('refuses a signed-in tool to an anonymous caller, an expired grant, a missing scope and a read without a company', async () => {
    const w = await world();
    expect((await w.call('hand_off', { intent: 'fund_job' })).error).toBe('not_allowed');
    expect((await w.call('get_unlocks', {})).error).toBe('not_allowed');
    expect((await w.call('draft_job', DRAFT, { grant: person({ expiresAt: NOW }) })).error).toBe('grant_expired');
    expect((await w.call('draft_job', DRAFT, { grant: person({ scopes: ['read'] }) })).error).toBe('scope_missing');
    expect((await w.call('get_plan', {}, { grant: person({ companyAnchor: null }) })).error).toBe('company_required');
    expect(w.calls).toHaveLength(0);
  });

  it('checks the grant at the tool, whoever calls it', () => {
    const tool = { audience: 'company', mark: 'read' } as const;
    expect(checkGrant({ kind: 'connection', connectionId: 'c1', personId: null, companyAnchor: ANCHOR, role: null, scopes: ['read'], expiresAt: NOW + 1 }, tool, NOW)).toEqual({ ok: true });
    expect(checkGrant({ kind: 'company', companyAnchor: ANCHOR, scopes: [], expiresAt: NOW + 1 }, tool, NOW)).toEqual({ ok: false, error: 'scope_missing' });
    expect(checkGrant(anon, { audience: 'anonymous', mark: 'draft' }, NOW)).toEqual({ ok: true });
  });

  it('resolves only the anonymous claim until sign-in is built; a token is never trusted', () => {
    expect(resolveGrant({ kind: 'anonymous' })).toEqual({ ok: true, grant: { kind: 'anonymous' } });
    expect(resolveGrant({ kind: 'token', token: 'anything' })).toEqual({ ok: false, error: 'grant_unverified' });
    expect(resolveGrant({ kind: 'person', personId: 'p', scopes: ['read'] })).toEqual({ ok: false, error: 'bad_request' });
    expect(resolveGrant(null)).toEqual({ ok: false, error: 'bad_request' });
    // hand_off's link is a placeholder (TODO(0085)) that only signed-in grants reach: it must be replaced before
    // a token resolves.
    if (resolveGrant({ kind: 'token', token: 'anything' }).ok) expect(appLink('fund_job')).not.toMatch(/^https:\/\/id\.cofferdam\.xyz\/handoff\//);
  });
});

describe('a draft called from a card', () => {
  it('asks for confirmation and runs nothing until the person confirms', async () => {
    const w = await world();
    const asked = await w.call('draft_job', DRAFT, { grant: anon, via: 'card' });
    expect(asked.status).toBe('confirmation_required');
    expect(asked.structuredContent).toBeUndefined();
    expect(w.calls).toHaveLength(0);
    const confirmed = await w.call('draft_job', DRAFT, { grant: anon, via: 'card', confirmed: true });
    expect(confirmed.status).toBe('ok');
    expect(w.calls.length).toBeGreaterThan(0);
  });

  it('runs a read from a card without asking, and a draft from the agent without asking', async () => {
    const w = await world();
    expect((await w.call('explain', { topic: 'escrow' }, { grant: anon, via: 'card' })).status).toBe('ok');
    expect((await w.call('draft_job', DRAFT, { grant: anon })).status).toBe('ok');
  });
});

describe('no address in or out', () => {
  it('refuses an argument that carries an address or a nullifier before the tool runs', async () => {
    const w = await world();
    for (const bad of [`${SINK} Pay ${ADDRESS}`, `${SINK} ${NULLIFIER}`]) {
      const r = await w.call('draft_job', { ...DRAFT, description: bad });
      expect(r.error).toBe('identifier_in_input');
    }
    expect((await w.call('explain', { topic: ADDRESS.toLowerCase() })).error).toBe('identifier_in_input');
    expect(w.calls).toHaveLength(0);
  });

  it('answers no address or nullifier from any tool, and every result fits its output schema', async () => {
    const w = await world();
    const results: [string, ToolResult][] = [];
    results.push(['draft_job', await w.call('draft_job', DRAFT)]);
    results.push(['draft_job', await w.call('draft_job', DRAFT, { grant: person() })]);
    for (const topic of ['escrow', 'fees', 'passport', 'how are workers verified', 'zzz', ...publishedFacts()]) {
      results.push(['explain', await w.call('explain', { topic: topic.slice(0, 200) })]);
    }
    for (const intent of Object.keys(HAND_OFF_INTENTS)) results.push(['hand_off', await w.call('hand_off', { intent }, { grant: person() })]);
    for (const name of ['get_unlocks', 'get_plan', 'get_usage']) results.push([name, await w.call(name, {}, { grant: person() })]);
    for (const [name, r] of results) {
      expect(r.status, name).toBe('ok');
      expect(findIdentifier(r), name).toBeNull();
      const tool = TOOLS.find((t) => t.name === name)!;
      expect(violation(tool.outputSchema, r.structuredContent), name).toBeNull();
      expect(r.content[0]!.text.length, name).toBeGreaterThan(0);
    }
  });

  it('withholds a result that would carry one, even when the tool itself lets it through', async () => {
    const leaky = fakeLedger({ plan: async () => ({ ...PLAN, plan: ADDRESS as never }) });
    const w = await world({ ledger: leaky });
    const r = await w.call('get_plan', {}, { grant: person() });
    expect(r).toMatchObject({ status: 'error', error: 'output_withheld' });
    expect(JSON.stringify(r)).not.toContain(ADDRESS);
    expect(w.logs.some((l) => l.event === 'tool_output_withheld')).toBe(true);
  });

  it('finds identifiers deep in a value, in keys too, and not in ordinary numbers or a short hex', () => {
    expect(findIdentifier({ a: [{ b: `see ${ADDRESS}` }] })).toBe('$.a[0].b');
    expect(findIdentifier({ [ANCHOR]: 1 })).toBe('$.<key>');
    expect(findIdentifier({ n: NULLIFIER })).toBe('$.n');
    expect(findIdentifier({ price: 199.9, id: '0xdeadbeef', when: '2026-11-28', phone: '5551234567' })).toBeNull();
  });
});

describe('the limits', () => {
  it('stops only model tools at the AI budget: explain and the ledger reads still answer', async () => {
    const rows = new Map<string, ChatMonthUsage>([
      [`${GLOBAL_USAGE_NAME}:${monthOf(NOW)}`, { month: monthOf(NOW), turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd: 5_000_000, lastTurnAt: 0, models: [] }],
    ]);
    const w = await world({ rows });
    const env = { ...STAGING, AI_MONTHLY_BUDGET_USD: '5' } as Env;
    expect((await w.call('draft_job', DRAFT, { grant: anon }, env)).error).toBe('ai_budget_reached');
    expect(w.calls).toHaveLength(0);
    expect((await w.call('explain', { topic: 'fees' }, { grant: anon }, env)).status).toBe('ok');
    expect((await w.call('get_unlocks', {}, { grant: person() }, env)).status).toBe('ok');
    expect((await w.call('hand_off', { intent: 'fund_job' }, { grant: person() }, env)).status).toBe('ok');
  });

  it('counts and stops a model tool on the side of its owner’s plan, free without an owner', async () => {
    const roots = { paid: '0x' + 'ab'.repeat(20), free: '0x' + 'cd'.repeat(20) };
    const month = monthOf(NOW);
    const row = (estimatedMicroUsd: number): ChatMonthUsage => ({ month, turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd, lastTurnAt: 0, models: [] });
    const draft = async (over: Record<string, string>, free: number, paid: number, who: 'paid' | 'free' | 'anon') => {
      const w = await world({ rows: new Map([[`plane:global:${month}`, row(free)], [`plane:global:paid:${month}`, row(paid)]]) });
      const env = { ...STAGING, AI_MONTHLY_BUDGET_USD: '5', DEV_PRO_ROOTS: roots.paid, ...over } as Env;
      const session = { ...sessionOf({ grant: person() }), ...(who === 'anon' ? {} : { owner: { root: roots[who], zone: null, locale: null } }) };
      const r = await callSession(env, w.deps, session, 'draft_job', DRAFT);
      await Promise.all(w.pending);
      return { error: r.error ?? null, sides: [...new Set(w.usage.recorded.flatMap((x) => x.side ?? []))] };
    };
    const both = { AI_MONTHLY_PAID_BUDGET_USD: '2' };
    const stopped = { error: 'ai_budget_reached', sides: [] };
    expect(await draft(both, 5_000_000, 0, 'paid')).toEqual({ error: null, sides: ['paid'] });
    expect(await draft(both, 5_000_000, 0, 'free')).toEqual(stopped);
    expect(await draft(both, 5_000_000, 0, 'anon')).toEqual(stopped);
    expect(await draft(both, 0, 2_000_000, 'paid')).toEqual(stopped);
    expect(await draft(both, 0, 2_000_000, 'free')).toEqual({ error: null, sides: ['free'] });
    expect(await draft(both, 0, 2_000_000, 'anon')).toEqual({ error: null, sides: ['free'] });
    // No paid amount: 3 + 2 reach the one total for both.
    for (const who of ['paid', 'free', 'anon'] as const) expect(await draft({}, 3_000_000, 2_000_000, who)).toEqual(stopped);
    expect(await draft({}, 3_000_000, 1_999_999, 'paid')).toEqual({ error: null, sides: ['paid'] });
    expect(await draft({}, 3_000_000, 1_999_999, 'free')).toEqual({ error: null, sides: ['free'] });
  });

  it('runs no model outside development without the strict gateway', async () => {
    const w = await world();
    const env = { ENVIRONMENT: 'production' } as unknown as Env;
    expect((await w.call('draft_job', DRAFT, { grant: anon }, env)).error).toBe('unavailable');
    expect(w.calls).toHaveLength(0);
    expect((await w.call('explain', { topic: 'fees' }, { grant: anon }, env)).status).toBe('ok');
  });

  it('counts a signed-in caller on its own key, and model work on the plane-wide brake', async () => {
    const w = await world();
    const rl = limiter((k) => k === 'tools:person:p_synthetic_2');
    const env = { ...STAGING, WORK_RL: rl } as unknown as Env;
    expect((await w.call('explain', { topic: 'fees' }, { grant: anon }, env)).status).toBe('ok');
    expect((await w.call('explain', { topic: 'fees' }, { grant: person({ personId: 'p_synthetic_2' }) }, env)).error).toBe('rate_limited');
    // Cheap reads count only on the caller's own key; the plane-wide brake is for model work.
    expect(rl.keys).toEqual(['tools:person:p_synthetic_2']);
    const reads = { ...STAGING, WORK_RL: limiter((k) => k === 'tools:global') } as unknown as Env;
    expect((await w.call('explain', { topic: 'fees' }, { grant: anon }, reads)).status).toBe('ok');
    const busy = { ...STAGING, WORK_RL: limiter((k) => k === 'tools:global') } as unknown as Env;
    expect((await w.call('draft_job', DRAFT, { grant: anon }, busy)).error).toBe('rate_limited');
    expect(w.calls).toHaveLength(0);
  });

  it('meters a draft’s model calls to the plane-wide row, and a failed one too', async () => {
    const w = await world();
    await w.call('draft_job', DRAFT);
    await Promise.all(w.pending);
    expect(w.usage.recorded.length).toBeGreaterThan(0);
    expect(w.usage.recorded.every((r) => r.account === 'global')).toBe(true);
    const failing = await world({ responses: { 'work-intent': () => Promise.reject(new Error('upstream')) } });
    expect((await failing.call('draft_job', DRAFT)).error).toBe('unavailable');
    await Promise.all(failing.pending);
    expect(failing.usage.recorded.length).toBeGreaterThan(0);
  });

  it('logs the tool and the outcome, never the words', async () => {
    const w = await world();
    await w.call('draft_job', DRAFT);
    await w.call('explain', { topic: 'secret topic words' });
    const all = JSON.stringify(w.logs);
    expect(w.logs.filter((l) => l.event === 'tool_call')).toHaveLength(2);
    expect(all).not.toContain('kitchen');
    expect(all).not.toContain('Austin');
    expect(all).not.toContain('secret topic');
  });
});

describe('draft_job', () => {
  it('reads the job into the card, with the count left for after sign-in and nothing to fund here', async () => {
    const w = await world();
    const r = await w.call('draft_job', DRAFT);
    expect(r.status).toBe('ok');
    expect(r.card).toBe('job_draft');
    const card = r.structuredContent as any;
    expect(card).toMatchObject({
      card: 'job_draft',
      v: 1,
      job: { text: SINK, shortened: false },
      place: { kind: 'coarse_area', region: 'us-tx', label: 'Austin 78704' },
      count: { state: 'after_sign_in' },
      next: { kind: 'not_open', link: null },
      privacy: { gated: 0 },
    });
    expect(card.read.needs.map((n: { token: string }) => n.token).sort()).toEqual(['pos:plumber', 'skill:leak-repair']);
    expect(card.read).toMatchObject({ budgetUsd: 120, scope: 'on_site', missing: [] });
    expect(card.settings).toMatchObject({ amount: 120, currency: 'USDC', minimum: 50, mode: 'curated', shortlist: 5 });
    expect(r.content[0]!.text).toMatch(/Around Austin 78704/);
    expect(r.content[0]!.text).toMatch(/funds the job in the Cofferdam app/);
  });

  it('keeps what the hirer set on a refinement, and names the gaps', async () => {
    const w = await world();
    const r = await w.call('draft_job', { ...DRAFT, settings: { amount: 40, mode: 'instant' } });
    const card = r.structuredContent as any;
    expect(card.settings).toMatchObject({ amount: 40, mode: 'instant', shortlist: 1 });
    expect(card.gaps).toContain('below_minimum');
    expect(gapsOf({ amount: null, mode: 'instant', instantAllowed: false, start: null })).toEqual(['amount', 'instant_unavailable', 'start']);
  });

  it('refuses a street address, in the words or the area, before any model', async () => {
    const w = await world();
    for (const args of [
      { ...DRAFT, description: `${SINK} It is at 1200 W 6th St.` },
      { ...DRAFT, description: 'Preciso de um encanador na Rua Augusta, 1500 amanhã.', language: 'pt' },
      { ...DRAFT, area: { region: 'us-tx', label: '1200 Barton Springs Rd' } },
      { ...DRAFT, area: { region: 'mx', label: 'Calle 5 #12' } },
    ]) {
      expect((await w.call('draft_job', args)).error).toBe('street_address');
    }
    expect(w.calls).toHaveLength(0);
  });

  it('answers the tripwire and Clef’s refusals in words, never the plane’s internals', async () => {
    const w = await world();
    const email = await w.call('draft_job', { ...DRAFT, description: `${SINK} Write to someone@example.com` });
    expect(email).toMatchObject({ error: 'text_refused', reason: 'email' });
    const harmful = await world({ responses: { 'work-classify': clefSays(/plumber/, 'onsite', { harmful: 0.97 }) } });
    expect((await harmful.call('draft_job', DRAFT)).error).toBe('refused');
  });

  it('refuses arguments outside its schema: no address field exists to fill', async () => {
    const w = await world();
    expect((await w.call('draft_job', { ...DRAFT, address: 'somewhere' })).error).toBe('bad_request');
    expect((await w.call('draft_job', { ...DRAFT, area: { region: 'Texas' } })).error).toBe('bad_request');
    expect((await w.call('draft_job', { ...DRAFT, area: { region: 'us-tx', lat: 30.2 } })).error).toBe('bad_request');
    expect((await w.call('draft_job', { description: SINK })).error).toBe('bad_request');
    // A key on Object's prototype is no property of the schema.
    for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect((await w.call('draft_job', JSON.parse(JSON.stringify(DRAFT).replace('{', `{"${key}":"x",`)))).error, key).toBe('bad_request');
    }
    expect(w.calls).toHaveLength(0);
  });

  it('has an output schema that the card it answers fits', () => {
    expect(unsupportedKeys(JOB_DRAFT_SCHEMA)).toEqual([]);
  });
});

describe('explain, hand_off and the ledger stubs', () => {
  it('explains from the published facts, keeping "Not yet" on what is planned', () => {
    const facts = publishedFacts();
    expect(facts.length).toBeGreaterThan(10);
    // A planned feature keeps its "Not yet" (the hirer's fee, since escrow hiring is built: 829f486).
    const fee = factsFor('hirer fee jobs');
    expect(fee.matched).toBe(true);
    expect(fee.facts.some((f) => /^Not yet: One-off hirers pay/.test(f))).toBe(true);
    expect(factsFor('qwertyuiop')).toEqual({ facts: facts.slice(0, 4), matched: false });
  });

  it('hands off with the intent and a link only', async () => {
    const w = await world();
    const r = await w.call('hand_off', { intent: 'send' }, { grant: person() });
    expect(r.structuredContent).toEqual({ card: 'hand_off', v: 1, intent: 'send', title: HAND_OFF_INTENTS.send, link: appLink('send') });
    expect((await w.call('hand_off', { intent: 'transfer_all' }, { grant: person() })).error).toBe('bad_request');
    // The intent is a typed enum, so a weaker model is told it is a string from the list, never free text.
    expect(handOff.inputSchema.properties?.intent).toMatchObject({ type: 'string', enum: Object.keys(HAND_OFF_INTENTS) });
    expect((await w.call('hand_off', { intent: 'Please fund the job' }, { grant: person() })).error).toBe('bad_request');
    expect((await w.call('hand_off', { intent: 'send', amount: 10 }, { grant: person() })).error).toBe('bad_request');
  });

  it('answers not_built until the ledger is wired, and the ledger’s figures for the grant’s company once it is', async () => {
    const none = await world({ ledger: null });
    for (const name of ['get_unlocks', 'get_plan', 'get_usage']) expect((await none.call(name, {}, { grant: person() })).error).toBe('not_built');
    const asked: string[] = [];
    const w = await world({ ledger: fakeLedger({ unlocks: async (company) => (asked.push(company), BALANCE) }) });
    expect((await w.call('get_unlocks', {}, { grant: person() })).structuredContent).toEqual(BALANCE);
    expect(asked).toEqual([ANCHOR]);
    expect((await w.call('get_unlocks', { companyAnchor: ANCHOR }, { grant: person() })).error).toBe('identifier_in_input');
    expect((await w.call('get_unlocks', { company: 'other.example' }, { grant: person() })).error).toBe('bad_request');
  });
});

describe('streetAddress', () => {
  it('finds a number beside a street word in English, Portuguese and Spanish', () => {
    for (const s of ['123 Main Street', '1200 W 6th St.', '45 Oak Rd', 'Rua Augusta, 1500', 'Av. Paulista 1000', 'Avenida Brasil nº 200', 'Calle 5 #12-34', 'apt 4B', 'apto 12']) {
      expect(streetAddress(s), s).toBe(true);
    }
  });

  it('leaves the job’s own numbers alone', () => {
    for (const s of [
      SINK,
      'Austin 78704',
      'Pinheiros',
      'need 2 electricians for 3 days, $400',
      'a 30 minute drive from downtown',
      'Preciso de um eletricista amanhã às 9h, pago R$ 300',
      'Necesito un plomero en la colonia Roma mañana',
      'Clean my apartment 2 times a week',
      'Limpar apartamento 2 vezes por semana',
      'Limpiar el departamento 3 veces al mes',
      'Necesito cortar un cable largo de 20 metros',
      'Motorista para estrada de 300 km',
    ]) {
      expect(streetAddress(s), s).toBe(false);
    }
  });
});
