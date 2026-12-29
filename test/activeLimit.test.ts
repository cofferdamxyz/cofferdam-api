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
import { acceptOffer, activeDuring, addOffer, addSelfEntry, answerChange, MAX_ASSIGNMENTS, MAX_COUNT_READS, migrateScheduleTables, proposeChange, recordAward, scheduleKeyOf, type ActiveCount, type PlanEffect, type ScheduleSql } from '../src/services/schedule/store.js';
import { limitOf, type JobOutcome } from '../src/services/work/activeLimit.js';
import { workPseudonym } from '../src/services/work/pseudonym.js';

const NOW = Date.UTC(2027, 2, 1, 12);
const HIRER = 'S-hirer';
const UNKNOWN = { ok: false, error: 'not_established' };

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
/** 14 days on from 1 March 2027, 14 off. */
const CYCLE: ScheduleInput = { pattern: { kind: 'cycle', onDays: 14, offDays: 14, cycleAnchor: '2027-03-01T00:00' }, zone: 'UTC', start: '2027-03-01', end: '2027-06-01' };
/** Mondays 08:00 to 12:00, March 2027: the 1st is one. */
const MONDAYS: ScheduleInput = { pattern: { kind: 'weekly', shifts: [{ weekday: 1, start: '08:00', end: '12:00' }] }, zone: 'UTC', start: '2027-03-01', end: '2027-04-01' };
const TERM: ScheduleInput = { pattern: { kind: 'term' }, zone: 'UTC', start: '2027-03-01' };

const clean = (n: number): JobOutcome[] => Array.from({ length: n }, () => ({ result: 'clean' as const, kind: 'matched' as const }));
const LOST: JobOutcome = { result: 'lost_dispute', kind: 'matched' };
const NO_SHOW: JobOutcome = { result: 'no_show', kind: 'matched' };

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

  it('never falls below one, leaves no debt, and comes back with clean jobs', () => {
    expect(limitOf([LOST, NO_SHOW, LOST])).toBe(1);
    expect(limitOf([LOST, NO_SHOW, LOST, ...clean(2)])).toBe(1);
    expect(limitOf([LOST, NO_SHOW, LOST, ...clean(3)])).toBe(2);
    expect(limitOf([...clean(12), LOST, ...clean(2)])).toBe(4);
    expect(limitOf([...clean(12), LOST, ...clean(3)])).toBe(5);
    expect(limitOf([...clean(40), LOST, NO_SHOW])).toBe(3);
  });

  it('keeps what is left of the count after a bad job', () => {
    expect(limitOf([...clean(5), LOST])).toBe(1);
    expect(limitOf([...clean(5), LOST, ...clean(1)])).toBe(2);
    expect(limitOf([...clean(3), LOST, ...clean(2)])).toBe(1);
    expect(limitOf([...clean(3), LOST, ...clean(3)])).toBe(2);
    // Two clean ones are gone with the bad job, though the limit showed no step yet.
    expect(limitOf([...clean(2), LOST, ...clean(2)])).toBe(1);
  });

  it('reads the outcomes in their order', () => {
    expect(limitOf([NO_SHOW, ...clean(3)])).toBe(2);
    expect(limitOf([...clean(3), NO_SHOW])).toBe(1);
    expect(limitOf([LOST, ...clean(15)])).toBe(5);
    expect(limitOf([...clean(15), LOST])).toBe(4);
  });

  it('is raised by matched jobs only, and lowered by any job that went wrong', () => {
    const of = (n: number, kind: unknown): JobOutcome[] => clean(n).map((o) => ({ ...o, kind: kind as JobOutcome['kind'] }));
    for (const kind of ['direct', 'other', undefined, 'Matched']) {
      expect(limitOf(of(15, kind))).toBe(1);
      expect(limitOf([...clean(2), ...of(15, kind)])).toBe(1);
      expect(limitOf([...clean(3), ...of(15, kind)])).toBe(2);
    }
    expect(limitOf([...clean(3), { ...LOST, kind: 'direct' }])).toBe(1);
    expect(limitOf([...clean(3), { ...NO_SHOW, kind: 'other' }])).toBe(1);
  });

  it('refuses a record with a result it does not know', () => {
    for (const result of ['pending', 'Clean', undefined]) {
      expect(() => limitOf([...clean(3), { result: result as JobOutcome['result'], kind: 'matched' }])).toThrow('unknown job outcome');
    }
  });

  it('counts an entry given twice as two, since none names its job', () => {
    expect(limitOf([...clean(12), NO_SHOW])).toBe(4);
    expect(limitOf([...clean(12), NO_SHOW, NO_SHOW])).toBe(3);
  });
});

