// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The person-scoped reads behind `my_schedule`, `my_jobs` and `my_payments` (workspace decisions 0133 and 0134 rule 3;
 * the agents review of 2026-12-14, item 1): the plane half of what `person.ts` held, split from the local-time helpers
 * and the reduced row types, which moved to `@cofferdam/tools` (`time.ts`). Every read starts from the session owner's
 * account root, which the plane took from its own records (`ToolOwner`), and resolves the person's records
 * server-side, as the routes do:
 *
 * - the schedule: `root → Work pseudonym → schedule key` (`scheduleKeyOf`), the person's `WorkerScheduleDO`;
 * - jobs and offers: the hirer's keyed tag (`hirerTag`) and the worker's Work pseudonym over D1 `WORK_DB`'s
 *   `job_requests` and `job_offers`, read only (no settle, so a read never changes a job);
 * - payments: the plane's own webhook-fed activity record (`ActivityDO`, decision 0032) for each account of the root's
 *   succession chain and each webhook-fed token, and, as the Activity route reads them (`services/activity.ts`), the
 *   chain's logs through `activityScan.ts` for what the record lacks: blocks before `ACTIVITY_INDEX_FROM_BLOCK`, a token
 *   no webhook feeds, every block while the store is off, within the routes' per-request call budget.
 *
 * Nothing here returns an address, a hash, a counterparty, a key, a pseudonym, an escrow, an offer id or an inbox: each
 * read reduces its rows before they leave this file, so the runner above it never holds one. A transfer between two
 * accounts of the same person (a generation's move) is neither money in nor money out.
 */

import type { HirerJobRow, PaymentRow, SourceGap, WorkerOfferRow } from '@cofferdam/tools/time';

import { mainnetEnabled } from '../../chain/chains.js';
import type { Env } from '../../env.js';
import { activityOptions } from '../../routes/activity.js';
import { ACTIVITY_TOKENS, readerFor, STORE_CHAINS, type ActivityToken } from '../../services/activity.js';
import { MAX_LIST, type ActivityStore } from '../../services/activityStore.js';
import { MAX_LOG_CALLS, PUBLIC_LOG_RANGE, scanBackward, type LogReader, type TransferLog } from '../../services/activityScan.js';
import { MAX_HOPS, successionPortOf, type AccountSuccessionPort } from '../../services/accountSuccession.js';
import { assignmentKey, scheduleKeyOf, type AssignmentView, type WorkerSchedule } from '../../services/schedule/store.js';
import { ACCEPT_WINDOW_MS, CHOSEN_TTL_MS, hirerTag, JOB_RETENTION_MS } from '../../services/work/jobRequests.js';
import { pseudonymKey, workPseudonym } from '../../services/work/pseudonym.js';

// ── The sources ───────────────────────────────────────────────────────────────────────────────────────────────────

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
  /** Transfers with `fromS <= at < toS`, unix seconds. `extraAccounts`: ephemeral one-time addresses from the phone. */
  payments(root: string, fromS: number, toS: number, extraAccounts?: readonly string[]): Promise<PaymentsRead>;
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

/**
 * A chain whose payments the plane reads: its webhook-fed record when the store is on, and the activity routes' log
 * reader for what the record lacks (blocks before `indexFromBlock`, a token no webhook feeds, every block while the
 * store is off), as `routes/activity.ts` reads them.
 */
export interface RecordedChain {
  chainId: number;
  /** The webhook-fed record; null while the store is off, when every block is scanned. */
  store: ActivityStore | null;
  /** `ACTIVITY_INDEX_FROM_BLOCK`: the store's record starts here; a stored row below it is not read (as the routes). */
  indexFromBlock: number | null;
  /** The chain's log reader for one token (`services/activity.ts` `readerFor`). Absent, nothing is scanned. */
  logReader?: (token: ActivityToken) => LogReader;
  /** Inclusive blocks per `eth_getLogs` call (`ACTIVITY_LOG_RANGE`; the public node's 200 when absent). */
  logRange?: number;
}

/** Seconds per block of the recorded chains, to place the record's first block in time when no reader can say. */
const BLOCK_SECONDS: Record<number, number> = { 8453: 2, 84532: 2 };

/** The most transfers one scan of one account and token keeps; past it the totals say they may be low. */
export const MAX_SCAN_MATCHES = MAX_PAYMENT_PAGES * MAX_LIST;
/** Block-time probes per bound of a scanned window (each one call of the budget). */
const TIME_PROBES = 3;

/** The call budget of one payments read ran out. */
class BudgetSpent extends Error {}

/**
 * One run's chain calls: at most `left`, the same call never made twice (each scan's chunks are shared). One budget
 * serves every payments read of a run (`runScanBudget`), so parallel reads and Code Mode's inner calls share it.
 */
export class ScanBudget {
  exhausted = false;
  constructor(public left: number) {}
  async call<T>(memo: Map<string, Promise<T>>, key: string, fn: () => Promise<T>): Promise<T> {
    const hit = memo.get(key);
    if (hit) return hit;
    if (this.left <= 0) {
      this.exhausted = true;
      throw new BudgetSpent('activity scan budget spent');
    }
    this.left--;
    const p = fn();
    memo.set(key, p);
    // A refused call is not kept: a retry asks again (and pays again).
    p.catch(() => memo.delete(key));
    return p;
  }
}

/** A reader whose every call is counted against the read's budget and made once. */
function budgeted(reader: LogReader, budget: ScanBudget, times: Map<string, Promise<number>>): LogReader & { blockTimestamp(block: number): Promise<number> } {
  const logs = new Map<string, Promise<TransferLog[]>>();
  const heads = new Map<string, Promise<number>>();
  return {
    head: () => budget.call(heads, 'head', () => reader.head()),
    transfers: (from, to) => budget.call(logs, `${from}:${to}`, () => reader.transfers(from, to)),
    blockTimestamp: (block) => {
      if (!reader.blockTimestamp) return Promise.reject(new Error('no block timestamps'));
      return budget.call(times, String(block), () => reader.blockTimestamp!(block));
    },
  };
}

type Point = [block: number, at: number];

/**
 * A block near `target` (unix seconds) between two placed blocks, by interpolation, at most `TIME_PROBES` probes:
 * `before` answers a block whose time is under `target` (every block at or after the target follows it), `after` one
 * whose time is at or past it (every block before the target precedes it). Unplaced probes leave the bracket wider,
 * never wrong: the scan then reads more chunks.
 */
async function placeBlock(ts: (b: number) => Promise<number>, target: number, lo: Point, hi: Point, side: 'before' | 'after', margin: number): Promise<number> {
  let [lb, lt] = lo;
  let [hb, ht] = hi;
  for (let i = 0; i < TIME_PROBES && hb - lb > margin + 1; i++) {
    let g = ht > lt ? lb + Math.floor(((target - lt) * (hb - lb)) / (ht - lt)) : Math.floor((lb + hb) / 2);
    g += side === 'before' ? -margin : margin;
    g = Math.min(hb - 1, Math.max(lb + 1, g));
    const t = await ts(g);
    if (t < target) [lb, lt] = [g, t];
    else [hb, ht] = [g, t];
  }
  return side === 'before' ? lb : hb;
}

/**
 * The transfers of an account set for one token in `fromS <= at < toS` and blocks up to `cap`, from the chain's logs
 * through the activity routes' backward scan (`activityScan.ts` `scanBackward`), within the read's budget. `complete`
 * only when every account's scan reached the window's first block with fewer than `MAX_SCAN_MATCHES` transfers; a
 * refused call, a spent budget or a log with no time is never complete (never a false zero).
 */
async function scanWindow(
  reader: LogReader & { blockTimestamp(block: number): Promise<number> },
  accounts: ReadonlySet<string>,
  opts: { fromS: number; toS: number; cap: number | null; range: number },
): Promise<{ logs: TransferLog[]; complete: boolean }> {
  try {
    const ts = (b: number) => reader.blockTimestamp(b);
    const capBlock = opts.cap ?? (await reader.head());
    if (capBlock < 0) return { logs: [], complete: true };
    const tCap = await ts(capBlock);
    // The window ends before the cap's block was made: nothing at or under the cap is in it.
    if (tCap < opts.fromS) return { logs: [], complete: true };
    const genesis: Point = [0, await ts(0)];
    const lower = genesis[1] < opts.fromS ? await placeBlock(ts, opts.fromS, genesis, [capBlock, tCap], 'before', opts.range) : 0;
    const lowPoint: Point = [lower, await ts(lower)];
    const upper = tCap >= opts.toS ? await placeBlock(ts, opts.toS, lowPoint, [capBlock, tCap], 'after', opts.range) : capBlock;
    const logs: TransferLog[] = [];
    let complete = true;
    const span = Math.max(0, upper - lower + 1);
    for (const account of accounts) {
      const { matches, cursor } = await scanBackward(reader, account, {
        upper,
        lower,
        limit: MAX_SCAN_MATCHES,
        range: opts.range,
        // The budget bounds the calls; the walk itself may cover the whole window (cached chunks cost nothing).
        maxCalls: Math.ceil(span / opts.range) + 1,
      });
      if (cursor !== null) complete = false;
      for (const m of matches) {
        if (!m.timestamp) complete = false;
        else if (m.timestamp >= opts.fromS && m.timestamp < opts.toS) logs.push(m);
      }
    }
    return { logs, complete };
  } catch {
    return { logs: [], complete: false };
  }
}

/**
 * The payments of an account set, reduced (`PaymentRow`). From each chain's store, for a webhook-fed token: newest
 * first, page by page back to `fromS`, at most `MAX_PAYMENT_PAGES` pages per account and token (`truncated` past it),
 * a stored row below `indexFromBlock` dropped as the activity routes drop it. What the store does not hold is read from
 * the chain's logs with the activity routes' scan, as `services/activity.ts` reads it: the blocks before the record
 * when the period may start before it, a token no webhook feeds and every block while the store is off, all within one
 * budget of `maxCalls` chain calls (`MAX_LOG_CALLS`, the routes' per-request budget). A transfer between two accounts
 * of the set is left out; the same transfer seen from two accounts, or from the store and the scan, counts once.
 *
 * `beforeRecord` is set when the period may start before the record and the blocks before it were not all read (no
 * reader, a refused call or the budget spent): with a reader the record's first block is placed exactly, else from the
 * stored row nearest to it and the chain's block time, or not placed at all when the chain holds no row of the person.
 * `truncated` is set when a scan of a token the record does not hold could not cover the whole period, or the store's
 * pages ran out. Neither ever turns into a complete total.
 */
export async function readPayments(
  accounts: readonly string[],
  chains: readonly RecordedChain[],
  fromS: number,
  toS: number,
  opts: { maxCalls?: number; budget?: ScanBudget } = {},
): Promise<{ rows: PaymentRow[]; truncated: boolean; beforeRecord: boolean }> {
  const mine = new Set(accounts.map((a) => a.toLowerCase()));
  const seen = new Set<string>();
  // Collapse same-tx transfers of the same token and direction (e.g. a 50 + 25 one-time bundle = 1 payment of 75).
  const byTx = new Map<string, PaymentRow>();
  const rows: PaymentRow[] = [];
  const budget = opts.budget ?? new ScanBudget(Math.max(0, opts.maxCalls ?? MAX_LOG_CALLS));
  let truncated = false;
  let beforeRecord = false;
  const add = (chainId: number, token: ActivityToken, t: { hash: string; logIndex: number; from: string; to: string; value: bigint | string; timestamp: number }) => {
    if (t.timestamp < fromS || t.timestamp >= toS) return;
    const from = t.from.toLowerCase();
    const to = t.to.toLowerCase();
    if (mine.has(from) && mine.has(to)) return;
    const hash = t.hash.toLowerCase();
    const key = `${chainId}:${hash}:${t.logIndex}`;
    if (seen.has(key)) return;
    seen.add(key);
    const direction: 'in' | 'out' = mine.has(from) ? 'out' : 'in';
    const txKey = `${chainId}:${hash}:${token.symbol}:${direction}`;
    const existing = byTx.get(txKey);
    if (existing) {
      existing.value += BigInt(t.value);
      return;
    }
    const row: PaymentRow = { token: token.symbol, decimals: token.decimals, direction, value: BigInt(t.value), at: t.timestamp };
    byTx.set(txKey, row);
    rows.push(row);
  };
  for (const { chainId, store, indexFromBlock, logReader, logRange } of chains) {
    const tokens = ACTIVITY_TOKENS[chainId] ?? [];
    const range = Math.max(1, logRange ?? PUBLIC_LOG_RANGE);
    const times = new Map<string, Promise<number>>();
    const readers = new Map<string, ReturnType<typeof budgeted>>();
    const readerOf = (token: ActivityToken) => {
      if (!logReader) return null;
      let r = readers.get(token.address);
      if (!r) readers.set(token.address, (r = budgeted(logReader(token), budget, times)));
      return r;
    };
    const recorded = store && indexFromBlock !== null ? { store, indexFromBlock } : null;
    const fed = recorded ? tokens.filter((t) => t.webhookFed) : [];
    let endedEarly = false;
    let anchor: { block: number; at: number } | null = null;
    for (const token of fed) {
      const { store: st, indexFromBlock: from0 } = recorded!;
      for (const account of mine) {
        let toBlock: number | null = null;
        let passedStart = false;
        let ended = false;
        for (let page = 0; ; page++) {
          if (page >= MAX_PAYMENT_PAGES) {
            truncated = true;
            break;
          }
          const batch = await st.list(chainId, account, token.address, MAX_LIST, toBlock);
          for (const t of batch) {
            if (!anchor || Math.abs(t.blockNumber - from0) < Math.abs(anchor.block - from0)) anchor = { block: t.blockNumber, at: t.timestamp };
            // Older than the record (newest first, so every row after it is too): not read, and the record ends here.
            if (t.blockNumber < from0) {
              ended = true;
              break;
            }
            if (t.timestamp < fromS) passedStart = true;
            add(chainId, token, t);
          }
          if (ended || passedStart) break;
          const oldest = batch[batch.length - 1];
          if (batch.length < MAX_LIST || !oldest) {
            ended = true;
            break;
          }
          toBlock = oldest.blockNumber - 1;
          if (toBlock < from0) {
            ended = true;
            break;
          }
        }
        if (ended && !passedStart) endedEarly = true;
      }
    }
    if (endedEarly) {
      const from0 = recorded!.indexFromBlock;
      const probe = readerOf(fed[0]!);
      let recordStart: number | null;
      if (probe) {
        recordStart = await probe.blockTimestamp(from0).catch(() => null);
      } else {
        const perBlock = BLOCK_SECONDS[chainId];
        recordStart = anchor && perBlock ? anchor.at - (anchor.block - from0) * perBlock : null;
      }
      if (recordStart === null) beforeRecord = true;
      else if (recordStart > fromS) {
        // The period starts before the record: read the blocks before it from the chain, as the activity route does.
        for (const token of fed) {
          const reader = readerOf(token);
          if (!reader) {
            beforeRecord = true;
            continue;
          }
          const gap = await scanWindow(reader, mine, { fromS, toS, cap: from0 - 1, range });
          for (const l of gap.logs) add(chainId, token, l);
          if (!gap.complete) beforeRecord = true;
        }
      }
    }
    // A token the record does not hold (no webhook feeds it, or the store is off): its whole period from the chain.
    for (const token of tokens.filter((t) => !fed.includes(t))) {
      const reader = readerOf(token);
      if (!reader) {
        truncated = true;
        continue;
      }
      const scan = await scanWindow(reader, mine, { fromS, toS, cap: null, range });
      for (const l of scan.logs) add(chainId, token, l);
      if (!scan.complete) truncated = true;
    }
  }
  return { rows, truncated, beforeRecord };
}

/**
 * The chains the plane reads payments on, as the activity routes read them (`routes/activity.ts` `activityOptions`):
 * each of `STORE_CHAINS` with its store when bound and indexing (else null, and every block is scanned) and its log
 * reader. `logReader` replaces the chain's reader (the tests').
 */
export function recordedChains(env: Env, logReader?: (chainId: number, token: ActivityToken) => LogReader): RecordedChain[] {
  return [...STORE_CHAINS].map((chainId) => {
    const o = activityOptions(env, chainId);
    return {
      chainId,
      store: o.store ?? null,
      indexFromBlock: o.store && o.indexFromBlock != null ? o.indexFromBlock : null,
      logReader: logReader ? (t) => logReader(chainId, t) : (t) => readerFor(chainId, t, o),
      ...(o.logRange ? { logRange: o.logRange } : {}),
    };
  });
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
export function envPersonSources(
  env: Env,
  opts: { logReader?: (chainId: number, token: ActivityToken) => LogReader; budget?: ScanBudget } = {},
): PersonSources {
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

    async payments(root, fromS, toS, extraAccounts) {
      const chains = recordedChains(env, opts.logReader);
      if (!chains.length) return { ok: false, reason: 'no_record' };
      try {
        const base = await accountSetOf(root, successionPortOf(env));
        const accounts = extraAccounts?.length ? [...new Set([...base, ...extraAccounts.map((a) => a.toLowerCase())])] : base;
        const { rows, truncated, beforeRecord } = await readPayments(accounts, chains, fromS, toS, opts.budget ? { budget: opts.budget } : {});
        const uncovered = mainnetEnabled(env) ? Object.values(UNRECORDED_NAMES) : [];
        return { ok: true, rows, truncated, beforeRecord, uncovered };
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
    },
  };
}

/** One chain-scan budget per run: keyed on the run's tool deps, which each run builds afresh (`defaultToolDeps`). */
const runBudgets = new WeakMap<object, ScanBudget>();

/** The run's shared scan budget (`MAX_LOG_CALLS` chain calls for all its payments reads together). */
export function runScanBudget(deps: object): ScanBudget {
  let b = runBudgets.get(deps);
  if (!b) runBudgets.set(deps, (b = new ScanBudget(MAX_LOG_CALLS)));
  return b;
}

/** The sources a tool reads through: the deps' (the tests' fakes), else the env's, with the run's one scan budget. */
export function personSourcesOf(ctx: { env: Env; deps: { person?(env: Env): PersonSources } }): PersonSources {
  if (ctx.deps.person) return ctx.deps.person(ctx.env);
  return envPersonSources(ctx.env, { budget: runScanBudget(ctx.deps) });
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
