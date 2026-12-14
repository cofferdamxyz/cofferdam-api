// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * /v1/assignments (workspace decision 0133; docs/product/assignments.md §8): the session gate, the 503s before the
 * secret and the object, the strict readers, the worker's routes over a schedule object run on node:sqlite, the clash
 * refusal, and the hirer's offer to the worker its job chose, keyed on the plane and never answered.
 */

import 'temporal-polyfill/global';
import { Hono } from 'hono';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createScheduleRoutes, readAssignment, readChange, type ScheduleRouteDeps } from '../src/routes/schedule.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { migrateScheduleTables, scheduleKeyOf, scheduleOn, type ScheduleSql, type WorkerSchedule } from '../src/services/schedule/store.js';
import { hirerTag, jobIdOf } from '../src/services/work/jobRequests.js';
import { workPseudonym } from '../src/services/work/pseudonym.js';
import fixtures from './fixtures/sdk-attestations.json';

const fxAccount = fixtures.fields.accountAddress as string;
const issuedAt = fixtures.fields.issuedAt as number;
const now = issuedAt + 5_000;
const bearer = { authorization: `Bearer ${fixtures.p256.token}` };
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: fxAccount as `0x${string}`, tier: 3 };
const PKEY = 'synthetic-work-pseudonym-key-for-tests-0001';
const AKEY = 'synthetic-assignment-key-for-tests-000001';
const ENV = { ENVIRONMENT: 'staging', WORK_PSEUDONYM_KEY: PKEY, ASSIGNMENT_KEY: AKEY };
const ESCROW = '0x' + 'ab'.repeat(20);
const WORKER_PSEUDONYM = 'Pworker-synthetic';

function memorySchedules() {
  const objects = new Map<string, WorkerSchedule>();
  return {
    objects,
    get(key: string): WorkerSchedule {
      let o = objects.get(key);
      if (!o) {
        const db = new DatabaseSync(':memory:');
        const sql: ScheduleSql = {
          exec(query, ...bindings) {
            const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, unknown>[];
            return { toArray: () => rows };
          },
        };
        migrateScheduleTables(sql);
        o = scheduleOn(sql);
        objects.set(key, o);
      }
      return o;
    },
  };
}