describe('the jobs active during a job', () => {
  let sql: ScheduleSql;
  let made: number;
  beforeEach(() => {
    sql = sqlite();
    migrateScheduleTables(sql);
    made = 0;
  });

  type Mode = 'contractor' | 'employment';
  const award = (s: ScheduleInput, mode: Mode = 'contractor', kind: 'hirer' | 'company' = 'hirer'): string => {
    const id = `asg_${++made}`;
    expect(recordAward(sql, { schedule: s, mode, place: 'onsite' }, { kind, key: HIRER, ref: `J${made}` }, id, NOW)).toMatchObject({ ok: true, id, written: true });
    return id;
  };
  const offer = (s: ScheduleInput, mode: Mode = 'contractor', ref: string | undefined = `J${made + 1}`): string => {
    const id = `asg_${++made}`;
    expect(addOffer(sql, { schedule: s, mode, place: 'onsite' }, { kind: 'hirer', key: HIRER, ...(ref ? { ref } : {}) }, id, NOW)).toEqual({ ok: true, id });
    return id;
  };
  /** The count for a job offered with this schedule; the offer itself never counts. */
  const asked = (s: ScheduleInput, mode: Mode = 'contractor'): ActiveCount => activeDuring(sql, offer(s, mode));
  const agree = (id: string, effect: PlanEffect): void => {
    const change = proposeChange(sql, id, 'issuer', effect, NOW);
    if (!change.ok) throw new Error(change.error);
    expect(answerChange(sql, id, change.seq, 'worker', true, NOW)).toMatchObject({ ok: true });
  };
  const count = (active: number): ActiveCount => ({ ok: true, active });

  it('leaves a new worker no place for a second active job, and one after three clean ones', () => {
    const room = (record: JobOutcome[]): boolean => {
      const held = asked(block('10T10:00', '10T14:00'));
      if (!held.ok) throw new Error(held.error);
      return held.active < limitOf(record);
    };
    expect(room([])).toBe(true);
    award(block('10T08:00', '10T12:00'));
    expect(room([])).toBe(false);
    expect(room(clean(2))).toBe(false);
    expect(room(clean(3))).toBe(true);
    expect(room([...clean(3), LOST])).toBe(false);
    award(block('10T09:00', '10T13:00'));
    expect(room(clean(5))).toBe(false);
    expect(room(clean(6))).toBe(true);
  });

  it('counts a job from its first moment and not at its last', () => {
    award(block('10T08:00', '10T12:00'));
    expect(asked(block('10T07:00', '10T08:00'))).toEqual(count(0));
    expect(asked(block('10T07:00', '10T08:01'))).toEqual(count(1));
    expect(asked(block('10T08:00', '10T08:01'))).toEqual(count(1));
    expect(asked(block('10T11:59', '10T12:00'))).toEqual(count(1));
    expect(asked(block('10T12:00', '10T13:00'))).toEqual(count(0));
  });

  it('counts the most at one moment, not all that fall inside a long job', () => {
    award(block('10T08:00', '10T12:00'));
    award(block('10T12:00', '10T16:00'));
    award(block('12T08:00', '12T12:00'));
    expect(asked(block('09T00:00', '20T00:00'))).toEqual(count(1));
    award(block('10T11:00', '10T13:00'));
    expect(asked(block('09T00:00', '20T00:00'))).toEqual(count(2));
  });

  it('counts over every block of a job and never in between', () => {
    // 1 March, and 5 to 6 March added.
    const id = offer(block('01T00:00', '02T00:00'));
    agree(id, { kind: 'addBlock', start: '2027-03-05T00:00', end: '2027-03-07T00:00' });
    award(block('03T08:00', '04T12:00'));
    expect(activeDuring(sql, id)).toEqual(count(0));
    award(block('05T08:00', '05T12:00'));
    award(block('06T08:00', '06T12:00'));
    expect(activeDuring(sql, id)).toEqual(count(1));
    award(block('05T11:00', '05T13:00'));
    expect(activeDuring(sql, id)).toEqual(count(2));
  });

  it('counts neither preparation nor rest, and a job without an exact time during its block', () => {
    award(block('10T08:00', '10T12:00', { preparationDays: 2, restHours: 11 }));
    expect(asked(block('09T08:00', '09T12:00'))).toEqual(count(0));
    expect(asked(block('10T13:00', '10T14:00'))).toEqual(count(0));
    award(block('20T08:00', '22T08:00', { timing: 'flexible' }));
    expect(asked(block('21T08:00', '21T09:00'))).toEqual(count(1));
    expect(asked(block('21T08:00', '21T09:00', { timing: 'flexible' }))).toEqual(count(1));
    expect(asked(block('22T08:00', '22T09:00'))).toEqual(count(0));
  });

  it('counts no open offer and no entry of the worker’s own', () => {
    const same = block('10T08:00', '10T12:00');
    offer(same);
    addSelfEntry(sql, { schedule: same, mode: 'contractor', place: 'onsite', busy: true }, 'asg_self', NOW);
    expect(asked(same)).toEqual(count(0));
  });

  it('counts the stored states accepted and active, and none that the schedule marks as ended', () => {
    const same = block('10T08:00', '10T12:00');
    const id = award(same);
    for (const [state, active] of [['accepted', 1], ['active', 1], ['completed', 0], ['terminated', 0], ['cancelled', 0], ['declined', 0], ['withdrawn', 0], ['expired', 0]] as const) {
      sql.exec('UPDATE assignments SET state = ? WHERE id = ?', state, id);
      expect(asked(same), state).toEqual(count(active));
    }
  });

  it('counts an offer from the moment the worker accepts it', () => {
    const same = block('10T08:00', '10T12:00');
    const id = offer(same);
    expect(asked(same)).toEqual(count(0));
    expect(acceptOffer(sql, id, NOW)).toMatchObject({ ok: true });
    expect(asked(same)).toEqual(count(1));
  });

  it('follows the agreed changes of a job it counts, and none that is only proposed', () => {
    const id = award(block('10T08:00', '10T12:00'));
    const later = block('10T12:00', '10T13:00');
    const change = proposeChange(sql, id, 'issuer', { kind: 'moveEnd', target: '2027-03-10T08:00', to: '2027-03-10T14:00' }, NOW);
    if (!change.ok) throw new Error(change.error);
    expect(asked(later)).toEqual(count(0));
    expect(answerChange(sql, id, change.seq, 'worker', true, NOW)).toMatchObject({ ok: true });
    expect(asked(later)).toEqual(count(1));
    agree(id, { kind: 'cancelBlock', target: '2027-03-10T08:00' });
    expect(asked(later)).toEqual(count(0));
  });

  it('follows the agreed changes of the job asked for', () => {
    award(block('10T12:00', '10T14:00', { timing: 'flexible' }));
    const id = offer(block('10T08:00', '10T10:00'));
    expect(activeDuring(sql, id)).toEqual(count(0));
    agree(id, { kind: 'moveEnd', target: '2027-03-10T08:00', to: '2027-03-10T13:00' });
    expect(activeDuring(sql, id)).toEqual(count(1));
  });

  it('never counts the job asked for, once accepted either', () => {
    const id = offer(block('10T08:00', '10T12:00'));
    expect(activeDuring(sql, id)).toEqual(count(0));
    expect(acceptOffer(sql, id, NOW)).toMatchObject({ ok: true });
    expect(activeDuring(sql, id)).toEqual(count(0));
    award(block('10T11:00', '10T13:00'));
    expect(activeDuring(sql, id)).toEqual(count(1));
  });

  it('counts one job once where two of its blocks overlap or touch', () => {
    const id = award(block('10T08:00', '10T12:00'));
    agree(id, { kind: 'addBlock', start: '2027-03-10T10:00', end: '2027-03-10T14:00' });
    agree(id, { kind: 'addBlock', start: '2027-03-10T14:00', end: '2027-03-10T16:00' });
    expect(asked(block('10T09:00', '10T15:00'))).toEqual(count(1));
  });

  describe('gives no number where the schedule cannot know', () => {
    const DAY = block('08T09:00', '08T10:00'); // a Monday, in the cycle's days on

    it('for a cycle, only where the two meet', () => {
      award(CYCLE);
      expect(asked(DAY)).toEqual(UNKNOWN);
      expect(asked(block('14T23:00', '15T01:00'))).toEqual(UNKNOWN);
      // The days off, up to the first moment of the next days on.
      expect(asked(block('15T00:00', '29T00:00'))).toEqual(count(0));
      expect(asked(block('28T00:00', '29T00:01'))).toEqual(UNKNOWN);
    });

    it('for a weekly pattern, only at its shifts', () => {
      award(MONDAYS);
      expect(asked(DAY)).toEqual(UNKNOWN);
      expect(asked(block('08T12:00', '15T08:00'))).toEqual(count(0));
    });

    it('for a term with an end, until that end', () => {
      award({ ...TERM, end: '2027-03-20' }, 'employment', 'company');
      expect(asked(DAY)).toEqual(UNKNOWN);
      expect(asked(block('20T00:00', '20T08:00'))).toEqual(count(0));
    });

    it('for a term without one, from its start and however far ahead', () => {
      award(TERM, 'employment', 'company');
      expect(asked(DAY)).toEqual(UNKNOWN);
      expect(asked({ pattern: { kind: 'block' }, zone: 'UTC', start: '2031-03-02T08:00', end: '2031-03-02T12:00' })).toEqual(UNKNOWN);
      expect(asked({ pattern: { kind: 'block' }, zone: 'UTC', start: '2027-02-02T08:00', end: '2027-02-02T12:00' })).toEqual(count(0));
    });

    it('for a term moved to start earlier, from its new start', () => {
      const id = award(TERM, 'employment', 'company');
      agree(id, { kind: 'moveStart', target: '2027-03-01T00:00', to: '2027-02-15T00:00' });
      expect(asked({ pattern: { kind: 'block' }, zone: 'UTC', start: '2027-02-20T08:00', end: '2027-02-20T12:00' })).toEqual(UNKNOWN);
      expect(asked({ pattern: { kind: 'block' }, zone: 'UTC', start: '2027-02-14T08:00', end: '2027-02-14T12:00' })).toEqual(count(0));
    });

    it('for a term without an end that was moved, as far as the store lets it move', () => {
      const at = (start: string, end: string): ScheduleInput => ({ pattern: { kind: 'block' }, zone: 'UTC', start, end });
      // The store takes a start up to 366 days past 1970, so this one moves five years.
      const id = award({ ...TERM, start: '1960-01-01' }, 'employment', 'company');
      agree(id, { kind: 'moveStart', target: '1960-01-01T00:00', to: '1965-01-01T00:00' });
      expect(asked(at('1959-06-01T08:00', '1959-06-01T12:00'))).toEqual(count(0));
      expect(asked(at('1964-12-31T08:00', '1965-01-01T00:00'))).toEqual(count(0));
      expect(asked(at('1965-01-01T00:00', '1965-01-01T01:00'))).toEqual(UNKNOWN);
      expect(asked(DAY)).toEqual(UNKNOWN);
      // An end agreed before 1970 is an end, and the time up to it is not dropped.
      agree(id, { kind: 'moveEnd', target: '1960-01-01T00:00', to: '1967-01-01T00:00' });
      expect(asked(at('1966-12-31T23:00', '1967-01-01T00:00'))).toEqual(UNKNOWN);
      expect(asked(at('1967-01-01T00:00', '1967-01-01T01:00'))).toEqual(count(0));
      expect(asked(DAY)).toEqual(count(0));
      // An agreed end is one on every date, 366 days after the start too.
      const year = award(TERM, 'employment', 'company');
      agree(year, { kind: 'moveEnd', target: '2027-03-01T00:00', to: '2028-03-01T00:00' });
      expect(asked(at('2028-02-29T23:00', '2028-03-01T00:00'))).toEqual(UNKNOWN);
      expect(asked(at('2028-03-01T00:00', '2028-03-01T01:00'))).toEqual(count(0));
    });

    it('for a term without an end that starts after 2200, or is asked about in the last year there is', () => {
      const id = award({ ...TERM, start: '2201-01-01' }, 'employment', 'company');
      expect(asked({ pattern: { kind: 'block' }, zone: 'UTC', start: '2200-12-31T08:00', end: '2201-01-01T00:00' })).toEqual(count(0));
      expect(asked({ pattern: { kind: 'block' }, zone: 'UTC', start: '2210-01-01T08:00', end: '2210-01-01T12:00' })).toEqual(UNKNOWN);
      sql.exec(`UPDATE assignments SET state = 'completed' WHERE id = ?`, id);
      // It runs on past the last minute of its own zone, and may start in it: noon on that day in UTC is the day after in Kiritimati.
      const east = award({ ...TERM, zone: 'Pacific/Kiritimati' }, 'employment', 'company');
      expect(asked({ pattern: { kind: 'block' }, zone: 'UTC', start: '9999-12-31T12:00', end: '9999-12-31T13:00' })).toEqual(UNKNOWN);
      sql.exec(`UPDATE assignments SET state = 'completed' WHERE id = ?`, east);
      const last = award({ ...TERM, start: '9999-12-31T23:59' }, 'employment', 'company');
      expect(asked(DAY)).toEqual(count(0));
      expect(asked({ pattern: { kind: 'block' }, zone: 'Etc/GMT+12', start: '9999-12-31T12:00', end: '9999-12-31T13:00' })).toEqual(UNKNOWN);
      sql.exec(`UPDATE assignments SET state = 'completed' WHERE id = ?`, last);
      // An added block of such a term keeps its own end.
      const other = award({ ...TERM, start: '2027-06-01' }, 'employment', 'company');
      agree(other, { kind: 'addBlock', start: '2027-03-08T08:00', end: '2027-03-08T09:30' });
      expect(asked(DAY)).toEqual(UNKNOWN);
      expect(asked(block('08T09:30', '08T10:00'))).toEqual(count(0));
    });

    it('for a single block in employment, and for one with no job behind it', () => {
      const id = award(DAY, 'employment', 'company');
      expect(asked(DAY)).toEqual(UNKNOWN);
      sql.exec(`UPDATE assignments SET state = 'completed' WHERE id = ?`, id);
      expect(asked(DAY)).toEqual(count(0));
      const bare = offer(DAY, 'contractor', '');
      expect(acceptOffer(sql, bare, NOW)).toMatchObject({ ok: true });
      expect(asked(DAY)).toEqual(UNKNOWN);
    });

    it('when the job asked for is such a contract and meets another', () => {
      expect(asked(CYCLE)).toEqual(count(0));
      expect(asked(TERM, 'employment')).toEqual(count(0));
      award(DAY);
      expect(asked(CYCLE)).toEqual(UNKNOWN);
      expect(asked(MONDAYS)).toEqual(UNKNOWN);
      expect(asked(TERM, 'employment')).toEqual(UNKNOWN);
      expect(asked({ ...CYCLE, start: '2027-03-15' })).toEqual(count(0));
    });

    it('when a log, a schedule or the table cannot be read', () => {
      const id = award(DAY);
      const at = offer(DAY);
      const failing: ScheduleSql = {
        exec(query, ...bindings) {
          if (query.includes('FROM log') && bindings[0] === id) throw new Error('unreadable');
          return sql.exec(query, ...bindings);
        },
      };
      expect(activeDuring(sql, at)).toEqual(count(1));
      expect(activeDuring(failing, at)).toEqual(UNKNOWN);
      sql.exec('UPDATE assignments SET schedule = ? WHERE id = ?', '{"pattern":{"kind":"block"},"zone":"UTC","start":"2027-03-08T09:00"}', id);
      expect(activeDuring(sql, at)).toEqual(UNKNOWN);
      sql.exec('UPDATE assignments SET schedule = ? WHERE id = ?', 'not json', id);
      expect(activeDuring(sql, at)).toEqual(UNKNOWN);
      sql.exec('DROP TABLE assignments');
      expect(activeDuring(sql, at)).toEqual(UNKNOWN);
    });

    it('when a pattern is of no known kind, or a plan has lost its effect', () => {
      const id = award(DAY);
      const at = offer(DAY);
      agree(id, { kind: 'moveEnd', target: '2027-03-08T09:00', to: '2027-03-08T11:00' });
      expect(activeDuring(sql, at)).toEqual(count(1));
      sql.exec(`UPDATE log SET effect = NULL WHERE assignment_id = ? AND kind = 'moveEnd'`, id);
      expect(activeDuring(sql, at)).toEqual(UNKNOWN);
      sql.exec('DELETE FROM log WHERE assignment_id = ?', id);
      expect(activeDuring(sql, at)).toEqual(count(1));
      sql.exec('UPDATE assignments SET schedule = ? WHERE id = ?', '{"pattern":{"kind":"blok"},"zone":"UTC","start":"2027-03-08T09:00","end":"2027-03-08T10:00"}', id);
      expect(activeDuring(sql, at)).toEqual(UNKNOWN);
    });

    it('when the job asked for lasts no moment: an hour the clocks skip', () => {
      // Berlin, 28 March 2027: 02:00 becomes 03:00.
      const berlin = (from: string, to: string): ScheduleInput => ({ pattern: { kind: 'block' }, zone: 'Europe/Berlin', start: `2027-03-28T${from}`, end: `2027-03-28T${to}` });
      expect(asked(berlin('02:10', '02:20'))).toEqual(UNKNOWN);
      expect(asked(berlin('02:10', '03:20'))).toEqual(count(0));
      // A counted row with no moment takes no place and stops nothing.
      award(berlin('02:10', '02:20'));
      expect(asked(berlin('01:00', '04:00'))).toEqual(count(0));
    });

    it('when the job asked for has no block', () => {
      const id = offer(DAY);
      agree(id, { kind: 'cancelBlock', target: '2027-03-08T09:00' });
      expect(activeDuring(sql, id)).toEqual(UNKNOWN);
    });

    it('past the most Assignments it reads', () => {
      const s = JSON.stringify(DAY);
      const fill = (from: number, to: number): void => {
        for (let i = from; i <= to; i++) {
          sql.exec(`INSERT INTO assignments (id, issuer, issuer_key, schedule, mode, place, busy, state, base_hash, created_at, updated_at, job_ref) VALUES (?, 'hirer', 'S-h', ?, 'contractor', 'onsite', 0, 'accepted', '0x', 0, 0, ?)`, `asg_f${i}`, s, `Jf${i}`);
        }
      };
      const id = offer(DAY);
      expect(MAX_ASSIGNMENTS).toBe(500);
      fill(1, 500);
      expect(activeDuring(sql, id)).toEqual(count(500));
      fill(501, 501);
      expect(activeDuring(sql, id)).toEqual(UNKNOWN);
    });

    it('past the most it reads for the job alone', () => {
      const daily = (end: string): ScheduleInput => ({ pattern: { kind: 'cycle', onDays: 1, offDays: 0, cycleAnchor: '2030-01-01T00:00' }, zone: 'UTC', start: '2030-01-01', end });
      // 1 January 2030 to 10 September 2043 is 5,000 days, one block each.
      const id = offer(daily('2043-09-10'));
      expect(activeDuring(sql, id)).toEqual(count(0));
      expect(proposeChange(sql, id, 'issuer', { kind: 'cancelBlock', target: '2030-01-01T00:00' }, NOW)).toMatchObject({ ok: true });
      expect(activeDuring(sql, id)).toEqual(UNKNOWN);
    });

    it('past the most it reads in years far ahead or long gone', () => {
      const id = offer(DAY);
      // 5,000 days from 1 January 2201, as many from 1 January 1900: each more than the job's own block leaves room for.
      const far = award({ pattern: { kind: 'cycle', onDays: 1, offDays: 0, cycleAnchor: '2201-01-01T00:00' }, zone: 'UTC', start: '2201-01-01', end: '2214-09-10' });
      expect(activeDuring(sql, id)).toEqual(UNKNOWN);
      sql.exec(`UPDATE assignments SET state = 'completed' WHERE id = ?`, far);
      expect(activeDuring(sql, id)).toEqual(count(0));
      award({ pattern: { kind: 'cycle', onDays: 1, offDays: 0, cycleAnchor: '1900-01-01T00:00' }, zone: 'UTC', start: '1900-01-01', end: '1913-09-10' });
      expect(activeDuring(sql, id)).toEqual(UNKNOWN);
    });

    it('past the most log entries and blocks it reads', () => {
      expect(MAX_COUNT_READS).toBe(5000);
      // One block a day: 4,997 days, then the job's own block and the added row's one make 4,999.
      const days = (n: number): ScheduleInput => ({ pattern: { kind: 'cycle', onDays: 1, offDays: 0, cycleAnchor: '2030-01-01T00:00' }, zone: 'UTC', start: '2030-01-01', end: new Date(Date.UTC(2030, 0, 1 + n)).toISOString().slice(0, 10) });
      const id = offer(DAY);
      award(days(4997));
      award(DAY);
      expect(activeDuring(sql, id)).toEqual(count(1));
      const other = award(block('09T09:00', '09T10:00'));
      expect(activeDuring(sql, id)).toEqual(count(1));
      // 5,000 so far; one log entry is one more.
      expect(proposeChange(sql, other, 'issuer', { kind: 'moveEnd', target: '2027-03-09T09:00', to: '2027-03-09T11:00' }, NOW)).toMatchObject({ ok: true });
      expect(activeDuring(sql, id)).toEqual(UNKNOWN);
    });
  });

  it('drops no time outside the years the schedule reasons about', () => {
    const at = (start: string, end: string): ScheduleInput => ({ pattern: { kind: 'block' }, zone: 'UTC', start, end });
    award(at('2200-01-01T01:00', '2200-01-01T02:00'));
    award(at('1969-12-31T21:00', '1969-12-31T22:00'));
    expect(asked(at('2199-12-31T23:00', '2200-01-01T03:00'))).toEqual(count(1));
    expect(asked(at('1969-12-31T20:00', '1970-01-01T03:00'))).toEqual(count(1));
    expect(asked(at('2200-01-01T02:00', '2200-01-01T03:00'))).toEqual(count(0));
  });

  it('counts by the rows: all the blocks a single job holds, an added one included', () => {
    const id = award(block('01T00:00', '02T00:00'));
    agree(id, { kind: 'addBlock', start: '2027-06-01T08:00', end: '2027-06-01T12:00' });
    expect(asked({ pattern: { kind: 'block' }, zone: 'UTC', start: '2027-06-01T09:00', end: '2027-06-01T10:00' })).toEqual(count(1));
    award({ pattern: { kind: 'block' }, zone: 'UTC', start: '2027-07-01', end: '2027-10-01' });
    expect(asked({ pattern: { kind: 'block' }, zone: 'UTC', start: '2027-09-15T10:00', end: '2027-09-15T12:00' })).toEqual(count(1));
  });

  it('answers for a live job of an issuer only', () => {
    const NOT_FOUND = { ok: false, error: 'not_found' };
    expect(activeDuring(sql, 'asg_none')).toEqual(NOT_FOUND);
    addSelfEntry(sql, { schedule: block('10T08:00', '10T12:00'), mode: 'contractor', place: 'onsite' }, 'asg_self', NOW);
    expect(activeDuring(sql, 'asg_self')).toEqual(NOT_FOUND);
    const id = offer(block('10T08:00', '10T12:00'));
    sql.exec(`UPDATE assignments SET state = 'declined' WHERE id = ?`, id);
    expect(activeDuring(sql, id)).toEqual(NOT_FOUND);
  });

  it('is one schedule for an account, whatever the casing of its address', async () => {
    const of = async (account: string): Promise<string> => scheduleKeyOf('a'.repeat(32), await workPseudonym('p'.repeat(32), account));
    const first = await of('0xAbCd000000000000000000000000000000000001');
    expect(await of('0xabcd000000000000000000000000000000000001')).toBe(first);
    expect(await of('0xabcd000000000000000000000000000000000002')).not.toBe(first);
  });
});
