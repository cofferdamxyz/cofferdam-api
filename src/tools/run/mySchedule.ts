// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `my_schedule(range)`'s runner (spec: `@cofferdam/tools` `catalogue/mySchedule.ts`; workspace decisions 0133 and 0134
 * rule 3): the person's own schedule blocks in a range of their local days, from their `WorkerScheduleDO` through the
 * session owner's account root (`personSources.ts`), each reduced to its local day and times, a plain label, its
 * state and whether a change waits; never an entry's private detail, an identifier or anyone else's schedule. Read
 * only; a session with an owner only (`needsOwner`).
 */

import { MAX_SCHEDULE_BLOCKS, myScheduleText, NEXT_BLOCKS, type MySchedule, type ScheduleBlockView } from '@cofferdam/tools/catalogue/mySchedule';
import { localOf, rangeWindow, zoneOr, type ScheduleRange } from '@cofferdam/tools/time';

import type { AssignmentView } from '../../services/schedule/store.js';
import type { ToolRunner } from '../types.js';
import { personSourcesOf } from './personSources.js';
import { withPlainZone } from './plainZone.js';

const KIND: Record<AssignmentView['issuer'], string> = { self: 'Own entry', hirer: 'Job', company: 'Company shift' };
const PLACE = { onsite: 'on site', remote: 'remote' } as const;

function labelOf(a: AssignmentView): string {
  const kind = a.issuer === 'self' && a.busy ? 'Busy' : KIND[a.issuer];
  return `${kind}, ${PLACE[a.place]}`;
}

/** The blocks of `assignments` in the window, in the person's zone, start order; `next` keeps the first upcoming ones. */
export function scheduleBlocks(assignments: readonly AssignmentView[], window: { from: number; to: number }, range: ScheduleRange, now: number, zone: string) {
  const all = assignments.flatMap((a) =>
    a.blocks
      .filter((b) => b.end > window.from && b.start < window.to && (range !== 'next' || b.end > now))
      .map((b) => ({ a, b })),
  );
  all.sort((x, y) => x.b.start - y.b.start);
  const picked = range === 'next' ? all.slice(0, NEXT_BLOCKS) : all.slice(0, MAX_SCHEDULE_BLOCKS);
  const blocks: ScheduleBlockView[] = picked.map(({ a, b }) => {
    const s = localOf(b.start, zone);
    const e = localOf(b.end, zone);
    const off = b.marks?.find((m) => m.start < b.end && m.end > b.start)?.kind ?? null;
    return {
      day: s.day,
      weekday: s.weekday,
      start: s.time,
      end: e.time,
      endDay: e.day === s.day ? null : e.day,
      label: labelOf(a),
      state: a.state,
      place: a.place,
      changePending: a.pending.length > 0,
      off,
    };
  });
  return { blocks, count: all.length, truncated: all.length > picked.length && range !== 'next' };
}

export const runMySchedule: ToolRunner<{ range: ScheduleRange }, MySchedule> = async (ctx, input) => {
  if (!ctx.owner) return { ok: false, error: 'owner_required', message: 'This reads the person’s own schedule; it runs only inside their agent.' };
  const now = ctx.deps.now();
  const zone = zoneOr(ctx.owner.zone);
  const window = rangeWindow(input.range, now, zone);
  const sources = personSourcesOf(ctx);
  const read = await sources.schedule(ctx.owner.root, { from: window.from, to: window.to }, now);
  if (!read.ok) {
    return read.reason === 'unprovisioned'
      ? { ok: false, error: 'not_built', message: 'The schedule is not open on this Cofferdam yet.' }
      : { ok: false, error: 'unavailable', message: 'The schedule could not be read just now.' };
  }
  const { blocks, count, truncated } = scheduleBlocks(read.assignments, window, input.range, now, zone);
  const value: MySchedule = { range: input.range, zone, from: window.fromDay, to: window.toDay, blocks, count, truncated };
  // The value keeps the zone id (the card's field); the text the model reads says it in plain words (`plainZone.ts`).
  return { ok: true, value, text: withPlainZone(myScheduleText(value), zone) };
};
