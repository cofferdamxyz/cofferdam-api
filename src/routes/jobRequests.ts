// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The offer and accept flow, Instant first (workspace `docs/product/work-wallet.md`, Matching and award steps 4 to 7;
 * decision 0064, amended 2026-12-11; the founder's rulings of 2026-12-11; `services/work/jobRequests.ts`):
 *
 * - `POST /v1/jobs/request` (the hirer, models): a funded job. Its escrow is read on Base first (the factory's, Funded,
 *   funded by the session's account, under these terms, not awarded), and the terms' time against it (the same start,
 *   an end within the check-out window, a start not yet past: `escrows/termsTime.ts`); then recall runs as `POST /v1/jobs/intent`
 *   does, and the best tier-1 finalists get the wave's offers. Asked again, the job already there is answered.
 * - `POST /v1/jobs/request/status` (the hirer): the job as it stands, until Base shows the award, which is written into
 *   the worker's schedule (`services/work/jobAward.ts`) and then deletes the worker's account and inbox. The hirer is
 *   answered `awarded` either way and learns nothing of the worker's schedule. While that write fails the job is still
 *   chosen here, so a later read that Base does not answer says `chosen` again, and one after the job's 24 hours says
 *   `closed`.
 * - **What these two answer** (decision 0129, after the review, 4): the job's view (`D1JobRequestStore.view`), the chosen
 *   worker by alias, tier and distance band, never an account, an inbox or the escrow. The app asks for it with
 *   `view: 1`.
 * - `POST /v1/jobs/request/award` (the hirer): the chosen worker's account and inbox for the award (`awardJobEscrow` on
 *   the phone), to a checked session of the job's own hirer, only while the job is chosen and only once Base has shown
 *   its escrow Funded and not awarded. The app asks at the Award tap.
 * - `POST /v1/work/offers`, `/offers/accept`, `/offers/decline` (the worker): the offers for the account's Work
 *   pseudonym, derived per request, polled by the phone, each by an opaque offer id (never the escrow, whose funder is
 *   the hirer's account); an accept holds the session's account and the inbox it names; a decline inside the window
 *   withdraws an accept.
 *
 * Each runs the Work gate on its keys (`jobs:` for the hirer, `work:` for the worker). No log line names an account,
 * a pseudonym, an escrow or an inbox.
 */

import { Hono } from 'hono';
import { createPublicClient, getAddress, http, keccak256, stringToHex, type Address, type Hex } from 'viem';
import { base, baseSepolia } from 'viem/chains';

import { chainRpcUrl } from '../chain/chains.js';
import { BASE_SEPOLIA_CHAIN_ID } from '../chain/deployments.js';
import type { Env } from '../env.js';
import { accountRootOf } from '../services/accountSuccession.js';
import { envNotifier, isSealedAddress } from '../services/notify.js';
import { escrowFactoryAddress } from '../services/escrows/chain.js';
import { readJobEscrow, type JobEscrow } from '../services/escrows/read.js';
import { checkTermsTime } from '../services/escrows/termsTime.js';
import type { WorkerSchedule } from '../services/schedule/store.js';
import { landAward } from '../services/work/jobAward.js';
import { checkHirerRequest, hirerQuery, type HireOutcome, type HirerRequest } from '../services/work/hire.js';
import { D1JobRequestStore, hirerTag, isAddress, isInboxId, isOfferId, jobIdOf, newOfferId, WAVE_SIZE, type HirerStatus, type NewOffer } from '../services/work/jobRequests.js';
import { parseRemoteCountries } from '../services/work/recall.js';
import { pseudonymKey, workPseudonym } from '../services/work/pseudonym.js';
import { parseTau } from '../services/work/registry.js';
import { allStores, envWorkStores, UNPROVISIONED, type WorkStores } from '../services/work/stores.js';
import { readSentenceVector } from '../services/work/clientVectors.js';
import { WorkCallsError } from '../services/work/fields.js';
import { createWorkGate, defaultWorkRouteDeps, JOBS_KEYS, WORK_KEYS, workLog, type WorkContext, type WorkRouteDeps } from './workGate.js';

export interface JobRequestRouteDeps extends WorkRouteDeps {
  /** The Work stores (default: from the env's bindings). */
  stores?(env: Env): WorkStores;
  jobs?(env: Env): D1JobRequestStore | null;
  /** The escrow on Base, checked against the factory; null where the chain cannot be read. */
  escrow?(env: Env, chainId: number, escrow: Address, termsHash: Hex): Promise<{ ok: true; escrow: JobEscrow } | { ok: false; reason: 'factory' }> | null;
  /** The worker's schedule object an award is written to, or null while unbound (default: `WORKER_SCHEDULE_DO`). */
  schedule?(env: Env, scheduleKey: string): WorkerSchedule | null;
}

const ZERO = '0x0000000000000000000000000000000000000000';

const envJobs = (env: Env) => (env.WORK_DB ? new D1JobRequestStore(env.WORK_DB, newOfferId, envNotifier(env)) : null);

/**
 * Whether an Instant wave may reach unbound workers: only with `JOBS_TEST_UNBOUND_OFFERS` exactly `"true"`, under
 * `ENVIRONMENT` `development` or `staging` (an unset or mistyped one counts as production), and on Base Sepolia.
 */
export function unboundOffersAllowed(env: Env, chainId: number): boolean {
  if (chainId !== BASE_SEPOLIA_CHAIN_ID) return false;
  if (env.ENVIRONMENT !== 'development' && env.ENVIRONMENT !== 'staging') return false;
  return env.JOBS_TEST_UNBOUND_OFFERS === 'true';
}

/** Whether the hirer's requests on a chain are answered with the view, whatever their body names. */
export const viewOnly = (chainId: number): boolean => chainId !== BASE_SEPOLIA_CHAIN_ID;

function envEscrow(env: Env, chainId: number, escrow: Address, termsHash: Hex) {
  const factory = escrowFactoryAddress(chainId);
  const rpcUrl = chainRpcUrl(env, chainId);
  if (!factory || !rpcUrl) return null;
  const client = createPublicClient({ chain: chainId === BASE_SEPOLIA_CHAIN_ID ? baseSepolia : base, transport: http(rpcUrl) });
  return readJobEscrow(client, factory, escrow, termsHash);
}

/** Cofferdam's terms of this version, Instant: the mode the first slice serves. */
function instantTerms(terms: unknown): terms is string {
  if (typeof terms !== 'string' || terms.length === 0 || terms.length > 4096) return false;
  try {
    const o = JSON.parse(terms) as Record<string, unknown>;
    return o.cofferdam === 'terms' && o.v === 1 && o.mode === 'instant';
  } catch {
    return false;
  }
}

const termsHashOf = (terms: string): Hex => keccak256(stringToHex(terms)).toLowerCase() as Hex;

/** The account's Work pseudonym, on its root (decision 0114), or null without the key. */
async function pseudonymOf(env: Env, account: string): Promise<string | null> {
  const key = pseudonymKey(env.WORK_PSEUDONYM_KEY);
  return key ? workPseudonym(key, await accountRootOf(env, account)) : null;
}

async function tagOf(env: Env, account: string): Promise<string | null> {
  const key = pseudonymKey(env.WORK_PSEUDONYM_KEY);
  return key ? hirerTag(key, await accountRootOf(env, account)) : null;
}

export function createJobRequestRoutes(deps: JobRequestRouteDeps = defaultWorkRouteDeps) {
  const hirer = new Hono<{ Bindings: Env }>();
  const worker = new Hono<{ Bindings: Env }>();
  const jobsGate = createWorkGate(deps, JOBS_KEYS);
  const workGate = createWorkGate(deps, WORK_KEYS);
  const jobsOf = (env: Env) => (deps.jobs ?? envJobs)(env);
  const escrowOf = (env: Env, chainId: number, escrow: Address, termsHash: Hex) => (deps.escrow ?? envEscrow)(env, chainId, escrow, termsHash);

  /** The hirer's answer: the view, for any body that names a `view` and on every chain that is `viewOnly`. */
  const answerJob = async (c: WorkContext, jobs: D1JobRequestStore, job: { jobId: string; tag: string; chainId: number }, status: HirerStatus | null, code: 200 | 201) => {
    // The gate has read the body already; Hono keeps it.
    const { view } = await c.req.json<{ view?: unknown }>();
    if (view === undefined && !viewOnly(job.chainId)) return c.json({ ok: true, ...status }, code);
    const shown = await jobs.view(job.jobId, job.tag, deps.now());
    return shown ? c.json({ ok: true, ...shown }, code) : c.json({ ok: false, error: 'not_found' }, 404);
  };

  hirer.post('/request', async (c) => {
    const admitted = await jobsGate.admit<{ req: HirerRequest; vector: unknown; escrow: Address; terms: string; push: string | null }>(c, (b) => {
      if (!isAddress(b.escrow) || !instantTerms(b.terms)) return c.json({ ok: false, error: 'bad_request' }, 400);
      // The hirer's sealed push address for the job's events (decision 0131): optional, never anything else.
      if (b.push != null && !isSealedAddress(b.push)) return c.json({ ok: false, error: 'bad_request', field: 'push' }, 400);
      const req = {
        sentence: b.sentence,
        lang: b.lang,
        regions: b.regions,
        ...(b.at != null ? { at: b.at } : {}),
        ...(b.today != null ? { today: b.today } : {}),
      } as HirerRequest;
      const checked = checkHirerRequest(req);
      if (!checked.ok) return c.json({ ok: false, error: checked.error, reason: checked.reason }, checked.error === 'text_refused' ? 422 : 400);
      return { req, vector: b.vector, escrow: getAddress(b.escrow), terms: b.terms, push: (b.push as string | null | undefined) ?? null };
    });
    if (admitted instanceof Response) return admitted;
    const { account, inference, store, chainId, input } = admitted;
    if (!admitted.verified) return c.json({ ok: false, error: 'attestation_required' }, 401);
    const jobs = jobsOf(c.env);
    const tag = await tagOf(c.env, account);
    if (!jobs || !tag) return c.json({ ok: false, error: !jobs ? 'work_db_unprovisioned' : 'pseudonym_key_unprovisioned' }, 503);
    const jobId = jobIdOf(chainId, input.escrow);
    const termsHash = termsHashOf(input.terms);

    // Asked again (a lost answer): the job as it stands, no model run twice. A job that closed untaken is offered again
    // (the app's Offer it again) once Base shows the escrow still Funded and not awarded, below.
    const held = await jobs.status(jobId, tag, deps.now());
    if (held && held.state !== 'closed') return answerJob(c, jobs, { jobId, tag, chainId }, held, 200);

    const read = await (async () => {
      try {
        return await escrowOf(c.env, chainId, input.escrow, termsHash);
      } catch {
        return undefined;
      }
    })();
    if (read === null) return c.json({ ok: false, error: 'chain_unsupported' }, 503);
    if (read === undefined) return c.json({ ok: false, error: 'escrow_unreadable' }, 503);
    if (!read.ok) return c.json({ ok: false, error: 'escrow_not_ours' }, 422);
    const e = read.escrow;
    if (e.termsHash !== termsHash) return c.json({ ok: false, error: 'escrow_terms' }, 422);
    if (e.funder.toLowerCase() !== account.toLowerCase()) return c.json({ ok: false, error: 'escrow_not_yours' }, 403);
    if (e.state !== 'Funded' || e.awardedWorker !== ZERO) return c.json({ ok: false, error: 'escrow_state', state: e.state }, 409);
    // The time the terms say is the time the escrow holds, the end within its check-out window, and the start still ahead:
    // nobody is offered a job whose time has gone (the hirer's Get your money back stays open until the check-in deadline).
    const time = checkTermsTime(input.terms, e, Math.floor(deps.now() / 1000));
    if (time) return c.json({ ok: false, error: time }, time === 'start_passed' ? 409 : 422);

    const stores = allStores((deps.stores ?? envWorkStores)(c.env));
    if (typeof stores === 'string') return c.json({ ok: false, error: UNPROVISIONED[stores] }, 503);
    const sentenceVector = readSentenceVector(input.vector, await inference.model('work-embed'));
    if (!sentenceVector.ok) return c.json({ ok: false, ...sentenceVector.refusal }, 400);
    const hireInput: HirerRequest = { ...input.req, ...(sentenceVector.value ? { vector: sentenceVector.value } : {}) };
    const now = () => deps.now();
    const registry = { inference, store: stores.registry, index: stores.tokenIndex, tau: parseTau(c.env.WORK_TAU_AUTO, c.env.WORK_TAU_LOW), now, log: workLog };
    const recall = {
      inference,
      index: stores.listingIndex,
      listings: stores.listings,
      remoteCountries: parseRemoteCountries(c.env.WORK_REMOTE_COUNTRIES),
      excludePseudonym: (await pseudonymOf(c.env, account)) ?? undefined,
      store: registry.store,
      now,
      log: workLog,
    };
    let outcome: HireOutcome;
    try {
      outcome = await hirerQuery({ registry, recall, now, log: workLog }, hireInput);
    } catch (err) {
      if (!(err instanceof WorkCallsError)) throw err;
      jobsGate.meter(c, store, account, err.calls);
      workLog({ event: 'jobs_request_failed', reason: 'store' });
      return c.json({ ok: false, error: 'work_store_unavailable' }, 503);
    }
    jobsGate.meter(c, store, account, outcome.calls);
    if (!outcome.ok) return c.json({ ok: false, error: outcome.error }, outcome.error === 'refused' || outcome.error === 'text_refused' ? 422 : 502);
    if (!outcome.recall.ok) return c.json({ ok: false, error: 'recall_failed' }, 502);
    // A job the plane makes Curated (a licence or a language a person must confirm) is never run as Instant, whatever
    // the terms say (work-wallet.md: "Whatever its urgency, a job is Curated whenever a requirement cannot be gated").
    if (outcome.plan.intent.mode !== 'instant') return c.json({ ok: false, error: 'not_instant' }, 422);

    // The wave: the best qualified finalists, in recall's order. Instant takes no tier 2 (rule 2) and, as work-wallet.md's
    // table says of a qualified worker, only a bound one (personhood tier 1 or more), unless a Sepolia test deployment
    // lets unbound ones in (`JOBS_TEST_UNBOUND_OFFERS`).
    const minPersonhood = unboundOffersAllowed(c.env, chainId) ? 0 : 1;
    const picked = outcome.recall.finalists.filter((f) => f.gateTier === 1 && f.personhood >= minPersonhood).slice(0, WAVE_SIZE);
    const rows = await stores.listings.get(picked.map((f) => f.listingId));
    const offers: NewOffer[] = [];
    picked.forEach((f, rank) => {
      const row = rows.get(f.listingId);
      if (row) offers.push({ listingId: f.listingId, pseudonym: row.pseudonym, rank, distance: f.distance ?? null });
    });
    // Nobody to offer it to: nothing is created, so the funded escrow may be offered again later.
    if (offers.length === 0) {
      workLog({ event: 'jobs_request', offers: 0, finalists: outcome.recall.finalists.length });
      return c.json({ ok: true, state: 'no_finalists' }, 200);
    }
    const created = await jobs.create({ jobId, chainId, escrow: input.escrow, hirerTag: tag, terms: input.terms, termsHash, push: input.push }, offers, deps.now());
    // The offered workers' phones wake (decision 0131), only from the request that made the wave.
    const woken = created ? await jobs.notifyOffers(jobId).catch(() => 0) : 0;
    workLog({ event: 'jobs_request', offers: offers.length, finalists: outcome.recall.finalists.length, woken });
    const status = await jobs.status(jobId, tag, deps.now());
    return answerJob(c, jobs, { jobId, tag, chainId }, status, 201);
  });

  hirer.post('/request/status', async (c) => {
    const admitted = await jobsGate.admitWithoutModels<{ escrow: Address }>(c, (b) =>
      isAddress(b.escrow) ? { escrow: getAddress(b.escrow) } : c.json({ ok: false, error: 'bad_request' }, 400),
    );
    if (admitted instanceof Response) return admitted;
    if (!admitted.verified) return c.json({ ok: false, error: 'attestation_required' }, 401);
    const jobs = jobsOf(c.env);
    const tag = await tagOf(c.env, admitted.account);
    if (!jobs || !tag) return c.json({ ok: false, error: !jobs ? 'work_db_unprovisioned' : 'pseudonym_key_unprovisioned' }, 503);
    const jobId = jobIdOf(admitted.chainId, admitted.input.escrow);
    const now = deps.now();
    const status = await jobs.status(jobId, tag, now);
    if (!status) return c.json({ ok: false, error: 'not_found' }, 404);
    if (status.state === 'chosen' || status.state === 'open') {
      // The escrow on Base ends the job: the award to the chosen worker, an award to anyone else, or leaving Funded.
      const job = await jobs.terms(jobId);
      const read = job ? await escrowOf(c.env, admitted.chainId, admitted.input.escrow, job.termsHash as Hex)?.catch(() => null) : null;
      if (read?.ok) {
        const e = read.escrow;
        if (status.state === 'chosen' && e.awardedWorker.toLowerCase() === status.worker.toLowerCase()) {
          // Before the close below: an award the schedule did not take leaves the job chosen for the minute job.
          const landed = await landAward(c.env, jobs, jobId, e, () => accountRootOf(c.env, admitted.account), deps.now(), deps);
          if (!landed.ok) workLog({ event: 'job_award', outcome: 'unwritten', reason: landed.reason });
          if (!landed.ok || landed.outcome !== 'closed') return c.json({ ok: true, state: 'awarded' }, 200);
          // The job closed while Base was asked: nothing was written.
          workLog({ event: 'job_award', outcome: 'closed' });
        }
        if (e.awardedWorker !== ZERO || e.state !== 'Funded') {
          // As of the read above, before Base answered: a deadline that passed meanwhile is not why the job closed.
          await jobs.close(jobId, now);
          return c.json({ ok: true, state: 'closed' }, 200);
        }
      }
    }
    return answerJob(c, jobs, { jobId, tag, chainId: admitted.chainId }, status, 200);
  });

  hirer.post('/request/award', async (c) => {
    const admitted = await jobsGate.admitWithoutModels<{ escrow: Address }>(c, (b) =>
      isAddress(b.escrow) ? { escrow: getAddress(b.escrow) } : c.json({ ok: false, error: 'bad_request' }, 400),
    );
    if (admitted instanceof Response) return admitted;
    if (!admitted.verified) return c.json({ ok: false, error: 'attestation_required' }, 401);
    const jobs = jobsOf(c.env);
    const tag = await tagOf(c.env, admitted.account);
    if (!jobs || !tag) return c.json({ ok: false, error: !jobs ? 'work_db_unprovisioned' : 'pseudonym_key_unprovisioned' }, 503);
    const jobId = jobIdOf(admitted.chainId, admitted.input.escrow);
    const status = await jobs.status(jobId, tag, deps.now());
    if (!status) return c.json({ ok: false, error: 'not_found' }, 404);
    if (status.state !== 'chosen') return c.json({ ok: false, error: 'not_chosen', state: status.state }, 409);
    // Only an escrow that Base shows under this job's terms, Funded and not awarded, still takes an award.
    const job = await jobs.terms(jobId);
    const read = await (async () => {
      try {
        return job && (await escrowOf(c.env, admitted.chainId, admitted.input.escrow, job.termsHash as Hex));
      } catch {
        return null;
      }
    })();
    if (!read?.ok || read.escrow.termsHash.toLowerCase() !== job?.termsHash) return c.json({ ok: false, error: 'escrow_unreadable' }, 503);
    if (read.escrow.awardedWorker !== ZERO || read.escrow.state !== 'Funded') return c.json({ ok: false, error: 'not_chosen' }, 409);
    // Base took its time: the same choice must still stand, for the same hirer and before the same deadline.
    const still = await jobs.status(jobId, tag, deps.now());
    if (still?.state !== 'chosen' || still.worker !== status.worker || still.inbox !== status.inbox || still.awardBy !== status.awardBy) {
      return c.json({ ok: false, error: 'not_chosen' }, 409);
    }
    // That read took its time too, and nothing is given at or past the deadline.
    if (deps.now() >= still.awardBy) return c.json({ ok: false, error: 'not_chosen' }, 409);
    // Never into a log line.
    const { worker, inbox, awardBy } = still;
    return c.json({ ok: true, worker, inbox, awardBy }, 200, { 'cache-control': 'no-store' });
  });

  /** The worker's routes: the session's account, its pseudonym derived here, never kept beside it. */
  const workerContext = async (env: Env, account: string) => {
    const jobs = jobsOf(env);
    const pseudonym = await pseudonymOf(env, account);
    return { jobs, pseudonym };
  };

  worker.post('/offers', async (c) => {
    const admitted = await workGate.admitWithoutModels<null>(c, () => null);
    if (admitted instanceof Response) return admitted;
    if (!admitted.verified) return c.json({ ok: false, error: 'attestation_required' }, 401);
    const { jobs, pseudonym } = await workerContext(c.env, admitted.account);
    if (!jobs || !pseudonym) return c.json({ ok: false, error: !jobs ? 'work_db_unprovisioned' : 'pseudonym_key_unprovisioned' }, 503);
    const offers = await jobs.offersFor([pseudonym], deps.now());
    return c.json({ ok: true, offers }, 200, { 'cache-control': 'no-store' });
  });

  worker.post('/offers/accept', async (c) => {
    const admitted = await workGate.admitWithoutModels<{ offerId: string; termsHash: Hex; inbox: string }>(c, (b) =>
      isOfferId(b.offerId) && typeof b.termsHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(b.termsHash) && isInboxId(b.inbox)
        ? { offerId: b.offerId, termsHash: b.termsHash.toLowerCase() as Hex, inbox: b.inbox }
        : c.json({ ok: false, error: 'bad_request' }, 400),
    );
    if (admitted instanceof Response) return admitted;
    if (!admitted.verified) return c.json({ ok: false, error: 'attestation_required' }, 401);
    const { jobs, pseudonym } = await workerContext(c.env, admitted.account);
    if (!jobs || !pseudonym) return c.json({ ok: false, error: !jobs ? 'work_db_unprovisioned' : 'pseudonym_key_unprovisioned' }, 503);
    const { offerId, termsHash, inbox } = admitted.input;
    const outcome = await jobs.accept(offerId, [pseudonym], termsHash, admitted.account, inbox, deps.now());
    workLog({ event: 'work_offer_accept', outcome });
    if (outcome === 'accepted' || outcome === 'already') return c.json({ ok: true, state: 'accepted' }, 200);
    return c.json({ ok: false, error: outcome === 'closed' ? 'offer_closed' : 'not_offered' }, outcome === 'closed' ? 409 : 404);
  });

  worker.post('/offers/decline', async (c) => {
    const admitted = await workGate.admitWithoutModels<{ offerId: string }>(c, (b) =>
      isOfferId(b.offerId) ? { offerId: b.offerId } : c.json({ ok: false, error: 'bad_request' }, 400),
    );
    if (admitted instanceof Response) return admitted;
    if (!admitted.verified) return c.json({ ok: false, error: 'attestation_required' }, 401);
    const { jobs, pseudonym } = await workerContext(c.env, admitted.account);
    if (!jobs || !pseudonym) return c.json({ ok: false, error: !jobs ? 'work_db_unprovisioned' : 'pseudonym_key_unprovisioned' }, 503);
    const done = await jobs.decline(admitted.input.offerId, [pseudonym], deps.now());
    workLog({ event: 'work_offer_decline', outcome: done ? 'declined' : 'none' });
    return c.json({ ok: true, declined: done }, 200);
  });

  return { hirer, worker };
}

const routes = createJobRequestRoutes();
export const jobRequestRoutes = routes.hirer;
export const offerRoutes = routes.worker;
