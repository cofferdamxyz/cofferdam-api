// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The worker's schedule object's SQL on node:sqlite (workspace docs/product/assignments.md §2.4, §2.5, §3; decision
 * 0133): offers hold no time, an accept is refused on a clash with firm time, the override log is a chain of hashes,
 * proposals take effect only when the other side accepts, and a plan never creates a clash.
 */

import 'temporal-polyfill/global';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  acceptOffer,
  addOffer,
  addSelfEntry,
  answerChange,
  canonical,
  declineOffer,
  detailHashOf,
  listSchedule,
  logOf,
  MAX_ASSIGNMENTS,
  migrateScheduleTables,
  newAssignmentId,
  offerRefOf,
  proposeChange,
  recordAward,
  scheduleKeyOf,
  verifyLog,
  type AssignmentDraft,
  type ScheduleSql,
} from '../src/services/schedule/store.js';

function sqlite(): { sql: ScheduleSql; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    sql: {
      exec(query, ...bindings) {
        const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      },
    },
  };
}

const NOW = Date.UTC(2026, 11, 14, 12);
const HIRER = { kind: 'hirer' as const, key: 'S-hirer' };
const WEEK = { from: Date.UTC(2026, 11, 14), to: Date.UTC(2026, 11, 21) };

/** A shift on one day in São Paulo. */
const shift = (day: string, from = '07:00', to = '19:00', extra: Partial<AssignmentDraft['schedule']> = {}): AssignmentDraft => ({
  schedule: { pattern: { kind: 'block' }, zone: 'America/Sao_Paulo', start: `${day}T${from}`, end: `${day}T${to}`, ...extra },
  mode: 'contractor',
  place: 'onsite',
});

