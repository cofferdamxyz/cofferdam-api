// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The cron's pass over job requests (`jobRequests.ts` `sweep`): settles the jobs nobody reads (a window closed, a wave
 * expired, a choice past its deadline, each deleting what it held) and deletes ended jobs after their retention. Its
 * log line carries counts only. Unbound `WORK_DB` or a table not yet migrated: nothing, and the line says why.
 */

import type { Env } from '../../env.js';
import { envNotifier } from '../notify.js';
import { D1JobRequestStore, newOfferId } from './jobRequests.js';

export async function runJobsSweep(env: Pick<Env, 'WORK_DB' | 'PUSH_EVENTS'>, now: number): Promise<void> {
  if (!env.WORK_DB) return;
  try {
    const swept = await new D1JobRequestStore(env.WORK_DB, newOfferId, envNotifier(env)).sweep(now);
    console.log(JSON.stringify({ event: 'jobs_sweep', ...swept }));
  } catch (err) {
    console.log(JSON.stringify({ event: 'jobs_sweep', error: err instanceof Error ? err.name : 'error' }));
  }
}
