// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The provider-neutral KYC layer's types (workspace decision 0103, rules 2
 * and 9; Proposed). One adapter per provider, four normalized statuses, and
 * one record per identity:
 *
 *   { adapter, profileId, status, taxIdCountry, updatedAt }
 *
 * kept under the identity's keyed hash and nothing else. A tax id, a birth
 * date or an address passes through an adapter in memory, within the request
 * that carries it, and is never stored, logged or put in an error.
 */

/**
 * The four statuses every adapter maps its provider's onto.
 * - `approved`: the provider passed the person; the only status a checkpoint accepts.
 * - `pending`: started, waiting on the person's input or on the provider.
 * - `retry`: the provider declined a value the person may correct and resubmit.
 * - `blocked`: final. No reason is ever shown, and nothing lifts it (rule 9).
 */
export type KycStatus = 'approved' | 'pending' | 'retry' | 'blocked';

export const KYC_STATUSES: readonly KycStatus[] = ['approved', 'pending', 'retry', 'blocked'];

/** The adapters of rule 9. Only `cdp-customers` is built; the others are named so the store and router take them unchanged. */
export type KycAdapterId = 'cdp-customers' | 'pods-hosted' | 'avenia-mxn' | 'zkpassport';

export const KYC_ADAPTER_IDS: readonly KycAdapterId[] = ['cdp-customers', 'pods-hosted', 'avenia-mxn', 'zkpassport'];

/** A company is checked only once an adapter offers hosted KYB; until then a company funds through its High signer's own KYC (0103 question 17). */
export type KycSubject = 'individual' | 'company';

/** What the plane keeps per identity (rule 2), and nothing more. */
export interface KycRecord {
  adapter: KycAdapterId;
  /** The provider's id for the person (CDP's `customerId`, Pods' `kycUserId`). */
  profileId: string;
  status: KycStatus;
  /** ISO 3166-1 alpha-2, upper case: the country of the tax id the person named (rule 4 reads it). */
  taxIdCountry: string;
  /** Milliseconds since the epoch. */
  updatedAt: number;
}

/** The person's live request: an adapter that needs the end user's IP (CDP's `compliance.requesterIpAddress`) takes it from here and keeps no copy. */
export interface KycRequestContext {
  /** The end user's IP as the edge saw it (`CF-Connecting-IP`), never the plane's own. */
  requesterIp?: string;
  /** BCP 47, for a hosted page or a document's translation. */
  locale?: string;
}

export interface KycStartRequest {
  taxIdCountry: string;
  /**
   * What the person gave with the start, for a provider that needs a tax id or
   * an email to open its page (the route takes it on the slow tier). Validated,
   * sent and dropped by the adapter; one that needs none refuses it.
   */
  input?: unknown;
  /**
   * The identity's n-th idempotency key with this adapter and country for a
   * request of exactly this body: the same on every try, whatever was lost in
   * between, so the provider opens one profile. A body that changes, with the
   * code or with what the person gave, is another key, never a refusal. The
   * next n is for a key whose profile was since deleted.
   */
  idempotencyKey(n: number, body: string): Promise<string>;
}

/** A Terms of Service document the person must read before accepting it (CDP: `requirements.tos.tosVersions[]`). */
export interface KycTerms {
  versionId: string;
  languages: string[];
  /** Always https on the provider's own domain; the adapter drops anything else. */
  url: string;
}

/** One field the person must give, or give again, in an API-capture adapter's form. */
export interface KycFieldRequest {
  /** The provider's requirement key (CDP: `fullSsn`, `addressLine1`, …). */
  key: string;
  state: 'due' | 'rejected';
}

/** What the app does next. */
export type KycNext =
  /** Open the provider's hosted page in the in-app browser. */
  | { kind: 'hosted'; url: string }
  /**
   * Our pass-through form (0103 question 15): the fields to collect, the terms
   * to show and accept, and the tax forms to certify. Any list may be empty.
   */
  | { kind: 'form'; fields: KycFieldRequest[]; terms: KycTerms[]; taxForms: string[] }
  /** Nothing for the person to do: approved, blocked, or the provider is still deciding. */
  | { kind: 'none' };

/** The provider's view of one profile, normalized. */
export interface KycView {
  profileId: string;
  status: KycStatus;
  next: KycNext;
}

/** A verified webhook delivery. Only a hint: the core re-reads the profile, since deliveries repeat and arrive out of order. */
export interface KycWebhookHint {
  profileId: string;
  /** The provider's event type, for the caller's counters only. */
  event: string;
}

export interface KycWebhookRequest {
  /** The exact bytes received, as text: a signature covers them, so the body is parsed only after it verifies. */
  rawBody: string;
  /** Header lookup, case-insensitive (`Headers.get` or Hono's `c.req.header`). */
  header(name: string): string | null | undefined;
}

/** An adapter that takes a tax id, at the start or in a submit, calls `beforeSend` with it after validation and before any request. */
export interface KycSubmitHooks {
  beforeSend?(taxId: string | null): Promise<void>;
}

export interface KycAdapter {
  readonly id: KycAdapterId;
  /** The one subject it checks: the record names the adapter alone, so a person's and a company's check are two adapters. */
  readonly subject: KycSubject;
  /** Whether this adapter checks a tax id from this country. */
  covers(taxIdCountry: string): boolean;
  /** Opens the identity's profile at the provider, or finds the one an earlier try opened, and says what the person does next. */
  start(req: KycStartRequest, ctx: KycRequestContext, hooks?: KycSubmitHooks): Promise<KycView>;
  /**
   * Relays the person's fields to the provider (API-capture adapters only,
   * 0103 question 15). The input is validated, sent and dropped; nothing of it
   * is kept. Throws `KycInputError` naming the bad fields, never their values.
   * `beforeSend`, when given, runs after the input validated and before any
   * request leaves, with the normalized tax id the input carries (or null):
   * the core claims the uniqueness tag there (question 16), and a throw stops
   * the submit.
   */
  submit?(profileId: string, input: unknown, ctx: KycRequestContext, hooks?: KycSubmitHooks): Promise<KycView>;
  /** The profile's current status, read from the provider; null when the provider has no such profile (deleted). */
  status(profileId: string): Promise<KycView | null>;
  /** Checks a webhook's signature; null when it does not verify or names no profile. */
  verifyWebhook(req: KycWebhookRequest): Promise<KycWebhookHint | null>;
  /** What the person does to try again after `retry`; null when the profile is gone. Never lifts `blocked`. */
  reset(profileId: string, ctx: KycRequestContext): Promise<KycView | null>;
  /** Deletes the profile at the provider (an abandoned or forgotten one). Optional. */
  remove?(profileId: string): Promise<void>;
  /**
   * Whether the provider itself refuses a tax id another profile holds. An
   * adapter that says false gets the core's uniqueness tag when the flag is on
   * (0103 question 16).
   */
  readonly dedupesTaxId: boolean;
}

/** A refusal the caller maps to a 4xx. The message names fields or a code, never a value. */
export class KycInputError extends Error {
  constructor(
    readonly code: string,
    readonly fields: string[] = [],
    /** A provider's error type, when the provider refused (`provider_refused`); never its message, which may quote the request. */
    readonly detail?: string,
  ) {
    super(fields.length ? `${code}: ${fields.join(', ')}` : code);
    this.name = 'KycInputError';
  }
}

/** The provider answered something the adapter cannot read. A checkpoint treats it as unavailable. */
export class KycProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KycProviderError';
  }
}
