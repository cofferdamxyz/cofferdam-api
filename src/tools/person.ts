// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The person-scoped reads behind `my_schedule`, `my_jobs` and `my_payments` (workspace decision 0133; the agents review
 * of 2026-12-14, item 1), and the local-time helpers they share. Every read starts from the agent owner's account root,
 * which the plane took from the agent's own object (`ToolOwner`), and resolves the person's records server-side, as the
 * routes do:
 *
 * - the schedule: `root → Work pseudonym → schedule key` (`scheduleKeyOf`), the person's `WorkerScheduleDO`;
 * - jobs and offers: the hirer's keyed tag (`hirerTag`) and the worker's Work pseudonym over D1 `WORK_DB`'s
 *   `job_requests` and `job_offers`, read only (no settle, so a read never changes a job);
 * - payments: the plane's own webhook-fed activity record (`ActivityDO`, decision 0032) for each account of the root's
 *   succession chain and each webhook-fed token.
 *
 * Nothing here returns an address, a hash, a counterparty, a key, a pseudonym, an escrow, an offer id or an inbox: each
 * read reduces its rows before they leave this file, so the tool above it never holds one. A transfer between two
 * accounts of the same person (a generation's move) is neither money in nor money out.
 */

import { mainnetEnabled } from '../chain/chains.js';
import type { Env } from '../env.js';
import { ACTIVITY_TOKENS, STORE_CHAINS } from '../services/activity.js';
import { DurableActivityStore, MAX_LIST, type ActivityStore } from '../services/activityStore.js';
import { MAX_HOPS, successionPortOf, type AccountSuccessionPort } from '../services/accountSuccession.js';
import { assignmentKey, scheduleKeyOf, type AssignmentView, type WorkerSchedule } from '../services/schedule/store.js';
import { ACCEPT_WINDOW_MS, CHOSEN_TTL_MS, hirerTag, JOB_RETENTION_MS } from '../services/work/jobRequests.js';
import { pseudonymKey, workPseudonym } from '../services/work/pseudonym.js';

// ── Local time ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The IANA zone, canonical, or UTC when it is missing or unknown. */
export function zoneOr(zone: string | null | undefined): string {
  if (!zone) return 'UTC';
  try {
    return Temporal.ZonedDateTime.from({ timeZone: zone, year: 2000, month: 1, day: 1 }).timeZoneId;
  } catch {
    return 'UTC';
  }
}

const pad = (n: number) => String(n).padStart(2, '0');

/** A UTC millisecond as the person reads it: the local day and the time of day. */
export function localOf(ms: number, zone: string): { day: string; time: string; weekday: string } {
  const z = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone);
  return { day: z.toPlainDate().toString(), time: `${pad(z.hour)}:${pad(z.minute)}`, weekday: WEEKDAYS[z.dayOfWeek - 1]! };
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

/** `YYYY-MM-DD HH:MM` in the zone. */
export function localStamp(ms: number, zone: string): string {
  const l = localOf(ms, zone);
  return `${l.day} ${l.time}`;
}

/** A half-open UTC window and the local days it covers (the last one inclusive). */
export interface LocalWindow {
  from: number;
  to: number;
  fromDay: string;
  toDay: string;
}

function windowOf(first: Temporal.PlainDate, end: Temporal.PlainDate, zone: string): LocalWindow {
  return {
    from: first.toZonedDateTime({ timeZone: zone }).epochMilliseconds,
    to: end.toZonedDateTime({ timeZone: zone }).epochMilliseconds,
    fromDay: first.toString(),
    toDay: end.subtract({ days: 1 }).toString(),
  };
}

const todayIn = (now: number, zone: string) => Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate();

export const PAYMENT_PERIODS = ['today', 'week', 'month', 'last_week', 'last_month'] as const;
export type PaymentPeriod = (typeof PAYMENT_PERIODS)[number];

/**
 * A payment period in the person's zone: today; this week and last week, Monday to Sunday (ISO 8601: the answer names
 * its days, so the person sees which week was meant); this calendar month and the last one.
 */
export function periodWindow(period: PaymentPeriod, now: number, zone: string): LocalWindow {
  const today = todayIn(now, zone);
  const monday = today.subtract({ days: today.dayOfWeek - 1 });
  const first = today.with({ day: 1 });
  switch (period) {
    case 'today':
      return windowOf(today, today.add({ days: 1 }), zone);
    case 'week':
      return windowOf(monday, monday.add({ days: 7 }), zone);
    case 'last_week':
      return windowOf(monday.subtract({ days: 7 }), monday, zone);
    case 'month':
      return windowOf(first, first.add({ months: 1 }), zone);
    case 'last_month':
      return windowOf(first.subtract({ months: 1 }), first, zone);
  }
}

export const SCHEDULE_RANGES = ['today', 'tomorrow', 'week', 'next'] as const;
export type ScheduleRange = (typeof SCHEDULE_RANGES)[number];

/** How far `next` looks ahead for the next block. */
export const NEXT_LOOKAHEAD_DAYS = 30;

/** A schedule range in the person's zone: today, tomorrow, the seven days from today, or the next 30 days (for `next`). */
export function rangeWindow(range: ScheduleRange, now: number, zone: string): LocalWindow {
  const today = todayIn(now, zone);
  switch (range) {
    case 'today':
      return windowOf(today, today.add({ days: 1 }), zone);
    case 'tomorrow':
      return windowOf(today.add({ days: 1 }), today.add({ days: 2 }), zone);
    case 'week':
      return windowOf(today, today.add({ days: 7 }), zone);
    case 'next':
      return windowOf(today, today.add({ days: NEXT_LOOKAHEAD_DAYS }), zone);
  }
}

// ── The sources ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Why a read could not be made: a store or key the plane lacks, or a store that failed. */
export type SourceGap = 'unprovisioned' | 'unavailable';

/** A hirer's job as the agent may see it: never its escrow, the job id or a worker. */
export interface HirerJobRow {
  state: 'open' | 'chosen' | 'awarded';
  terms: string;
  createdAt: number;
  expiresAt: number;
  firstAcceptAt: number | null;
  chosenAt: number | null;
  /** When the job was awarded (`ended_at`); null while it is live. */
  endedAt: number | null;
  accepts: number;
}

/** An offer to the worker as the agent may see it: never the offer id, the escrow or the hirer. */
export interface WorkerOfferRow {
  state: 'offered' | 'accepted' | 'chosen';
  terms: string;
  expiresAt: number;
  firstAcceptAt: number | null;
  chosenAt: number | null;
}

/** One transfer, reduced: token, direction, raw amount, time. No address, hash or counterparty. */
export interface PaymentRow {
  token: string;
  decimals: number;
  direction: 'in' | 'out';
  value: bigint;
  /** Unix seconds. */
  at: number;
}

export type PaymentsRead =
  /**
   * `truncated`: more transfers than the read pages through. `beforeRecord`: the period may start before the plane's
   * record does (a read reached the end of an account's record without passing the period's start, and the record's
   * start cannot be placed before it), so the totals may be low.
   */
  | { ok: true; rows: PaymentRow[]; truncated: boolean; beforeRecord: boolean; uncovered: string[] }
  /** `no_record`: the plane keeps no activity record for this person's chain (say so; never answer zero). */
  | { ok: false; reason: 'no_record' | SourceGap };

export interface PersonSources {
  schedule(root: string, window: { from: number; to: number }, now: number): Promise<{ ok: true; assignments: AssignmentView[] } | { ok: false; reason: SourceGap }>;
  jobs(root: string, now: number): Promise<{ ok: true; hirer: HirerJobRow[]; worker: WorkerOfferRow[] } | { ok: false; reason: SourceGap }>;
  /** Transfers with `fromS <= at < toS`, unix seconds. */
  payments(root: string, fromS: number, toS: number): Promise<PaymentsRead>;
}

/** The most jobs or offers a read returns on each side. */
export const MAX_JOB_ROWS = 20;
/** The most store pages read per account and token (each `MAX_LIST` transfers); past it the totals say they may be low. */
export const MAX_PAYMENT_PAGES = 5;

/** The account set of a root: the root and each successor after it, oldest first. */
export async function accountSetOf(root: string, port: AccountSuccessionPort | null): Promise<string[]> {
  const set = [root.toLowerCase()];
  if (!port) return set;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const next = await port.successorOf(set[set.length - 1]!);
    if (!next) break;
    set.push(next.toLowerCase());
  }
  return set;
}

