// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `AccountSuccessionDO`: one SQLite-backed Durable Object per environment
 * holding every account succession (workspace decision 0114;
 * `services/accountSuccession.ts`). Two addresses and a time per row, nothing
 * else: never a nullifier, a key or a handle.
 */

import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env.js';
import { migrateSuccessionTables, sqlSuccessionStore, type AccountSuccessionPort, type RecordResult } from './accountSuccession.js';

export class AccountSuccessionDO extends DurableObject<Env> implements AccountSuccessionPort {
  readonly #store: AccountSuccessionPort;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrateSuccessionTables(this.ctx.storage.sql);
    });
    this.#store = sqlSuccessionStore(this.ctx.storage.sql);
  }

  async record(previous: string, successor: string, now: number): Promise<RecordResult> {
    return this.#store.record(previous, successor, now);
  }

  async previousOf(successor: string): Promise<string | null> {
    return this.#store.previousOf(successor);
  }

  async successorOf(previous: string): Promise<string | null> {
    return this.#store.successorOf(previous);
  }
}
