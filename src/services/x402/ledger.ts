// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A bot's x402 ledger and limits (workspace decision 0136 rule 3 and C6.2, C6.6, C6.8), as SQL for the Durable
 * Objects and `node:sqlite` in the tests. None of it is written while `X402_PAYMENTS` is off: only a payment ask
 * (`payments.ts`) writes a row, and the migration only makes empty tables.
 *
 * `AgentDO` (`migrateAgentTables` calls `migrateX402AgentTables`):
 *  - `x402_ledger`: one row per payment ask, keyed by its opaque `ref` and bound to the run that made it (this object
 *    is one bot, so a ref is one bot's): the resource's URL and host, the host where the link was found, the network
 *    and amount shown, the quote the phone signs (JSON), the state (`shown | quoted | signed | settled | expired |
 *    declined`), when it was shown, quoted and signed, the authorization's `valid_before` and nonce (question 14,
 *    proposed default: kept, so the nonce can be seen used on Base) and its payer, when the ref expires
 *    (`X402_REF_TTL_DAYS`), the transaction the merchant reported and the one seen on Base, the paid response,
 *    sealed, until a `resume` run reads it, and whether the merchant refused or failed the paid retry (then no receipt
 *    is drawn until the watcher settles or expires the row);
 *  - `x402_limits`: the bot's daily and weekly limits in USDC base units, `X402_BOT_DEFAULT_LIMITS` until set.
 *
 * `AgentHubDO` (the account's; `migrateX402HubTables`): `x402_account`, each ask's amount and state across the account's
 * bots, for the account-wide cap (`X402_ACCOUNT_LIMITS`, question 16).
 *
 * What counts against a limit (rule 3): a hold (`shown` or `quoted`, its ref not expired) in the current day and week,
 * since it may be signed at any moment; a `signed` or `settled` row in the day and week it was signed, from signing on,
 * never only at settlement. A `signed` row whose `valid_before` passed becomes `expired` (and stops counting) only once
 * the watcher says its nonce is unused; without a watcher it keeps counting in its own day and week, which age out.
 * Days and weeks are the person's zone's (rule 3); a week starts on Monday.
 */

import type { AgentSql } from '../agents/store.js';

/** Rule 3 (the founder, 2026-12-14): 10 USDC a day and 50 a week per bot by default, configurable per bot. */
export const X402_BOT_DEFAULT_LIMITS = { daily: 10_000_000, weekly: 50_000_000 } as const;
/** The most a person may set a bot's limit to (base units): 1,000 USDC. A single constant to change. */
export const X402_BOT_LIMIT_MAX = 1_000_000_000;
/**
 * Question 16 (C6.8), proposed default, not ruled: 20 USDC a day and 100 a week across all of an account's bots, in
 * addition to rule 3's. `null` turns the account-wide cap off. A single constant to change.
 */
export const X402_ACCOUNT_LIMITS: { daily: number; weekly: number } | null = { daily: 20_000_000, weekly: 100_000_000 };
/** C6.2: a payment ask's ref expires after 7 days, and its hold is released. */
export const X402_REF_TTL_DAYS = 7;
export const X402_REF_TTL_MS = X402_REF_TTL_DAYS * 86_400_000;
/** How long ended rows are kept for the receipts before they go. */
export const X402_KEEP_MS = 30 * 86_400_000;

export const LEDGER_STATES = ['shown', 'quoted', 'signed', 'settled', 'expired', 'declined'] as const;
export type LedgerState = (typeof LEDGER_STATES)[number];

export function migrateX402AgentTables(sql: AgentSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS x402_ledger (
       ref TEXT PRIMARY KEY,
       run_id TEXT NOT NULL,
       url TEXT NOT NULL,
       host TEXT NOT NULL,
       found_on TEXT,
       network TEXT NOT NULL,
       amount INTEGER NOT NULL,
       quote TEXT,
       state TEXT NOT NULL,
       shown_at INTEGER NOT NULL,
       quoted_at INTEGER,
       signed_at INTEGER,
       valid_before INTEGER,
       nonce TEXT,
       payer TEXT,
       expires_at INTEGER NOT NULL,
       reported_tx TEXT,
       settled_tx TEXT,
       paid_sealed TEXT,
       merchant_failed INTEGER
     )`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS x402_limits (
       one INTEGER PRIMARY KEY CHECK (one = 1),
       daily INTEGER NOT NULL,
       weekly INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  );
}

export function migrateX402HubTables(sql: AgentSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS x402_account (
       ref TEXT PRIMARY KEY,
       agent TEXT NOT NULL,
       amount INTEGER NOT NULL,
       state TEXT NOT NULL,
       shown_at INTEGER NOT NULL,
       signed_at INTEGER,
       expires_at INTEGER NOT NULL
     )`,
  );
}