/** The chains whose activity this plane records, each with its store and the first block its record is complete from. */
export interface RecordedChain {
  chainId: number;
  store: ActivityStore;
  /** `ACTIVITY_INDEX_FROM_BLOCK`: the store's record starts here; a stored row below it is not read (as the routes). */
  indexFromBlock: number;
}

/** Seconds per block of the recorded chains (Base and Base Sepolia), to place the record's first block in time. */
const BLOCK_SECONDS: Record<number, number> = { 8453: 2, 84532: 2 };

/**
 * The payments of an account set, reduced (`PaymentRow`), from each recorded chain's store: newest first, page by page
 * back to `fromS`, at most `MAX_PAYMENT_PAGES` pages per account and token (`truncated` past it). A stored row below
 * the chain's `indexFromBlock` is dropped, as the activity routes drop it. A transfer between two accounts of the set
 * is left out; the same transfer seen from two accounts counts once.
 *
 * `beforeRecord` is set when a read reached the end of an account's record without passing `fromS` and the record's
 * first block cannot be placed at or before `fromS`: placed from the stored row nearest to it and the chain's block
 * time, or not placed at all when the chain holds no row of the person. An account with no older transfer and a record
 * that began before the period reads as complete.
 */
export async function readPayments(
  accounts: readonly string[],
  chains: readonly RecordedChain[],
  fromS: number,
  toS: number,
): Promise<{ rows: PaymentRow[]; truncated: boolean; beforeRecord: boolean }> {
  const mine = new Set(accounts.map((a) => a.toLowerCase()));
  const seen = new Set<string>();
  const rows: PaymentRow[] = [];
  let truncated = false;
  let beforeRecord = false;
  for (const { chainId, store, indexFromBlock } of chains) {
    let endedEarly = false;
    let anchor: { block: number; at: number } | null = null;
    for (const token of (ACTIVITY_TOKENS[chainId] ?? []).filter((t) => t.webhookFed)) {
      for (const account of mine) {
        let toBlock: number | null = null;
        let passedStart = false;
        let ended = false;
        for (let page = 0; ; page++) {
          if (page >= MAX_PAYMENT_PAGES) {
            truncated = true;
            break;
          }
          const batch = await store.list(chainId, account, token.address, MAX_LIST, toBlock);
          for (const t of batch) {
            if (!anchor || Math.abs(t.blockNumber - indexFromBlock) < Math.abs(anchor.block - indexFromBlock)) anchor = { block: t.blockNumber, at: t.timestamp };
            // Older than the record (newest first, so every row after it is too): not read, and the record ends here.
            if (t.blockNumber < indexFromBlock) {
              ended = true;
              break;
            }
            if (t.timestamp < fromS) passedStart = true;
            if (t.timestamp < fromS || t.timestamp >= toS) continue;
            const from = t.from.toLowerCase();
            const to = t.to.toLowerCase();
            if (mine.has(from) && mine.has(to)) continue;
            const key = `${chainId}:${t.hash}:${t.logIndex}`;
            if (seen.has(key)) continue;
            seen.add(key);
            rows.push({ token: token.symbol, decimals: token.decimals, direction: mine.has(from) ? 'out' : 'in', value: BigInt(t.value), at: t.timestamp });
          }
          if (ended || passedStart) break;
          const oldest = batch[batch.length - 1];
          if (batch.length < MAX_LIST || !oldest) {
            ended = true;
            break;
          }
          toBlock = oldest.blockNumber - 1;
          if (toBlock < indexFromBlock) {
            ended = true;
            break;
          }
        }
        if (ended && !passedStart) endedEarly = true;
      }
    }
    if (endedEarly) {
      const perBlock = BLOCK_SECONDS[chainId];
      const recordStart = anchor && perBlock ? anchor.at - (anchor.block - indexFromBlock) * perBlock : null;
      if (recordStart === null || recordStart > fromS) beforeRecord = true;
    }
  }
  return { rows, truncated, beforeRecord };
}

