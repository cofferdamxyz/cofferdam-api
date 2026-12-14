// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/// <reference lib="esnext.temporal" />

/**
 * The schedule expander of the Assignment service (workspace docs/product/assignments.md §2.2 and §2.3; workspace
 * decision 0133): an Assignment's duty pattern and the overrides in effect, turned into blocks.
 *
 * It runs on the plane only, on the Workers runtime's Temporal (the `temporal` compatibility flag), and the phone and
 * the console receive the blocks it makes: one runtime expands, so no two time-zone databases can disagree on a block
 * (decision 0133, amending §2.3's bundled database). Everything is worked in wall-clock time in the Assignment's
 * `zone` and turned into an instant once, at the end, so "07:00 to 19:00" and a Thursday changeover stay true across a
 * clock change. Blocks are half-open.
 */

/** `YYYY-MM-DDTHH:MM` (or `YYYY-MM-DD`, midnight) in the Assignment's zone. */
export type LocalDateTime = string;
/** `YYYY-MM-DD`. */
export type LocalDate = string;
/** ISO weekday: 1 Monday … 7 Sunday. */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type DutyPattern =
  /** One stretch from `start` to `end` (or `endEstimate`). */
  | { kind: 'block' }
  /** `onDays` on, `offDays` off, the first block starting at `cycleAnchor`. */
  | { kind: 'cycle'; onDays: number; offDays: number; cycleAnchor: LocalDateTime }
  /**
   * Shifts on weekdays; an `end` at or before `start` crosses midnight and belongs to the day it starts. With
   * `fortnightPhase` (a date in a working week) every other week works.
   */
  | { kind: 'weekly'; shifts: { weekday: Weekday; start: string; end: string }[]; fortnightPhase?: LocalDate }
  /** The whole term is duty (employment mode only, §2.8); no end is a rolling term. */
  | { kind: 'term' };

/** The fields of an Assignment the expander reads (§2.1). */
export interface ScheduleInput {
  pattern: DutyPattern;
  zone: string;
  start: LocalDateTime;
  end?: LocalDateTime;
  /** An open-ended block or project: its estimate plus `estimateMarginDays`. */
  endEstimate?: LocalDateTime;
  estimateMarginDays?: number;
  preparationDays?: number;
  restHours?: number;
  exclusive?: boolean;
  timing?: 'exact' | 'flexible';
}

/**
 * An override already in effect (§2.5). The worker's Durable Object decides which entries count: proposals not yet
 * accepted and superseded entries are left out. `target` is a block's `key`.
 */
export type ScheduleOverride =
  | { seq: number; kind: 'moveStart' | 'moveEnd'; target: string; to: LocalDateTime; carryForward?: boolean }
  | { seq: number; kind: 'cancelBlock'; target: string }
  | { seq: number; kind: 'addBlock'; start: LocalDateTime; end: LocalDateTime }
  | {
      seq: number;
      kind: 'leave' | 'absence';
      target: string;
      from?: LocalDateTime;
      to?: LocalDateTime;
      paid?: boolean;
    }
  | { seq: number; kind: 'extendTerm' | 'shortenTerm'; to: LocalDateTime };

export interface Mark {
  kind: 'leave' | 'absence';
  /** UTC milliseconds, half-open. */
  start: number;
  end: number;
  paid?: boolean;
  seq: number;
}

export interface Block {
  /** The base plan's local start, stable across moves; `add:<seq>` for an added block. */
  key: string;
  /** UTC milliseconds, half-open. */
  start: number;
  end: number;
  localStart: LocalDateTime;
  localEnd: LocalDateTime;
  /** The local day the block belongs to: the day it starts. */
  day: LocalDate;
  moved?: true;
  added?: true;
  marks?: Mark[];
}

export interface Expansion {
  zone: string;
  blocks: Block[];
  /**
   * A rolling term (pattern `term`, no end and no estimate, its last block still reaching the expansion's bound): the
   * blocks stop at the bound only because the expander has to stop somewhere; the term itself runs on (§2.8).
   */
  rolling?: true;
}

