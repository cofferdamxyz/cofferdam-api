// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The provider-neutral KYC core (workspace decision 0103, rules 2 and 9;
 * Proposed). `engine.ts` serializes it per identity inside `KycDO`, and
 * `routes/kyc.ts` is its surface, off unless `KYC_ENABLED` is `"true"`.
 *
 * - **The router** picks the adapter from the tax id's country and the
 *   subject (`kycRouter`).
 * - **The flow** (`startKyc`, `submitKyc`, `refreshKyc`, `resetKyc`) opens a
 *   profile at the provider, relays an API-capture adapter's form in memory,
 *   and keeps the record of rule 2 under the identity's keyed hash.
 * - **Webhooks** (`handleKycWebhook`) are hints: a verified delivery makes
 *   the core read the profile again, so a repeat, a replay inside the
 *   signature's window or an out-of-order delivery changes nothing wrong.
 * - **The checkpoints** (`checkFunding`, `checkAward`) read the status from
 *   the provider at that moment and pass only `approved`. Anything else,
 *   including a provider that does not answer, fails closed.
 * - **`blocked` is final.** The store never moves a row out of it; no
 *   start, submit or deletion at the provider lifts it, and a blocked
 *   identity's uniqueness tag stays.
 * - **The uniqueness tag** of 0103 question 16 (`uniquenessOf`) is off
 *   unless `KYC_UNIQUENESS_ENABLED` is exactly `"true"`, and then needs the
 *   secret `KYC_UNIQUENESS_KEY`. Until the founder rules, nothing of a tax id
 *   is computed or kept.
 */

import type { KycStore } from './store.js';
import { isIdentityKey } from './store.js';
import {
  KycInputError,
  type KycAdapter,
  type KycAdapterId,
  type KycNext,
  type KycRecord,
  type KycRequestContext,
  type KycSubmitHooks,
  type KycSubject,
  type KycView,
  type KycWebhookRequest,
} from './types.js';

// ── Router ───────────────────────────────────────────────────────────────────

export interface KycRouter {
  /** The first adapter that covers the subject and country, or null: escrows there wait (0103 question 1). */
  adapterFor(subject: KycSubject, taxIdCountry: string): KycAdapter | null;
  byId(id: KycAdapterId): KycAdapter | null;
}

const COUNTRY = /^[A-Z]{2}$/;

/** ISO 3166-1 alpha-2 in upper case, or null. */
export function normalizeCountry(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const c = value.trim().toUpperCase();
  return COUNTRY.test(c) ? c : null;
}

/** Adapters in order of preference; the first that covers a country wins. */
export function kycRouter(adapters: readonly KycAdapter[]): KycRouter {
  const ids = new Set<string>();
  for (const a of adapters) {
    if (ids.has(a.id)) throw new Error(`kyc: adapter ${a.id} listed twice`);
    ids.add(a.id);
  }
  return {
    adapterFor(subject, taxIdCountry) {
      const country = normalizeCountry(taxIdCountry);
      if (!country) return null;
      return adapters.find((a) => a.subject === subject && a.covers(country)) ?? null;
    },
    byId(id) {
      return adapters.find((a) => a.id === id) ?? null;
    },
  };
}

// ── Uniqueness (0103 question 16, behind its flag) ──────────────────────────

export interface Uniqueness {
  /** Lower-case hex HMAC-SHA-256 of the country and the normalized tax id. */
  tag(taxIdCountry: string, taxId: string): Promise<string>;
}

/** The flag is on but the key is missing or short: the caller answers 503 rather than check nothing. */
export class KycConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KycConfigError';
  }
}

const UNIQUENESS_DOMAIN = 'cofferdam-kyc-tax-id-v1';
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * The uniqueness tagger, or null while the flag is off (the default until the
 * founder rules on 0103 question 16). Throws `KycConfigError` when the flag is
 * on and `KYC_UNIQUENESS_KEY` is under 32 characters.
 */
export async function uniquenessOf(env: { KYC_UNIQUENESS_ENABLED?: string; KYC_UNIQUENESS_KEY?: string }): Promise<Uniqueness | null> {
  if (env.KYC_UNIQUENESS_ENABLED !== 'true') return null;
  const secret = env.KYC_UNIQUENESS_KEY?.trim();
  if (!secret || secret.length < 32) throw new KycConfigError('KYC_UNIQUENESS_ENABLED is on without a KYC_UNIQUENESS_KEY of at least 32 characters');
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return {
    async tag(taxIdCountry, taxId) {
      return hex(await crypto.subtle.sign('HMAC', key, enc.encode(`${UNIQUENESS_DOMAIN}\u0000${taxIdCountry}\u0000${taxId}`)));
    },
  };
}