/** The webhook-fed store's chains, as the activity routes read them (`routes/activity.ts` `activityOptions`). */
export function recordedChains(env: Env): RecordedChain[] {
  const indexFrom = Number(env.ACTIVITY_INDEX_FROM_BLOCK);
  if (!env.ACTIVITY_DO || !Number.isSafeInteger(indexFrom) || indexFrom <= 0) return [];
  const store = new DurableActivityStore(env.ACTIVITY_DO);
  return [...STORE_CHAINS].map((chainId) => ({ chainId, store, indexFromBlock: indexFrom }));
}

/** Base mainnet's name for a note, when the plane serves it and records none of its payments. */
const UNRECORDED_NAMES: Record<number, string> = { 8453: 'Base' };

// Live jobs first, newest first; awarded jobs after them, latest award first and only inside the retention the cron's
// sweep keeps (a lagging sweep never lets old awards crowd the answer); `myJobs` bounds them further by the job's end.
const HIRER_SQL = `SELECT r.state AS state, r.terms AS terms, r.created_at AS created_at, r.expires_at AS expires_at,
       r.first_accept_at AS first_accept_at, r.chosen_at AS chosen_at, r.ended_at AS ended_at,
       (SELECT COUNT(*) FROM job_offers o WHERE o.job_id = r.job_id AND o.state = 'accepted') AS accepts
  FROM job_requests r
 WHERE r.hirer_tag = ?1
   AND (r.state IN ('open', 'chosen') OR (r.state = 'awarded' AND COALESCE(r.ended_at, r.created_at) >= ?2))
 ORDER BY r.state = 'awarded', COALESCE(r.ended_at, r.created_at) DESC LIMIT ${MAX_JOB_ROWS}`;

