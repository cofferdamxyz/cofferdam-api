// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * What the plane keeps of the card ramp, and nothing else, as SQL for
 * `OnrampDO` (run on `node:sqlite` in the tests):
 *
 * - `identity → ref, asked`: the random part of `partnerUserRef`, made when the
 *   phone first asks for it or orders, and kept while the identity has an order
 *   and at least a day after it was last asked for (the sweep is daily), so a statement signed over it
 *   still holds. Never an account, a handle or a nullifier.
 * - `orderId → identity, sent reference, status, created, updated`: so a status
 *   read answers the order's owner alone and a webhook finds its row. The
 *   reference as sent says whether it was a test order, whatever the plane's
 *   switch says later.
 *
 * - `slot → identity, time`: an order's place among the identity's
 *   `ONRAMP_DAILY_ORDERS`. It counts for `ONRAMP_DAY_MS` and goes at the daily
 *   sweep after that, 48 hours at most.
 *
 * **The daily limit** (the founder, 2026-11-30: 3 orders a day per person). A
 * day is the 24 hours before the request ("rolling 24 hours, count only
 * accepted orders", the founder, 2026-12-01), so no midnight gives six. A place
 * is taken before anything is asked of Coinbase, in one transaction, so
 * concurrent orders never pass the limit, and given back when there is surely
 * no order: the destination was not proven, the request was never sent, or
 * Coinbase refused it (`noOrderMade`). It is kept when Coinbase may have made one (no answer, a
 * 408, a 409, a redirect, a 5xx), when it made one we refused (over the cap, a failed check), and for an
 * order never paid, or when it could not be given back. Nothing else frees one:
 * not the sweep of a reference or an order, and not a deletion of the person's
 * records, if one is ever built. A new `ONRAMP_IDENTITY_KEY` restarts every
 * count, since it changes every identity here.
 *
 * Never the destination address, an amount, the payment link, a transaction
 * hash, an IP or `userAuthToken`. The identity is a keyed hash of the account
 * under a key of the ramp's own. It joins an identity to a person's purchases
 * at Coinbase, so it is SOC 2 critical data (decision 0100 rule 3).
 *
 * A status only moves forward, and `completed` and `failed` are final. Rows go
 * `ONRAMP_KEEP_MS` after their last change, an abandoned order's too, since
 * Coinbase never ends one. How long a link stays payable is not documented: an
 * order paid after its row went is tracked by Coinbase alone (the founder's
 * ruling on the time, `docs/runbooks/cdp-onramp.md`).
 */

import type { OnrampStatus } from './client.js';

export interface OnrampSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export const ONRAMP_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Orders a person may open within a day, and that day. */
export const ONRAMP_DAILY_ORDERS = 3;
export const ONRAMP_DAY_MS = 24 * 60 * 60 * 1000;
/** How long a reference no order uses is kept after it was last asked for; a statement lasts ten minutes. */
export const ONRAMP_REF_KEEP_MS = 24 * 60 * 60 * 1000;

const RANK: Readonly<Record<OnrampStatus, number>> = { verification: 0, payment: 1, processing: 2, completed: 3, failed: 3 };
const IDENTITY = /^[0-9a-f]{64}$/;

export function migrateOnrampTables(sql: OnrampSql): void {
  sql.exec('CREATE TABLE IF NOT EXISTS onramp_refs (identity TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, asked_at INTEGER NOT NULL)');
  sql.exec(
    `CREATE TABLE IF NOT EXISTS onramp_orders (
       order_id TEXT PRIMARY KEY,
       identity TEXT NOT NULL,
       ref TEXT NOT NULL,
       status TEXT NOT NULL CHECK (status IN ('verification', 'payment', 'processing', 'completed', 'failed')),
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  );
  sql.exec('CREATE TABLE IF NOT EXISTS onramp_slots (slot TEXT PRIMARY KEY, identity TEXT NOT NULL, taken_at INTEGER NOT NULL)');
  sql.exec('CREATE INDEX IF NOT EXISTS onramp_slots_identity ON onramp_slots (identity, taken_at)');
  sql.exec('CREATE INDEX IF NOT EXISTS onramp_orders_updated ON onramp_orders (updated_at)');
  sql.exec('CREATE INDEX IF NOT EXISTS onramp_orders_identity ON onramp_orders (identity)');
}

/** The identity's reference, made the first time it is asked for: random, with nothing of the identity in it. */
export function refOf(sql: OnrampSql, identity: string, now: number, random: () => string = () => crypto.randomUUID()): string {
  if (!IDENTITY.test(identity)) throw new Error('onramp: the identity key must be 64 lower-case hex characters');
  sql.exec('INSERT INTO onramp_refs (identity, ref, asked_at) VALUES (?, ?, ?) ON CONFLICT(identity) DO UPDATE SET asked_at = excluded.asked_at', identity, random(), now);
  return String(sql.exec('SELECT ref FROM onramp_refs WHERE identity = ?', identity).toArray()[0]!.ref);
}

export type OnrampPlace = { slot: string } | { retryAt: number };

/** A place among the identity's orders of the day, or when the next is free at the latest. Run in a transaction. */
export function takeSlot(sql: OnrampSql, identity: string, now: number, random: () => string = () => crypto.randomUUID()): OnrampPlace {
  if (!IDENTITY.test(identity)) throw new Error('onramp: the identity key must be 64 lower-case hex characters');
  const taken = sql.exec('SELECT taken_at FROM onramp_slots WHERE identity = ? AND taken_at > ? ORDER BY taken_at DESC LIMIT ?', identity, now - ONRAMP_DAY_MS, ONRAMP_DAILY_ORDERS).toArray();
  if (taken.length >= ONRAMP_DAILY_ORDERS) return { retryAt: Number(taken.at(-1)!.taken_at) + ONRAMP_DAY_MS };
  const slot = random();
  sql.exec('INSERT INTO onramp_slots (slot, identity, taken_at) VALUES (?, ?, ?)', slot, identity, now);
  return { slot };
}

/** Gives a place back: there is surely no order. */
export function freeSlot(sql: OnrampSql, slot: string): void {
  sql.exec('DELETE FROM onramp_slots WHERE slot = ?', slot);
}

/** A new order's row. Throws when the order is another row's already: its link is then not answered. */
export function recordOrder(sql: OnrampSql, orderId: string, identity: string, ref: string, status: OnrampStatus, now: number): void {
  sql.exec('INSERT INTO onramp_orders (order_id, identity, ref, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', orderId, identity, ref, status, now, now);
}

export interface OnrampRow {
  identity: string;
  /** `partnerUserRef` as sent for this order. */
  ref: string;
  status: OnrampStatus;
}

export function rowOf(sql: OnrampSql, orderId: string): OnrampRow | null {
  const row = sql.exec('SELECT identity, ref, status FROM onramp_orders WHERE order_id = ?', orderId).toArray()[0];
  return row ? { identity: String(row.identity), ref: String(row.ref), status: String(row.status) as OnrampStatus } : null;
}

/** The order's status as Coinbase answered it, never backwards; the status kept, or null when there is no row. */
export function followOrder(sql: OnrampSql, orderId: string, status: OnrampStatus, now: number): OnrampStatus | null {
  const row = rowOf(sql, orderId);
  if (!row) return null;
  if (RANK[status] <= RANK[row.status]) return row.status;
  sql.exec('UPDATE onramp_orders SET status = ?, updated_at = ? WHERE order_id = ?', status, now, orderId);
  return status;
}

/** Drops what is past its time; whether any row is left. */
export function sweepOrders(sql: OnrampSql, now: number): boolean {
  sql.exec('DELETE FROM onramp_orders WHERE updated_at <= ?', now - ONRAMP_KEEP_MS);
  sql.exec('DELETE FROM onramp_slots WHERE taken_at <= ?', now - ONRAMP_DAY_MS);
  sql.exec('DELETE FROM onramp_refs WHERE asked_at <= ? AND identity NOT IN (SELECT identity FROM onramp_orders)', now - ONRAMP_REF_KEEP_MS);
  return sql.exec('SELECT 1 FROM onramp_orders UNION ALL SELECT 1 FROM onramp_refs UNION ALL SELECT 1 FROM onramp_slots LIMIT 1').toArray().length > 0;
}
