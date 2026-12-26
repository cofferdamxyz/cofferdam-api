// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The cron's pass over job requests (`jobRequests.ts` `sweep`): settles the jobs nobody reads (a window closed, a wave
 * expired, a choice past its deadline, each deleting what it held) and deletes ended jobs after their retention. Then,
 * for a hirer's phone that never asks again, it lands the awards Base shows (`jobAward.ts` `runAwards`); after the
 * sweep, so a slow chain never holds a deletion back. Its log lines carry counts only. Unbound `WORK_DB` or a table not
 * yet migrated: nothing, and the line says why.
 */

import type { Env } from '../../env.js';
import { envNotifier } from '../notify.js';
import { rpcEscrowReader, runAwards, type AwardDeps, type AwardEnv, type EscrowReader } from './jobAward.js';
import { D1JobRequestStore, newOfferId } from './jobRequests.js';

export type JobsSweepEnv = AwardEnv & Pick<Env, 'PUSH_EVENTS' | 'BASE_SEPOLIA_RPC_URL' | 'BASE_RPC_URL' | 'BASE_MAINNET_ENABLED'>;

export async function runJobsSweep(env: JobsSweepEnv, now: number, read: EscrowReader = rpcEscrowReader(env), deps: AwardDeps = {}): Promise<void> {
  if (!env.WORK_DB) return;
  const jobs = new D1JobRequestStore(env.WORK_DB, newOfferId, envNotifier(env));
  const failed = (event: string, err: unknown) => console.log(JSON.stringify({ event, error: err instanceof Error ? err.name : 'error' }));
  try {
    const swept = await jobs.sweep(now);
    console.log(JSON.stringify({ event: 'jobs_sweep', ...swept }));
  } catch (err) {
    failed('jobs_sweep', err);
  }
  try {
    const run = await runAwards(env, jobs, read, now, deps);
    if (Object.values(run).some((n) => n > 0)) console.log(JSON.stringify({ event: 'job_awards', ...run }));
  } catch (err) {
    failed('job_awards', err);
  }
}
