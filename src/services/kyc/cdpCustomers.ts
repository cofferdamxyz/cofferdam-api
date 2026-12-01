// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `cdp-customers`: Coinbase Developer Platform's Customers API as a KYC check
 * for US individuals (workspace decision 0103 rule 9; the founder's choice of
 * 2026-11-27; `docs/product/kyc-providers-research.md`). Coinbase runs the
 * check and the ongoing monitoring; Cofferdam reads one capability's status.
 *
 * **KYC only, never custody.** The Customers API belongs to a custodial
 * program. This adapter calls `/v2/customers` and `/v2/customers/{id}` and
 * nothing else (`CUSTOMER_PATH`): no account, no transfer, no order. Opening
 * a customer-owned account or moving funds would cross the non-custodial
 * posture (decision 0026) and needs its own decision and counsel.
 *
 * **One capability.** Every customer asks for `transferStablecoin` alone, the
 * lightest; its `active` status is read as "passed" (ask C1 and C5 to
 * Coinbase). In the Sandbox on 2026-11-27 it needed the identity fields, the
 * purpose of account, the source of funds, Coinbase's ToS (listed only after
 * the identity fields arrive) and a W-9 tax attestation: without the W-9 it
 * stays `pending`.
 *
 * **The W-9** is behind `KYC_CDP_TAX_ATTESTATION` (0103 question 15, ask C5)
 * and refused while it is off; on, it is refused outside development and
 * staging. No answer of the person's is ever defaulted. With it on, a submit that sets a name or the
 * SSN must carry the attestation, since Coinbase voids a W-9 when they change.
 *
 * **The form passes through.** `submit` validates the person's fields, sends
 * them once and drops them; Coinbase never returns the SSN, birth date or
 * address. No value enters an error or a log: an error names the field.
 *
 * **A start** is an empty create under a key derived from the identity, the
 * same bytes every time, then the capability and the IP on the customer it
 * answers. A lost answer is tried again as the same request and finds the same
 * customer (the Sandbox, 2026-11-30: one key, one customer, concurrently too).
 *
 * **The end user's IP** goes on `compliance.requesterIpAddress` with every
 * update, from the live request; the plane keeps no copy (ask C4).
 *
 * **Statuses.** `active` → approved; `inactive` → blocked (final, no reason
 * shown); `pending` with a requirement `rejected` → retry; any other
 * `pending` → pending.
 *
 * **Webhooks** (`customers.capability.changed`, `customers.requirement.changed`,
 * `customers.customer.deleted`) are verified with the subscription's secret
 * over the raw body (`X-Webhook-Signature`, scheme `v0`, five minutes), and
 * name only the customer: the core reads the customer again, so a delivery's
 * event type, which `v0` does not sign, decides nothing.
 *
 * **Hosts.** The Sandbox (`https://sandbox.cdp.coinbase.com/platform`) is the
 * default, and refused under `ENVIRONMENT=production`, where its magic values
 * would pass every checkpoint. Live (`https://api.cdp.coinbase.com/platform`) is refused unless
 * `ENVIRONMENT` is `production` and `CDP_CUSTOMERS_LIVE` is `"true"`. No
 * other host, and no redirect, is ever followed with a person's data.
 */

import { verifyCdpSignature } from '../activityStore.js';
import { bearerJwt, importApiKeySecret } from '../cdp/auth.js';
import { CdpApiError } from '../cdp/client.js';
import { KycConfigError } from './core.js';
import {
  KycInputError,
  KycProviderError,
  type KycAdapter,
  type KycFieldRequest,
  type KycNext,
  type KycRequestContext,
  type KycStatus,
  type KycSubmitHooks,
  type KycTerms,
  type KycView,
  type KycWebhookHint,
  type KycWebhookRequest,
} from './types.js';

export const CDP_CUSTOMERS_SANDBOX_BASE = 'https://sandbox.cdp.coinbase.com/platform';
export const CDP_CUSTOMERS_LIVE_BASE = 'https://api.cdp.coinbase.com/platform';

/** The one capability asked for; its status is the check's. */
export const CDP_KYC_CAPABILITY = 'transferStablecoin';

export const CDP_CUSTOMERS_TIMEOUT_MS = 15_000;

