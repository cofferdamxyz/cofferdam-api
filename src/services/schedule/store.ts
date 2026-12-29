// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/// <reference lib="esnext.temporal" />

/**
 * The worker's schedule (workspace docs/product/assignments.md §2.1, §2.4, §2.5, §3 and §6; decision 0133 rule 4): one
 * `WorkerScheduleDO` per schedule key holds that worker's Assignments, the append-only override log of each, and
 * decides every accept and every plan change against the worker's firm time in the same step, so the first commitment
 * wins (§3.2 rule 1).
 *
 * - **What it holds.** An Assignment's schedule rules (the pattern, zone, start, end or estimate, preparation, rest,
 *   timing, mode, exclusive), its place (`remote` or `onsite`, no cell yet), its state, and its `detail`: ciphertext the
 *   phone sealed, with its SHA-256, never opened here. Never an account, a handle, a nullifier, a name or free text in
 *   clear; the issuer is a kind and, for a hirer, the hirer's own schedule key.
 * - **The log** (§2.5). Each entry carries `seq`, `prev` (the SHA-256 of the entry before it; the first's is the hash
 *   of the base Assignment), its own hash, the kind, the target, the effect, the author's side and the time. Entries
 *   are never edited or deleted: a proposal and its answer are separate entries (`accept`, `reject`), and undoing one
 *   is a later `supersede`. Only an offer that never became firm goes with its whole log, when another replaces it. An entry is in effect when the Assignment is the worker's own (`self`), or when the other
 *   side accepted it, and no `supersede` withdrew it.
 * - **The check** (§3.1, §3.2). An accept, a busy self entry and an accepted plan are refused when their committed
 *   intervals overlap another firm Assignment's (`accepted` or `active`, or a self entry marked busy); offers hold no
 *   time. A refusal names the worker's own Assignments it hits, for the worker only.
 * - **An award** (`recordAward`, §3.2 rules 3 and 5) is a fact, not a request: it is written even over firm time, and the
 *   clash it makes is answered in the worker's own list (`clashes`) while both stay firm, never to an issuer.
 *
 * Facts with evidence (§2.5, Plans and facts), offer deadlines, `active`/`completed` written by an alarm, the
 * settlement alarms and the retention sweep (§6) are not built: `active` and `completed` are answered from the clock.
 *
 * This module holds the SQL (run on `node:sqlite` by the tests) and the client; the class is `workerScheduleDO.ts`,
 * which imports `cloudflare:workers`.
 */

import { sha256, toHex } from 'viem';

import { clashes, committedIntervals, type Interval } from './conflict.js';
import { END_OF_TIME, expand, MAX_BLOCKS, ScheduleError, type Block, type DutyPattern, type Expansion, type ScheduleInput, type ScheduleOverride, type Window } from './expand.js';

export type IssuerKind = 'self' | 'hirer' | 'company';
export type AssignmentState =
  | 'offered'
  | 'accepted'
  | 'active'
  | 'completed'
  | 'declined'
  | 'expired'
  | 'withdrawn'
  | 'cancelled'
  | 'terminated';
export type Side = 'worker' | 'issuer';
export type Place = 'remote' | 'onsite';

/** The plan kinds an entry may carry (§2.5); `accept`, `reject` and `supersede` answer or withdraw one. */
export type PlanKind = 'moveStart' | 'moveEnd' | 'cancelBlock' | 'addBlock' | 'leave' | 'absence' | 'extendTerm' | 'shortenTerm';
export type EntryKind = PlanKind | 'accept' | 'reject' | 'supersede';

/** An Assignment as written: the schedule rules and what the plane keeps beside them. */
export interface AssignmentDraft {
  schedule: ScheduleInput;
  mode: 'contractor' | 'employment';
  place: Place;
  /** A self entry commits time only when busy (§3.2 rule 7); ignored for any other issuer. */
  busy?: boolean;
  /** Base64 of the sealed detail, or absent. */
  detail?: string;
}

/** A plan's effect, as the wire carries it: an override without its `seq`. */
export type PlanEffect =
  | { kind: 'moveStart' | 'moveEnd'; target: string; to: string; carryForward?: boolean }
  | { kind: 'cancelBlock'; target: string }
  | { kind: 'addBlock'; start: string; end: string }
  | { kind: 'leave' | 'absence'; target: string; from?: string; to?: string; paid?: boolean }
  | { kind: 'extendTerm' | 'shortenTerm'; to: string };

export interface LogEntry {
  seq: number;
  prev: string;
  hash: string;
  kind: EntryKind;
  /** A block's key for a plan; the answered or withdrawn entry's `seq` for `accept`, `reject`, `supersede`. */
  target: string | null;
  effect: PlanEffect | null;
  side: Side;
  at: number;
}

export interface PendingEntry {
  seq: number;
  kind: PlanKind;
  side: Side;
  at: number;
  effect: PlanEffect;
}

export interface AssignmentView {
  id: string;
  issuer: IssuerKind;
  state: AssignmentState;
  place: Place;
  mode: 'contractor' | 'employment';
  timing: 'exact' | 'flexible';
  zone: string;
  pattern: DutyPattern['kind'];
  busy?: true;
  detail?: string;
  detailHash?: string;
  /** The log's head: the last entry's hash, or the base Assignment's. */
  head: string;
  blocks: Block[];
  pending: PendingEntry[];
  /** Open clashes inside the window with the worker's other firm Assignments (§3.2 rule 5); absent when there are none. */
  clashes?: ClashView[];
}

export interface ClashView {
  /** The worker's own Assignment the change hits. */
  assignment: string;
  /** The overlap, UTC milliseconds. */
  start: number;
  end: number;
}

