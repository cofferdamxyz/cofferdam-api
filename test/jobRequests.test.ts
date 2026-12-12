// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The job requests and their offers (`services/work/jobRequests.ts`; workspace decision 0064, amended 2026-12-11):
 * one wave, the accept window, the best-ranked choice, passes that keep nothing, the hand-over to the hirer and its
 * deletion once awarded, on node:sqlite with the real migrations.
 */

import { describe, expect, it } from 'vitest';

import { ACCEPT_WINDOW_MS, CHOSEN_TTL_MS, D1JobRequestStore, hirerTag, JOB_RETENTION_MS, jobIdOf, OFFER_TTL_MS, type NewOffer } from '../src/services/work/jobRequests.js';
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
