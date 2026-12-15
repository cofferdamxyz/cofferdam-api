// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Agents, step 3 (workspace decision 0133; the agents review of 2026-12-14, items 3 and 11, risks 9 and 10): the
 * templates and Coffy, `POST /v1/agents` with a template, the person's locale and zone kept sealed and passed to the
 * run, `DELETE /v1/agents` for the whole account, the PATCH's hub flag kept with the row, and key ids on sealed blobs.
 */

import 'temporal-polyfill/global';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createAgentRoutes, type AgentPort, type AgentPorts, type HubPort } from '../src/routes/agents.js';
import { buildRunCard } from '../src/services/agents/card.js';
import { AgentCore, type ExecuteInput, type ExecuteResult } from '../src/services/agents/core.js';
import { INSTRUCTION_MAX_CHARS, NAME_MAX_CHARS } from '../src/services/agents/run.js';
import { AGENT_KEY_MIN_CHARS, agentKey, agentKeyring, open, parseAgentSecret, seal, sealContext, sealedKeyId } from '../src/services/agents/seal.js';
import {
  addHubAgent,
  clearHubCoffy,
  hasHubAgent,
  hubCoffy,
  listHubAgents,
  migrateAgentTables,
  migrateHubTables,
  readAgentRow,
  removeHubAgent,
  readTrial,
  setHubRoutine,
  trialStart,
  trialView,
  type AgentSql,
} from '../src/services/agents/store.js';
import { agentTemplate, agentTemplates, TEMPLATE_IDS, TEMPLATE_LANGS, templateLang } from '../src/services/agents/templates.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { findIdentifier } from '../src/tools/identifiers.js';
import fixtures from './fixtures/sdk-attestations.json';

const SECRET = 'a-test-secret-that-is-long-enough-1234';
const OTHER = 'another-test-secret-that-is-long-enough-5678';
const account = fixtures.fields.accountAddress as string;
const root = account.toLowerCase();
const issuedAt = fixtures.fields.issuedAt as number;
const bearer = { authorization: `Bearer ${fixtures.p256.token}` };
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: account as `0x${string}`, tier: 3 };
const ENV = { ENVIRONMENT: 'staging', AGENTS_ENABLED: 'true', AGENT_KEY: SECRET };
const q = `?account=${account}`;

