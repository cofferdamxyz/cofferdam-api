// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The offer and accept routes (`routes/jobRequests.ts`): a funded job checked on Base offers itself to the best
 * finalists by pseudonym; the worker polls and accepts with the session's account and an inbox; the hirer reads the
 * chosen worker after the window and nothing once Base shows the award. Nothing is logged of an account, a pseudonym,
 * an escrow or an inbox.
 */

import 'temporal-polyfill/global';
import { Hono } from 'hono';
import { DatabaseSync } from 'node:sqlite';
import { keccak256, stringToHex, type Address, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BASE_SEPOLIA_CHAIN_ID } from '../src/chain/deployments.js';
import { createJobRequestRoutes, unboundOffersAllowed, type JobRequestRouteDeps } from '../src/routes/jobRequests.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import type { JobEscrow } from '../src/services/escrows/read.js';
import { migrateScheduleTables, scheduleOn, type ScheduleSql } from '../src/services/schedule/store.js';
import { ACCEPT_WINDOW_MS, D1JobRequestStore, hirerTag, jobIdOf, OFFER_TTL_MS } from '../src/services/work/jobRequests.js';
import { publishListing, type ListingDraft } from '../src/services/work/listings.js';
import { workPseudonym } from '../src/services/work/pseudonym.js';
import { clefSays, intentAnswer, workWorld } from './fixtures/work/world.js';
import fixtures from './fixtures/sdk-attestations.json';

const fxAccount = fixtures.fields.accountAddress as Address;
const issuedAt = fixtures.fields.issuedAt as number;
/** The fixture session's chain, which keys the job (a real session's is Base Sepolia's). */
const CHAIN = fixtures.fields.chainId as number;
const bearer = { authorization: `Bearer ${fixtures.p256.token}` };
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: fxAccount, tier: 3 };
const KEY = 'synthetic-work-pseudonym-key-for-tests-0001';
const ENV = { ENVIRONMENT: 'staging', AI_GATEWAY_ID: 'cofferdam-strict', WORK_PSEUDONYM_KEY: KEY, ASSIGNMENT_KEY: 'synthetic-assignment-key-for-tests-000001' };
const ESCROW = '0x3333333333333333333333333333333333333333' as Address;
const TERMS = JSON.stringify({ cofferdam: 'terms', v: 1, task: 'Fix a sink', mode: 'instant' });
const HASH = keccak256(stringToHex(TERMS)).toLowerCase() as Hex;
const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const SINK = 'My kitchen sink is leaking under the cabinet, need someone today after 2pm. I’ll pay $120.';
const INBOX = 'a'.repeat(64);

