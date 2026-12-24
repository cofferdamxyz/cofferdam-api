// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `my_jobs()`'s runner (spec: `@cofferdam/tools` `catalogue/myJobs.ts`; workspace decision 0134 rule 3): the person's
 * own jobs and offers (workspace decision 0064 as amended 2026-12-11, decision 0133; the agents review of 2026-12-14,
 * item 1). As a hirer: the jobs it funded and requested, open, waiting for it to award, or
 * awarded. As a worker: the offers waiting for an answer, accepted and waiting on the window, or chosen and waiting on
 * the hirer's award. Each as role, state, title (the plane's reading of the task in the terms), pay in whole units and
 * its token, start and end in the person's zone, scope and the deadline that matters.
 *
 * Read from D1 `WORK_DB` under the hirer's keyed tag and the worker's Work pseudonym (`personSources.ts`), with no
 * settle, so a read never moves a job; a row whose deadline has passed reads as the routes' settle would leave it: an open job
 * whose accept window closed with accepts is `award_due` (until the award deadline, then left out), with none
 * `unfilled`; a lapsed choice or offer is left out. An awarded job stays in the answer while its work is upcoming or
 * ended less than `AWARDED_RECENT_MS` ago, or for that long after the award when the terms name no end, so old finished
 * jobs never crowd it. It never answers an escrow, a job or offer id, a worker, a hirer, an inbox or the terms' thread
 * commitment. Read only; a session with an owner only (`needsOwner`).
 */

import { type JobState, type JobView, type MyJobs } from '@cofferdam/tools/catalogue/myJobs';
import { findIdentifier, streetAddress } from '@cofferdam/tools/identifiers';
import { localStamp, zoneOr, type HirerJobRow, type WorkerOfferRow } from '@cofferdam/tools/time';

import { ESCROW_TOKENS } from '../../services/escrows/create.js';
import { ACCEPT_WINDOW_MS, CHOSEN_TTL_MS } from '../../services/work/jobRequests.js';
import type { ToolRunner } from '../types.js';
import { formatUnits, offerDeadline, personSourcesOf } from './personSources.js';
import { withPlainZone } from './plainZone.js';

/** The decimals of the tokens a job's terms may name, on the chain the escrow route serves (pBRL, Sepolia's BRS, has 18). */
const TERMS_DECIMALS: Record<string, number> = ESCROW_TOKENS;
const TITLE_MAX = 120;
/** How long an awarded job stays in the answer after its work ended (or after the award, when the terms name no end). */
export const AWARDED_RECENT_MS = 3 * 24 * 60 * 60_000;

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

/** The longest a job runs, start to end (cofferdam-app `terms.ts` `MAX_JOB_SECONDS`, the escrow's check-out window). */
const MAX_JOB_MS = 24 * 60 * 60_000;

/** A length in hours: a positive number, or an ISO 8601 duration of hours and minutes (`PT2H`, `PT1H30M`). */
function lengthMs(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v * 3_600_000) : null;
  if (typeof v !== 'string') return null;
  const m = /^PT(?:(\d{1,2})H)?(?:(\d{1,4})M)?$/.exec(v.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const ms = (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60_000;
  return ms > 0 ? ms : null;
}

/**
 * A job's window as UTC milliseconds: the terms' start, and their end, or the start plus the length when they name one
 * and no end (`hours`, or `length` in hours or as a duration). An end that does not follow the start within a day is not
 * read (the app's `endFits`), nor an end without a start.
 */
export function termsWindow(o: Record<string, unknown>): { start: number | null; end: number | null } {
  const start = isoMs(o.start);
  if (start === null) return { start: null, end: null };
  let end = isoMs(o.end);
  if (end === null) {
    const len = lengthMs(o.hours) ?? lengthMs(o.length);
    end = len === null ? null : start + len;
  }
  return { start, end: end !== null && end > start && end - start <= MAX_JOB_MS ? end : null };
}

function termsObject(terms: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(terms);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Unreadable terms still list the job, with nothing of them.
  }
  return {};
}

/** The terms' end as a UTC millisecond, or null when they name none (or cannot be read). */
function endMsOf(terms: string): number | null {
  return termsWindow(termsObject(terms)).end;
}

