// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

// Node has no Temporal yet; Workers has it natively under the `temporal` flag (wrangler.jsonc).
import 'temporal-polyfill/global';
import { describe, expect, it } from 'vitest';
import { busyAt, clashes, committedIntervals } from '../src/services/schedule/conflict';
import { expand, instantOf, parseLocal, ScheduleError, zoneId, type ScheduleInput } from '../src/services/schedule/expand';

const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 16);
const utc = (s: string): number => Date.parse(`${s}:00Z`);
const ALL = { from: Date.UTC(2000, 0, 1), to: Date.UTC(2100, 0, 1) };

describe('wall-clock rules', () => {
  it('resolves links and refuses unknown zones', () => {
    expect(zoneId('America/Sao_Paulo')).toBe('America/Sao_Paulo');
    expect(() => zoneId('Mars/Olympus')).toThrow(ScheduleError);
  });

  it('moves a time a clock change skipped to the transition, and takes the first of a repeated one', () => {
    // New York, 2026-03-08: 02:00 EST → 03:00 EDT, at 07:00Z.
    expect(iso(instantOf(parseLocal('2026-03-08T02:30'), 'America/New_York').epochMilliseconds)).toBe('2026-03-08T07:00');
    // 2026-11-01: 01:30 happens twice; the first is EDT (05:30Z).
    expect(iso(instantOf(parseLocal('2026-11-01T01:30'), 'America/New_York').epochMilliseconds)).toBe('2026-11-01T05:30');
  });

  it('refuses anything but the strict local form', () => {
    expect(() => parseLocal('2026-02-30')).toThrow(/no such/);
    expect(() => parseLocal('2026-03-01T07:00Z')).toThrow(/bad local/);
    expect(() => parseLocal('2026-03-01T07:00:30')).toThrow(/bad local/);
  });
});

