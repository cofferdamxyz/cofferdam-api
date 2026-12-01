// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A fake CDP Customers API for the KYC tests, modelled on what the Sandbox
 * answered on 2026-11-27 with its magic values (never real personal data):
 *
 * - a customer asking for `transferStablecoin` first lists the identity
 *   fields, the purpose of account, the source of funds and the W-9 as due;
 * - the ToS requirement appears only once the identity fields arrived;
 * - approve values clear the identity fields; decline values mark them
 *   `rejected` (the capability stays `pending`); a block value makes the
 *   capability `inactive` for good, with `requirements: null`;
 * - a change of name or SSN without a W-9 in the same request voids it;
 * - the capability is `active` once nothing is outstanding;
 * - a deleted customer answers 404;
 * - a create under a used idempotency key answers the first one's customer,
 *   also once it is deleted, or 422 when the body differs (the Sandbox,
 *   2026-11-30).
 *
 * It checks the bearer JWT under the key's Ed25519 public key on every call
 * and records every path, so a test fails on any call outside `/v2/customers`.
 */

const fromB64Url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export const KEY_ID = 'b414cbf6-0000-4000-8000-000000000000';

export interface TestKey {
  apiKeySecret: string;
  publicKey: CryptoKey;
}

export async function testKey(): Promise<TestKey> {
  const ed = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', ed.privateKey)) as JsonWebKey;
  return { apiKeySecret: Buffer.concat([fromB64Url(jwk.d!), fromB64Url(jwk.x!)]).toString('base64'), publicKey: ed.publicKey };
}

export interface SeenRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

const IDENTITY_REQUIREMENTS = [
  'addressCity', 'addressCountryCode', 'addressLine1', 'addressPostalCode', 'addressSubdivision',
  'dateOfBirth', 'email', 'firstName', 'fullSsn', 'lastName', 'phoneNumber',
] as const;
const PROFILE_REQUIREMENTS = ['purposeOfAccount', 'sourceOfFunds'] as const;
const CAPS = ['custodyCrypto', 'custodyFiat', 'custodyStablecoin', 'tradeCrypto', 'tradeStablecoin', 'transferCrypto', 'transferFiat', 'transferStablecoin'];

export const TOS_VERSION = 'us_individual_2026-05-29';
export const TOS_URL = 'https://www.coinbase.com/legal/user-agreements-third-party-provider';

type Outcome = 'approve' | 'decline' | 'block' | 'none';

interface FakeCustomer {
  id: string;
  requested: Set<string>;
  fields: Record<string, unknown>;
  tos: boolean;
  w9: boolean;
  blocked: boolean;
  deleted: boolean;
  createdAt: string;
}

/** The most stringent magic value among the fields given: block, then decline, then approve. */
function outcomeOf(fields: Record<string, unknown>): Outcome {
  const values: string[] = [];
  const push = (v: unknown) => typeof v === 'string' && values.push(v.toLowerCase());
  push(fields.fullSsn);
  push(fields.firstName);
  push(fields.lastName);
  push(fields.email);
  push(fields.phoneNumber);
  const address = fields.address as Record<string, unknown> | undefined;
  push(address?.line1);
  push(address?.city);
  push(address?.postCode);
  const dob = fields.dateOfBirth as Record<string, string> | undefined;
  const dobMagic: Record<string, string> = { '01': 'magicapprove', '02': 'magicdecline', '03': 'magicblock' };
  if (dob?.year === '1919' && dob.month === '01' && dob.day) push(dobMagic[dob.day]);
  const is = (kind: 'approve' | 'decline' | 'block', ssn: string, phone: string, post: string) =>
    values.some((v) => v === ssn || v === `magic${kind}` || v === `magic-${kind}@example.com` || v.endsWith(`+magic-${kind}@example.com`) || v === phone || v === post);
  if (is('block', '000-00-0002', '+15555550102', '00002')) return 'block';
  if (is('decline', '000-00-0001', '+15555550101', '00001')) return 'decline';
  if (is('approve', '000-00-0000', '+15555550100', '00000')) return 'approve';
  return 'none';
}

function identityGiven(c: FakeCustomer): Set<string> {
  const given = new Set<string>();
  for (const k of ['firstName', 'lastName', 'dateOfBirth', 'fullSsn', 'email', 'phoneNumber', 'purposeOfAccount', 'sourceOfFunds']) if (c.fields[k] !== undefined) given.add(k);
  const a = c.fields.address as Record<string, unknown> | undefined;
  if (a?.line1) given.add('addressLine1');
  if (a?.city) given.add('addressCity');
  if (a?.state) given.add('addressSubdivision');
  if (a?.postCode) given.add('addressPostalCode');
  if (a?.countryCode) given.add('addressCountryCode');
  return given;
}