/** What the agent may read of a job's terms: never the thread commitment, a credential or anything else. */
export function readTerms(terms: string, zone: string): ReadTerms {
  const o = termsObject(terms);
  let title = typeof o.task === 'string' ? Array.from(o.task.replace(/\s+/g, ' ').trim()).slice(0, TITLE_MAX).join('') : '';
  if (!title || findIdentifier(title) || streetAddress(title)) title = 'A job';
  let pay: JobView['pay'] = null;
  const p = o.pay as { amount?: unknown; token?: unknown } | undefined;
  if (p && typeof p.amount === 'string' && /^\d{1,40}$/.test(p.amount) && typeof p.token === 'string' && p.token in TERMS_DECIMALS) {
    pay = { amount: formatUnits(BigInt(p.amount), TERMS_DECIMALS[p.token]!), token: p.token };
  }
  const { start, end } = termsWindow(o);
  const scope = o.scope === 'onsite' || o.scope === 'remote' ? o.scope : null;
  return { title, pay, start: start === null ? null : localStamp(start, zone), end: end === null ? null : localStamp(end, zone), scope };
}

const WEEKDAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** A UTC millisecond as `Mon Dec 14` and `09:00` in the zone. */
function dayAndTime(ms: number, zone: string): { day: string; time: string } {
  const z = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return { day: `${WEEKDAY_SHORT[z.dayOfWeek - 1]} ${MONTH_SHORT[z.month - 1]} ${z.day}`, time: `${pad(z.hour)}:${pad(z.minute)}` };
}

/**
 * A job's window as the text says it, so a model reads the booked hours and never guesses an open end: `Mon Dec 14,
 * 09:00-11:00`, across midnight `Mon Dec 14, 22:00-Tue Dec 15, 02:00`, and with no end in the terms `Mon Dec 14, from
 * 09:00 (the terms set no end time)`. Null without a start.
 */
export function jobWhen(terms: string, zone: string): string | null {
  const { start, end } = termsWindow(termsObject(terms));
  if (start === null) return null;
  const a = dayAndTime(start, zone);
  if (end === null) return `${a.day}, from ${a.time} (the terms set no end time)`;
  const b = dayAndTime(end, zone);
  return b.day === a.day ? `${a.day}, ${a.time}-${b.time}` : `${a.day}, ${a.time}-${b.day}, ${b.time}`;
}

/** The answer's text: one line per job with its window in words (`jobWhen`), then the zone. */
export function jobsText(rows: { view: JobView; when: string | null }[], zone: string): string {
  if (!rows.length) return 'No open jobs or offers.';
  return rows
    .map(({ view: j, when }) => {
      const pay = j.pay ? `, ${j.pay.amount} ${j.pay.token}` : '';
      const at = when ? `, ${when}` : '';
      const due = j.dueBy ? `, due by ${j.dueBy}` : '';
      const accepts = j.accepts !== null && j.accepts > 0 ? `, ${j.accepts} accepted` : '';
      return `- As ${j.role}: ${j.title} (${j.state.replace(/_/g, ' ')}${pay}${at}${due}${accepts})`;
    })
    .concat(`Times in ${zone}.`)
    .join('\n');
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

export const runMyJobs: ToolRunner<Record<string, never>, MyJobs> = async (ctx) => {
  if (!ctx.owner) return { ok: false, error: 'owner_required', message: 'This reads the person’s own jobs; it runs only inside their agent.' };
  const now = ctx.deps.now();
  const zone = zoneOr(ctx.owner.zone);
  const read = await personSourcesOf(ctx).jobs(ctx.owner.root, now);
  if (!read.ok) {
    return read.reason === 'unprovisioned'
      ? { ok: false, error: 'not_built', message: 'Jobs are not open on this Cofferdam yet.' }
      : { ok: false, error: 'unavailable', message: 'Jobs could not be read just now.' };
  }
  const rows = [
    ...read.worker.map((r) => ({ view: workerView(r, now, zone), terms: r.terms })),
    ...read.hirer.map((r) => ({ view: hirerView(r, now, zone), terms: r.terms })),
  ]
    .filter((j): j is { view: JobView; terms: string } => j.view !== null)
    .map((j) => ({ view: j.view, when: jobWhen(j.terms, zone) }));
  const value: MyJobs = { zone, jobs: rows.map((r) => r.view) };
  return { ok: true, value, text: withPlainZone(jobsText(rows, zone), zone) };
};
