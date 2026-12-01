// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `OnrampDO`: one SQLite-backed Durable Object per environment with the card
 * ramp's records (`onramp/store.ts` says what they are and what they never
 * hold). It calls nobody. Its daily alarm drops what is past its time, with or
 * without traffic.
 */

import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env.js';
import type { OnrampStatus } from './onramp/client.js';
import type { OnrampStore } from './onramp/config.js';
import { followOrder, freeSlot, migrateOnrampTables, noRoom, recordOrder, refOf, rowOf, settleSlot, sweepOrders, takeQuote, takeSlot, withholdSlot, type OnrampNoRoom, type OnrampPlace, type OnrampRow, type OnrampSettled } from './onramp/store.js';

const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;

export class OnrampDO extends DurableObject<Env> implements OnrampStore {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrateOnrampTables(this.ctx.storage.sql);
    });
  }

  async ref(identity: string): Promise<string> {
    const ref = this.ctx.storage.transactionSync(() => refOf(this.ctx.storage.sql, identity, Date.now()));
    await this.#armSweep();
    return ref;
  }

  async noRoom(identity: string, cents: number, dayCents: number): Promise<OnrampNoRoom | null> {
    return noRoom(this.ctx.storage.sql, identity, cents, dayCents, Date.now());
  }

  async takeQuote(identity: string, cents: number, dayCents: number): Promise<OnrampNoRoom | null> {
    const full = this.ctx.storage.transactionSync(() => takeQuote(this.ctx.storage.sql, identity, cents, dayCents, Date.now()));
    await this.#armSweep();
    return full;
  }

  async take(identity: string, cents: number, dayCents: number): Promise<OnrampPlace> {
    const place = this.ctx.storage.transactionSync(() => takeSlot(this.ctx.storage.sql, identity, cents, dayCents, Date.now()));
    await this.#armSweep();
    return place;
  }

  async settle(slot: string, totalCents: number, dayCents: number): Promise<OnrampSettled> {
    return this.ctx.storage.transactionSync(() => settleSlot(this.ctx.storage.sql, slot, totalCents, dayCents, Date.now()));
  }

  async withhold(slot: string): Promise<void> {
    withholdSlot(this.ctx.storage.sql, slot);
  }

  async free(slot: string): Promise<void> {
    freeSlot(this.ctx.storage.sql, slot);
  }

  async record(orderId: string, identity: string, ref: string, status: OnrampStatus): Promise<void> {
    recordOrder(this.ctx.storage.sql, orderId, identity, ref, status, Date.now());
    await this.#armSweep();
  }

  async row(orderId: string): Promise<OnrampRow | null> {
    return rowOf(this.ctx.storage.sql, orderId);
  }

  async follow(orderId: string, status: OnrampStatus): Promise<OnrampStatus | null> {
    return this.ctx.storage.transactionSync(() => followOrder(this.ctx.storage.sql, orderId, status, Date.now()));
  }

  override async alarm(): Promise<void> {
    if (sweepOrders(this.ctx.storage.sql, Date.now())) await this.ctx.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
  }

  async #armSweep(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
  }
}
