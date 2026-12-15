// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The executors (workspace decision 0134 rule 3): one runner per spec of `@cofferdam/tools`' `CATALOGUE`, keyed by
 * the spec's name. A spec is everything a consumer is told about a tool; its runner is what only the plane can do (the
 * stores, the person's records, the models). `test/toolRunners.test.ts` holds the bijection: exactly one runner per
 * spec and one spec per runner, so a tool is added as a spec in the package and a runner here, in one change.
 */

import type { ToolRunner } from '../types.js';
import { runBrowse } from './browse.js';
import { runDraftJob } from './draftJob.js';
import { runExplain } from './explain.js';
import { runHandOff } from './handOff.js';
import { runGetPlan, runGetUnlocks, runGetUsage } from './ledger.js';
import { runMyJobs } from './myJobs.js';
import { runMyPayments } from './myPayments.js';
import { runMySchedule } from './mySchedule.js';
import { runWebRead } from './webRead.js';

/** Every runner, by its spec's name. */
export const RUNNERS: Readonly<Record<string, ToolRunner<never, unknown>>> = {
  draft_job: runDraftJob,
  explain: runExplain,
  hand_off: runHandOff,
  get_unlocks: runGetUnlocks,
  get_plan: runGetPlan,
  get_usage: runGetUsage,
  my_schedule: runMySchedule,
  my_jobs: runMyJobs,
  my_payments: runMyPayments,
} as Readonly<Record<string, ToolRunner<never, unknown>>>;

/**
 * The runners of `@cofferdam/tools`' `GATED_CATALOGUE` (contract 1.1.0): tools behind a flag, never listed by the
 * gateway from `RUNNERS`: `browse` (workspace decision 0136, behind `COMPUTER_USE`), driven by the agents' loop and never
 * listed, and `web_read` (the founder, 2026-12-15, behind `WEB_READ`), which the gateway lists and runs only for a
 * session opened with it (`ToolSession.gated`), against the plane's copy of its spec (`services/web/contract.ts`
 * `WEB_SPECS`) while the package's pin is still at 1.0.0.
 */
export const GATED_RUNNERS: Readonly<Record<string, ToolRunner<never, unknown>>> = {
  browse: runBrowse,
  web_read: runWebRead,
} as Readonly<Record<string, ToolRunner<never, unknown>>>;
