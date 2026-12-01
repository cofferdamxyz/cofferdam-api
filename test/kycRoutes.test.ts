// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `/v1/kyc/*` (workspace decision 0103 rules 2 and 9) with the SDK-made v2
 * fixture tokens, the engine on node:sqlite in place of `KycDO`, and the fake
 * CDP with the Sandbox's magic values: the flag, the gate, the tiers, the
 * flow, the webhook, one profile under concurrent starts, the checkpoints'
 * flag, and the whole plane with the console recorded.
 */

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { p256 } from '@noble/curves/p256';
import { Hono } from 'hono';
import { hexToBytes, sha256, type Address, type Hex } from 'viem';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env.js';
import { sessionChain } from '../src/routes/deviceGate.js';
import { createKycRoutes, KYC_MAX_BODY, KYC_MAX_WEBHOOK } from '../src/routes/kyc.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { CdpApiError } from '../src/services/cdp/client.js';
import { TIER } from '../src/services/ceremony.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { CDP_CUSTOMERS_SANDBOX_BASE, cdpCustomersAdapter } from '../src/services/kyc/cdpCustomers.js';
import { enforceKyc, kycEnforced } from '../src/services/kyc/checkpoints.js';
import { kycDepsOf, kycIdentityOf, kycPortOf } from '../src/services/kyc/config.js';
import { kycRouter, uniquenessOf, type KycDeps } from '../src/services/kyc/core.js';
import { createKycEngine, KYC_MAX_WAITING, kycFailureOf, type KycFailure, type KycPort } from '../src/services/kyc/engine.js';
import { sqlKycStore } from '../src/services/kyc/store.js';
import { KycInputError, type KycAdapter, type KycView } from '../src/services/kyc/types.js';
import type { ReplayStore } from '../src/services/popReplayStore.js';
import { popAth } from '../src/services/sessionAttestation.js';
import { fakeCdpCustomers, KEY_ID, magicIndividual, signedDelivery, testKey, TOS_URL, TOS_VERSION, type FakeCdp, type TestKey } from './fixtures/kyc/fakeCdpCustomers.js';
import v1 from './fixtures/sdk-attestations.json';
import v2 from './fixtures/sdk-attestations-v2.json';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {},
}));

const ACCOUNT = v2.account as Address;
const OTHER = '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd';
const NOW = v2.issuedAt + 1_000;
const NOW_S = Math.floor(NOW / 1000);
const fx = v2.tokens.p256;
const IP = '203.0.113.10';
const SECRET = 'whsec-test-0123456789abcdef';
const IDENTITY_KEY = 'i'.repeat(40);
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: ACCOUNT, tier: TIER.High };
const AT = new Date(NOW - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const W9 = { isExemptBackupWithholding: false, edeliveryConsent: true, acceptedAt: AT };
const TOS = [{ versionId: TOS_VERSION, language: 'en', acceptedAt: AT }];

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));

function signProof(opts: { htm: string; htu: string; token: string }): string {
  const priv = hexToBytes(v2.devicePrivateKey as Hex);
  const pub = p256.getPublicKey(priv, false);
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256', x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)) } };
  const payload = { htm: opts.htm, htu: opts.htu, iat: NOW_S, jti: b64url(crypto.getRandomValues(new Uint8Array(16))), ath: popAth(opts.token) };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  return `${input}.${b64url(p256.sign(hexToBytes(sha256(new TextEncoder().encode(input))), priv).toCompactRawBytes())}`;
}

function memoryReplay(): ReplayStore {
  const seen = new Set<string>();
  return {
    claim(jkt, key) {
      const k = `${jkt}|${key}`;
      if (seen.has(k)) return Promise.resolve(false);
      seen.add(k);
      return Promise.resolve(true);
    },
  };
}

function memoryStore() {
  const db = new DatabaseSync(':memory:');
  const store = sqlKycStore({
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  });
  return { db, store };
}

let key: TestKey;
beforeAll(async () => {
  key = await testKey();
});