/** UTC milliseconds, half-open. */
export interface Window {
  from: number;
  to: number;
}

/** The most blocks one expansion makes before it refuses. */
export const MAX_BLOCKS = 5000;
/** A rolling term (no end) is expanded at most this far past its window's start. */
export const ROLLING_DAYS = 366;
/** The end of the time line the schedule reasons about, UTC milliseconds: where a rolling term's commitment stops. */
export const END_OF_TIME = Date.UTC(2200, 0, 1);

export type ScheduleErrorCode =
  | 'unbounded'
  | 'bad_zone'
  | 'bad_time'
  | 'bad_pattern'
  | 'too_many_blocks'
  | 'unknown_target'
  | 'end_before_start';

export class ScheduleError extends Error {
  readonly code: ScheduleErrorCode;
  constructor(code: ScheduleErrorCode, message: string) {
    super(message);
    this.name = 'ScheduleError';
    this.code = code;
  }
}

type PDT = Temporal.PlainDateTime;
const cmp = (a: PDT, b: PDT): number => Temporal.PlainDateTime.compare(a, b);

const LOCAL = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/;
const CLOCK = /^\d{2}:\d{2}$/;

/** A local date-time from the strict `YYYY-MM-DD[THH:MM]` form only: no seconds, offset or zone. */
export function parseLocal(s: string): PDT {
  if (!LOCAL.test(s)) throw new ScheduleError('bad_time', `bad local date-time: ${s}`);
  try {
    return Temporal.PlainDateTime.from(s, { overflow: 'reject' });
  } catch {
    throw new ScheduleError('bad_time', `no such date-time: ${s}`);
  }
}

function parseClock(s: string): Temporal.PlainTime {
  if (!CLOCK.test(s)) throw new ScheduleError('bad_time', `bad clock time: ${s}`);
  try {
    return Temporal.PlainTime.from(s, { overflow: 'reject' });
  } catch {
    throw new ScheduleError('bad_time', `bad clock time: ${s}`);
  }
}

/** The zone's canonical id, or a ScheduleError. */
export function zoneId(zone: string): string {
  try {
    return Temporal.ZonedDateTime.from({ timeZone: zone, year: 2000, month: 1, day: 1 }).timeZoneId;
  } catch {
    throw new ScheduleError('bad_zone', `unknown time zone: ${zone}`);
  }
}

/**
 * The instant of a wall-clock time (§2.3, Edge rules): a time a clock change skipped moves forward to the first that
 * exists, the transition itself; a time that happens twice takes the first.
 */
export function instantOf(local: PDT, zone: string): Temporal.ZonedDateTime {
  const z = local.toZonedDateTime(zone, { disambiguation: 'earlier' });
  if (cmp(z.toPlainDateTime(), local) === 0) return z;
  // In a gap 'earlier' answers the time before it, and the next transition is the jump.
  const jump = z.getTimeZoneTransition('next');
  if (!jump) throw new ScheduleError('bad_time', `no instant for ${local.toString()} in ${zone}`);
  return jump;
}

const minuteText = (p: PDT): string => p.toString({ smallestUnit: 'minute' });

interface RawMark {
  kind: 'leave' | 'absence';
  start: PDT;
  end: PDT;
  paid?: boolean;
  seq: number;
}

interface Raw {
  key: string;
  start: PDT;
  end: PDT;
  moved?: true;
  added?: true;
  marks?: RawMark[];
}

/** Where the expansion stops (exclusive), or a ScheduleError for a pattern with no bound. */
function boundOf(input: ScheduleInput, termEnd: PDT | null, start: PDT, window: Window, zone: string): PDT {
  if (termEnd) return termEnd;
  if (input.endEstimate) return parseLocal(input.endEstimate).add({ days: input.estimateMarginDays ?? 0 });
  if (input.pattern.kind === 'term') {
    // A rolling term: a year ahead of the window's start, never past the window.
    const local = (ms: number): PDT => Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone).toPlainDateTime();
    const from = local(window.from);
    const ahead = (cmp(from, start) > 0 ? from : start).add({ days: ROLLING_DAYS });
    const to = local(window.to);
    return cmp(ahead, to) < 0 ? ahead : to;
  }
  throw new ScheduleError(
    'unbounded',
    input.pattern.kind === 'block'
      ? 'a block needs an end or an end estimate'
      : 'a repeating pattern needs an end or an end estimate',
  );
}

