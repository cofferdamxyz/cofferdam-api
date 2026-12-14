// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/// <reference lib="esnext.temporal" />

/**
 * An agent's routine (workspace decision 0133 rule 6 (a), OpenBot's and Coworkers' shape): a five-field cron
 * (`minute hour day-of-month month day-of-week`, numbers, `*`, lists, ranges and steps; day-of-month and day-of-week
 * either one matching when both are set, as cron does) read in an IANA zone, its next run worked in wall-clock time on
 * the Workers runtime's Temporal (the `temporal` flag; Node's tests load `temporal-polyfill`), as the schedule module
 * does:
 *  - a time a clock change skipped runs at the transition; a time that happens twice runs once, the first;
 *  - at most one run every `MIN_INTERVAL_MS` (15 minutes), and a plan may allow fewer a day (`maxRunsPerDay`);
 *  - a run the alarm reaches more than `MISSED_GRACE_MS` late is skipped, never caught up;
 *  - off after `MAX_FAILURES` failures in a row.
 */

export const MIN_INTERVAL_MS = 15 * 60_000;
export const MISSED_GRACE_MS = 10 * 60_000;
export const MAX_FAILURES = 10;
/** How far `nextRun` looks: long enough for a 29 February. */
const MAX_DAYS = 366 * 8 + 2;
/** How far `checkRoutine` looks to measure a cron's spacing. */
const CHECK_DAYS = 15;
const CHECK_RUNS = 400;

export interface Routine {
  cron: string;
  zone: string;
  enabled: boolean;
}

export interface Cron {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  /** 1 Monday … 7 Sunday (cron's 0 and 7 are both Sunday). */
  weekdays: ReadonlySet<number>;
  daysRestricted: boolean;
  weekdaysRestricted: boolean;
}

export class RoutineError extends Error {
  constructor(
    readonly code: 'bad_cron' | 'bad_zone' | 'too_frequent' | 'over_plan',
    message: string,
  ) {
    super(message);
    this.name = 'RoutineError';
  }
}

function field(text: string, min: number, max: number, name: string): { set: Set<number>; restricted: boolean } {
  const set = new Set<number>();
  for (const part of text.split(',')) {
    const m = /^(\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) throw new RoutineError('bad_cron', `bad ${name} field`);
    const step = m[4] ? Number(m[4]) : 1;
    const lo = m[1] === '*' ? min : Number(m[2]);
    const hi = m[1] === '*' ? max : m[3] ? Number(m[3]) : m[4] ? max : lo;
    if (step < 1 || lo < min || hi > max || lo > hi) throw new RoutineError('bad_cron', `bad ${name} field`);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return { set, restricted: text !== '*' };
}

export function parseCron(text: string): Cron {
  if (typeof text !== 'string' || text.length > 64) throw new RoutineError('bad_cron', 'the cron must be five fields');
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) throw new RoutineError('bad_cron', 'the cron must be five fields');
  const [mi, h, d, mo, w] = parts as [string, string, string, string, string];
  const weekdays = field(w, 0, 7, 'day-of-week');
  return {
    minutes: field(mi, 0, 59, 'minute').set,
    hours: field(h, 0, 23, 'hour').set,
    days: field(d, 1, 31, 'day-of-month').set,
    months: field(mo, 1, 12, 'month').set,
    weekdays: new Set([...weekdays.set].map((v) => (v === 0 ? 7 : v))),
    daysRestricted: d !== '*',
    weekdaysRestricted: weekdays.restricted,
  };
}

/** The zone's canonical id, or a `bad_zone` error. */
export function checkZone(zone: string): string {
  try {
    if (typeof zone !== 'string' || zone.length === 0 || zone.length > 64) throw new Error('zone');
    return Temporal.ZonedDateTime.from({ timeZone: zone, year: 2000, month: 1, day: 1 }).timeZoneId;
  } catch {
    throw new RoutineError('bad_zone', 'unknown time zone');
  }
}