/** One worker's schedule object, on node:sqlite. */
function memorySchedule() {
  const db = new DatabaseSync(':memory:');
  const sql: ScheduleSql = {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  migrateScheduleTables(sql);
  return scheduleOn(sql);
}

const draft = (over: Partial<ListingDraft>): ListingDraft => ({
  pseudonym: 'p1',
  profileId: 'main',
  region: 'us-tx',
  scope: 'onsite',
  tier: 1,
  lang: 'en',
  titles: ['Service Plumber'],
  skills: ['Leak detection'],
  certificates: [],
  languages: ['en'],
  ...over,
});

const lines: string[] = [];
beforeEach(() => {
  lines.length = 0;
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
  vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
});
afterEach(() => vi.restoreAllMocks());

async function app(o: { escrow?: Partial<JobEscrow> | 'factory' | null; now?: () => number; intent?: Record<string, unknown>; env?: Record<string, string> } = {}) {
  const w = await workWorld({ 'work-intent': intentAnswer(o.intent ?? {}), 'work-classify': clefSays(/plumber|leak/) });
  const jobs = new D1JobRequestStore(w.db.d1);
  const clock = { now: issuedAt + 5_000 };
  const schedule = memorySchedule();
  const deps: JobRequestRouteDeps = {
    attestationMaxAgeMs: 3_600_000,
    now: o.now ?? (() => clock.now),
    authorityCheck: async () => HIGH,
    authorityMemo: createAuthorityMemo({ edge: null }),
    inference: () => w.inference,
    stores: () => w.stores,
    jobs: () => jobs,
    schedule: () => schedule,
    escrow: () =>
      o.escrow === null
        ? null
        : Promise.resolve(
            o.escrow === 'factory'
              ? { ok: false as const, reason: 'factory' as const }
              : { ok: true as const, escrow: { state: 'Funded', funder: fxAccount, termsHash: HASH, awardedWorker: ZERO, jobStartTime: 0n, checkInTimeout: 86_400, checkOutTimeout: 86_400, ...o.escrow } as JobEscrow },
          ),
  };
  const { hirer, worker } = createJobRequestRoutes(deps);
  const h = new Hono();
  h.route('/v1/jobs', hirer);
  h.route('/v1/work', worker);
  const post = async (path: string, body: unknown) => {
    const res = await h.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...bearer }, body: JSON.stringify(body) }, { ...ENV, WORK_DB: w.db.d1, ...o.env } as never);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const publish = async (d: ListingDraft) => {
    const out = await publishListing({ inference: w.inference, registry: { inference: w.inference, store: w.registry, index: w.tokenIndex }, listings: w.listings, index: w.listingIndex }, d);
    if (!out.ok) throw new Error(out.error);
  };
  return { post, publish, jobs, clock, w };
}

const request = { account: fxAccount, escrow: ESCROW, terms: TERMS, sentence: SINK, lang: 'en', regions: ['us-tx'] };

describe('POST /v1/jobs/request', () => {
  it('offers a funded job to the best finalists, and answers the job as it stands when asked again', async () => {
    const a = await app();
    await a.publish(draft({ pseudonym: 'p-plumber' }));
    await a.publish(draft({ pseudonym: 'p-other' }));
    const r = await a.post('/v1/jobs/request', request);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ ok: true, state: 'open', offers: 2, accepts: 0 });
    expect((await a.jobs.offersFor(['p-plumber'], a.clock.now))[0]).toMatchObject({ terms: TERMS, state: 'offered' });
    const again = await a.post('/v1/jobs/request', request);
    expect(again).toMatchObject({ status: 200, body: { state: 'open', offers: 2 } });
    const all = lines.join('\n').toLowerCase();
    for (const secret of [fxAccount.slice(2).toLowerCase(), ESCROW.slice(2), 'p-plumber']) expect(all).not.toContain(secret);
  });

  it('offers a job nobody took again as a fresh wave while the escrow is still Funded and not awarded', async () => {
    const a = await app();
    await a.publish(draft({ pseudonym: 'p-plumber' }));
    expect((await a.post('/v1/jobs/request', request)).status).toBe(201);
    // The wave expires untaken: the job closes and its offers go.
    a.clock.now += OFFER_TTL_MS;
    expect(await a.post('/v1/jobs/request/status', { account: fxAccount, escrow: ESCROW })).toMatchObject({ body: { state: 'closed' } });
    const again = await a.post('/v1/jobs/request', request);
    expect(again).toMatchObject({ status: 201, body: { ok: true, state: 'open', offers: 1 } });
    expect((await a.jobs.offersFor(['p-plumber'], a.clock.now)).map((o) => o.state)).toEqual(['offered']);
  });

  it('refuses an escrow that is not this job: another factory, other terms, another funder, or not Funded', async () => {
    expect((await (await app({ escrow: 'factory' })).post('/v1/jobs/request', request)).body).toMatchObject({ error: 'escrow_not_ours' });
    expect((await (await app({ escrow: { termsHash: `0x${'00'.repeat(32)}` } })).post('/v1/jobs/request', request)).body).toMatchObject({ error: 'escrow_terms' });
    expect((await (await app({ escrow: { funder: ZERO } })).post('/v1/jobs/request', request)).status).toBe(403);
    expect((await (await app({ escrow: { state: 'Created' } })).post('/v1/jobs/request', request)).body).toMatchObject({ error: 'escrow_state' });
    expect((await (await app({ escrow: null })).post('/v1/jobs/request', request)).body).toMatchObject({ error: 'chain_unsupported' });
    // An unbound worker is never offered an Instant job: nobody qualified, so nothing is created.
    const unbound = await app();
    await unbound.publish(draft({ pseudonym: 'p-unbound', tier: 0 }));
    expect(await unbound.post('/v1/jobs/request', request)).toEqual({ status: 200, body: { ok: true, state: 'no_finalists' } });
    expect(await unbound.jobs.terms(jobIdOf(CHAIN, ESCROW))).toBeNull();
    // JOBS_TEST_UNBOUND_OFFERS counts on Base Sepolia only: the fixture's session names another chain, so still nobody.
    const elsewhere = await app({ env: { JOBS_TEST_UNBOUND_OFFERS: 'true' } });
    await elsewhere.publish(draft({ pseudonym: 'p-unbound', tier: 0 }));
    expect(await elsewhere.post('/v1/jobs/request', request)).toEqual({ status: 200, body: { ok: true, state: 'no_finalists' } });
    // A plan the plane makes Curated (a licence a person must confirm) is never run as Instant, whatever the terms say.
    const licensed = await app({ intent: { credential: 'licensed plumber' } });
    await licensed.publish(draft({ pseudonym: 'p-plumber', certificates: ['Texas Journeyman Plumber License'] }));
    expect(await licensed.post('/v1/jobs/request', { ...request, sentence: `${SINK} Must be a licensed plumber.` })).toEqual({ status: 422, body: { ok: false, error: 'not_instant' } });
    // Only Instant terms in this slice.
    const curated = { ...request, terms: TERMS.replace('instant', 'curated') };
    expect((await (await app()).post('/v1/jobs/request', curated)).status).toBe(400);
  });
});

