// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * An awarded job in the worker's schedule (`services/work/jobAward.ts`; workspace docs/product/assignments.md §3.2
 * rules 3 and 5) with a made-up chain: written once by the hirer's status read or by the minute job, retried while the
 * schedule fails and never past the job's 24 hours, only for the worker whose accept named the account awarded, a clash
 * told to the worker alone. The job store runs on the real migrations and each schedule object on its own SQL.
 */

import 'temporal-polyfill/global';
import { Hono } from 'hono';
import { DatabaseSync } from 'node:sqlite';
import { decodeFunctionData, encodeFunctionResult, getAddress, parseAbi, type Address, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BASE_SEPOLIA_CHAIN_ID } from '../src/chain/deployments.js';
import { createJobRequestRoutes } from '../src/routes/jobRequests.js';
import type { AccountSuccessionPort } from '../src/services/accountSuccession.js';
import { forgetRoots } from '../src/services/accountSuccession.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { escrowFactoryAddress } from '../src/services/escrows/chain.js';
import type { JobEscrow } from '../src/services/escrows/read.js';
import { migrateScheduleTables, offerRefOf, scheduleKeyOf, scheduleOn, type ScheduleSql, type WorkerSchedule } from '../src/services/schedule/store.js';
import { AWARD_BATCH, AWARD_GROUP, awardDraft, dueAwards, rpcEscrowReader, type AwardDeps, type EscrowReader } from '../src/services/work/jobAward.js';
import { ACCEPT_WINDOW_MS, CHOSEN_TTL_MS, D1JobRequestStore, hirerTag, jobIdOf } from '../src/services/work/jobRequests.js';
import { runJobsSweep } from '../src/services/work/jobsSweep.js';
import { workPseudonym } from '../src/services/work/pseudonym.js';
import fixtures from './fixtures/sdk-attestations.json';
import { sqliteD1 } from './fixtures/work/d1.js';

const MIN = 60_000;
const PKEY = 'synthetic-work-pseudonym-key-for-tests-0001';
const AKEY = 'synthetic-assignment-key-for-tests-000001';
const HIRER = fixtures.fields.accountAddress as Address;
const CHAIN = fixtures.fields.chainId as number;
const WORKER = '0x5555555555555555555555555555555555555555' as Address;
const STRANGER = '0x6666666666666666666666666666666666666666' as Address;
const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const INBOX = 'a'.repeat(64);
const HASH: Hex = `0x${'ab'.repeat(32)}`;
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: HIRER, tier: 3 };
/** When the window chose, on a whole minute so the minute job's reads fall on round ones. */
const CHOSEN = Math.ceil((fixtures.fields.issuedAt as number) / MIN) * MIN + 5 * MIN;
const EVERYTHING = { from: 0, to: Date.UTC(2100, 0, 1) };