/** Keys tried on a start: each forget within CDP's 24 hours uses one up. Past them a start waits, rather than open a customer no later try could find. */
const START_KEYS = 20;

/** The only paths this adapter may call. */
const CUSTOMER_PATH = /^\/v2\/customers(?:\/customer_[0-9a-f-]{36})?$/;
const CUSTOMER_ID = /^customer_[0-9a-f-]{36}$/;

export interface CdpCustomersConfig {
  apiKeyId: string;
  apiKeySecret: string;
  baseUrl: string;
  /** The subscription's secrets, comma-separated in the env, so a rotation overlaps. */
  webhookSecrets: string[];
  /** Forward a W-9 attestation (0103 question 15); off until the founder rules. */
  taxAttestation: boolean;
  /** Whether the Live host is allowed; only from `ENVIRONMENT=production` and `CDP_CUSTOMERS_LIVE="true"`. */
  allowLive: boolean;
  /** Any `ENVIRONMENT` but development or staging: the Sandbox is refused (its magic values would pass every checkpoint), and the W-9. */
  production?: boolean;
}

export interface CdpCustomersEnv {
  ENVIRONMENT?: string;
  CDP_CUSTOMERS_API_KEY_ID?: string;
  CDP_CUSTOMERS_API_KEY_SECRET?: string;
  CDP_CUSTOMERS_BASE_URL?: string;
  CDP_CUSTOMERS_WEBHOOK_SECRET?: string;
  CDP_CUSTOMERS_LIVE?: string;
  KYC_CDP_TAX_ATTESTATION?: string;
}

/**
 * The adapter's configuration, or null while its key is unset. Throws
 * `KycConfigError` for a base URL that is neither CDP host, or the Live host
 * without both production switches.
 */
export function cdpCustomersConfigOf(env: CdpCustomersEnv): CdpCustomersConfig | null {
  const apiKeyId = env.CDP_CUSTOMERS_API_KEY_ID?.trim();
  const apiKeySecret = env.CDP_CUSTOMERS_API_KEY_SECRET?.trim();
  if (!apiKeyId || !apiKeySecret) return null;
  const baseUrl = (env.CDP_CUSTOMERS_BASE_URL?.trim() || CDP_CUSTOMERS_SANDBOX_BASE).replace(/\/+$/, '');
  // An allowlist, so an unset or mistyped ENVIRONMENT is treated as production.
  const production = env.ENVIRONMENT !== 'development' && env.ENVIRONMENT !== 'staging';
  const allowLive = env.ENVIRONMENT === 'production' && env.CDP_CUSTOMERS_LIVE === 'true';
  const taxAttestation = env.KYC_CDP_TAX_ATTESTATION === 'true';
  checkBase(baseUrl, allowLive, production);
  checkTaxAttestation(taxAttestation, production);
  return {
    apiKeyId,
    apiKeySecret,
    baseUrl,
    webhookSecrets: (env.CDP_CUSTOMERS_WEBHOOK_SECRET ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    taxAttestation,
    allowLive,
    production,
  };
}

function checkBase(baseUrl: string, allowLive: boolean, production = false): void {
  if (baseUrl === CDP_CUSTOMERS_SANDBOX_BASE) {
    // Anyone could pass the checkpoints with the Sandbox's documented magic values.
    if (production) throw new KycConfigError('the CDP Customers Sandbox is refused outside development and staging');
    return;
  }
  if (baseUrl === CDP_CUSTOMERS_LIVE_BASE) {
    if (allowLive) return;
    throw new KycConfigError('the CDP Customers Live host needs ENVIRONMENT=production and CDP_CUSTOMERS_LIVE="true"');
  }
  throw new KycConfigError('CDP_CUSTOMERS_BASE_URL must be the CDP Sandbox or Live platform URL');
}

/** 0103 question 15 and ask C5 are open: no W-9 reaches Coinbase from production, whatever the var says. */
function checkTaxAttestation(taxAttestation: boolean, production: boolean): void {
  if (taxAttestation && production) throw new KycConfigError('KYC_CDP_TAX_ATTESTATION is refused outside development and staging until 0103 question 15 is ruled');
}

// ── The form (validated in memory, never kept) ───────────────────────────────

const PURPOSES = [
  'investing', 'long_term_investment', 'short_term_investment', 'trading', 'trading_on_coinbase',
  'trading_on_other_exchanges', 'day_trading', 'arbitrage_trading', 'online_purchases', 'online_payments',
  'payments_or_gifts', 'payments_to_friends', 'transfer_crypto', 'investing_on_other_exchanges', 'business', 'other',
] as const;

const SOURCES = [
  'salary', 'employment_business_income', 'investments', 'savings', 'pension', 'business_earnings', 'crypto_assets',
  'inheritance', 'sale_of_assets', 'sale_of_company_shares_or_dividends', 'sale_of_property', 'sale_of_other_assets',
  'credit_or_loan', 'government_benefits_or_credits', 'legal_settlement', 'family_or_third_party', 'lottery_or_gambling',
  'crypto_mining', 'other',
] as const;

const INDIVIDUAL_KEYS = new Set([
  'firstName', 'lastName', 'dateOfBirth', 'fullSsn', 'address', 'email', 'phoneNumber', 'purposeOfAccount', 'sourceOfFunds',
]);
const ADDRESS_KEYS = new Set(['line1', 'line2', 'city', 'state', 'postCode']);
const INPUT_KEYS = new Set(['individual', 'tosAcceptances', 'taxAttestation']);
const EMAIL = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}/-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/;
const PHONE = /^\+[1-9]\d{1,14}$/;
const STATE = /^[A-Z]{2}$/;
const LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6 = /^[0-9A-Fa-f:.]{2,45}$/;