function customerJson(c: FakeCustomer) {
  const capabilities: Record<string, { requested: boolean; status: string }> = {};
  for (const cap of CAPS) capabilities[cap] = { requested: false, status: 'unrequested' };
  const requirements: Record<string, Record<string, unknown>> = {};
  const impact = [...c.requested].sort();
  if (c.requested.size && !c.blocked) {
    const given = identityGiven(c);
    const outcome = outcomeOf(c.fields);
    for (const key of IDENTITY_REQUIREMENTS) {
      if (!given.has(key)) requirements[key] = { status: 'due', impact };
      else if (outcome === 'decline') requirements[key] = { status: 'rejected', impact };
      else if (outcome === 'none') requirements[key] = { status: 'pending', impact };
    }
    for (const key of PROFILE_REQUIREMENTS) if (!given.has(key)) requirements[key] = { status: 'due', impact };
    if (!c.w9) requirements.taxAttestation = { status: 'due', impact, taxForms: ['us_w9'] };
    if (!c.tos && IDENTITY_REQUIREMENTS.every((k) => given.has(k))) {
      requirements.tos = { status: 'due', impact, tosVersions: [{ versionId: TOS_VERSION, languages: ['en'], url: TOS_URL }] };
    }
  }
  for (const cap of c.requested) {
    capabilities[cap] = { requested: true, status: c.blocked ? 'inactive' : Object.keys(requirements).length === 0 ? 'active' : 'pending' };
  }
  const individual: Record<string, unknown> = {};
  for (const k of ['firstName', 'lastName', 'email']) if (c.fields[k] !== undefined) individual[k] = c.fields[k];
  return {
    customerId: c.id,
    type: 'individual',
    individual,
    capabilities,
    requirements: Object.keys(requirements).length ? requirements : null,
    createdAt: c.createdAt,
    updatedAt: c.createdAt,
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const error = (status: number, errorType: string, errorMessage: string) => json({ errorType, errorMessage, correlationId: 'test-correlation' }, status);

export interface FakeCdpOptions {
  key: TestKey;
  /** Seconds since the epoch the JWT must carry. */
  nowSeconds: number;
  host?: string;
  /** Answer the next N requests with this instead (a 5xx, a redirect). */
  failNext?: { count: number; response: () => Response };
}

export interface FakeCdp {
  fetchFn: typeof fetch;
  seen: SeenRequest[];
  problems: string[];
  customers: Map<string, FakeCustomer>;
  failNext(count: number, response: () => Response): void;
  /** The next create is made, and its answer lost. */
  loseNextCreate(answer: () => Response): void;
  /** Mark a customer blocked from outside, as Coinbase's monitoring would. */
  block(id: string): void;
}

export function fakeCdpCustomers(opts: FakeCdpOptions): FakeCdp {
  const host = opts.host ?? 'sandbox.cdp.coinbase.com';
  const seen: SeenRequest[] = [];
  const problems: string[] = [];
  const customers = new Map<string, FakeCustomer>();
  const creates = new Map<string, { body: string; answer: unknown }>();
  let lost: (() => Response) | null = null;
  let failures: { count: number; response: () => Response } | null = opts.failNext ?? null;

  async function checkJwt(method: string, url: URL, authorization: string | undefined) {
    const token = authorization?.replace(/^Bearer /, '') ?? '';
    const [h, c, s] = token.split('.');
    if (!h || !c || !s) {
      problems.push('no bearer');
      return;
    }
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, opts.key.publicKey, fromB64Url(s), new TextEncoder().encode(`${h}.${c}`));
    if (!ok) problems.push('bearer signature');
    const header = JSON.parse(fromB64Url(h).toString('utf8')) as Record<string, unknown>;
    const claims = JSON.parse(fromB64Url(c).toString('utf8')) as Record<string, unknown>;
    if (header.alg !== 'EdDSA' || header.kid !== KEY_ID) problems.push('bearer header');
    if (claims.sub !== KEY_ID || claims.iss !== 'cdp' || claims.iat !== opts.nowSeconds || claims.exp !== opts.nowSeconds + 120) problems.push('bearer claims');
    if (JSON.stringify(claims.uris) !== JSON.stringify([`${method} ${url.host}${url.pathname}`])) problems.push('bearer uris');
  }

  function needsIp(body: Record<string, unknown>, c?: FakeCustomer): boolean {
    const asks = body.capabilities && Object.keys(body.capabilities as object).length > 0;
    return !!asks || !!c?.requested.size;
  }

  function apply(c: FakeCustomer, body: Record<string, unknown>): Response | null {
    if (Array.isArray(body.tosAcceptances) && body.tosAcceptances.length === 0) return error(400, 'invalid_request', 'Invalid customer data provided.');
    if (Array.isArray(body.taxAttestations) && body.taxAttestations.length === 0) return error(400, 'invalid_request', 'Invalid customer data provided.');
    for (const t of (body.tosAcceptances as Record<string, unknown>[] | undefined) ?? []) {
      if (t.language !== 'en') return error(400, 'unsupported_tos_language', `Terms of Service version '${String(t.versionId)}' is not published in language '${String(t.language)}'.`);
    }
    const individual = (body.individual as Record<string, unknown> | undefined) ?? {};
    const address = individual.address as Record<string, unknown> | undefined;
    if (address && address.countryCode !== 'US') return error(400, 'invalid_request', 'Invalid customer data provided.');
    const certifiedChange = ['firstName', 'lastName', 'fullSsn'].some((k) => individual[k] !== undefined && individual[k] !== c.fields[k]);
    Object.assign(c.fields, individual);
    for (const cap of Object.keys((body.capabilities as object | undefined) ?? {})) c.requested.add(cap);
    if (body.tosAcceptances) c.tos = true;
    if (body.taxAttestations) c.w9 = true;
    else if (certifiedChange && c.w9) c.w9 = false;
    if (!c.blocked && outcomeOf(c.fields) === 'block') c.blocked = true;
    return null;
  }

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    seen.push({ method, path: url.pathname, headers, body });
    if (url.host !== host) problems.push(`host ${url.host}`);
    if (init?.redirect !== 'manual') problems.push('redirect not manual');
    if (!/^\/platform\/v2\/customers(\/[^/]+)?$/.test(url.pathname)) problems.push(`path ${url.pathname}`);
    await checkJwt(method, url, headers.authorization);
    if (failures && failures.count > 0) {
      failures.count--;
      return failures.response();
    }

    const id = url.pathname.split('/')[4];
    const key = headers['x-idempotency-key'];
    const used = method === 'POST' && key ? creates.get(key) : undefined;
    if (used) return used.body === init?.body ? json(used.answer, 201) : error(422, 'idempotency_error', 'Idempotency key already used.');
    if (method === 'POST' && !id) {
      if (!body || body.type !== 'individual') return error(400, 'invalid_request', 'Invalid customer creation request.');
      const ip = (body.compliance as Record<string, unknown> | undefined)?.requesterIpAddress;
      if (needsIp(body) && !ip) return error(400, 'invalid_request', 'Invalid customer data provided.');
      const c: FakeCustomer = {
        id: `customer_${crypto.randomUUID()}`,
        requested: new Set(),
        fields: {},
        tos: false,
        w9: false,
        blocked: false,
        deleted: false,
        createdAt: '2026-11-27T17:24:22.61Z',
      };
      const refused = apply(c, body);
      if (refused) return refused;
      customers.set(c.id, c);
      const answer = customerJson(c);
      if (key && typeof init?.body === 'string') creates.set(key, { body: init.body, answer });
      if (lost) {
        const r = lost();
        lost = null;
        return r;
      }
      return json(answer, 201);
    }
    const c = id ? customers.get(id) : undefined;
    if (!c || c.deleted) return error(404, 'not_found', 'Customer not found.');
    if (method === 'GET') return json(customerJson(c));
    if (method === 'PUT') {
      const ip = (body?.compliance as Record<string, unknown> | undefined)?.requesterIpAddress;
      if (needsIp(body ?? {}, c) && !ip) return error(400, 'invalid_request', 'Invalid customer data provided.');
      const refused = apply(c, body ?? {});
      if (refused) return refused;
      return json(customerJson(c));
    }
    if (method === 'DELETE') {
      c.deleted = true;
      return new Response(null, { status: 204 });
    }
    return error(405, 'invalid_request', 'Method not allowed.');
  }) as typeof fetch;

  return {
    fetchFn,
    seen,
    problems,
    customers,
    failNext(count, response) {
      failures = { count, response };
    },
    loseNextCreate(answer) {
      lost = answer;
    },
    block(id) {
      const c = customers.get(id);
      if (c) c.blocked = true;
    },
  };
}

