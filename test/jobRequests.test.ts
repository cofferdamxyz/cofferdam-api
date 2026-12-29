// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The job requests and their offers (`services/work/jobRequests.ts`; workspace decision 0064, amended 2026-12-11):
 * one wave, the accept window, the best-ranked choice, passes that keep nothing, the hand-over to the hirer and its
 * deletion once awarded, on node:sqlite with the real migrations.
 */

import 'temporal-polyfill/global';
import { describe, expect, it, vi } from 'vitest';

import { ACCEPT_WINDOW_MS, CHOSEN_TTL_MS, D1JobRequestStore, hirerTag, JOB_RETENTION_MS, jobIdOf, jobRef, OFFER_TTL_MS, workerAlias, type NewOffer } from '../src/services/work/jobRequests.js';
import { sqliteD1 } from './fixtures/work/d1.js';

const ESCROW = '0x3333333333333333333333333333333333333333';
const JOB = jobIdOf(84532, ESCROW);
const TERMS = '{"cofferdam":"terms","v":1,"mode":"instant"}';
const HASH = `0x${'ab'.repeat(32)}`;
const T0 = 1_800_000_000_000;
const W1 = '0x1111111111111111111111111111111111111111';
const W2 = '0x2222222222222222222222222222222222222222';
const IN1 = '1'.repeat(64);
const IN2 = '2'.repeat(64);

const offers: NewOffer[] = [
  { listingId: 'L-best', pseudonym: 'P-best', rank: 0, distance: 0 },
  { listingId: 'L-second', pseudonym: 'P-second', rank: 1, distance: 1 },
  { listingId: 'L-third', pseudonym: 'P-third', rank: 2, distance: null },
];

/** Offer ids by listing, deterministic: `O` and 22 characters, as the store's own. */
const idOf = (listing: string) => `O${listing.replace(/[^A-Za-z0-9]/g, '').padEnd(22, 'x').slice(0, 22)}`;

async function world() {
  const db = sqliteD1();
  const ids = offers.map((o) => idOf(o.listingId));
  let next = 0;
  const jobs = new D1JobRequestStore(db.d1, () => ids[next++] ?? idOf(`L-extra-${next}`));
  const tag = await hirerTag('k'.repeat(40), '0x9999999999999999999999999999999999999999');
  await jobs.create({ jobId: JOB, chainId: 84532, escrow: ESCROW, hirerTag: tag, terms: TERMS, termsHash: HASH }, offers, T0);
  const held = () => db.sqlite.prepare('SELECT listing_id, state, accept_account, accept_inbox FROM job_offers ORDER BY rank').all() as Record<string, unknown>[];
  const rows = () => (db.sqlite.prepare('SELECT COUNT(*) AS n FROM job_offers').get() as { n: number }).n;
  return { db, jobs, tag, held, rows };
}
const BEST = idOf('L-best');
const SECOND = idOf('L-second');
const THIRD = idOf('L-third');

describe('the hirer tag', () => {
  it('is keyed, apart from the Work pseudonym, and case-blind', async () => {
    const a = await hirerTag('k'.repeat(40), W1);
    expect(a).toBe(await hirerTag('k'.repeat(40), W1.toUpperCase().replace('0X', '0x')));
    expect(a).not.toBe(await hirerTag('j'.repeat(40), W1));
    expect(a).not.toContain(W1.slice(2));
  });
});