describe("the hirer: the job's time, as the terms say it and the escrow holds it", () => {
  // The fixture's clock: the session's issue time plus five seconds.
  const timed = (startS: number, endS: number | null) => {
    const iso = (s: number) => new Date(s * 1000).toISOString();
    const terms = JSON.stringify({ cofferdam: 'terms', v: 1, task: 'Fix a sink', mode: 'instant', start: iso(startS), end: endS === null ? null : iso(endS) });
    return { terms, termsHash: keccak256(stringToHex(terms)).toLowerCase() as Hex };
  };
  const nowS = () => Math.floor((issuedAt + 5_000) / 1000);

  it('offers a job whose start is ahead and matches the escrow, its end inside the check-out window', async () => {
    const start = nowS() + 3_600;
    const t = timed(start, start + 4 * 3_600);
    const a = await app({ escrow: { termsHash: t.termsHash, jobStartTime: BigInt(start) } });
    await a.publish(draft({ pseudonym: 'p-plumber' }));
    expect((await a.post('/v1/jobs/request', { ...request, terms: t.terms })).status).toBe(201);
  });

  it('refuses a start that is not the escrow, an end out of the window, and a start already past', async () => {
    const start = nowS() + 3_600;
    const other = timed(start, null);
    expect((await (await app({ escrow: { termsHash: other.termsHash, jobStartTime: BigInt(start + 60) } })).post('/v1/jobs/request', { ...request, terms: other.terms })).body).toEqual({ ok: false, error: 'terms_time' });
    const long = timed(start, start + 25 * 3_600);
    expect(await (await app({ escrow: { termsHash: long.termsHash, jobStartTime: BigInt(start) } })).post('/v1/jobs/request', { ...request, terms: long.terms })).toEqual({ status: 422, body: { ok: false, error: 'length' } });
    const backwards = timed(start, start);
    expect((await (await app({ escrow: { termsHash: backwards.termsHash, jobStartTime: BigInt(start) } })).post('/v1/jobs/request', { ...request, terms: backwards.terms })).body).toMatchObject({ error: 'length' });
    const gone = timed(nowS() - 60, null);
    expect(await (await app({ escrow: { termsHash: gone.termsHash, jobStartTime: BigInt(nowS() - 60) } })).post('/v1/jobs/request', { ...request, terms: gone.terms })).toEqual({ status: 409, body: { ok: false, error: 'start_passed' } });
  });
});