// ── Days and weeks in the person's zone ─────────────────────────────────────

const zoneOk = (zone: string | null | undefined): string => {
  if (!zone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
};

/** The local date of `ms` in `zone` (UTC when unknown or invalid), `YYYY-MM-DD`. */
export function localDay(ms: number, zone: string | null | undefined): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zoneOk(zone), year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** The Monday that starts the local week of `ms` in `zone`, `YYYY-MM-DD`. */
export function localWeek(ms: number, zone: string | null | undefined): string {
  const [y, m, d] = localDay(ms, zone).split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  const back = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - back);
  return date.toISOString().slice(0, 10);
}

/** The part of a row the limits read. */
export interface CountedRow {
  amount: number;
  state: string;
  signedAt: number | null;
  expiresAt: number;
}

export interface Spent {
  day: number;
  week: number;
}

/** What counts against the limits now (rule 3), excluding the ref `except` (its own hold, at a re-quote). */
export function spentOf(rows: readonly (CountedRow & { ref: string })[], now: number, zone: string | null | undefined, except?: string): Spent {
  const today = localDay(now, zone);
  const week = localWeek(now, zone);
  let d = 0;
  let w = 0;
  for (const r of rows) {
    if (r.ref === except) continue;
    if (r.state === 'shown' || r.state === 'quoted') {
      if (r.expiresAt > now) {
        d += r.amount;
        w += r.amount;
      }
    } else if ((r.state === 'signed' || r.state === 'settled') && r.signedAt != null) {
      if (localDay(r.signedAt, zone) === today) d += r.amount;
      if (localWeek(r.signedAt, zone) === week) w += r.amount;
    }
  }
  return { day: d, week: w };
}

export interface Limits {
  daily: number;
  weekly: number;
}

/** What is left of `limits` after `spent`, never below zero. */
export function leftOf(limits: Limits, spent: Spent): { today: number; week: number } {
  return { today: Math.max(0, limits.daily - spent.day), week: Math.max(0, limits.weekly - spent.week) };
}

// ── The bot's ledger ────────────────────────────────────────────────────────

export interface LedgerRow extends CountedRow {
  ref: string;
  runId: string;
  url: string;
  host: string;
  foundOn: string | null;
  network: string;
  quote: string | null;
  state: LedgerState;
  shownAt: number;
  quotedAt: number | null;
  validBefore: number | null;
  nonce: string | null;
  payer: string | null;
  reportedTx: string | null;
  settledTx: string | null;
  paidSealed: string | null;
  /** The merchant refused or failed the paid retry: no receipt is drawn until the watcher settles or expires the row. */
  merchantFailed: boolean;
}

const num = (v: unknown) => (v == null ? null : Number(v));
const str = (v: unknown) => (v == null ? null : String(v));

function rowOf(r: Record<string, unknown>): LedgerRow {
  return {
    ref: String(r.ref),
    runId: String(r.run_id),
    url: String(r.url),
    host: String(r.host),
    foundOn: str(r.found_on),
    network: String(r.network),
    amount: Number(r.amount),
    quote: str(r.quote),
    state: String(r.state) as LedgerState,
    shownAt: Number(r.shown_at),
    quotedAt: num(r.quoted_at),
    signedAt: num(r.signed_at),
    validBefore: num(r.valid_before),
    nonce: str(r.nonce),
    payer: str(r.payer),
    expiresAt: Number(r.expires_at),
    reportedTx: str(r.reported_tx),
    settledTx: str(r.settled_tx),
    paidSealed: str(r.paid_sealed),
    merchantFailed: Number(r.merchant_failed ?? 0) === 1,
  };
}