export type ScheduleResult<T> = ({ ok: true } & T) | { ok: false; error: ScheduleRefusal; clashes?: ClashView[]; message?: string };

export type ScheduleRefusal =
  | 'not_found'
  | 'not_offered'
  | 'schedule_clash'
  | 'bad_schedule'
  | 'not_pending'
  | 'own_entry'
  | 'assignment_limit'
  | 'log_limit';

/** The slice of `ctx.storage.sql` the schedule uses. */
export interface ScheduleSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

/**
 * Live Assignments one worker's object holds before it refuses more: offers, accepted and active ones, and the worker's
 * own entries. Declined, withdrawn and expired offers do not count, so no issuer can fill a schedule with dead offers.
 */
export const MAX_ASSIGNMENTS = 500;
/** Log entries per Assignment. */
export const MAX_LOG_ENTRIES = 1000;
/** The widest window a list expands, UTC milliseconds: three months and a little. */
export const MAX_WINDOW_MS = 100 * 86_400_000;
/** The longest sealed detail, in base64 characters (6 KiB of ciphertext). */
export const MAX_DETAIL_CHARS = 8192;
/** The whole time line, for an accept's own expansion (bounded by the Assignment itself). */
const EVERYTHING: Window = { from: Date.UTC(1970, 0, 1), to: END_OF_TIME };
/** How far another Assignment's blocks can reach into a window through its preparation days (14) and rest (168 h). */
const REACH_MS = 22 * 86_400_000;

/** The log entries and blocks, over all its Assignments, past which one count stops: the number of base blocks one expansion may make. */
export const MAX_COUNT_READS = MAX_BLOCKS;
/** Every instant there is: `expand` drops the blocks outside its window without a word, and here none are. */
const ALL_TIME: Window = { from: -8.64e15, to: 8.64e15 };
/** The end the count gives a term without one: two days past the last minute a schedule can name, so later than any start written in one, in any zone. */
const NO_END = { endEstimate: '9999-12-31T23:59', estimateMarginDays: 2 };

const FIRM: readonly AssignmentState[] = ['accepted', 'active'];

export function migrateScheduleTables(sql: ScheduleSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS assignments (
       id TEXT PRIMARY KEY,
       issuer TEXT NOT NULL,
       issuer_key TEXT,
       schedule TEXT NOT NULL,
       mode TEXT NOT NULL,
       place TEXT NOT NULL,
       busy INTEGER NOT NULL DEFAULT 0,
       state TEXT NOT NULL,
       detail TEXT,
       detail_hash TEXT,
       base_hash TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       job_ref TEXT
     )`,
  );
  // `job_ref` came after the first table; add it where an older object lacks it.
  const columns = sql.exec('PRAGMA table_info(assignments)').toArray().map((c) => String(c.name));
  if (!columns.includes('job_ref')) sql.exec('ALTER TABLE assignments ADD COLUMN job_ref TEXT');
  sql.exec('CREATE INDEX IF NOT EXISTS assignments_job_ref ON assignments (issuer_key, job_ref)');
  sql.exec(
    `CREATE TABLE IF NOT EXISTS log (
       assignment_id TEXT NOT NULL,
       seq INTEGER NOT NULL,
       prev TEXT NOT NULL,
       hash TEXT NOT NULL,
       kind TEXT NOT NULL,
       target TEXT,
       effect TEXT,
       side TEXT NOT NULL,
       at INTEGER NOT NULL,
       PRIMARY KEY (assignment_id, seq)
     )`,
  );
}

/** `asg_` and 128 random bits, base64url. */
export function newAssignmentId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return `asg_${btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

/** JSON with keys sorted at every level, so a hash names the content and not the order it was written in. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

const hashOf = (value: unknown): string => sha256(toHex(new TextEncoder().encode(canonical(value))));

/** The SHA-256 of a base64 ciphertext's bytes, `0x` hex; null when it is not base64. */
export function detailHashOf(detail: string): string | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(detail) || detail.length % 4 !== 0) return null;
  try {
    const bin = atob(detail);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return sha256(bytes);
  } catch {
    return null;
  }
}

interface Row {
  id: string;
  issuer: IssuerKind;
  issuerKey: string | null;
  schedule: ScheduleInput;
  mode: 'contractor' | 'employment';
  place: Place;
  busy: boolean;
  state: AssignmentState;
  detail: string | null;
  detailHash: string | null;
  baseHash: string;
}

function rowOf(r: Record<string, unknown>): Row {
  return {
    id: String(r.id),
    issuer: String(r.issuer) as IssuerKind,
    issuerKey: r.issuer_key == null ? null : String(r.issuer_key),
    schedule: JSON.parse(String(r.schedule)) as ScheduleInput,
    mode: String(r.mode) as Row['mode'],
    place: String(r.place) as Place,
    busy: Number(r.busy) === 1,
    state: String(r.state) as AssignmentState,
    detail: r.detail == null ? null : String(r.detail),
    detailHash: r.detail_hash == null ? null : String(r.detail_hash),
    baseHash: String(r.base_hash),
  };
}

function readRow(sql: ScheduleSql, id: string): Row | null {
  const r = sql.exec('SELECT * FROM assignments WHERE id = ?', id).toArray()[0];
  return r ? rowOf(r) : null;
}

function readLog(sql: ScheduleSql, id: string): LogEntry[] {
  return sql
    .exec('SELECT seq, prev, hash, kind, target, effect, side, at FROM log WHERE assignment_id = ? ORDER BY seq', id)
    .toArray()
    .map((r) => ({
      seq: Number(r.seq),
      prev: String(r.prev),
      hash: String(r.hash),
      kind: String(r.kind) as EntryKind,
      target: r.target == null ? null : String(r.target),
      effect: r.effect == null ? null : (JSON.parse(String(r.effect)) as PlanEffect),
      side: String(r.side) as Side,
      at: Number(r.at),
    }));
}