describe('one Instant wave', () => {
  it('offers the job to each finalist by pseudonym, and creates it once', async () => {
    const { jobs, tag } = await world();
    const mine = await jobs.offersFor(['P-second'], T0);
    // The escrow, whose funder is the hirer's account, is never shown to an offered worker.
    expect(mine).toEqual([{ offerId: SECOND, chainId: 84532, terms: TERMS, termsHash: HASH, state: 'offered', distance: 1, expiresAt: T0 + OFFER_TTL_MS }]);
    expect(JSON.stringify(mine)).not.toContain(ESCROW.slice(2));
    expect(await jobs.offersFor(['P-nobody'], T0)).toEqual([]);
    expect(await jobs.create({ jobId: JOB, chainId: 84532, escrow: ESCROW, hirerTag: tag, terms: TERMS, termsHash: HASH }, offers, T0 + 5)).toBe(false);
    // A second request never adds a second wave.
    expect((await jobs.status(JOB, tag, T0 + 5))).toMatchObject({ offers: 3 });
    expect(await jobs.status(JOB, tag, T0)).toEqual({ state: 'open', offers: 3, accepts: 0, windowEndsAt: null, expiresAt: T0 + OFFER_TTL_MS });
    expect(await jobs.status(JOB, 'H-someone-else', T0)).toBeNull();
  });

  it('awards the best-ranked accept in the window, not the first tap, and passes the rest keeping nothing', async () => {
    const { jobs, tag, held } = await world();
    // The second-ranked worker is first to tap.
    expect(await jobs.accept(SECOND, ['P-second'], HASH, W2, IN2, T0 + 1_000)).toBe('accepted');
    expect(await jobs.accept(SECOND, ['P-second'], HASH, W2, IN2, T0 + 2_000)).toBe('already');
    expect(await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 60_000)).toBe('accepted');
    // Inside the window nothing is chosen yet.
    expect(await jobs.status(JOB, tag, T0 + 80_000)).toMatchObject({ state: 'open', accepts: 2, windowEndsAt: T0 + 1_000 + ACCEPT_WINDOW_MS });
    // After it the third is too late.
    expect(await jobs.accept(THIRD, ['P-third'], HASH, W2, IN2, T0 + 1_000 + ACCEPT_WINDOW_MS)).toBe('closed');
    expect(await jobs.status(JOB, tag, T0 + 1_000 + ACCEPT_WINDOW_MS)).toEqual({ state: 'chosen', worker: W1.toLowerCase(), inbox: IN1, awardBy: T0 + 1_000 + ACCEPT_WINDOW_MS + CHOSEN_TTL_MS });
    expect(held()).toEqual([
      { listing_id: 'L-best', state: 'chosen', accept_account: W1.toLowerCase(), accept_inbox: IN1 },
      { listing_id: 'L-second', state: 'passed', accept_account: null, accept_inbox: null },
      { listing_id: 'L-third', state: 'expired', accept_account: null, accept_inbox: null },
    ]);
    // The chosen worker sees it; the passed one no longer has an offer.
    expect((await jobs.offersFor(['P-best'], T0 + 200_000))[0]).toMatchObject({ state: 'chosen' });
    expect(await jobs.offersFor(['P-second'], T0 + 200_000)).toEqual([]);
    // Another worker's offer id is not this worker's to accept.
    expect(await jobs.accept(BEST, ['P-second'], HASH, W2, IN2, T0 + 1)).toBe('not_offered');
  });

  it('deletes every offer once the award is on Base, and only for the chosen worker; the job row after its retention', async () => {
    const { jobs, tag, rows, db } = await world();
    await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    await jobs.status(JOB, tag, T0 + 1_000 + ACCEPT_WINDOW_MS);
    expect(await jobs.awarded(JOB, W2, T0 + 200_000)).toBe(false);
    expect(await jobs.awarded(JOB, W1.toUpperCase().replace('0X', '0x'), T0 + 200_000)).toBe(true);
    expect(await jobs.status(JOB, tag, T0 + 200_000)).toEqual({ state: 'awarded' });
    // No row ties a listing's pseudonym to the escrow past the job.
    expect(rows()).toBe(0);
    expect(await jobs.sweep(T0 + 200_000 + JOB_RETENTION_MS - 1)).toMatchObject({ deleted: 0 });
    expect(await jobs.sweep(T0 + 200_001 + JOB_RETENTION_MS)).toMatchObject({ deleted: 1 });
    expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM job_requests').get()).toEqual({ n: 0 });
  });

  it('closes a choice the hirer never awards, deleting what it held, by the cron if nobody reads', async () => {
    const { jobs, tag, rows } = await world();
    await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    const chosenAt = T0 + 1_000 + ACCEPT_WINDOW_MS;
    await jobs.sweep(chosenAt);
    expect(await jobs.status(JOB, tag, chosenAt)).toMatchObject({ state: 'chosen' });
    expect(await jobs.sweep(chosenAt + CHOSEN_TTL_MS)).toMatchObject({ settled: 1 });
    expect(rows()).toBe(0);
    expect(await jobs.status(JOB, tag, chosenAt + CHOSEN_TTL_MS + 1)).toEqual({ state: 'closed' });
  });

  it('closes a job whose escrow left Funded, deleting what it held', async () => {
    const { jobs, tag, rows } = await world();
    await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    await jobs.close(JOB, T0 + 2_000);
    expect(rows()).toBe(0);
    expect(await jobs.status(JOB, tag, T0 + 3_000)).toEqual({ state: 'closed' });
  });

  it('lets a worker withdraw an accept inside the window, with nothing kept; a window with no accept left closes', async () => {
    const { jobs, tag, held } = await world();
    await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    expect(await jobs.decline(BEST, ['P-best'], T0 + 2_000)).toBe(true);
    expect(held()[0]).toEqual({ listing_id: 'L-best', state: 'declined', accept_account: null, accept_inbox: null });
    expect(await jobs.status(JOB, tag, T0 + 1_000 + ACCEPT_WINDOW_MS)).toEqual({ state: 'closed' });
  });

  it('takes an accept inside the window though the wave has expired, and closes a wave nobody took', async () => {
    const { jobs, tag } = await world();
    const late = T0 + OFFER_TTL_MS - 10_000;
    expect(await jobs.accept(THIRD, ['P-third'], HASH, W2, IN2, late)).toBe('accepted');
    expect(await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + OFFER_TTL_MS + 30_000)).toBe('accepted');
    expect(await jobs.status(JOB, tag, late + ACCEPT_WINDOW_MS)).toMatchObject({ state: 'chosen', worker: W1.toLowerCase() });

    const quiet = await world();
    expect(await quiet.jobs.status(JOB, quiet.tag, T0 + OFFER_TTL_MS)).toEqual({ state: 'closed' });
    // The closed job's offers are gone: nothing is left to accept.
    expect(await quiet.jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + OFFER_TTL_MS + 1)).toBe('not_offered');
  });

  it('offers a job nobody took again as a fresh wave, and never replaces one still live or awarded', async () => {
    const { jobs, tag } = await world();
    const later = T0 + OFFER_TTL_MS + 60_000;
    expect(await jobs.status(JOB, tag, T0 + OFFER_TTL_MS)).toEqual({ state: 'closed' });
    const again: NewOffer[] = [{ listingId: 'L-again', pseudonym: 'P-again', rank: 0, distance: 0 }];
    expect(await jobs.create({ jobId: JOB, chainId: 84532, escrow: ESCROW, hirerTag: tag, terms: TERMS, termsHash: HASH }, again, later)).toBe(true);
    expect(await jobs.status(JOB, tag, later)).toEqual({ state: 'open', offers: 1, accepts: 0, windowEndsAt: null, expiresAt: later + OFFER_TTL_MS });
    expect((await jobs.offersFor(['P-again'], later)).map((o) => o.state)).toEqual(['offered']);
    // Live now: a second request changes nothing.
    expect(await jobs.create({ jobId: JOB, chainId: 84532, escrow: ESCROW, hirerTag: tag, terms: TERMS, termsHash: HASH }, offers, later + 5)).toBe(false);
    expect(await jobs.status(JOB, tag, later + 5)).toMatchObject({ state: 'open', offers: 1 });
  });

  it('refuses other terms, a worker not offered, and an accept after a decline', async () => {
    const { jobs } = await world();
    expect(await jobs.accept(BEST, ['P-best'], `0x${'cd'.repeat(32)}`, W1, IN1, T0)).toBe('not_offered');
    expect(await jobs.accept(BEST, ['P-nobody'], HASH, W1, IN1, T0)).toBe('not_offered');
    expect(await jobs.decline(BEST, ['P-best'], T0)).toBe(true);
    expect(await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1)).toBe('closed');
    expect(await jobs.offersFor(['P-best'], T0 + 2)).toEqual([]);
  });
});

