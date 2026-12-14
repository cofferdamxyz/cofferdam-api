// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `my_schedule(range)`: the person's own schedule blocks for today, tomorrow, the seven days from today, or the next one
 * (workspace decision 0133 rule 4; the agents review of 2026-12-14, item 1). The blocks come from the person's
 * `WorkerScheduleDO` (`person.ts`), which the plane expands; this tool turns each into the person's local day and
 * times with a plain label (a job, an own entry, busy, a company shift; on site or remote), its state and whether a
 * change waits. It never answers an Assignment id, a block key, the log's hash or the sealed detail, which the plane
 * never opens. Read only; an agent's own call only (`needsOwner`).
 */

import type { AssignmentView } from '../services/schedule/store.js';
import { localOf, personSourcesOf, rangeWindow, SCHEDULE_RANGES, zoneOr, type ScheduleRange } from './person.js';
import type { JsonSchema } from './schema.js';
import type { ToolDef } from './types.js';

/** The most blocks one answer carries. */
export const MAX_SCHEDULE_BLOCKS = 40;
/** How many blocks `next` answers. */
export const NEXT_BLOCKS = 3;

export interface ScheduleBlockView {
  day: string;
  weekday: string;
  start: string;
  end: string;
  /** The local day the block ends on, when it is not the day it starts. */
  endDay: string | null;
  label: string;
  state: string;
  place: 'onsite' | 'remote';
  changePending: boolean;
  /** Leave or absence marked over the block, or null. */
  off: 'leave' | 'absence' | null;
}

export interface MySchedule {
  range: ScheduleRange;
  zone: string;
  from: string;
  to: string;
  blocks: ScheduleBlockView[];
  count: number;
  truncated: boolean;
}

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

function textOf(v: MySchedule): string {
  if (!v.blocks.length) {
    return v.range === 'next' ? `Nothing on the schedule in the next 30 days (${v.zone}).` : `Nothing on the schedule from ${v.from} to ${v.to} (${v.zone}).`;
  }
  const lines = v.blocks.map((b) => {
    const until = b.endDay ? `${b.endDay} ${b.end}` : b.end;
    const extra = [b.state, b.changePending ? 'change pending' : null, b.off].filter(Boolean).join(', ');
    return `- ${b.weekday} ${b.day} ${b.start}–${until}: ${b.label} (${extra})`;
  });
  const head = v.range === 'next' ? `Next on the schedule (${v.zone}):` : `Schedule from ${v.from} to ${v.to} (${v.zone}):`;
  return [head, ...lines, ...(v.truncated ? [`…and ${v.count - v.blocks.length} more.`] : [])].join('\n');
}

const INPUT: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['range'],
  properties: {
    range: { type: 'string', enum: [...SCHEDULE_RANGES], description: 'today, tomorrow, week (the seven days from today) or next (the next blocks coming up).' },
  },
};

const BLOCK: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['day', 'weekday', 'start', 'end', 'endDay', 'label', 'state', 'place', 'changePending', 'off'],
  properties: {
    day: { type: 'string' },
    weekday: { type: 'string' },
    start: { type: 'string' },
    end: { type: 'string' },
    endDay: { type: ['string', 'null'] },
    label: { type: 'string' },
    state: { type: 'string' },
    place: { type: 'string', enum: ['onsite', 'remote'] },
    changePending: { type: 'boolean' },
    off: { type: ['string', 'null'], enum: ['leave', 'absence', null] },
  },
};

export const MY_SCHEDULE_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['range', 'zone', 'from', 'to', 'blocks', 'count', 'truncated'],
  properties: {
    range: { type: 'string', enum: [...SCHEDULE_RANGES] },
    zone: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    blocks: { type: 'array', items: BLOCK, maxItems: MAX_SCHEDULE_BLOCKS },
    count: { type: 'integer' },
    truncated: { type: 'boolean' },
  },
};

export const mySchedule: ToolDef<{ range: ScheduleRange }, MySchedule> = {
  name: 'my_schedule',
  title: 'My schedule',
  description:
    'Reads the person’s own schedule: the blocks of today, tomorrow, the seven days from today, or the next ones coming up, each with its local day and times in the person’s time zone, a plain label (a job, an own entry, busy, a company shift; on site or remote), its state and whether a change is waiting. It never shows the private detail of an entry, an identifier or anyone else’s schedule, and never changes anything.',
  mark: 'read',
  budget: 'none',
  card: null,
  audience: 'signed_in',
  needsOwner: true,
  inputSchema: INPUT,
  outputSchema: MY_SCHEDULE_SCHEMA,
  async run(ctx, input) {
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
    return { ok: true, value, text: textOf(value) };
  },
};