const lines: string[] = [];
beforeEach(() => {
  lines.length = 0;
  forgetRoots();
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const escrowNo = (n: number) => `0x${n.toString(16).padStart(40, '3')}` as Address;
const iso = (ms: number) => new Date(ms).toISOString();
const termsFor = (start: number | null, end: number | null = null) =>
  JSON.stringify({ cofferdam: 'terms', v: 1, task: 'Fix a sink', scope: 'onsite', mode: 'instant', start: start === null ? null : iso(start), end: end === null ? null : iso(end) });

async function world() {
  const db = sqliteD1();
  const jobs = new D1JobRequestStore(db.d1);
  const objects = new Map<string, WorkerSchedule>();
  const broken = { on: false };
  const schedule = (_env: unknown, key: string): WorkerSchedule => {
    let o = objects.get(key);
    if (!o) {
      const at = new DatabaseSync(':memory:');
      const sql: ScheduleSql = {
        exec(query, ...bindings) {
          const rows = at.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, unknown>[];
          return { toArray: () => rows };
        },
      };
      migrateScheduleTables(sql);
      o = scheduleOn(sql);
      objects.set(key, o);
    }
    const real = o;
    return { ...real, award: (...a) => (broken.on ? Promise.reject(new Error('schedule down')) : real.award(...a)) };
  };
  const chain = new Map<string, Partial<JobEscrow>>();
  const reads: string[] = [];
  const escrowOf = (escrow: string): JobEscrow =>
    ({ state: 'Funded', funder: HIRER, termsHash: HASH, awardedWorker: ZERO, jobStartTime: 0n, checkInTimeout: 86_400, checkOutTimeout: 86_400, ...chain.get(escrow.toLowerCase()) }) as JobEscrow;
  const read: EscrowReader = async (chainId, escrow, termsHash) => {
    reads.push(escrow.toLowerCase());
    return chainId === CHAIN && termsHash === HASH ? escrowOf(escrow) : null;
  };
  const tag = await hirerTag(PKEY, HIRER);
  const pseudonym = await workPseudonym(PKEY, WORKER);
  const env: Record<string, unknown> = { ENVIRONMENT: 'staging', WORK_PSEUDONYM_KEY: PKEY, ASSIGNMENT_KEY: AKEY, WORK_DB: db.d1 };

  /** A job that chose `WORKER` at `CHOSEN`. */
  const choose = async (escrow: Address, terms: string) => {
    const jobId = jobIdOf(CHAIN, escrow);
    const posted = CHOSEN - ACCEPT_WINDOW_MS;
    await jobs.create({ jobId, chainId: CHAIN, escrow, hirerTag: tag, terms, termsHash: HASH, push: `AQ${'h'.repeat(60)}` }, [{ listingId: 'L1', pseudonym, rank: 0, distance: 0 }], posted);
    const { offer_id } = db.sqlite.prepare('SELECT offer_id FROM job_offers WHERE job_id = ?').get(jobId) as { offer_id: string };
    expect(await jobs.accept(offer_id, [pseudonym], HASH, WORKER, INBOX, posted)).toBe('accepted');
    await jobs.settle(jobId, CHOSEN);
    expect(stateOf(escrow)).toBe('chosen');
  };
  const pushOf = (escrow: Address) => (db.sqlite.prepare('SELECT push FROM job_requests WHERE job_id = ?').get(jobIdOf(CHAIN, escrow)) as { push: string | null }).push;
  const stateOf = (escrow: Address) => (db.sqlite.prepare('SELECT state FROM job_requests WHERE job_id = ?').get(jobIdOf(CHAIN, escrow)) as { state: string }).state;
  const held = () => (db.sqlite.prepare('SELECT COUNT(*) AS n FROM job_offers WHERE accept_account IS NOT NULL').get() as { n: number }).n;
  const watched = () => (db.sqlite.prepare('SELECT escrow FROM job_escrows ORDER BY escrow').all() as { escrow: string }[]).map((r) => r.escrow);
  const worker = async (at = CHOSEN) => schedule(null, await scheduleKeyOf(AKEY, pseudonym)).list(EVERYTHING, at);
  const cron = (at: number, deps: AwardDeps = { schedule }) => runJobsSweep(env as never, at, read, deps);
  const clock = { now: CHOSEN + MIN };
  /** What happens while the route asks Base. */
  const meanwhile = { do: async () => undefined as unknown };
  const { hirer } = createJobRequestRoutes({
    attestationMaxAgeMs: CHOSEN_TTL_MS * 2,
    now: () => clock.now,
    authorityCheck: async () => HIGH,
    authorityMemo: createAuthorityMemo({ edge: null }),
    inference: () => null,
    jobs: () => jobs,
    schedule,
    escrow: async (_env, chainId, escrow, termsHash) => {
      await meanwhile.do();
      return chainId === CHAIN && termsHash === HASH ? { ok: true, escrow: escrowOf(escrow) } : { ok: false, reason: 'factory' };
    },
  });
  const h = new Hono();
  h.route('/v1/jobs', hirer);
  const status = async (escrow: Address) => {
    const res = await h.request(
      '/v1/jobs/request/status',
      { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${fixtures.p256.token}` }, body: JSON.stringify({ account: HIRER, escrow }) },
      env as never,
    );
    return (await res.json()) as Record<string, unknown>;
  };
  const logged = (event: string) => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === event);
  return { db, jobs, meanwhile, env, objects, broken, chain, reads, schedule, choose, stateOf, pushOf, held, watched, worker, cron, clock, status, logged, pseudonym };
}

const E1 = escrowNo(1);
const E2 = escrowNo(2);
/** The view's name for the job on E1, worked out with HMAC-SHA-256 outside this code. */
const E1_REF = 'Jg2kAaC6uQRq55wVk4dMHxA';
const START = CHOSEN + 3 * 60 * MIN;
const award = (w: Awaited<ReturnType<typeof world>>, escrow: Address, to: Address = WORKER, more: Partial<JobEscrow> = {}) => w.chain.set(escrow.toLowerCase(), { awardedWorker: getAddress(to), ...more });

describe('the hirer’s status read', () => {
  it('writes the award once, ends the job and puts the escrow on the watch list', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START, START + 90 * MIN));
    expect(await w.status(E1)).toMatchObject({ state: 'chosen' });
    expect(await w.worker()).toEqual([]);
    award(w, E1);
    expect(await w.status(E1)).toEqual({ ok: true, state: 'awarded' });
    // The job has ended: from here on its view is answered.
    expect(await w.status(E1)).toEqual({ ok: true, state: 'awarded', ref: E1_REF, title: 'Fix a sink', pay: null, start: START });
    await w.cron(CHOSEN + 10 * MIN);
    const mine = await w.worker();
    expect(mine).toMatchObject([{ issuer: 'hirer', state: 'accepted', place: 'onsite', mode: 'contractor', timing: 'exact', zone: 'UTC', blocks: [{ start: START, end: START + 90 * MIN }] }]);
    expect(mine).toHaveLength(1);
    expect(w.stateOf(E1)).toBe('awarded');
    expect(w.held()).toBe(0);
    expect(w.watched()).toEqual([E1]);
  });

  it('writes nothing when the hirer awards an address that is not the chosen worker’s', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    award(w, E1, STRANGER);
    expect(await w.status(E1)).toEqual({ ok: true, state: 'closed' });
    expect(w.objects.size).toBe(0);
    await w.choose(E2, termsFor(START));
    award(w, E2, STRANGER);
    await w.cron(CHOSEN + 10 * MIN);
    expect(w.objects.size).toBe(0);
    expect(w.stateOf(E2)).toBe('closed');
  });

  it('keeps the job chosen while the schedule fails, and lands the award once it answers', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    award(w, E1);
    w.broken.on = true;
    // The hirer is answered as ever and learns nothing of the schedule.
    expect(await w.status(E1)).toEqual({ ok: true, state: 'awarded' });
    expect(w.stateOf(E1)).toBe('chosen');
    // They did award: no reminder to award may reach them.
    expect(w.pushOf(E1)).toBeNull();
    expect(w.logged('job_award')).toEqual([{ event: 'job_award', outcome: 'unwritten', reason: 'unavailable' }]);
    w.broken.on = false;
    expect(await w.status(E1)).toEqual({ ok: true, state: 'awarded' });
    expect(w.stateOf(E1)).toBe('awarded');
    expect(await w.worker()).toHaveLength(1);
  });

  it.each([
    ['ASSIGNMENT_KEY', undefined, 'assignment_key'],
    ['ASSIGNMENT_KEY', 'short', 'assignment_key'],
    ['WORK_DB', undefined, 'work_db'],
  ])('never takes a missing setting for a written award: %s %s', async (name, value, reason) => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    award(w, E1);
    w.env[name] = value;
    expect(await w.status(E1)).toEqual({ ok: true, state: 'awarded' });
    expect(w.stateOf(E1)).toBe('chosen');
    expect(w.logged('job_award')).toEqual([{ event: 'job_award', outcome: 'unwritten', reason }]);
    expect(w.objects.size).toBe(0);
  });

  it('keeps a second award for the same hours, a clash only the worker reads', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START, START + 120 * MIN));
    await w.choose(E2, termsFor(START + 60 * MIN, START + 180 * MIN));
    award(w, E1);
    award(w, E2);
    expect(await w.status(E1)).toEqual({ ok: true, state: 'awarded' });
    expect(await w.status(E2)).toEqual({ ok: true, state: 'awarded' });
    const mine = await w.worker();
    const [a, b] = mine.map((m) => m.id);
    const shared = { start: START + 60 * MIN, end: START + 120 * MIN };
    expect(mine.map((m) => m.clashes)).toEqual([[{ assignment: b, ...shared }], [{ assignment: a, ...shared }]]);
    expect(lines.join('\n')).not.toMatch(/clash/i);
  });

  it.each(['Cancelled', 'Refunded', 'Void'] as const)('holds no time for an awarded escrow already %s, and still ends the job', async (state) => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    award(w, E1, WORKER, { state });
    expect(await w.status(E1)).toEqual({ ok: true, state: 'awarded' });
    expect(w.objects.size).toBe(0);
    expect(w.stateOf(E1)).toBe('awarded');
  });

  it('answers closed for a job that closed while Base was asked, and awarded for one that another read landed', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    award(w, E1);
    w.meanwhile.do = () => w.jobs.close(jobIdOf(CHAIN, E1), CHOSEN + MIN);
    expect(await w.status(E1)).toEqual({ ok: true, state: 'closed' });
    expect(w.objects.size).toBe(0);
    expect(w.logged('job_award')).toEqual([{ event: 'job_award', outcome: 'closed' }]);
    await w.choose(E2, termsFor(START));
    award(w, E2);
    w.meanwhile.do = () => w.cron(CHOSEN + 10 * MIN);
    expect(await w.status(E2)).toEqual({ ok: true, state: 'awarded' });
    expect(await w.worker()).toHaveLength(1);
  });

  it('says chosen again when Base goes silent while the schedule fails, and closed after the 24 hours', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    award(w, E1);
    w.broken.on = true;
    expect(await w.status(E1)).toEqual({ ok: true, state: 'awarded' });
    w.meanwhile.do = () => Promise.reject(new Error('no answer'));
    expect(await w.status(E1)).toMatchObject({ state: 'chosen' });
    w.clock.now = CHOSEN + CHOSEN_TTL_MS;
    expect(await w.status(E1)).toEqual({ ok: true, state: 'closed', reason: 'not_awarded', ref: E1_REF, title: 'Fix a sink', pay: null, start: START });
  });

  it('turns the offer the hirer sent for the job into the Assignment, one row that keeps its zone', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START, START + 90 * MIN));
    // As `/v1/assignments/offer` files it: the hirer's own schedule key and the job's reference.
    const issuer = { kind: 'hirer' as const, key: await scheduleKeyOf(AKEY, await workPseudonym(PKEY, HIRER)), ref: await offerRefOf(AKEY, jobIdOf(CHAIN, E1)) };
    const wall = (ms: number) => new Date(ms - 180 * MIN).toISOString().slice(0, 16);
    const offer = { schedule: { pattern: { kind: 'block' as const }, zone: 'America/Sao_Paulo', start: wall(START), end: wall(START + 90 * MIN) }, mode: 'contractor' as const, place: 'onsite' as const };
    const object = w.schedule(null, await scheduleKeyOf(AKEY, w.pseudonym));
    expect(await object.offer(offer, issuer, 'asg_offer', CHOSEN)).toMatchObject({ ok: true });
    award(w, E1);
    expect(await w.status(E1)).toEqual({ ok: true, state: 'awarded' });
    const mine = await w.worker();
    expect(mine).toMatchObject([{ id: 'asg_offer', state: 'accepted', zone: 'America/Sao_Paulo', blocks: [{ start: START, end: START + 90 * MIN }] }]);
    expect(mine).toHaveLength(1);
  });

  it('holds a job without a start from now until the check-in deadline, counted from the escrow’s creation', async () => {
    const w = await world();
    await w.choose(E1, termsFor(null));
    // The plane made the escrow an hour before the job was posted.
    const made = CHOSEN - ACCEPT_WINDOW_MS - 60 * MIN;
    w.db.sqlite.prepare('INSERT INTO job_escrows (escrow_id, chain_id, escrow, created_at) VALUES (?, ?, ?, ?)').run(jobIdOf(CHAIN, E1), CHAIN, E1, made);
    award(w, E1, WORKER, { checkInTimeout: 6 * 3_600 });
    expect(await w.status(E1)).toEqual({ ok: true, state: 'awarded' });
    const end = Math.floor((made + 6 * 60 * MIN) / MIN) * MIN;
    expect(await w.worker()).toMatchObject([{ timing: 'flexible', blocks: [{ start: CHOSEN + MIN, end }] }]);
  });
});

describe('the minute job', () => {
  it('lands the award of a hirer whose phone never asks again, at the tenth minute', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    award(w, E1);
    for (let m = 1; m < 10; m++) await w.cron(CHOSEN + m * MIN);
    expect(w.reads).toEqual([]);
    await w.cron(CHOSEN + 10 * MIN);
    expect(w.reads).toEqual([E1]);
    expect(await w.worker()).toHaveLength(1);
    expect(w.stateOf(E1)).toBe('awarded');
    expect(w.logged('job_awards')).toEqual([{ event: 'job_awards', read: 1, unread: 0, written: 1, closed: 0, unwritten: 0, lost: 0, unseen: 0, left: 0 }]);
  });

  it('finds the row the status read wrote although the hirer’s account moved in between', async () => {
    const w = await world();
    // The hirer's accounts, root to newest. The escrow's funder is the middle one, and the row stands under the root.
    const root = HIRER.toLowerCase();
    const mid = '0x7777777777777777777777777777777777777777';
    const newest = '0x8888888888888888888888888888888888888888';
    await w.choose(E1, termsFor(START));
    award(w, E1, WORKER, { funder: mid });
    expect(await w.status(E1)).toMatchObject({ state: 'awarded' });
    // The write landed and its answer was lost: the job is chosen again.
    w.db.sqlite.exec(`UPDATE job_requests SET state = 'chosen', ended_at = NULL`);
    w.db.sqlite
      .prepare(`INSERT INTO job_offers (job_id, listing_id, offer_id, pseudonym, rank, state, offered_at, accept_account, accept_inbox) VALUES (?, 'L1', 'O1', ?, 0, 'chosen', 0, ?, ?)`)
      .run(jobIdOf(CHAIN, E1), w.pseudonym, WORKER, INBOX);
    const port: AccountSuccessionPort = {
      record: async () => 'recorded',
      previousOf: async (a) => (a === newest ? mid : a === mid ? root : null),
      successorOf: async (a) => (a === root ? mid : a === mid ? newest : null),
    };
    w.env.ACCOUNT_SUCCESSION_DO = { idFromName: (n: string) => n, get: () => port };
    forgetRoots();
    await w.cron(CHOSEN + 10 * MIN);
    expect(w.stateOf(E1)).toBe('awarded');
    expect(await w.worker()).toHaveLength(1);
  });

  it('tries until the limit, reads every minute in the last two, and closes the job at 24 hours all the same', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    award(w, E1);
    w.broken.on = true;
    for (let m = 1; m < 24 * 60; m++) await w.cron(CHOSEN + m * MIN);
    // Minutes 10 to 1430 make 143 reads, and minutes 1438 and 1439 the last two.
    expect(w.reads).toHaveLength(145);
    expect(w.stateOf(E1)).toBe('chosen');
    expect(w.held()).toBe(1);
    expect(w.logged('job_awards').filter((l) => l.lost !== 0)).toEqual([{ event: 'job_awards', read: 1, unread: 0, written: 0, closed: 0, unwritten: 1, lost: 1, unseen: 0, left: 0 }]);
    await w.cron(CHOSEN + CHOSEN_TTL_MS);
    expect(w.reads).toHaveLength(145);
    expect(w.stateOf(E1)).toBe('closed');
    expect(w.held()).toBe(0);
    expect(await w.worker()).toEqual([]);
  });

  it('lands at minute 1439 an award that failed at 1438, and counts none as lost', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    award(w, E1);
    w.broken.on = true;
    await w.cron(CHOSEN + 1438 * MIN);
    expect(w.stateOf(E1)).toBe('chosen');
    w.broken.on = false;
    await w.cron(CHOSEN + 1439 * MIN);
    expect(w.stateOf(E1)).toBe('awarded');
    expect(await w.worker()).toHaveLength(1);
    expect(w.logged('job_awards')).toMatchObject([{ unwritten: 1, lost: 0 }, { written: 1, lost: 0 }]);
  });

  it('gives up on a schedule that hangs, and finds the row it wrote after all at the next read', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    expect(w.pushOf(E1)).not.toBeNull();
    award(w, E1);
    // The write lands, its answer never comes.
    const hanging: AwardDeps = {
      timeoutMs: 5,
      schedule: (env, key) => ({ ...w.schedule(env, key), award: async (...a) => (await w.schedule(env, key).award(...a), new Promise<never>(() => undefined)) }),
    };
    await w.cron(CHOSEN + 10 * MIN, hanging);
    expect(w.stateOf(E1)).toBe('chosen');
    expect(w.pushOf(E1)).toBeNull();
    expect(w.logged('job_awards')).toMatchObject([{ written: 0, unwritten: 1 }]);
    await w.cron(CHOSEN + 20 * MIN);
    expect(w.stateOf(E1)).toBe('awarded');
    expect(await w.worker()).toHaveLength(1);
  }, 2_000);

  it('reads the other jobs when one cannot be read, and logs no id', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    await w.choose(E2, termsFor(START + 600 * MIN));
    award(w, E1);
    award(w, E2);
    const read: EscrowReader = async (_c, escrow) => {
      if (escrow.toLowerCase() === E1) throw new Error(`no answer for ${escrow}`);
      return { state: 'Active', funder: HIRER, termsHash: HASH, awardedWorker: WORKER, jobStartTime: 0n, checkInTimeout: 1, checkOutTimeout: 1 };
    };
    // The schedule object as the plane binds it, a namespace that answers a stub by name.
    const stubs = new Map<string, WorkerSchedule>();
    w.env.WORKER_SCHEDULE_DO = {
      idFromName: (n: string) => n,
      get: (key: string) => ({ award: async () => (stubs.set(key, {} as WorkerSchedule), { ok: true, id: 'asg_x', written: true, clashes: [] }) }),
    };
    await runJobsSweep(w.env as never, CHOSEN + 10 * MIN, read);
    expect([w.stateOf(E1), w.stateOf(E2)]).toEqual(['chosen', 'awarded']);
    const key = await scheduleKeyOf(AKEY, w.pseudonym);
    expect([...stubs.keys()]).toEqual([key]);
    expect(w.logged('job_awards')).toMatchObject([{ read: 1, unread: 1, written: 1 }]);
    const all = lines.join('\n').toLowerCase();
    for (const secret of [E1.slice(2), E2.slice(2), WORKER.slice(2), HIRER.slice(2).toLowerCase(), key.toLowerCase(), w.pseudonym.toLowerCase(), 'asg_']) expect(all).not.toContain(secret);
  });

  it('closes a job whose escrow was refunded without an award', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    w.chain.set(E1, { state: 'Refunded' });
    await w.cron(CHOSEN + 10 * MIN);
    expect(w.stateOf(E1)).toBe('closed');
    expect(w.held()).toBe(0);
    expect(w.objects.size).toBe(0);
    expect(w.logged('job_awards')).toMatchObject([{ read: 1, written: 0, closed: 1 }]);
  });

  it('counts a job whose last read Base does not answer, one that throws and one that hangs', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    await w.choose(E2, termsFor(START));
    award(w, E1);
    award(w, E2);
    const silent: EscrowReader = (_c, escrow) => (escrow.toLowerCase() === E1 ? Promise.reject(new Error('down')) : new Promise(() => undefined));
    for (const m of [1430, 1438, 1439]) await runJobsSweep(w.env as never, CHOSEN + m * MIN, silent, { schedule: w.schedule, readTimeoutMs: 5 });
    expect(w.logged('job_awards')).toMatchObject([{ unread: 2, unseen: 0 }, { unread: 2, unseen: 0 }, { unread: 2, unseen: 2, lost: 0 }]);
  }, 2_000);

  it('reads five escrows at a time, in the order they are due', async () => {
    const w = await world();
    const twelve = Array.from({ length: 12 }, (_, n) => escrowNo(n + 1));
    for (const e of twelve) await w.choose(e, termsFor(START));
    const order = [...twelve].sort((a, b) => (jobIdOf(CHAIN, a) < jobIdOf(CHAIN, b) ? -1 : 1));
    const started: string[] = [];
    const open: (() => void)[] = [];
    const run = runJobsSweep(w.env as never, CHOSEN + 1438 * MIN, (_c, escrow) => new Promise((done) => (started.push(escrow.toLowerCase()), open.push(() => done(null)))), { schedule: w.schedule });
    for (const size of [AWARD_GROUP, AWARD_GROUP, 2]) {
      await vi.waitFor(() => expect(open).toHaveLength(size));
      await new Promise((r) => setTimeout(r, 10));
      expect(open).toHaveLength(size);
      open.splice(0).forEach((go) => go());
    }
    await run;
    expect(started).toEqual(order);
  });

  it('leaves the job chosen while the schedule object is unbound', async () => {
    const w = await world();
    await w.choose(E1, termsFor(START));
    award(w, E1);
    await runJobsSweep(w.env as never, CHOSEN + 10 * MIN, async () => ({ state: 'Funded', funder: HIRER, termsHash: HASH, awardedWorker: WORKER, jobStartTime: 0n, checkInTimeout: 1, checkOutTimeout: 1 }));
    expect(w.stateOf(E1)).toBe('chosen');
    expect(w.logged('job_awards')).toMatchObject([{ written: 0, unwritten: 1 }]);
  });
});

describe('which jobs a run reads', () => {
  const at = (n: number, chosenAt: number) => ({ jobId: `j${String(n).padStart(2, '0')}`, chosenAt });

  it('reads at whole clock minutes, whatever second the cron or the choice fell on', () => {
    const one = [at(1, CHOSEN + 59_000)];
    const readAt = Array.from({ length: 31 }, (_, m) => m).filter((m) => dueAwards(one, CHOSEN + m * MIN + 1_500).due.length > 0);
    expect(readAt).toEqual([10, 20, 30]);
  });

  it('reads at most 20, the last reads first, and gives every other job its turn', () => {
    const many = Array.from({ length: 45 }, (_, n) => at(n, CHOSEN));
    const seen = new Set<string>();
    for (const round of [1, 2, 3]) {
      const { due, left } = dueAwards(many, CHOSEN + round * 10 * MIN);
      expect(due).toHaveLength(AWARD_BATCH);
      expect(left).toBe(25);
      for (const d of due) seen.add(d.jobId);
    }
    expect(seen.size).toBe(45);
    // Older jobs, at minutes 1438 and 1439 when these are at minute 10.
    const closing = at(98, CHOSEN + 10 * MIN - 1438 * MIN);
    const last = at(99, CHOSEN + 10 * MIN - 1439 * MIN);
    expect(dueAwards([...many, closing, last], CHOSEN + 10 * MIN).due.slice(0, 2)).toEqual([
      { jobId: 'j99', last: true },
      { jobId: 'j98', last: false },
    ]);
  });

  it.each([
    ['later', 3_000, 41_000],
    ['earlier', 41_000, 3_000],
  ])('reads in minutes 1438 and 1439 and never after, with the cron %s in its minute than the choice', (_what, chose, cron) => {
    const run = (jobs: ReturnType<typeof at>[], m: number) => dueAwards(jobs, CHOSEN + m * MIN + cron);
    const one = [at(1, CHOSEN + chose)];
    expect([1437, 1438, 1439, 1440, 1441].map((m) => run(one, m).due.map((d) => d.last))).toEqual([[], [false], [true], [], []]);
    // 25 jobs: the first twenty, then the last twenty, so each is read.
    const many = Array.from({ length: 25 }, (_, n) => at(n, CHOSEN + chose));
    const seen = new Set([1438, 1439].flatMap((m) => run(many, m).due.map((d) => d.jobId)));
    expect(seen.size).toBe(25);
    expect([run(many, 1438), run(many, 1439)]).toMatchObject([{ left: 5, leftLast: 0 }, { left: 5, leftLast: 5 }]);
  });

  it.each([0, 1, 19, 20])('reaches at the last read the jobs the one before it did not, %i of its twenty ended', (ended) => {
    const many = Array.from({ length: 22 }, (_, n) => at(n, CHOSEN));
    expect(dueAwards(many, CHOSEN + 1438 * MIN).due.map((d) => d.jobId)).toEqual(many.slice(0, 20).map((j) => j.jobId));
    const { due } = dueAwards(many.slice(ended), CHOSEN + 1439 * MIN);
    expect(due.slice(0, 2)).toEqual([{ jobId: 'j21', last: true }, { jobId: 'j20', last: true }]);
  });

  it('reads every closing job although ten at their last read go first', () => {
    const last = Array.from({ length: 10 }, (_, n) => at(n + 50, CHOSEN - MIN));
    const closing = Array.from({ length: 25 }, (_, n) => at(n, CHOSEN));
    const first = dueAwards([...closing, ...last], CHOSEN + 1438 * MIN).due;
    expect(first.filter((d) => d.last)).toHaveLength(10);
    const seen = new Set([...first, ...dueAwards([...closing, ...last], CHOSEN + 1439 * MIN).due].map((d) => d.jobId));
    expect(seen.size).toBe(35);
  });
});

describe('the reader on Base', () => {
  const ABI = parseAbi([
    'struct P { address funder; address recruiter; bytes32 workerNullifier; uint32 checkInTimeout; uint32 checkOutTimeout; address witness; address arbiter; uint16 killFeeBps; uint256 amount; bytes32 termsHash; uint64 jobStartTime; uint32 disputeWindow; }',
    'function token() view returns (address)',
    'function policy() view returns (address, address, bytes32, uint32, uint32, address, address, uint16, uint256, bytes32, uint64, uint32)',
    'function state() view returns (uint8)',
    'function awardedWorker() view returns (address)',
    'function witnessHistory(uint256) view returns (address, address, uint64)',
    'function predictSpotEscrowAddress(address token, P policy, bytes32 salt) view returns (address)',
  ]);
  const NODE = { BASE_SEPOLIA_RPC_URL: 'https://node.test', BASE_RPC_URL: undefined, BASE_MAINNET_ENABLED: undefined };
  const NIL: Hex = `0x${'00'.repeat(32)}`;

  /** A made-up node: the escrow's answers, and the factory's prediction. */
  const node = (o: { predicted?: Address; down?: boolean } = {}) => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      const { id, params } = JSON.parse(String(init.body)) as { id: number; params: [{ to: Address; data: Hex }] };
      const { functionName } = decodeFunctionData({ abi: ABI, data: params[0].data });
      calls.push(`${functionName} ${getAddress(params[0].to)}`);
      if (o.down) return new Response('down', { status: 503 });
      const answers: Record<string, unknown> = {
        token: STRANGER,
        policy: [HIRER, ZERO, NIL, 60, 120, ZERO, ZERO, 0, 1n, HASH, 0n, 1],
        state: 1,
        awardedWorker: WORKER,
        witnessHistory: [ZERO, ZERO, 0n],
        predictSpotEscrowAddress: o.predicted ?? E1,
      };
      return Response.json({ jsonrpc: '2.0', id, result: encodeFunctionResult({ abi: ABI, functionName, result: answers[functionName] } as never) });
    });
    return calls;
  };

  it('answers the escrow the factory made under the job’s terms', async () => {
    const calls = node();
    expect(await rpcEscrowReader(NODE)(BASE_SEPOLIA_CHAIN_ID, E1, HASH)).toMatchObject({ state: 'Funded', awardedWorker: WORKER, termsHash: HASH, checkInTimeout: 60 });
    expect(calls).toContain(`predictSpotEscrowAddress ${escrowFactoryAddress(BASE_SEPOLIA_CHAIN_ID)}`);
  });

  it('answers null for a contract the factory did not make, and for other terms', async () => {
    node({ predicted: E2 });
    expect(await rpcEscrowReader(NODE)(BASE_SEPOLIA_CHAIN_ID, E1, HASH)).toBeNull();
    node();
    expect(await rpcEscrowReader(NODE)(BASE_SEPOLIA_CHAIN_ID, E1, NIL)).toBeNull();
  });

  it('answers null without asking where the plane has no factory or no node', async () => {
    const calls = node();
    expect(await rpcEscrowReader(NODE)(1, E1, HASH)).toBeNull();
    expect(await rpcEscrowReader(NODE)(8453, E1, HASH)).toBeNull();
    expect(calls).toEqual([]);
  });

  it('asks a node that fails once for each value, never again', async () => {
    const calls = node({ down: true });
    await expect(rpcEscrowReader(NODE)(BASE_SEPOLIA_CHAIN_ID, E1, HASH)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 400));
    expect(new Set(calls).size).toBe(calls.length);
  });
});

describe('the Assignment a job’s terms make', () => {
  const NOW = Date.UTC(2027, 0, 15, 8, 0, 40);
  const terms = (o: Record<string, unknown>) => JSON.stringify({ cofferdam: 'terms', v: 1, mode: 'instant', scope: 'remote', start: null, end: null, ...o });

  it('turns the offset into UTC and cuts both times to the minute', () => {
    expect(awardDraft(terms({ scope: 'onsite', start: '2027-01-15T14:00:30-03:00', end: '2027-01-15T16:30:59-03:00' }), 86_400, NOW, NOW)).toEqual({
      schedule: { pattern: { kind: 'block' }, zone: 'UTC', start: '2027-01-15T17:00', end: '2027-01-15T19:30' },
      mode: 'contractor',
      place: 'onsite',
    });
  });

  it('estimates two hours with no end, and never makes an empty block', () => {
    expect(awardDraft(terms({ start: '2027-01-15T23:00:00Z' }), 86_400, NOW, NOW)).toMatchObject({ place: 'remote', schedule: { start: '2027-01-15T23:00', endEstimate: '2027-01-16T01:00' } });
    expect(awardDraft(terms({ start: '2027-01-15T23:00:05Z', end: '2027-01-15T23:00:50Z' }), 86_400, NOW, NOW)?.schedule).toMatchObject({ start: '2027-01-15T23:00', end: '2027-01-15T23:01' });
  });

  it('is flexible until the check-in deadline with no start', () => {
    const created = Date.UTC(2027, 0, 15, 7, 30);
    expect(awardDraft(terms({}), 6 * 3_600, created, NOW)?.schedule).toEqual({ pattern: { kind: 'block' }, zone: 'UTC', start: '2027-01-15T08:00', end: '2027-01-15T13:30', timing: 'flexible' });
    expect(awardDraft(terms({}), 60, created, NOW)?.schedule).toMatchObject({ start: '2027-01-15T08:00', end: '2027-01-15T08:01' });
  });

  it('makes none from a time it cannot read', () => {
    expect(awardDraft(terms({ start: 'tomorrow' }), 86_400, NOW, NOW)).toBeNull();
    expect(awardDraft('not json', 86_400, NOW, NOW)).toBeNull();
  });
});