/** An acceptance or attestation time may be at most a day old and five minutes ahead of the plane's clock. */
const ACCEPTED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ACCEPTED_MAX_SKEW_MS = 5 * 60 * 1000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Unknown keys by name only when a name looks like one (a key chosen by the client could carry a value), else `<key>`. */
function unknownKeys(obj: Record<string, unknown>, allowed: Set<string>, prefix: string): string[] {
  return Object.keys(obj)
    .filter((k) => !allowed.has(k))
    .slice(0, 10)
    .map((k) => `${prefix}${/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(k) && !/\d{4}/.test(k) ? k : '<key>'}`);
}

function text(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/\s+/g, ' ');
  return s.length >= 1 && s.length <= max ? s : null;
}

/** `123-45-6789` from `123-45-6789` or `123456789`; null otherwise. */
export function normalizeSsn(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  const m = /^(\d{3})-?(\d{2})-?(\d{4})$/.exec(s);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function dateOfBirth(v: unknown): { year: string; month: string; day: string } | null {
  if (!isRecord(v) || Object.keys(v).some((k) => !['year', 'month', 'day'].includes(k))) return null;
  const { year, month, day } = v;
  if (typeof year !== 'string' || typeof month !== 'string' || typeof day !== 'string') return null;
  if (!/^\d{4}$/.test(year) || !/^\d{1,2}$/.test(month) || !/^\d{1,2}$/.test(day)) return null;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return { year, month: month.padStart(2, '0'), day: day.padStart(2, '0') };
}

function acceptedAt(v: unknown, now: number): string | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(v)) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t) || t < now - ACCEPTED_MAX_AGE_MS || t > now + ACCEPTED_MAX_SKEW_MS) return null;
  return v;
}

function requesterIp(ctx: KycRequestContext): string {
  const ip = ctx.requesterIp?.trim();
  if (!ip || !(IPV4.test(ip) || (ip.includes(':') && IPV6.test(ip)))) throw new KycInputError('requester_ip_required');
  return ip;
}

export interface ParsedSubmit {
  /** The body's parts as CDP takes them. */
  individual?: Record<string, unknown>;
  tosAcceptances?: { versionId: string; language: string; acceptedAt: string }[];
  taxAttestations?: { form: 'us_w9'; isExemptBackupWithholding: boolean; edeliveryConsent: boolean; acceptedAt: string }[];
  /** The SSN's nine digits, for the uniqueness tag only. */
  taxId: string | null;
}

/**
 * The person's form, checked field by field. Throws `KycInputError` with the
 * names of every bad field, never a value. Exported for the tests.
 */
