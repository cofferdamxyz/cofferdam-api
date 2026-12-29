// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * How many jobs a worker may hold at once (workspace `docs/product/work-wallet.md`, Concurrency cap; decision 0060
 * rule 10; decision 0110 question 6).
 *
 * - **The limit.** It starts at `FIRST_LIMIT`. Every `CLEAN_JOBS_PER_STEP` clean jobs add one, up to `TOP_LIMIT`. A lost
 *   dispute or a no-show takes steps off again, never below `LOWEST_LIMIT`, and clean jobs after it add them back. A
 *   direct job never adds (decision 0061 rule 4).
 * - **What counts as active.** A job the worker accepted or was awarded, only during its blocks (`activeDuring` in `schedule/store.ts`). So the
 *   question is always about the time of the job asked for, not about the moment of asking.
 * - **Whose jobs.** One schedule's: its key is made from the Work pseudonym of the account's root, and neither a profile
 *   nor a session is part of it, so all of an account's profiles and sessions share one count.
 * - **The record** is the caller's to give. With none, the worker is new.
 *
 * Nothing calls this yet, and it writes no log line.
 */

import type { ScheduleInput } from '../schedule/expand.js';
import type { ScheduleResult, WorkerSchedule } from '../schedule/store.js';

/** A new worker's limit. */
export const FIRST_LIMIT = 1;
/** Clean jobs that add one to it. */
export const CLEAN_JOBS_PER_STEP = 3;
/** The highest limit. */
export const TOP_LIMIT = 5;
/** The lowest a record can bring it to. */
export const LOWEST_LIMIT = 1;
/** How far one lost dispute lowers it. */
export const LOST_DISPUTE_STEPS = 1;
/** How far one no-show lowers it. */
export const NO_SHOW_STEPS = 1;

/** How one job ended for its worker. A job has one outcome: a no-show that was also disputed is one entry, not two. */
export interface JobOutcome {
  result: 'clean' | 'lost_dispute' | 'no_show';
  /** The hirer named the worker before funding (decision 0061). */
  direct?: boolean;
}

/**
 * The limit a record gives, its outcomes oldest first. It is a running count of clean jobs: held at what `TOP_LIMIT`
 * needs, so a bad job lowers the limit of a long record as it does a short one, and at what `LOWEST_LIMIT` needs.
 */
export function limitOf(record: readonly JobOutcome[]): number {
  const most = (TOP_LIMIT - FIRST_LIMIT) * CLEAN_JOBS_PER_STEP;
  const least = (LOWEST_LIMIT - FIRST_LIMIT) * CLEAN_JOBS_PER_STEP;
  let clean = 0;
  for (const { result, direct } of record) {
    if (result === 'clean') clean += direct ? 0 : 1;
    else clean -= (result === 'no_show' ? NO_SHOW_STEPS : LOST_DISPUTE_STEPS) * CLEAN_JOBS_PER_STEP;
    clean = Math.min(most, Math.max(least, clean));
  }
  return FIRST_LIMIT + Math.floor(clean / CLEAN_JOBS_PER_STEP);
}

/**
 * Whether a worker may take one more job with this schedule: `room` when fewer than `limit` of their jobs are active at
 * every moment of it. `active` is the most at any one moment. Asked before the job is firm: one already accepted has its
 * place and would count itself.
 *
 * It reads and reserves nothing. A caller that commits the time compares `activeDuring` with the limit inside its own
 * transaction on the schedule, or two jobs asked for at once could both find room.
 */
export async function roomForJob(schedule: WorkerSchedule, job: ScheduleInput, record: readonly JobOutcome[] = []): Promise<ScheduleResult<{ room: boolean; active: number; limit: number }>> {
  const counted = await schedule.activeDuring(job);
  if (!counted.ok) return counted;
  const limit = limitOf(record);
  return { ok: true, room: counted.active < limit, active: counted.active, limit };
}