export function readLedgerRow(sql: AgentSql, ref: string): LedgerRow | null {
  const r = sql.exec('SELECT * FROM x402_ledger WHERE ref = ?', ref).toArray()[0];
  return r ? rowOf(r) : null;
}

export function listLedger(sql: AgentSql, limit = 50): LedgerRow[] {
  return sql.exec('SELECT * FROM x402_ledger ORDER BY shown_at DESC, ref LIMIT ?', limit).toArray().map(rowOf);
}

/** Rows that can still count: holds, and signed or settled rows of the last eight days (a week and its edge). */
function countedRows(sql: AgentSql, now: number): (CountedRow & { ref: string })[] {
  return sql
    .exec(
      `SELECT ref, amount, state, signed_at, expires_at FROM x402_ledger
       WHERE state IN ('shown', 'quoted') OR (state IN ('signed', 'settled') AND signed_at >= ?)`,
      now - 8 * 86_400_000,
    )
    .toArray()
    .map((r) => ({ ref: String(r.ref), amount: Number(r.amount), state: String(r.state), signedAt: num(r.signed_at), expiresAt: Number(r.expires_at) }));
}

export function botSpent(sql: AgentSql, now: number, zone: string | null | undefined, except?: string): Spent {
  return spentOf(countedRows(sql, now), now, zone, except);
}

export function readLimits(sql: AgentSql): Limits {
  const r = sql.exec('SELECT daily, weekly FROM x402_limits WHERE one = 1').toArray()[0];
  return r ? { daily: Number(r.daily), weekly: Number(r.weekly) } : { ...X402_BOT_DEFAULT_LIMITS };
}

export function writeLimits(sql: AgentSql, limits: Limits, now: number): void {
  sql.exec(
    `INSERT INTO x402_limits (one, daily, weekly, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT (one) DO UPDATE SET daily = excluded.daily, weekly = excluded.weekly, updated_at = excluded.updated_at`,
    limits.daily,
    limits.weekly,
    now,
  );
}

/** A limit pair the person may set: whole base units, 0 to `X402_BOT_LIMIT_MAX`, daily never above weekly. */
export function validLimits(l: Limits): boolean {
  const ok = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= X402_BOT_LIMIT_MAX;
  return ok(l.daily) && ok(l.weekly) && l.daily <= l.weekly;
}

export interface NewAsk {
  ref: string;
  runId: string;
  url: string;
  host: string;
  foundOn: string | null;
  network: string;
  amount: number;
  quote: string;
  now: number;
}

/**
 * Check-and-insert, in the object's single thread: the hold is taken only when the amount fits what is left of the
 * bot's limits today and this week (rule 3). False when it does not, or the ref exists.
 */
export function insertAsk(sql: AgentSql, a: NewAsk, zone: string | null | undefined): boolean {
  if (readLedgerRow(sql, a.ref)) return false;
  const left = leftOf(readLimits(sql), botSpent(sql, a.now, zone));
  if (a.amount <= 0 || a.amount > left.today || a.amount > left.week) return false;
  sql.exec(
    `INSERT INTO x402_ledger (ref, run_id, url, host, found_on, network, amount, quote, state, shown_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'shown', ?, ?)`,
    a.ref,
    a.runId,
    a.url,
    a.host,
    a.foundOn,
    a.network,
    a.amount,
    a.quote,
    a.now,
    a.now + X402_REF_TTL_MS,
  );
  return true;
}