function sqlite(): AgentSql & { db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

interface Harness extends AgentPorts {
  inputs: ExecuteInput[];
  hubSql: Map<string, AgentSql>;
  agentSql: Map<string, AgentSql>;
  agentNames: string[];
  /** Makes the next agent update answer this instead of running. */
  failUpdate: { next: 'agent_key_unprovisioned' | 'throw' | null };
}

function harness(): Harness {
  const hubs = new Map<string, HubPort>();
  const hubSql = new Map<string, AgentSql>();
  const agentSql = new Map<string, AgentSql>();
  const agents = new Map<string, AgentPort>();
  const inputs: ExecuteInput[] = [];
  const agentNames: string[] = [];
  const failUpdate: Harness['failUpdate'] = { next: null };
  const execute = async (input: ExecuteInput): Promise<ExecuteResult> => {
    inputs.push(input);
    return { ok: true, card: buildRunCard({ agentId: input.agentId, title: input.name, text: 'Nothing new.', status: 'done', trigger: input.trigger, at: issuedAt }) };
  };
  return {
    inputs,
    hubSql,
    agentSql,
    agentNames,
    failUpdate,
    hub(r) {
      let hub = hubs.get(r);
      if (!hub) {
        const sql = sqlite();
        migrateHubTables(sql);
        hubSql.set(r, sql);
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
        agentNames.push(name);
        const sql = sqlite();
        migrateAgentTables(sql);
        agentSql.set(name, sql);
        let core: AgentCore | null = null;
        const get = async () =>
          (core ??= new AgentCore({
            sql,
            objectName: name,
            key: await agentKeyring(SECRET)!,
            now: () => issuedAt + 5_000,
            setAlarm: async () => {},
            execute,
            routineOff: async () => {},
            log: () => {},
          }));
        agent = {
          create: async (i) => (await get()).create(i),
          get: async () => (await get()).get(),
          update: async (p) => {
            const f = failUpdate.next;
            failUpdate.next = null;
            if (f === 'throw') throw new Error('object reset');
            if (f) return f;
            return (await get()).update(p);
          },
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

function app(env: Record<string, unknown> = ENV) {
  const ports = harness();
  const h = new Hono();
  h.route(
    '/v1/agents',
    createAgentRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => issuedAt + 5_000,
      authorityCheck: async () => HIGH,
      authorityMemo: createAuthorityMemo({ edge: null }),
      ports: () => ports,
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

describe('agent templates', () => {
  it('has every id of the contract, Coffy first, in three languages', () => {
    expect(TEMPLATE_IDS).toEqual(['coffy', 'morning_brief', 'needs_me', 'payday_check', 'week_ahead', 'hirers_desk']);
    for (const lang of TEMPLATE_LANGS) {
      const list = agentTemplates(lang);
      expect(list.map((t) => t.id)).toEqual([...TEMPLATE_IDS]);
      for (const t of list) {
        expect(['off', 'daily', 'weekdays']).toContain(t.routine);
        expect(t.icon).toMatch(/^[a-z-]+$/);
      }
    }
    // The texts differ by language (no English left in another language's template).
    expect(agentTemplate('needs_me', 'pt').instruction).not.toBe(agentTemplate('needs_me', 'en').instruction);
    expect(agentTemplate('needs_me', 'es').instruction).not.toBe(agentTemplate('needs_me', 'pt').instruction);
  });

  it('passes the routes’ own text checks: lengths, no control characters, no identifier', () => {
    for (const lang of TEMPLATE_LANGS) {
      for (const t of agentTemplates(lang)) {
        expect(t.title.length).toBeGreaterThan(0);
        expect(t.title.length).toBeLessThanOrEqual(NAME_MAX_CHARS);
        expect(t.instruction.length).toBeLessThanOrEqual(INSTRUCTION_MAX_CHARS);
        // eslint-disable-next-line no-control-regex -- the routes refuse these
        expect(/[\u0000-\u001f\u007f]/.test(t.instruction + t.title)).toBe(false);
        expect(findIdentifier(t)).toBeNull();
      }
    }
  });

  it('Coffy covers money in and out this week, what is next and what needs the person, and runs only when asked', () => {
    const coffy = agentTemplate('coffy', 'en');
    expect(coffy.title).toBe('Coffy');
    expect(coffy.routine).toBe('off');
    expect(coffy.instruction).toMatch(/came in and what went out this week/);
    expect(coffy.instruction).toMatch(/schedule/);
    expect(coffy.instruction).toMatch(/Needs me/);
  });

  it('reads the language of a query or a locale', () => {
    expect(templateLang('pt')).toBe('pt');
    expect(templateLang('pt-BR')).toBe('pt');
    expect(templateLang('es-MX')).toBe('es');
    expect(templateLang('en-US')).toBe('en');
    expect(templateLang('fr')).toBe('en');
    expect(templateLang(undefined)).toBe('en');
  });
});

describe('sealed blobs carry a key id', () => {
  it('seals as v2 under the current key and reads a v1 blob as key 1', async () => {
    const ctx = sealContext('r:a', 'instruction');
    const ring = await agentKeyring(SECRET)!;
    const blob = await seal(ring, 'hello', ctx);
    expect(blob.startsWith('v2.1.')).toBe(true);
    expect(sealedKeyId(blob)).toBe(1);
    expect(await open(ring, blob, ctx)).toBe('hello');
    // A blob from before key ids: the same bytes under `v1.`.
    const legacy = 'v1.' + blob.slice('v2.1.'.length);
    expect(sealedKeyId(legacy)).toBe(1);
    expect(await open(ring, legacy, ctx)).toBe('hello');
    // A bare key is key 1 (older callers and the tests).
    expect(await open(await agentKey(SECRET)!, blob, ctx)).toBe('hello');
  });

  it('rotates: the new key seals, the old one still opens, a dropped one does not', async () => {
    const ctx = sealContext('r:a', 'name');
    const old = await seal(await agentKeyring(SECRET)!, 'Jobs', ctx);
    const rotated = await agentKeyring(`2=${OTHER},1=${SECRET}`)!;
    expect(rotated.current).toBe(2);
    expect(await open(rotated, old, ctx)).toBe('Jobs');
    const fresh = await seal(rotated, 'Jobs', ctx);
    expect(fresh.startsWith('v2.2.')).toBe(true);
    expect(await open(rotated, fresh, ctx)).toBe('Jobs');
    const onlyNew = await agentKeyring(`2=${OTHER}`)!;
    expect(await open(onlyNew, old, ctx)).toBeNull();
    expect(await open(onlyNew, fresh, ctx)).toBe('Jobs');
    // agentKey is the provisioned check (a bare key reads as key 1, so only a one-key secret seals through it).
    expect(agentKey(`2=${OTHER},1=${SECRET}`)).not.toBeNull();
  });

  it('reads the secret strictly', () => {
    expect(parseAgentSecret(undefined)).toBeNull();
    expect(parseAgentSecret('short')).toBeNull();
    expect(parseAgentSecret(SECRET)).toEqual([{ kid: 1, secret: SECRET }]);
    expect(parseAgentSecret(`2=${OTHER},1=${SECRET}`)).toEqual([
      { kid: 2, secret: OTHER },
      { kid: 1, secret: SECRET },
    ]);
    expect(parseAgentSecret(`1=${OTHER},1=${SECRET}`)).toBeNull();
    // A part that is not a ring entry makes the whole string one secret (a passphrase with a comma).
    expect(parseAgentSecret(`${OTHER},${SECRET}`)).toEqual([{ kid: 1, secret: `${OTHER},${SECRET}` }]);
    // A malformed ring is refused, never read as one long secret named key 1 (which would seal under a guess).
    expect(parseAgentSecret(`2=${OTHER},1=${SECRET},`)).toBeNull();
    expect(parseAgentSecret(`2=${OTHER},1=short`)).toBeNull();
    expect(parseAgentSecret(`2=${OTHER},${SECRET}`)).toBeNull();
    expect(parseAgentSecret(`0=${OTHER}`)).toBeNull();
    expect(parseAgentSecret(`1000=${OTHER}`)).toBeNull();
    expect(parseAgentSecret(`2=${'x'.repeat(AGENT_KEY_MIN_CHARS - 1)}`)).toBeNull();
    expect(agentKeyring(`2=${OTHER},1=${SECRET},`)).toBeNull();
    expect(agentKey(`2=${OTHER},1=${SECRET},`)).toBeNull();
    expect(sealedKeyId('v3.x')).toBeNull();
    expect(sealedKeyId('v2.x.abc')).toBeNull();
  });
});

describe('the agent table', () => {
  it('adds place_sealed to a table made before it, keeping the row', () => {
    const sql = sqlite();
    sql.exec(
      `CREATE TABLE agent (
         one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL, owner TEXT NOT NULL, name_sealed TEXT NOT NULL,
         instruction_sealed TEXT NOT NULL, routine TEXT, next_run_at INTEGER, failures INTEGER NOT NULL DEFAULT 0,
         step_cap INTEGER NOT NULL, push TEXT, running_since INTEGER, created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL, last_run_at INTEGER
       )`,
    );
    sql.exec(`INSERT INTO agent (one, id, owner, name_sealed, instruction_sealed, step_cap, created_at, updated_at) VALUES (1, 'a', 'r', 'v1.x', 'v1.y', 3, 1, 1)`);
    migrateAgentTables(sql);
    migrateAgentTables(sql);
    expect(readAgentRow(sql)).toMatchObject({ id: 'a', placeSealed: null, template: null });
  });

  it('adds template to both tables made before it, keeping the rows, and keeps it plain', () => {
    const hub = sqlite();
    hub.exec(`CREATE TABLE agents (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, routine_on INTEGER NOT NULL DEFAULT 0)`);
    hub.exec(`INSERT INTO agents (id, created_at, routine_on) VALUES ('old', 1, 1)`);
    migrateHubTables(hub);
    migrateHubTables(hub);
    expect(listHubAgents(hub)).toEqual([{ id: 'old', createdAt: 1, routineOn: true, template: null }]);
    // An agent made before templates were kept is not Coffy.
    expect(hubCoffy(hub)).toBe('absent');
  });
});

describe('Coffy by template (decision 0135)', () => {
  it('is present while a coffy agent exists, dismissed after the person deletes it, absent after Forget', () => {
    const sql = sqlite();
    migrateHubTables(sql);
    expect(hubCoffy(sql)).toBe('absent');
    expect(addHubAgent(sql, 'c', 1, 5, 'coffy')).toBe('ok');
    expect(addHubAgent(sql, 'p', 2, 5, 'payday_check')).toBe('ok');
    expect(hubCoffy(sql)).toBe('present');
    // A rollback removes without a dismissal.
    expect(removeHubAgent(sql, 'c')).toBe(true);
    expect(hubCoffy(sql)).toBe('absent');
    expect(addHubAgent(sql, 'c2', 3, 5, 'coffy')).toBe('ok');
    // Deleting another agent dismisses nothing; deleting Coffy does.
    expect(removeHubAgent(sql, 'p', true)).toBe(true);
    expect(hubCoffy(sql)).toBe('present');
    expect(removeHubAgent(sql, 'c2', true)).toBe(true);
    expect(hubCoffy(sql)).toBe('dismissed');
    expect(removeHubAgent(sql, 'c2', true)).toBe(false);
    // Made again from the templates, it is Coffy again.
    expect(addHubAgent(sql, 'c3', 4, 5, 'coffy')).toBe('ok');
    expect(hubCoffy(sql)).toBe('present');
    // One Coffy per hub: a second add from the template adds nothing and answers the present one.
    expect(addHubAgent(sql, 'c4', 5, 5, 'coffy')).toEqual({ existing: 'c3' });
    expect(listHubAgents(sql).map((a) => a.id)).toEqual(['c3']);
    removeHubAgent(sql, 'c3', true);
    clearHubCoffy(sql);
    expect(hubCoffy(sql)).toBe('absent');
  });

  it('answers each agent’s template and the list’s coffy over the routes', async () => {
    const { call, ports } = app();
    expect(await (await call('GET', q)).json()).toMatchObject({ ok: true, agents: [], coffy: 'absent' });

    const made = await call('POST', '', { account, template: 'coffy', locale: 'pt-BR' });
    expect(made.status).toBe(201);
    const { agent } = (await made.json()) as { agent: { id: string; template: string } };
    expect(agent.template).toBe('coffy');
    expect(readAgentRow(ports.agentSql.get(`${root}:${agent.id}`)!)!.template).toBe('coffy');
    const listed = (await (await call('GET', q)).json()) as { agents: { id: string; template: string | null }[]; coffy: string };
    expect(listed.coffy).toBe('present');
    expect(listed.agents).toEqual([expect.objectContaining({ id: agent.id, template: 'coffy' })]);

    // The person deletes Coffy: dismissed, and the app does not make it again.
    expect((await call('DELETE', `/${agent.id}${q}`)).status).toBe(200);
    expect(await (await call('GET', q)).json()).toMatchObject({ agents: [], coffy: 'dismissed' });

    // An agent named Coffy but made from scratch is an ordinary agent.
    const own = (await (await call('POST', '', { account, name: 'Coffy', instruction: 'Tell me what is new.' })).json()) as {
      agent: { id: string; template: string | null };
    };
    expect(own.agent.template).toBeNull();
    expect(await (await call('GET', q)).json()).toMatchObject({ coffy: 'dismissed' });

    // Forget clears the dismissal.
    expect(await (await call('DELETE', q)).json()).toEqual({ ok: true, deleted: 1 });
    expect(await (await call('GET', q)).json()).toMatchObject({ agents: [], coffy: 'absent' });
  });
});

describe('one Coffy per account (decision 0135)', () => {
  it('answers the present Coffy to a second POST, so two phones racing make one', async () => {
    const { call } = app();
    const raced = await Promise.all([call('POST', '', { account, template: 'coffy' }), call('POST', '', { account, template: 'coffy' })]);
    // One makes Coffy; the other gets it (200), or 409 coffy_pending while the first create is still writing it.
    const statuses = raced.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect([200, 409]).toContain(statuses.find((s) => s !== 201));
    const listed = (await (await call('GET', q)).json()) as { agents: { id: string; template: string | null }[]; coffy: string };
    expect(listed.agents).toHaveLength(1);
    expect(listed.coffy).toBe('present');
    const id = listed.agents[0]!.id;

    // Once made, a retry gets that Coffy as it is, not a second one (and not the free plan's agent_limit).
    const again = await call('POST', '', { account, template: 'coffy', locale: 'pt-BR' });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, existing: true, agent: { id, template: 'coffy', name: 'Coffy' } });
    expect(((await (await call('GET', q)).json()) as { agents: unknown[] }).agents).toHaveLength(1);

    // Any other agent still meets the plan's cap.
    expect((await call('POST', '', { account, template: 'payday_check' })).status).toBe(403);
  });
});

describe('/v1/agents, step 3', () => {
  it('serves the templates without a session, in the asked language', async () => {
    const { call } = app();
    const res = await call('GET', '/templates?lang=pt', undefined, {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as { templates: { id: string; title: string; routine: string; icon: string; instruction: string }[] };
    expect(body.templates[0]).toMatchObject({ id: 'coffy', title: 'Coffy', routine: 'off', icon: 'sparkles' });
    expect(body.templates[1]).toMatchObject({ id: 'morning_brief', title: 'Resumo da manhã' });
    const en = (await (await call('GET', '/templates', undefined, {})).json()) as typeof body;
    expect(en.templates[1]!.title).toBe('Morning brief');
    expect((await app({ ...ENV, AGENTS_ENABLED: 'false' }).call('GET', '/templates', undefined, {})).status).toBe(404);
  });

  it('creates Coffy from its template in the locale’s language, keeps locale and zone sealed, and passes them to the run', async () => {
    const { call, ports } = app();
    const made = await call('POST', '', { account, template: 'coffy', locale: 'es-MX', zone: 'America/Mexico_City' });
    expect(made.status).toBe(201);
    const { agent } = (await made.json()) as { agent: { id: string; name: string; instruction: string; locale: string; zone: string } };
    expect(agent).toMatchObject({ name: 'Coffy', instruction: agentTemplate('coffy', 'es').instruction, locale: 'es-MX', zone: 'America/Mexico_City' });

    const run = await call('POST', `/${agent.id}/run`, { account });
    expect(run.status).toBe(200);
    expect(ports.inputs.at(-1)).toMatchObject({ zone: 'America/Mexico_City', locale: 'es-MX', instruction: agentTemplate('coffy', 'es').instruction });

    // Sealed: neither the zone nor the locale is in the stored row as text.
    const row = readAgentRow(ports.agentSql.get(`${root}:${agent.id}`)!)!;
    expect(row.placeSealed).toMatch(/^v2\.1\./);
    expect(JSON.stringify(row)).not.toMatch(/Mexico|es-MX/);

    // A PATCH naming one keeps the other; null forgets it.
    const patched = await call('PATCH', `/${agent.id}`, { account, zone: 'Europe/Lisbon' });
    expect(await patched.json()).toMatchObject({ agent: { locale: 'es-MX', zone: 'Europe/Lisbon' } });
    const forgot = await call('PATCH', `/${agent.id}`, { account, locale: null });
    expect(await forgot.json()).toMatchObject({ agent: { locale: null, zone: 'Europe/Lisbon' } });
    await call('POST', `/${agent.id}/run`, { account });
    expect(ports.inputs.at(-1)).toMatchObject({ zone: 'Europe/Lisbon', locale: null });
  });

  it('lets the body’s own name and instruction win over the template, and refuses an unknown template or a bad place', async () => {
    const { call } = app();
    const bad = async (body: Record<string, unknown>, error = 'bad_request') => {
      const res = await call('POST', '', { account, ...body });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error });
    };
    await bad({ template: 'nope' }, 'unknown_template');
    await bad({ name: 'Only a name' });
    await bad({ template: 'coffy', locale: 'not a locale' });
    await bad({ template: 'coffy', zone: 'Mars/Olympus' });
    await bad({ template: 'coffy', name: 'n'.repeat(61) });
    const made = await call('POST', '', { account, template: 'payday_check', name: 'Pay', locale: 'en-US' });
    expect(made.status).toBe(201);
    expect(await made.json()).toMatchObject({ agent: { name: 'Pay', instruction: agentTemplate('payday_check', 'en').instruction } });
  });

  it('gives the routine slot back when the update fails after the hub took it', async () => {
    for (const failure of ['agent_key_unprovisioned', 'throw'] as const) {
      const { call, ports } = app();
      const made = (await (await call('POST', '', { account, template: 'needs_me' })).json()) as { agent: { id: string } };
      ports.failUpdate.next = failure;
      const res = await call('PATCH', `/${made.agent.id}`, { account, routine: { cron: '0 9 * * 1-5', zone: 'UTC', enabled: true } });
      expect(res.status).toBe(failure === 'throw' ? 500 : 503);
      expect(listHubAgents(ports.hubSql.get(root)!)).toEqual([expect.objectContaining({ id: made.agent.id, routineOn: false })]);
      // And the slot is free: the same PATCH now succeeds.
      const ok = await call('PATCH', `/${made.agent.id}`, { account, routine: { cron: '0 9 * * 1-5', zone: 'UTC', enabled: true } });
      expect(ok.status).toBe(200);
      expect(listHubAgents(ports.hubSql.get(root)!)[0]!.routineOn).toBe(true);
    }
  });

  it('keeps the routine on in the hub when turning it off fails', async () => {
    const { call, ports } = app();
    const made = (await (
      await call('POST', '', { account, template: 'morning_brief', routine: { cron: '30 7 * * *', zone: 'UTC', enabled: true } })
    ).json()) as { agent: { id: string } };
    ports.failUpdate.next = 'agent_key_unprovisioned';
    expect((await call('PATCH', `/${made.agent.id}`, { account, routine: null })).status).toBe(503);
    expect(listHubAgents(ports.hubSql.get(root)!)[0]!.routineOn).toBe(true);
    expect((await call('PATCH', `/${made.agent.id}`, { account, routine: null })).status).toBe(200);
    expect(listHubAgents(ports.hubSql.get(root)!)[0]!.routineOn).toBe(false);
  });

  it('DELETE /v1/agents forgets every agent of the account', async () => {
    const { call, ports } = app();
    const made = (await (await call('POST', '', { account, template: 'coffy' })).json()) as { agent: { id: string } };
    const res = await call('DELETE', q);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, deleted: 1 });
    expect(listHubAgents(ports.hubSql.get(root)!)).toEqual([]);
    expect(await ports.agent(root, made.agent.id).get()).toBe('not_found');
    expect(await (await call('GET', q)).json()).toMatchObject({ agents: [] });
    // Nothing left: still answers ok, and it needs the session like every other route.
    expect(await (await call('DELETE', q)).json()).toEqual({ ok: true, deleted: 0 });
    expect((await call('DELETE', q, undefined, {})).status).toBe(401);
    // A new agent can be made at once: the plan's one slot is free again.
    expect((await call('POST', '', { account, template: 'coffy' })).status).toBe(201);
  });
});
