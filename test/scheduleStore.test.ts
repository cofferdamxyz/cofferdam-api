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
  migrateScheduleTables,
  newAssignmentId,
  proposeChange,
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

  it('hashes content, not key order', () => {
    expect(canonical({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe('{"a":{"c":null,"d":[1,{"x":1,"y":2}]},"b":1}');
  });
});