describe('the schedule SQL, on node:sqlite', () => {
  let sql: ScheduleSql;
  let db: DatabaseSync;
  beforeEach(() => {
    ({ sql, db } = sqlite());
    migrateScheduleTables(sql);
    migrateScheduleTables(sql);
  });

  it('mints asg_ ids of 128 bits', () => {
    const id = newAssignmentId();
    expect(id).toMatch(/^asg_[A-Za-z0-9_-]{22}$/);
    expect(newAssignmentId()).not.toBe(id);
  });

  it('lets overlapping offers stand, commits at the accept and refuses a second accept that clashes', () => {
    expect(addOffer(sql, shift('2026-12-19'), HIRER, 'asg_a', NOW)).toEqual({ ok: true, id: 'asg_a' });
    expect(addOffer(sql, shift('2026-12-19', '10:00', '14:00'), HIRER, 'asg_b', NOW)).toEqual({ ok: true, id: 'asg_b' });
    expect(acceptOffer(sql, 'asg_a', NOW)).toMatchObject({ ok: true, state: 'accepted' });
    const refused = acceptOffer(sql, 'asg_b', NOW);
    expect(refused).toMatchObject({ ok: false, error: 'schedule_clash' });
    expect(refused.ok ? [] : refused.clashes).toEqual([{ assignment: 'asg_a', start: Date.UTC(2026, 11, 19, 13), end: Date.UTC(2026, 11, 19, 17) }]);
    // The refused offer is still an offer; declining frees nothing because it held nothing.
    expect(declineOffer(sql, 'asg_b', NOW)).toMatchObject({ ok: true, state: 'declined' });
    expect(acceptOffer(sql, 'asg_b', NOW)).toMatchObject({ ok: false, error: 'not_offered' });
    expect(acceptOffer(sql, 'asg_none', NOW)).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('counts rest hours and preparation days as committed, and lets touching blocks pass', () => {
    addOffer(sql, shift('2026-12-19', '07:00', '19:00', { restHours: 11 }), HIRER, 'asg_a', NOW);
    acceptOffer(sql, 'asg_a', NOW);
    // Starts 19:00, the instant the first ends: touching, but inside its 11 hours of rest.
    addOffer(sql, shift('2026-12-19', '19:00', '23:00'), HIRER, 'asg_b', NOW);
    expect(acceptOffer(sql, 'asg_b', NOW)).toMatchObject({ ok: false, error: 'schedule_clash' });
    // After the rest it fits.
    addOffer(sql, shift('2026-12-20', '06:00', '10:00'), HIRER, 'asg_c', NOW);
    expect(acceptOffer(sql, 'asg_c', NOW)).toMatchObject({ ok: true });
    // Two days of preparation before 2026-12-22 reach back to 2026-12-20 00:00 local: a clash with asg_c.
    addOffer(sql, shift('2026-12-22', '07:00', '19:00', { preparationDays: 2 }), HIRER, 'asg_d', NOW);
    expect(acceptOffer(sql, 'asg_d', NOW)).toMatchObject({ ok: false, error: 'schedule_clash' });
  });

  it('commits a self entry only when busy, and warns about a private one', () => {
    addOffer(sql, shift('2026-12-19'), HIRER, 'asg_a', NOW);
    acceptOffer(sql, 'asg_a', NOW);
    expect(addSelfEntry(sql, { ...shift('2026-12-19', '12:00', '13:00'), busy: true }, 'asg_s1', NOW)).toMatchObject({ ok: false, error: 'schedule_clash' });
    const priv = addSelfEntry(sql, shift('2026-12-19', '12:00', '13:00'), 'asg_s2', NOW);
    expect(priv).toMatchObject({ ok: true, id: 'asg_s2' });
    expect(priv.ok && priv.warnings).toHaveLength(1);
    // A busy entry elsewhere blocks a later offer's accept.
    expect(addSelfEntry(sql, { ...shift('2026-12-20'), busy: true }, 'asg_s3', NOW)).toMatchObject({ ok: true });
    addOffer(sql, shift('2026-12-20', '08:00', '09:00'), HIRER, 'asg_b', NOW);
    expect(acceptOffer(sql, 'asg_b', NOW)).toMatchObject({ ok: false, error: 'schedule_clash', clashes: [{ assignment: 'asg_s3' }] });
  });

  it('lists blocks for a window with the state the clock reads, leaving declined offers out', () => {
    addOffer(sql, shift('2026-12-14', '07:00', '19:00'), HIRER, 'asg_now', NOW);
    acceptOffer(sql, 'asg_now', NOW);
    addOffer(sql, shift('2026-12-16'), HIRER, 'asg_off', NOW);
    addOffer(sql, shift('2026-12-17'), HIRER, 'asg_no', NOW);
    declineOffer(sql, 'asg_no', NOW);
    addOffer(sql, shift('2027-01-10'), HIRER, 'asg_later', NOW);
    const list = listSchedule(sql, WEEK, NOW);
    expect(list.map((a) => [a.id, a.state, a.blocks.length])).toEqual([
      ['asg_now', 'active', 1],
      ['asg_off', 'offered', 1],
      ['asg_later', 'offered', 0],
    ]);
    expect(list[0]!.blocks[0]).toMatchObject({ localStart: '2026-12-14T07:00', localEnd: '2026-12-14T19:00', day: '2026-12-14', start: Date.UTC(2026, 11, 14, 10) });
    expect(JSON.stringify(list)).not.toContain('S-hirer');
  });

  it('keeps the sealed detail opaque with its SHA-256', () => {
    const detail = btoa('sealed bytes the plane never opens');
    addOffer(sql, { ...shift('2026-12-16'), detail }, HIRER, 'asg_d', NOW);
    const [view] = listSchedule(sql, WEEK, NOW);
    expect(view).toMatchObject({ detail, detailHash: detailHashOf(detail) });
    expect(view!.detailHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(detailHashOf('not base64!')).toBeNull();
  });

  it('applies a worker proposal on an issuer Assignment only once the issuer accepts, and chains every entry', () => {
    addOffer(sql, shift('2026-12-16'), HIRER, 'asg_a', NOW);
    acceptOffer(sql, 'asg_a', NOW);
    const p = proposeChange(sql, 'asg_a', 'worker', { kind: 'moveStart', target: '2026-12-16T07:00', to: '2026-12-16T09:00' }, NOW);
    expect(p).toMatchObject({ ok: true, seq: 1, pending: true });
    let [view] = listSchedule(sql, WEEK, NOW);
    expect(view!.blocks[0]!.localStart).toBe('2026-12-16T07:00');
    expect(view!.pending).toMatchObject([{ seq: 1, kind: 'moveStart', side: 'worker' }]);
    expect(answerChange(sql, 'asg_a', 1, 'worker', true, NOW)).toMatchObject({ ok: false, error: 'own_entry' });
    expect(answerChange(sql, 'asg_a', 1, 'issuer', true, NOW + 1)).toMatchObject({ ok: true, seq: 2 });
    [view] = listSchedule(sql, WEEK, NOW);
    expect(view!.blocks[0]).toMatchObject({ localStart: '2026-12-16T09:00', moved: true });
    expect(view!.pending).toEqual([]);
    expect(answerChange(sql, 'asg_a', 1, 'issuer', true, NOW)).toMatchObject({ ok: false, error: 'not_pending' });
    const log = logOf(sql, 'asg_a');
    expect(log.map((e) => [e.seq, e.kind, e.side])).toEqual([
      [1, 'moveStart', 'worker'],
      [2, 'accept', 'issuer'],
    ]);
    expect(log[1]!.prev).toBe(log[0]!.hash);
    expect(view!.head).toBe(log[1]!.hash);
    expect(verifyLog(sql, 'asg_a')).toBe(true);
    // Tampering with an entry breaks the chain.
    db.prepare(`UPDATE log SET effect = ? WHERE assignment_id = 'asg_a' AND seq = 1`).run(JSON.stringify({ kind: 'moveStart', target: '2026-12-16T07:00', to: '2026-12-16T05:00' }));
    expect(verifyLog(sql, 'asg_a')).toBe(false);
  });

  it('refuses a plan that would create a clash (§3.2 rule 4), and one naming no block', () => {
    addOffer(sql, shift('2026-12-16', '07:00', '12:00'), HIRER, 'asg_a', NOW);
    acceptOffer(sql, 'asg_a', NOW);
    addOffer(sql, shift('2026-12-16', '13:00', '18:00'), HIRER, 'asg_b', NOW);
    acceptOffer(sql, 'asg_b', NOW);
    proposeChange(sql, 'asg_b', 'issuer', { kind: 'moveStart', target: '2026-12-16T13:00', to: '2026-12-16T11:00' }, NOW);
    expect(answerChange(sql, 'asg_b', 1, 'worker', true, NOW)).toMatchObject({ ok: false, error: 'schedule_clash', clashes: [{ assignment: 'asg_a' }] });
    expect(answerChange(sql, 'asg_b', 1, 'worker', false, NOW)).toMatchObject({ ok: true });
    expect(proposeChange(sql, 'asg_b', 'worker', { kind: 'cancelBlock', target: '2026-12-01T00:00' }, NOW)).toMatchObject({ ok: false, error: 'bad_schedule' });
    // A worker's own busy entry changes at once and is checked at once.
    addSelfEntry(sql, { ...shift('2026-12-17'), busy: true }, 'asg_s', NOW);
    expect(proposeChange(sql, 'asg_s', 'worker', { kind: 'moveStart', target: '2026-12-17T07:00', to: '2026-12-17T08:00' }, NOW)).toMatchObject({ ok: true, pending: false });
    expect(proposeChange(sql, 'asg_s', 'worker', { kind: 'addBlock', start: '2026-12-16T10:00', end: '2026-12-16T11:00' }, NOW)).toMatchObject({ ok: false, error: 'schedule_clash' });
  });

  it('expands an exclusive cycle over its whole term, so an offer in its off days clashes', () => {
    // 28 on, 28 off, exclusive employment: the whole term is committed, off days included.
    const cycle: AssignmentDraft = {
      schedule: {
        pattern: { kind: 'cycle', onDays: 28, offDays: 28, cycleAnchor: '2027-01-04T06:00' },
        zone: 'America/Sao_Paulo',
        start: '2027-01-04T06:00',
        end: '2027-12-31',
        exclusive: true,
      },
      mode: 'employment',
      place: 'onsite',
    };
    addOffer(sql, cycle, HIRER, 'asg_cycle', NOW);
    expect(acceptOffer(sql, 'asg_cycle', NOW)).toMatchObject({ ok: true });
    // Off days 1 to 3 of the first off period (the on block ends 2027-02-01T06:00).
    addOffer(sql, shift('2027-02-01', '06:00', '06:00', { end: '2027-02-04T06:00' }), HIRER, 'asg_off', NOW);
    expect(acceptOffer(sql, 'asg_off', NOW)).toMatchObject({ ok: false, error: 'schedule_clash', clashes: [{ assignment: 'asg_cycle' }] });
  });

  it('keeps a rolling term open past a year: never completed on the clock, and clashing a year and more ahead', () => {
    const term: AssignmentDraft = { schedule: { pattern: { kind: 'term' }, zone: 'America/Sao_Paulo', start: '2026-12-15' }, mode: 'employment', place: 'remote' };
    addOffer(sql, term, HIRER, 'asg_term', NOW);
    expect(acceptOffer(sql, 'asg_term', NOW)).toMatchObject({ ok: true });
    const later = NOW + 400 * 86_400_000;
    const [view] = listSchedule(sql, { from: later, to: later + 86_400_000 }, later);
    expect(view).toMatchObject({ id: 'asg_term', state: 'active' });
    expect(view!.blocks).toHaveLength(1);
    // Two years in, the term still holds the worker's time.
    addOffer(sql, shift('2028-12-20'), HIRER, 'asg_far', NOW);
    expect(acceptOffer(sql, 'asg_far', NOW)).toMatchObject({ ok: false, error: 'schedule_clash', clashes: [{ assignment: 'asg_term' }] });
    expect(addSelfEntry(sql, { ...shift('2029-03-01'), busy: true }, 'asg_self', NOW)).toMatchObject({ ok: false, error: 'schedule_clash' });
    // A term shortened to an end completes once it is past.
    proposeChange(sql, 'asg_term', 'issuer', { kind: 'shortenTerm', to: '2027-06-01' }, NOW);
    answerChange(sql, 'asg_term', 1, 'worker', true, NOW);
    expect(listSchedule(sql, { from: later, to: later + 86_400_000 }, later)[0]).toMatchObject({ id: 'asg_term', state: 'completed' });
  });

  it('answers a repeat offer for the same job with the live Assignment, and replaces a declined one', () => {
    const job = { ...HIRER, ref: 'Jjob-1' };
    expect(addOffer(sql, shift('2026-12-19'), job, 'asg_a', NOW)).toEqual({ ok: true, id: 'asg_a' });
    expect(addOffer(sql, shift('2026-12-20'), job, 'asg_b', NOW)).toEqual({ ok: true, id: 'asg_a' });
    // Another hirer's job with the same reference is its own.
    expect(addOffer(sql, shift('2026-12-19'), { kind: 'hirer', key: 'S-other', ref: 'Jjob-1' }, 'asg_c', NOW)).toEqual({ ok: true, id: 'asg_c' });
    acceptOffer(sql, 'asg_a', NOW);
    expect(addOffer(sql, shift('2026-12-21'), job, 'asg_d', NOW)).toEqual({ ok: true, id: 'asg_a' });
    // Declined: a new offer replaces it, and the dead row goes.
    expect(addOffer(sql, shift('2026-12-22'), { ...HIRER, ref: 'Jjob-2' }, 'asg_e', NOW)).toEqual({ ok: true, id: 'asg_e' });
    declineOffer(sql, 'asg_e', NOW);
    expect(addOffer(sql, shift('2026-12-23'), { ...HIRER, ref: 'Jjob-2' }, 'asg_f', NOW)).toEqual({ ok: true, id: 'asg_f' });
    expect(db.prepare(`SELECT id FROM assignments WHERE id = 'asg_e'`).all()).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM assignments').get()).toEqual({ n: 3 });
  });

  it('counts only live Assignments toward the limit, so declined offers lock no one out', () => {
    for (let i = 0; i < MAX_ASSIGNMENTS; i++) addOffer(sql, shift('2026-12-19'), HIRER, `asg_${i}`, NOW);
    expect(addOffer(sql, shift('2026-12-19'), HIRER, 'asg_over', NOW)).toMatchObject({ ok: false, error: 'assignment_limit' });
    expect(addSelfEntry(sql, shift('2026-12-20'), 'asg_self', NOW)).toMatchObject({ ok: false, error: 'assignment_limit' });
    for (let i = 0; i < MAX_ASSIGNMENTS; i++) declineOffer(sql, `asg_${i}`, NOW);
    expect(addSelfEntry(sql, shift('2026-12-20'), 'asg_self', NOW)).toMatchObject({ ok: true });
    expect(addOffer(sql, shift('2026-12-19'), HIRER, 'asg_new', NOW)).toEqual({ ok: true, id: 'asg_new' });
  });

  it('adds the job reference to an object made before it, idempotently', () => {
    const old = sqlite();
    old.db.exec(`CREATE TABLE assignments (
       id TEXT PRIMARY KEY, issuer TEXT NOT NULL, issuer_key TEXT, schedule TEXT NOT NULL, mode TEXT NOT NULL,
       place TEXT NOT NULL, busy INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, detail TEXT, detail_hash TEXT,
       base_hash TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    migrateScheduleTables(old.sql);
    migrateScheduleTables(old.sql);
    expect(addOffer(old.sql, shift('2026-12-19'), { ...HIRER, ref: 'Jjob' }, 'asg_a', NOW)).toEqual({ ok: true, id: 'asg_a' });
    expect(addOffer(old.sql, shift('2026-12-19'), { ...HIRER, ref: 'Jjob' }, 'asg_b', NOW)).toEqual({ ok: true, id: 'asg_a' });
  });

  describe('an award (§3.2 rules 3 and 5)', () => {
    const JOB1 = { ...HIRER, ref: 'Jjob-1' };
    const JOB2 = { kind: 'hirer' as const, key: 'S-other', ref: 'Jjob-2' };
    const stateOf = (id: string) => (db.prepare('SELECT state FROM assignments WHERE id = ?').get(id) as { state: string } | undefined)?.state;
    const count = () => (db.prepare('SELECT COUNT(*) AS n FROM assignments').get() as { n: number }).n;

    it('is firm at once, and a repeat answers the same Assignment', () => {
      expect(recordAward(sql, shift('2026-12-19'), JOB1, 'asg_a', NOW)).toEqual({ ok: true, id: 'asg_a', written: true, clashes: [] });
      expect(recordAward(sql, shift('2026-12-19'), JOB1, 'asg_b', NOW)).toEqual({ ok: true, id: 'asg_a', written: false, clashes: [] });
      expect(count()).toBe(1);
      expect(addSelfEntry(sql, { ...shift('2026-12-19', '12:00', '13:00'), busy: true }, 'asg_s', NOW)).toMatchObject({ error: 'schedule_clash' });
    });

    it('keeps two jobs apart: the same hirer’s second one, and another hirer’s under the same reference', () => {
      recordAward(sql, shift('2026-12-19'), JOB1, 'asg_a', NOW);
      expect(recordAward(sql, shift('2026-12-20'), { ...HIRER, ref: 'Jjob-2' }, 'asg_b', NOW)).toEqual({ ok: true, id: 'asg_b', written: true, clashes: [] });
      expect(recordAward(sql, shift('2026-12-21'), { kind: 'hirer', key: 'S-other', ref: 'Jjob-1' }, 'asg_c', NOW)).toEqual({ ok: true, id: 'asg_c', written: true, clashes: [] });
      expect(count()).toBe(3);
    });

    it('keeps a second award for the same hours, and lists the clash on both until one side frees the time', () => {
      recordAward(sql, shift('2026-12-19', '07:00', '12:00'), JOB1, 'asg_a', NOW);
      // São Paulo is UTC-3: 10:00 to 12:00 there is 13:00 to 15:00 UTC.
      const shared = { start: Date.UTC(2026, 11, 19, 13), end: Date.UTC(2026, 11, 19, 15) };
      expect(recordAward(sql, shift('2026-12-19', '10:00', '14:00'), JOB2, 'asg_b', NOW)).toEqual({ ok: true, id: 'asg_b', written: true, clashes: [{ assignment: 'asg_a', ...shared }] });
      const seen = () => Object.fromEntries(listSchedule(sql, WEEK, NOW).map((a) => [a.id, a.clashes]));
      expect(seen()).toEqual({ asg_a: [{ assignment: 'asg_b', ...shared }], asg_b: [{ assignment: 'asg_a', ...shared }] });
      // Outside the clash's window nothing is said, and an offer over the same hours is no clash.
      expect(listSchedule(sql, { from: Date.UTC(2026, 11, 20), to: Date.UTC(2026, 11, 21) }, NOW).every((a) => a.clashes === undefined)).toBe(true);
      addOffer(sql, shift('2026-12-19'), HIRER, 'asg_o', NOW);
      expect(seen().asg_o).toBeUndefined();
      expect(seen().asg_a).toHaveLength(1);
      db.exec(`UPDATE assignments SET state = 'cancelled' WHERE id = 'asg_a'`);
      expect(seen()).toEqual({ asg_b: undefined, asg_o: undefined });
    });

    it('never adds an ended job again: every state that was once firm answers a late repeat', () => {
      recordAward(sql, shift('2026-12-19'), JOB1, 'asg_a', NOW);
      for (const state of ['active', 'completed', 'cancelled', 'terminated']) {
        db.prepare('UPDATE assignments SET state = ?').run(state);
        expect(recordAward(sql, shift('2026-12-19'), JOB1, 'asg_late', NOW)).toMatchObject({ id: 'asg_a', written: false });
        expect(stateOf('asg_a')).toBe(state);
        expect(count()).toBe(1);
      }
    });

    it('turns an open offer for the job into the accepted Assignment, with its own zone and detail', () => {
      addOffer(sql, { ...shift('2026-12-19'), detail: 'aGVsbG8=' }, JOB1, 'asg_a', NOW);
      const inUtc: AssignmentDraft = { schedule: { pattern: { kind: 'block' }, zone: 'UTC', start: '2026-12-19T10:00', end: '2026-12-19T22:00' }, mode: 'contractor', place: 'onsite' };
      expect(recordAward(sql, inUtc, JOB1, 'asg_b', NOW)).toEqual({ ok: true, id: 'asg_a', written: true, clashes: [] });
      expect(listSchedule(sql, WEEK, NOW)).toMatchObject([{ id: 'asg_a', state: 'accepted', zone: 'America/Sao_Paulo', detail: 'aGVsbG8=' }]);
      expect(verifyLog(sql, 'asg_a')).toBe(true);
    });

    it.each([
      ['preparation days', { schedule: { ...shift('2026-12-19').schedule, preparationDays: 7 } }],
      ['rest hours', { schedule: { ...shift('2026-12-19').schedule, restHours: 24 } }],
      ['another mode', { mode: 'employment' as const }],
      ['another place', { place: 'remote' as const }],
      ['flexible hours', { schedule: { ...shift('2026-12-19').schedule, timing: 'flexible' as const } }],
      ['an exclusive claim', { schedule: { ...shift('2026-12-19').schedule, exclusive: true } }],
      ['a weekly pattern', { schedule: { ...shift('2026-12-19').schedule, pattern: { kind: 'weekly' as const, shifts: [{ weekday: 6 as const, start: '07:00', end: '19:00' }] } } }],
    ])('starts afresh from the draft when an open offer for the same hours adds %s', (_what, more) => {
      addOffer(sql, { ...shift('2026-12-19'), ...more, detail: 'aGVsbG8=' }, JOB1, 'asg_a', NOW);
      const [was] = listSchedule(sql, WEEK, NOW);
      expect(was?.blocks).toMatchObject([{ start: Date.UTC(2026, 11, 19, 10), end: Date.UTC(2026, 11, 19, 22) }]);
      expect(recordAward(sql, shift('2026-12-19'), JOB1, 'asg_b', NOW)).toEqual({ ok: true, id: 'asg_b', written: true, clashes: [] });
      const row = db.prepare('SELECT id, state, mode, place, schedule, detail, detail_hash FROM assignments').all() as Record<string, string>[];
      expect(row.map((r) => ({ ...r, schedule: JSON.parse(r.schedule!) as unknown }))).toEqual([
        { id: 'asg_b', state: 'accepted', mode: 'contractor', place: 'onsite', schedule: { pattern: { kind: 'block' }, zone: 'America/Sao_Paulo', start: '2026-12-19T07:00', end: '2026-12-19T19:00' }, detail: null, detail_hash: null },
      ]);
    });

    it.each([
      ['worker', 'issuer'],
      ['issuer', 'worker'],
    ] as const)('leaves nothing of a change the %s proposed on the open offer for the %s to accept', (from, to) => {
      addOffer(sql, shift('2026-12-19'), JOB1, 'asg_a', NOW);
      expect(proposeChange(sql, 'asg_a', from, { kind: 'cancelBlock', target: '2026-12-19T07:00' }, NOW)).toMatchObject({ ok: true, seq: 1 });
      expect(recordAward(sql, shift('2026-12-19'), JOB1, 'asg_b', NOW)).toMatchObject({ id: 'asg_b', written: true });
      expect(listSchedule(sql, WEEK, NOW)).toMatchObject([{ id: 'asg_b', state: 'accepted', pending: [], blocks: [{ start: Date.UTC(2026, 11, 19, 10) }] }]);
      // An answer still on its way names the offer, and reaches nothing, not even a new proposal of the same number.
      expect(proposeChange(sql, 'asg_b', from, { kind: 'cancelBlock', target: '2026-12-19T07:00' }, NOW)).toMatchObject({ ok: true, seq: 1 });
      expect(answerChange(sql, 'asg_a', 1, to, true, NOW)).toEqual({ ok: false, error: 'not_found' });
      expect(listSchedule(sql, WEEK, NOW)).toMatchObject([{ id: 'asg_b', pending: [{ seq: 1 }] }]);
      expect(verifyLog(sql, 'asg_b')).toBe(true);
    });

    it('keeps an offer whose changes were all answered and left its hours as the draft’s', () => {
      addOffer(sql, shift('2026-12-19'), JOB1, 'asg_a', NOW);
      proposeChange(sql, 'asg_a', 'issuer', { kind: 'moveEnd', target: '2026-12-19T07:00', to: '2026-12-19T23:00' }, NOW);
      answerChange(sql, 'asg_a', 1, 'worker', false, NOW);
      expect(recordAward(sql, shift('2026-12-19'), JOB1, 'asg_b', NOW)).toMatchObject({ id: 'asg_a', written: true });
      expect(verifyLog(sql, 'asg_a')).toBe(true);
    });

    it('never commits more than the draft says: an offer for other hours takes the draft’s, its proposals gone', () => {
      addOffer(sql, { ...shift('2026-12-14'), schedule: { ...shift('2026-12-14').schedule, end: '2027-12-14T19:00' } }, JOB1, 'asg_a', NOW);
      proposeChange(sql, 'asg_a', 'worker', { kind: 'extendTerm', to: '2028-12-14T19:00' }, NOW);
      expect(recordAward(sql, shift('2026-12-19'), JOB1, 'asg_b', NOW)).toEqual({ ok: true, id: 'asg_b', written: true, clashes: [] });
      const [only, ...rest] = listSchedule(sql, WEEK, NOW);
      expect(rest).toEqual([]);
      expect(only).toMatchObject({ id: 'asg_b', state: 'accepted', pending: [], blocks: [{ start: Date.UTC(2026, 11, 19, 10), end: Date.UTC(2026, 11, 19, 22) }] });
      expect(verifyLog(sql, 'asg_b')).toBe(true);
    });

    it('replaces an offer the worker declined: it was never a commitment', () => {
      addOffer(sql, shift('2026-12-19'), JOB1, 'asg_a', NOW);
      declineOffer(sql, 'asg_a', NOW);
      expect(recordAward(sql, shift('2026-12-19'), JOB1, 'asg_b', NOW)).toMatchObject({ id: 'asg_b', written: true });
      expect([stateOf('asg_a'), stateOf('asg_b')]).toEqual([undefined, 'accepted']);
    });

    it('lets the worker clear its clashes one block at a time, and still refuses a change that makes one', () => {
      // 2026-12-14 is a Monday. The worker's busy Mondays and Wednesdays, 07:00 to 19:00, for one week.
      const week: AssignmentDraft = {
        schedule: { pattern: { kind: 'weekly', shifts: [{ weekday: 1, start: '07:00', end: '19:00' }, { weekday: 3, start: '07:00', end: '19:00' }] }, zone: 'America/Sao_Paulo', start: '2026-12-14T00:00', end: '2026-12-18T00:00' },
        mode: 'contractor',
        place: 'onsite',
        busy: true,
      };
      expect(addSelfEntry(sql, week, 'asg_s', NOW)).toMatchObject({ ok: true });
      recordAward(sql, shift('2026-12-14', '08:00', '10:00'), JOB1, 'asg_a', NOW);
      recordAward(sql, shift('2026-12-16', '08:00', '10:00'), JOB2, 'asg_b', NOW);
      expect(addSelfEntry(sql, { ...shift('2026-12-17'), busy: true }, 'asg_t', NOW)).toMatchObject({ ok: true });
      // A longer Wednesday that runs into Thursday's entry makes a new clash, and only that one is named.
      expect(proposeChange(sql, 'asg_s', 'worker', { kind: 'moveEnd', target: '2026-12-16T07:00', to: '2026-12-17T08:00' }, NOW)).toEqual({
        ok: false,
        error: 'schedule_clash',
        clashes: [{ assignment: 'asg_t', start: Date.UTC(2026, 11, 17, 10), end: Date.UTC(2026, 11, 17, 11) }],
      });
      expect(proposeChange(sql, 'asg_s', 'worker', { kind: 'moveStart', target: '2026-12-14T07:00', to: '2026-12-14T09:00' }, NOW)).toMatchObject({ ok: true });
      // The clash with that award is 09:00 to 10:00 now: taking 08:00 back is a new one, though the award is the same.
      expect(proposeChange(sql, 'asg_s', 'worker', { kind: 'moveStart', target: '2026-12-14T07:00', to: '2026-12-14T08:00' }, NOW)).toMatchObject({ ok: false, error: 'schedule_clash', clashes: [{ assignment: 'asg_a' }] });
      expect(proposeChange(sql, 'asg_s', 'worker', { kind: 'cancelBlock', target: '2026-12-14T07:00' }, NOW)).toMatchObject({ ok: true });
      expect(proposeChange(sql, 'asg_s', 'worker', { kind: 'cancelBlock', target: '2026-12-16T07:00' }, NOW)).toMatchObject({ ok: true });
      expect(listSchedule(sql, WEEK, NOW).every((a) => a.clashes === undefined)).toBe(true);
    });

    it('lets the worker accept a change that shortens one standing clash while another stands, never one that widens it', () => {
      recordAward(sql, shift('2026-12-19', '07:00', '19:00'), JOB1, 'asg_a', NOW);
      recordAward(sql, shift('2026-12-19', '08:00', '10:00'), JOB2, 'asg_b', NOW);
      recordAward(sql, shift('2026-12-19', '17:00', '20:00'), { ...JOB2, ref: 'Jjob-3' }, 'asg_c', NOW);
      const ask = (to: string) => {
        const p = proposeChange(sql, 'asg_a', 'issuer', { kind: 'moveEnd', target: '2026-12-19T07:00', to }, NOW);
        if (!p.ok) throw new Error(p.error);
        return answerChange(sql, 'asg_a', p.seq, 'worker', true, NOW);
      };
      expect(ask('2026-12-19T18:00')).toMatchObject({ ok: true });
      const shared = { start: Date.UTC(2026, 11, 19, 20), end: Date.UTC(2026, 11, 19, 21) };
      expect(listSchedule(sql, WEEK, NOW).find((a) => a.id === 'asg_c')?.clashes).toEqual([{ assignment: 'asg_a', ...shared }]);
      expect(ask('2026-12-19T19:00')).toMatchObject({ ok: false, error: 'schedule_clash', clashes: [{ assignment: 'asg_c' }] });
    });

    it('is written past the limit of live Assignments', () => {
      for (let i = 0; i < MAX_ASSIGNMENTS; i++) addOffer(sql, shift('2026-12-19'), HIRER, `asg_${i}`, NOW);
      expect(recordAward(sql, shift('2026-12-20'), JOB1, 'asg_award', NOW)).toMatchObject({ ok: true, written: true });
      expect(stateOf('asg_award')).toBe('accepted');
    });

    it('writes nothing for a schedule that does not expand', () => {
      const open = shift('2026-12-16');
      delete open.schedule.end;
      expect(recordAward(sql, open, JOB1, 'asg_x', NOW)).toMatchObject({ ok: false, error: 'bad_schedule' });
      expect(count()).toBe(0);
    });
  });

  it('refuses an offer with no bound', () => {
    const open = shift('2026-12-16');
    delete open.schedule.end;
    expect(addOffer(sql, open, HIRER, 'asg_x', NOW)).toMatchObject({ ok: false, error: 'bad_schedule' });
  });
});

describe('the schedule key and hashing', () => {
  it('is an HMAC of the pseudonym, unrelated without the key', async () => {
    const key = 'synthetic-assignment-key-for-tests-000001';
    const k = await scheduleKeyOf(key, 'Pabc');
    expect(k).toMatch(/^S[A-Za-z0-9_-]{43}$/);
    expect(await scheduleKeyOf(key, 'Pabc')).toBe(k);
    expect(await scheduleKeyOf(`${key}-x`, 'Pabc')).not.toBe(k);
    expect(await scheduleKeyOf(key, 'Pabd')).not.toBe(k);
  });

  it('keeps a job as an HMAC apart from the schedule key', async () => {
    const key = 'synthetic-assignment-key-for-tests-000001';
    const ref = await offerRefOf(key, '84532:0xabc');
    expect(ref).toMatch(/^J[A-Za-z0-9_-]{43}$/);
    expect(await offerRefOf(key, '84532:0xabc')).toBe(ref);
    expect(await offerRefOf(key, '84532:0xabd')).not.toBe(ref);
    expect(ref.slice(1)).not.toBe((await scheduleKeyOf(key, '84532:0xabc')).slice(1));
  });

  it('hashes content, not key order', () => {
    expect(canonical({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe('{"a":{"c":null,"d":[1,{"x":1,"y":2}]},"b":1}');
  });
});