/** The re-quote's hold (C6.4): the fresh amount must fit what is left without this ref's own hold. */
export function requoteAsk(sql: AgentSql, ref: string, amount: number, quote: string, now: number, zone: string | null | undefined): boolean {
  const row = readLedgerRow(sql, ref);
  if (!row || (row.state !== 'shown' && row.state !== 'quoted') || row.expiresAt <= now) return false;
  const left = leftOf(readLimits(sql), botSpent(sql, now, zone, ref));
  if (amount <= 0 || amount > left.today || amount > left.week) return false;
  sql.exec(`UPDATE x402_ledger SET amount = ?, quote = ?, state = 'quoted', quoted_at = ? WHERE ref = ?`, amount, quote, now, ref);
  return true;
}

/**
 * Back to what the row was before a re-quote the account cap refused, only while the row is still exactly the re-quote
 * this request wrote (`quoted` with the fresh quote). The account's hold is an await between the re-quote and here, and
 * a `pay()` or `decline()` for the same ref may have run in it: a row that turned `signed` or `declined` is never put
 * back to `quoted`, so a used ref can never be signed twice (C6.2). Answers whether the row was put back.
 */
export function restoreAsk(sql: AgentSql, row: LedgerRow, freshQuote: string): boolean {
  const now = readLedgerRow(sql, row.ref);
  if (!now || now.state !== 'quoted' || now.quote !== freshQuote) return false;
  sql.exec(
    `UPDATE x402_ledger SET amount = ?, quote = ?, state = ?, quoted_at = ? WHERE ref = ? AND state = 'quoted' AND quote = ?`,
    row.amount,
    row.quote,
    row.state,
    row.quotedAt,
    row.ref,
    freshQuote,
  );
  return true;
}

/** `quoted` to `signed`, once (the ref is used). False when the row is not `quoted` or its ref expired. */
export function markSigned(sql: AgentSql, ref: string, s: { now: number; validBefore: number; nonce: string; payer: string }): boolean {
  const row = readLedgerRow(sql, ref);
  if (!row || row.state !== 'quoted' || row.expiresAt <= s.now) return false;
  sql.exec(`UPDATE x402_ledger SET state = 'signed', signed_at = ?, valid_before = ?, nonce = ?, payer = ? WHERE ref = ? AND state = 'quoted'`, s.now, s.validBefore, s.nonce, s.payer, ref);
  return true;
}

export function setReported(sql: AgentSql, ref: string, tx: string | null, paidSealed: string | null): void {
  sql.exec('UPDATE x402_ledger SET reported_tx = ?, paid_sealed = ? WHERE ref = ?', tx, paidSealed, ref);
}

/** The merchant answered the paid retry with a refusal or a failure: the row stays `signed` (rule 3), with no receipt. */
export function markMerchantFailed(sql: AgentSql, ref: string): void {
  sql.exec(`UPDATE x402_ledger SET merchant_failed = 1 WHERE ref = ? AND state = 'signed'`, ref);
}

export function clearPaid(sql: AgentSql, ref: string): void {
  sql.exec('UPDATE x402_ledger SET paid_sealed = NULL WHERE ref = ?', ref);
}

/** The person's Decline: a hold is released. False when there is no open hold. */
export function declineAsk(sql: AgentSql, ref: string, now: number): boolean {
  const row = readLedgerRow(sql, ref);
  if (!row || (row.state !== 'shown' && row.state !== 'quoted') || row.expiresAt <= now) return false;
  sql.exec(`UPDATE x402_ledger SET state = 'declined' WHERE ref = ?`, ref);
  return true;
}

export function markSettled(sql: AgentSql, ref: string, tx: string | null): void {
  sql.exec(`UPDATE x402_ledger SET state = 'settled', settled_tx = ? WHERE ref = ? AND state = 'signed'`, tx, ref);
}

export function markExpired(sql: AgentSql, ref: string): void {
  sql.exec(`UPDATE x402_ledger SET state = 'expired' WHERE ref = ? AND state IN ('shown', 'quoted', 'signed')`, ref);
}

/** Holds whose ref expired become `expired`; ended rows past `X402_KEEP_MS` go. Answers the refs expired. */
export function expireHolds(sql: AgentSql, now: number): string[] {
  const refs = sql
    .exec(`SELECT ref FROM x402_ledger WHERE state IN ('shown', 'quoted') AND expires_at <= ?`, now)
    .toArray()
    .map((r) => String(r.ref));
  for (const ref of refs) markExpired(sql, ref);
  sql.exec(`DELETE FROM x402_ledger WHERE state IN ('expired', 'declined', 'settled') AND shown_at < ?`, now - X402_KEEP_MS);
  return refs;
}

