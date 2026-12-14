// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `my_jobs()`: the person's own jobs and offers (workspace decision 0064 as amended 2026-12-11, decision 0133; the
 * agents review of 2026-12-14, item 1). As a hirer: the jobs it funded and requested, open, waiting for it to award, or
 * awarded. As a worker: the offers waiting for an answer, accepted and waiting on the window, or chosen and waiting on
 * the hirer's award. Each as role, state, title (the plane's reading of the task in the terms), pay in whole units and
 * its token, start and end in the person's zone, scope and the deadline that matters.
 *
 * Read from D1 `WORK_DB` under the hirer's keyed tag and the worker's Work pseudonym (`person.ts`), with no settle, so
 * a read never moves a job; a row whose deadline has passed reads as the routes' settle would leave it: an open job
 * whose accept window closed with accepts is `award_due` (until the award deadline, then left out), with none
 * `unfilled`; a lapsed choice or offer is left out. An awarded job stays in the answer while its work is upcoming or
 * ended less than `AWARDED_RECENT_MS` ago, or for that long after the award when the terms name no end, so old finished
 * jobs never crowd it. It never answers an escrow, a job or offer id, a worker, a hirer, an inbox or the terms' thread
 * commitment. Read only; an agent's own call only (`needsOwner`).
 */

import { ACCEPT_WINDOW_MS, CHOSEN_TTL_MS } from '../services/work/jobRequests.js';
import { findIdentifier, streetAddress } from './identifiers.js';
import { formatUnits, localStamp, offerDeadline, personSourcesOf, zoneOr, type HirerJobRow, type WorkerOfferRow } from './person.js';
import type { JsonSchema } from './schema.js';
import type { ToolDef } from './types.js';

/** The decimals of the tokens a job's terms may name (cofferdam-app `src/lib/work/terms.ts`). */
const TERMS_DECIMALS: Record<string, number> = { USDC: 6, BRS: 6 };
const TITLE_MAX = 120;
/** How long an awarded job stays in the answer after its work ended (or after the award, when the terms name no end). */
export const AWARDED_RECENT_MS = 3 * 24 * 60 * 60_000;

export const JOB_STATES = [
  // hirer
  'open',
  'choosing',
  'award_due',
  'awarded',
  'unfilled',
  // worker
  'offer_to_answer',
  'accepted_waiting',
  'chosen_waiting_award',
] as const;
export type JobState = (typeof JOB_STATES)[number];

export interface JobView {
  role: 'hirer' | 'worker';
  state: JobState;
  title: string;
  pay: { amount: string; token: string } | null;
  start: string | null;
  end: string | null;
  scope: 'onsite' | 'remote' | null;
  /** By when the person must act (answer, award) or the window closes, local; null when nothing is due. */
  dueBy: string | null;
  /** For an open job: how many workers accepted so far. */
  accepts: number | null;
}

export interface MyJobs {
  zone: string;
  jobs: JobView[];
}

interface ReadTerms {
  title: string;
  pay: JobView['pay'];
  start: string | null;
  end: string | null;
  scope: JobView['scope'];
}

const isoMs = (v: unknown): number | null => {
  if (typeof v !== 'string') return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
};

/** The terms' end as a UTC millisecond, or null when they name none (or cannot be read). */
function endMsOf(terms: string): number | null {
  try {
    const parsed: unknown = JSON.parse(terms);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? isoMs((parsed as Record<string, unknown>).end) : null;
  } catch {
    return null;
  }
}

/** What the agent may read of a job's terms: never the thread commitment, a credential or anything else. */
export function readTerms(terms: string, zone: string): ReadTerms {
  let o: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(terms);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) o = parsed as Record<string, unknown>;
  } catch {
    // Unreadable terms still list the job, with nothing of them.
  }
  let title = typeof o.task === 'string' ? Array.from(o.task.replace(/\s+/g, ' ').trim()).slice(0, TITLE_MAX).join('') : '';
  if (!title || findIdentifier(title) || streetAddress(title)) title = 'A job';
  let pay: JobView['pay'] = null;
  const p = o.pay as { amount?: unknown; token?: unknown } | undefined;
  if (p && typeof p.amount === 'string' && /^\d{1,40}$/.test(p.amount) && typeof p.token === 'string' && p.token in TERMS_DECIMALS) {
    pay = { amount: formatUnits(BigInt(p.amount), TERMS_DECIMALS[p.token]!), token: p.token };
  }
  const start = isoMs(o.start);
  const end = isoMs(o.end);
  const scope = o.scope === 'onsite' || o.scope === 'remote' ? o.scope : null;
  return { title, pay, start: start === null ? null : localStamp(start, zone), end: end === null ? null : localStamp(end, zone), scope };
}