const isPlan = (k: EntryKind): k is PlanKind => k !== 'accept' && k !== 'reject' && k !== 'supersede';

/** The plans in effect and the proposals still open, from the log alone. */
export function effective(issuer: IssuerKind, log: readonly LogEntry[]): { overrides: ScheduleOverride[]; pending: PendingEntry[] } {
  const answered = new Map<number, 'accept' | 'reject'>();
  const withdrawn = new Set<number>();
  for (const e of log) {
    const target = Number(e.target);
    if (e.kind === 'accept' || e.kind === 'reject') answered.set(target, e.kind);
    if (e.kind === 'supersede') withdrawn.add(target);
  }
  const overrides: ScheduleOverride[] = [];
  const pending: PendingEntry[] = [];
  for (const e of log) {
    if (!isPlan(e.kind) || !e.effect || withdrawn.has(e.seq)) continue;
    const answer = answered.get(e.seq);
    if (issuer === 'self' || answer === 'accept') overrides.push({ ...e.effect, seq: e.seq } as ScheduleOverride);
    else if (!answer) pending.push({ seq: e.seq, kind: e.kind, side: e.side, at: e.at, effect: e.effect });
  }
  return { overrides, pending };
}

/**
 * The state as the clock reads it: an accepted Assignment is active once its first block starts, completed after its
 * last; a rolling term never completes on the clock, since its last block is only where the expander stopped.
 */
function stateAt(row: Row, expansion: Expansion, now: number): AssignmentState {
  const blocks = expansion.blocks;
  if (row.state !== 'accepted' || !blocks.length) return row.state;
  if (now >= blocks[blocks.length - 1]!.end && !expansion.rolling) return 'completed';
  if (now >= blocks[0]!.start) return 'active';
  return 'accepted';
}

const firm = (row: Row): boolean => FIRM.includes(row.state) && (row.issuer !== 'self' || row.busy);

/** The time an Assignment commits under the given overrides, over its whole term. */
function commitsOf(row: Row, overrides: readonly ScheduleOverride[]): Interval[] {
  return committedIntervals(row.schedule, expand(row.schedule, overrides, EVERYTHING));
}

/**
 * Every clash between `mine` and the worker's other firm Assignments. A block-wise Assignment is expanded only over a
 * window around `mine`; an exclusive one or a term commits its whole term, first block to last, so it is expanded over
 * everything, or a window would commit only the blocks inside it and let an offer through its off days.
 */
function clashesWith(sql: ScheduleSql, exceptId: string, mine: readonly Interval[]): ClashView[] {
  if (!mine.length) return [];
  const from = Math.min(...mine.map((i) => i.start)) - REACH_MS;
  const to = Math.max(...mine.map((i) => i.end)) + REACH_MS;
  const out: ClashView[] = [];
  const rows = sql.exec(`SELECT * FROM assignments WHERE state IN ('accepted', 'active') AND id <> ?`, exceptId).toArray().map(rowOf);
  for (const other of rows) {
    if (!firm(other)) continue;
    let theirs: Interval[];
    try {
      const { overrides } = effective(other.issuer, readLog(sql, other.id));
      const whole = other.schedule.exclusive === true || other.schedule.pattern.kind === 'term';
      theirs = whole ? commitsOf(other, overrides) : committedIntervals(other.schedule, expand(other.schedule, overrides, { from, to }));
    } catch {
      // An Assignment that no longer expands blocks nothing rather than everything; the worker sees it in the list.
      continue;
    }
    for (const c of clashes(mine, theirs)) out.push({ assignment: other.id, start: c.start, end: c.end });
  }
  return out.sort((a, b) => a.start - b.start);
}

/**
 * The clashes a plan on a firm Assignment would make (§3.2 rule 4). One that already stands, which only an award leaves,
 * is not the plan's: a plan that keeps or shrinks it passes, or the worker could never clear it block by block.
 */
function newClashes(sql: ScheduleSql, id: string, before: readonly Interval[], after: readonly Interval[]): ClashView[] {
  const found = clashesWith(sql, id, after);
  if (!found.length) return found;
  const standing = clashesWith(sql, id, before);
  return found.filter((f) => !standing.some((s) => s.assignment === f.assignment && s.start <= f.start && f.end <= s.end));
}

/**
 * `active` counts the schedule's rows, not work escrows: see `activeDuring`. `not_found`: no live job of an issuer has the
 * id. `not_established`: `activeDuring` has no number to give.
 */
export type ActiveCount = { ok: true; active: number } | { ok: false; error: 'not_found' | 'not_established' };

/** One Assignment's time as `activeDuring` reads it. */
interface RowTime {
  /** Its blocks in order, joined where they touch or overlap, without those that last no moment. */
  stretches: Window[];
  /** A contractor's single block kept under a job's reference, with the changes agreed to it. */
  single: boolean;
  /** Log entries and blocks read for it. */
  reads: number;
}

const PATTERNS: readonly string[] = ['block', 'cycle', 'weekly', 'term'] satisfies DutyPattern['kind'][];