describe('the job as its hirer is shown it', () => {
  const task = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ cofferdam: 'terms', v: 1, mode: 'instant', task: 'Fix a sink', pay: { amount: '120000000', token: 'USDC' }, start: '2027-01-15T14:00:00-06:00', scope: 'onsite', ...over });
  // 14:00 at UTC-6 on 15 January 2027 is 20:00 UTC, twelve hours after T0.
  const START = 1_800_043_200_000;
  // Worked out with HMAC-SHA-256 outside this code, for the hirer and the ids of `world`.
  const REF = 'JNJaF8ueeutmdqCIyqmOeQQ';
  const ALIAS_BEST = 'PMQH7L';
  const ALIAS_SECOND = 'RS8K4U';
  const base = { ref: REF, title: 'Fix a sink', pay: { amount: '120', token: 'USDC' }, start: START };
  // Written out: the wave ends 15 minutes after T0; a window opened a second after T0 closes 90 seconds later; the choice then stands 24 hours.
  const WAVE_ENDS = 1_800_000_900_000;
  const CLOSES = 1_800_000_091_000;
  const AWARD_BY = 1_800_086_491_000;

  async function shown(terms = task()) {
    const w = await world();
    w.db.sqlite.prepare('UPDATE job_requests SET terms = ?').run(terms);
    const list = (id: string, tier: number) =>
      w.db.sqlite
        .prepare(`INSERT INTO listings (listing_id, pseudonym, profile_id, region, scope, namespace, tier, tokens, embed_model, published_at, updated_at) VALUES (?, ?, 'main', 'us-tx', 'onsite', 'n', ?, '[]', 'm', 1, 1)`)
        .run(id, `P-${id}`, tier);
    return { ...w, list };
  }

  it('counts the answers while the offers are out', async () => {
    const { jobs, tag } = await shown();
    expect(await jobs.view(JOB, tag, T0)).toEqual({ ...base, state: 'open', offers: 3, accepts: 0, windowEndsAt: null, expiresAt: WAVE_ENDS });
    await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    expect(await jobs.view(JOB, tag, T0 + 2_000)).toEqual({ ...base, state: 'open', offers: 3, accepts: 1, windowEndsAt: CLOSES, expiresAt: WAVE_ENDS });
    expect(await jobs.view(JOB, 'H-someone-else', T0 + 2_000)).toBeNull();
    expect(await jobs.view('84532:0x0', tag, T0 + 2_000)).toBeNull();
  });

  it('shows the chosen worker by alias, tier and distance band, and nothing that names anyone', async () => {
    const { jobs, tag, list } = await shown();
    list('L-best', 2);
    list('L-second', 1);
    await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    const view = await jobs.view(JOB, tag, CLOSES);
    expect(view).toEqual({ ...base, state: 'chosen', awardBy: AWARD_BY, worker: { alias: ALIAS_BEST, tier: 2, distance: 0, new: true } });
    const text = JSON.stringify(view).toLowerCase();
    for (const kept of [W1, IN1, ESCROW, JOB, BEST, 'P-best', 'L-best', tag, HASH, 'cofferdam']) expect(text).not.toContain(kept.toLowerCase());
    // The same names at every read.
    expect(await jobs.view(JOB, tag, CLOSES + 60_000)).toEqual(view);
  });

  it('shows no tier once the listing is gone, and no band for remote work', async () => {
    const { jobs, tag } = await shown();
    await jobs.accept(THIRD, ['P-third'], HASH, W2, IN2, T0 + 1_000);
    expect(await jobs.view(JOB, tag, CLOSES)).toMatchObject({ state: 'chosen', worker: { tier: null, distance: null, new: true } });
  });

  it('names the job and the worker under the hirer, apart from each other and from any other job', async () => {
    const { tag } = await world();
    expect(await jobRef(tag, JOB)).toBe(REF);
    expect(await workerAlias(tag, BEST)).toBe(ALIAS_BEST);
    expect(await workerAlias(tag, SECOND)).toBe(ALIAS_SECOND);
    const other = await hirerTag('k'.repeat(40), W1);
    expect(await jobRef(other, JOB)).not.toBe(REF);
    expect(await workerAlias(other, BEST)).not.toBe(ALIAS_BEST);
    for (let i = 0; i < 50; i++) expect(await workerAlias(tag, `O${i}`)).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
  });

  it('replaces a title that names someone or a place, and reads no start or pay that the terms do not give', async () => {
    const quiet = { ref: REF, title: 'A job', pay: null, start: null, state: 'open' };
    for (const terms of [task({ task: `Pay ${W2}`, pay: null, start: null }), task({ task: 'Fix a sink at 123 Main Street', pay: null, start: null }), 'not json', 'null']) {
      const { jobs, tag } = await shown(terms);
      expect(await jobs.view(JOB, tag, T0)).toMatchObject(quiet);
    }
  });

  it('gives no title to a task that holds one of the plane own names, wherever it stands', async () => {
    const far = 'Fix a sink and then the tap '.repeat(6);
    for (const name of ['a1'.repeat(32), 'Oabcdefghijklmnopqrstuv', `P${'aB3_-'.repeat(8)}xyz`, W2]) {
      for (const text of [`Contact ${name}`, `${name}, please`, `(${name})`, `${far}${name}`]) {
        const { jobs, tag } = await shown(task({ task: text }));
        expect(await jobs.view(JOB, tag, T0)).toMatchObject({ title: 'A job' });
      }
    }
    // Words that only begin like one keep their title, and so does a longer word that holds an offer id or a pseudonym.
    for (const plain of ['Paint the Office, One wall at a time', 'Contact xOabcdefghijklmnopqrstuv today', `Contact P${'aB3_-'.repeat(8)}xyz-now`]) {
      const { jobs, tag } = await shown(task({ task: plain }));
      expect(await jobs.view(JOB, tag, T0)).toMatchObject({ title: plain });
    }
  });

  it('shows no pay for a token that is not ours, a name every object has included', async () => {
    for (const token of ['toString', 'constructor', '__proto__', 'EUR', 7]) {
      const { jobs, tag } = await shown(task({ pay: { amount: '1', token } }));
      expect(await jobs.view(JOB, tag, T0)).toMatchObject({ title: 'Fix a sink', pay: null, start: START });
    }
  });

  it('says why a job closed', async () => {
    const nobody = await shown();
    expect(await nobody.jobs.view(JOB, nobody.tag, WAVE_ENDS)).toEqual({ ...base, state: 'closed', reason: 'unfilled' });

    const withdrawn = await shown();
    await withdrawn.jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    await withdrawn.jobs.decline(BEST, ['P-best'], T0 + 2_000);
    expect(await withdrawn.jobs.view(JOB, withdrawn.tag, CLOSES)).toEqual({ ...base, state: 'closed', reason: 'unfilled' });

    const late = await shown();
    await late.jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    await late.jobs.settle(JOB, CLOSES);
    expect(await late.jobs.view(JOB, late.tag, AWARD_BY - 1)).toMatchObject({ state: 'chosen' });
    expect(await late.jobs.view(JOB, late.tag, AWARD_BY)).toEqual({ ...base, state: 'closed', reason: 'not_awarded' });

    // The escrow left Funded with the offers out, inside the window, and after the choice.
    const out = await shown();
    await out.jobs.close(JOB, T0 + 500);
    expect(await out.jobs.view(JOB, out.tag, WAVE_ENDS + 900_000)).toEqual({ ...base, state: 'closed', reason: 'escrow_changed' });
    const inside = await shown();
    await inside.jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    await inside.jobs.close(JOB, CLOSES - 1);
    expect(await inside.jobs.view(JOB, inside.tag, CLOSES)).toEqual({ ...base, state: 'closed', reason: 'escrow_changed' });
    const chosen = await shown();
    await chosen.jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    await chosen.jobs.settle(JOB, CLOSES);
    await chosen.jobs.close(JOB, CLOSES + 60_000);
    expect(await chosen.jobs.view(JOB, chosen.tag, CLOSES + 60_000)).toEqual({ ...base, state: 'closed', reason: 'escrow_changed' });
  });

  it('shows the new wave when a closed job is offered again between its reads', async () => {
    // The reads of the row, in order: to settle it, for its state, for its terms, for how it ended.
    for (const before of [3, 4]) {
      const { jobs, tag } = await shown();
      await jobs.settle(JOB, WAVE_ENDS);
      const row = jobs as unknown as { job(id: string): Promise<unknown> };
      const read = row.job.bind(jobs);
      let reads = 0;
      vi.spyOn(row, 'job').mockImplementation(async (id) => {
        if (++reads === before) {
          await jobs.create({ jobId: JOB, chainId: 84532, escrow: ESCROW, hirerTag: tag, terms: task(), termsHash: HASH }, [{ listingId: 'L-again', pseudonym: 'P-again', rank: 0, distance: 0 }], WAVE_ENDS);
        }
        return read(id);
      });
      // Written out: 15 minutes after the first wave ended.
      expect(await jobs.view(JOB, tag, WAVE_ENDS), String(before)).toEqual({ ...base, state: 'open', offers: 1, accepts: 0, windowEndsAt: null, expiresAt: 1_800_001_800_000 });
    }
  });

  it('shows a choice with nobody in it as unfilled', async () => {
    const { db, jobs, tag } = await shown();
    await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    await jobs.settle(JOB, CLOSES);
    db.sqlite.prepare(`UPDATE job_offers SET state = 'declined', accept_account = NULL, accept_inbox = NULL`).run();
    expect(await jobs.view(JOB, tag, CLOSES)).toEqual({ ...base, state: 'closed', reason: 'unfilled' });
  });

  it('shows an awarded job with no worker', async () => {
    const { jobs, tag } = await shown();
    await jobs.accept(BEST, ['P-best'], HASH, W1, IN1, T0 + 1_000);
    await jobs.settle(JOB, CLOSES);
    await jobs.awarded(JOB, W1, CLOSES + 1_000);
    expect(await jobs.view(JOB, tag, CLOSES + 2_000)).toEqual({ ...base, state: 'awarded' });
  });
});