function hirerView(r: HirerJobRow, now: number, zone: string): JobView | null {
  const t = readTerms(r.terms, zone);
  const base = { role: 'hirer' as const, ...t, accepts: null };
  if (r.state === 'awarded') {
    const end = endMsOf(r.terms);
    const since = end ?? r.endedAt ?? r.createdAt;
    return since > now - AWARDED_RECENT_MS ? { ...base, state: 'awarded', dueBy: null } : null;
  }
  if (r.state === 'chosen') {
    const by = (r.chosenAt ?? r.createdAt) + CHOSEN_TTL_MS;
    return by > now ? { ...base, state: 'award_due', dueBy: localStamp(by, zone) } : null;
  }
  if (r.firstAcceptAt !== null) {
    const windowEnd = r.firstAcceptAt + ACCEPT_WINDOW_MS;
    if (windowEnd > now) return { ...base, state: 'choosing', dueBy: localStamp(windowEnd, zone), accepts: r.accepts };
    // The window closed: the routes' settle chooses the best accept (the hirer must award) or, with none left, closes
    // the job unfilled. The choice is made at the settle, so its award deadline is at the earliest the window's end
    // plus `CHOSEN_TTL_MS`; past it the choice has lapsed and the job is left out.
    if (r.accepts <= 0) return { ...base, state: 'unfilled', dueBy: null, accepts: 0 };
    const by = windowEnd + CHOSEN_TTL_MS;
    return by > now ? { ...base, state: 'award_due', dueBy: localStamp(by, zone), accepts: null } : null;
  }
  if (r.expiresAt <= now) return { ...base, state: 'unfilled', dueBy: null, accepts: 0 };
  return { ...base, state: 'open', dueBy: localStamp(r.expiresAt, zone), accepts: r.accepts };
}

const WORKER_STATE: Record<WorkerOfferRow['state'], JobState> = { offered: 'offer_to_answer', accepted: 'accepted_waiting', chosen: 'chosen_waiting_award' };

function workerView(r: WorkerOfferRow, now: number, zone: string): JobView | null {
  const by = offerDeadline(r);
  // Past its deadline the offer is settled at the next read of the routes; the agent leaves it out rather than guess.
  if (by <= now) return null;
  return { role: 'worker', state: WORKER_STATE[r.state], ...readTerms(r.terms, zone), dueBy: localStamp(by, zone), accepts: null };
}

function textOf(v: MyJobs): string {
  if (!v.jobs.length) return 'No open jobs or offers.';
  return v.jobs
    .map((j) => {
      const pay = j.pay ? `, ${j.pay.amount} ${j.pay.token}` : '';
      const when = j.start ? `, starts ${j.start}${j.end ? ` until ${j.end}` : ''}` : '';
      const due = j.dueBy ? `, due by ${j.dueBy}` : '';
      const accepts = j.accepts !== null && j.accepts > 0 ? `, ${j.accepts} accepted` : '';
      return `- As ${j.role}: ${j.title} (${j.state.replace(/_/g, ' ')}${pay}${when}${due}${accepts})`;
    })
    .concat(`Times in ${v.zone}.`)
    .join('\n');
}

const INPUT: JsonSchema = { type: 'object', additionalProperties: false, properties: {} };

const JOB: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['role', 'state', 'title', 'pay', 'start', 'end', 'scope', 'dueBy', 'accepts'],
  properties: {
    role: { type: 'string', enum: ['hirer', 'worker'] },
    state: { type: 'string', enum: [...JOB_STATES] },
    title: { type: 'string' },
    pay: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['amount', 'token'],
      properties: { amount: { type: 'string' }, token: { type: 'string' } },
    },
    start: { type: ['string', 'null'] },
    end: { type: ['string', 'null'] },
    scope: { type: ['string', 'null'], enum: ['onsite', 'remote', null] },
    dueBy: { type: ['string', 'null'] },
    accepts: { type: ['integer', 'null'] },
  },
};

export const MY_JOBS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['zone', 'jobs'],
  properties: { zone: { type: 'string' }, jobs: { type: 'array', items: JOB } },
};

export const myJobs: ToolDef<Record<string, never>, MyJobs> = {
  name: 'my_jobs',
  title: 'My jobs and offers',
  description:
    'Reads the person’s own jobs and offers: as a hirer, the jobs they requested (open, choosing among accepts, waiting for them to award, awarded, unfilled); as a worker, the offers to answer, accepted, or chosen and waiting for the award. Each with its title, pay and token, start and end in the person’s time zone, scope and the deadline that matters. It never shows who the other side is, an identifier or an escrow, and never accepts, declines, awards or changes anything.',
  mark: 'read',
  budget: 'none',
  card: null,
  audience: 'signed_in',
  needsOwner: true,
  inputSchema: INPUT,
  outputSchema: MY_JOBS_SCHEMA,
  async run(ctx) {
    if (!ctx.owner) return { ok: false, error: 'owner_required', message: 'This reads the person’s own jobs; it runs only inside their agent.' };
    const now = ctx.deps.now();
    const zone = zoneOr(ctx.owner.zone);
    const read = await personSourcesOf(ctx).jobs(ctx.owner.root, now);
    if (!read.ok) {
      return read.reason === 'unprovisioned'
        ? { ok: false, error: 'not_built', message: 'Jobs are not open on this Cofferdam yet.' }
        : { ok: false, error: 'unavailable', message: 'Jobs could not be read just now.' };
    }
    const jobs = [
      ...read.worker.map((r) => workerView(r, now, zone)),
      ...read.hirer.map((r) => hirerView(r, now, zone)),
    ].filter((j): j is JobView => j !== null);
    const value: MyJobs = { zone, jobs };
    return { ok: true, value, text: textOf(value) };
  },
};
