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
 * - `slot → identity, cents, time, open`: an order's place in the identity's day,
 *   the dollars it counts, and whether it is still to be settled, withheld or
 *   given back, which happens once. It counts for `ONRAMP_DAY_MS` and goes at the daily
 *   sweep after that, 48 hours at most.
 *
 * - `identity, time` for each quote asked of Coinbase, and nothing else of it;
 *   it goes as a place does.
 *
 * **The quotes of a day** (the founder, 2026-12-01): at most
 * `ONRAMP_DAILY_QUOTES` in 24 hours, in every mode, each taken in one step
 * before Coinbase is asked (`takeQuote`) and never given back, whatever it
 * answers. Refused quotes cost no place, so nothing else bounds them in a day.
 *
 * **The daily limit** (the founder, 2026-12-01): at most `ONRAMP_DAILY_ORDERS`
 * opened orders and, across them, `onrampDayCents` of what the card pays, fees
 * included. A day is the 24 hours before the request ("rolling 24 hours, count
 * only accepted orders", the same day), so no midnight doubles it.
 *
 * - **The place** is taken after Coinbase's quote and before its order, in one
 *   transaction with the quoted total, so concurrent orders pass neither limit.
 *   A refusal before that, the quote's own included, holds nothing (the
 *   founder, 2026-12-01). It is given back when there is surely no order: the
 *   request was never sent, or Coinbase refused it
 *   (`noOrderMade`). It is kept when Coinbase may have made one (no answer, a
 *   408, a 409, a redirect, a 5xx), when it made one we refused or withheld, and
 *   for an order never paid, or when it could not be given back.
 * - **The dollars** are the quoted total when the place is taken. The order's
 *   own can differ, so `settleSlot` then sets them to that, rounded up to a
 *   cent and never under the quote, and counts the place from that moment, just
 *   before the link leaves. So in one mode the orders settled in any 24 hours
 *   never total more than its limit.
 * - **A withheld order** keeps its place and counts no dollars (the founder,
 *   2026-12-01): its total passed the day's dollars (`settleSlot`) or the cap
 *   (`withholdSlot`), its link never left and it has no row, so nobody can pay
 *   it. An order of unknown fate, or one whose answer failed a check, keeps the
 *   quoted total, the safe side.
 *
 * Nothing else frees a place, and nothing at all a quote: not an order's status (Coinbase documents
 * no end for an abandoned one), not the sweep of a reference or an
 * order, and not a deletion of the person's records, if one is ever built. A
 * new `ONRAMP_IDENTITY_KEY` restarts every count, since it changes every
 * identity here.
 *
 * Never the destination address, the payment link, a transaction hash, an IP or
 * `userAuthToken`. A place names no order, but it and the order's row share an
 * identity and nearly a time, so an order's amount, and with it perhaps its
 * transfer, can be inferred while the place is kept. The identity is a keyed hash of
 * the account under a key of the ramp's own. It joins an identity to a person's
 * purchases at Coinbase, so it is SOC 2 critical data (decision 0100 rule 3).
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
/** Orders a person may open within a day, and that day. The dollars are the mode's (`onrampDayCents`). */
export const ONRAMP_DAILY_ORDERS = 6;
/** Quotes asked of Coinbase for a person within the same day. */
export const ONRAMP_DAILY_QUOTES = 30;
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
  sql.exec('CREATE TABLE IF NOT EXISTS onramp_slots (slot TEXT PRIMARY KEY, identity TEXT NOT NULL, cents INTEGER NOT NULL, taken_at INTEGER NOT NULL, open INTEGER NOT NULL DEFAULT 1)');
  sql.exec('CREATE TABLE IF NOT EXISTS onramp_quotes (identity TEXT NOT NULL, asked_at INTEGER NOT NULL)');
  sql.exec('CREATE INDEX IF NOT EXISTS onramp_quotes_identity ON onramp_quotes (identity, asked_at)');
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

/** Which of the day's limits an order passes. */
export type OnrampOver = 'orders' | 'amount' | 'quotes';
/** When a place is refused, its amount fits at `retryAt` as the places stand now: one still being opened, or opened later, moves it. */
export interface OnrampNoRoom {
  over: OnrampOver;
  retryAt: number;
}
export type OnrampPlace = { slot: string } | OnrampNoRoom;
export type OnrampSettled = { settled: true } | { retryAt: number };

interface Place {
  takenAt: number;
  cents: number;
}

/** The identity's places after a moment, oldest first. */
function placesAfter(sql: OnrampSql, identity: string, after: number): Place[] {
  return sql
    .exec('SELECT taken_at, cents FROM onramp_slots WHERE identity = ? AND taken_at > ? ORDER BY taken_at', identity, after)
    .toArray()
    .map((r) => ({ takenAt: Number(r.taken_at), cents: Number(r.cents) }));
}

const sum = (places: readonly Place[]) => places.reduce((n, p) => n + p.cents, 0);

/** When the oldest places have left room for one more order of these cents. */
function roomAt(places: readonly Place[], cents: number, dayCents: number): number {
  let i = 0;
  while (i < places.length && (places.length - i >= ONRAMP_DAILY_ORDERS || sum(places.slice(i)) + cents > dayCents)) i++;
  return (places[i - 1]?.takenAt ?? 0) + ONRAMP_DAY_MS;
}

/** When the day's quotes leave room for one more, or null when they do now. */
function quotesFullUntil(sql: OnrampSql, identity: string, now: number): number | null {
  const asked = sql.exec('SELECT asked_at FROM onramp_quotes WHERE identity = ? AND asked_at > ? ORDER BY asked_at', identity, now - ONRAMP_DAY_MS).toArray();
  return asked.length < ONRAMP_DAILY_QUOTES ? null : Number(asked[asked.length - ONRAMP_DAILY_QUOTES]!.asked_at) + ONRAMP_DAY_MS;
}

