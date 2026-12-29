// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Job requests and offers (workspace `docs/product/work-wallet.md`, Matching and award steps 4 to 7; decision 0064,
 * amended 2026-12-11; the founder's rulings of 2026-12-11: the worker's phone polls its offers, an accept's account
 * and inbox are held until the award, Instant first). D1 `WORK_DB`, migration `0005_job_requests.sql`.
 *
 * - **One wave.** A funded Instant job offers itself to the `WAVE_SIZE` best finalists of recall (about three times its
 *   one place, rule 2), each offer by listing and Work pseudonym, never an account. The worker sees an opaque offer id,
 *   never the escrow, whose funder is the hirer's account.
 * - **The window.** From the first accept, accepts are taken for `ACCEPT_WINDOW_MS`; then the best-ranked accept is
 *   chosen and the rest are passed, their account and inbox deleted. A pass or a withdrawal inside the window is no
 *   mark against a worker (rule 13).
 * - **The hand-over.** The hirer, by its keyed tag, reads the chosen accept's account and inbox for the award while the
 *   job is `chosen`, for `CHOSEN_TTL_MS` at most; the award on Base (or the escrow leaving Funded, or the deadline)
 *   ends the job and deletes them. An award is written into the worker's schedule first (`jobAward.ts`); while that
 *   fails the job stays `chosen`, never past the same `CHOSEN_TTL_MS`.
 * - **The view.** What a hirer is shown of its job (`view`; decision 0129, after the review, 4): the chosen worker by an
 *   alias of this job, the personhood tier and the distance band, never the account, the inbox, the pseudonym, the
 *   escrow, or the job's or an offer's own id.
 * - **What stays.** Once a job is awarded or closed its offers are deleted, and the job row `JOB_RETENTION_MS` later
 *   (`sweep`, from the cron), so no row ties a listing's pseudonym to an escrow past the job. D1 Time Travel keeps a
 *   deleted value restorable for 30 days.
 * - **Lazily.** Each read settles the job first (`settle`); the cron's `sweep` settles what nobody reads.
 * - **Not built:** further waves, Curated's shortlist and its thread, declines' reasons, the beta's timings.
 */

import { findIdentifier } from '@cofferdam/tools/identifiers';

import { readTerms, termsWindow } from '../../tools/run/myJobs.js';
import { ESCROW_TOKENS } from '../escrows/create.js';
import type { Notifier, PushKind } from '../notify.js';

/** Instant's window after the first accept (rule 2: 60 to 120 seconds; 90 to start). */
export const ACCEPT_WINDOW_MS = 90_000;
/** Offers per wave for Instant's one place (rule 2: about three times the open places). */
export const WAVE_SIZE = 3;
/** How long a wave's offers stand with no accept. */
export const OFFER_TTL_MS = 15 * 60_000;
/** How long the chosen worker's account and inbox wait for the hirer's award. */
export const CHOSEN_TTL_MS = 24 * 60 * 60_000;
/** How long an ended job's row stays (a repeated request answers it), offers gone. */
export const JOB_RETENTION_MS = 7 * 24 * 60 * 60_000;

