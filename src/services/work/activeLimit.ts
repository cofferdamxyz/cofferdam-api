// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * How many jobs a worker may hold at once, from how their earlier ones ended (workspace `docs/product/work-wallet.md`,
 * Concurrency cap; decision 0060 rule 10).
 *
 * It starts at `FIRST_LIMIT`. Every `CLEAN_JOBS_PER_STEP` clean matched jobs add one, up to `TOP_LIMIT`. A lost dispute or
 * a no-show takes steps off, never below `LOWEST_LIMIT`. No other clean job adds, a direct one included (decision 0061
 * rule 4).
 *
 * The jobs it is compared with are `activeDuring`'s (`schedule/store.ts`), which also says what whoever enforces it must
 * build. The record is the caller's to give, for the account whose schedule is asked. Nothing calls this yet, and it
 * writes no log line.
 */

/** A new worker's limit, and an empty record's. */
export const FIRST_LIMIT = 1;
/** Clean matched jobs that add one to it. */
export const CLEAN_JOBS_PER_STEP = 3;
/** The highest limit. */
export const TOP_LIMIT = 5;
/** The lowest a record can bring it to. */
export const LOWEST_LIMIT = 1;
/** How far one lost dispute lowers it. */
export const LOST_DISPUTE_STEPS = 1;
/** How far one no-show lowers it. */
export const NO_SHOW_STEPS = 1;

/**
 * How one job ended for its worker. The caller owes one entry per job, a no-show that was also disputed included: an entry
 * names no job, so the same one given twice counts twice.
 */
export interface JobOutcome {
  result: 'clean' | 'lost_dispute' | 'no_show';
  /** `matched`: Cofferdam found the worker. `direct`: the hirer named them (decision 0061). `other`: neither, or not known. */
  kind: 'matched' | 'direct' | 'other';
}

/**
 * The limit a record gives, its outcomes oldest first: the same ones in another order may give another limit.
 *
 * It is a running count of clean matched jobs. A bad job takes `CLEAN_JOBS_PER_STEP` off it for each step, and what is
 * left still counts: five clean and one lost leave two, so one more clean job adds the step again. The count stops at
 * what `TOP_LIMIT` needs, so a bad job lowers the limit of a long record as it does a short one, and at what
 * `LOWEST_LIMIT` needs, so no debt is left.
 *
 * Throws on a result it does not know: it can pass neither as a clean job nor as a bad one.
 */
export function limitOf(record: readonly JobOutcome[]): number {
  const most = (TOP_LIMIT - FIRST_LIMIT) * CLEAN_JOBS_PER_STEP;
  const least = (LOWEST_LIMIT - FIRST_LIMIT) * CLEAN_JOBS_PER_STEP;
  let clean = 0;
  for (const { result, kind } of record) {
    if (result === 'clean') clean += kind === 'matched' ? 1 : 0;
    else if (result === 'lost_dispute') clean -= LOST_DISPUTE_STEPS * CLEAN_JOBS_PER_STEP;
    else if (result === 'no_show') clean -= NO_SHOW_STEPS * CLEAN_JOBS_PER_STEP;
    else throw new TypeError('unknown job outcome');
    clean = Math.min(most, Math.max(least, clean));
  }
  return FIRST_LIMIT + Math.floor(clean / CLEAN_JOBS_PER_STEP);
}