// ── The flow ─────────────────────────────────────────────────────────────────

export interface KycDeps {
  store: KycStore;
  router: KycRouter;
  /** From `uniquenessOf`; null or absent while the flag is off. */
  uniqueness?: Uniqueness | null;
  /** Milliseconds; the tests pin it. */
  now?: () => number;
}

/** What the caller answers the app: the record (never more than rule 2's fields) and what to do next. */
export interface KycOutcome {
  record: KycRecord;
  next: KycNext;
}

const NONE: KycNext = { kind: 'none' };

function checkIdentity(identity: string): void {
  if (!isIdentityKey(identity)) throw new KycInputError('bad_identity');
}

async function save(deps: KycDeps, identity: string, adapter: KycAdapterId, taxIdCountry: string, view: KycView): Promise<KycOutcome> {
  const record = await deps.store.put(identity, {
    adapter,
    profileId: view.profileId,
    status: view.status,
    taxIdCountry,
    updatedAt: (deps.now ?? Date.now)(),
  });
  // A blocked row stays blocked: the stored record, not the view, decides what the app sees.
  return { record, next: record.status === 'blocked' || record.profileId !== view.profileId ? NONE : view.next };
}

/**
 * The record read again from its provider before anything is deleted, so a
 * block the provider set since the last read sticks rather than being
 * escaped by a delete. Throws when the provider cannot be read: nothing is
 * deleted on an unknown status. Null when the provider no longer has it.
 */
async function freshBeforeDelete(deps: KycDeps, identity: string, current: KycRecord): Promise<KycRecord> {
  const adapter = deps.router.byId(current.adapter);
  if (!adapter) throw new KycInputError('unknown_adapter');
  const view = await adapter.status(current.profileId);
  if (!view) return current;
  return (await save(deps, identity, current.adapter, current.taxIdCountry, view)).record;
}

/** Question 16's claim, for an adapter whose provider does not deduplicate; nothing while the flag is off. */
function hooksOf(deps: KycDeps, adapter: KycAdapter, identity: string, taxIdCountry: string): KycSubmitHooks {
  const uniqueness = adapter.dedupesTaxId ? null : (deps.uniqueness ?? null);
  if (!uniqueness) return {};
  return {
    beforeSend: async (taxId) => {
      if (taxId === null) return;
      if (!(await deps.store.claimTag(identity, await uniqueness.tag(taxIdCountry, taxId)))) throw new KycInputError('tax_id_in_use');
    },
  };
}

export interface StartInput {
  subject: KycSubject;
  taxIdCountry: string;
  /** For an adapter whose provider needs something of the person to start; validated, sent and dropped there. */
  input?: unknown;
}

/**
 * A UUID v4 from the adapter, the country, the identity's keyed hash, n and
 * the request's body: a start whose answer was lost, the object's memory with it, is the same
 * request to the provider when it is tried again, and nothing is stored for
 * it. The provider sees a hash of a keyed hash.
 */
async function startKey(adapter: KycAdapterId, country: string, identity: string, n: number, body: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`cofferdam-kyc-start-v1\u0000${adapter}\u0000${country}\u0000${identity}\u0000${n}\u0000${body}`)));
  d[6] = (d[6]! & 0x0f) | 0x40;
  d[8] = (d[8]! & 0x3f) | 0x80;
  const h = hex(d.slice(0, 16).buffer);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Opens, or picks up, the identity's KYC with the adapter for its tax id's
 * country. A blocked identity gets its record back and no call is made. An
 * approved identity cannot move to another country's adapter
 * (`already_verified`); a pending or retry profile at another adapter is
 * replaced and, where the adapter can, deleted at its provider.
 */