function baseBlocks(input: ScheduleInput, start: PDT, bound: PDT): Raw[] {
  const p = input.pattern;
  const out: Raw[] = [];
  const push = (s: PDT, e: PDT): void => {
    const cs = cmp(s, start) > 0 ? s : start;
    const ce = cmp(e, bound) < 0 ? e : bound;
    if (cmp(ce, cs) <= 0) return;
    if (out.length >= MAX_BLOCKS) throw new ScheduleError('too_many_blocks', `more than ${MAX_BLOCKS} blocks`);
    out.push({ key: minuteText(s), start: cs, end: ce });
  };
  switch (p.kind) {
    case 'block':
    case 'term':
      push(start, bound);
      break;
    case 'cycle': {
      if (!Number.isInteger(p.onDays) || !Number.isInteger(p.offDays) || p.onDays < 1 || p.offDays < 0) {
        throw new ScheduleError('bad_pattern', 'a cycle needs whole onDays ≥ 1 and offDays ≥ 0');
      }
      const anchor = parseLocal(p.cycleAnchor);
      const period = p.onDays + p.offDays;
      // Local days, never 24-hour steps; one cycle early, so a block running into the start counts.
      const since = anchor.toPlainDate().until(start.toPlainDate(), { largestUnit: 'days' }).days;
      for (let n = Math.floor(since / period) - 1; ; n++) {
        const s = anchor.add({ days: n * period });
        if (cmp(s, bound) >= 0) break;
        push(s, s.add({ days: p.onDays }));
      }
      break;
    }
    case 'weekly': {
      if (!p.shifts.length) throw new ScheduleError('bad_pattern', 'a weekly pattern needs at least one shift');
      const shifts = p.shifts.map((sh) => {
        if (!Number.isInteger(sh.weekday) || sh.weekday < 1 || sh.weekday > 7) {
          throw new ScheduleError('bad_pattern', `bad weekday ${String(sh.weekday)}`);
        }
        const s = parseClock(sh.start);
        const e = parseClock(sh.end);
        return { weekday: sh.weekday, s, e, overnight: Temporal.PlainTime.compare(e, s) <= 0 };
      });
      const monday = (d: Temporal.PlainDate): Temporal.PlainDate => d.subtract({ days: d.dayOfWeek - 1 });
      const phase = p.fortnightPhase ? monday(parseLocal(p.fortnightPhase).toPlainDate()) : null;
      // A day early, so a shift that crossed midnight into the start counts.
      for (let d = start.toPlainDate().subtract({ days: 1 }); cmp(d.toPlainDateTime(), bound) < 0; d = d.add({ days: 1 })) {
        if (phase) {
          const weeks = phase.until(monday(d), { largestUnit: 'days' }).days / 7;
          if (((weeks % 2) + 2) % 2 !== 0) continue;
        }
        for (const sh of shifts) {
          if (sh.weekday !== d.dayOfWeek) continue;
          push(d.toPlainDateTime(sh.s), (sh.overnight ? d.add({ days: 1 }) : d).toPlainDateTime(sh.e));
        }
      }
      out.sort((a, b) => cmp(a.start, b.start));
      break;
    }
  }
  return out;
}

function find(blocks: Raw[], target: string, seq: number): Raw {
  const b = blocks.find((x) => x.key === target);
  if (!b) throw new ScheduleError('unknown_target', `override ${seq} names no block ${target}`);
  return b;
}

