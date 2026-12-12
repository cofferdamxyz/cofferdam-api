// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * /v1/work/listing — Looking for work, on and off, per Work Profile (S4;
 * workspace `docs/product/work-wallet.md`, Listing lifecycle; decisions 0019
 * and 0060).
 *
 *   PUT    /v1/work/listing  { account, profileId, region, scope, tier, lang, titles, skills, certificates, languages, cells?, radiusKm?, vector, claims? }
 *                            → { ok, listingId, profileId, namespace, tier, tokens, unsnapped }
 *   DELETE /v1/work/listing  { account, profileId }  → { ok, listingId, profileId }
 *   POST   /v1/work/listing/personhood  { account }  → { ok, personhood, listings, vectors, pending }
 *
 *   Authorization: DPoP csa1:… + DPoP: <proof>   (a fast or slow session, decision 0055)
 *   (or Authorization: Bearer csa1:…, a v1 token, while CSA1_V1_ACCEPTED allows it)
 *
 * A PUT's body is the storefront `ListingDraft` of `services/work/listings.ts`
 * without the pseudonym: what the worker approved of the Cofferdam CV for that
 * profile, a coarse region (`us-tx`, `br-sp`, `mx`), the scope and the
 * personhood tier. The plane derives the account's Work pseudonym itself
 * (`services/work/pseudonym.ts`, under `WORK_PSEUDONYM_KEY`), so a caller can
 * neither choose one nor reach another account's listings, and the account is
 * never stored beside a listing, logged with one or answered with one. Turning
 * a profile on publishes (or republishes) its listing into `jobs-listings-v2`
 * in the namespace of its region and scope, with its exact tokens in D1;
 * turning it off deletes both. An account holds at most three profiles' listings
 * (decision 0060): a fourth answers `409 profile_limit` before any model runs.
 *
 * PUT runs the Work gate in full (`routes/workGate.ts`: the global brake, the
 * strict gateway, the draft check, the per-IP ceiling, the chat's gate, the
 * per-account bucket and the caps), then needs the stores (`503
 * work_db_unprovisioned`, `token_registry_unprovisioned`,
 * `jobs_listings_unprovisioned`) and the key (`503 pseudonym_key_unprovisioned`).
 * DELETE runs no model, so it skips the strict gateway and the caps, and it
 * counts on rate-limit keys of its own (`work-off:`): no budget and no other
 * Work traffic keeps a worker from taking a listing down.
 *
 * The tier is the phone's claim, and the plane publishes no more of it than
 * it can read: 1 or 2 needs `isAccountBound` on the identity registry of the
 * session's chain (`readAccountBound`; Base Sepolia's `NullifierRegistry`), and 2
 * (bound, with verified experience) needs attestation records the plane does
 * not hold yet. So a bound account publishes at most 1 and an unbound one 0,
 * and the answer names the tier published; Base unreadable is `503
 * binding_check_unavailable`, never a guess. The read is already per chain:
 * the identity registry of the chain the session names (`readAccountBound`,
 * api aa2f1f6, workspace decision 0080).
 *
 * The personhood refresh (P3, "the tier refresh on bind"): a listing's
 * personhood is read when it publishes, so a bind, a re-bind to another
 * account or a relink after it would leave it stale. The phone calls
 * `POST /v1/work/listing/personhood` once its bind's (or re-bind's) receipt is
 * in, and the plane reads the binding again and sets every listing the
 * account holds to what it can stand behind, 1 when bound and 0 when not,
 * record then vector (`refreshPersonhood`; `pending` counts vectors not yet
 * readable as the record's last publish, and the phone asks again). It runs
 * no model, so it skips the strict gateway and the caps, on the Work keys. A
 * Verified-only search decides on the record (`recall.ts`), so an account
 * that calls it after losing its binding drops out of those searches with the
 * record's write.
 *
 * KNOWN GAP: a re-bind that moves a passport to a new account is usually a
 * recovery, and the old account's keys are gone, so nobody calls this route
 * for it: its listings keep personhood 1 until they are taken down. The plane
 * can derive the old account's pseudonym itself, so the fix is the cron
 * reading the identity registry's re-bind and relink events and setting that
 * pseudonym's listings to 0; not built (it waits on the registry's event
 * shapes per generation, decision 0080).
 */

import { accountRootOf } from '../services/accountSuccession.js';
import { Hono } from 'hono';
import type { Address } from 'viem';

