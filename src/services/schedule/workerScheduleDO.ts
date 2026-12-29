// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `WorkerScheduleDO`: one SQLite-backed Durable Object per schedule key (workspace docs/product/assignments.md §3.2
 * rule 1 and §6; decision 0133), the worker's Assignments and their override logs, every write in one transaction so
 * accepts are serialised. `store.ts` holds the SQL; this class only binds it to `ctx.storage`. Binding
 * `WORKER_SCHEDULE_DO`, migration `v12-worker-schedule`.
 */

import { DurableObject } from 'cloudflare:workers';

import type { Env } from '../../env.js';
import type { ScheduleInput, Window } from './expand.js';
import { migrateScheduleTables, scheduleOn, type AssignmentDraft, type AwardIssuer, type OfferIssuer, type PlanEffect, type Side, type WorkerSchedule } from './store.js';

export class WorkerScheduleDO extends DurableObject<Env> {
  private readonly schedule: WorkerSchedule;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrateScheduleTables(this.ctx.storage.sql);
    });
    this.schedule = scheduleOn(this.ctx.storage.sql, (fn) => this.ctx.storage.transactionSync(fn));
  }

  list(window: Window, now: number) {
    return this.schedule.list(window, now);
  }

  activeDuring(job: ScheduleInput) {
    return this.schedule.activeDuring(job);
  }

  addSelf(draft: AssignmentDraft, id: string, now: number) {
    return this.schedule.addSelf(draft, id, now);
  }

  offer(draft: AssignmentDraft, issuer: OfferIssuer, id: string, now: number) {
    return this.schedule.offer(draft, issuer, id, now);
  }

  award(draft: AssignmentDraft, issuer: AwardIssuer, id: string, now: number) {
    return this.schedule.award(draft, issuer, id, now);
  }

  accept(id: string, now: number) {
    return this.schedule.accept(id, now);
  }

  decline(id: string, now: number) {
    return this.schedule.decline(id, now);
  }

  propose(id: string, side: Side, effect: PlanEffect, now: number) {
    return this.schedule.propose(id, side, effect, now);
  }

  answer(id: string, seq: number, side: Side, accept: boolean, now: number) {
    return this.schedule.answer(id, seq, side, accept, now);
  }
}
