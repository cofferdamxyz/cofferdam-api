// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A worker's active jobs and the limit their record gives (workspace docs/product/work-wallet.md, Concurrency cap;
 * decisions 0060 rule 10, 0061 rule 4 and 0110 question 6), on node:sqlite. Every record is made up, and every expected
 * number is written by hand.
 */

import 'temporal-polyfill/global';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';

import type { ScheduleInput } from '../src/services/schedule/expand.js';
import { acceptOffer, addOffer, addSelfEntry, answerChange, migrateScheduleTables, proposeChange, recordAward, scheduleKeyOf, scheduleOn, type ScheduleSql, type WorkerSchedule } from '../src/services/schedule/store.js';
import { limitOf, roomForJob, type JobOutcome } from '../src/services/work/activeLimit.js';
import { workPseudonym } from '../src/services/work/pseudonym.js';

const NOW = Date.UTC(2027, 2, 1, 12);
const HIRER = 'S-hirer';

function sqlite(): ScheduleSql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

/** One block in UTC, March 2027. */
const block = (from: string, to: string, extra: Partial<ScheduleInput> = {}): ScheduleInput => ({ pattern: { kind: 'block' }, zone: 'UTC', start: `2027-03-${from}`, end: `2027-03-${to}`, ...extra });

const clean = (n: number): JobOutcome[] => Array.from({ length: n }, () => ({ result: 'clean' as const }));
const LOST: JobOutcome = { result: 'lost_dispute' };
const NO_SHOW: JobOutcome = { result: 'no_show' };

describe('the limit a record gives', () => {
  // [clean jobs, the limit, the limit after one lost dispute or one no-show more]
  it.each([
    [0, 1, 1],
    [1, 1, 1],
    [2, 1, 1],
    [3, 2, 1],
    [4, 2, 1],
    [5, 2, 1],
    [6, 3, 2],
    [7, 3, 2],
    [8, 3, 2],
    [9, 4, 3],
    [10, 4, 3],
    [11, 4, 3],
    [12, 5, 4],
    [13, 5, 4],
    [14, 5, 4],
    [15, 5, 4],
  ])('%i clean jobs give %i, and %i after a bad one', (n, limit, after) => {
    expect(limitOf(clean(n))).toBe(limit);
    expect(limitOf([...clean(n), LOST])).toBe(after);
    expect(limitOf([...clean(n), NO_SHOW])).toBe(after);
  });

  it('never falls below one, and comes back with clean jobs', () => {
    expect(limitOf([LOST, NO_SHOW, LOST])).toBe(1);
    expect(limitOf([LOST, NO_SHOW, LOST, ...clean(2)])).toBe(1);
    expect(limitOf([LOST, NO_SHOW, LOST, ...clean(3)])).toBe(2);
    expect(limitOf([...clean(12), LOST, ...clean(2)])).toBe(4);
    expect(limitOf([...clean(12), LOST, ...clean(3)])).toBe(5);
    expect(limitOf([...clean(40), LOST, NO_SHOW])).toBe(3);
  });

  it('is not raised by a direct job, however many, and is lowered by one that went wrong', () => {
    const direct = clean(15).map((o) => ({ ...o, direct: true }));
    expect(limitOf(direct)).toBe(1);
    expect(limitOf([...clean(2), ...direct])).toBe(1);
    expect(limitOf([...clean(3), ...direct])).toBe(2);
    expect(limitOf([...clean(3), { ...LOST, direct: true }])).toBe(1);
  });
});