export function parseSubmit(input: unknown, opts: { taxAttestation: boolean; now: number }): ParsedSubmit {
  if (!isRecord(input)) throw new KycInputError('bad_body');
  const bad: string[] = unknownKeys(input, INPUT_KEYS, '');
  const out: ParsedSubmit = { taxId: null };

  if (input.individual !== undefined) {
    const ind = input.individual;
    if (!isRecord(ind)) {
      bad.push('individual');
    } else {
      bad.push(...unknownKeys(ind, INDIVIDUAL_KEYS, 'individual.'));
      const individual: Record<string, unknown> = {};
      const field = (key: string, value: unknown) => {
        if (value === null) bad.push(`individual.${key}`);
        else individual[key] = value;
      };
      if (ind.firstName !== undefined) field('firstName', text(ind.firstName, 60));
      if (ind.lastName !== undefined) field('lastName', text(ind.lastName, 60));
      if (ind.dateOfBirth !== undefined) field('dateOfBirth', dateOfBirth(ind.dateOfBirth));
      if (ind.fullSsn !== undefined) {
        const ssn = normalizeSsn(ind.fullSsn);
        field('fullSsn', ssn);
        if (ssn) out.taxId = ssn.replace(/-/g, '');
      }
      if (ind.email !== undefined) {
        const email = typeof ind.email === 'string' ? ind.email.trim() : null;
        field('email', email && email.length <= 254 && EMAIL.test(email) ? email : null);
      }
      if (ind.phoneNumber !== undefined) {
        const phone = typeof ind.phoneNumber === 'string' ? ind.phoneNumber.trim() : null;
        field('phoneNumber', phone && PHONE.test(phone) ? phone : null);
      }
      if (ind.purposeOfAccount !== undefined) {
        field('purposeOfAccount', (PURPOSES as readonly unknown[]).includes(ind.purposeOfAccount) ? ind.purposeOfAccount : null);
      }
      if (ind.sourceOfFunds !== undefined) {
        field('sourceOfFunds', (SOURCES as readonly unknown[]).includes(ind.sourceOfFunds) ? ind.sourceOfFunds : null);
      }
      if (ind.address !== undefined) {
        const a = ind.address;
        if (!isRecord(a)) {
          bad.push('individual.address');
        } else {
          bad.push(...unknownKeys(a, ADDRESS_KEYS, 'individual.address.'));
          const line1 = text(a.line1, 35);
          const line2 = a.line2 === undefined ? undefined : text(a.line2, 35);
          const city = text(a.city, 40);
          const state = typeof a.state === 'string' && STATE.test(a.state.trim()) ? a.state.trim() : null;
          const postCode = text(a.postCode, 16);
          if (!line1) bad.push('individual.address.line1');
          if (line2 === null) bad.push('individual.address.line2');
          if (!city) bad.push('individual.address.city');
          if (!state) bad.push('individual.address.state');
          if (!postCode) bad.push('individual.address.postCode');
          individual.address = { line1, ...(line2 ? { line2 } : {}), city, state, postCode, countryCode: 'US' };
        }
      }
      if (Object.keys(individual).length > 0) out.individual = individual;
    }
  }

  if (input.tosAcceptances !== undefined) {
    const list = input.tosAcceptances;
    if (!Array.isArray(list) || list.length === 0 || list.length > 8) {
      bad.push('tosAcceptances');
    } else {
      const accepted: NonNullable<ParsedSubmit['tosAcceptances']> = [];
      list.forEach((item: unknown, i) => {
        const at = isRecord(item) ? acceptedAt(item.acceptedAt, opts.now) : null;
        const versionId = isRecord(item) ? text(item.versionId, 64) : null;
        const language = isRecord(item) && typeof item.language === 'string' && LANGUAGE.test(item.language) ? item.language : null;
        if (!isRecord(item) || unknownKeys(item, new Set(['versionId', 'language', 'acceptedAt']), '').length || !at || !versionId || !language) {
          bad.push(`tosAcceptances.${i}`);
        } else {
          accepted.push({ versionId, language, acceptedAt: at });
        }
      });
      out.tosAcceptances = accepted;
    }
  }

  if (input.taxAttestation !== undefined) {
    const t = input.taxAttestation;
    if (!opts.taxAttestation) {
      throw new KycInputError('tax_attestation_disabled');
    }
    const at = isRecord(t) ? acceptedAt(t.acceptedAt, opts.now) : null;
    if (
      !isRecord(t) ||
      unknownKeys(t, new Set(['isExemptBackupWithholding', 'edeliveryConsent', 'acceptedAt']), '').length ||
      typeof t.isExemptBackupWithholding !== 'boolean' ||
      typeof t.edeliveryConsent !== 'boolean' ||
      !at
    ) {
      bad.push('taxAttestation');
    } else {
      out.taxAttestations = [{ form: 'us_w9', isExemptBackupWithholding: t.isExemptBackupWithholding, edeliveryConsent: t.edeliveryConsent, acceptedAt: at }];
    }
  }

  if (bad.length) throw new KycInputError('bad_fields', bad);
  if (!out.individual && !out.tosAcceptances && !out.taxAttestations) throw new KycInputError('empty');
  // Coinbase voids a W-9 when the name or the SSN changes: the new one goes in the same request.
  const certified = out.individual && ['firstName', 'lastName', 'fullSsn'].some((k) => k in out.individual!);
  if (opts.taxAttestation && certified && !out.taxAttestations) throw new KycInputError('tax_attestation_required', ['taxAttestation']);
  return out;
}