const lines: string[] = [];
beforeEach(() => {
  lines.length = 0;
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.name} ${a.message} ${a.stack ?? ''}` : JSON.stringify(a))).join(' '));
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

const limiter = (allow: (k: string) => boolean): RateLimit => ({ limit: ({ key: k }: { key: string }) => Promise.resolve({ success: allow(k) }) }) as unknown as RateLimit;

function harness(opts: { env?: Partial<Env>; authority?: AuthorityCheck | ((n: number) => AuthorityCheck); port?: KycPort | null; taxAttestation?: boolean } = {}) {
  const cdp: FakeCdp = fakeCdpCustomers({ key, nowSeconds: NOW_S });
  const adapter = cdpCustomersAdapter(
    { apiKeyId: KEY_ID, apiKeySecret: key.apiKeySecret, baseUrl: CDP_CUSTOMERS_SANDBOX_BASE, webhookSecrets: [SECRET], taxAttestation: opts.taxAttestation ?? true, allowLive: false },
    { fetch: cdp.fetchFn, now: () => NOW },
  );
  const { db, store } = memoryStore();
  const deps: KycDeps = { store, router: kycRouter([adapter]), now: () => NOW };
  const engine = createKycEngine(() => Promise.resolve(deps));
  let reads = 0;
  const routes = createKycRoutes({
    now: () => NOW,
    authorityCheck: () => {
      reads++;
      return Promise.resolve(typeof opts.authority === 'function' ? opts.authority(reads) : (opts.authority ?? HIGH));
    },
    authorityMemo: createAuthorityMemo(),
    port: () => (opts.port === undefined ? engine : opts.port),
    adapters: () => [adapter],
    replayStore: (() => {
      const r = memoryReplay();
      return () => r;
    })(),
  });
  const app = new Hono<{ Bindings: Env }>();
  app.route('/v1/kyc', routes);
  const env = { ENVIRONMENT: 'staging', KYC_ENABLED: 'true', KYC_IDENTITY_KEY: IDENTITY_KEY, ...opts.env } as Env;

  async function send(path: string, body: unknown, o: { token?: string | null; proof?: string | null; ip?: string | null; headers?: Record<string, string>; method?: string } = {}) {
    const url = `${v2.origin}/v1/kyc${path}`;
    const token = o.token === undefined ? fx.slow : o.token;
    const method = o.method ?? 'POST';
    const headers: Record<string, string> = { 'content-type': 'application/json', ...o.headers };
    if (o.ip !== null) headers['cf-connecting-ip'] = o.ip ?? IP;
    if (token) {
      headers.authorization = `DPoP ${token}`;
      if (o.proof !== null) headers.dpop = o.proof ?? signProof({ htm: method, htu: url, token });
    }
    const res = await app.request(url, { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }, env);
    const raw = await res.text();
    return { status: res.status, body: (raw ? JSON.parse(raw) : {}) as Record<string, unknown>, headers: res.headers };
  }
  const start = (o = {}) => send('/start', { account: ACCOUNT, taxIdCountry: 'US' }, { token: fx.fast, ...o });
  const submit = (form: unknown, o = {}) => send('/submit', { account: ACCOUNT, form }, o);
  async function approve(individual: Record<string, unknown> = magicIndividual('approve')) {
    await start();
    await submit({ individual, taxAttestation: W9 });
    return submit({ tosAcceptances: TOS });
  }
  const onlyCustomer = () => [...cdp.customers.values()][0]!;
  return { cdp, db, store, deps, engine, env, send, start, submit, approve, onlyCustomer, reads: () => reads };
}

describe('the flag', () => {
  it('answers 404 on every route unless KYC_ENABLED is exactly "true"', async () => {
    for (const KYC_ENABLED of [undefined, 'false', 'TRUE', '1']) {
      const t = harness({ env: { KYC_ENABLED } });
      for (const p of ['/start', '/status', '/submit', '/reset', '/forget', '/webhooks/cdp']) {
        expect(await t.send(p, { account: ACCOUNT })).toMatchObject({ status: 404, body: { ok: false, error: 'not_found' } });
      }
      expect((await t.send('/webhooks/cdp', null, { method: 'GET', token: null })).status).toBe(404);
      expect(t.cdp.seen).toHaveLength(0);
    }
  });
});

describe('the gate', () => {
  it('needs a device-bound session for the body account, with its proof, once', async () => {
    const t = harness();
    expect(await t.start({ token: null })).toMatchObject({ status: 401, body: { error: 'attestation_required' } });
    expect(await t.start({ proof: null })).toMatchObject({ status: 401, body: { error: 'proof_required' } });
    expect((await t.send('/status', { account: OTHER })).status).toBe(401);
    const proof = signProof({ htm: 'POST', htu: `${v2.origin}/v1/kyc/status`, token: fx.fast });
    expect((await t.send('/status', { account: ACCOUNT }, { token: fx.fast, proof })).status).toBe(200);
    expect(await t.send('/status', { account: ACCOUNT }, { token: fx.fast, proof })).toMatchObject({ status: 401, body: { error: 'proof_rejected' } });
    expect(t.cdp.seen).toHaveLength(0);
  });

  it('never takes a v1 bearer token', async () => {
    const t = harness();
    expect((await t.send('/status', { account: v1.fields.accountAddress }, { token: v1.p256.token, proof: null })).status).toBe(401);
  });

  it('submit and forget step up; start, status and reset take the fast token', async () => {
    const t = harness();
    expect((await t.start()).status).toBe(200);
    for (const p of ['/status', '/reset']) expect((await t.send(p, { account: ACCOUNT }, { token: fx.fast })).status).toBe(200);
    expect(await t.submit({ individual: magicIndividual('approve') }, { token: fx.fast })).toMatchObject({ status: 401, body: { error: 'step_up_required' } });
    expect(await t.send('/forget', { account: ACCOUNT }, { token: fx.fast })).toMatchObject({ status: 401, body: { error: 'step_up_required' } });
    expect(t.cdp.seen.some((r) => r.body?.individual && Object.keys(r.body.individual).length > 0) || t.cdp.seen.some((r) => r.method === 'DELETE')).toBe(false);
  });

  it('needs an active High, read live on a slow route and remembered on a fast one', async () => {
    for (const authority of [{ status: 'not_found' }, { status: 'account_not_deployed' }, { ...HIGH, tier: 1 }] as AuthorityCheck[]) {
      expect(await harness({ authority }).start()).toMatchObject({ status: 401, body: { reason: 'authority' } });
    }
    expect(await harness({ authority: { status: 'check_failed', message: 'node https://rpc/key' } }).start()).toMatchObject({ status: 503, body: { error: 'authority_check_unavailable' } });
    // Active once (remembered), then revoked: the fast route still answers, the slow ones do not.
    const t = harness({ authority: (n) => (n === 1 ? HIGH : { status: 'not_found' }) });
    expect((await t.start()).status).toBe(200);
    expect((await t.send('/status', { account: ACCOUNT }, { token: fx.fast })).status).toBe(200);
    expect((await t.submit({ individual: magicIndividual('approve') })).status).toBe(401);
    expect((await t.send('/forget', { account: ACCOUNT })).status).toBe(401);
  });

  it('a start with a form steps up as a submit does, and reaches an adapter that takes one', async () => {
    const start = vi.fn<KycPort['start']>(() => Promise.resolve({ ok: false, error: 'input', code: 'bad_fields', fields: ['form'] }));
    const t = harness();
    const u = harness({ port: { ...t.engine, start } });
    const body = { account: ACCOUNT, taxIdCountry: 'BR', form: { taxId: 'magic' } };
    expect(await u.send('/start', body, { token: fx.fast })).toMatchObject({ status: 401, body: { error: 'step_up_required' } });
    expect(start).not.toHaveBeenCalled();
    expect((await u.send('/start', body)).status).toBe(400);
    expect(start.mock.calls[0]![1]).toEqual({ subject: 'individual', taxIdCountry: 'BR', form: '{"taxId":"magic"}' });
    for (const form of [null, [], 'x']) expect((await u.send('/start', { ...body, form })).status).toBe(400);
    // CDP needs none.
    expect(await t.send('/start', { account: ACCOUNT, taxIdCountry: 'US', form: {} })).toMatchObject({ status: 400, body: { error: 'bad_fields', fields: ['form'] } });
  });

  it('a start with a form reads the authority live, as a submit does', async () => {
    const start = vi.fn<KycPort['start']>();
    const t = harness({ authority: (n) => (n === 1 ? HIGH : { status: 'not_found' }) });
    expect((await t.send('/status', { account: ACCOUNT })).status).toBe(200); // remembered
    const spy = vi.spyOn(t.engine, 'start').mockImplementation(start);
    expect((await t.send('/start', { account: ACCOUNT, taxIdCountry: 'US', form: {} })).status).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });

  it('serves Base Sepolia on development and staging, and Base otherwise', async () => {
    for (const ENVIRONMENT of ['development', 'staging'] as const) {
      expect(sessionChain({ ENVIRONMENT })).toBe(84532);
      expect((await harness({ env: { ENVIRONMENT } }).send('/status', { account: ACCOUNT })).status).toBe(200);
    }
    expect(sessionChain({ ENVIRONMENT: 'production' })).toBe(8453);
  });

  it('takes a session of the chain the environment serves only', async () => {
    // The fixture's session names Base Sepolia: good on staging, never on a production plane, whatever Base answers.
    for (const ENVIRONMENT of ['production', undefined, 'Staging'] as unknown as Env['ENVIRONMENT'][]) {
      const t = harness({ env: { ENVIRONMENT } });
      expect(await t.send('/status', { account: ACCOUNT })).toMatchObject({ status: 401, body: { reason: 'chain' } });
      expect(t.reads()).toBe(0);
    }
  });

  it('refuses a body out of shape, too large, or with a key of its own', async () => {
    const t = harness();
    for (const body of ['{', '[]', '"x"', {}, { account: '0x12' }, { account: ACCOUNT, returnUrl: 'https://evil.example' }, { account: ACCOUNT, taxIdCountry: 'US', subject: 'robot' }, { account: ACCOUNT }, { account: ACCOUNT, taxIdCountry: 'US', locale: '../x' }]) {
      expect((await t.send('/start', body)).status).toBe(400);
    }
    const big = JSON.stringify({ account: ACCOUNT, form: { x: 'y'.repeat(KYC_MAX_BODY) } });
    expect((await t.send('/submit', big)).status).toBe(413);
    for (const form of [null, [], 'x', undefined]) expect((await t.submit(form)).status).toBe(400);
    expect(t.cdp.seen).toHaveLength(0);
  });

  it('limits globally and per IP before the body, and per account only after the gate', async () => {
    const t = harness({ env: { KYC_GLOBAL_RL: limiter(() => false) } });
    expect((await t.send('/status', '{')).status).toBe(429);
    const u = harness({ env: { KYC_IP_RL: limiter(() => false) } });
    expect((await u.send('/status', '{')).status).toBe(429);
    const seen: string[] = [];
    const record = limiter((k) => (seen.push(k), true));
    const w = harness({ env: { KYC_RL: record, KYC_WRITE_RL: record } });
    await w.start({ token: null });
    expect(seen).toEqual([]);
    await w.start();
    await w.send('/status', { account: ACCOUNT });
    expect(seen).toEqual([`kyc-write:${ACCOUNT.toLowerCase()}`, `kyc:${ACCOUNT.toLowerCase()}`]);
  });

  it('a fault of ours, or an object that does not answer, is 503 by name', async () => {
    const t = harness();
    const bad = (code: string): KycPort => ({ ...t.engine, status: () => Promise.resolve({ ok: false, error: 'input', code, fields: [] }) });
    for (const code of ['unknown_adapter', 'bad_identity', 'bad_profile']) {
      expect(await harness({ port: bad(code) }).send('/status', { account: ACCOUNT })).toMatchObject({ status: 503, body: { error: 'kyc_unavailable' } });
    }
    const rpc = () => Promise.reject(new Error('rpc says 000-00-0000'));
    const down = harness({ port: { start: rpc, submit: rpc, status: rpc, reset: rpc, forget: rpc, hint: rpc, check: rpc } });
    for (const [p, body] of [['/start', { taxIdCountry: 'US' }], ['/status', {}], ['/reset', {}], ['/submit', { form: {} }], ['/forget', {}]] as const) {
      expect(await down.send(p, { account: ACCOUNT, ...body })).toMatchObject({ status: 503, body: { ok: false, error: 'kyc_unavailable' } });
    }
    expect(lines.join('\n')).not.toContain('000-00');
  });

  it('answers 503 without the object or the identity key', async () => {
    expect(await harness({ port: null }).start()).toMatchObject({ status: 503, body: { error: 'kyc_unprovisioned' } });
    expect(await harness({ env: { KYC_IDENTITY_KEY: 'short' } }).start()).toMatchObject({ status: 503, body: { error: 'kyc_unconfigured' } });
  });
});

describe('the flow', () => {
  it('start, the fields, the ToS from its URL, approved; the IP is the edge one', async () => {
    const t = harness();
    expect(await t.send('/status', { account: ACCOUNT })).toMatchObject({ status: 200, body: { status: 'none', adapter: null, next: { kind: 'none' } } });
    const started = await t.start();
    expect(started.headers.get('cache-control')).toBe('no-store');
    expect(started.body).toMatchObject({ ok: true, status: 'pending', adapter: 'cdp-customers', taxIdCountry: 'US', next: { kind: 'form', taxForms: ['us_w9'] } });
    const fields = await t.submit({ individual: magicIndividual('approve'), taxAttestation: W9 });
    expect(fields.body.next).toEqual({ kind: 'form', fields: [], terms: [{ versionId: TOS_VERSION, languages: ['en'], url: TOS_URL }], taxForms: [] });
    const done = await t.submit({ tosAcceptances: TOS });
    expect(done.body).toEqual({ ok: true, status: 'approved', adapter: 'cdp-customers', taxIdCountry: 'US', updatedAt: NOW, next: { kind: 'none' } });
    for (const r of t.cdp.seen.filter((x) => x.method === 'PUT')) expect(r.body!.compliance).toEqual({ requesterIpAddress: IP });
    expect(t.cdp.problems).toEqual([]);
    // Never the provider's id.
    for (const r of [started, fields, done]) expect(JSON.stringify(r.body)).not.toContain('customer_');
  });

  it('no row, answer or log line holds a value of the form, the account or the IP', async () => {
    const t = harness();
    const bodies = [(await t.start()).body];
    bodies.push((await t.submit({ individual: { ...magicIndividual('approve'), email: 'not an email', fullSsn: '000-00-000X' } })).body);
    bodies.push((await t.approve()).body);
    bodies.push((await t.send('/status', { account: ACCOUNT })).body);
    const rows = JSON.stringify(t.db.prepare('SELECT identity, adapter, profile_id, status, tax_id_country FROM kyc_records').all());
    for (const text of [rows, lines.join('\n'), JSON.stringify(bodies)]) {
      for (const v of ['MagicApprove', 'magic-approve', '000-00', '+15555550100', '1919', 'not an email', IP, ACCOUNT.slice(2).toLowerCase()]) expect(text.toLowerCase()).not.toContain(v.toLowerCase());
    }
    expect(lines.join('\n')).not.toContain('customer_');
    expect(rows).toContain((await kycIdentityOf(t.env, ACCOUNT))!);
  });

  it('a bad form names fields only; a decline is retry; a block is blocked with nothing to do', async () => {
    const t = harness();
    await t.start();
    const bad = await t.submit({ individual: { fullSsn: '000-00-000X' }, taxAttestation: W9 });
    expect(bad).toMatchObject({ status: 400, body: { ok: false, error: 'bad_fields', fields: ['individual.fullSsn'] } });
    expect((await t.submit({ individual: { ...magicIndividual('approve'), fullSsn: '000-00-0001' }, taxAttestation: W9, tosAcceptances: TOS })).body.status).toBe('retry');
    expect((await t.send('/reset', { account: ACCOUNT })).body).toMatchObject({ status: 'retry', next: { kind: 'form' } });
    expect((await t.submit({ individual: { fullSsn: '000-00-0002' }, taxAttestation: W9 })).body).toMatchObject({ status: 'blocked', next: { kind: 'none' } });
    expect((await t.start()).body).toMatchObject({ status: 'blocked', next: { kind: 'none' } });
  });

  it('maps refusals: no provider, not started, already verified, the provider down, the W-9 off', async () => {
    const t = harness();
    expect(await t.send('/start', { account: ACCOUNT, taxIdCountry: 'MX' })).toMatchObject({ status: 422, body: { error: 'no_provider' } });
    expect(await t.send('/start', { account: ACCOUNT, taxIdCountry: 'US', subject: 'company' })).toMatchObject({ status: 422, body: { error: 'no_provider' } });
    expect(await t.submit({ tosAcceptances: TOS })).toMatchObject({ status: 409, body: { error: 'not_started' } });
    expect(await t.start({ ip: null })).toMatchObject({ status: 400, body: { error: 'requester_ip_required' } });
    await t.approve();
    expect(await t.submit({ individual: { email: 'magic-approve@example.com' } })).toMatchObject({ status: 409, body: { error: 'already_verified' } });
    t.cdp.failNext(2, () => new Response('{"errorType":"internal","errorMessage":"000-00-0000"}', { status: 500 }));
    expect(await t.send('/status', { account: ACCOUNT })).toMatchObject({ status: 503, body: { error: 'kyc_unavailable' } });
    const off = harness({ taxAttestation: false });
    await off.start();
    expect(await off.submit({ individual: magicIndividual('approve'), taxAttestation: W9 })).toMatchObject({ status: 400, body: { error: 'tax_attestation_disabled' } });
    expect(off.cdp.seen.filter((r) => r.method === 'PUT')).toHaveLength(1); // the start's own
  });

  it('forget deletes the customer and the record, and keeps a block', async () => {
    const t = harness();
    await t.approve();
    expect((await t.send('/forget', { account: ACCOUNT })).body).toEqual({ ok: true, removed: true });
    expect(t.onlyCustomer().deleted).toBe(true);
    expect((await t.send('/status', { account: ACCOUNT })).body.status).toBe('none');
    const b = harness();
    await b.approve();
    b.cdp.block(b.onlyCustomer().id);
    expect((await b.send('/forget', { account: ACCOUNT })).body).toEqual({ ok: true, removed: false });
    expect((await b.start()).body.status).toBe('blocked');
  });
});

describe('the engine', () => {
  it('concurrent starts for one identity open one profile; another identity is not held up', async () => {
    const t = harness();
    const a = (await kycIdentityOf(t.env, ACCOUNT))!;
    const b = (await kycIdentityOf(t.env, OTHER))!;
    const input = { subject: 'individual' as const, taxIdCountry: 'US' };
    const replies = await Promise.all([...Array(5).keys()].map((n) => t.engine.start(n === 4 ? b : a, input, { requesterIp: IP })));
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(t.cdp.seen.filter((r) => r.method === 'POST')).toHaveLength(2);
    expect(t.cdp.customers.size).toBe(2);
  });

  it('a start lost at any step is found by the next, after an eviction too', async () => {
    const t = harness();
    vi.spyOn(t.store, 'put').mockRejectedValueOnce(new Error('storage full'));
    expect((await t.start()).status).toBe(503); // made at the provider, not recorded
    expect(await t.store.get((await kycIdentityOf(t.env, ACCOUNT))!)).toBeNull();
    // A new engine: the object's memory is gone.
    const again = createKycEngine(() => Promise.resolve(t.deps));
    expect(await again.start((await kycIdentityOf(t.env, ACCOUNT))!, { subject: 'individual', taxIdCountry: 'us' }, { requesterIp: '203.0.113.77' })).toMatchObject({ ok: true, answer: { status: 'pending' } });
    expect(t.cdp.customers.size).toBe(1);
    expect(t.onlyCustomer().deleted).toBe(false);
  });

  it('forget then start opens a fresh customer', async () => {
    const t = harness();
    await t.approve();
    await t.send('/forget', { account: ACCOUNT });
    expect((await t.start()).body.status).toBe('pending');
    expect([...t.cdp.customers.values()].map((c) => c.deleted)).toEqual([true, false]);
  });

  it('every call for one identity waits its turn: start, submit, status, reset, forget, hint, check', async () => {
    const { store } = memoryStore();
    const open: string[] = [];
    let overlap = 0;
    const turn = async <T>(name: string, v: T): Promise<T> => {
      if (open.length) overlap++;
      open.push(name);
      await new Promise((res) => setTimeout(res, 3));
      open.pop();
      return v;
    };
    const view: KycView = { profileId: 'p', status: 'pending', next: { kind: 'none' } };
    const a: KycAdapter = {
      id: 'pods-hosted',
      subject: 'individual',
      dedupesTaxId: true,
      covers: () => true,
      start: () => turn('start', view),
      submit: () => turn('submit', view),
      status: () => turn('status', view),
      reset: () => turn('reset', view),
      remove: () => turn('remove', undefined),
      verifyWebhook: () => Promise.resolve(null),
    };
    const e = createKycEngine(() => Promise.resolve({ store, router: kycRouter([a]), now: () => NOW }));
    const id = 'a'.repeat(64);
    const input = { subject: 'individual' as const, taxIdCountry: 'BR' };
    await e.start(id, input, {});
    const calls: [string, () => Promise<unknown>][] = [
      ['start', () => e.start(id, input, {})],
      ['submit', () => e.submit(id, '{}', {})],
      ['status', () => e.status(id)],
      ['reset', () => e.reset(id, {})],
      ['hint', () => e.hint('pods-hosted', 'p')],
      ['check', () => e.check('award', id)],
      ['forget', () => e.forget(id)],
    ];
    for (const [name, call] of calls) {
      overlap = 0;
      await Promise.all([call(), e.status(id)]);
      expect([name, overlap]).toEqual([name, 0]);
      await e.start(id, input, {});
      overlap = 0;
      await Promise.all([e.status(id), call()]);
      expect([name, overlap]).toEqual([name, 0]);
      await e.start(id, input, {});
    }
  });

  it('refuses the ninth call waiting on one identity, and recovers', async () => {
    let release: (v: KycView | null) => void = () => undefined;
    const held = new Promise<KycView | null>((r) => (release = r));
    const slow: KycAdapter = {
      id: 'pods-hosted',
      subject: 'individual',
      dedupesTaxId: true,
      covers: () => true,
      start: () => Promise.resolve({ profileId: 'p', status: 'pending', next: { kind: 'hosted', url: 'https://kyc.example/p' } }),
      status: () => held,
      reset: () => Promise.resolve(null),
      verifyWebhook: () => Promise.resolve(null),
    };
    const { store } = memoryStore();
    const engine = createKycEngine(() => Promise.resolve({ store, router: kycRouter([slow]), now: () => NOW }));
    const id = 'a'.repeat(64);
    // A hosted adapter plugs in with no change: its page comes back as `next`.
    expect(await engine.start(id, { subject: 'individual', taxIdCountry: 'BR' }, {})).toMatchObject({ ok: true, answer: { adapter: 'pods-hosted', taxIdCountry: 'BR', next: { kind: 'hosted', url: 'https://kyc.example/p' } } });
    const waiting = [...Array(KYC_MAX_WAITING).keys()].map(() => engine.status(id));
    expect(await engine.status(id)).toEqual({ ok: false, error: 'unavailable', name: 'KycBusy' });
    expect(await engine.check('award', id)).toEqual({ ok: false, reason: 'unavailable' });
    release({ profileId: 'p', status: 'approved', next: { kind: 'none' } });
    expect((await Promise.all(waiting)).every((r) => r.ok)).toBe(true);
    // The queue empties: a full round again, then once more.
    for (let n = 0; n < 2; n++) expect((await Promise.all([...Array(KYC_MAX_WAITING).keys()].map(() => engine.status(id)))).every((r) => r.ok)).toBe(true);
    expect(await engine.check('award', id)).toMatchObject({ ok: true, record: { status: 'approved' } });
  });

  it('a failure carries codes and names, never a message of the provider or the parser', async () => {
    expect(kycFailureOf(new CdpApiError(500, 'has 000-00-0000', undefined, 'x'))).toEqual({ ok: false, error: 'unavailable', name: 'cdp_500_error' });
    expect(kycFailureOf(new KycInputError('provider_refused', [], 'SSN 000-00-0000'))).toEqual({ ok: false, error: 'input', code: 'provider_refused', fields: [] });
    expect(kycFailureOf(new TypeError('000-00-0000'))).toEqual({ ok: false, error: 'unavailable', name: 'TypeError' });
    const t = harness();
    expect(await t.engine.submit('a'.repeat(64), '{"fullSsn":"000-00-0000"', {})).toEqual({ ok: false, error: 'input', code: 'bad_body', fields: [] });
  });

  it('a refused configuration is unconfigured, and read again on the next call', async () => {
    const { store } = memoryStore();
    const env = { ENVIRONMENT: 'staging' } as Env;
    const engine = createKycEngine(() => kycDepsOf(env, store));
    expect(await engine.status('a'.repeat(64))).toMatchObject({ ok: false, error: 'unconfigured' });
    env.CDP_CUSTOMERS_API_KEY_ID = KEY_ID;
    env.CDP_CUSTOMERS_API_KEY_SECRET = key.apiKeySecret;
    expect(await engine.status('a'.repeat(64))).toMatchObject({ ok: true, answer: { status: 'none' } });
    // Production refuses the Sandbox and the W-9.
    const prod = { ...env, ENVIRONMENT: 'production' } as Env;
    expect(await createKycEngine(() => kycDepsOf(prod, store)).status('a'.repeat(64))).toMatchObject({ error: 'unconfigured' });
    const w9 = { ...prod, CDP_CUSTOMERS_BASE_URL: 'https://api.cdp.coinbase.com/platform', CDP_CUSTOMERS_LIVE: 'true', KYC_CDP_TAX_ATTESTATION: 'true' } as Env;
    expect(await createKycEngine(() => kycDepsOf(w9, store)).status('a'.repeat(64))).toMatchObject({ error: 'unconfigured', name: expect.stringContaining('KYC_CDP_TAX_ATTESTATION') as unknown });
    expect(await uniquenessOf(env)).toBeNull();
  });
});

describe('the webhook', () => {
  it('answers GET and HEAD with 200 for the one source it knows', async () => {
    const t = harness();
    for (const method of ['GET', 'HEAD']) expect((await t.send('/webhooks/cdp', null, { method, token: null })).status).toBe(200);
    for (const s of ['pods', 'constructor', '__proto__', 'toString']) {
      expect((await t.send(`/webhooks/${s}`, null, { method: 'GET', token: null })).status).toBe(404);
      expect((await t.send(`/webhooks/${s}`, {}, { token: null })).status).toBe(404);
    }
  });

  async function deliver(t: ReturnType<typeof harness>, secret: string, body: unknown, event = 'customers.capability.changed') {
    const d = await signedDelivery(secret, body, NOW_S, event);
    return t.send('/webhooks/cdp', d.rawBody, { token: null, headers: d.headers });
  }

  it('a signed delivery makes the record follow the provider; nothing unsigned reaches the object', async () => {
    const t = harness();
    await t.approve();
    t.cdp.block(t.onlyCustomer().id);
    const hint = vi.spyOn(t.engine, 'hint');
    const body = { customerId: t.onlyCustomer().id, capabilities: [{ code: 'transferStablecoin', status: 'inactive' }] };
    expect(await deliver(t, 'wrong', body)).toMatchObject({ status: 401, body: { error: 'invalid_signature' } });
    expect(await t.send('/webhooks/cdp', body, { token: null })).toMatchObject({ status: 401 });
    expect(hint).not.toHaveBeenCalled();
    expect(await deliver(t, SECRET, body)).toMatchObject({ status: 200, body: { ok: true, applied: true } });
    expect((await t.store.get((await kycIdentityOf(t.env, ACCOUNT))!))?.status).toBe('blocked');
    expect(await deliver(t, SECRET, { customerId: 'customer_00000000-0000-4000-8000-000000000000' })).toMatchObject({ status: 200, body: { applied: false } });
  });

  it('has buckets of its own, per IP and in all, before the body', async () => {
    const seen: string[] = [];
    const record = limiter((k) => (seen.push(k), true));
    const t = harness({ env: { KYC_IP_RL: record, KYC_GLOBAL_RL: record } });
    await t.send('/webhooks/cdp', '{}', { token: null });
    expect(seen).toEqual([`kyc-webhook-ip:${IP}`, 'kyc-webhook:global']);
    for (const k of ['KYC_IP_RL', 'KYC_GLOBAL_RL'] as const) expect((await harness({ env: { [k]: limiter(() => false) } }).send('/webhooks/cdp', '{}', { token: null })).status).toBe(429);
  });

  it('a fault in the object is 503, so the provider delivers again', async () => {
    const t = harness();
    const failures: KycFailure[] = [{ ok: false, error: 'input', code: 'anything', fields: [] }, { ok: false, error: 'unconfigured', name: 'x' }];
    for (const f of failures) {
      const u = harness({ port: { ...t.engine, hint: () => Promise.resolve(f) } });
      expect((await deliver(u, SECRET, { customerId: 'customer_00000000-0000-4000-8000-000000000000' })).status).toBe(503);
    }
  });

  it('answers 503 for a redelivery when the provider does not answer, and caps the body', async () => {
    const t = harness();
    await t.approve();
    t.cdp.failNext(2, () => new Response('{}', { status: 502 }));
    expect(await deliver(t, SECRET, { customerId: t.onlyCustomer().id })).toMatchObject({ status: 503, body: { error: 'kyc_unavailable' } });
    expect((await t.send('/webhooks/cdp', 'x'.repeat(KYC_MAX_WEBHOOK + 1), { token: null })).status).toBe(413);
    expect(lines.join('\n')).not.toContain('customer_');
  });
});

describe('the checkpoints', () => {
  it('are off by default, and any value but "false" enforces', async () => {
    for (const v of [undefined, '', 'false', 'False', ' false ']) expect(kycEnforced({ KYC_ENFORCEMENT: v })).toBe(false);
    for (const v of ['true', 'TRUE', 'on', 'flase']) expect(kycEnforced({ KYC_ENFORCEMENT: v })).toBe(true);
    const t = harness();
    expect(await enforceKyc(t.env, 'funding', ACCOUNT, t.engine)).toEqual({ allowed: true, enforced: false });
    expect(t.cdp.seen).toHaveLength(0);
  });

  it('on, pass only approved and fail closed on everything else', async () => {
    const t = harness({ env: { KYC_ENFORCEMENT: 'true' } });
    expect(await enforceKyc(t.env, 'award', ACCOUNT, t.engine)).toEqual({ allowed: false, reason: 'none' });
    await t.start();
    expect(await enforceKyc(t.env, 'award', ACCOUNT, t.engine)).toEqual({ allowed: false, reason: 'pending' });
    await t.approve();
    expect(await enforceKyc(t.env, 'funding', ACCOUNT, t.engine)).toEqual({ allowed: true, enforced: true, taxIdCountry: 'US' });
    expect(await enforceKyc(t.env, 'funding', OTHER, t.engine)).toEqual({ allowed: false, reason: 'none' });
    expect(await enforceKyc({ ...t.env, KYC_ENABLED: 'false' }, 'award', ACCOUNT, t.engine)).toEqual({ allowed: false, reason: 'unavailable' });
    expect(await enforceKyc({ ...t.env, KYC_IDENTITY_KEY: undefined }, 'award', ACCOUNT, t.engine)).toEqual({ allowed: false, reason: 'unavailable' });
    expect(await enforceKyc(t.env, 'award', ACCOUNT, null)).toEqual({ allowed: false, reason: 'unavailable' });
    expect(await enforceKyc(t.env, 'award', ACCOUNT, { ...t.engine, check: () => Promise.reject(new Error('rpc')) })).toEqual({ allowed: false, reason: 'unavailable' });
    t.cdp.block(t.onlyCustomer().id);
    expect(await enforceKyc(t.env, 'award', ACCOUNT, t.engine)).toEqual({ allowed: false, reason: 'blocked' });
  });
});

describe('KycDO', () => {
  it('runs each call through the port under the environment\'s own object', async () => {
    const { KycDO } = await import('../src/services/kycDO.js');
    const db = new DatabaseSync(':memory:');
    const ctx = {
      blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
      // Eager, as the object's own `exec` is.
      storage: {
        sql: {
          exec: (q: string, ...b: unknown[]) => {
            const rows = db.prepare(q).all(...(b as string[]));
            return { toArray: () => rows };
          },
        },
      },
    };
    // The clock stops before the fake reads it: the fake checks each bearer's times to the second.
    vi.useFakeTimers({ toFake: ['Date'] });
    const cdp = fakeCdpCustomers({ key, nowSeconds: Math.floor(Date.now() / 1000) });
    vi.stubGlobal('fetch', cdp.fetchFn);
    try {
      const env = { ENVIRONMENT: 'staging', KYC_IDENTITY_KEY: IDENTITY_KEY, CDP_CUSTOMERS_API_KEY_ID: KEY_ID, CDP_CUSTOMERS_API_KEY_SECRET: key.apiKeySecret, KYC_CDP_TAX_ATTESTATION: 'true' } as unknown as Env;
      const object = new KycDO(ctx as unknown as DurableObjectState, env);
      const names: string[] = [];
      env.KYC_DO = { idFromName: (n: string) => (names.push(n), n), get: () => object } as unknown as NonNullable<Env['KYC_DO']>;
      const port = kycPortOf(env)!;
      const id = (await kycIdentityOf(env, ACCOUNT))!;
      const at = new Date(Date.now() - 5_000).toISOString();
      const w9 = { ...W9, acceptedAt: at };
      expect(await port.status(id)).toMatchObject({ ok: true, answer: { status: 'none' } });
      expect(await port.reset(id, { requesterIp: IP })).toMatchObject({ ok: true, answer: { status: 'none' } });
      expect(cdp.seen).toHaveLength(0);
      expect(await port.start(id, { subject: 'individual', taxIdCountry: 'US' }, { requesterIp: IP })).toMatchObject({ ok: true, answer: { status: 'pending' } });
      expect(await port.submit(id, JSON.stringify({ individual: { ...magicIndividual('approve'), fullSsn: '000-00-0001' }, taxAttestation: w9, tosAcceptances: [{ ...TOS[0], acceptedAt: at }] }), { requesterIp: IP })).toMatchObject({ ok: true, answer: { status: 'retry' } });
      expect(await port.reset(id, { requesterIp: IP })).toMatchObject({ ok: true, answer: { status: 'retry', next: { kind: 'form' } } });
      expect(await port.check('award', id)).toEqual({ ok: false, reason: 'retry' });
      const profile = [...cdp.customers.keys()][0]!;
      expect(await port.hint('cdp-customers', profile)).toEqual({ ok: true, applied: true });
      expect(await port.submit(id, JSON.stringify({ individual: { fullSsn: '000-00-0000' }, taxAttestation: w9 }), { requesterIp: IP })).toMatchObject({ ok: true, answer: { status: 'approved' } });
      expect(await port.check('funding', id)).toMatchObject({ ok: true });
      expect(await port.forget(id)).toEqual({ ok: true, removed: true });
      expect(new Set(names)).toEqual(new Set(['kyc:staging']));
      expect(cdp.problems).toEqual([]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('the port', () => {
  it('calls the object\'s method of the same name with the same arguments', async () => {
    const calls: unknown[][] = [];
    const stub = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => (calls.push([name, ...args]), Promise.resolve('ok')) });
    const port = kycPortOf({ ENVIRONMENT: 'staging', KYC_DO: { idFromName: (n: string) => n, get: () => stub } as unknown as Env['KYC_DO'] })! as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    for (const name of ['start', 'submit', 'reset']) await port[name]!('id', 'x', { requesterIp: IP });
    for (const name of ['status', 'forget']) await port[name]!('id');
    for (const name of ['hint', 'check']) await port[name]!('a', 'b');
    expect(calls).toEqual([
      ...['start', 'submit', 'reset'].map((n) => [n, 'id', 'x', { requesterIp: IP }].slice(0, n === 'reset' ? 3 : 4)),
      ['status', 'id'],
      ['forget', 'id'],
      ['hint', 'a', 'b'],
      ['check', 'a', 'b'],
    ]);
  });

  it('names the object by its environment', async () => {
    const names: string[] = [];
    const ns = { idFromName: (n: string) => (names.push(n), n), get: () => ({ status: () => Promise.resolve('ok') }) } as unknown as Env['KYC_DO'];
    for (const ENVIRONMENT of ['staging', 'production'] as const) await kycPortOf({ ENVIRONMENT, KYC_DO: ns })!.status('id');
    expect(names).toEqual(['kyc:staging', 'kyc:production']);
  });
});

describe('the identity key', () => {
  it('hashes the account under its own key, whatever its case', async () => {
    const env = { KYC_IDENTITY_KEY: IDENTITY_KEY };
    const id = await kycIdentityOf(env, ACCOUNT);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(await kycIdentityOf(env, ACCOUNT.toUpperCase().replace('0X', '0x'))).toBe(id);
    expect(await kycIdentityOf({ KYC_IDENTITY_KEY: 'j'.repeat(40) }, ACCOUNT)).not.toBe(id);
    expect(await kycIdentityOf({}, ACCOUNT)).toBeNull();
    expect(kycPortOf({ ENVIRONMENT: 'staging' })).toBeNull();
  });
});

describe('wrangler.jsonc', () => {
  it('carries the W-9 var beside ENVIRONMENT "staging" only, and the uniqueness flag nowhere', () => {
    // Whole-line comments only: no value in the file spans lines.
    const config = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    const vars = [...config.matchAll(/"(ENVIRONMENT|KYC_[A-Z_]+)":\s*"([^"]*)"/g)].map((m) => [m[1], m[2]]);
    const value = (name: string) => vars.filter(([k]) => k === name).map(([, v]) => v);
    expect(value('ENVIRONMENT')).toHaveLength(1);
    if (value('KYC_CDP_TAX_ATTESTATION').some((v) => v !== 'false')) expect(value('ENVIRONMENT')).toEqual(['staging']);
    expect(value('KYC_UNIQUENESS_ENABLED')).toEqual([]);
  });
});

describe('the whole plane', () => {
  it('mounts the routes, off by default, and logs neither the account nor the form', async () => {
    const { default: plane } = await import('../src/index.js');
    const url = `${v2.origin}/v1/kyc/submit`;
    const form = { individual: magicIndividual('approve') };
    const init = { method: 'POST', body: JSON.stringify({ account: ACCOUNT, form }), headers: { 'content-type': 'application/json', 'cf-connecting-ip': IP } };
    const off = await plane.request(url, init, { ENVIRONMENT: 'staging' } as Env);
    expect(off.status).toBe(404);
    const on = await plane.request(url, init, { ENVIRONMENT: 'staging', KYC_ENABLED: 'true' } as Env);
    expect(on.status).toBe(401);
    // A handler that throws says nothing of what it was given.
    const broken = createKycRoutes({
      now: () => {
        throw new Error('000-00-0000');
      },
      authorityCheck: () => Promise.resolve(HIGH),
      authorityMemo: createAuthorityMemo(),
      port: () => null,
      adapters: () => [],
    });
    const app = new Hono<{ Bindings: Env }>().route('/v1/kyc', broken);
    const res = await app.request(url, init, { KYC_ENABLED: 'true' } as Env);
    expect([res.status, await res.json()]).toEqual([500, { ok: false, error: 'internal_error' }]);
    const all = lines.join('\n').toLowerCase();
    for (const v of ['magicapprove', '000-00', IP, ACCOUNT.slice(2).toLowerCase()]) expect(all).not.toContain(v.toLowerCase());
  });
});