function dayMatches(cron: Cron, date: Temporal.PlainDate): boolean {
  if (!cron.months.has(date.month)) return false;
  const dom = cron.days.has(date.day);
  const dow = cron.weekdays.has(date.dayOfWeek);
  if (cron.daysRestricted && cron.weekdaysRestricted) return dom || dow;
  return dom && dow;
}

/** A wall time's instant: a skipped one moves to the transition, a repeated one takes the first. */
function instantOf(local: Temporal.PlainDateTime, zone: string): number {
  const z = local.toZonedDateTime(zone, { disambiguation: 'earlier' });
  if (Temporal.PlainDateTime.compare(z.toPlainDateTime(), local) === 0) return z.epochMilliseconds;
  const jump = z.getTimeZoneTransition('next');
  return (jump ?? local.toZonedDateTime(zone, { disambiguation: 'later' })).epochMilliseconds;
}

const sorted = (s: ReadonlySet<number>) => [...s].sort((a, b) => a - b);

/** The first run strictly after `afterMs`, Unix milliseconds, or null when the cron never fires (31 February). */
export function nextRun(cron: Cron, zone: string, afterMs: number): number | null {
  const start = Temporal.Instant.fromEpochMilliseconds(afterMs).toZonedDateTimeISO(zone).toPlainDateTime();
  const hours = sorted(cron.hours);
  const minutes = sorted(cron.minutes);
  let date = start.toPlainDate();
  for (let i = 0; i < MAX_DAYS; i++, date = date.add({ days: 1 })) {
    if (!dayMatches(cron, date)) continue;
    for (const h of hours) {
      if (i === 0 && h < start.hour) continue;
      for (const m of minutes) {
        if (i === 0 && h === start.hour && m < start.minute) continue;
        const at = instantOf(date.toPlainDateTime({ hour: h, minute: m }), zone);
        if (at > afterMs) return at;
      }
    }
  }
  return null;
}

export interface RoutinePlan {
  /** Runs a local day at most; null for no limit beyond `MIN_INTERVAL_MS`. */
  maxRunsPerDay: number | null;
}

/**
 * A routine as the plane keeps it, its zone canonical, or a `RoutineError`: the cron must parse, fire at all, keep 15
 * minutes between runs and stay within the plan's runs a day, measured on its runs of the next two weeks.
 */
export function checkRoutine(input: { cron: string; zone: string; enabled: boolean }, plan: RoutinePlan, now: number): Routine {
  const cron = parseCron(input.cron);
  const zone = checkZone(input.zone);
  const first = nextRun(cron, zone, now);
  if (first == null) throw new RoutineError('bad_cron', 'the cron never runs');
  const perDay = new Map<string, number>();
  let prev: number | null = null;
  let at: number | null = first;
  const until = now + CHECK_DAYS * 86_400_000;
  for (let n = 0; at != null && at < until && n < CHECK_RUNS; n++) {
    if (prev != null && at - prev < MIN_INTERVAL_MS) throw new RoutineError('too_frequent', 'at most one run every 15 minutes');
    const day = Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(zone).toPlainDate().toString();
    const count = (perDay.get(day) ?? 0) + 1;
    perDay.set(day, count);
    if (plan.maxRunsPerDay != null && count > plan.maxRunsPerDay) {
      throw new RoutineError('over_plan', `this plan allows ${plan.maxRunsPerDay} run a day`);
    }
    prev = at;
    at = nextRun(cron, zone, at);
  }
  return { cron: input.cron.trim().replace(/\s+/g, ' '), zone, enabled: input.enabled };
}

/**
 * What the alarm does at `now` for a run planned at `due`: run it, or skip it when it is more than the grace late
 * (a plane down, an eviction), and plan the next run after now either way.
 */
export function alarmDecision(due: number, now: number): 'run' | 'missed' {
  return now - due > MISSED_GRACE_MS ? 'missed' : 'run';
}
