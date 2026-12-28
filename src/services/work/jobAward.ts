// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * An awarded job in the worker's schedule (workspace `docs/product/assignments.md` §3.2 rules 3 and 5; decision 0110).
 *
 * This is the test escrow's half, a rehearsal on Base Sepolia: the plane signs nothing at that escrow's award, so it
 * can only write down what Base shows. On the work escrow the time is committed when the plane signs the clearance.
 *
 * - **Whose schedule.** Only the chosen offer's, and only when the account awarded on Base is the account that offer's
 *   accept named: a hirer can award any address, and must not reach a schedule that way.
 * - **The order.** The escrow goes on the watch list, the Assignment is written, then the job ends (`landAward`). Any
 *   step that fails, a missing key or object included, leaves the job `chosen` for the next try, up to the job's own
 *   `CHOSEN_TTL_MS`. The write is once per job, so a repeat is safe.
 * - **Who tries.** The hirer's status read (`routes/jobRequests.ts`) and, for a phone that never asks again, the minute
 *   job (`runAwards`), which reads Base for each chosen job every ten minutes, and every minute in the last two before the limit.
 * - **A clash** is recorded in the worker's own list and never answered to the hirer.
 * - **Logs** carry counts and reasons, never an account, a pseudonym, a schedule key, a job or an escrow.
 */

import { createPublicClient, getAddress, http, type Address, type Hex } from 'viem';
import { base, baseSepolia } from 'viem/chains';

import { chainRpcUrl } from '../../chain/chains.js';
import { BASE_SEPOLIA_CHAIN_ID } from '../../chain/deployments.js';
import type { Env } from '../../env.js';
import { chainRootOf, type SuccessionEnv } from '../accountSuccession.js';
import { escrowFactoryAddress } from '../escrows/chain.js';
import { readJobEscrow, type EscrowNodeReads, type JobEscrow } from '../escrows/read.js';
import { readTermsTime } from '../escrows/termsTime.js';
import { recordEscrow } from '../escrows/watch.js';
import { assignmentKey, newAssignmentId, offerRefOf, scheduleKeyOf, type AssignmentDraft, type WorkerSchedule } from '../schedule/store.js';
import { CHOSEN_TTL_MS, type ChosenJob, type D1JobRequestStore } from './jobRequests.js';
import { pseudonymKey, workPseudonym } from './pseudonym.js';

const MINUTE = 60_000;
/** A job whose terms set no length holds this long, the phone's own default (`cofferdam-app` `blocks.ts`). */
export const DEFAULT_JOB_MS = 2 * 60 * MINUTE;
/** How often the minute job reads Base for one chosen job, in minutes from its choice. */
export const AWARD_EVERY_MIN = 10;
/** From this minute, two before the choice ends, it reads the job every minute, so one failed read is not the end. */
export const AWARD_LAST_MIN = CHOSEN_TTL_MS / MINUTE - 2;
/** The most escrows one run reads, as the escrow watch. */
export const AWARD_BATCH = 20;
/** How many of them it reads at once. */
export const AWARD_GROUP = 5;
/** How long Base may take over one escrow, all its calls together. No retry: the job's next read is one. */
export const READ_TIMEOUT_MS = 5_000;
/** How long a schedule may take to answer before the try counts as failed. */
export const SCHEDULE_TIMEOUT_MS = 5_000;

const ZERO = '0x0000000000000000000000000000000000000000';
/** The escrow ended with no work done: an award on it holds no time (§3.2 rule 6). */
const UNDONE: ReadonlySet<JobEscrow['state']> = new Set(['Cancelled', 'Refunded', 'Void']);

export type AwardEnv = SuccessionEnv & Pick<Env, 'WORK_DB' | 'WORK_PSEUDONYM_KEY' | 'ASSIGNMENT_KEY' | 'WORKER_SCHEDULE_DO'>;

export interface AwardDeps {
  /** The schedule object under a key, or null while unbound. */
  schedule?(env: Env, scheduleKey: string): WorkerSchedule | null;
  timeoutMs?: number;
  readTimeoutMs?: number;
}