import { chainContext } from '../chain/chains.js';
import type { Env } from '../env.js';
import { readListingVectors } from '../services/work/clientVectors.js';
import { WorkCallsError } from '../services/work/fields.js';
import {
  checkDraft,
  publishListing,
  refreshPersonhood,
  unpublishListing,
  type DraftRefusal,
  type ListingDraft,
  type PublishOutcome,
} from '../services/work/listings.js';
import { isSealedAddress } from '../services/notify.js';
import { pseudonymKey, workPseudonym } from '../services/work/pseudonym.js';
import { parseTau } from '../services/work/registry.js';
import { allStores, envWorkStores, listingStores, UNPROVISIONED, type WorkStores } from '../services/work/stores.js';
import { createWorkGate, defaultWorkRouteDeps, WORK_KEYS, WORK_OFF_KEYS, workLog, type WorkRouteDeps } from './workGate.js';

export interface ListingRouteDeps extends WorkRouteDeps {
  /** The Work stores (default: from the env's bindings). */
  stores?(env: Env): WorkStores;
  /** `isAccountBound(account)` on the session's chain's identity registry; throws when it cannot be read. */
  accountBound?(env: Env, account: Address, chainId: number): Promise<boolean>;
}

const IS_ACCOUNT_BOUND_ABI = [
  {
    type: 'function',
    name: 'isAccountBound',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ type: 'bool' }],
  },
] as const;

/**
 * The binding on the chain the session names (workspace decision 0080): that
 * chain's `CofferdamIdentityRegistry`, else its `NullifierRegistry` (Base
 * Sepolia's Self registry, as before), both with `isAccountBound`. A chain
 * that is off or has neither throws, so the listing answers
 * `binding_check_unavailable`, never a guess.
 */
export async function readAccountBound(env: Env, account: Address, chainId: number): Promise<boolean> {
  const chain = chainContext(env, chainId);
  const registry = chain?.deployments.CofferdamIdentityRegistry ?? chain?.deployments.NullifierRegistry;
  if (!chain || !registry) throw new Error(`no identity registry on chain ${chainId}`);
  return chain.client.readContract({
    address: registry.address,
    abi: IS_ACCOUNT_BOUND_ABI,
    functionName: 'isAccountBound',
    args: [account],
  });
}

/** A Work Profile's id (decision 0060), as `checkDraft` takes it. */
const PROFILE_ID = /^[a-z0-9-]{1,32}$/;

/** The tier the plane can stand behind: 1 for a claim on a bound account, else 0 (tier 2 waits on attestation records). */
export function publishedTier(claimed: number, bound: boolean): 0 | 1 {
  return claimed > 0 && bound ? 1 : 0;
}

type DraftBody = Omit<ListingDraft, 'pseudonym'>;

/** The draft and, as sent, the client's vectors for it (`clientVectors.ts`), checked once the pinned model is known. */
interface ListingBody {
  draft: DraftBody;
  vector: unknown;
  claims: unknown;
}

/**
 * The draft as the body sends it, checked as `publishListing` will check it.
 * Only the draft's own fields are read, so a body that names a pseudonym
 * changes nothing; `checkDraft` gets a stand-in, since the real one is
 * derived after the gate.
 */
function readDraft(b: Record<string, unknown>): DraftBody | DraftRefusal {
  const { profileId, region, scope, tier, lang, titles, skills, certificates, languages, cells, radiusKm } = b;
  if (
    typeof profileId !== 'string' ||
    typeof region !== 'string' ||
    typeof scope !== 'string' ||
    typeof tier !== 'number' ||
    typeof lang !== 'string' ||
    ![titles, skills, certificates, languages].every((list) => Array.isArray(list))
  ) {
    return 'bad_shape';
  }
  const draft = {
    profileId,
    region,
    scope,
    tier,
    lang,
    titles,
    skills,
    certificates,
    languages,
    ...(cells != null ? { cells } : {}),
    ...(radiusKm != null ? { radiusKm } : {}),
  } as DraftBody;
  return checkDraft({ ...draft, pseudonym: 'P' }) ?? draft;
}

/** A store or index failure, as a log reason: the error's name, never a value. */
function failureOf(err: unknown): string {
  const cause = err instanceof WorkCallsError ? err.cause : err;
  return cause instanceof Error ? cause.name : 'error';
}