// ── Reading a customer ───────────────────────────────────────────────────────

const ACTIONABLE = new Set(['due', 'past_due', 'rejected']);

function termsOf(requirement: Record<string, unknown>): KycTerms[] {
  const versions = requirement.tosVersions;
  if (!Array.isArray(versions)) throw new KycProviderError('CDP listed a ToS requirement without its versions');
  return versions.map((v: unknown) => {
    if (!isRecord(v) || typeof v.versionId !== 'string' || typeof v.url !== 'string' || !Array.isArray(v.languages)) {
      throw new KycProviderError('CDP listed a ToS version of the wrong shape');
    }
    let url: URL;
    try {
      url = new URL(v.url);
    } catch {
      throw new KycProviderError('CDP listed a ToS version without a URL');
    }
    // The app opens it in the in-app browser: only Coinbase's own pages.
    if (url.protocol !== 'https:' || !(url.hostname === 'coinbase.com' || url.hostname.endsWith('.coinbase.com'))) {
      throw new KycProviderError('CDP listed a ToS URL off coinbase.com');
    }
    const languages = v.languages.filter((l): l is string => typeof l === 'string' && LANGUAGE.test(l));
    if (languages.length === 0) throw new KycProviderError('CDP listed a ToS version without a language');
    return { versionId: v.versionId, languages, url: url.toString() };
  });
}

/** A customer as CDP answers it, normalized for the core. Exported for the tests. */
export function viewOfCustomer(customer: unknown): KycView {
  if (!isRecord(customer) || typeof customer.customerId !== 'string' || !CUSTOMER_ID.test(customer.customerId)) {
    throw new KycProviderError('CDP answered a customer without its id');
  }
  const capabilities = customer.capabilities;
  const cap = isRecord(capabilities) ? capabilities[CDP_KYC_CAPABILITY] : undefined;
  const capStatus = isRecord(cap) ? cap.status : undefined;
  if (typeof capStatus !== 'string') throw new KycProviderError('CDP answered a customer without the capability');

  // `requirements` is null once nothing is outstanding (Sandbox, 2026-11-27).
  const requirements = isRecord(customer.requirements) ? customer.requirements : {};
  const relevant = Object.entries(requirements).filter(
    (e): e is [string, Record<string, unknown>] => isRecord(e[1]) && (!Array.isArray(e[1].impact) || e[1].impact.includes(CDP_KYC_CAPABILITY)),
  );

  let status: KycStatus;
  if (capStatus === 'active') status = 'approved';
  else if (capStatus === 'inactive') status = 'blocked';
  else if (capStatus === 'pending' || capStatus === 'unrequested') status = relevant.some(([, r]) => r.status === 'rejected') ? 'retry' : 'pending';
  else throw new KycProviderError('CDP answered a capability status it does not document');

  let next: KycNext = { kind: 'none' };
  if (status === 'pending' || status === 'retry') {
    const fields: KycFieldRequest[] = [];
    let terms: KycTerms[] = [];
    let taxForms: string[] = [];
    for (const [key, r] of relevant) {
      if (typeof r.status !== 'string' || !ACTIONABLE.has(r.status)) continue;
      if (key === 'tos') terms = termsOf(r);
      else if (key === 'taxAttestation') taxForms = Array.isArray(r.taxForms) ? r.taxForms.filter((f): f is string => typeof f === 'string') : [];
      else fields.push({ key, state: r.status === 'rejected' ? 'rejected' : 'due' });
    }
    if (fields.length || terms.length || taxForms.length) next = { kind: 'form', fields, terms, taxForms };
  }
  return { profileId: customer.customerId, status, next };
}