/** One of the day's quotes, counted before Coinbase is asked; or when there is one again. Run in a transaction. */
export function takeQuote(sql: OnrampSql, identity: string, now: number): { retryAt: number } | null {
  if (!IDENTITY.test(identity)) throw new Error('onramp: the identity key must be 64 lower-case hex characters');
  const retryAt = quotesFullUntil(sql, identity, now);
  if (retryAt !== null) return { retryAt };
  sql.exec('INSERT INTO onramp_quotes (identity, asked_at) VALUES (?, ?)', identity, now);
  return null;
}

/** Whole cents that the day's dollars could ever hold: anything else would compare as fitting, or never fit. */
function checkCents(cents: number, dayCents: number): void {
  if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(dayCents) || cents < 0 || cents > dayCents) throw new Error('onramp: cents must be whole and within the day');
}

/** Which of the day's limits one more order of these cents passes now, its quote included, or null. It holds nothing: only `takeQuote` and `takeSlot` do, and they look again. */
export function noRoom(sql: OnrampSql, identity: string, cents: number, dayCents: number, now: number): OnrampNoRoom | null {
  const full = placesFull(sql, identity, cents, dayCents, now);
  if (full) return full;
  const retryAt = quotesFullUntil(sql, identity, now);
  return retryAt === null ? null : { over: 'quotes', retryAt };
}

/** When there is room again, which also needs a quote. */
const orQuotes = (sql: OnrampSql, identity: string, now: number, retryAt: number) => Math.max(retryAt, quotesFullUntil(sql, identity, now) ?? 0);

function placesFull(sql: OnrampSql, identity: string, cents: number, dayCents: number, now: number): OnrampNoRoom | null {
  if (!IDENTITY.test(identity)) throw new Error('onramp: the identity key must be 64 lower-case hex characters');
  checkCents(cents, dayCents);
  const places = placesAfter(sql, identity, now - ONRAMP_DAY_MS);
  const over: OnrampOver | null = places.length >= ONRAMP_DAILY_ORDERS ? 'orders' : sum(places) + cents > dayCents ? 'amount' : null;
  return over && { over, retryAt: orQuotes(sql, identity, now, roomAt(places, cents, dayCents)) };
}

/** A place among the identity's orders of the day with its quoted total reserved, or which limit it passes. Run in a transaction. */
export function takeSlot(sql: OnrampSql, identity: string, cents: number, dayCents: number, now: number, random: () => string = () => crypto.randomUUID()): OnrampPlace {
  const full = placesFull(sql, identity, cents, dayCents, now);
  if (full) return full;
  const slot = random();
  sql.exec('INSERT INTO onramp_slots (slot, identity, cents, taken_at) VALUES (?, ?, ?, ?)', slot, identity, cents, now);
  return { slot };
}

/**
 * The place's dollars become what the card pays, never under the quote, and
 * its day starts now, just before the link leaves, if that fits with the others of the
 * day; else it counts no dollars and the link must not leave. Run in a
 * transaction.
 */
export function settleSlot(sql: OnrampSql, slot: string, totalCents: number, dayCents: number, now: number): OnrampSettled {
  checkCents(totalCents, dayCents);
  const own = sql.exec('SELECT identity, cents, taken_at FROM onramp_slots WHERE slot = ? AND open = 1', slot).toArray()[0];
  // Once only, so a place whose link left is never withheld. Past its day it counts no more, swept or not: others may have taken its room.
  if (!own || now - Number(own.taken_at) >= ONRAMP_DAY_MS) throw new Error('onramp: no such place');
  // Never back, when the clock is.
  const at = Math.max(Number(own.taken_at), now);
  const reserved = Number(own.cents);
  const cents = Math.max(reserved, totalCents);
  const identity = String(own.identity);
  if (sum(placesAfter(sql, identity, at - ONRAMP_DAY_MS)) - reserved + cents > dayCents) {
    withholdSlot(sql, slot);
    return { retryAt: orQuotes(sql, identity, at, roomAt(placesAfter(sql, identity, at - ONRAMP_DAY_MS), cents, dayCents)) };
  }
  sql.exec('UPDATE onramp_slots SET cents = ?, taken_at = ?, open = 0 WHERE slot = ?', cents, at, slot);
  return { settled: true };
}

/** A withheld order's place: kept, and no dollars. Only for an order whose link never leaves. */
export function withholdSlot(sql: OnrampSql, slot: string): void {
  sql.exec('UPDATE onramp_slots SET cents = 0, open = 0 WHERE slot = ? AND open = 1', slot);
}

/** Gives a place back: there is surely no order. */
export function freeSlot(sql: OnrampSql, slot: string): void {
  sql.exec('DELETE FROM onramp_slots WHERE slot = ? AND open = 1', slot);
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
  sql.exec('DELETE FROM onramp_quotes WHERE asked_at <= ?', now - ONRAMP_DAY_MS);
  sql.exec('DELETE FROM onramp_refs WHERE asked_at <= ? AND identity NOT IN (SELECT identity FROM onramp_orders)', now - ONRAMP_REF_KEEP_MS);
  return sql.exec('SELECT 1 FROM onramp_orders UNION ALL SELECT 1 FROM onramp_refs UNION ALL SELECT 1 FROM onramp_slots UNION ALL SELECT 1 FROM onramp_quotes LIMIT 1').toArray().length > 0;
}