describe('the jobs active during a job', () => {
  let sql: ScheduleSql;
  let schedule: WorkerSchedule;
  let made: number;
  beforeEach(() => {
    sql = sqlite();
    migrateScheduleTables(sql);
    schedule = scheduleOn(sql);
    made = 0;
  });

  const award = (s: ScheduleInput, kind: 'hirer' | 'company' = 'hirer', mode: 'contractor' | 'employment' = 'contractor'): string => {
    const id = `asg_${++made}`;
    expect(recordAward(sql, { schedule: s, mode, place: 'onsite' }, { kind, key: HIRER, ref: `J${made}` }, id, NOW)).toMatchObject({ ok: true, id, written: true });
    return id;
  };
  const active = async (s: ScheduleInput): Promise<number> => {
    const r = await schedule.activeDuring(s);
    if (!r.ok) throw new Error(r.error);
    return r.active;
  };

  it('refuses a new worker a second active job, and gives room again after three clean ones', async () => {
    const second = block('10T10:00', '10T14:00');
    expect(await roomForJob(schedule, second)).toEqual({ ok: true, room: true, active: 0, limit: 1 });
    award(block('10T08:00', '10T12:00'));
    expect(await roomForJob(schedule, second)).toEqual({ ok: true, room: false, active: 1, limit: 1 });
    expect(await roomForJob(schedule, second, clean(2))).toEqual({ ok: true, room: false, active: 1, limit: 1 });
    expect(await roomForJob(schedule, second, clean(3))).toEqual({ ok: true, room: true, active: 1, limit: 2 });
    expect(await roomForJob(schedule, second, [...clean(3), LOST])).toEqual({ ok: true, room: false, active: 1, limit: 1 });
    award(block('10T09:00', '10T13:00'));
    expect(await roomForJob(schedule, second, clean(5))).toEqual({ ok: true, room: false, active: 2, limit: 2 });
    expect(await roomForJob(schedule, second, clean(6))).toEqual({ ok: true, room: true, active: 2, limit: 3 });
  });

  it('counts a job from its first moment and not at its last', async () => {
    award(block('10T08:00', '10T12:00'));
    expect(await active(block('10T07:00', '10T08:00'))).toBe(0);
    expect(await active(block('10T07:00', '10T08:01'))).toBe(1);
    expect(await active(block('10T08:00', '10T08:01'))).toBe(1);
    expect(await active(block('10T11:59', '10T12:00'))).toBe(1);
    expect(await active(block('10T12:00', '10T13:00'))).toBe(0);
  });

  it('counts the most at one moment, not all that fall inside a long job', async () => {
    award(block('10T08:00', '10T12:00'));
    award(block('10T12:00', '10T16:00'));
    award(block('12T08:00', '12T12:00'));
    expect(await active(block('09T00:00', '20T00:00'))).toBe(1);
    award(block('10T11:00', '10T13:00'));
    expect(await active(block('09T00:00', '20T00:00'))).toBe(2);
  });

  it('leaves the days off of a long contract free', async () => {
    // 14 days on from 1 March, 14 off.
    award({ pattern: { kind: 'cycle', onDays: 14, offDays: 14, cycleAnchor: '2027-03-01T00:00' }, zone: 'UTC', start: '2027-03-01', end: '2027-06-01' });
    expect(await active(block('14T20:00', '14T23:00'))).toBe(1);
    expect(await active(block('15T00:00', '28T00:00'))).toBe(0);
    expect(await active(block('28T00:00', '29T00:00'))).toBe(0);
    expect(await active(block('28T00:00', '29T00:01'))).toBe(1);
  });

  it('counts over every block of a job with days off, and never in between', async () => {
    // Two days on from 1 March, two off: 1 and 2, 5 and 6 March.
    const job: ScheduleInput = { pattern: { kind: 'cycle', onDays: 2, offDays: 2, cycleAnchor: '2027-03-01T00:00' }, zone: 'UTC', start: '2027-03-01', end: '2027-03-07' };
    award(block('03T08:00', '04T12:00'));
    expect(await active(job)).toBe(0);
    award(block('05T08:00', '05T12:00'));
    award(block('06T08:00', '06T12:00'));
    expect(await active(job)).toBe(1);
    award(block('05T11:00', '05T13:00'));
    expect(await active(job)).toBe(2);
  });

  it('counts neither preparation nor rest, and a flexible job until its deadline', async () => {
    award(block('10T08:00', '10T12:00', { preparationDays: 2, restHours: 11 }));
    expect(await active(block('09T08:00', '09T12:00'))).toBe(0);
    expect(await active(block('10T13:00', '10T14:00'))).toBe(0);
    award(block('20T08:00', '22T08:00', { timing: 'flexible' }));
    expect(await active(block('21T08:00', '21T09:00'))).toBe(1);
    expect(await active(block('21T08:00', '21T09:00', { timing: 'flexible' }))).toBe(1);
    expect(await active(block('22T08:00', '22T09:00'))).toBe(0);
  });

  it('counts an open-ended employment however far ahead the job is', async () => {
    award({ pattern: { kind: 'term' }, zone: 'UTC', start: '2027-03-01' }, 'company', 'employment');
    expect(await active(block('02T08:00', '02T12:00'))).toBe(1);
    expect(await active({ pattern: { kind: 'block' }, zone: 'UTC', start: '2031-03-02T08:00', end: '2031-03-02T12:00' })).toBe(1);
    expect(await active({ pattern: { kind: 'block' }, zone: 'UTC', start: '2027-02-02T08:00', end: '2027-02-02T12:00' })).toBe(0);
  });

  it('counts an open-ended employment that was moved to start earlier', async () => {
    const id = award({ pattern: { kind: 'term' }, zone: 'UTC', start: '2027-03-01' }, 'company', 'employment');
    const change = proposeChange(sql, id, 'issuer', { kind: 'moveStart', target: '2027-03-01T00:00', to: '2027-02-15T00:00' }, NOW);
    if (!change.ok) throw new Error(change.error);
    expect(answerChange(sql, id, change.seq, 'worker', true, NOW)).toMatchObject({ ok: true });
    const on = (day: string): ScheduleInput => ({ pattern: { kind: 'block' }, zone: 'UTC', start: `2027-02-${day}T08:00`, end: `2027-02-${day}T12:00` });
    expect(await active(on('20'))).toBe(1);
    expect(await active(on('14'))).toBe(0);
  });

  it('leaves no gap in an open-ended employment with a block added years ahead', async () => {
    const term: ScheduleInput = { pattern: { kind: 'term' }, zone: 'UTC', start: '2027-03-01' };
    const id = award(term, 'company', 'employment');
    const change = proposeChange(sql, id, 'issuer', { kind: 'addBlock', start: '2030-01-10T08:00', end: '2030-01-10T12:00' }, NOW);
    if (!change.ok) throw new Error(change.error);
    expect(answerChange(sql, id, change.seq, 'worker', true, NOW)).toMatchObject({ ok: true });
    award({ pattern: { kind: 'block' }, zone: 'UTC', start: '2029-03-02T08:00', end: '2029-03-02T12:00' });
    expect(await active(term)).toBe(2);
  });

  it('counts a job far ahead for an open-ended one', async () => {
    award({ pattern: { kind: 'block' }, zone: 'UTC', start: '2031-03-02T08:00', end: '2031-03-02T12:00' });
    expect(await active({ pattern: { kind: 'term' }, zone: 'UTC', start: '2027-03-01' })).toBe(1);
  });

  it('counts no offer, no entry of the worker’s own and no job that ended early', async () => {
    const same = block('10T08:00', '10T12:00');
    addOffer(sql, { schedule: same, mode: 'contractor', place: 'onsite' }, { kind: 'hirer', key: HIRER, ref: 'J-offer' }, 'asg_offer', NOW);
    addSelfEntry(sql, { schedule: same, mode: 'contractor', place: 'onsite', busy: true }, 'asg_self', NOW);
    expect(await active(same)).toBe(0);
    const id = award(same);
    expect(await active(same)).toBe(1);
    for (const state of ['cancelled', 'terminated', 'completed']) {
      sql.exec('UPDATE assignments SET state = ? WHERE id = ?', state, id);
      expect(await active(same)).toBe(0);
    }
  });

  it('counts an offer from the moment the worker accepts it', async () => {
    const same = block('10T08:00', '10T12:00');
    addOffer(sql, { schedule: same, mode: 'contractor', place: 'onsite' }, { kind: 'hirer', key: HIRER, ref: 'J-offer' }, 'asg_offer', NOW);
    expect(await active(same)).toBe(0);
    expect(acceptOffer(sql, 'asg_offer', NOW)).toMatchObject({ ok: true });
    expect(await active(same)).toBe(1);
  });

  it('follows a change both sides agreed to, and none that is only proposed', async () => {
    const id = award(block('10T08:00', '10T12:00'));
    const later = block('10T12:00', '10T13:00');
    const change = proposeChange(sql, id, 'issuer', { kind: 'moveEnd', target: '2027-03-10T08:00', to: '2027-03-10T14:00' }, NOW);
    if (!change.ok) throw new Error(change.error);
    expect(await active(later)).toBe(0);
    expect(answerChange(sql, id, change.seq, 'worker', true, NOW)).toMatchObject({ ok: true });
    expect(await active(later)).toBe(1);
  });

  it('counts one job once where two of its blocks overlap', async () => {
    const id = award(block('10T08:00', '10T12:00'));
    const change = proposeChange(sql, id, 'issuer', { kind: 'addBlock', start: '2027-03-10T10:00', end: '2027-03-10T14:00' }, NOW);
    if (!change.ok) throw new Error(change.error);
    answerChange(sql, id, change.seq, 'worker', true, NOW);
    expect(await active(block('10T09:00', '10T15:00'))).toBe(1);
  });

  it('answers a schedule that has no end as a bad one, never as room', async () => {
    expect(await roomForJob(schedule, { pattern: { kind: 'block' }, zone: 'UTC', start: '2027-03-10T08:00' })).toMatchObject({ ok: false, error: 'bad_schedule' });
  });

  it('is one count for an account, whatever the casing of its address', async () => {
    const keys = { pseudonym: 'p'.repeat(32), assignment: 'a'.repeat(32) };
    const objects = new Map<string, WorkerSchedule>();
    const of = async (account: string): Promise<WorkerSchedule> => {
      const key = await scheduleKeyOf(keys.assignment, await workPseudonym(keys.pseudonym, account));
      const held = objects.get(key);
      if (held) return held;
      const own = sqlite();
      migrateScheduleTables(own);
      objects.set(key, scheduleOn(own));
      return objects.get(key)!;
    };
    const same = block('10T08:00', '10T12:00');
    const first = await of('0xAbCd000000000000000000000000000000000001');
    await first.award({ schedule: same, mode: 'contractor', place: 'onsite' }, { kind: 'hirer', key: HIRER, ref: 'J1' }, 'asg_1', NOW);
    expect(await roomForJob(await of('0xabcd000000000000000000000000000000000001'), same)).toMatchObject({ room: false });
    expect(await roomForJob(await of('0xabcd000000000000000000000000000000000002'), same)).toMatchObject({ room: true });
  });
});