/** Signed rows the watcher should look at. */
export function signedRows(sql: AgentSql): LedgerRow[] {
  return sql.exec(`SELECT * FROM x402_ledger WHERE state = 'signed' ORDER BY signed_at`).toArray().map(rowOf);
}

/** Whether this bot has paid this host before (signed or settled): the card's linkability note is for the first (rule 6). */
export function paidHostBefore(sql: AgentSql, host: string, except: string): boolean {
  return sql.exec(`SELECT 1 FROM x402_ledger WHERE host = ? AND ref <> ? AND state IN ('signed', 'settled') LIMIT 1`, host, except).toArray().length > 0;
}

// ── The account's cap (the hub) ─────────────────────────────────────────────

function accountRows(sql: AgentSql, now: number): (CountedRow & { ref: string })[] {
  return sql
    .exec(
      `SELECT ref, amount, state, signed_at, expires_at FROM x402_account
       WHERE state IN ('shown', 'quoted') OR (state IN ('signed', 'settled') AND signed_at >= ?)`,
      now - 8 * 86_400_000,
    )
    .toArray()
    .map((r) => ({ ref: String(r.ref), amount: Number(r.amount), state: String(r.state), signedAt: num(r.signed_at), expiresAt: Number(r.expires_at) }));
}

export function accountSpent(sql: AgentSql, now: number, zone: string | null | undefined, except?: string): Spent {
  return spentOf(accountRows(sql, now), now, zone, except);
}

export interface AccountHold {
  ref: string;
  agent: string;
  amount: number;
  now: number;
  expiresAt: number;
  zone: string | null;
}

/** Check-and-insert (or re-hold at a re-quote) against `limits`; null limits always hold. */
export function holdAccount(sql: AgentSql, h: AccountHold, limits: Limits | null): boolean {
  sql.exec(`DELETE FROM x402_account WHERE state IN ('expired', 'declined') OR (state IN ('shown', 'quoted') AND expires_at <= ?)`, h.now);
  sql.exec(`DELETE FROM x402_account WHERE state IN ('signed', 'settled') AND signed_at < ?`, h.now - 8 * 86_400_000);
  const existing = sql.exec('SELECT state FROM x402_account WHERE ref = ?', h.ref).toArray()[0];
  if (existing && existing.state !== 'shown' && existing.state !== 'quoted') return false;
  if (limits) {
    const left = leftOf(limits, accountSpent(sql, h.now, h.zone, h.ref));
    if (h.amount > left.today || h.amount > left.week) return false;
  }
  sql.exec(
    `INSERT INTO x402_account (ref, agent, amount, state, shown_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (ref) DO UPDATE SET amount = excluded.amount, state = excluded.state`,
    h.ref,
    h.agent,
    h.amount,
    existing ? 'quoted' : 'shown',
    h.now,
    h.expiresAt,
  );
  return true;
}

export function markAccount(sql: AgentSql, ref: string, state: LedgerState, signedAt: number | null = null): void {
  if (state === 'signed') sql.exec(`UPDATE x402_account SET state = 'signed', signed_at = ? WHERE ref = ?`, signedAt, ref);
  else sql.exec('UPDATE x402_account SET state = ? WHERE ref = ?', state, ref);
}

/** What is left of the account's cap now, leaving out `except`'s own hold (the ask whose ceiling is being worked out). */
export function accountLeft(sql: AgentSql, now: number, zone: string | null, limits: Limits | null, except?: string): { today: number; week: number } | null {
  return limits ? leftOf(limits, accountSpent(sql, now, zone, except)) : null;
}

/** Takes back an ask whose account hold was refused before anything was shown. */
export function deleteAsk(sql: AgentSql, ref: string): void {
  sql.exec(`DELETE FROM x402_ledger WHERE ref = ? AND state = 'shown'`, ref);
}
