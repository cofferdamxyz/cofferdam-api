// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `VaultQuotaDO`: one SQLite-backed Durable Object per account, named by its
 * lower-cased address (workspace decision 0112): the ledger of what the
 * account's Vault prefix holds and its puts and listings of the day. `vault/quota.ts` holds
 * the ledger and the client. Keys and sizes only: never a byte, a key that
 * opens one, or a plaintext.
 */

import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env.js';
import { VaultLedger, type ListCounted, type Reserved, type VaultLimits } from './vault/quota.js';
import { envVaultStore } from './vault/store.js';

export class VaultQuotaDO extends DurableObject<Env> {
  private readonly ledger: VaultLedger;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ledger = new VaultLedger(ctx.storage, (opts) => {
      const store = envVaultStore(env);
      if (!store) throw new Error('VaultUnbound');
      return store.list(opts);
    });
  }

  async reserve(prefix: string, key: string, size: number, limits: VaultLimits, now: number): Promise<Reserved> {
    return this.ledger.reserve(prefix, key, size, limits, now);
  }

  async commit(id: number, key: string, size: number): Promise<void> {
    this.ledger.commit(id, key, size);
  }

  async cancel(id: number): Promise<void> {
    this.ledger.cancel(id);
  }

  async fail(id: number, now: number): Promise<void> {
    this.ledger.fail(id, now);
  }

  async beginDelete(key: string, now: number): Promise<number> {
    return this.ledger.beginDelete(key, now);
  }

  async finishDelete(id: number, key: string): Promise<void> {
    this.ledger.finishDelete(id, key);
  }

  async countList(limits: VaultLimits, now: number): Promise<ListCounted> {
    return this.ledger.countList(limits, now);
  }

  async beginWipe(now: number): Promise<number> {
    return this.ledger.beginWipe(now);
  }

  async finishWipe(id: number, whole: boolean): Promise<void> {
    this.ledger.finishWipe(id, whole);
  }
}