const HIRER_DOMAIN = 'cofferdam.work.hirer.v1';
const REF_DOMAIN = 'cofferdam.work.jobref.v1';
const ALIAS_DOMAIN = 'cofferdam.work.alias.v1';
/** 32 characters, so five bits pick one evenly: no 0, 1, I or O, which read alike. */
const ALIAS_LETTERS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ALIAS_LENGTH = 6;
const INBOX = /^[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const OFFER_ID = /^O[A-Za-z0-9_-]{22}$/;
/** An inbox id anywhere in a text, or an offer id or a Work pseudonym that stands alone in it (no letter, digit, `_` or `-` beside it). */
const PLANE_NAMES = /[0-9a-f]{64}|(?<![A-Za-z0-9_-])(?:O[A-Za-z0-9_-]{22}|P[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/;

export const jobIdOf = (chainId: number, escrow: string): string => `${chainId}:${escrow.toLowerCase()}`;

const b64url = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

async function keyed(key: string, domain: string, value: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const hmac = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', hmac, enc.encode(`${domain}\u0000${value}`)));
}

/**
 * The hirer's keyed tag: HMAC of the account root under the pseudonym key, in a domain apart from the Work pseudonym.
 * It is itself the key of `jobRef` and `workerAlias`, so no answer and no log line may carry it.
 */
export async function hirerTag(key: string, account: string): Promise<string> {
  return `H${b64url(await keyed(key, HIRER_DOMAIN, account.toLowerCase()))}`;
}

/** The name a view gives the job: 128 bits under the hirer's tag, the same for one escrow, and no way back to it. */
export const jobRef = async (tag: string, jobId: string): Promise<string> => `J${b64url((await keyed(tag, REF_DOMAIN, jobId)).subarray(0, 16))}`;

/**
 * The chosen worker's name on this job: a short code under the hirer's tag, made from the offer's id, so it stays the
 * same at every read and each new offer has its own (two may share one by chance: it is shown, never looked up). Whoever knows the offer's id, as its worker does, cannot work it out.
 */
export async function workerAlias(tag: string, offerId: string): Promise<string> {
  const bytes = await keyed(tag, ALIAS_DOMAIN, offerId);
  return Array.from(bytes.subarray(0, ALIAS_LENGTH), (b) => ALIAS_LETTERS[b & 31]).join('');
}

/** A fresh offer id: 128 random bits. */
export const newOfferId = (): string => `O${b64url(crypto.getRandomValues(new Uint8Array(16)))}`;

/** The worker's messaging inbox id, as XMTP writes it: 64 lowercase hex digits. */
export const isInboxId = (v: unknown): v is string => typeof v === 'string' && INBOX.test(v);
export const isAddress = (v: unknown): v is string => typeof v === 'string' && ADDRESS.test(v);
export const isOfferId = (v: unknown): v is string => typeof v === 'string' && OFFER_ID.test(v);

export interface NewJob {
  jobId: string;
  chainId: number;
  escrow: string;
  hirerTag: string;
  terms: string;
  termsHash: string;
  /** The hirer's sealed push address (decision 0131), for the job's events; null when the phone gave none. */
  push?: string | null;
}

/** Two hours before the choice ends, the hirer is reminded once to award (decision 0131 rule 5). */
export const AWARD_REMINDER_MS = 2 * 60 * 60_000;

export interface NewOffer {
  listingId: string;
  pseudonym: string;
  rank: number;
  distance: number | null;
}

/** An offer as the worker's phone reads it: never the escrow. */
export interface WorkerOffer {
  offerId: string;
  chainId: number;
  terms: string;
  termsHash: string;
  /** offered: answer it; accepted: in the window, wait; chosen: this worker is the hirer's to award. */
  state: 'offered' | 'accepted' | 'chosen';
  distance: number | null;
  /** By when this offer must be answered, or the window closes, or the hirer must award. */
  expiresAt: number;
}

export type AcceptOutcome = 'accepted' | 'already' | 'closed' | 'not_offered';

/** The hirer's job as the award and the plane's own checks need it; what a hirer is shown is `HirerView`. */
export type HirerStatus =
  | { state: 'open'; offers: number; accepts: number; windowEndsAt: number | null; expiresAt: number }
  | { state: 'chosen'; worker: string; inbox: string; awardBy: number }
  | { state: 'awarded' | 'closed' };

/** Why a job closed: nobody took it, its hirer did not award in time, or its escrow changed on Base. */
export type CloseReason = 'unfilled' | 'not_awarded' | 'escrow_changed';

/** What a hirer is shown of its job. Times are UTC milliseconds. */
export type HirerView = {
  ref: string;
  title: string;
  pay: { amount: string; token: string } | null;
  start: number | null;
} & (
  | { state: 'open'; offers: number; accepts: number; windowEndsAt: number | null; expiresAt: number }
  | {
      state: 'chosen';
      awardBy: number;
      /** `tier`: personhood, null once the listing is gone. `distance`: the band, null for remote work. `new`: no reviews yet. */
      worker: { alias: string; tier: number | null; distance: number | null; new: true };
    }
  | { state: 'awarded' }
  | { state: 'closed'; reason: CloseReason }
);

/** A `chosen` job as the award reads it (`jobAward.ts`): on the plane only, never answered or logged. */
export interface ChosenJob {
  jobId: string;
  chainId: number;
  escrow: string;
  terms: string;
  termsHash: string;
  createdAt: number;
  /** The chosen offer's Work pseudonym and the account its accept named. */
  pseudonym: string;
  worker: string;
}

interface JobRow {
  job_id: string;
  chain_id: number;
  escrow: string;
  hirer_tag: string;
  terms: string;
  terms_hash: string;
  state: 'open' | 'chosen' | 'awarded' | 'closed';
  created_at: number;
  first_accept_at: number | null;
  expires_at: number;
  chosen_at: number | null;
  ended_at: number | null;
  push: string | null;
}

/** Why a closed job closed, from its row's times. */
function closeReason(job: JobRow): CloseReason {
  const ended = job.ended_at ?? 0;
  if (job.chosen_at !== null) return ended >= job.chosen_at + CHOSEN_TTL_MS ? 'not_awarded' : 'escrow_changed';
  const over = job.first_accept_at !== null ? job.first_accept_at + ACCEPT_WINDOW_MS : job.expires_at;
  return ended >= over ? 'unfilled' : 'escrow_changed';
}

/**
 * What a view shows of the terms: the title and the pay as `readTerms` reads them, and the start as a UTC millisecond.
 * A task that `findIdentifier` or `PLANE_NAMES` matches, past the title's length too, has no title; a pay in no token of
 * ours is none.
 */
function shownTerms(terms: string): Pick<HirerView, 'title' | 'pay' | 'start'> {
  let o: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(terms);
    if (parsed && typeof parsed === 'object') o = parsed as Record<string, unknown>;
  } catch {
    // Unreadable terms show nothing of themselves.
  }
  const task = typeof o.task === 'string' && !PLANE_NAMES.test(o.task) && !findIdentifier(o.task) ? o.task : '';
  const paid = o.pay as { token?: unknown } | null | undefined;
  const ours = typeof paid?.token === 'string' && Object.hasOwn(ESCROW_TOKENS, paid.token);
  const { title, pay } = readTerms(JSON.stringify({ task, pay: ours ? paid : null }), 'UTC');
  return { title, pay, start: termsWindow(o).start };
}

export class D1JobRequestStore {
  constructor(
    private readonly db: D1Database,
    private readonly offerId: () => string = newOfferId,
    /** Sends the job's events (decision 0131); none in tests and without the relay's binding. */
    private readonly notify: Notifier | null = null,
  ) {}

  /** Sends one event to the job's hirer; an address the relay calls gone is deleted. Never throws. */
  private async tellHirer(jobId: string, push: string | null, kind: PushKind): Promise<void> {
    if (!push || !this.notify) return;
    const outcome = await this.notify(push, kind).catch(() => 'retry' as const);
    if (outcome === 'gone') await this.db.prepare('UPDATE job_requests SET push = NULL WHERE job_id = ?').bind(jobId).run().catch(() => undefined);
  }

  /** Wakes each worker the job was just offered to whose listing has an address, naming the offer's opaque id. */
  async notifyOffers(jobId: string): Promise<number> {
    if (!this.notify) return 0;
    const { results } = await this.db
      .prepare(
        `SELECT o.offer_id, o.listing_id, l.push FROM job_offers o JOIN listings l ON l.listing_id = o.listing_id
          WHERE o.job_id = ? AND o.state = 'offered' AND l.push IS NOT NULL`,
      )
      .bind(jobId)
      .all<{ offer_id: string; listing_id: string; push: string }>();
    let sent = 0;
    for (const r of results) {
      const outcome = await this.notify(r.push, 'job_offer', r.offer_id).catch(() => 'retry' as const);
      if (outcome === 'delivered') sent++;
      if (outcome === 'gone') await this.db.prepare('UPDATE listings SET push = NULL WHERE listing_id = ?').bind(r.listing_id).run().catch(() => undefined);
    }
    return sent;
  }

  private job(jobId: string): Promise<JobRow | null> {
    return this.db.prepare('SELECT * FROM job_requests WHERE job_id = ?').bind(jobId).first<JobRow>();
  }

  /** Ends a job: its offers go (and with them every held account and inbox), and the row waits for the sweep. */
  private endStatements(jobId: string, state: 'awarded' | 'closed', now: number, from: readonly string[]) {
    const states = from.map((s) => `'${s}'`).join(', ');
    return [
      this.db.prepare(`DELETE FROM job_offers WHERE job_id = ? AND EXISTS (SELECT 1 FROM job_requests WHERE job_id = ? AND state IN (${states}))`).bind(jobId, jobId),
      // An ended job's push address goes with its offers (decision 0131): nothing more is sent about it.
      this.db.prepare(`UPDATE job_requests SET state = ?, ended_at = ?, push = NULL WHERE job_id = ? AND state IN (${states})`).bind(state, now, jobId),
    ];
  }

  /**
   * Creates the job and its wave in one batch; nothing when the job is already there (`false`). The offers are written
   * only by the request whose job row was written (its `created_at`), so two requests at once never add two waves.
   */
  async create(job: NewJob, offers: readonly NewOffer[], now: number): Promise<boolean> {
    const results = await this.db.batch([
      // Offered again (the app's Offer it again): a job that closed untaken gives way to the new wave, in this batch, so
      // two requests at once still write one wave. An awarded job, or one still open or chosen, is never replaced.
      this.db.prepare(`DELETE FROM job_offers WHERE job_id = ?1 AND EXISTS (SELECT 1 FROM job_requests WHERE job_id = ?1 AND state = 'closed')`).bind(job.jobId),
      this.db.prepare(`DELETE FROM job_requests WHERE job_id = ? AND state = 'closed'`).bind(job.jobId),
      this.db
        .prepare(
          `INSERT INTO job_requests (job_id, chain_id, escrow, hirer_tag, terms, terms_hash, mode, state, created_at, expires_at, push)
           VALUES (?, ?, ?, ?, ?, ?, 'instant', 'open', ?, ?, ?) ON CONFLICT (job_id) DO NOTHING`,
        )
        .bind(job.jobId, job.chainId, job.escrow.toLowerCase(), job.hirerTag, job.terms, job.termsHash.toLowerCase(), now, now + OFFER_TTL_MS, job.push ?? null),
      ...offers.map((o) =>
        this.db
          .prepare(
            `INSERT INTO job_offers (job_id, listing_id, offer_id, pseudonym, rank, distance, state, offered_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, 'offered', ?7
              WHERE (SELECT created_at FROM job_requests WHERE job_id = ?1) = ?7
                AND NOT EXISTS (SELECT 1 FROM job_offers WHERE job_id = ?1 AND offered_at <> ?7)`,
          )
          .bind(job.jobId, o.listingId, this.offerId(), o.pseudonym, o.rank, o.distance, now),
      ),
    ]);
    return (results[2]?.meta?.changes ?? 0) > 0;
  }

  /**
   * Applies what time has decided: a window that has closed chooses its best-ranked accept and passes the rest; a wave
   * that expired with no accept closes the job; a choice the hirer has not awarded by `CHOSEN_TTL_MS` closes it.
   * Idempotent.
   */
  async settle(jobId: string, now: number): Promise<void> {
    const job = await this.job(jobId);
    if (!job) return;
    if (job.state === 'chosen' && job.chosen_at !== null && now >= job.chosen_at + CHOSEN_TTL_MS) {
      await this.db.batch(this.endStatements(jobId, 'closed', now, ['chosen']));
      return;
    }
    if (job.state !== 'open') return;
    if (job.first_accept_at !== null && now >= job.first_accept_at + ACCEPT_WINDOW_MS) {
      const accepted = await this.db.prepare(`SELECT COUNT(*) AS n FROM job_offers WHERE job_id = ? AND state = 'accepted'`).bind(jobId).first<{ n: number }>();
      if (!accepted?.n) {
        // Every accept was withdrawn inside the window.
        await this.closeUnfilled(job, now);
        return;
      }
      const chose = await this.db.batch([
        this.db
          .prepare(
            `UPDATE job_offers SET state = 'chosen' WHERE job_id = ?1 AND state = 'accepted' AND listing_id = (
               SELECT listing_id FROM job_offers WHERE job_id = ?1 AND state = 'accepted' ORDER BY rank, accepted_at LIMIT 1)`,
          )
          .bind(jobId),
        this.db.prepare(`UPDATE job_offers SET state = 'passed', accept_account = NULL, accept_inbox = NULL WHERE job_id = ? AND state = 'accepted'`).bind(jobId),
        this.db.prepare(`UPDATE job_offers SET state = 'expired' WHERE job_id = ? AND state = 'offered'`).bind(jobId),
        this.db.prepare(`UPDATE job_requests SET state = 'chosen', chosen_at = ? WHERE job_id = ? AND state = 'open'`).bind(now, jobId),
      ]);
      // Only the settle that made the choice tells the hirer.
      if ((chose[3]?.meta?.changes ?? 0) > 0) await this.tellHirer(jobId, job.push, 'job_chosen');
      return;
    }
    if (job.first_accept_at === null && now >= job.expires_at) await this.closeUnfilled(job, now);
  }

  /** Closes an open job nobody took, and tells the hirer once (the settle whose update closed it). */
  private async closeUnfilled(job: JobRow, now: number): Promise<void> {
    const ended = await this.db.batch(this.endStatements(job.job_id, 'closed', now, ['open']));
    if ((ended[1]?.meta?.changes ?? 0) > 0) await this.tellHirer(job.job_id, job.push, 'job_unfilled');
  }

  /** The award reminders due: each chosen job two hours before its choice ends, claimed once, then sent. */
  async remindAwards(now: number): Promise<number> {
    if (!this.notify) return 0;
    const { results } = await this.db
      .prepare(
        `UPDATE job_requests SET reminded_at = ?1
          WHERE state = 'chosen' AND reminded_at IS NULL AND push IS NOT NULL AND chosen_at <= ?2
          RETURNING job_id, push`,
      )
      .bind(now, now - (CHOSEN_TTL_MS - AWARD_REMINDER_MS))
      .all<{ job_id: string; push: string }>();
    for (const r of results) await this.tellHirer(r.job_id, r.push, 'job_award_ending');
    return results.length;
  }

  /** The cron's pass: settles live jobs, and deletes ended jobs past `JOB_RETENTION_MS`. */
  async sweep(now: number): Promise<{ settled: number; deleted: number; reminded: number }> {
    const live = await this.db.prepare(`SELECT job_id FROM job_requests WHERE state IN ('open', 'chosen') LIMIT 500`).all<{ job_id: string }>();
    for (const { job_id } of live.results) await this.settle(job_id, now);
    const reminded = await this.remindAwards(now);
    const r = await this.db.prepare(`DELETE FROM job_requests WHERE ended_at IS NOT NULL AND ended_at < ?`).bind(now - JOB_RETENTION_MS).run();
    return { settled: live.results.length, deleted: r.meta?.changes ?? 0, reminded };
  }

  /** The offers for a worker's pseudonyms, each job settled first. */
  async offersFor(pseudonyms: readonly string[], now: number): Promise<WorkerOffer[]> {
    if (pseudonyms.length === 0) return [];
    const marks = pseudonyms.map(() => '?').join(', ');
    const jobs = await this.db
      .prepare(`SELECT DISTINCT job_id FROM job_offers WHERE pseudonym IN (${marks}) AND state IN ('offered', 'accepted', 'chosen')`)
      .bind(...pseudonyms)
      .all<{ job_id: string }>();
    for (const { job_id } of jobs.results) await this.settle(job_id, now);
    const rows = await this.db
      .prepare(
        `SELECT o.offer_id, r.chain_id, r.terms, r.terms_hash, r.expires_at, r.first_accept_at, r.chosen_at, o.state, o.distance
           FROM job_offers o JOIN job_requests r ON r.job_id = o.job_id
          WHERE o.pseudonym IN (${marks}) AND r.state IN ('open', 'chosen') AND o.state IN ('offered', 'accepted', 'chosen')
          ORDER BY r.created_at DESC`,
      )
      .bind(...pseudonyms)
      .all<{
        offer_id: string;
        chain_id: number;
        terms: string;
        terms_hash: string;
        expires_at: number;
        first_accept_at: number | null;
        chosen_at: number | null;
        state: WorkerOffer['state'];
        distance: number | null;
      }>();
    return rows.results.map((r) => ({
      offerId: r.offer_id,
      chainId: r.chain_id,
      terms: r.terms,
      termsHash: r.terms_hash,
      state: r.state,
      distance: r.distance,
      expiresAt:
        r.state === 'chosen' && r.chosen_at !== null
          ? r.chosen_at + CHOSEN_TTL_MS
          : r.first_accept_at !== null
            ? r.first_accept_at + ACCEPT_WINDOW_MS
            : r.expires_at,
    }));
  }

  /** The job and listing an offer id names, when one of the worker's pseudonyms holds it. */
  private offerOf(offerId: string, pseudonyms: readonly string[]) {
    const marks = pseudonyms.map(() => '?').join(', ');
    return this.db
      .prepare(`SELECT job_id, listing_id, state FROM job_offers WHERE offer_id = ? AND pseudonym IN (${marks})`)
      .bind(offerId, ...pseudonyms)
      .first<{ job_id: string; listing_id: string; state: string }>();
  }

  /**
   * A worker's accept of an offer: taken while the job is open, the offer stands and the window has not closed; the
   * account and inbox are held on the offer. The first accept opens the window.
   */
  async accept(offerId: string, pseudonyms: readonly string[], termsHash: string, account: string, inbox: string, now: number): Promise<AcceptOutcome> {
    const found = await this.offerOf(offerId, pseudonyms);
    if (!found) return 'not_offered';
    await this.settle(found.job_id, now);
    const job = await this.job(found.job_id);
    const offer = await this.offerOf(offerId, pseudonyms);
    if (!job || !offer || job.terms_hash !== termsHash.toLowerCase()) return 'not_offered';
    if (offer.state === 'accepted' || offer.state === 'chosen') return 'already';
    if (job.state !== 'open' || offer.state !== 'offered') return 'closed';
    // The first accept must come before the wave expires; later ones only before the window closes, which may run past it.
    const takes = `((first_accept_at IS NULL AND ?2 < expires_at) OR (first_accept_at IS NOT NULL AND ?2 < first_accept_at + ${ACCEPT_WINDOW_MS}))`;
    const [, taken] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE job_requests SET first_accept_at = COALESCE(first_accept_at, ?2) WHERE job_id = ?1 AND state = 'open' AND ${takes}
             AND EXISTS (SELECT 1 FROM job_offers WHERE job_id = ?1 AND listing_id = ?3 AND state = 'offered')`,
        )
        .bind(found.job_id, now, found.listing_id),
      this.db
        .prepare(
          `UPDATE job_offers SET state = 'accepted', accepted_at = ?3, accept_account = ?4, accept_inbox = ?5
            WHERE job_id = ?1 AND listing_id = ?2 AND state = 'offered'
              AND EXISTS (SELECT 1 FROM job_requests WHERE job_id = ?1 AND state = 'open' AND first_accept_at IS NOT NULL AND ?3 < first_accept_at + ${ACCEPT_WINDOW_MS})`,
        )
        .bind(found.job_id, found.listing_id, now, account.toLowerCase(), inbox),
    ]);
    if ((taken?.meta?.changes ?? 0) > 0) return 'accepted';
    // Another request of the same worker may have taken it first.
    const again = await this.offerOf(offerId, pseudonyms);
    return again?.state === 'accepted' || again?.state === 'chosen' ? 'already' : 'closed';
  }

  /**
   * A worker's decline, or the withdrawal of an accept inside the window: the offer is over for them, the held account
   * and inbox go, and nothing counts against them (rule 13). After the window an accept stands.
   */
  async decline(offerId: string, pseudonyms: readonly string[], now: number): Promise<boolean> {
    const found = await this.offerOf(offerId, pseudonyms);
    if (!found) return false;
    await this.settle(found.job_id, now);
    const r = await this.db
      .prepare(
        `UPDATE job_offers SET state = 'declined', accept_account = NULL, accept_inbox = NULL
          WHERE offer_id = ? AND state IN ('offered', 'accepted')
            AND EXISTS (SELECT 1 FROM job_requests WHERE job_id = job_offers.job_id AND state = 'open')`,
      )
      .bind(offerId)
      .run();
    return (r.meta?.changes ?? 0) > 0;
  }

  /** The hirer's job with what the award needs, settled first; null when the job is not this hirer's. */
  async status(jobId: string, tag: string, now: number): Promise<HirerStatus | null> {
    await this.settle(jobId, now);
    const job = await this.job(jobId);
    if (!job || job.hirer_tag !== tag) return null;
    if (job.state === 'chosen') {
      const chosen = await this.db
        .prepare(`SELECT accept_account, accept_inbox FROM job_offers WHERE job_id = ? AND state = 'chosen'`)
        .bind(jobId)
        .first<{ accept_account: string | null; accept_inbox: string | null }>();
      if (chosen?.accept_account && chosen.accept_inbox) {
        return { state: 'chosen', worker: chosen.accept_account, inbox: chosen.accept_inbox, awardBy: (job.chosen_at ?? now) + CHOSEN_TTL_MS };
      }
      return { state: 'closed' };
    }
    if (job.state === 'awarded' || job.state === 'closed') return { state: job.state };
    const counts = await this.db
      .prepare(`SELECT COUNT(*) AS offers, SUM(CASE WHEN state = 'accepted' THEN 1 ELSE 0 END) AS accepts FROM job_offers WHERE job_id = ?`)
      .bind(jobId)
      .first<{ offers: number; accepts: number | null }>();
    return {
      state: 'open',
      offers: counts?.offers ?? 0,
      accepts: counts?.accepts ?? 0,
      windowEndsAt: job.first_accept_at !== null ? job.first_accept_at + ACCEPT_WINDOW_MS : null,
      expiresAt: job.expires_at,
    };
  }

  /**
   * What the hirer is shown of its job (`HirerView`), settled first; null when the job is not this hirer's. A job offered
   * again between two reads is read once more.
   */
  async view(jobId: string, tag: string, now: number): Promise<HirerView | null> {
    let empty = false;
    for (let tries = 0; tries < 2; tries++) {
      const status = await this.status(jobId, tag, now);
      const job = status && (await this.job(jobId));
      if (!job) return null;
      const base = { ref: await jobRef(tag, jobId), ...shownTerms(job.terms) };
      // Field by field, never a spread of `status`: a chosen one carries the account and the inbox.
      if (status.state === 'open') {
        const { offers, accepts, windowEndsAt, expiresAt } = status;
        return { ...base, state: 'open', offers, accepts, windowEndsAt, expiresAt };
      }
      if (status.state === 'chosen') {
        const chosen = await this.db
          .prepare(
            `SELECT o.offer_id, o.distance, l.tier FROM job_offers o LEFT JOIN listings l ON l.listing_id = o.listing_id
              WHERE o.job_id = ? AND o.state = 'chosen'`,
          )
          .bind(jobId)
          .first<{ offer_id: string; distance: number | null; tier: number | null }>();
        if (chosen) {
          const worker = { alias: await workerAlias(tag, chosen.offer_id), tier: chosen.tier, distance: chosen.distance, new: true as const };
          return { ...base, state: 'chosen', awardBy: status.awardBy, worker };
        }
      }
      // Ended, before this read or during it: the row as it is now says how, unless the job is offered again.
      const ended = (await this.job(jobId)) ?? job;
      if (ended.state === 'awarded') return { ...base, state: 'awarded' };
      if (ended.state === 'closed') return { ...base, state: 'closed', reason: closeReason(ended) };
      // Both reads found a choice with nobody in it: the last accept was withdrawn as the window closed.
      if (ended.state === 'chosen' && empty) return { ...base, state: 'closed', reason: 'unfilled' };
      empty = ended.state === 'chosen';
    }
    // Offered again during both tries: no answer is better than a wrong one, and the app reads again.
    throw new Error('job_changing');
  }

  /** The job's terms' hash, for a read of its escrow; null for a job that is not there. */
  async terms(jobId: string): Promise<{ termsHash: string } | null> {
    const job = await this.job(jobId);
    return job ? { termsHash: job.terms_hash } : null;
  }

  /** The job's state as it is stored, unsettled; null for a job that is not there. */
  async stateOf(jobId: string): Promise<string | null> {
    return (await this.job(jobId))?.state ?? null;
  }

  /** Every job waiting for its hirer's award, with when it was chosen; ordered, so `dueAwards` can split it over two runs. */
  async chosenJobs(): Promise<{ jobId: string; chosenAt: number }[]> {
    const { results } = await this.db
      .prepare(`SELECT job_id, chosen_at FROM job_requests WHERE state = 'chosen' AND chosen_at IS NOT NULL ORDER BY job_id`)
      .all<{ job_id: string; chosen_at: number }>();
    return results.map((r) => ({ jobId: r.job_id, chosenAt: r.chosen_at }));
  }

  /** The chosen job with its worker, or null once it ended. */
  async chosen(jobId: string): Promise<ChosenJob | null> {
    const r = await this.db
      .prepare(
        `SELECT r.chain_id, r.escrow, r.terms, r.terms_hash, r.created_at, o.pseudonym, o.accept_account
           FROM job_requests r JOIN job_offers o ON o.job_id = r.job_id
          WHERE r.job_id = ? AND r.state = 'chosen' AND o.state = 'chosen' AND o.accept_account IS NOT NULL`,
      )
      .bind(jobId)
      .first<{ chain_id: number; escrow: string; terms: string; terms_hash: string; created_at: number; pseudonym: string; accept_account: string }>();
    if (!r) return null;
    return { jobId, chainId: r.chain_id, escrow: r.escrow, terms: r.terms, termsHash: r.terms_hash, createdAt: r.created_at, pseudonym: r.pseudonym, worker: r.accept_account };
  }

  /** Drops a chosen job's push address: its hirer has awarded, so no reminder to award is due. */
  async forgetPush(jobId: string): Promise<void> {
    await this.db.prepare(`UPDATE job_requests SET push = NULL WHERE job_id = ? AND state = 'chosen'`).bind(jobId).run();
  }

  /** The award is on Base for the chosen account: the job is awarded, its offers and what they held deleted. */
  async awarded(jobId: string, worker: string, now: number): Promise<boolean> {
    const chosen = await this.db
      .prepare(`SELECT 1 AS hit FROM job_offers WHERE job_id = ? AND state = 'chosen' AND accept_account = ?`)
      .bind(jobId, worker.toLowerCase())
      .first<{ hit: number }>();
    if (!chosen) return false;
    const [, ended] = await this.db.batch(this.endStatements(jobId, 'awarded', now, ['chosen']));
    return (ended?.meta?.changes ?? 0) > 0;
  }

  /** The escrow left Funded, or was awarded to someone else: the job closes and what it held goes. */
  async close(jobId: string, now: number): Promise<void> {
    await this.db.batch(this.endStatements(jobId, 'closed', now, ['open', 'chosen']));
  }
}