/** A signed webhook delivery, as CDP signs it: `t=…,v0=hex(HMAC-SHA256(secret, "{t}.{body}"))`. */
export async function signedDelivery(secret: string, body: unknown, t: number, eventType: string) {
  const raw = JSON.stringify(body);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${raw}`))).toString('hex');
  const headers: Record<string, string> = {
    'x-webhook-signature': `t=${t},v0=${mac},h=content-type x-event-id x-event-type,v1=${'0'.repeat(64)}`,
    'x-event-type': eventType,
    'x-event-id': crypto.randomUUID(),
    'content-type': 'application/json',
  };
  return { rawBody: raw, header: (name: string) => headers[name.toLowerCase()] ?? null, headers };
}

/** Sandbox magic values only (`customers-kyc/requirements.md`, "Testing in sandbox"). */
export function magicIndividual(kind: 'approve' | 'decline' | 'block') {
  const ssn = { approve: '000-00-0000', decline: '000-00-0001', block: '000-00-0002' }[kind];
  const word = { approve: 'MagicApprove', decline: 'MagicDecline', block: 'MagicBlock' }[kind];
  return {
    firstName: word,
    lastName: word,
    dateOfBirth: { year: '1919', month: '01', day: { approve: '01', decline: '02', block: '03' }[kind] },
    fullSsn: ssn,
    email: `magic-${kind}@example.com`,
    phoneNumber: { approve: '+15555550100', decline: '+15555550101', block: '+15555550102' }[kind],
    address: { line1: word, city: word, state: 'MA', postCode: { approve: '00000', decline: '00001', block: '00002' }[kind] },
    purposeOfAccount: 'online_payments',
    sourceOfFunds: 'salary',
  };
}
