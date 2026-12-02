// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `SpentTokensDO`: SQLite-backed objects per key epoch, sixteen of them (`epoch:<n>:<first hex digit of the spent
 * key>`, so one epoch's uploads are not one object's), holding the tokens of that epoch already spent at the gate. A Durable Object, never KV, so two uploads with one token cannot both pass. Once the epoch's tokens are dead
 * (a day after its end) the alarm empties the object.
 */

import { DurableObject } from 'cloudflare:workers';

import { migrateSpent, spend, unspend } from './spentStore.js';

const DAY_MS = 86_400_000;

export class SpentTokensDO extends DurableObject {
  /** True when `key` was not spent before; `dieAt` is the epoch's end. */
  async spend(key: string, dieAt: number): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    // After the alarm's deleteAll the table is gone; a late call finds it again.
    migrateSpent(sql);
    const fresh = spend(sql, key);
    if (fresh && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(dieAt + DAY_MS);
    return fresh;
  }

  async unspend(key: string): Promise<void> {
    const sql = this.ctx.storage.sql;
    migrateSpent(sql);
    unspend(sql, key);
  }

  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