export async function startKyc(deps: KycDeps, identity: string, input: StartInput, ctx: KycRequestContext): Promise<KycOutcome> {
  checkIdentity(identity);
  const country = normalizeCountry(input.taxIdCountry);
  if (!country) throw new KycInputError('bad_country');
  if (input.subject !== 'individual' && input.subject !== 'company') throw new KycInputError('bad_subject');
  const adapter = deps.router.adapterFor(input.subject, country);
  if (!adapter) throw new KycInputError('no_provider');

  const current = await deps.store.get(identity);
  if (current?.status === 'blocked') return { record: current, next: NONE };
  if (current && current.adapter === adapter.id && current.taxIdCountry === country) {
    const view = await adapter.status(current.profileId);
    if (view) {
      // What the person sent would go nowhere: a mistake in it is corrected by forgetting and starting again.
      if (input.input !== undefined && view.status !== 'approved' && view.status !== 'blocked') throw new KycInputError('already_started');
      return save(deps, identity, adapter.id, country, view);
    }
    // Gone at the provider: a new profile follows.
  } else if (current) {
    if (current.status === 'approved') throw new KycInputError('already_verified');
    const fresh = await freshBeforeDelete(deps, identity, current);
    if (fresh.status === 'blocked') return { record: fresh, next: NONE };
    if (fresh.status === 'approved') throw new KycInputError('already_verified');
    const old = deps.router.byId(current.adapter);
    // Best effort: the abandoned profile holds the person's data at its provider.
    await old?.remove?.(current.profileId).catch(() => undefined);
  }
  const view = await adapter.start({ taxIdCountry: country, input: input.input, idempotencyKey: (n, body) => startKey(adapter.id, country, identity, n, body) }, ctx, hooksOf(deps, adapter, identity, country));
  // A provider that reuses a profile by tax id answers the one another identity holds: refused, and left alone.
  const holder = await deps.store.identityOf(adapter.id, view.profileId);
  if (holder && holder !== identity) throw new KycInputError('tax_id_in_use');
  return save(deps, identity, adapter.id, country, view);
}

/**
 * Relays the person's form to an API-capture adapter (0103 question 15).
 * Refused when nothing was started (`not_started`), when the identity is
 * already approved (`already_verified`: a change to a name or a tax id would
 * void what the provider certified) or when the adapter has no form
 * (`not_supported`). With the uniqueness flag on and an adapter whose provider
 * does not deduplicate, the tax id's tag is claimed after validation and
 * before anything is sent (`tax_id_in_use` when another identity holds it).
 */
export async function submitKyc(deps: KycDeps, identity: string, input: unknown, ctx: KycRequestContext): Promise<KycOutcome> {
  checkIdentity(identity);
  const current = await deps.store.get(identity);
  if (!current) throw new KycInputError('not_started');
  if (current.status === 'blocked') return { record: current, next: NONE };
  if (current.status === 'approved') throw new KycInputError('already_verified');
  const adapter = deps.router.byId(current.adapter);
  if (!adapter?.submit) throw new KycInputError('not_supported');

  const view = await adapter.submit(current.profileId, input, ctx, hooksOf(deps, adapter, identity, current.taxIdCountry));
  return save(deps, identity, current.adapter, current.taxIdCountry, view);
}

/** The identity's status read again from its provider; null when there is no record or the provider no longer has the profile (the record then goes, unless blocked). */
export async function refreshKyc(deps: KycDeps, identity: string): Promise<KycOutcome | null> {
  checkIdentity(identity);
  const current = await deps.store.get(identity);
  if (!current) return null;
  if (current.status === 'blocked') return { record: current, next: NONE };
  const adapter = deps.router.byId(current.adapter);
  if (!adapter) throw new KycInputError('unknown_adapter');
  const view = await adapter.status(current.profileId);
  if (!view) {
    await deps.store.remove(identity);
    return null;
  }
  return save(deps, identity, current.adapter, current.taxIdCountry, view);
}

/** What the person does to try again after `retry` (a hosted adapter's new page, or the form's rejected fields). Never lifts `blocked`. */
export async function resetKyc(deps: KycDeps, identity: string, ctx: KycRequestContext): Promise<KycOutcome | null> {
  checkIdentity(identity);
  const current = await deps.store.get(identity);
  if (!current) return null;
  if (current.status === 'blocked' || current.status === 'approved') return { record: current, next: NONE };
  const adapter = deps.router.byId(current.adapter);
  if (!adapter) throw new KycInputError('unknown_adapter');
  const view = await adapter.reset(current.profileId, ctx);
  if (!view) {
    await deps.store.remove(identity);
    return null;
  }
  return save(deps, identity, current.adapter, current.taxIdCountry, view);
}

/**
 * Deletes the identity's KYC: the profile at its provider, where the adapter
 * can, then the record. A blocked identity keeps its record and tag (rule 9),
 * so deleting an account never lifts a block: the provider is read first,
 * and a block it set since the last read is stored and kept. A provider that
 * cannot be read stops the deletion (it throws). Returns whether anything went.
 */