export type AwardFailure = 'assignment_key' | 'pseudonym_key' | 'work_db' | 'schedule_unbound' | 'terms' | 'refused' | 'unavailable';
export type Landing = { ok: true; outcome: 'written' | 'already' | 'undone' | 'closed' } | { ok: false; reason: AwardFailure };

function envSchedule(env: Pick<Env, 'WORKER_SCHEDULE_DO'>, key: string): WorkerSchedule | null {
  const ns = env.WORKER_SCHEDULE_DO;
  return ns ? (ns.get(ns.idFromName(key)) as unknown as WorkerSchedule) : null;
}

/** UTC wall-clock text, cut to the minute: the expander reads minutes only. */
const utc = (ms: number): string => new Date(ms).toISOString().slice(0, 16);

/**
 * The Assignment a job's terms make: one block, in UTC because the terms carry an offset and no zone. With no end, an
 * estimate of `DEFAULT_JOB_MS`. With no start it is flexible, from now until the escrow's check-in deadline, which such
 * an escrow counts from its creation. Null for terms whose time cannot be read.
 */
export function awardDraft(terms: string, checkInTimeoutS: number, escrowCreatedAt: number, now: number): AssignmentDraft | null {
  const time = readTermsTime(terms);
  if (!time) return null;
  const place = (JSON.parse(terms) as Record<string, unknown>).scope === 'remote' ? 'remote' : 'onsite';
  const common = { pattern: { kind: 'block' as const }, zone: 'UTC' };
  // A block is never empty: a length under a minute, or a deadline already past, holds one minute.
  const after = (start: number, end: number): string => utc(Math.max(end, start + MINUTE));
  if (time.start === null) {
    return { schedule: { ...common, start: utc(now), end: after(now, escrowCreatedAt + checkInTimeoutS * 1000), timing: 'flexible' }, mode: 'contractor', place };
  }
  const start = time.start * 1000;
  const end = time.end === null ? { endEstimate: utc(start + DEFAULT_JOB_MS) } : { end: after(start, time.end * 1000) };
  return { schedule: { ...common, start: utc(start), ...end }, mode: 'contractor', place };
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** When the plane made the escrow, or else when its job was posted, which is later. */
async function escrowCreatedAt(db: D1Database, job: ChosenJob): Promise<number> {
  const row = await db.prepare('SELECT created_at FROM job_escrows WHERE escrow_id = ?').bind(job.jobId).first<{ created_at: number }>();
  return Math.min(row?.created_at ?? job.createdAt, job.createdAt);
}

async function writeAward(env: AwardEnv, job: ChosenJob, escrow: JobEscrow, hirerRoot: () => Promise<string>, now: number, deps: AwardDeps): Promise<Landing> {
  const aKey = assignmentKey(env.ASSIGNMENT_KEY);
  if (!aKey) return { ok: false, reason: 'assignment_key' };
  const pKey = pseudonymKey(env.WORK_PSEUDONYM_KEY);
  if (!pKey) return { ok: false, reason: 'pseudonym_key' };
  if (!env.WORK_DB) return { ok: false, reason: 'work_db' };
  const schedule = (deps.schedule ?? envSchedule)(env as Env, await scheduleKeyOf(aKey, job.pseudonym));
  if (!schedule) return { ok: false, reason: 'schedule_unbound' };
  const draft = awardDraft(job.terms, escrow.checkInTimeout, await escrowCreatedAt(env.WORK_DB, job), now);
  if (!draft) return { ok: false, reason: 'terms' };
  const issuer = { kind: 'hirer' as const, key: await scheduleKeyOf(aKey, await workPseudonym(pKey, await hirerRoot())), ref: await offerRefOf(aKey, job.jobId) };
  // On the watch list first, so whatever frees the time after a refund follows every Assignment written here.
  await recordEscrow(env.WORK_DB, job.chainId, getAddress(job.escrow), now);
  const r = await within(deps.timeoutMs ?? SCHEDULE_TIMEOUT_MS, schedule.award(draft, issuer, newAssignmentId(), now));
  return r.ok ? { ok: true, outcome: r.written ? 'written' : 'already' } : { ok: false, reason: 'refused' };
}

/**
 * Lands the award `escrow` shows on Base: the worker's Assignment, then the job's end. Never throws; when it fails the
 * job is still `chosen`, and its hirer is reminded of nothing more: they did award. `already`: another read landed it.
 * `closed`: the job closed while Base was asked, or the account awarded is not the one its accept named, and nothing is
 * written.
 */
export async function landAward(
  env: AwardEnv,
  jobs: D1JobRequestStore,
  jobId: string,
  escrow: JobEscrow,
  hirerRoot: () => Promise<string>,
  now: number,
  deps: AwardDeps = {},
): Promise<Landing> {
  const failed = async (reason: AwardFailure): Promise<Landing> => {
    await jobs.forgetPush(jobId).catch(() => undefined);
    return { ok: false, reason };
  };
  try {
    const job = await jobs.chosen(jobId);
    if (!job) return { ok: true, outcome: (await jobs.stateOf(jobId)) === 'awarded' ? 'already' : 'closed' };
    if (job.worker.toLowerCase() !== escrow.awardedWorker.toLowerCase()) return { ok: true, outcome: 'closed' };
    const landed: Landing = UNDONE.has(escrow.state) ? { ok: true, outcome: 'undone' } : await writeAward(env, job, escrow, hirerRoot, now, deps);
    if (!landed.ok) return await failed(landed.reason);
    await jobs.awarded(jobId, job.worker, now);
    return landed;
  } catch {
    return failed('unavailable');
  }
}

// ── The minute job ────────────────────────────────────────────────────────────────────────────────────────────────

const minuteOf = (ms: number): number => Math.floor(ms / MINUTE);

/** The list from its `by`-th entry on, then the ones before it. */
const rotate = <T>(list: readonly T[], by: number): T[] => {
  const from = list.length ? by % list.length : 0;
  return [...list.slice(from), ...list.slice(0, from)];
};

/**
 * The jobs whose escrow this run reads, by whole clock minutes from the choice, whatever second the cron or the choice
 * fell on: every tenth, then the last two before the limit. Both of those always come before it.
 *
 * At most `AWARD_BATCH`, the ones nearest their limit first. `last` marks a job's last read. `chosen` comes in a stable
 * order, so the read before the last takes its jobs from the front and the last from the back: whatever ended in
 * between, a job the first did not reach stands at the end. The regular ones take turns from one round to the next.
 * `left` were due and not read, `leftLast` of them at their last read.
 */
export function dueAwards(chosen: readonly { jobId: string; chosenAt: number }[], now: number): { due: { jobId: string; last: boolean }[]; left: number; leftLast: number } {
  const last: { jobId: string; last: boolean }[] = [];
  const closing: { jobId: string; last: boolean }[] = [];
  const regular: { jobId: string; last: boolean }[] = [];
  for (const { jobId, chosenAt } of chosen) {
    const age = minuteOf(now) - minuteOf(chosenAt);
    if (age === AWARD_LAST_MIN + 1) last.push({ jobId, last: true });
    else if (age === AWARD_LAST_MIN) closing.push({ jobId, last: false });
    else if (age > 0 && age < AWARD_LAST_MIN && age % AWARD_EVERY_MIN === 0) regular.push({ jobId, last: false });
  }
  const all = [...last.reverse(), ...closing, ...rotate(regular, Math.floor(minuteOf(now) / AWARD_EVERY_MIN) * AWARD_BATCH)];
  const left = all.slice(AWARD_BATCH);
  return { due: all.slice(0, AWARD_BATCH), left: left.length, leftLast: left.filter((j) => j.last).length };
}

/** Reads a job's escrow on Base; null when it cannot be read, is not the factory's or carries other terms. */
export type EscrowReader = (chainId: number, escrow: Address, termsHash: Hex) => Promise<JobEscrow | null>;

/** The reader of one run: one client for each chain, no retry. */
export function rpcEscrowReader(env: Pick<Env, 'BASE_SEPOLIA_RPC_URL' | 'BASE_RPC_URL' | 'BASE_MAINNET_ENABLED'>): EscrowReader {
  const clients = new Map<number, EscrowNodeReads>();
  return async (chainId, escrow, termsHash) => {
    const factory = escrowFactoryAddress(chainId);
    const url = chainRpcUrl(env as Env, chainId);
    if (!factory || !url) return null;
    let client = clients.get(chainId);
    if (!client) {
      client = createPublicClient({ chain: chainId === BASE_SEPOLIA_CHAIN_ID ? baseSepolia : base, transport: http(url, { timeout: READ_TIMEOUT_MS, retryCount: 0 }) });
      clients.set(chainId, client);
    }
    const read = await readJobEscrow(client, factory, escrow, termsHash);
    // `readJobEscrow` leaves the terms to its caller.
    return read.ok && read.escrow.termsHash.toLowerCase() === termsHash.toLowerCase() ? read.escrow : null;
  };
}

export interface AwardRun {
  read: number;
  /** Base did not answer. */
  unread: number;
  written: number;
  /** Closed because the escrow went to someone else or left Funded. */
  closed: number;
  /** Awarded on Base and not in the schedule yet; the job waits for the next read. */
  unwritten: number;
  /** Awarded on Base and never in the schedule: the write failed at the job's last read, or the job closed before it. */
  lost: number;
  /** Jobs whose last read gave nothing, Base silent or the run full: an award on one is not in the schedule. */
  unseen: number;
  /** Due, and past this run's `AWARD_BATCH`. */
  left: number;
}

/**
 * One pass over the chosen jobs due, in groups of `AWARD_GROUP`. One job's failure never stops the rest.
 *
 * The longest run is four groups that each wait `READ_TIMEOUT_MS` for Base and `SCHEDULE_TIMEOUT_MS` for a schedule: 40
 * seconds, beside the plane's own reads, so it ends before the cron's next minute. With Base silent it is 20.
 */
export async function runAwards(env: AwardEnv, jobs: D1JobRequestStore, read: EscrowReader, now: number, deps: AwardDeps = {}): Promise<AwardRun> {
  const { due, left, leftLast } = dueAwards(await jobs.chosenJobs(), now);
  const run: AwardRun = { read: 0, unread: 0, written: 0, closed: 0, unwritten: 0, lost: 0, unseen: leftLast, left };
  const unread = (last: boolean) => {
    run.unread++;
    if (last) run.unseen++;
  };
  const one = async ({ jobId, last }: { jobId: string; last: boolean }): Promise<void> => {
    const job = await jobs.chosen(jobId);
    if (!job) return;
    const escrow = await within(deps.readTimeoutMs ?? READ_TIMEOUT_MS, read(job.chainId, getAddress(job.escrow), job.termsHash as Hex)).catch(() => null);
    if (!escrow) return unread(last);
    run.read++;
    if (escrow.awardedWorker.toLowerCase() === job.worker.toLowerCase()) {
      // The funder may have moved to a new account since: its chain's root, never `accountRootOf`, which refuses one.
      const landed = await landAward(env, jobs, jobId, escrow, () => chainRootOf(env, escrow.funder), now, deps);
      if (!landed.ok) run.unwritten++;
      else if (landed.outcome === 'written') run.written++;
      if (landed.ok ? landed.outcome === 'closed' : last) run.lost++;
    } else if (escrow.awardedWorker !== ZERO || escrow.state !== 'Funded') {
      await jobs.close(jobId, now);
      run.closed++;
    }
  };
  for (let i = 0; i < due.length; i += AWARD_GROUP) {
    await Promise.all(due.slice(i, i + AWARD_GROUP).map((d) => one(d).catch(() => unread(d.last))));
  }
  return run;
}