describe('expand', () => {
  it('keeps a shift 07:00 to 19:00 in wall-clock time across a clock change', () => {
    const input: ScheduleInput = {
      pattern: {
        kind: 'weekly',
        shifts: [
          { weekday: 6, start: '07:00', end: '19:00' },
          { weekday: 7, start: '07:00', end: '19:00' },
        ],
      },
      zone: 'America/New_York',
      start: '2026-03-01',
      end: '2026-03-16',
    };
    const { blocks } = expand(input, [], ALL);
    expect(blocks.map((b) => b.localStart)).toEqual([
      '2026-03-01T07:00',
      '2026-03-07T07:00',
      '2026-03-08T07:00',
      '2026-03-14T07:00',
      '2026-03-15T07:00',
    ]);
    // 07:00 EST is 12:00Z; 07:00 EDT is 11:00Z.
    expect(iso(blocks[1]!.start)).toBe('2026-03-07T12:00');
    expect(iso(blocks[2]!.start)).toBe('2026-03-08T11:00');
    expect(blocks.every((b) => b.end - b.start === 12 * 3_600_000)).toBe(true);
  });

  it('gives a night shift that crosses midnight to the day it starts', () => {
    const { blocks } = expand(
      {
        pattern: { kind: 'weekly', shifts: [{ weekday: 5, start: '22:00', end: '06:00' }] },
        zone: 'Europe/London',
        start: '2026-10-23',
        end: '2026-10-30',
      },
      [],
      ALL,
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.day).toBe('2026-10-23');
    expect(blocks[0]!.localEnd).toBe('2026-10-24T06:00');
  });

  it('counts 14 days on as 14 local days, so a block over a clock change is not 14 × 24 hours', () => {
    const { blocks } = expand(
      {
        pattern: { kind: 'cycle', onDays: 14, offDays: 14, cycleAnchor: '2026-03-01T06:00' },
        zone: 'America/New_York',
        start: '2026-03-01T06:00',
        end: '2026-06-01',
      },
      [],
      ALL,
    );
    expect(blocks.map((b) => [b.localStart, b.localEnd])).toEqual([
      ['2026-03-01T06:00', '2026-03-15T06:00'],
      ['2026-03-29T06:00', '2026-04-12T06:00'],
      ['2026-04-26T06:00', '2026-05-10T06:00'],
      ['2026-05-24T06:00', '2026-06-01T00:00'],
    ]);
    expect(blocks[0]!.end - blocks[0]!.start).toBe((14 * 24 - 1) * 3_600_000);
  });

  it('starts a cycle mid-block when the Assignment starts inside one', () => {
    const { blocks } = expand(
      {
        pattern: { kind: 'cycle', onDays: 7, offDays: 7, cycleAnchor: '2026-01-01T08:00' },
        zone: 'UTC',
        start: '2026-01-04T00:00',
        end: '2026-01-20',
      },
      [],
      ALL,
    );
    expect(blocks.map((b) => [b.key, b.localStart, b.localEnd])).toEqual([
      ['2026-01-01T08:00', '2026-01-04T00:00', '2026-01-08T08:00'],
      ['2026-01-15T08:00', '2026-01-15T08:00', '2026-01-20T00:00'],
    ]);
  });

  it('works every other week with a fortnight phase', () => {
    const { blocks } = expand(
      {
        pattern: { kind: 'weekly', shifts: [{ weekday: 1, start: '09:00', end: '17:00' }], fortnightPhase: '2026-01-07' },
        zone: 'America/Sao_Paulo',
        start: '2026-01-01',
        end: '2026-02-10',
      },
      [],
      ALL,
    );
    expect(blocks.map((b) => b.day)).toEqual(['2026-01-05', '2026-01-19', '2026-02-02']);
  });

  it('refuses a repeating pattern or a block with no end, and expands a rolling term a year ahead at most', () => {
    expect(() => expand({ pattern: { kind: 'block' }, zone: 'UTC', start: '2026-01-01' }, [], ALL)).toThrow(ScheduleError);
    expect(() =>
      expand(
        { pattern: { kind: 'cycle', onDays: 7, offDays: 7, cycleAnchor: '2026-01-01' }, zone: 'UTC', start: '2026-01-01' },
        [],
        ALL,
      ),
    ).toThrow(/needs an end/);
    const { blocks } = expand({ pattern: { kind: 'term' }, zone: 'UTC', start: '2026-01-01' }, [], {
      from: Date.UTC(2026, 0, 1),
      to: Date.UTC(2030, 0, 1),
    });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.localEnd).toBe('2027-01-02T00:00');
  });

  it('takes an end estimate plus its margin for an open block', () => {
    const { blocks } = expand(
      {
        pattern: { kind: 'block' },
        zone: 'UTC',
        start: '2026-05-01T08:00',
        endEstimate: '2026-05-20T08:00',
        estimateMarginDays: 5,
      },
      [],
      ALL,
    );
    expect(blocks[0]!.localEnd).toBe('2026-05-25T08:00');
  });

  it('applies moves with and without carry-forward, cancels, adds and marks leave', () => {
    const input: ScheduleInput = {
      pattern: { kind: 'cycle', onDays: 7, offDays: 7, cycleAnchor: '2026-01-05T06:00' },
      zone: 'UTC',
      start: '2026-01-05T06:00',
      end: '2026-03-02T06:00',
    };
    expect(expand(input, [], ALL).blocks.map((b) => b.key)).toEqual([
      '2026-01-05T06:00',
      '2026-01-19T06:00',
      '2026-02-02T06:00',
      '2026-02-16T06:00',
    ]);

    const moved = expand(
      input,
      [{ seq: 1, kind: 'moveStart', target: '2026-01-19T06:00', to: '2026-01-21T06:00', carryForward: true }],
      ALL,
    ).blocks;
    expect(moved.map((b) => b.localStart)).toEqual([
      '2026-01-05T06:00',
      '2026-01-21T06:00',
      '2026-02-04T06:00',
      '2026-02-18T06:00',
    ]);
    // The moved block keeps its end; later blocks shift whole.
    expect(moved[1]!.localEnd).toBe('2026-01-26T06:00');
    expect(moved[2]!.localEnd).toBe('2026-02-11T06:00');

    const plain = expand(input, [{ seq: 1, kind: 'moveEnd', target: '2026-01-05T06:00', to: '2026-01-13T06:00' }], ALL)
      .blocks;
    expect(plain[0]!.localEnd).toBe('2026-01-13T06:00');
    expect(plain[1]!.localStart).toBe('2026-01-19T06:00');

    const edited = expand(
      input,
      [
        { seq: 3, kind: 'leave', target: '2026-02-02T06:00', from: '2026-02-03', to: '2026-02-05', paid: true },
        { seq: 1, kind: 'cancelBlock', target: '2026-01-19T06:00' },
        { seq: 2, kind: 'addBlock', start: '2026-01-26T06:00', end: '2026-01-28T06:00' },
      ],
      ALL,
    ).blocks;
    expect(edited.map((b) => b.key)).toEqual(['2026-01-05T06:00', 'add:2', '2026-02-02T06:00', '2026-02-16T06:00']);
    expect(edited[2]!.marks).toEqual([
      { kind: 'leave', start: utc('2026-02-03T00:00'), end: utc('2026-02-05T00:00'), paid: true, seq: 3 },
    ]);

    expect(() => expand(input, [{ seq: 1, kind: 'cancelBlock', target: '2026-01-06T06:00' }], ALL)).toThrow(
      /names no block/,
    );
  });

  it('extends and shortens the term, the last change winning', () => {
    const { blocks } = expand(
      { pattern: { kind: 'block' }, zone: 'UTC', start: '2026-01-01', end: '2026-02-01' },
      [
        { seq: 2, kind: 'shortenTerm', to: '2026-01-20' },
        { seq: 1, kind: 'extendTerm', to: '2026-03-01' },
      ],
      ALL,
    );
    expect(blocks[0]!.localEnd).toBe('2026-01-20T00:00');
  });

  it('returns only the blocks that overlap the window', () => {
    const { blocks } = expand(
      {
        pattern: { kind: 'weekly', shifts: [{ weekday: 3, start: '10:00', end: '12:00' }] },
        zone: 'UTC',
        start: '2026-01-01',
        end: '2026-12-31',
      },
      [],
      { from: utc('2026-06-01T00:00'), to: utc('2026-06-15T00:00') },
    );
    expect(blocks.map((b) => b.day)).toEqual(['2026-06-03', '2026-06-10']);
  });
});