export async function forgetKyc(deps: KycDeps, identity: string): Promise<boolean> {
  checkIdentity(identity);
  const current = await deps.store.get(identity);
  // A start that failed after claiming its tax id left a tag and no record: the tag goes.
  if (!current) return deps.store.remove(identity);
  if (current.status === 'blocked') return false;
  const fresh = await freshBeforeDelete(deps, identity, current);
  if (fresh.status === 'blocked') return false;
  await deps.router.byId(current.adapter)?.remove?.(current.profileId);
  return deps.store.remove(identity);
}

export type KycWebhookResult =
  | { ok: false; reason: 'unknown_adapter' | 'signature' }
  /** `applied` false: a profile no identity holds (a deleted one, or another environment's), or a blocked one. */
  | { ok: true; applied: boolean; event: string };

/**
 * A verified delivery's effect: the profile is read again from its provider
 * and stored. False when no identity holds it or it is blocked. A provider
 * read that throws propagates.
 */
export async function applyKycHint(deps: KycDeps, adapterId: KycAdapterId, profileId: string): Promise<boolean> {
  const adapter = deps.router.byId(adapterId);
  if (!adapter) throw new KycInputError('unknown_adapter');
  const identity = await deps.store.identityOf(adapterId, profileId);
  if (!identity) return false;
  const current = await deps.store.get(identity);
  if (!current || current.profileId !== profileId || current.status === 'blocked') return false;
  const view = await adapter.status(profileId);
  if (!view) await deps.store.remove(identity);
  else await save(deps, identity, adapterId, current.taxIdCountry, view);
  return true;
}

/**
 * One provider webhook: the signature over the raw body first, then
 * `applyKycHint`. The route verifies in the Worker and applies in the Durable
 * Object, so an unsigned delivery never reaches the object; this is both in
 * one, for the tests and for an adapter run outside it.
 */
export async function handleKycWebhook(deps: KycDeps, adapterId: KycAdapterId, req: KycWebhookRequest): Promise<KycWebhookResult> {
  const adapter = deps.router.byId(adapterId);
  if (!adapter) return { ok: false, reason: 'unknown_adapter' };
  const hint = await adapter.verifyWebhook(req);
  if (!hint) return { ok: false, reason: 'signature' };
  return { ok: true, applied: await applyKycHint(deps, adapterId, hint.profileId), event: hint.event };
}

// ── Checkpoints (rule 2) ─────────────────────────────────────────────────────

export type CheckpointRefusal = 'none' | 'pending' | 'retry' | 'blocked' | 'unavailable';

export type CheckpointResult =
  | { ok: true; record: KycRecord }
  /** Never a provider's reason: `blocked` is shown to the person only as a generic refusal (rule 9). */
  | { ok: false; reason: CheckpointRefusal };

async function checkpoint(deps: KycDeps, identity: string): Promise<CheckpointResult> {
  if (!isIdentityKey(identity)) return { ok: false, reason: 'none' };
  try {
    const current = await deps.store.get(identity);
    if (!current) return { ok: false, reason: 'none' };
    if (current.status === 'blocked') return { ok: false, reason: 'blocked' };
    const adapter = deps.router.byId(current.adapter);
    if (!adapter) return { ok: false, reason: 'unavailable' };
    const view = await adapter.status(current.profileId);
    if (!view) {
      await deps.store.remove(identity);
      return { ok: false, reason: 'none' };
    }
    const { record } = await save(deps, identity, current.adapter, current.taxIdCountry, view);
    return record.status === 'approved' ? { ok: true, record } : { ok: false, reason: record.status };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}

/**
 * Before the plane creates an escrow for a funder (rule 2; 0103 question 3:
 * the plane is the factory's only authorized caller). Passes only an
 * `approved` status read from the provider now; the record's `taxIdCountry`
 * then decides the escrow's token (rule 4).
 */
export function checkFunding(deps: KycDeps, identity: string): Promise<CheckpointResult> {
  return checkpoint(deps, identity);
}

/**
 * Before the clearance key signs an award's clearance for a worker (rules 2
 * and 3): only on an `approved` status read now, so a block the provider's
 * monitoring set since the last read stops the award.
 */
export function checkAward(deps: KycDeps, identity: string): Promise<CheckpointResult> {
  return checkpoint(deps, identity);
}