function applyOverride(blocks: Raw[], o: ScheduleOverride): void {
  switch (o.kind) {
    case 'moveStart':
    case 'moveEnd': {
      const b = find(blocks, o.target, o.seq);
      const to = parseLocal(o.to);
      const delta = (o.kind === 'moveStart' ? b.start : b.end).until(to);
      if (o.kind === 'moveStart') b.start = to;
      else b.end = to;
      if (cmp(b.end, b.start) <= 0) {
        throw new ScheduleError('end_before_start', `override ${o.seq} ends block ${b.key} before it starts`);
      }
      b.moved = true;
      if (o.carryForward && !b.added) {
        // Later blocks of the base plan move by the same wall-clock delta (OffshoreSync's "give back"); keys are
        // local start times, which sort as text, and added blocks stay where they were put.
        for (const later of blocks) {
          if (later === b || later.added || later.key <= b.key) continue;
          later.start = later.start.add(delta);
          later.end = later.end.add(delta);
          later.moved = true;
        }
      }
      return;
    }
    case 'cancelBlock':
      blocks.splice(blocks.indexOf(find(blocks, o.target, o.seq)), 1);
      return;
    case 'addBlock': {
      const s = parseLocal(o.start);
      const e = parseLocal(o.end);
      if (cmp(e, s) <= 0) {
        throw new ScheduleError('end_before_start', `override ${o.seq} adds a block that ends before it starts`);
      }
      blocks.push({ key: `add:${o.seq}`, start: s, end: e, added: true });
      return;
    }
    case 'leave':
    case 'absence': {
      const b = find(blocks, o.target, o.seq);
      const from = o.from ? parseLocal(o.from) : b.start;
      const to = o.to ? parseLocal(o.to) : b.end;
      const s = cmp(from, b.start) > 0 ? from : b.start;
      const e = cmp(to, b.end) < 0 ? to : b.end;
      if (cmp(e, s) <= 0) return;
      const mark: RawMark = { kind: o.kind, start: s, end: e, seq: o.seq };
      if (o.paid !== undefined) mark.paid = o.paid;
      (b.marks ??= []).push(mark);
      return;
    }
    case 'extendTerm':
    case 'shortenTerm':
      return;
  }
}

/**
 * The Assignment's blocks that overlap `window`, after the overrides in effect, in `seq` order. Throws a
 * ScheduleError on a pattern with no bound, an unknown zone, a bad time or pattern, an override naming no block, or
 * more than MAX_BLOCKS blocks.
 */
export function expand(input: ScheduleInput, overrides: readonly ScheduleOverride[], window: Window): Expansion {
  const zone = zoneId(input.zone);
  const start = parseLocal(input.start);
  const ordered = [...overrides].sort((a, b) => a.seq - b.seq);

  // The term's end: the last term change wins.
  let termEnd = input.end ? parseLocal(input.end) : null;
  for (const o of ordered) if (o.kind === 'extendTerm' || o.kind === 'shortenTerm') termEnd = parseLocal(o.to);
  if (termEnd && cmp(termEnd, start) <= 0) throw new ScheduleError('end_before_start', 'the term ends before it starts');

  const bound = boundOf(input, termEnd, start, window, zone);
  const blocks = baseBlocks(input, start, bound);
  for (const o of ordered) applyOverride(blocks, o);
  // Still rolling when no end was set and the term's own block still runs to the bound (no move or cancel cut it).
  const rolling = !termEnd && !input.endEstimate && input.pattern.kind === 'term' && blocks.some((b) => !b.added && cmp(b.end, bound) === 0);

  const ms = (p: PDT): number => instantOf(p, zone).epochMilliseconds;
  const out: Block[] = [];
  for (const b of blocks.sort((x, y) => cmp(x.start, y.start))) {
    const block: Block = {
      key: b.key,
      start: ms(b.start),
      end: ms(b.end),
      localStart: minuteText(b.start),
      localEnd: minuteText(b.end),
      day: b.start.toPlainDate().toString(),
    };
    if (block.end <= window.from || block.start >= window.to) continue;
    if (b.moved) block.moved = true;
    if (b.added) block.added = true;
    if (b.marks) {
      block.marks = b.marks.map((m) => {
        const mark: Mark = { kind: m.kind, start: ms(m.start), end: ms(m.end), seq: m.seq };
        if (m.paid !== undefined) mark.paid = m.paid;
        return mark;
      });
    }
    out.push(block);
  }
  return rolling ? { zone, blocks: out, rolling: true } : { zone, blocks: out };
}