let ids = 0;
function app(env: Record<string, unknown> = ENV, deps: Partial<ScheduleRouteDeps> = {}) {
  const schedules = memorySchedules();
  const chosen: { tag?: string; jobId?: string } = {};
  const h = new Hono();
  h.route(
    '/v1/assignments',
    createScheduleRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => now,
      authorityCheck: async () => HIGH,
      authorityMemo: createAuthorityMemo({ edge: null }),
      inference: () => null,
      schedule: (_env, key) => schedules.get(key),
      chosenWorker: async (_env, tag, jobId) => {
        chosen.tag = tag;
        chosen.jobId = jobId;
        return WORKER_PSEUDONYM;
      },
      newId: () => `asg_${String(++ids).padStart(22, '0')}`,
      ...deps,
    }),
  );
  const post = (path: string, body: unknown, headers: Record<string, string> = bearer) =>
    h.request(`/v1/assignments${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }, env as never);
  return { post, schedules, chosen };
}

const shift = (day: string, from = '07:00', to = '19:00') => ({
  pattern: { kind: 'block' },
  zone: 'America/Sao_Paulo',
  start: `${day}T${from}`,
  end: `${day}T${to}`,
  place: 'onsite',
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the readers', () => {
  it('keep only §2.1’s fields, each of its shape', () => {
    expect(readAssignment({ ...shift('2026-12-19'), account: '0x1' })).toMatchObject({ error: 'bad_request' });
    expect(readAssignment({ ...shift('2026-12-19'), title: 'Night nurse' })).toMatchObject({ error: 'bad_request', message: 'assignment has no field title' });
    expect(readAssignment({ ...shift('2026-12-19'), exclusive: true })).toMatchObject({ message: 'exclusive is for employment mode only' });
    expect(readAssignment({ ...shift('2026-12-19'), pattern: { kind: 'term' } })).toMatchObject({ message: 'a term is for employment mode only' });
    expect(readAssignment({ ...shift('2026-12-19'), zone: 'Mars/Olympus' })).toMatchObject({ error: 'bad_schedule' });
    expect(readAssignment({ ...shift('2026-12-19'), end: undefined })).toMatchObject({ error: 'bad_schedule' });
    expect(readAssignment({ ...shift('2026-12-19'), detail: 'not base64!' })).toMatchObject({ error: 'bad_request' });
    expect(readAssignment(shift('2026-12-19'))).toEqual({
      schedule: { pattern: { kind: 'block' }, zone: 'America/Sao_Paulo', start: '2026-12-19T07:00', end: '2026-12-19T19:00' },
      mode: 'contractor',
      place: 'onsite',
    });
    expect(
      readAssignment({ pattern: { kind: 'cycle', onDays: 14, offDays: 14, cycleAnchor: '2027-01-04T06:00' }, zone: 'UTC', start: '2027-01-04T06:00', end: '2027-06-30', place: 'remote' }),
    ).toMatchObject({ schedule: { pattern: { kind: 'cycle', onDays: 14 } } });
  });

  it('read one plan of §2.5', () => {
    expect(readChange({ kind: 'moveStart', target: '2026-12-19T07:00', to: '2026-12-19T08:00' })).toEqual({ kind: 'moveStart', target: '2026-12-19T07:00', to: '2026-12-19T08:00' });
    expect(readChange({ kind: 'cancelBlock', target: 'DROP TABLE' })).toMatchObject({ error: 'bad_request' });
    expect(readChange({ kind: 'supersede', target: '1' })).toMatchObject({ error: 'bad_request' });
    expect(readChange({ kind: 'leave', target: 'add:3', paid: true, note: 'sick' })).toMatchObject({ error: 'bad_request' });
  });
});

describe('/v1/assignments', () => {
  it('answers 503 without the secret, the pseudonym key or the object', async () => {
    expect(await (await app({ ...ENV, ASSIGNMENT_KEY: undefined }).post('/list', { account: fxAccount, from: 0, to: 1000 })).json()).toMatchObject({ error: 'assignment_key_unprovisioned' });
    expect(await (await app({ ...ENV, ASSIGNMENT_KEY: 'short' }).post('/list', { account: fxAccount, from: 0, to: 1000 })).json()).toMatchObject({ error: 'assignment_key_unprovisioned' });
    expect(await (await app({ ...ENV, WORK_PSEUDONYM_KEY: undefined }).post('/list', { account: fxAccount, from: 0, to: 1000 })).json()).toMatchObject({ error: 'pseudonym_key_unprovisioned' });
    const res = await app(ENV, { schedule: () => null }).post('/list', { account: fxAccount, from: 0, to: 1000 });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'schedule_unprovisioned' });
  });

  it('needs a session, and refuses a development write with none', async () => {
    const a = app();
    expect((await a.post('/list', { account: fxAccount, from: 0, to: 1000 }, {})).status).toBe(401);
    const dev = app({ ...ENV, ENVIRONMENT: 'development' });
    expect((await dev.post('/list', { account: fxAccount, from: 0, to: 1000 }, {})).status).toBe(200);
    const write = await dev.post('/self', { account: fxAccount, assignment: shift('2026-12-19') }, {});
    expect(write.status).toBe(401);
    expect(await write.json()).toMatchObject({ error: 'attestation_required' });
  });

  it('refuses unknown fields and bad windows before the schedule', async () => {
    const a = app();
    expect((await a.post('/list', { account: fxAccount, from: 0, to: 1000, pseudonym: 'P' })).status).toBe(400);
    expect((await a.post('/list', { account: fxAccount, from: 0, to: 200 * 86_400_000 })).status).toBe(400);
    expect((await a.post('/accept', { account: fxAccount, id: 'x' })).status).toBe(400);
  });

  it('adds a busy self entry, lists its blocks, and refuses a clashing accept with the worker’s own Assignment', async () => {
    const a = app();
    const added = await a.post('/self', { account: fxAccount, assignment: shift('2026-12-19'), busy: true });
    expect(added.status).toBe(200);
    const { id: selfId } = (await added.json()) as { id: string };

    // The hirer's job chose this worker: the plane offers on the worker's key, derived from the offer's pseudonym.
    const offered = await a.post('/offer', { account: fxAccount, escrow: ESCROW, assignment: shift('2026-12-19', '10:00', '14:00') });
    // The fixture's session is pinned to fxAccount, so the hirer here is fxAccount too; the chosen worker is another pseudonym.
    expect(offered.status).toBe(200);
    const { id: offerId } = (await offered.json()) as { id: string };
    expect(a.chosen.tag).toBe(await hirerTag(PKEY, fxAccount));
    // The job on the session's own chain.
    expect(a.chosen.jobId).toBe(jobIdOf(Number(a.chosen.jobId!.split(':')[0]), ESCROW));

    const workerKey = await scheduleKeyOf(AKEY, WORKER_PSEUDONYM);
    const worker = a.schedules.objects.get(workerKey)!;
    const [offer] = await worker.list({ from: Date.UTC(2026, 11, 14), to: Date.UTC(2026, 11, 21) }, now);
    expect(offer).toMatchObject({ id: offerId, issuer: 'hirer', state: 'offered' });
    // The hirer's own schedule holds only its self entry.
    const ownKey = await scheduleKeyOf(AKEY, await workPseudonym(PKEY, fxAccount));
    expect([...a.schedules.objects.keys()].sort()).toEqual([ownKey, workerKey].sort());

    // On the hirer's (fxAccount's) own schedule: an offer from another hirer that clashes with the busy entry.
    const own = a.schedules.objects.get(ownKey)!;
    await own.offer(
      { schedule: { pattern: { kind: 'block' }, zone: 'America/Sao_Paulo', start: '2026-12-19T12:00', end: '2026-12-19T13:00' }, mode: 'contractor', place: 'remote' },
      { kind: 'hirer', key: 'S-other' },
      'asg_clashing00000000000000',
      now,
    );
    const refused = await a.post('/accept', { account: fxAccount, id: 'asg_clashing00000000000000' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false, error: 'schedule_clash', clashes: [{ assignment: selfId }] });

    const list = await a.post('/list', { account: fxAccount, from: Date.UTC(2026, 11, 14), to: Date.UTC(2026, 11, 21) });
    expect(list.headers.get('cache-control')).toBe('no-store');
    const body = (await list.json()) as { assignments: { id: string; busy?: boolean; blocks: { localStart: string }[] }[] };
    expect(body.assignments.map((x) => x.id)).toEqual([selfId, 'asg_clashing00000000000000']);
    expect(body.assignments[0]).toMatchObject({ busy: true, blocks: [{ localStart: '2026-12-19T07:00' }] });
    const text = JSON.stringify(body).toLowerCase();
    expect(text).not.toContain(fxAccount.slice(2).toLowerCase());
    expect(text).not.toContain(workerKey.toLowerCase());

    expect(await (await a.post('/decline', { account: fxAccount, id: 'asg_clashing00000000000000' })).json()).toMatchObject({ ok: true, state: 'declined' });
  });

  it('answers a repeat offer for the same job with the open Assignment, and keeps no escrow in clear', async () => {
    const a = app();
    const first = (await (await a.post('/offer', { account: fxAccount, escrow: ESCROW, assignment: shift('2026-12-19') })).json()) as { id: string };
    const again = (await (await a.post('/offer', { account: fxAccount, escrow: ESCROW, assignment: shift('2026-12-20') })).json()) as { id: string };
    expect(again.id).toBe(first.id);
    const other = (await (await a.post('/offer', { account: fxAccount, escrow: '0x' + 'cd'.repeat(20), assignment: shift('2026-12-20') })).json()) as { id: string };
    expect(other.id).not.toBe(first.id);
    const worker = a.schedules.objects.get(await scheduleKeyOf(AKEY, WORKER_PSEUDONYM))!;
    expect((await worker.list({ from: Date.UTC(2026, 11, 14), to: Date.UTC(2026, 11, 21) }, now)).map((x) => x.id)).toEqual([first.id, other.id]);
  });

  it('proposes a change on the worker’s own entry and answers 409 for an answer nobody asked', async () => {
    const a = app();
    const { id } = (await (await a.post('/self', { account: fxAccount, assignment: shift('2026-12-19') })).json()) as { id: string };
    const changed = await a.post('/change', { account: fxAccount, id, change: { kind: 'moveEnd', target: '2026-12-19T07:00', to: '2026-12-19T20:00' } });
    expect(await changed.json()).toMatchObject({ ok: true, seq: 1, pending: false });
    expect((await a.post('/change/answer', { account: fxAccount, id, seq: 1, accept: true })).status).toBe(409);
    expect((await a.post('/accept', { account: fxAccount, id: 'asg_' + 'z'.repeat(22) })).status).toBe(404);
  });

  it('answers 404 when the hirer’s job has chosen nobody, and logs no key or account', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((l: unknown) => void lines.push(String(l)));
    const a = app(ENV, { chosenWorker: async () => null });
    const res = await a.post('/offer', { account: fxAccount, escrow: ESCROW, assignment: shift('2026-12-19') });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'job_not_chosen' });
    await a.post('/self', { account: fxAccount, assignment: shift('2026-12-19') });
    const logged = lines.join('\n').toLowerCase();
    expect(logged).toContain('schedule_offer');
    expect(logged).not.toContain(fxAccount.slice(2).toLowerCase());
    expect(logged).not.toContain('asg_');
  });
});
