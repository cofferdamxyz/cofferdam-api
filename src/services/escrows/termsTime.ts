// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A job's time, as its terms say it and its escrow holds it (workspace decisions 0128 and 0129; the overnight build of
 * 2026-12-14, Instant jobs with date and time locks). The terms (`cofferdam-app` `src/lib/work/terms.ts`) carry `start`
 * and, since 2026-12-14, `end`, each ISO 8601 with its offset or null (terms written before read `end` as null); the
 * escrow holds only the start (`jobStartTime`, 0 for none) and its windows: a check-in deadline of the start plus
 * `checkInTimeout`, and the worker's claim `checkOutTimeout` after a check-in.
 *
 * Before a funded job is offered, the plane checks that the terms and the escrow agree on the start, that the end comes
 * after it and no later than the check-out window allows (past it the worker may claim before the job ends), and that
 * the start has not passed: nobody is offered a job whose time is already gone. Pure.
 */

/** ISO 8601 with a time and an offset (`Z` or `±hh:mm`), as the phone writes it. */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export interface TermsTime {
  /** Unix seconds, or null when the terms set no start. */
  start: number | null;
  /** Unix seconds, or null when the terms set no length. */
  end: number | null;
}

const secondsOf = (v: unknown): number | null | 'bad' => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !ISO_WITH_OFFSET.test(v)) return 'bad';
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 'bad';
};

/** The terms' start and end, or null when either is out of shape or an end comes without a start. */
export function readTermsTime(terms: string): TermsTime | null {
  let o: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(terms);
    if (!parsed || typeof parsed !== 'object') return null;
    o = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const start = secondsOf(o.start);
  const end = secondsOf(o.end);
  if (start === 'bad' || end === 'bad') return null;
  if (end !== null && start === null) return null;
  return { start, end };
}

export type TermsTimeRefusal =
  /** The terms' time is out of shape, or their start is not the escrow's. */
  | 'terms_time'
  /** The end is not after the start, or later than the escrow's check-out window allows. */
  | 'length'
  /** The start has passed: the job is not offered. */
  | 'start_passed';

/** Whether a funded job's terms agree with its escrow's time, and the start is still ahead; `nowS` in unix seconds. */
export function checkTermsTime(
  terms: string,
  escrow: { jobStartTime: bigint; checkOutTimeout: number },
  nowS: number,
): TermsTimeRefusal | null {
  const time = readTermsTime(terms);
  if (!time) return 'terms_time';
  if (BigInt(time.start ?? 0) !== escrow.jobStartTime) return 'terms_time';
  if (time.start !== null && time.end !== null && (time.end <= time.start || time.end - time.start > escrow.checkOutTimeout)) return 'length';
  if (time.start !== null && time.start <= nowS) return 'start_passed';
  return null;
}