/** Throws when the log or the schedule does not read or expand, and on two faults that would otherwise pass unseen as less time. */
function timeOf(sql: ScheduleSql, r: Record<string, unknown>): RowTime {
  const schedule = JSON.parse(String(r.schedule)) as ScheduleInput;
  const log = readLog(sql, String(r.id));
  // `expand` makes no block of a pattern it does not know, and `effective` passes over a plan without its effect.
  if (!PATTERNS.includes(schedule.pattern.kind) || log.some((e) => isPlan(e.kind) && !e.effect)) throw new Error('unreadable assignment');
  // Left to itself, `expand` ends a term without an end a year past its start or its window's, whichever is later: in this
  // window that is too early for a start the store let move further. With `NO_END` every accepted change fits.
  const open = schedule.pattern.kind === 'term' && !schedule.end && !schedule.endEstimate;
  const { blocks } = expand(open ? { ...schedule, ...NO_END } : schedule, effective(String(r.issuer) as IssuerKind, log).overrides, ALL_TIME);
  const stretches: Window[] = [];
  const all = blocks.map((b) => ({ from: b.start, to: b.end })).filter((b) => b.from < b.to);
  for (const s of all.sort((a, b) => a.from - b.from)) {
    const before = stretches[stretches.length - 1];
    if (before && s.from <= before.to) before.to = Math.max(before.to, s.to);
    else stretches.push(s);
  }
  return { stretches, single: schedule.pattern.kind === 'block' && r.mode === 'contractor' && r.job_ref != null, reads: log.length + blocks.length };
}

/**
 * The most other rows of the schedule active at one moment of the job `id`'s blocks (§3.5; decision 0110 question 6). The
 * job is read from its own row with the changes both sides agreed to, and never counts itself, so it may be asked for as
 * an offer or again once accepted.
 *
 * **What the number is.** Rows of issuers whose stored state is `accepted` or `active`, each during its own blocks,
 * half-open. Not `stateAt`'s `active`, which spans the days off between two blocks. Preparation and rest are no blocks;
 * open offers and the worker's own entries never count. It is a count by the schedule's rows: the schedule cannot check
 * that an escrow funds all of a row's time, that the escrow still runs, that the row holds the job's real hours, or that
 * every award is recorded in it. Differences between the schedule and the real jobs can make the number wrong in either
 * direction: too high, for example, where an escrow funds less, has ended or was never awarded to the worker; too low
 * where a row lacks some of a job's real hours, an awarded job has no row, or its row does not say yet that it is awarded.
 *
 * **`not_established`**, when:
 * - the job and a counted row meet and either is anything but a contractor's single block under a job's reference: a
 *   cycle, a weekly pattern, a term, employment, an offer without a reference. The schedule holds time for those that a
 *   later horizon may never fund (§4.6);
 * - the job has no block, or none that lasts a moment;
 * - a query, a log or a schedule fails to read or expand, a pattern is of an unknown kind, or a plan entry lacks its
 *   effect. Other damage to a row may go unnoticed;
 * - more than `MAX_ASSIGNMENTS` rows would count, those whose blocks are over but whose state was never changed
 *   included; or the log entries and blocks read pass `MAX_COUNT_READS`. That is checked after each row, so a call may
 *   go over by the one it was reading.
 *
 * Reads only, and nothing calls it yet. **Whoever enforces a limit** needs one operation on this object that, in one
 * transaction:
 * - makes sure that every award it knows of for this worker is recorded in the schedule, or refuses;
 * - reads the job's real row with its agreed changes, or writes it first;
 * - goes on only with `ok` and `active` below the limit;
 * - commits exactly the time that was counted, or undoes what it wrote.
 *
 * `not_established` means "not available now": refuse, and conclude nothing about the worker. `not_found` means the job is
 * not a valid one, never that no place is taken. A later agreed change that lengthens committed work needs the same check.
 */
export function activeDuring(sql: ScheduleSql, id: string): ActiveCount {
  const unknown: ActiveCount = { ok: false, error: 'not_established' };
  const columns = 'id, issuer, schedule, mode, job_ref';
  try {
    const job = sql.exec(`SELECT ${columns} FROM assignments WHERE id = ? AND issuer <> 'self' AND state IN ('offered', 'accepted', 'active')`, id).toArray()[0];
    if (!job) return { ok: false, error: 'not_found' };
    const mine = timeOf(sql, job);
    let reads = mine.reads;
    if (!mine.stretches.length || reads > MAX_COUNT_READS) return unknown;
    const others = sql
      .exec(`SELECT ${columns} FROM assignments WHERE state IN ('accepted', 'active') AND issuer <> 'self' AND id <> ? LIMIT ?`, id, MAX_ASSIGNMENTS + 1)
      .toArray();
    if (others.length > MAX_ASSIGNMENTS) return unknown;
    const edges: { at: number; by: 1 | -1 }[] = [];
    for (const row of others) {
      const theirs = timeOf(sql, row);
      reads += theirs.reads;
      if (reads > MAX_COUNT_READS) return unknown;
      for (let i = 0, j = 0; i < mine.stretches.length && j < theirs.stretches.length; ) {
        const [a, b] = [mine.stretches[i]!, theirs.stretches[j]!];
        const from = Math.max(a.from, b.from);
        const to = Math.min(a.to, b.to);
        if (from < to) {
          if (!mine.single || !theirs.single) return unknown;
          edges.push({ at: from, by: 1 }, { at: to, by: -1 });
        }
        if (a.to < b.to) i++;
        else j++;
      }
    }
    // At one instant the ends come first: a block does not hold its last moment.
    edges.sort((a, b) => a.at - b.at || a.by - b.by);
    let active = 0;
    let now = 0;
    for (const e of edges) active = Math.max(active, (now += e.by));
    return { ok: true, active };
  } catch {
    return unknown;
  }
}