const WORKER_SQL = `SELECT o.state AS state, r.terms AS terms, r.expires_at AS expires_at, r.first_accept_at AS first_accept_at,
       r.chosen_at AS chosen_at
  FROM job_offers o JOIN job_requests r ON r.job_id = o.job_id
 WHERE o.pseudonym = ?1 AND r.state IN ('open', 'chosen') AND o.state IN ('offered', 'accepted', 'chosen')
 ORDER BY r.created_at DESC LIMIT ${MAX_JOB_ROWS}`;

/** By when an offer must be answered, its window closes or the hirer must award (as `D1JobRequestStore.offersFor`). */
export function offerDeadline(o: Pick<WorkerOfferRow, 'state' | 'expiresAt' | 'firstAcceptAt' | 'chosenAt'>): number {
  if (o.state === 'chosen' && o.chosenAt !== null) return o.chosenAt + CHOSEN_TTL_MS;
  if (o.firstAcceptAt !== null) return o.firstAcceptAt + ACCEPT_WINDOW_MS;
  return o.expiresAt;
}

function envScheduleOf(env: Env, key: string): WorkerSchedule | null {
  const ns = env.WORKER_SCHEDULE_DO;
  if (!ns) return null;
  return ns.get(ns.idFromName(key)) as unknown as WorkerSchedule;
}

/** The env's sources: the bindings the routes use, read only. */
export function envPersonSources(env: Env): PersonSources {
  return {
    async schedule(root, window, now) {
      const aKey = assignmentKey(env.ASSIGNMENT_KEY);
      const pKey = pseudonymKey(env.WORK_PSEUDONYM_KEY);
      if (!aKey || !pKey || !env.WORKER_SCHEDULE_DO) return { ok: false, reason: 'unprovisioned' };
      const schedule = envScheduleOf(env, await scheduleKeyOf(aKey, await workPseudonym(pKey, root)));
      if (!schedule) return { ok: false, reason: 'unprovisioned' };
      try {
        return { ok: true, assignments: await schedule.list(window, now) };
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
    },

    async jobs(root, now) {
      const pKey = pseudonymKey(env.WORK_PSEUDONYM_KEY);
      if (!pKey || !env.WORK_DB) return { ok: false, reason: 'unprovisioned' };
      return readJobs(env.WORK_DB, await hirerTag(pKey, root), await workPseudonym(pKey, root), now);
    },

    async payments(root, fromS, toS) {
      const chains = recordedChains(env);
      if (!chains.length) return { ok: false, reason: 'no_record' };
      try {
        const accounts = await accountSetOf(root, successionPortOf(env));
        const { rows, truncated, beforeRecord } = await readPayments(accounts, chains, fromS, toS);
        const uncovered = mainnetEnabled(env) ? Object.values(UNRECORDED_NAMES) : [];
        return { ok: true, rows, truncated, beforeRecord, uncovered };
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
    },
  };
}

/** The sources a tool reads through: the deps' (the tests' fakes), else the env's. */
export function personSourcesOf(ctx: { env: Env; deps: { person?(env: Env): PersonSources } }): PersonSources {
  return (ctx.deps.person ?? envPersonSources)(ctx.env);
}

/** The hirer's jobs under its tag and the worker's offers under its pseudonym, read only. */
export async function readJobs(db: D1Database, tag: string, pseudonym: string, now: number): Promise<{ ok: true; hirer: HirerJobRow[]; worker: WorkerOfferRow[] } | { ok: false; reason: SourceGap }> {
  try {
    const [h, w] = await Promise.all([
      db
        .prepare(HIRER_SQL)
        .bind(tag, now - JOB_RETENTION_MS)
        .all<{ state: HirerJobRow['state']; terms: string; created_at: number; expires_at: number; first_accept_at: number | null; chosen_at: number | null; ended_at: number | null; accepts: number | null }>(),
      db.prepare(WORKER_SQL).bind(pseudonym).all<{ state: WorkerOfferRow['state']; terms: string; expires_at: number; first_accept_at: number | null; chosen_at: number | null }>(),
    ]);
    return {
      ok: true,
      hirer: h.results.map((r) => ({
        state: r.state,
        terms: r.terms,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        firstAcceptAt: r.first_accept_at,
        chosenAt: r.chosen_at,
        endedAt: r.ended_at,
        accepts: r.accepts ?? 0,
      })),
      worker: w.results.map((r) => ({ state: r.state, terms: r.terms, expiresAt: r.expires_at, firstAcceptAt: r.first_accept_at, chosenAt: r.chosen_at })),
    };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

/** A raw token amount in whole units, as a decimal string with no trailing zeros (`1500000`, 6 → `1.5`). */
export function formatUnits(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const v = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = decimals > 0 ? (v % base).toString().padStart(decimals, '0').replace(/0+$/, '') : '';
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}