export function createWorkListingRoutes(deps: ListingRouteDeps = defaultWorkRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();
  const gate = createWorkGate(deps, WORK_KEYS);
  const offGate = createWorkGate(deps, WORK_OFF_KEYS);
  const storesOf = (env: Env) => (deps.stores ?? envWorkStores)(env);

  routes.put('/listing', async (c) => {
    const admitted = await gate.admit<ListingBody>(c, (b) => {
      const draft = readDraft(b);
      if (typeof draft !== 'string') return { draft, vector: b.vector, claims: b.claims };
      workLog({ event: 'work_listing_refused', reason: draft });
      return c.json({ ok: false, error: 'draft_refused', reason: draft }, 422);
    });
    if (admitted instanceof Response) return admitted;
    const { account, inference, store } = admitted;
    const input = admitted.input.draft;
    const stores = allStores(storesOf(c.env));
    if (typeof stores === 'string') return c.json({ ok: false, error: UNPROVISIONED[stores] }, 503);
    const key = pseudonymKey(c.env.WORK_PSEUDONYM_KEY);
    if (!key) return c.json({ ok: false, error: 'pseudonym_key_unprovisioned' }, 503);
    // The client's vectors, before anything runs: only the pinned generation's model, and required where the plane cannot embed.
    const client = readListingVectors(admitted.input, input, await inference.model('work-embed'));
    if (!client.ok) {
      workLog({ event: 'work_listing_refused', reason: client.refusal.error });
      return c.json({ ok: false, ...client.refusal }, 400);
    }

    let tier: 0 | 1 = 0;
    if (input.tier > 0) {
      try {
        tier = publishedTier(input.tier, await (deps.accountBound ?? readAccountBound)(c.env, account, admitted.chainId));
      } catch (err) {
        workLog({ event: 'work_listing_binding_unreadable', reason: failureOf(err) });
        return c.json({ ok: false, error: 'binding_check_unavailable', message: 'the personhood binding could not be read on Base; retry shortly' }, 503);
      }
    }

    const t0 = deps.now();
    const now = () => deps.now();
    const registry = {
      inference,
      store: stores.registry,
      index: stores.tokenIndex,
      tau: parseTau(c.env.WORK_TAU_AUTO, c.env.WORK_TAU_LOW),
      // The English pivot in the band (workspace decision 0018, amendment proposed 2026-10-30): off until the founder rules.
      pivotBand: c.env.WORK_PIVOT_BAND === '1',
      now,
      log: workLog,
    };
    const draft: ListingDraft = { ...input, tier, pseudonym: await workPseudonym(key, await accountRootOf(c.env, account)) };
    let outcome: PublishOutcome;
    try {
      outcome = await publishListing({ inference, registry, listings: stores.listings, index: stores.listingIndex, now, log: workLog }, draft, client.value);
    } catch (err) {
      if (!(err instanceof WorkCallsError)) throw err;
      gate.meter(c, store, account, err.calls);
      workLog({ event: 'work_listing_failed', on: true, reason: failureOf(err), calls: err.calls.length });
      return c.json({ ok: false, error: 'work_store_unavailable' }, 503);
    }
    gate.meter(c, store, account, outcome.calls);
    if (!outcome.ok) {
      workLog({ event: 'work_listing_failed', on: true, reason: outcome.error, calls: outcome.calls.length });
      switch (outcome.error) {
        case 'draft_refused':
          return c.json({ ok: false, error: 'draft_refused', reason: outcome.reason }, 422);
        case 'profile_limit':
          return c.json({ ok: false, error: 'profile_limit', limit: outcome.limit }, 409);
        case 'embedding_failed':
          return c.json({ ok: false, error: 'embedding_failed' }, 502);
      }
    }
    workLog({ event: 'work_listing', on: true, scope: draft.scope, tier, tokens: outcome.tokens.length, unsnapped: outcome.unsnapped, calls: outcome.calls.length, ms: deps.now() - t0 });
    // The radius as stored, so a phone records what the plane holds: a plane before rule 8's amendment answers none, and the
    // phone publishes again once one that stores it is up.
    return c.json({
      ok: true,
      listingId: outcome.listingId,
      profileId: draft.profileId,
      namespace: outcome.namespace,
      tier,
      tokens: outcome.tokens,
      unsnapped: outcome.unsnapped,
      ...(outcome.radius !== undefined ? { radius: outcome.radius } : {}),
    });
  });

  routes.post('/listing/personhood', async (c) => {
    const admitted = await gate.admitWithoutModels<null>(c, () => null);
    if (admitted instanceof Response) return admitted;
    const { account } = admitted;
    const stores = listingStores(storesOf(c.env));
    if (typeof stores === 'string') return c.json({ ok: false, error: UNPROVISIONED[stores] }, 503);
    const key = pseudonymKey(c.env.WORK_PSEUDONYM_KEY);
    if (!key) return c.json({ ok: false, error: 'pseudonym_key_unprovisioned' }, 503);
    let bound: boolean;
    try {
      bound = await (deps.accountBound ?? readAccountBound)(c.env, account, admitted.chainId);
    } catch (err) {
      workLog({ event: 'work_listing_binding_unreadable', reason: failureOf(err) });
      return c.json({ ok: false, error: 'binding_check_unavailable', message: 'the personhood binding could not be read on Base; retry shortly' }, 503);
    }
    // ASSUMPTION(P3, tier refresh): the refresh stands for the phone's claim of personhood 1 on every listing,
    // so a bound account's listings publish 1 and an unbound one's 0, as a publish with that claim would
    // (`publishedTier`). The app claims personhood for every Work Profile of a bound account and has no per-profile
    // opt-out; if one is ever added (an unmarked profile, decision 0060 (5)), the record must keep the claim and
    // this refresh only lower it or raise a claimed listing.
    const personhood = publishedTier(1, bound);
    try {
      const done = await refreshPersonhood({ listings: stores.listings, index: stores.listingIndex }, await workPseudonym(key, await accountRootOf(c.env, account)), personhood, deps.now());
      workLog({ event: 'work_listing_personhood', personhood, listings: done.listings, vectors: done.vectors, pending: done.pending });
      return c.json({ ok: true, personhood, ...done });
    } catch (err) {
      workLog({ event: 'work_listing_personhood_failed', reason: failureOf(err) });
      return c.json({ ok: false, error: 'work_store_unavailable' }, 503);
    }
  });

  // The worker's sealed push address for job offers (workspace decision 0131): set on every listing of the account's
  // pseudonym, or cleared with null. It goes with each listing (Looking for work off); a listing published after this
  // has none until the phone sends it again. No model, on the off keys: clearing it is never starved by other traffic.
  routes.post('/listing/push', async (c) => {
    const admitted = await offGate.admitWithoutModels<{ push: string | null }>(c, (b) => {
      if (b.push === null || isSealedAddress(b.push)) return { push: b.push as string | null };
      return c.json({ ok: false, error: 'bad_request', field: 'push' }, 400);
    });
    if (admitted instanceof Response) return admitted;
    const stores = listingStores(storesOf(c.env));
    if (typeof stores === 'string') return c.json({ ok: false, error: UNPROVISIONED[stores] }, 503);
    const key = pseudonymKey(c.env.WORK_PSEUDONYM_KEY);
    if (!key) return c.json({ ok: false, error: 'pseudonym_key_unprovisioned' }, 503);
    try {
      const listings = await stores.listings.setPush(await workPseudonym(key, await accountRootOf(c.env, admitted.account)), admitted.input.push);
      workLog({ event: 'work_listing_push', on: admitted.input.push !== null, listings });
      return c.json({ ok: true, listings });
    } catch (err) {
      workLog({ event: 'work_listing_push_failed', reason: failureOf(err) });
      return c.json({ ok: false, error: 'work_store_unavailable' }, 503);
    }
  });

  routes.delete('/listing', async (c) => {
    const admitted = await offGate.admitWithoutModels<string>(c, (b) => {
      if (typeof b.profileId === 'string' && PROFILE_ID.test(b.profileId)) return b.profileId;
      return c.json({ ok: false, error: 'bad_request', message: 'profileId must be 1 to 32 characters of a-z, 0-9 and -' }, 400);
    });
    if (admitted instanceof Response) return admitted;
    const { account, input: profileId } = admitted;
    const stores = listingStores(storesOf(c.env));
    if (typeof stores === 'string') return c.json({ ok: false, error: UNPROVISIONED[stores] }, 503);
    const key = pseudonymKey(c.env.WORK_PSEUDONYM_KEY);
    if (!key) return c.json({ ok: false, error: 'pseudonym_key_unprovisioned' }, 503);
    let listingId: string;
    try {
      listingId = await unpublishListing({ listings: stores.listings, index: stores.listingIndex }, await workPseudonym(key, await accountRootOf(c.env, account)), profileId);
    } catch (err) {
      workLog({ event: 'work_listing_failed', on: false, reason: failureOf(err) });
      return c.json({ ok: false, error: 'work_store_unavailable' }, 503);
    }
    workLog({ event: 'work_listing', on: false });
    return c.json({ ok: true, listingId, profileId });
  });

  return routes;
}

export const workListingRoutes = createWorkListingRoutes();
