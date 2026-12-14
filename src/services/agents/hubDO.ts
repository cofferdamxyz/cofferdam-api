// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `AgentHubDO`: one SQLite-backed Durable Object per account root (Coworkers' UserHub; workspace decision 0133), named
 * by the lower-cased root, and one named `plane:global` for the plane's run reservations. It holds the agent list
 * against the plan's caps and the reservations; never a name, an instruction or a result. The SQL is in `store.ts`.
 */

import { DurableObject } from 'cloudflare:workers';

import type { Env } from '../../env.js';
import { addHubAgent, hasHubAgent, listHubAgents, migrateHubTables, release, removeHubAgent, reserve, setHubRoutine, type HubAgent } from './store.js';

export class AgentHubDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrateHubTables(this.ctx.storage.sql);
    });
  }

  async list(): Promise<HubAgent[]> {
    return listHubAgents(this.ctx.storage.sql);
  }

  async add(id: string, now: number, max: number): Promise<'ok' | 'agent_limit'> {
    return addHubAgent(this.ctx.storage.sql, id, now, max);
  }

  async has(id: string): Promise<boolean> {
    return hasHubAgent(this.ctx.storage.sql, id);
  }

  async remove(id: string): Promise<boolean> {
    return removeHubAgent(this.ctx.storage.sql, id);
  }

  async setRoutine(id: string, on: boolean, max: number): Promise<'ok' | 'routine_limit' | 'not_found'> {
    return setHubRoutine(this.ctx.storage.sql, id, on, max);
  }

  async reserve(scope: string, id: string, microUsd: number, limit: number | null, used: number, now: number): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => reserve(this.ctx.storage.sql, scope, id, microUsd, limit, used, now));
  }

  async release(scope: string, id: string): Promise<void> {
    release(this.ctx.storage.sql, scope, id);
  }
}