// ── The adapter ──────────────────────────────────────────────────────────────

export interface CdpCustomersOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Milliseconds; the tests pin it. */
  now?: () => number;
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

function stringField(obj: unknown, key: string): string | undefined {
  const v = isRecord(obj) ? obj[key] : undefined;
  return typeof v === 'string' ? v : undefined;
}

export function cdpCustomersAdapter(config: CdpCustomersConfig, options: CdpCustomersOptions = {}): KycAdapter {
  checkBase(config.baseUrl, config.allowLive, config.production ?? false);
  checkTaxAttestation(config.taxAttestation, config.production ?? false);
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? CDP_CUSTOMERS_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  let key: Promise<CryptoKey> | null = null;
  const keyOnce = () =>
    (key ??= importApiKeySecret(config.apiKeySecret).catch((err: unknown) => {
      key = null;
      throw err;
    }));

  async function once(method: Method, path: string, body: unknown, idempotencyKey: string | undefined): Promise<{ status: number; parsed: unknown }> {
    const url = new URL(`${config.baseUrl}${path}`);
    const jwt = await bearerJwt({ keyId: config.apiKeyId, key: await keyOnce(), method, url, now: Math.floor(now() / 1000) });
    let res: Response;
    let raw: string;
    try {
      res = await doFetch(url.toString(), {
        method,
        headers: {
          authorization: `Bearer ${jwt}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // Workers has no redirect 'error': refuse a 3xx below instead of following it with a person's data.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      raw = await res.text();
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new CdpApiError(0, timedOut ? 'timeout' : 'network_error', undefined, '');
    }
    if (res.status >= 300 && res.status < 400) throw new CdpApiError(res.status, 'redirect', undefined, '');
    let parsed: unknown;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      parsed = undefined;
    }
    return { status: res.status, parsed };
  }

  /** One call to a customers path, tried a second time on no answer, 429 or 5xx (a write under the same idempotency key). */
  async function request(method: Method, path: string, body?: unknown, key?: string): Promise<{ status: number; parsed: unknown }> {
    if (!CUSTOMER_PATH.test(path)) throw new Error('cdp-customers: only /v2/customers paths');
    const idempotencyKey = method === 'GET' ? undefined : (key ?? crypto.randomUUID());
    let last: CdpApiError | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      let answer: { status: number; parsed: unknown };
      try {
        answer = await once(method, path, body, idempotencyKey);
      } catch (err) {
        if (err instanceof CdpApiError && err.retryable) {
          last = err;
          continue;
        }
        throw err;
      }
      if (answer.status < 400 || answer.status === 404) return answer;
      const error = new CdpApiError(
        answer.status,
        stringField(answer.parsed, 'errorType') ?? 'unexpected_error',
        stringField(answer.parsed, 'correlationId'),
        // CDP's message may quote what was sent (an SSN, a birth date): this adapter never keeps it.
        '',
      );
      if (!error.retryable) throw error;
      last = error;
    }
    throw last ?? new CdpApiError(0, 'network_error', undefined, '');
  }

  function capabilities() {
    return { [CDP_KYC_CAPABILITY]: { requested: true } };
  }

  async function read(profileId: string): Promise<KycView | null> {
    if (!CUSTOMER_ID.test(profileId)) throw new KycInputError('bad_profile');
    const { status, parsed } = await request('GET', `/v2/customers/${profileId}`);
    if (status === 404) return null;
    return sameCustomer(profileId, viewOfCustomer(parsed));
  }

  /** CDP's answer must be the customer asked about, or an identity could be pointed at another's status. */
  function sameCustomer(profileId: string, view: KycView): KycView {
    if (view.profileId !== profileId) throw new KycProviderError('CDP answered another customer than the one asked for');
    return view;
  }

  /** A 400, 409 or 422 from CDP on a write: the person's input, refused by type only (its message may quote the input and is dropped). */
  function refusal(err: unknown): never {
    if (err instanceof CdpApiError && [400, 409, 422].includes(err.status)) throw new KycInputError('provider_refused', [], err.errorType);
    throw err;
  }

  return {
    id: 'cdp-customers',
    subject: 'individual',
    dedupesTaxId: false,

    covers(taxIdCountry) {
      return taxIdCountry === 'US';
    },

    async start(req, ctx) {
      if (req.input !== undefined) throw new KycInputError('bad_fields', ['form']);
      const ip = requesterIp(ctx);
      // The create is the same bytes every time and carries nothing of the person, so a key always fits it and answers
      // the customer an earlier try made; the capability and the IP follow on that customer.
      const empty = { type: 'individual', individual: {} };
      for (let n = 0; n < START_KEYS; n++) {
        const made = await request('POST', '/v2/customers', empty, await req.idempotencyKey(n, JSON.stringify(empty)));
        const id = stringField(made.parsed, 'customerId');
        if (made.status === 404 || !id || !CUSTOMER_ID.test(id)) throw new KycProviderError('CDP answered a create without a customer');
        const asked = await request('PUT', `/v2/customers/${id}`, { capabilities: capabilities(), compliance: { requesterIpAddress: ip } }).catch(refusal);
        // A key answers a since-deleted customer for CDP's idempotency window: the next one.
        if (asked.status === 404) continue;
        return sameCustomer(id, viewOfCustomer(asked.parsed));
      }
      throw new KycProviderError('every start key answers a deleted customer');
    },

    async submit(profileId: string, input: unknown, ctx: KycRequestContext, hooks?: KycSubmitHooks) {
      if (!CUSTOMER_ID.test(profileId)) throw new KycInputError('bad_profile');
      const parsed = parseSubmit(input, { taxAttestation: config.taxAttestation, now: now() });
      const ip = requesterIp(ctx);
      await hooks?.beforeSend?.(parsed.taxId);
      const body = {
        capabilities: capabilities(),
        ...(parsed.individual ? { individual: parsed.individual } : {}),
        // Empty arrays are refused by CDP; each is sent only when it has entries.
        ...(parsed.tosAcceptances?.length ? { tosAcceptances: parsed.tosAcceptances } : {}),
        ...(parsed.taxAttestations?.length ? { taxAttestations: parsed.taxAttestations } : {}),
        compliance: { requesterIpAddress: ip },
      };
      const answer = await request('PUT', `/v2/customers/${profileId}`, body).catch(refusal);
      if (answer.status === 404) throw new KycInputError('not_started');
      return sameCustomer(profileId, viewOfCustomer(answer.parsed));
    },

    status: read,

    reset(profileId) {
      // A decline is retried on the same customer by resubmitting the rejected fields, which the view lists.
      return read(profileId);
    },

    async remove(profileId) {
      if (!CUSTOMER_ID.test(profileId)) throw new KycInputError('bad_profile');
      await request('DELETE', `/v2/customers/${profileId}`);
    },

    async verifyWebhook(req: KycWebhookRequest): Promise<KycWebhookHint | null> {
      if (config.webhookSecrets.length === 0) return null;
      const header = req.header('x-webhook-signature') ?? req.header('x-hook0-signature');
      let signed = false;
      for (const secret of config.webhookSecrets) {
        if (!signed && (await verifyCdpSignature(req.rawBody, header, secret, Math.floor(now() / 1000)))) signed = true;
      }
      if (!signed) return null;
      let body: unknown;
      try {
        body = JSON.parse(req.rawBody);
      } catch {
        return null;
      }
      const customerId = stringField(body, 'customerId');
      if (!customerId || !CUSTOMER_ID.test(customerId)) return null;
      const event = req.header('x-event-type') ?? 'unknown';
      return { profileId: customerId, event: /^[a-z.]{1,64}$/.test(event) ? event : 'unknown' };
    },
  };
}