describe('committed time and clashes', () => {
  const site: ScheduleInput = {
    pattern: { kind: 'cycle', onDays: 14, offDays: 14, cycleAnchor: '2026-04-02T06:00' },
    zone: 'America/Sao_Paulo',
    start: '2026-04-02T06:00',
    end: '2026-06-01',
    preparationDays: 1,
    restHours: 12,
  };
  const committed = committedIntervals(site, expand(site, [], ALL));

  it('widens each block by its preparation days and rest hours', () => {
    // Preparation from local midnight the day before (03:00Z); 12 rest hours after 06:00 local (09:00Z).
    expect(iso(committed[0]!.start)).toBe('2026-04-01T03:00');
    expect(iso(committed[0]!.end)).toBe('2026-04-16T21:00');
  });

  it('finds a clash, never one between blocks that merely touch, and none for flexible work', () => {
    const gig: ScheduleInput = {
      pattern: { kind: 'block' },
      zone: 'America/Sao_Paulo',
      start: '2026-04-16T17:00',
      end: '2026-04-16T22:00',
    };
    expect(clashes(committed, committedIntervals(gig, expand(gig, [], ALL)))).toHaveLength(1);
    // The rest ends at 18:00 local: a block from 18:00 touches it and does not overlap.
    const touching: ScheduleInput = { ...gig, start: '2026-04-16T18:00' };
    expect(clashes(committed, committedIntervals(touching, expand(touching, [], ALL)))).toHaveLength(0);
    const flexible: ScheduleInput = { ...gig, timing: 'flexible' };
    expect(committedIntervals(flexible, expand(flexible, [], ALL))).toEqual([]);
    expect(busyAt('America/Sao_Paulo', '2026-04-10T12:00', committed)).toBe(true);
    expect(busyAt('America/Sao_Paulo', '2026-04-20T12:00', committed)).toBe(false);
  });

  it('commits the whole term for exclusive work', () => {
    const term: ScheduleInput = { pattern: { kind: 'term' }, zone: 'UTC', start: '2026-01-01', end: '2026-07-01', exclusive: true };
    const [whole] = committedIntervals(term, expand(term, [], ALL));
    expect(iso(whole!.start)).toBe('2026-01-01T00:00');
    expect(iso(whole!.end)).toBe('2026-07-01T00:00');
  });
});