describe('the worker: offers, accept, decline', () => {
  it('finds the offers by the account own pseudonym, and accepts with the session account and the inbox named', async () => {
    const a = await app();
    const mine = await workPseudonym(KEY, fxAccount);
    const job = jobIdOf(CHAIN, ESCROW);
    await a.jobs.create({ jobId: job, chainId: CHAIN, escrow: ESCROW, hirerTag: 'H-elsewhere', terms: TERMS, termsHash: HASH }, [{ listingId: 'L1', pseudonym: mine, rank: 0, distance: 0 }], a.clock.now);
    const offers = await a.post('/v1/work/offers', { account: fxAccount });
    expect(offers.body).toMatchObject({ ok: true, offers: [{ termsHash: HASH, state: 'offered' }] });
    expect(JSON.stringify(offers.body)).not.toContain(ESCROW.slice(2).toLowerCase());
    const offerId = (offers.body.offers as { offerId: string }[])[0]!.offerId;
    expect((await a.post('/v1/work/offers/accept', { account: fxAccount, offerId, termsHash: HASH, inbox: 'nope' })).status).toBe(400);
    expect((await a.post('/v1/work/offers/accept', { account: fxAccount, escrow: ESCROW, termsHash: HASH, inbox: INBOX })).status).toBe(400);
    expect(await a.post('/v1/work/offers/accept', { account: fxAccount, offerId, termsHash: `0x${'cd'.repeat(32)}`, inbox: INBOX })).toMatchObject({ status: 404 });
    expect(await a.post('/v1/work/offers/accept', { account: fxAccount, offerId, termsHash: HASH, inbox: INBOX })).toEqual({ status: 200, body: { ok: true, state: 'accepted' } });
    const row = a.w.db.sqlite.prepare('SELECT accept_account, accept_inbox FROM job_offers').get() as Record<string, string>;
    expect(row).toEqual({ accept_account: fxAccount.toLowerCase(), accept_inbox: INBOX });
    expect(lines.join('\n')).not.toContain(INBOX);
  });

  it('declines with no mark, and refuses an account in the body other than the session', async () => {
    const a = await app();
    const mine = await workPseudonym(KEY, fxAccount);
    await a.jobs.create({ jobId: jobIdOf(CHAIN, ESCROW), chainId: CHAIN, escrow: ESCROW, hirerTag: 'H', terms: TERMS, termsHash: HASH }, [{ listingId: 'L1', pseudonym: mine, rank: 0, distance: null }], a.clock.now);
    const offerId = ((await a.post('/v1/work/offers', { account: fxAccount })).body.offers as { offerId: string }[])[0]!.offerId;
    expect(await a.post('/v1/work/offers/decline', { account: fxAccount, offerId })).toEqual({ status: 200, body: { ok: true, declined: true } });
    expect((await a.post('/v1/work/offers', { account: '0x4444444444444444444444444444444444444444' })).status).toBe(401);
  });
});

