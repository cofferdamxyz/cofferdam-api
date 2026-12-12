// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The job events of the one notifications pipeline (workspace decision 0131; `services/work/jobRequests.ts`,
 * `services/notify.ts`): a new offer wakes each offered worker whose listing has an address, the hirer is told once
 * when the window chooses, once when nobody took the job and once two hours before the choice ends; an address the
 * relay calls gone is deleted, and an ended job keeps none. On node:sqlite with the real migrations.
 */

import { describe, expect, it } from 'vitest';

import { isSealedAddress, type Notifier, type PushKind } from '../src/services/notify.js';
import { setListingPush } from '../src/services/work/listings.js';
import {
  ACCEPT_WINDOW_MS,
  AWARD_REMINDER_MS,
  CHOSEN_TTL_MS,
  D1JobRequestStore,
  hirerTag,
  jobIdOf,
  OFFER_TTL_MS,
  type NewOffer,
} from '../src/services/work/jobRequests.js';
import { sqliteD1 } from './fixtures/work/d1.js';

const ESCROW = '0x3333333333333333333333333333333333333333';
const JOB = jobIdOf(84532, ESCROW);
const TERMS = '{"cofferdam":"terms","v":1,"mode":"instant"}';
const HASH = `0x${'ab'.repeat(32)}`;
const T0 = 1_800_000_000_000;
const W1 = '0x1111111111111111111111111111111111111111';
const IN1 = '1'.repeat(64);
const HIRER_PUSH = `AQ${'h'.repeat(60)}`;
const BEST_PUSH = `AQ${'b'.repeat(60)}`;

const offers: NewOffer[] = [
  { listingId: 'L-best', pseudonym: 'P-best', rank: 0, distance: 0 },
  { listingId: 'L-second', pseudonym: 'P-second', rank: 1, distance: 1 },
];
const idOf = (listing: string) => `O${listing.replace(/[^A-Za-z0-9]/g, '').padEnd(22, 'x').slice(0, 22)}`;

async function world(answer: (push: string) => 'delivered' | 'gone' = () => 'delivered', hirerPush: string | null = HIRER_PUSH) {
  const db = sqliteD1();
  const insert = db.sqlite.prepare(
    `INSERT INTO listings (listing_id, pseudonym, profile_id, region, scope, namespace, tier, tokens, embed_model, published_at, updated_at)
     VALUES (?, ?, 'p1', 'br-rs', 'onsite', 'br-rs:onsite', 1, '[]', 'm', 0, 0)`,
  );
  for (const o of offers) insert.run(o.listingId, o.pseudonym);
  // The best worker gave an address; the second did not.
  expect(await setListingPush(db.d1, 'P-best', BEST_PUSH)).toBe(1);
  const sent: { push: string; kind: PushKind; ref: string | null }[] = [];
  const notify: Notifier = async (push, kind, ref = null) => {
    sent.push({ push, kind, ref });
    return answer(push);
  };
  const ids = offers.map((o) => idOf(o.listingId));
  let next = 0;
  const jobs = new D1JobRequestStore(db.d1, () => ids[next++]!, notify);
  const tag = await hirerTag('k'.repeat(40), '0x9999999999999999999999999999999999999999');
  await jobs.create({ jobId: JOB, chainId: 84532, escrow: ESCROW, hirerTag: tag, terms: TERMS, termsHash: HASH, push: hirerPush }, offers, T0);
  const pushOf = () => (db.sqlite.prepare('SELECT push FROM job_requests WHERE job_id = ?').get(JOB) as { push: string | null }).push;
  const listingPush = (id: string) => (db.sqlite.prepare('SELECT push FROM listings WHERE listing_id = ?').get(id) as { push: string | null }).push;
  return { db, jobs, tag, sent, pushOf, listingPush };
}

describe('the plane’s job events (decision 0131)', () => {
  it('wakes only the offered workers who gave an address, naming the offer’s opaque id and nothing of the job', async () => {
    const { jobs, sent } = await world();
    expect(await jobs.notifyOffers(JOB)).toBe(1);
    expect(sent).toEqual([{ push: BEST_PUSH, kind: 'job_offer', ref: idOf('L-best') }]);
  });

  it('tells the hirer once when the window chooses, once two hours before the choice ends, and keeps no address after', async () => {
    const { jobs, tag, sent, pushOf } = await world();
    await jobs.accept(idOf('L-best'), ['P-best'], HASH, W1, IN1, T0 + 1_000);
    const chosenAt = T0 + 1_000 + ACCEPT_WINDOW_MS;
    await jobs.status(JOB, tag, chosenAt);
    await jobs.status(JOB, tag, chosenAt + 5);
    await jobs.sweep(chosenAt + 10);
    expect(sent.filter((s) => s.kind === 'job_chosen')).toEqual([{ push: HIRER_PUSH, kind: 'job_chosen', ref: null }]);
    // Not yet: the reminder waits for two hours before the end.
    expect((await jobs.sweep(chosenAt + CHOSEN_TTL_MS - AWARD_REMINDER_MS - 1)).reminded).toBe(0);
    expect((await jobs.sweep(chosenAt + CHOSEN_TTL_MS - AWARD_REMINDER_MS)).reminded).toBe(1);
    expect((await jobs.sweep(chosenAt + CHOSEN_TTL_MS - 1)).reminded).toBe(0);
    expect(sent.filter((s) => s.kind === 'job_award_ending')).toHaveLength(1);
    // The choice runs out: the job ends and its address goes with it.
    await jobs.sweep(chosenAt + CHOSEN_TTL_MS);
    expect(pushOf()).toBeNull();
  });

  it('tells the hirer once that nobody took the job, and deletes an address the relay calls gone', async () => {
    const { jobs, tag, sent, pushOf } = await world((push) => (push === HIRER_PUSH ? 'gone' : 'delivered'));
    await jobs.status(JOB, tag, T0 + OFFER_TTL_MS);
    await jobs.sweep(T0 + OFFER_TTL_MS + 5);
    expect(sent).toEqual([{ push: HIRER_PUSH, kind: 'job_unfilled', ref: null }]);
    expect(pushOf()).toBeNull();
  });

  it('deletes a worker’s address the relay calls gone, and sends nothing for a job without one', async () => {
    const gone = await world(() => 'gone', null);
    await gone.jobs.notifyOffers(JOB);
    expect(gone.listingPush('L-best')).toBeNull();
    await gone.jobs.status(JOB, gone.tag, T0 + OFFER_TTL_MS);
    expect(gone.sent.map((s) => s.kind)).toEqual(['job_offer']);
  });

  it('takes only an address the relay made', () => {
    expect(isSealedAddress(HIRER_PUSH)).toBe(true);
    expect(isSealedAddress('https://push.cofferdam.xyz/v1/d/abc')).toBe(false);
    expect(isSealedAddress('short')).toBe(false);
  });
});
