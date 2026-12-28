// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The offer and accept routes (`routes/jobRequests.ts`): a funded job checked on Base offers itself to the best
 * finalists by pseudonym; the worker polls and accepts with the session's account and an inbox; the hirer is shown the
 * chosen worker by alias after the window, asks for the award's account and inbox, and gets nothing of either once Base
 * shows the award. Nothing is logged of an account, a pseudonym,
 * an escrow or an inbox.
 */

import 'temporal-polyfill/global';
import { p256 } from '@noble/curves/p256';
import { Hono } from 'hono';
import { DatabaseSync } from 'node:sqlite';
import { bytesToHex, keccak256, stringToHex, type Address, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BASE_SEPOLIA_CHAIN_ID } from '../src/chain/deployments.js';
import { createJobRequestRoutes, unboundOffersAllowed, viewOnly, type JobRequestRouteDeps } from '../src/routes/jobRequests.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import type { JobEscrow } from '../src/services/escrows/read.js';
import { sessionAttestationDigest } from '../src/services/sessionAttestation.js';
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

async function app(o: { escrow?: Partial<JobEscrow> | 'factory' | null; now?: () => number; intent?: Record<string, unknown>; env?: Record<string, string>; headers?: Record<string, string>; meanwhile?: () => unknown } = {}) {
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
        : (async () => {
            // What happens while Base is asked.
            await o.meanwhile?.();
            return o.escrow === 'factory'
              ? { ok: false as const, reason: 'factory' as const }
              : { ok: true as const, escrow: { state: 'Funded', funder: fxAccount, termsHash: HASH, awardedWorker: ZERO, jobStartTime: 0n, checkInTimeout: 86_400, checkOutTimeout: 86_400, ...o.escrow } as JobEscrow };
          })(),
  };
  const { hirer, worker } = createJobRequestRoutes(deps);
  const h = new Hono();
  h.route('/v1/jobs', hirer);
  h.route('/v1/work', worker);
  const send = (path: string, body: unknown) =>
    h.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(o.headers ?? bearer) }, body: JSON.stringify(body) }, { ...ENV, WORK_DB: w.db.d1, ...o.env } as never);
  const post = async (path: string, body: unknown) => {
    const res = await send(path, body);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const publish = async (d: ListingDraft) => {
    const out = await publishListing({ inference: w.inference, registry: { inference: w.inference, store: w.registry, index: w.tokenIndex }, listings: w.listings, index: w.listingIndex }, d);
    if (!out.ok) throw new Error(out.error);
  };
  return { send, post, publish, jobs, clock, w };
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
  it('shows the hirer the chosen worker after the window, and deletes what it held once Base shows the award', async () => {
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
    expect((await a.post('/v1/jobs/request/status', { account: fxAccount, escrow: ESCROW })).body).toMatchObject({ ok: true, state: 'chosen', worker: { tier: null, distance: 0, new: true } });
    expect((await a.post('/v1/jobs/request/award', { account: fxAccount, escrow: ESCROW })).body).toMatchObject({ worker, inbox: INBOX });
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

describe('what the hirer is shown, and what the award request gives', () => {
  const WORKER = '0x5555555555555555555555555555555555555555';
  const of = { account: fxAccount, escrow: ESCROW };
  const STATUS = '/v1/jobs/request/status';
  const AWARD = '/v1/jobs/request/award';

  /** A session of the fixture's account on Base Sepolia, signed by a made-up key. */
  const onSepolia = (() => {
    const priv = new Uint8Array(32).fill(7);
    const pub = p256.getPublicKey(priv, false);
    const publicKey = { qx: bytesToHex(pub.slice(1, 33)), qy: bytesToHex(pub.slice(33)) };
    const fields = { scope: 'cofferdam', appPseudonym: 'cd_pseudo_test', accountAddress: fxAccount, chainId: BASE_SEPOLIA_CHAIN_ID, verified: true, issuedAt };
    const sig = bytesToHex(p256.sign(sessionAttestationDigest(fields, publicKey), priv).toCompactRawBytes());
    const token = Buffer.from(JSON.stringify({ v: 1, alg: 'p256', publicKey, ...fields, sig })).toString('base64url');
    return { authorization: `Bearer csa1:${token}` };
  })();

  /** A job of the session's own hirer with one offer, taken; `choose` ends the window. */
  async function taken(o: Parameters<typeof app>[0] = {}, chainId = CHAIN, tag?: string) {
    const a = await app(o);
    const job = jobIdOf(chainId, ESCROW);
    const made = a.clock.now;
    await a.jobs.create({ jobId: job, chainId, escrow: ESCROW, hirerTag: tag ?? (await hirerTag(KEY, fxAccount)), terms: TERMS, termsHash: HASH }, [{ listingId: 'L1', pseudonym: 'P-w', rank: 0, distance: 2 }], made);
    const offerId = (a.w.db.sqlite.prepare('SELECT offer_id FROM job_offers').get() as { offer_id: string }).offer_id;
    a.w.db.sqlite
      .prepare(`INSERT INTO listings (listing_id, pseudonym, profile_id, region, scope, namespace, tier, tokens, embed_model, published_at, updated_at) VALUES ('L1', 'P-w', 'main', 'us-tx', 'onsite', 'n', 2, '[]', 'm', 1, 1)`)
      .run();
    await a.jobs.accept(offerId, ['P-w'], HASH, WORKER, INBOX, made);
    const choose = () => void (a.clock.now += 90_000);
    const namesNobody = (body: unknown) => {
      const text = JSON.stringify(body).toLowerCase();
      for (const kept of [WORKER, INBOX, ESCROW, fxAccount, offerId, 'P-w', 'L1"', TERMS.slice(1, 20)]) expect(text).not.toContain(kept.toLowerCase());
    };
    return { ...a, job, choose, namesNobody };
  }
  // Written out from the fixture's clock, 1750000005000: the window closes 90 seconds later, the wave ends 15 minutes
  // later, and the choice stands for 24 hours after the window.
  const WINDOW_ENDS = 1_750_000_095_000;
  const WAVE_ENDS = 1_750_000_905_000;
  const AWARD_BY = 1_750_086_495_000;
  const VIEW = {
    ok: true,
    ref: expect.stringMatching(/^J[A-Za-z0-9_-]{22}$/) as string,
    title: 'Fix a sink',
    pay: null,
    start: null,
    state: 'chosen',
    awardBy: AWARD_BY,
    worker: { alias: expect.stringMatching(/^[2-9A-HJ-NP-Z]{6}$/) as string, tier: 2, distance: 2, new: true },
  };

  it('answers both requests with the view, whether or not the body asks for it', async () => {
    const a = await taken();
    a.choose();
    for (const more of [{}, { view: 1 }]) {
      for (const answer of [await a.post(STATUS, { ...of, ...more }), await a.post('/v1/jobs/request', { ...request, ...more })]) {
        expect(answer).toEqual({ status: 200, body: VIEW });
        a.namesNobody(answer.body);
      }
    }
  });

  it('answers a new job with its view', async () => {
    const a = await app();
    await a.publish(draft({ pseudonym: 'p-plumber' }));
    const made = await a.post('/v1/jobs/request', { ...request, view: 1 });
    expect(made).toEqual({
      status: 201,
      body: { ok: true, ref: expect.any(String) as string, title: 'Fix a sink', pay: null, start: null, state: 'open', offers: 1, accepts: 0, windowEndsAt: null, expiresAt: WAVE_ENDS },
    });
  });

  it('says why a job closed', async () => {
    const a = await taken();
    a.choose();
    await a.post(STATUS, of);
    // A day later, past the fixture session's own age, so the store is moved there and not the clock.
    await a.jobs.settle(a.job, AWARD_BY);
    expect((await a.post(STATUS, of)).body).toMatchObject({ state: 'closed', reason: 'not_awarded' });
  });

  it('answers any body that names a view with the view', async () => {
    const a = await taken({ headers: onSepolia }, BASE_SEPOLIA_CHAIN_ID);
    expect((await a.post(STATUS, of)).body).toEqual({ ok: true, state: 'open', offers: 1, accepts: 1, windowEndsAt: WINDOW_ENDS, expiresAt: WAVE_ENDS });
    a.choose();
    const earlier = { status: 200, body: { ok: true, state: 'chosen', worker: WORKER, inbox: INBOX, awardBy: AWARD_BY } };
    expect(await a.post(STATUS, of)).toEqual(earlier);
    expect(await a.post('/v1/jobs/request', request)).toEqual(earlier);
    // One this version does not know included.
    for (const v of [1, 2, '1', null, false]) {
      for (const answer of [await a.post(STATUS, { ...of, view: v }), await a.post('/v1/jobs/request', { ...request, view: v })]) {
        expect(answer).toEqual({ status: 200, body: VIEW });
        a.namesNobody(answer.body);
      }
    }
    expect(viewOnly(BASE_SEPOLIA_CHAIN_ID)).toBe(false);
    for (const chainId of [8453, 1, CHAIN, 0, Number.NaN]) expect(viewOnly(chainId)).toBe(true);
  });

  it('gives the award details only once Base has shown the escrow under these terms, Funded and not awarded', async () => {
    const answered: [string, NonNullable<Parameters<typeof app>[0]>][] = [
      ['awarded to the chosen worker', { escrow: { awardedWorker: WORKER as Address } }],
      ['awarded to someone else', { escrow: { awardedWorker: '0x6666666666666666666666666666666666666666' as Address } }],
      ['refunded', { escrow: { state: 'Refunded' } }],
      ['never funded', { escrow: { state: 'Created' } }],
    ];
    for (const [why, o] of answered) {
      const a = await taken(o);
      a.choose();
      expect(await a.post(AWARD, of), why).toEqual({ status: 409, body: { ok: false, error: 'not_chosen' } });
    }
    const unread: [string, NonNullable<Parameters<typeof app>[0]>][] = [
      ['no answer', { meanwhile: () => Promise.reject(new Error('no answer')) }],
      ['not set up', { escrow: null }],
      ['not the factory own', { escrow: 'factory' }],
      ['other terms', { escrow: { termsHash: `0x${'cd'.repeat(32)}` } }],
    ];
    for (const [why, o] of unread) {
      const a = await taken(o);
      a.choose();
      const refused = { status: 503, body: { ok: false, error: 'escrow_unreadable' } };
      expect(await a.post(AWARD, of), why).toEqual(refused);
      // The job is untouched, so the app can ask again.
      expect(await a.post(AWARD, of), why).toEqual(refused);
      expect(await a.jobs.stateOf(a.job), why).toBe('chosen');
    }
  });

  it('answers the award request again once Base is back', async () => {
    const base = { silent: true };
    const a = await taken({ meanwhile: () => (base.silent ? Promise.reject(new Error('no answer')) : undefined) });
    a.choose();
    expect((await a.post(AWARD, of)).status).toBe(503);
    base.silent = false;
    expect(await a.post(AWARD, of)).toEqual({ status: 200, body: { ok: true, worker: WORKER, inbox: INBOX, awardBy: AWARD_BY } });
  });

  it('refuses the award request when the choice ended or changed while Base was asked', async () => {
    const at = { meanwhile: (): unknown => undefined };
    const refused = { status: 409, body: { ok: false, error: 'not_chosen' } };
    const chosen = async () => {
      at.meanwhile = () => undefined;
      const a = await taken({ meanwhile: () => at.meanwhile() });
      a.choose();
      await a.post(STATUS, of);
      return a;
    };

    // The deadline passes: the choice was made a second less than 24 hours ago, and Base takes that second.
    const late = await chosen();
    late.w.db.sqlite.prepare('UPDATE job_requests SET chosen_at = ?').run(late.clock.now - 86_399_000);
    at.meanwhile = () => void (late.clock.now += 1_000);
    expect(await late.post(AWARD, of)).toEqual(refused);

    // It passes during the last read of the job, after Base answered.
    const last = await chosen();
    last.w.db.sqlite.prepare('UPDATE job_requests SET chosen_at = ?').run(last.clock.now - 86_399_000);
    const status = last.jobs.status.bind(last.jobs);
    let reads = 0;
    vi.spyOn(last.jobs, 'status').mockImplementation(async (...args) => {
      const read = await status(...args);
      if (++reads === 2) last.clock.now += 1_000;
      return read;
    });
    expect(await last.post(AWARD, of)).toEqual(refused);
    expect(reads).toBe(2);

    // One thing alone is another: the account, the inbox, the deadline.
    for (const change of [`UPDATE job_offers SET accept_account = '0x7777777777777777777777777777777777777777'`, `UPDATE job_offers SET accept_inbox = '${'b'.repeat(64)}'`, 'UPDATE job_requests SET chosen_at = chosen_at + 1']) {
      const other = await chosen();
      at.meanwhile = () => other.w.db.sqlite.prepare(change).run();
      expect(await other.post(AWARD, of), change).toEqual(refused);
    }

    // Another request ends the job.
    const closed = await chosen();
    at.meanwhile = () => closed.jobs.close(closed.job, closed.clock.now);
    expect(await closed.post(AWARD, of)).toEqual(refused);
    const awarded = await chosen();
    at.meanwhile = () => awarded.jobs.awarded(awarded.job, WORKER, awarded.clock.now);
    expect(await awarded.post(AWARD, of)).toEqual(refused);

    // The job closes, is offered again and chooses someone else.
    const again = await chosen();
    at.meanwhile = async () => {
      await again.jobs.close(again.job, again.clock.now);
      await again.jobs.create({ jobId: again.job, chainId: CHAIN, escrow: ESCROW, hirerTag: await hirerTag(KEY, fxAccount), terms: TERMS, termsHash: HASH }, [{ listingId: 'L2', pseudonym: 'P-2', rank: 0, distance: 0 }], again.clock.now);
      const { offer_id } = again.w.db.sqlite.prepare('SELECT offer_id FROM job_offers').get() as { offer_id: string };
      await again.jobs.accept(offer_id, ['P-2'], HASH, '0x7777777777777777777777777777777777777777', 'b'.repeat(64), again.clock.now);
      again.clock.now += 90_000;
    };
    expect(await again.post(AWARD, of)).toEqual(refused);
  });

  it('says the escrow changed though a deadline passed while Base was asked', async () => {
    const at = { pass: () => undefined as void };
    const a = await taken({ escrow: { get state() { at.pass(); return 'Refunded' as const; } } });
    a.clock.now += 89_000;
    at.pass = () => void (a.clock.now += 2_000);
    expect((await a.post(STATUS, of)).body).toEqual({ ok: true, state: 'closed' });
    expect((await a.post(STATUS, of)).body).toMatchObject({ state: 'closed', reason: 'escrow_changed' });
  });

  it('gives the account and the inbox for the award only while the job is chosen, uncached and never in a log line', async () => {
    const a = await taken();
    expect(await a.post(AWARD, of)).toEqual({ status: 409, body: { ok: false, error: 'not_chosen', state: 'open' } });
    a.choose();
    // The arguments themselves, so an object that holds one is seen too.
    const written = (['log', 'info', 'debug', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    const res = await a.send(AWARD, of);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ ok: true, worker: WORKER, inbox: INBOX, awardBy: AWARD_BY });
    expect(written.flatMap((spy) => spy.mock.calls)).toEqual([]);
    await a.jobs.settle(a.job, AWARD_BY);
    expect(await a.post(AWARD, of)).toEqual({ status: 409, body: { ok: false, error: 'not_chosen', state: 'closed' } });

    const awarded = await taken();
    awarded.choose();
    await awarded.post(STATUS, of);
    await awarded.jobs.awarded(awarded.job, WORKER, awarded.clock.now);
    expect(await awarded.post(AWARD, of)).toEqual({ status: 409, body: { ok: false, error: 'not_chosen', state: 'awarded' } });
  });

  it('gives them to nobody but the job own hirer, in a checked session', async () => {
    const other = await taken({}, CHAIN, 'H-someone');
    other.choose();
    expect(await other.post(AWARD, of)).toEqual({ status: 404, body: { ok: false, error: 'not_found' } });
    expect(await other.post(STATUS, of)).toEqual({ status: 404, body: { ok: false, error: 'not_found' } });
    const none = await app();
    expect(await none.post(AWARD, of)).toEqual({ status: 404, body: { ok: false, error: 'not_found' } });
    expect((await none.post(AWARD, { account: fxAccount, escrow: 'nope' })).status).toBe(400);
    expect((await none.post(AWARD, { account: WORKER, escrow: ESCROW })).status).toBe(401);
    // Development admits a request with no session at all, for any account the body names: not here.
    const open = await taken({ headers: {}, env: { ENVIRONMENT: 'development' } }, BASE_SEPOLIA_CHAIN_ID);
    open.choose();
    expect(await open.post(AWARD, of)).toEqual({ status: 401, body: { ok: false, error: 'attestation_required' } });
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