describe('POST /v1/jobs/request/status', () => {
  it('hands the hirer the chosen worker after the window, and deletes it once Base shows the award', async () => {
    const tag = await hirerTag(KEY, fxAccount);
    const worker = '0x5555555555555555555555555555555555555555';
    const chain = { awarded: ZERO as Address };
    const a = await app({ escrow: { get awardedWorker() { return chain.awarded; } } as Partial<JobEscrow> });
    const job = jobIdOf(CHAIN, ESCROW);
    await a.jobs.create({ jobId: job, chainId: CHAIN, escrow: ESCROW, hirerTag: tag, terms: TERMS, termsHash: HASH }, [{ listingId: 'L1', pseudonym: 'P-w', rank: 0, distance: 0 }], a.clock.now);
    const offerId = (a.w.db.sqlite.prepare('SELECT offer_id FROM job_offers').get() as { offer_id: string }).offer_id;
    await a.jobs.accept(offerId, ['P-w'], HASH, worker, INBOX, a.clock.now);
    expect((await a.post('/v1/jobs/request/status', { account: fxAccount, escrow: ESCROW })).body).toMatchObject({ state: 'open', accepts: 1 });
    a.clock.now += ACCEPT_WINDOW_MS;
    expect((await a.post('/v1/jobs/request/status', { account: fxAccount, escrow: ESCROW })).body).toMatchObject({ ok: true, state: 'chosen', worker, inbox: INBOX });
    chain.awarded = worker as Address;
    expect((await a.post('/v1/jobs/request/status', { account: fxAccount, escrow: ESCROW })).body).toEqual({ ok: true, state: 'awarded' });
    // Every offer of the awarded job is gone.
    expect(a.w.db.sqlite.prepare('SELECT COUNT(*) AS n FROM job_offers').get()).toEqual({ n: 0 });
  });

  it('closes the job when Base shows the escrow awarded to someone else or out of Funded', async () => {
    const tag = await hirerTag(KEY, fxAccount);
    for (const escrow of [{ awardedWorker: '0x6666666666666666666666666666666666666666' as Address }, { state: 'Refunded' as const }]) {
      const a = await app({ escrow });
      await a.jobs.create({ jobId: jobIdOf(CHAIN, ESCROW), chainId: CHAIN, escrow: ESCROW, hirerTag: tag, terms: TERMS, termsHash: HASH }, [{ listingId: 'L1', pseudonym: 'P-w', rank: 0, distance: 0 }], a.clock.now);
      expect((await a.post('/v1/jobs/request/status', { account: fxAccount, escrow: ESCROW })).body).toEqual({ ok: true, state: 'closed' });
      expect(a.w.db.sqlite.prepare('SELECT COUNT(*) AS n FROM job_offers').get()).toEqual({ n: 0 });
    }
  });

  it('is not found for a job that is not the hirer own', async () => {
    const a = await app();
    await a.jobs.create({ jobId: jobIdOf(CHAIN, ESCROW), chainId: CHAIN, escrow: ESCROW, hirerTag: 'H-someone', terms: TERMS, termsHash: HASH }, [], a.clock.now);
    expect((await a.post('/v1/jobs/request/status', { account: fxAccount, escrow: ESCROW })).status).toBe(404);
  });
});

describe('unboundOffersAllowed', () => {
  it('lets unbound workers into a wave only on a Sepolia test deployment with the switch exactly "true"', () => {
    const on = { JOBS_TEST_UNBOUND_OFFERS: 'true' };
    expect(unboundOffersAllowed({ ...on, ENVIRONMENT: 'staging' } as never, BASE_SEPOLIA_CHAIN_ID)).toBe(true);
    expect(unboundOffersAllowed({ ...on, ENVIRONMENT: 'development' } as never, BASE_SEPOLIA_CHAIN_ID)).toBe(true);
    expect(unboundOffersAllowed({ ...on, ENVIRONMENT: 'production' } as never, BASE_SEPOLIA_CHAIN_ID)).toBe(false);
    expect(unboundOffersAllowed({ ...on } as never, BASE_SEPOLIA_CHAIN_ID)).toBe(false);
    expect(unboundOffersAllowed({ ...on, ENVIRONMENT: 'staging' } as never, 8453)).toBe(false);
    expect(unboundOffersAllowed({ JOBS_TEST_UNBOUND_OFFERS: 'yes', ENVIRONMENT: 'staging' } as never, BASE_SEPOLIA_CHAIN_ID)).toBe(false);
    expect(unboundOffersAllowed({ ENVIRONMENT: 'staging' } as never, BASE_SEPOLIA_CHAIN_ID)).toBe(false);
  });
});
