// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/// <reference lib="esnext.temporal" />
/**
 * Committed time and the conflict check (workspace docs/product/assignments.md
 * §3). An accepted Assignment commits its blocks, each widened by its
 * preparation days before (whole local days in its zone) and its rest hours
 * after; an exclusive one or a term commits the whole term; a flexible one
 * commits nothing. A rolling term (no end) commits up to END_OF_TIME, past
 * the year its expansion stops at. Intervals are UTC milliseconds, half-open,
 * so two that touch do not clash.
 */
import { END_OF_TIME, instantOf, parseLocal, zoneId, type Block, type Expansion, type ScheduleInput } from './expand';

export interface Interval {
  start: number;
  end: number;
  /** The block it came from, or `term`. */
  key: string;
}

/** The time an expansion commits under its Assignment's settings. */
export function committedIntervals(input: ScheduleInput, expansion: Expansion): Interval[] {
  if (input.timing === 'flexible' || !expansion.blocks.length) return [];
  if (input.exclusive || input.pattern.kind === 'term') {
    const first = expansion.blocks[0] as Block;
    const last = expansion.blocks[expansion.blocks.length - 1] as Block;
    // A rolling term's blocks stop where the expander had to; its commitment does not.
    return [{ start: first.start, end: expansion.rolling ? Math.max(last.end, END_OF_TIME) : last.end, key: 'term' }];
  }
  const prep = input.preparationDays ?? 0;
  const restMs = (input.restHours ?? 0) * 3_600_000;
  return expansion.blocks.map((b) => {
    // Preparation starts at local midnight, `prep` days before the block's day.
    const start = prep > 0 ? instantOf(parseLocal(b.day).subtract({ days: prep }), expansion.zone).epochMilliseconds : b.start;
    return { start, end: b.end + restMs, key: b.key };
  });
}

export interface Clash {
  a: Interval;
  b: Interval;
  /** The overlap, UTC milliseconds. */
  start: number;
  end: number;
}

/** Every overlapping pair between two sets of intervals. */
export function clashes(a: readonly Interval[], b: readonly Interval[]): Clash[] {
  const out: Clash[] = [];
  const bs = [...b].sort((x, y) => x.start - y.start);
  for (const x of a) {
    for (const y of bs) {
      if (y.start >= x.end) break;
      const start = Math.max(x.start, y.start);
      const end = Math.min(x.end, y.end);
      if (end > start) out.push({ a: x, b: y, start, end });
    }
  }
  return out;
}

/** Whether a local date-time in the zone falls inside any interval. */
export function busyAt(zone: string, local: string, intervals: readonly Interval[]): boolean {
  const t = instantOf(parseLocal(local), zoneId(zone)).epochMilliseconds;
  return intervals.some((i) => i.start <= t && t < i.end);
}