/** The live Assignments, the ones MAX_ASSIGNMENTS counts. */
function countAssignments(sql: ScheduleSql): number {
  return Number(
    sql.exec(`SELECT COUNT(*) AS n FROM assignments WHERE state IN ('offered', 'accepted', 'active') OR issuer = 'self'`).toArray()[0]?.n ?? 0,
  );
}

function insert(sql: ScheduleSql, row: Omit<Row, 'baseHash'>, now: number, jobRef: string | null = null): string {
  const baseHash = hashOf({
    id: row.id,
    issuer: row.issuer,
    issuerKey: row.issuerKey,
    schedule: row.schedule,
    mode: row.mode,
    place: row.place,
    busy: row.busy,
    detailHash: row.detailHash,
  });
  sql.exec(
    `INSERT INTO assignments (id, issuer, issuer_key, schedule, mode, place, busy, state, detail, detail_hash, base_hash, created_at, updated_at, job_ref)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.issuer,
    row.issuerKey,
    JSON.stringify(row.schedule),
    row.mode,
    row.place,
    row.busy ? 1 : 0,
    row.state,
    row.detail,
    row.detailHash,
    baseHash,
    now,
    now,
    jobRef,
  );
  return baseHash;
}

function setState(sql: ScheduleSql, id: string, state: AssignmentState, now: number): void {
  sql.exec('UPDATE assignments SET state = ?, updated_at = ? WHERE id = ?', state, now, id);
}

function append(sql: ScheduleSql, row: Row, log: readonly LogEntry[], entry: Omit<LogEntry, 'seq' | 'prev' | 'hash'>): LogEntry {
  const last = log[log.length - 1];
  const seq = (last?.seq ?? 0) + 1;
  const prev = last?.hash ?? row.baseHash;
  const hash = hashOf({ seq, prev, kind: entry.kind, target: entry.target, effect: entry.effect, side: entry.side, at: entry.at });
  sql.exec(
    'INSERT INTO log (assignment_id, seq, prev, hash, kind, target, effect, side, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    row.id,
    seq,
    prev,
    hash,
    entry.kind,
    entry.target,
    entry.effect ? JSON.stringify(entry.effect) : null,
    entry.side,
    entry.at,
  );
  return { seq, prev, hash, ...entry };
}

function scheduleError(err: unknown): { ok: false; error: 'bad_schedule'; message: string } {
  if (err instanceof ScheduleError) return { ok: false, error: 'bad_schedule', message: `${err.code}: ${err.message}` };
  throw err;
}

/** Whether the schedule expands at all, bounded and within the block limit: null, or the refusal. */
export function checkSchedule(schedule: ScheduleInput): string | null {
  try {
    expand(schedule, [], EVERYTHING);
    return null;
  } catch (err) {
    if (err instanceof ScheduleError) return `${err.code}: ${err.message}`;
    throw err;
  }
}

/**
 * The worker's own entry (§2.4: straight to `accepted`). A busy one commits time and is refused on a clash; a private
 * one commits none and is answered with the clashes it would have, as a warning. Run inside one transaction.
 */
export function addSelfEntry(sql: ScheduleSql, draft: AssignmentDraft, id: string, now: number): ScheduleResult<{ id: string; warnings: ClashView[] }> {
  if (countAssignments(sql) >= MAX_ASSIGNMENTS) return { ok: false, error: 'assignment_limit' };
  const busy = draft.busy === true;
  const row: Omit<Row, 'baseHash'> = {
    id,
    issuer: 'self',
    issuerKey: null,
    schedule: draft.schedule,
    mode: draft.mode,
    place: draft.place,
    busy,
    state: 'accepted',
    detail: draft.detail ?? null,
    detailHash: draft.detail ? detailHashOf(draft.detail) : null,
  };
  let found: ClashView[];
  try {
    const mine = committedIntervals(draft.schedule, expand(draft.schedule, [], EVERYTHING));
    found = clashesWith(sql, id, mine);
  } catch (err) {
    return scheduleError(err);
  }
  if (busy && found.length) return { ok: false, error: 'schedule_clash', clashes: found };
  insert(sql, row, now);
  return { ok: true, id, warnings: busy ? [] : found };
}

/**
 * Who offers: the issuer's kind and own schedule key and, for an offer made for a job, `ref`, the job's reference as
 * `offerRefOf` makes it (an HMAC, never the escrow or the job id in clear).
 */
export interface OfferIssuer {
  kind: 'hirer' | 'company';
  key: string;
  ref?: string;
}

/**
 * An issuer's offer (§2.4): it holds no time and is never checked here (§3.2 rule 2). Run inside one transaction.
 *
 * With a `ref` it is idempotent per job: while the same issuer's Assignment for that job is live (offered, accepted or
 * active) a repeat answers that Assignment's id and adds nothing; once the worker declined it (or it was withdrawn or
 * expired) a new offer replaces the dead one, whose row and log are deleted, so repeats never pile up.
 */
export function addOffer(sql: ScheduleSql, draft: AssignmentDraft, issuer: OfferIssuer, id: string, now: number): ScheduleResult<{ id: string }> {
  const ref = issuer.ref ?? null;
  if (ref !== null) {
    const live = sql
      .exec(`SELECT id FROM assignments WHERE issuer_key = ? AND job_ref = ? AND state IN ('offered', 'accepted', 'active') ORDER BY created_at LIMIT 1`, issuer.key, ref)
      .toArray()[0];
    if (live) return { ok: true, id: String(live.id) };
  }
  if (countAssignments(sql) >= MAX_ASSIGNMENTS) return { ok: false, error: 'assignment_limit' };
  const bad = checkSchedule(draft.schedule);
  if (bad) return { ok: false, error: 'bad_schedule', message: bad };
  if (ref !== null) {
    const dead = `SELECT id FROM assignments WHERE issuer_key = ? AND job_ref = ? AND state IN ('declined', 'withdrawn', 'expired')`;
    sql.exec(`DELETE FROM log WHERE assignment_id IN (${dead})`, issuer.key, ref);
    sql.exec(`DELETE FROM assignments WHERE id IN (${dead})`, issuer.key, ref);
  }
  insert(
    sql,
    {
      id,
      issuer: issuer.kind,
      issuerKey: issuer.key,
      schedule: draft.schedule,
      mode: draft.mode,
      place: draft.place,
      busy: false,
      state: 'offered',
      detail: draft.detail ?? null,
      detailHash: draft.detail ? detailHashOf(draft.detail) : null,
    },
    now,
    ref,
  );
  return { ok: true, id };
}

/** An award names its job: without the reference a repeat could not be told from a second job. */
export type AwardIssuer = OfferIssuer & { ref: string };

const spans = (list: readonly { start: number; end: number }[]): string => list.map((i) => `${i.start}-${i.end}`).join();

/**
 * Whether a stored offer, with the changes in effect on it, says the draft's own time, place, mode and rules. Never while
 * a change is open on it, from either side: answered after the award, it would alter what both agreed to.
 */
function saysTheSame(sql: ScheduleSql, row: Row, draft: AssignmentDraft): boolean {
  if (row.place !== draft.place || row.mode !== draft.mode) return false;
  const [a, b] = [row.schedule, draft.schedule];
  if (a.pattern.kind !== b.pattern.kind || (a.timing ?? 'exact') !== (b.timing ?? 'exact') || (a.exclusive ?? false) !== (b.exclusive ?? false)) return false;
  try {
    const { overrides, pending } = effective(row.issuer, readLog(sql, row.id));
    if (pending.length) return false;
    const theirs = expand(row.schedule, overrides, EVERYTHING);
    const ours = expand(draft.schedule, [], EVERYTHING);
    return spans(theirs.blocks) === spans(ours.blocks) && spans(committedIntervals(row.schedule, theirs)) === spans(committedIntervals(draft.schedule, ours));
  } catch {
    return false;
  }
}

/**
 * An award that already happened (§3.2 rules 3 and 5): the Assignment is firm at once, whatever else the worker holds.
 * A clash is answered, never a reason to refuse, and `MAX_ASSIGNMENTS` does not apply: it guards against offers and own
 * entries, and an award needs the worker's own accept first. Run inside one transaction.
 *
 * Written once per issuer and `ref`, whatever became of it: an Assignment that was ever firm (accepted, active,
 * completed, cancelled or terminated) answers its id and stays as it is, so a late repeat never brings an ended job
 * back. An offer still open becomes the accepted Assignment, its id, zone and sealed detail kept, when it says the same
 * (`saysTheSame`). Else it gives way whole, its detail and log too, to a new Assignment under a new id: the issuer wrote
 * it alone and the worker agreed to the draft. So does an offer that died (declined, withdrawn, expired), as in
 * `addOffer`.
 */
export function recordAward(sql: ScheduleSql, draft: AssignmentDraft, issuer: AwardIssuer, id: string, now: number): ScheduleResult<{ id: string; written: boolean; clashes: ClashView[] }> {
  const rows = sql.exec('SELECT * FROM assignments WHERE issuer_key = ? AND job_ref = ? ORDER BY created_at', issuer.key, issuer.ref).toArray().map(rowOf);
  const held = rows.find((r) => !['offered', 'declined', 'withdrawn', 'expired'].includes(r.state));
  if (held) return { ok: true, id: held.id, written: false, clashes: [] };
  const bad = checkSchedule(draft.schedule);
  if (bad) return { ok: false, error: 'bad_schedule', message: bad };
  const offer = rows.find((r) => r.state === 'offered');
  const kept = offer && saysTheSame(sql, offer, draft) ? offer.id : null;
  if (kept) {
    setState(sql, kept, 'accepted', now);
  } else {
    for (const r of rows) {
      sql.exec('DELETE FROM log WHERE assignment_id = ?', r.id);
      sql.exec('DELETE FROM assignments WHERE id = ?', r.id);
    }
    insert(
      sql,
      {
        id,
        issuer: issuer.kind,
        issuerKey: issuer.key,
        schedule: draft.schedule,
        mode: draft.mode,
        place: draft.place,
        busy: false,
        state: 'accepted',
        detail: draft.detail ?? null,
        detailHash: draft.detail ? detailHashOf(draft.detail) : null,
      },
      now,
      issuer.ref,
    );
  }
  const as = kept ?? id;
  return { ok: true, id: as, written: true, clashes: clashesWith(sql, as, committedIntervals(draft.schedule, expand(draft.schedule, [], EVERYTHING))) };
}

/** The worker accepts an offer: checked against every firm Assignment and committed in the same step (§3.2 rule 1). */
export function acceptOffer(sql: ScheduleSql, id: string, now: number): ScheduleResult<{ id: string; state: AssignmentState }> {
  const row = readRow(sql, id);
  if (!row) return { ok: false, error: 'not_found' };
  if (row.state !== 'offered') return { ok: false, error: 'not_offered' };
  let found: ClashView[];
  try {
    found = clashesWith(sql, id, commitsOf(row, effective(row.issuer, readLog(sql, id)).overrides));
  } catch (err) {
    return scheduleError(err);
  }
  if (found.length) return { ok: false, error: 'schedule_clash', clashes: found };
  setState(sql, id, 'accepted', now);
  return { ok: true, id, state: 'accepted' };
}

/** The worker declines an offer; it never held time. */
export function declineOffer(sql: ScheduleSql, id: string, now: number): ScheduleResult<{ id: string; state: AssignmentState }> {
  const row = readRow(sql, id);
  if (!row) return { ok: false, error: 'not_found' };
  if (row.state !== 'offered') return { ok: false, error: 'not_offered' };
  setState(sql, id, 'declined', now);
  return { ok: true, id, state: 'declined' };
}

/**
 * A plan change (§2.5). On the worker's own entry it takes effect at once and, when the entry is busy, is refused on a
 * clash (§3.2 rule 4); on an issuer's Assignment it is a proposal the other side answers. Either way it must expand.
 */
export function proposeChange(sql: ScheduleSql, id: string, side: Side, effect: PlanEffect, now: number): ScheduleResult<{ seq: number; head: string; pending: boolean }> {
  const row = readRow(sql, id);
  if (!row) return { ok: false, error: 'not_found' };
  if (row.issuer === 'self' && side !== 'worker') return { ok: false, error: 'not_found' };
  const log = readLog(sql, id);
  if (log.length >= MAX_LOG_ENTRIES) return { ok: false, error: 'log_limit' };
  const { overrides } = effective(row.issuer, log);
  const next = [...overrides, { ...effect, seq: (log[log.length - 1]?.seq ?? 0) + 1 } as ScheduleOverride];
  let found: ClashView[] = [];
  try {
    const commits = commitsOf(row, next);
    if (row.issuer === 'self' && firm(row)) found = newClashes(sql, id, commitsOf(row, overrides), commits);
  } catch (err) {
    return scheduleError(err);
  }
  if (found.length) return { ok: false, error: 'schedule_clash', clashes: found };
  const target = 'target' in effect ? effect.target : null;
  const entry = append(sql, row, log, { kind: effect.kind, target, effect, side, at: now });
  sql.exec('UPDATE assignments SET updated_at = ? WHERE id = ?', now, id);
  return { ok: true, seq: entry.seq, head: entry.hash, pending: row.issuer !== 'self' };
}

/**
 * The answer to the other side's proposal. Accepting a plan on a firm Assignment is checked first: a plan never
 * creates a clash (§3.2 rule 4). A side never answers its own proposal.
 */
export function answerChange(sql: ScheduleSql, id: string, seq: number, side: Side, accept: boolean, now: number): ScheduleResult<{ seq: number; head: string }> {
  const row = readRow(sql, id);
  if (!row) return { ok: false, error: 'not_found' };
  const log = readLog(sql, id);
  if (log.length >= MAX_LOG_ENTRIES) return { ok: false, error: 'log_limit' };
  const { overrides, pending } = effective(row.issuer, log);
  const proposal = pending.find((p) => p.seq === seq);
  if (!proposal) return { ok: false, error: 'not_pending' };
  if (proposal.side === side) return { ok: false, error: 'own_entry' };
  if (accept) {
    let found: ClashView[] = [];
    try {
      const commits = commitsOf(row, [...overrides, { ...proposal.effect, seq } as ScheduleOverride]);
      if (firm(row)) found = newClashes(sql, id, commitsOf(row, overrides), commits);
    } catch (err) {
      return scheduleError(err);
    }
    if (found.length) return { ok: false, error: 'schedule_clash', clashes: found };
  }
  const entry = append(sql, row, log, { kind: accept ? 'accept' : 'reject', target: String(seq), effect: null, side, at: now });
  sql.exec('UPDATE assignments SET updated_at = ? WHERE id = ?', now, id);
  return { ok: true, seq: entry.seq, head: entry.hash };
}

/** Puts on each view the time it shares with another one, from each firm view's committed time in the window. */
function markClashes(held: readonly { view: AssignmentView; commits: Interval[] }[]): void {
  const all = held.flatMap(({ view, commits }) => commits.map((c) => ({ view, start: c.start, end: c.end }))).sort((a, b) => a.start - b.start);
  let open: typeof all = [];
  for (const next of all) {
    open = open.filter((o) => o.end > next.start);
    for (const o of open) {
      if (o.view === next.view) continue;
      const shared = { start: next.start, end: Math.min(o.end, next.end) };
      (o.view.clashes ??= []).push({ assignment: next.view.id, ...shared });
      (next.view.clashes ??= []).push({ assignment: o.view.id, ...shared });
    }
    open.push(next);
  }
}

/**
 * The worker's Assignments with their blocks in the window: offers and firm ones, and the worker's private entries;
 * declined, withdrawn, expired and cancelled ones are left out. One that no longer expands is answered with no blocks.
 * Firm ones that share time carry `clashes`, read from what stands now, so a clash goes when either side frees the time.
 */
export function listSchedule(sql: ScheduleSql, window: Window, now: number): AssignmentView[] {
  const rows = sql
    .exec(`SELECT * FROM assignments WHERE state IN ('offered', 'accepted', 'active', 'completed', 'terminated') ORDER BY created_at`)
    .toArray()
    .map(rowOf);
  const out: AssignmentView[] = [];
  const held: { view: AssignmentView; commits: Interval[] }[] = [];
  for (const row of rows) {
    const log = readLog(sql, row.id);
    const { overrides, pending } = effective(row.issuer, log);
    let blocks: Block[] = [];
    let commits: Interval[] = [];
    let state = row.state;
    try {
      blocks = expand(row.schedule, overrides, window).blocks;
      const whole = expand(row.schedule, overrides, EVERYTHING);
      state = stateAt(row, whole, now);
      if (firm({ ...row, state })) commits = committedIntervals(row.schedule, whole).filter((i) => i.end > window.from && i.start < window.to);
    } catch {
      // An Assignment that no longer expands is answered with no blocks.
    }
    const view: AssignmentView = {
      id: row.id,
      issuer: row.issuer,
      state,
      place: row.place,
      mode: row.mode,
      timing: row.schedule.timing ?? 'exact',
      zone: row.schedule.zone,
      pattern: row.schedule.pattern.kind,
      head: log[log.length - 1]?.hash ?? row.baseHash,
      blocks,
      pending,
    };
    if (row.issuer === 'self' && row.busy) view.busy = true;
    if (row.detail) view.detail = row.detail;
    if (row.detailHash) view.detailHash = row.detailHash;
    out.push(view);
    if (commits.length) held.push({ view, commits });
  }
  markClashes(held);
  return out;
}

/** The log of one Assignment, for the worker's copy of its head and the tests. */
export function logOf(sql: ScheduleSql, id: string): LogEntry[] {
  return readLog(sql, id);
}

/** Whether the log's chain of hashes holds from the base Assignment to its head. */
export function verifyLog(sql: ScheduleSql, id: string): boolean {
  const row = readRow(sql, id);
  if (!row) return false;
  let prev = row.baseHash;
  for (const e of readLog(sql, id)) {
    if (e.prev !== prev) return false;
    if (hashOf({ seq: e.seq, prev: e.prev, kind: e.kind, target: e.target, effect: e.effect, side: e.side, at: e.at }) !== e.hash) return false;
    prev = e.hash;
  }
  return true;
}

// ── The client: what the routes call, one object per schedule key ─────────────────────────────────────────────────

/** What the routes need of a worker's schedule; the object implements it, the tests run it on node:sqlite. */
export interface WorkerSchedule {
  list(window: Window, now: number): Promise<AssignmentView[]>;
  addSelf(draft: AssignmentDraft, id: string, now: number): Promise<ScheduleResult<{ id: string; warnings: ClashView[] }>>;
  offer(draft: AssignmentDraft, issuer: OfferIssuer, id: string, now: number): Promise<ScheduleResult<{ id: string }>>;
  award(draft: AssignmentDraft, issuer: AwardIssuer, id: string, now: number): Promise<ScheduleResult<{ id: string; written: boolean; clashes: ClashView[] }>>;
  accept(id: string, now: number): Promise<ScheduleResult<{ id: string; state: AssignmentState }>>;
  decline(id: string, now: number): Promise<ScheduleResult<{ id: string; state: AssignmentState }>>;
  propose(id: string, side: Side, effect: PlanEffect, now: number): Promise<ScheduleResult<{ seq: number; head: string; pending: boolean }>>;
  answer(id: string, seq: number, side: Side, accept: boolean, now: number): Promise<ScheduleResult<{ seq: number; head: string }>>;
}

/** The store's functions over one SQL handle, each in a transaction the caller provides. */
export function scheduleOn(sql: ScheduleSql, transaction: <T>(fn: () => T) => T = (fn) => fn()): WorkerSchedule {
  return {
    list: (window, now) => Promise.resolve(listSchedule(sql, window, now)),
    addSelf: (draft, id, now) => Promise.resolve(transaction(() => addSelfEntry(sql, draft, id, now))),
    offer: (draft, issuer, id, now) => Promise.resolve(transaction(() => addOffer(sql, draft, issuer, id, now))),
    award: (draft, issuer, id, now) => Promise.resolve(transaction(() => recordAward(sql, draft, issuer, id, now))),
    accept: (id, now) => Promise.resolve(transaction(() => acceptOffer(sql, id, now))),
    decline: (id, now) => Promise.resolve(transaction(() => declineOffer(sql, id, now))),
    propose: (id, side, effect, now) => Promise.resolve(transaction(() => proposeChange(sql, id, side, effect, now))),
    answer: (id, seq, side, accept, now) => Promise.resolve(transaction(() => answerChange(sql, id, seq, side, accept, now))),
  };
}

// ── The schedule key (§2.1) ───────────────────────────────────────────────────────────────────────────────────────

/** The shortest key accepted: `openssl rand -base64 32` prints 44 characters. */
export const ASSIGNMENT_KEY_MIN_CHARS = 32;
/** Domain separation, versioned. */
const SCHEDULE_KEY_DOMAIN = 'cofferdam-schedule-key-v1';
const OFFER_REF_DOMAIN = 'cofferdam-offer-ref-v1';

async function hmacText(key: string, domain: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const hmac = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, enc.encode(`${domain}\u0000${message}`)));
  let s = '';
  for (const b of mac) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** `ASSIGNMENT_KEY`, or null when it is unset or too short. */
export function assignmentKey(raw: string | undefined): string | null {
  return typeof raw === 'string' && raw.length >= ASSIGNMENT_KEY_MIN_CHARS ? raw : null;
}

/**
 * The worker's schedule key: HMAC-SHA-256 of the Work pseudonym under `ASSIGNMENT_KEY` (§2.1), so the engine derives it
 * from a listing with no stored link, and neither the key nor the pseudonym alone rebuilds it. `S` and 43 base64url
 * characters.
 */
export async function scheduleKeyOf(key: string, pseudonym: string): Promise<string> {
  return `S${await hmacText(key, SCHEDULE_KEY_DOMAIN, pseudonym)}`;
}

/**
 * The reference an offer for a job is kept under: HMAC-SHA-256 of the job id under `ASSIGNMENT_KEY`, domain-separated
 * from the schedule key, so the worker's object can tell a repeat offer for the same job without holding the escrow or
 * the job id. `J` and 43 base64url characters.
 */
export async function offerRefOf(key: string, jobId: string): Promise<string> {
  return `J${await hmacText(key, OFFER_REF_DOMAIN, jobId)}`;
}
