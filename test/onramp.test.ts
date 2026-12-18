// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The card ramp (CDP Headless Onramp, workspace decision 0103 rule 9) on
 * mocked HTTP only: the flag, the gate, the fields it refuses, the destination
 * seam, no card outside a live production plane, the cap, what the answer must
 * be before its link is shown, what is kept, the webhook, and that nothing
 * here touches KYC. A fake verifier stands in the seam; none exists.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { p256 } from '@noble/curves/p256';
import { Hono } from 'hono';
import { getAddress, hexToBytes, sha256, type Address, type Hex } from 'viem';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env.js';
import { createOnrampRoutes, defaultOnrampRouteDeps, ONRAMP_MAX_BODY, ONRAMP_MAX_WEBHOOK, ONRAMP_REFUSED_FIELDS, type OnrampRouteDeps } from '../src/routes/onramp.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { CdpApiError } from '../src/services/cdp/client.js';
import { TIER } from '../src/services/ceremony.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { createOnrampClient, ONRAMP_LIVE_CAP_CENTS, ONRAMP_LIVE_DAY_CENTS, ONRAMP_TEST_CAP_CENTS, ONRAMP_TEST_DAY_CENTS, noOrderMade, OnrampRefusal, onrampCapCents, onrampDayCents, onrampConfigOf, onrampErrorName, purchaseCents, type OnrampConfig, type OnrampStatus } from '../src/services/onramp/client.js';
import { onrampIdentityOf, onrampStoreOf, type OnrampStore } from '../src/services/onramp/config.js';
import { rampVerifierOf, type RampClaim, type RampVerdict } from '../src/services/ramp/verifier.js';
import { followOrder, freeSlot, migrateOnrampTables, noRoom, ONRAMP_DAILY_ORDERS, ONRAMP_DAILY_QUOTES, ONRAMP_DAY_MS, ONRAMP_KEEP_MS, ONRAMP_REF_KEEP_MS, recordOrder, refOf, rowOf, settleSlot, sweepOrders, takeQuote, takeSlot, withholdSlot, type OnrampSql } from '../src/services/onramp/store.js';
import type { ReplayStore } from '../src/services/popReplayStore.js';
import { popAth } from '../src/services/sessionAttestation.js';
import { signedDelivery, testKey, type TestKey } from './fixtures/kyc/fakeCdpCustomers.js';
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
const TO = '0x1111111111111111111111111111111111111111';
const NOW = v2.issuedAt + 1_000;
const NOW_S = Math.floor(NOW / 1000);
const fx = v2.tokens.p256;
const IP = '203.0.113.10';
const SECRET = 'whsec-onramp-0123456789abcdef';
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: ACCOUNT, tier: TIER.High };
const ORDER = '123e4567-e89b-12d3-a456-426614174000';
const LINK = 'https://pay.coinbase.com/v2/api-onramp/embedded?sessionToken=abc';
const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
function signProof(htm: string, htu: string, token: string): string {
  const priv = hexToBytes(v2.devicePrivateKey as Hex);
  const pub = p256.getPublicKey(priv, false);
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256', x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)) } };
  const input = `${b64urlJson(header)}.${b64urlJson({ htm, htu, iat: NOW_S, jti: b64url(crypto.getRandomValues(new Uint8Array(16))), ath: popAth(token) })}`;
  return `${input}.${b64url(p256.sign(hexToBytes(sha256(new TextEncoder().encode(input))), priv).toCompactRawBytes())}`;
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
      lines.push(args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? `${a.name} ${a.message}` : JSON.stringify(a))).join(' '));
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

const limiter = (allow: (k: string) => boolean): RateLimit => ({ limit: ({ key: k }: { key: string }) => Promise.resolve({ success: allow(k) }) }) as unknown as RateLimit;

function sqlite(): { sql: OnrampSql; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  const sql: OnrampSql = {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  migrateOnrampTables(sql);
  return { sql, db };
}

function memoryStore(): OnrampStore & { db: DatabaseSync } {
  const { sql, db } = sqlite();
  return {
    db,
    ref: (identity) => Promise.resolve(refOf(sql, identity, NOW)),
    noRoom: async (identity, cents, dayCents) => noRoom(sql, identity, cents, dayCents, NOW),
    takeQuote: async (identity, cents, dayCents) => takeQuote(sql, identity, cents, dayCents, NOW),
    take: async (identity, cents, dayCents) => takeSlot(sql, identity, cents, dayCents, NOW),
    settle: async (slot, totalCents, dayCents) => settleSlot(sql, slot, totalCents, dayCents, NOW),
    withhold: async (slot) => withholdSlot(sql, slot),
    free: async (slot) => freeSlot(sql, slot),
    record: async (orderId, identity, ref, status) => recordOrder(sql, orderId, identity, ref, status, NOW),
    row: (orderId) => Promise.resolve(rowOf(sql, orderId)),
    follow: (orderId, status) => Promise.resolve(followOrder(sql, orderId, status, NOW)),
  };
}

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
  redirect: string | undefined;
}

/** A fake Onramp: answers as CDP's reference says, with whatever a test changes. */
function fakeOnramp() {
  /** Orders made and read, the quotes before them, and everything. */
  const seen: Seen[] = [];
  const quotes: Seen[] = [];
  const all: Seen[] = [];
  const state = {
    status: 'ONRAMP_ORDER_STATUS_PENDING_VERIFICATION',
    order: {} as Record<string, unknown>,
    link: {} as Record<string, unknown>,
    reply: null as null | (() => Response),
    /** A quote's pricing fields: without a change, the purchase with no fee. */
    quote: {} as Record<string, unknown>,
    quoteReply: null as null | (() => Response),
    id: () => ORDER,
  };
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const call = { method: init?.method ?? 'GET', url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, body, redirect: init?.redirect };
    all.push(call);
    if (body?.isQuote === true) {
      quotes.push(call);
      if (state.quoteReply) return Promise.resolve(state.quoteReply());
      return Promise.resolve(json({ order: { paymentTotal: body.purchaseAmount, paymentSubtotal: body.purchaseAmount, paymentCurrency: 'USD', purchaseAmount: body.purchaseAmount, purchaseCurrency: 'USDC', fees: [], exchangeRate: '1', ...state.quote } }, 201));
    }
    seen.push(call);
    if (state.reply) return Promise.resolve(state.reply());
    const asked = seen.find((s) => s.method === 'POST')?.body ?? {};
    const order = {
      orderId: state.id(),
      status: state.status,
      paymentTotal: '10.50',
      paymentSubtotal: '10.00',
      paymentCurrency: 'USD',
      purchaseAmount: '10.000000',
      purchaseCurrency: 'USDC',
      fees: [],
      exchangeRate: '1',
      destinationAddress: asked.destinationAddress,
      destinationNetwork: 'base',
      partnerUserRef: asked.partnerUserRef,
      txHash: '0xabc',
      ...state.order,
    };
    if (init?.method === 'GET') return Promise.resolve(json({ order }));
    return Promise.resolve(json({ order, paymentLink: { url: LINK, paymentLinkType: 'PAYMENT_LINK_TYPE_EMBEDDED_ORDER', ...state.link }, userAuthToken: 'auth-token-never-kept' }, 201));
  }) as typeof fetch;
  return { seen, quotes, all, state, fetchFn };
}

function harness(opts: { env?: Partial<Env>; authority?: AuthorityCheck; verifier?: 'none' | ((c: RampClaim) => Promise<boolean>); deps?: Partial<OnrampRouteDeps> } = {}) {
  const cdp = fakeOnramp();
  const store = memoryStore();
  const claims: RampClaim[] = [];
  const seenProofs = new Set<string>();
  const replay: ReplayStore = {
    claim(jkt, k) {
      if (seenProofs.has(jkt + k)) return Promise.resolve(false);
      seenProofs.add(jkt + k);
      return Promise.resolve(true);
    },
  };
  const verify = opts.verifier;
  const routes = createOnrampRoutes({
    now: () => NOW,
    authorityCheck: () => Promise.resolve(opts.authority ?? HIGH),
    authorityMemo: createAuthorityMemo(),
    replayStore: () => replay,
    store: () => store,
    client: (config) => createOnrampClient(config, { fetch: cdp.fetchFn, now: () => NOW }),
    destination: () =>
      Promise.resolve(
        verify === 'none'
          ? null
          : {
              verify: async (c) => {
                claims.push(c);
                return { proven: verify ? await verify(c) : true, reason: 'no_proof' } as RampVerdict;
              },
            },
      ),
    ...opts.deps,
  });
  const app = new Hono<{ Bindings: Env }>().route('/v1/onramp', routes);
  const env = {
    ENVIRONMENT: 'staging',
    ONRAMP_ENABLED: 'true',
    ONRAMP_IDENTITY_KEY: 'o'.repeat(40),
    CDP_ONRAMP_API_KEY_ID: 'onramp-key',
    CDP_ONRAMP_API_KEY_SECRET: key.apiKeySecret,
    CDP_ONRAMP_WEBHOOK_SECRET: `old, ${SECRET}`,
    ...opts.env,
  } as Env;
  async function send(path: string, body: unknown, o: { token?: string | null; method?: string; headers?: Record<string, string>; ctx?: ExecutionContext } = {}) {
    const url = `${v2.origin}/v1/onramp${path}`;
    const token = o.token === undefined ? fx.slow : o.token;
    const method = o.method ?? 'POST';
    const headers: Record<string, string> = { 'content-type': 'application/json', 'cf-connecting-ip': IP, ...o.headers };
    if (token) {
      headers.authorization = `DPoP ${token}`;
      headers.dpop = signProof(method, url, token);
    }
    const res = await app.request(url, { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }, env, o.ctx);
    const raw = await res.text();
    return { status: res.status, body: (raw ? JSON.parse(raw) : {}) as Record<string, unknown>, headers: res.headers };
  }
  const order = (over: Record<string, unknown> = {}, o = {}) => send('/orders', { account: ACCOUNT, destination: TO, proof: { sig: '0x' }, purchaseAmount: '10.00', paymentMethod: 'apple_pay', ...over }, o);
  const status = (over: Record<string, unknown> = {}, o = {}) => send('/orders/status', { account: ACCOUNT, orderId: ORDER, ...over }, { token: fx.fast, ...o });
  async function deliver(body: unknown, secret = SECRET) {
    const d = await signedDelivery(secret, body, NOW_S, 'onramp.transaction.updated');
    return send('/webhooks/cdp', d.rawBody, { token: null, headers: d.headers });
  }
  return { cdp, store, claims, env, send, order, status, deliver };
}

describe('the flag', () => {
  it('answers 404 on every route unless ONRAMP_ENABLED is exactly "true"', async () => {
    for (const ONRAMP_ENABLED of [undefined, 'false', 'TRUE', '1']) {
      const t = harness({ env: { ONRAMP_ENABLED } });
      expect((await t.order()).status).toBe(404);
      expect((await t.status()).status).toBe(404);
      expect((await t.deliver({ orderId: ORDER })).status).toBe(404);
      expect((await t.send('/webhooks/cdp', null, { method: 'GET', token: null })).status).toBe(404);
      expect(t.cdp.all).toHaveLength(0);
    }
  });

  it('is off in the whole plane, and mounted', async () => {
    const { default: plane } = await import('../src/index.js');
    const init = { method: 'POST', body: JSON.stringify({ account: ACCOUNT, phoneNumber: '+12055555555' }), headers: { 'content-type': 'application/json' } };
    expect((await plane.request(`${v2.origin}/v1/onramp/orders`, init, { ENVIRONMENT: 'staging' } as Env)).status).toBe(404);
    expect((await plane.request(`${v2.origin}/v1/onramp/orders`, init, { ENVIRONMENT: 'staging', ONRAMP_ENABLED: 'true' } as Env)).status).toBe(400);
    expect(lines.join('\n')).not.toContain('2055555555');
  });
});

describe('the gate', () => {
  it('an order is slow and a status fast, for the account of the session, on the chain served', async () => {
    const t = harness();
    expect(await t.order({}, { token: fx.fast })).toMatchObject({ status: 401, body: { error: 'step_up_required' } });
    expect(await t.order({}, { token: null })).toMatchObject({ status: 401 });
    expect((await t.order({ account: TO })).status).toBe(401);
    expect(await harness({ authority: { status: 'not_found' } }).order()).toMatchObject({ status: 401, body: { reason: 'authority' } });
    expect(await harness({ env: { ENVIRONMENT: 'production' } }).order()).toMatchObject({ status: 401, body: { reason: 'chain' } });
    expect(t.cdp.all).toHaveLength(0);
    expect((await t.order()).status).toBe(200);
    expect((await t.status()).status).toBe(200);
  });

  it('refuses every field of a person by name, and any other unknown one, before any call', async () => {
    const t = harness();
    for (const field of ONRAMP_REFUSED_FIELDS) {
      expect(await t.order({ [field]: 'x' })).toMatchObject({ status: 400, body: { error: 'field_not_accepted', field } });
      expect(await t.status({ [field]: 'x' })).toMatchObject({ status: 400, body: { error: 'field_not_accepted', field } });
    }
    for (const f of ['phoneNumber', 'email', 'ssnLast4', 'dateOfBirth']) expect(ONRAMP_REFUSED_FIELDS).toContain(f);
    expect(await t.order({ other: 'x' })).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    expect((await t.send('/orders', JSON.stringify({ account: ACCOUNT, proof: 'x'.repeat(ONRAMP_MAX_BODY) }))).status).toBe(413);
    expect(t.cdp.all).toHaveLength(0);
    expect(t.claims).toHaveLength(0);
  });

  it('has limiters of its own: the brake and the IP before the body, the account after the gate', async () => {
    for (const k of ['ONRAMP_GLOBAL_RL', 'ONRAMP_IP_RL'] as const) expect((await harness({ env: { [k]: limiter(() => false) } }).send('/orders', '{')).status).toBe(429);
    const seen: string[] = [];
    const record = limiter((k) => (seen.push(k), true));
    const t = harness({ env: { ONRAMP_RL: record, ONRAMP_WRITE_RL: record } });
    await t.order({}, { token: null });
    expect(seen).toEqual([]);
    await t.order();
    await t.status();
    expect(seen).toEqual([`onramp-write:${ACCOUNT.toLowerCase()}`, `onramp:${ACCOUNT.toLowerCase()}`]);
    expect((await harness({ env: { ONRAMP_WRITE_RL: limiter(() => false) } }).order()).status).toBe(429);
  });

  it('answers 503 without the object, the key or the identity key', async () => {
    expect(await harness({ deps: { store: () => null } }).order()).toMatchObject({ status: 503, body: { error: 'onramp_unprovisioned' } });
    expect(await harness({ env: { CDP_ONRAMP_API_KEY_ID: '' } }).order()).toMatchObject({ status: 503, body: { error: 'onramp_unconfigured' } });
    expect(await harness({ env: { ONRAMP_IDENTITY_KEY: 'short' } }).order()).toMatchObject({ status: 503, body: { error: 'onramp_unconfigured' } });
  });
});

describe('the destination', () => {
  it('has no verifier: an order is refused before any call to Coinbase, in every environment', async () => {
    for (const ENVIRONMENT of ['development', 'staging', 'production'] as const) {
      const env = { ENVIRONMENT, CDP_ONRAMP_LIVE: 'true', HANDLES_MAP_KEY: 'a'.repeat(64), HANDLES_DB: {}, WORK_PSEUDONYM_KEY: 'w'.repeat(40) } as unknown as Env;
      expect(await rampVerifierOf(env)).toBeNull();
      expect(await defaultOnrampRouteDeps.destination(env)).toBeNull();
    }
    const t = harness({ verifier: 'none' });
    expect(await t.order()).toMatchObject({ status: 503, body: { error: 'destination_proof_unbuilt' } });
    expect(await t.order({ proof: undefined })).toMatchObject({ status: 503 });
    expect(t.cdp.all).toHaveLength(0);
    expect(t.store.db.prepare('SELECT COUNT(*) AS n FROM onramp_refs').get()).toEqual({ n: 0 });
  });

  it('is proven for this account and provider, else nothing is asked of Coinbase', async () => {
    const t = harness();
    await t.order({ proof: { any: 1 } });
    const { partnerUserRef } = t.cdp.seen[0]!.body!;
    expect(t.claims).toEqual([{ provider: 'cdp-onramp', providerRef: partnerUserRef, chainId: 8453, test: true, account: expect.stringMatching(new RegExp(ACCOUNT, 'i')) as unknown, destination: TO, proof: { any: 1 }, now: NOW }]);
    const no = harness({ verifier: () => Promise.resolve(false) });
    expect(await no.order()).toMatchObject({ status: 403, body: { error: 'destination_not_proven', detail: 'no_proof' } });
    // Nothing but true proves it.
    for (const v of ['yes', 1, {}]) expect((await harness({ verifier: () => Promise.resolve(v as unknown as boolean) }).order()).status).toBe(403);
    const broken = harness({ verifier: () => Promise.reject(new Error(`bad ${TO}`)) });
    expect(await broken.order()).toMatchObject({ status: 503, body: { error: 'onramp_unavailable' } });
    for (const x of [no, broken]) expect(x.cdp.all).toHaveLength(0);
    expect(lines.join('\n')).not.toContain(TO);
    const named = harness({ verifier: () => Promise.reject(new RangeError(`bad ${TO}`)) });
    await named.order();
    expect(lines.at(-1)).toContain('RangeError');
  });

  it('is never the canonical account, the zero address or no address, whatever a proof says', async () => {
    const t = harness();
    for (const destination of [ACCOUNT, ACCOUNT.toLowerCase(), getAddress(ACCOUNT), '0x0000000000000000000000000000000000000000']) {
      expect(await t.order({ destination })).toMatchObject({ status: 400, body: { error: 'bad_destination' } });
    }
    for (const destination of ['0x12', 'vitalik.eth', 7, undefined]) expect((await t.order({ destination })).status).toBe(400);
    expect(t.claims).toHaveLength(0);
  });
});

describe('the staging lane (0100 rule 5: the canonical account, for testing only)', () => {
  const lane = (env: Partial<Env>) => harness({ env: { RAMP_CANONICAL_TEST: 'true', ...env }, deps: { destination: rampVerifierOf } });

  it('reaches a test order to the session own account, on staging with the flag', async () => {
    const t = lane({});
    expect(await t.order({ destination: ACCOUNT, proof: undefined })).toMatchObject({ status: 200, body: { test: true } });
    expect(t.cdp.seen[0]!.body).toMatchObject({ destinationAddress: getAddress(ACCOUNT), partnerUserRef: expect.stringMatching(/^sandbox-/) as unknown });
  });

  it('is nothing else: another address, a proof beside it, or the flag not exactly on', async () => {
    const t = lane({});
    expect(await t.order({ proof: undefined })).toMatchObject({ status: 503, body: { error: 'destination_proof_unbuilt' } });
    expect((await t.order({ destination: ACCOUNT, proof: { any: 1 } })).status).toBe(400);
    expect((await t.order({ destination: ACCOUNT, proof: null })).status).toBe(400);
    for (const RAMP_CANONICAL_TEST of [undefined, 'false', 'TRUE', '1']) {
      const off = lane({ RAMP_CANONICAL_TEST });
      expect((await off.order({ destination: ACCOUNT, proof: undefined })).status).toBe(503);
      expect(off.cdp.all).toHaveLength(0);
    }
    expect(t.cdp.all).toHaveLength(0);
  });

  it('is refused under production and any other environment, whatever the flag says', async () => {
    for (const ENVIRONMENT of ['production', 'Staging', undefined] as unknown as Env['ENVIRONMENT'][]) {
      expect(await rampVerifierOf({ ENVIRONMENT, RAMP_CANONICAL_TEST: 'true' } as Env)).toBeNull();
    }
    expect(readFileSync(new URL('../cloudflare.config.ts', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '')).not.toContain('RAMP_CANONICAL_TEST');
  });
});

describe('the plane half of the statement', () => {
  it('is the reference as sent, the chain and a commitment, for the session account', async () => {
    const t = harness({ env: { WORK_PSEUDONYM_KEY: 'w'.repeat(40) } });
    const r = await t.send('/link', { account: ACCOUNT }, { token: fx.fast });
    expect(r.body).toEqual({ ok: true, provider: 'cdp-onramp', providerRef: expect.stringMatching(/^sandbox-[0-9a-f-]{36}$/) as unknown, person: expect.stringMatching(/^0x[0-9a-f]{64}$/) as unknown, test: true, chainId: 8453 });
    await t.order();
    expect(t.cdp.seen[0]!.body!.partnerUserRef).toBe(r.body.providerRef);
    const { workPseudonym } = await import('../src/services/work/pseudonym.js');
    expect(JSON.stringify(r.body) + lines.join('')).not.toContain(await workPseudonym('w'.repeat(40), ACCOUNT));
    expect(await harness().send('/link', { account: ACCOUNT }, { token: fx.fast })).toMatchObject({ status: 503 });
    expect((await t.send('/link', { account: TO }, { token: fx.fast })).status).toBe(401);
    expect((await t.send('/link', { account: ACCOUNT, person: '0x' }, { token: fx.fast })).status).toBe(400);
    expect((await harness({ env: { ONRAMP_ENABLED: 'false' } }).send('/link', { account: ACCOUNT })).status).toBe(404);
  });
});

describe('an order', () => {
  it('asks for an embedded order of USDC on Base, with nothing of the person', async () => {
    const t = harness();
    const r = await t.order({ locale: 'en-US' });
    expect(r.body).toEqual({ ok: true, orderId: ORDER, status: 'verification', test: true, paymentLink: `${LINK}&useApplePaySandbox=true`, purchaseAmount: '10.00', paymentTotal: '10.50' });
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(t.cdp.seen).toHaveLength(1);
    const [req] = t.cdp.seen;
    expect([req!.method, req!.url, req!.redirect]).toEqual(['POST', 'https://api.cdp.coinbase.com/platform/v2/onramp/orders', 'manual']);
    const { partnerUserRef, ...rest } = req!.body!;
    expect(rest).toEqual({ destinationAddress: TO, destinationNetwork: 'base', purchaseCurrency: 'USDC', purchaseAmount: '10.00', paymentCurrency: 'USD', paymentMethod: 'GUEST_CHECKOUT_APPLE_PAY', isQuote: false, locale: 'en-US' });
    // Random, the same for the identity's next order, and nothing of the account.
    expect(partnerUserRef).toMatch(/^sandbox-[0-9a-f-]{36}$/);
    expect(String(partnerUserRef)).not.toContain(ACCOUNT.slice(2, 12).toLowerCase());
    expect(JSON.stringify(req)).not.toContain(IP);
    const claims = JSON.parse(Buffer.from(req!.headers.authorization!.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>;
    expect(claims).toMatchObject({ sub: 'onramp-key', uris: ['POST api.cdp.coinbase.com/platform/v2/onramp/orders'] });
    t.cdp.state.order = { orderId: '223e4567-e89b-12d3-a456-426614174000' };
    expect((await t.order({ paymentMethod: 'google_pay' })).body.paymentLink).toBe(`${LINK}&useGooglePaySandbox=true`);
    expect(t.cdp.seen[1]!.body).toMatchObject({ partnerUserRef, paymentMethod: 'GUEST_CHECKOUT_GOOGLE_PAY' });
  });

  it('charges no card outside a production plane with CDP_ONRAMP_LIVE', async () => {
    const env = { CDP_ONRAMP_API_KEY_ID: 'k', CDP_ONRAMP_API_KEY_SECRET: key.apiKeySecret };
    for (const [ENVIRONMENT, CDP_ONRAMP_LIVE] of [['staging', 'true'], ['development', 'true'], [undefined, 'true'], ['Production', 'true'], ['production', undefined], ['production', 'TRUE'], ['production', '1']] as const) {
      const config = onrampConfigOf({ ...env, ENVIRONMENT, CDP_ONRAMP_LIVE })!;
      expect(config.live).toBe(false);
      const cdp = fakeOnramp();
      const client = createOnrampClient(config, { fetch: cdp.fetchFn });
      for (const partnerUserRef of ['user-1', 'Sandbox-1', ' sandbox-1', '']) {
        for (const op of ['create', 'quote'] as const) await expect(client[op]({ partnerUserRef, destination: TO, cents: 1000, paymentMethod: 'apple_pay' })).rejects.toThrow(/only test orders/);
      }
      expect(cdp.all).toHaveLength(0);
    }
    const t = harness({ env: { CDP_ONRAMP_LIVE: 'true' } });
    expect((await t.order()).body.test).toBe(true);
    expect(String(t.cdp.seen[0]!.body!.partnerUserRef)).toMatch(/^sandbox-/);
    // The one live configuration (test/onrampLive.test.ts): no prefix and no fake sheet.
    const live = onrampConfigOf({ ...env, ENVIRONMENT: 'production', CDP_ONRAMP_LIVE: 'true' })!;
    expect(live.live).toBe(true);
    const cdp = fakeOnramp();
    expect((await createOnrampClient(live, { fetch: cdp.fetchFn }).create({ partnerUserRef: 'r-1', destination: TO, cents: 1000, paymentMethod: 'apple_pay' })).paymentLink).toBe(LINK);
    await expect(createOnrampClient(live, { fetch: cdp.fetchFn }).create({ partnerUserRef: 'sandbox-1', destination: TO, cents: 1000, paymentMethod: 'apple_pay' })).rejects.toThrow(/no test order/);
    expect(cdp.seen).toHaveLength(1);
    expect(onrampConfigOf({ ENVIRONMENT: 'production' })).toBeNull();
  });

  it('holds the cap on the request, on the card total of the answer, and in the client', async () => {
    expect([ONRAMP_TEST_CAP_CENTS, ONRAMP_LIVE_CAP_CENTS]).toEqual([2500, 25000]);
    for (const [v, cents] of [['1', 100], ['1.5', 150], ['25.00', 2500], ['10.00', 1000]] as const) expect(purchaseCents(v, 2500)).toBe(cents);
    for (const v of ['0.99', '25.01', '26', '-5', '1e1', '1.005', ' 5', '5 ', '', '0x5', 10, null, undefined, '9999', '١٠']) {
      expect(purchaseCents(v, 2500)).toBeNull();
      const t = harness();
      expect(await t.order({ purchaseAmount: v })).toMatchObject({ status: 400, body: { error: 'bad_amount' } });
      expect(t.cdp.all).toHaveLength(0);
    }
    const t = harness();
    t.cdp.state.order = { paymentTotal: '25.000001', purchaseAmount: '24.50' };
    expect(await t.order({ purchaseAmount: '24.50' })).toMatchObject({ status: 422, body: { error: 'over_cap', detail: 'total' } });
    expect(JSON.stringify(t.store.db.prepare('SELECT * FROM onramp_orders').all())).toBe('[]');
    const config: OnrampConfig = { apiKeyId: 'k', apiKeySecret: key.apiKeySecret, live: false, webhookSecrets: [] };
    for (const cents of [0, 99, 2501, 10.5, NaN, Infinity]) {
      const cdp = fakeOnramp();
      for (const op of ['create', 'quote'] as const) await expect(createOnrampClient(config, { fetch: cdp.fetchFn })[op]({ partnerUserRef: 'sandbox-1', destination: TO, cents, paymentMethod: 'apple_pay' })).rejects.toMatchObject({ code: 'over_cap', made: false });
      expect(cdp.all).toHaveLength(0);
    }
  });

  it('is US$250 only where a real card can be charged, by the plane mode alone', async () => {
    const env = { CDP_ONRAMP_API_KEY_ID: 'k', CDP_ONRAMP_API_KEY_SECRET: key.apiKeySecret };
    const capOf = (e: object) => onrampCapCents(onrampConfigOf({ ...env, ...e })!);
    expect(capOf({ ENVIRONMENT: 'production', CDP_ONRAMP_LIVE: 'true' })).toBe(25_000);
    for (const e of [{ ENVIRONMENT: 'production' }, { ENVIRONMENT: 'production', CDP_ONRAMP_LIVE: 'TRUE' }, { ENVIRONMENT: 'staging', CDP_ONRAMP_LIVE: 'true' }, { ENVIRONMENT: 'development', CDP_ONRAMP_LIVE: 'true' }, { CDP_ONRAMP_LIVE: 'true' }, {}]) expect([e, capOf(e)]).toEqual([e, 2_500]);
    for (const live of [undefined, null, 'true', 1, {}]) expect(onrampCapCents({ live: live as unknown as boolean })).toBe(2_500);

    // The client on its own: the last cent of each cap, on what is asked and on what the card pays.
    const run = (live: boolean, cents: number, paymentTotal: string) => {
      const cdp = fakeOnramp();
      cdp.state.order = { purchaseAmount: (cents / 100).toFixed(2), paymentTotal };
      return createOnrampClient({ apiKeyId: 'k', apiKeySecret: key.apiKeySecret, live, webhookSecrets: [] }, { fetch: cdp.fetchFn })
        .create({ partnerUserRef: live ? 'r-1' : 'sandbox-1', destination: TO, cents, paymentMethod: 'apple_pay' })
        .then(() => 'made', (err: { code?: string }) => `${err.code} ${cdp.seen.length}`);
    };
    for (const [live, top] of [[false, 2_500], [true, 25_000]] as const) {
      const usd = (micros: number) => (micros / 1_000_000).toFixed(6);
      expect([live, await run(live, top, usd(top * 10_000))]).toEqual([live, 'made']);
      expect([live, await run(live, top, usd(top * 10_000 + 1))]).toEqual([live, 'over_cap 1']);
      expect([live, await run(live, top + 1, usd(top * 10_000))]).toEqual([live, 'over_cap 0']);
      expect([live, purchaseCents((top / 100).toFixed(2), top), purchaseCents(((top + 1) / 100).toFixed(2), top)]).toEqual([live, top, null]);
    }
    expect(await harness().order({ purchaseAmount: '250.00' })).toMatchObject({ status: 400, body: { error: 'bad_amount' } });
    // Nothing the request says raises it.
    expect((await harness().order({ purchaseAmount: '26', live: true })).status).toBe(400);
    expect((await harness().order({ purchaseAmount: '26', test: false })).status).toBe(400);
  });

  it('shows no link unless the answer is exactly the order asked for', async () => {
    const bad: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ['another destination', { destinationAddress: '0x2222222222222222222222222222222222222222' }, {}],
      ['no destination', { destinationAddress: undefined }, {}],
      ['another network', { destinationNetwork: 'ethereum' }, {}],
      ['another asset', { purchaseCurrency: 'ETH' }, {}],
      ['another currency', { paymentCurrency: 'EUR' }, {}],
      ['another amount', { purchaseAmount: '100.00' }, {}],
      ['an unreadable amount', { purchaseAmount: 10 }, {}],
      ['an unreadable total', { paymentTotal: '1,000' }, {}],
      ['no total', { paymentTotal: undefined }, {}],
      ['another reference', { partnerUserRef: 'sandbox-other' }, {}],
      ['no id', { orderId: 'x' }, {}],
      ['an unknown status', { status: 'ONRAMP_ORDER_STATUS_NEW' }, {}],
      ['a status off the prototype', { status: 'constructor' }, {}],
      ['a pay button, not an embedded order', {}, { paymentLinkType: 'PAYMENT_LINK_TYPE_APPLE_PAY_BUTTON' }],
      ['another host', {}, { url: 'https://pay.coinbase.com.evil.example/x' }],
      ['another port', {}, { url: 'https://pay.coinbase.com:8443/x' }],
      ['a user in the link', {}, { url: 'https://a@pay.coinbase.com/x' }],
      ['http', {}, { url: 'http://pay.coinbase.com/x' }],
      ['a script', {}, { url: 'javascript:alert(1)' }],
      ['no link', {}, { url: undefined }],
    ];
    for (const [name, order, link] of bad) {
      const t = harness();
      Object.assign(t.cdp.state, { order, link });
      const r = await t.order();
      expect([name, r.status, r.body]).toEqual([name, 503, { ok: false, error: 'onramp_unavailable' }]);
      expect([name, t.store.db.prepare('SELECT COUNT(*) AS n FROM onramp_orders').get()]).toEqual([name, { n: 0 }]);
    }
  });

  it('is recorded before its link is answered, and not sent again when lost', async () => {
    const t = harness();
    vi.spyOn(t.store, 'record').mockRejectedValueOnce(new Error('storage full'));
    const r = await t.order();
    expect(r).toMatchObject({ status: 503, body: { error: 'onramp_unavailable' } });
    expect(JSON.stringify(r.body)).not.toContain('pay.coinbase');
    const lost = harness();
    lost.cdp.state.reply = () => new Response('{}', { status: 503 });
    expect((await lost.order()).status).toBe(503);
    expect(lost.cdp.seen).toHaveLength(1);
    const redirected = harness();
    redirected.cdp.state.reply = () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example' } });
    expect((await redirected.order()).status).toBe(503);
    expect(redirected.cdp.seen).toHaveLength(1);
    const client = createOnrampClient({ apiKeyId: 'k', apiKeySecret: key.apiKeySecret, live: false, webhookSecrets: [] }, { fetch: redirected.cdp.fetchFn });
    await expect(client.read(ORDER, 'sandbox-1')).rejects.toMatchObject({ errorType: 'redirect' });
    redirected.cdp.state.reply = () => new Response(JSON.stringify({ order: { orderId: ORDER, status: 'constructor' } }), { status: 200 });
    await expect(client.read(ORDER, 'sandbox-1')).rejects.toThrow(/status CDP does not document/);
  });

  it('answers a refusal of Coinbase by its type, never its words', async () => {
    const t = harness();
    t.cdp.state.reply = () => new Response('{"errorType":"guest_region_forbidden","errorMessage":"user in 203.0.113.10"}', { status: 400 });
    const r = await t.order();
    expect(r).toMatchObject({ status: 422, body: { error: 'provider_refused', detail: 'guest_region_forbidden' } });
    t.cdp.state.reply = () => new Response('{"errorType":"Has Spaces 0x1111","errorMessage":"x"}', { status: 400 });
    expect((await t.order()).body).toEqual({ ok: false, error: 'provider_refused' });
    // A person's own limits come as 429, where trying again cannot help; CDP's rate limit does not.
    for (const type of ['guest_transaction_limit', 'guest_transaction_count']) {
      t.cdp.state.reply = () => new Response(JSON.stringify({ errorType: type }), { status: 429 });
      expect(await t.order()).toMatchObject({ status: 422, body: { error: 'provider_refused', detail: type } });
    }
    t.cdp.state.reply = () => new Response('{"errorType":"rate_limit_exceeded"}', { status: 429 });
    expect((await t.order()).status).toBe(503);
    t.cdp.state.reply = () => new Response('{"errorType":"unauthorized","errorMessage":"key"}', { status: 401 });
    expect((await t.order()).status).toBe(503);
    expect(onrampErrorName(new CdpApiError(500, 'Bad 0x1', undefined, 'x'))).toBe('cdp_500_error');
    expect(onrampErrorName(new TypeError('0x1111'))).toBe('TypeError');
    expect(`${lines.join('\n')}${JSON.stringify(r.body)}`).not.toContain(IP);
  });
});

describe('the quote before an order (the founder, 2026-12-01)', () => {
  const kept = (t: ReturnType<typeof harness>) => JSON.stringify(['onramp_slots', 'onramp_orders'].map((n) => t.store.db.prepare(`SELECT * FROM ${n}`).all()));
  const cents = (t: ReturnType<typeof harness>) => t.store.db.prepare('SELECT cents FROM onramp_slots ORDER BY rowid').all().map((r) => Number(r.cents));

  it('is the same request as the order, after the proof, and says isQuote', async () => {
    const t = harness();
    expect((await t.order({ locale: 'en-US' })).status).toBe(200);
    expect(t.cdp.all.map((s) => [s.method, s.url, s.body!.isQuote])).toEqual([true, false].map((q) => ['POST', 'https://api.cdp.coinbase.com/platform/v2/onramp/orders', q]));
    expect({ ...t.cdp.quotes[0]!.body, isQuote: false }).toEqual(t.cdp.seen[0]!.body);
    const no = harness({ verifier: () => Promise.resolve(false) });
    expect([(await no.order()).status, no.cdp.all.length]).toEqual([403, 0]);
  });

  it('over the cap refuses, makes no order, holds no place and counts no money, however often', async () => {
    const t = harness();
    t.cdp.state.quote = { paymentTotal: '25.000001' };
    for (let i = 0; i < 8; i++) {
      const r = await t.order({ purchaseAmount: '24.50' });
      expect([r.status, r.body, r.headers.get('retry-after')]).toEqual([422, { ok: false, error: 'over_cap', detail: 'quote' }, null]);
    }
    expect([t.cdp.seen.length, t.cdp.quotes.length, kept(t)]).toEqual([0, 8, '[[],[]]']);
    // The last cent of it is an order.
    Object.assign(t.cdp.state, { quote: { paymentTotal: '25' }, order: { purchaseAmount: '24.50', paymentTotal: '25' } });
    expect([(await t.order({ purchaseAmount: '24.50' })).status, cents(t)]).toEqual([200, [2500]]);
  });

  it('over what is left of the day refuses the same way, by the total with fees', async () => {
    const t = harness();
    t.cdp.state.id = () => crypto.randomUUID();
    t.store.db.prepare('INSERT INTO onramp_slots (slot, identity, cents, taken_at) VALUES (?, ?, ?, ?)').run('old', (await onrampIdentityOf(t.env, ACCOUNT))!, 6_450, NOW - 60_000);
    // The purchase fits and its fees do not, by a millionth of a dollar, which counts a cent.
    t.cdp.state.quote = { paymentTotal: '10.500001' };
    const r = await t.order();
    expect([r.status, r.body, r.headers.get('retry-after')]).toEqual([429, { ok: false, error: 'daily_limit', detail: 'amount' }, '86340']);
    expect([t.cdp.seen.length, cents(t)]).toEqual([0, [6_450]]);
    t.cdp.state.quote = { paymentTotal: '10.50' };
    expect([(await t.order()).status, cents(t)]).toEqual([200, [6_450, 1_050]]);
    // Nothing is left: no proof spent and no quote asked.
    const before = [t.cdp.all.length, t.claims.length];
    expect((await t.order({ purchaseAmount: '1' })).body.detail).toBe('amount');
    expect([t.cdp.all.length, t.claims.length]).toEqual(before);
  });

  it('two at once pass on no same dollar: the total quoted is taken in one step', async () => {
    const t = harness();
    t.cdp.state.id = () => crypto.randomUUID();
    t.cdp.state.quote = { paymentTotal: '25' };
    t.cdp.state.order = { purchaseAmount: '20', paymentTotal: '25' };
    const real = t.store.take.bind(t.store);
    let release = () => undefined as void;
    const all = new Promise<void>((r) => (release = r));
    const take = vi.spyOn(t.store, 'take').mockImplementation(async (...a) => (await all, real(...a)));
    const orders = Promise.all(Array.from({ length: 5 }, () => t.order({ purchaseAmount: '20' })));
    // All five are quoted while the day is empty.
    await vi.waitFor(() => expect(t.cdp.quotes).toHaveLength(5));
    await vi.waitFor(() => expect(take).toHaveBeenCalledTimes(5));
    expect([t.cdp.seen.length, cents(t)]).toEqual([0, []]);
    release();
    expect((await orders).map((r) => r.status).sort()).toEqual([200, 200, 200, 429, 429]);
    expect([t.cdp.seen.length, cents(t)]).toEqual([3, [2500, 2500, 2500]]);
  });

  it('that fails, is missing or is not one refuses the order at no cost', async () => {
    const answer = (body: unknown, status = 201) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    const good = { paymentTotal: '10.50', paymentCurrency: 'USD', purchaseAmount: '10.00', purchaseCurrency: 'USDC' };
    const cases: [string, number, () => Response][] = [
      ['no answer', 503, () => { throw new TypeError('network'); }],
      ['empty', 503, answer('')],
      ['no JSON', 503, answer('<html>')],
      ['no order', 503, answer({})],
      ['null', 503, answer('null')],
      ['a list', 503, answer({ order: [good] })],
      ...[500, 503, 408, 409, 401, 404, 307].map((s): [string, number, () => Response] => [String(s), 503, answer({ errorType: 'x' }, s)]),
      ['refused', 422, answer({ errorType: 'guest_region_forbidden' }, 400)],
      ['a person limit', 422, answer({ errorType: 'guest_transaction_limit' }, 429)],
      ['a rate limit', 503, answer({ errorType: 'rate_limit_exceeded' }, 429)],
      ...Object.entries({ paymentTotal: [undefined, null, 10.5, '', '-1', '1e1', 'NaN', '1,000', '10.5000001', '9999999'], paymentCurrency: [undefined, 'EUR', 1], purchaseAmount: [undefined, 10, '10.01', '9.99'], purchaseCurrency: [undefined, 'ETH'], destinationAddress: ['0x2222222222222222222222222222222222222222', 7], destinationNetwork: ['ethereum'], partnerUserRef: ['sandbox-other'] }).flatMap(([k, vs]) => vs.map((v): [string, number, () => Response] => [`${k} ${String(v)}`, 503, answer({ order: { ...good, [k]: v } })])),
      ['a quote with a link', 503, answer({ order: good, paymentLink: { url: LINK, paymentLinkType: 'PAYMENT_LINK_TYPE_EMBEDDED_ORDER' } })],
    ];
    for (const [name, status, reply] of cases) {
      const t = harness();
      t.cdp.state.quoteReply = reply;
      const r = await t.order();
      expect([name, r.status, r.body.ok, t.cdp.seen.length, t.cdp.quotes.length, kept(t)]).toEqual([name, status, false, 0, 1, '[[],[]]']);
      expect(JSON.stringify(r.body)).not.toContain('pay.coinbase');
    }
    const t = harness();
    t.cdp.state.quoteReply = answer({ order: good, paymentLink: null });
    expect((await t.order()).status).toBe(200);
    // All the rest of a quote that agrees is taken too.
    t.cdp.state.quoteReply = answer({ order: { ...good, orderId: ORDER, status: 'x', destinationAddress: TO.toUpperCase().replace('0X', '0x'), destinationNetwork: 'base' } });
    t.cdp.state.id = () => crypto.randomUUID();
    expect((await t.order()).status).toBe(200);
  });

  it('does not stand in for the order: its own total is checked against the cap and the day', async () => {
    const t = harness();
    t.cdp.state.id = () => crypto.randomUUID();
    t.cdp.state.quote = { paymentTotal: '24' };
    t.cdp.state.order = { purchaseAmount: '20', paymentTotal: '25.01' };
    expect([(await t.order({ purchaseAmount: '20' })).body, cents(t)]).toEqual([{ ok: false, error: 'over_cap', detail: 'total' }, [0]]);
    t.cdp.state.order = { purchaseAmount: '20', paymentTotal: '24.50' };
    expect([(await t.order({ purchaseAmount: '20' })).status, cents(t)]).toEqual([200, [0, 2450]]);
    // The price fell: the quoted total counts.
    t.cdp.state.order = { purchaseAmount: '20', paymentTotal: '21' };
    expect([(await t.order({ purchaseAmount: '20' })).status, cents(t)]).toEqual([200, [0, 2450, 2400]]);
    // A quote under the purchase reserves the purchase.
    t.cdp.state.quote = { paymentTotal: '1' };
    t.cdp.state.order = { purchaseAmount: '20', paymentTotal: '20' };
    const take = vi.spyOn(t.store, 'take');
    await t.order({ purchaseAmount: '20' });
    expect(take.mock.lastCall![1]).toBe(2000);
  });

  it('is bounded by the limiter of the route too', async () => {
    const t = harness({ env: { ONRAMP_WRITE_RL: limiter(() => false) } });
    expect([(await t.order()).status, t.cdp.all.length]).toEqual([429, 0]);
  });
});

describe('the quotes of a day (the founder, 2026-12-01: 30 an account)', () => {
  const N = ONRAMP_DAILY_QUOTES;
  const quoted = (t: ReturnType<typeof harness>) => (t.store.db.prepare('SELECT COUNT(*) AS n FROM onramp_quotes').get() as { n: number }).n;
  const one = (sql: OnrampSql, who: string, at: number) => takeQuote(sql, who, 0, 75_000, at);
  const ask = (sql: OnrampSql, who: string, times: number[]) => times.map((at) => one(sql, who, at));

  it('are thirty whatever Coinbase answers, and the thirty-first asks nothing of it or of the proof', async () => {
    expect(N).toBe(30);
    const t = harness();
    const replies: (() => Response)[] = [
      () => new Response('{"errorType":"guest_region_forbidden"}', { status: 400 }),
      () => new Response('', { status: 500 }),
      () => { throw new TypeError('network'); },
      () => new Response('{}', { status: 201 }),
      () => new Response(JSON.stringify({ order: { paymentTotal: '26', paymentCurrency: 'USD', purchaseAmount: '10', purchaseCurrency: 'USDC' } }), { status: 201 }),
    ];
    for (let i = 0; i < N; i++) {
      t.cdp.state.quoteReply = replies[i % replies.length]!;
      expect([i, [422, 503].includes((await t.order()).status)]).toEqual([i, true]);
    }
    expect([t.cdp.all.length, t.claims.length, quoted(t)]).toEqual([N, N, N]);
    t.cdp.state.quoteReply = null;
    const r = await t.order();
    expect([r.status, r.body, r.headers.get('retry-after')]).toEqual([429, { ok: false, error: 'daily_limit', detail: 'quotes' }, '86400']);
    expect([t.cdp.all.length, t.claims.length, quoted(t), t.store.db.prepare('SELECT * FROM onramp_slots').all()]).toEqual([N, N, N, []]);
    expect(JSON.parse(lines.at(-1)!)).toEqual({ kind: 'onramp', op: 'create', refused: 'daily_limit', detail: 'quotes' });
    // A read is no quote: an unknown order still answers as one.
    expect((await t.status()).status).toBe(404);
  });

  it('count one for each order too, and none for a request refused before Coinbase is asked', async () => {
    const t = harness();
    expect((await t.order()).status).toBe(200);
    expect(quoted(t)).toBe(1);
    const no = harness({ verifier: () => Promise.resolve(false) });
    await no.order();
    await no.order({ purchaseAmount: '26' });
    await no.order({ destination: ACCOUNT });
    expect(quoted(no)).toBe(0);
  });

  it('take the thirtieth once, however many ask at once', async () => {
    const t = harness();
    const id = (await onrampIdentityOf(t.env, ACCOUNT))!;
    for (let i = 0; i < N - 1; i++) t.store.db.prepare('INSERT INTO onramp_quotes (identity, asked_at) VALUES (?, ?)').run(id, NOW - 60_000);
    t.cdp.state.quote = { paymentTotal: '26' };
    const real = t.store.takeQuote.bind(t.store);
    let release = () => undefined as void;
    const gate = new Promise<void>((r) => (release = r));
    const take = vi.spyOn(t.store, 'takeQuote').mockImplementation(async (...a) => (await gate, real(...a)));
    const all = Promise.all(Array.from({ length: 4 }, () => t.order()));
    // All four looked and saw room.
    await vi.waitFor(() => expect(take).toHaveBeenCalledTimes(4));
    expect(t.cdp.all).toHaveLength(0);
    release();
    const said = (await all).map((r) => [r.status, r.body.detail, r.headers.get('retry-after')]).sort();
    expect(said).toEqual([[422, 'quote', null], ...Array(3).fill([429, 'quotes', '86340'])]);
    expect([t.cdp.quotes.length, t.cdp.seen.length, quoted(t)]).toEqual([1, 0, N]);
  });

  it('are not spent on a day that filled meanwhile, which says its own limit and when all have room', async () => {
    const at = async (quotes: number, places: number, cents: number) => {
      const t = harness();
      t.cdp.state.id = () => crypto.randomUUID();
      const id = (await onrampIdentityOf(t.env, ACCOUNT))!;
      for (let i = 0; i < quotes; i++) t.store.db.prepare('INSERT INTO onramp_quotes (identity, asked_at) VALUES (?, ?)').run(id, NOW - 23 * 3_600_000);
      for (let i = 0; i < places; i++) t.store.db.prepare('INSERT INTO onramp_slots (slot, identity, cents, taken_at) VALUES (?, ?, ?, ?)').run(`p${i}`, id, cents, NOW - 3_600_000);
      const real = t.store.takeQuote.bind(t.store);
      let release = () => undefined as void;
      const gate = new Promise<void>((r) => (release = r));
      const take = vi.spyOn(t.store, 'takeQuote').mockImplementation(async (...a) => (await gate, real(...a)));
      const slow = t.order();
      await vi.waitFor(() => expect(take).toHaveBeenCalledTimes(1));
      take.mockImplementation(real);
      const first = await t.order();
      release();
      const r = await slow;
      return [first.status, r.status, r.body.detail, r.headers.get('retry-after'), t.cdp.quotes.length, quoted(t) - quotes];
    };
    expect(await at(N - 1, 5, 0)).toEqual([200, 429, 'orders', '82800', 1, 1]);
    expect(await at(0, 5, 0)).toEqual([200, 429, 'orders', '82800', 1, 1]);
    expect(await at(0, 1, 5_500)).toEqual([200, 429, 'amount', '82800', 1, 1]);
    expect(await at(N - 1, 1, 0)).toEqual([200, 429, 'quotes', '3600', 1, 1]);
  });

  it('are refused, not asked, when they cannot be counted', async () => {
    const t = harness();
    vi.spyOn(t.store, 'takeQuote').mockRejectedValue(new Error('down'));
    expect([(await t.order()).status, t.cdp.all.length]).toEqual([503, 0]);
  });

  it('are of the 24 hours before, to the millisecond, per identity, and say when there is one again', () => {
    const { sql, db } = sqlite();
    expect(ask(sql, ALICE, Array.from({ length: N }, (_, i) => 1000 + i))).toEqual(Array(N).fill(null));
    expect(one(sql, ALICE, 5000)).toEqual({ over: 'quotes', retryAt: 1000 + ONRAMP_DAY_MS });
    expect(one(sql, BOB, 5000)).toBeNull();
    expect(one(sql, ALICE, 1000 + ONRAMP_DAY_MS - 1)).toEqual({ over: 'quotes', retryAt: 1000 + ONRAMP_DAY_MS });
    expect(one(sql, ALICE, 1000 + ONRAMP_DAY_MS)).toBeNull();
    expect(one(sql, ALICE, 1000 + ONRAMP_DAY_MS)).toEqual({ over: 'quotes', retryAt: 1001 + ONRAMP_DAY_MS });
    // A clock set back frees none.
    expect(one(sql, ALICE, 500)).toHaveProperty('retryAt');
    expect(() => one(sql, '0xabc', 1000)).toThrow();
    expect(() => takeQuote(sql, ALICE, NaN, 75_000, 1000)).toThrow(/whole/);
    // More than thirty, from a clock set back: room only when thirty are gone past.
    db.prepare('INSERT INTO onramp_quotes (identity, asked_at) VALUES (?, ?)').run(ALICE, 1000 + ONRAMP_DAY_MS);
    expect(one(sql, ALICE, 1000 + ONRAMP_DAY_MS)).toEqual({ over: 'quotes', retryAt: 1002 + ONRAMP_DAY_MS });
  });

  it('are named last of the limits, and a retry waits for all of them', () => {
    const { sql } = sqlite();
    const DAY = 75_000;
    ask(sql, ALICE, Array.from({ length: N }, () => 2000));
    expect(noRoom(sql, ALICE, 100, DAY, 3000)).toEqual({ over: 'quotes', retryAt: 2000 + ONRAMP_DAY_MS });
    // The thirtieth quote still takes its place: only the next one is refused.
    const p = takeSlot(sql, ALICE, 25_000, DAY, 1000) as { slot: string };
    expect(p).toHaveProperty('slot');
    expect(noRoom(sql, ALICE, 50_001, DAY, 3000)).toEqual({ over: 'amount', retryAt: 2000 + ONRAMP_DAY_MS });
    expect(takeSlot(sql, ALICE, 50_001, DAY, 3000)).toEqual({ over: 'amount', retryAt: 2000 + ONRAMP_DAY_MS });
    takeSlot(sql, ALICE, 45_000, DAY, 1500);
    const q = takeSlot(sql, ALICE, 4_000, DAY, 1600) as { slot: string };
    expect(settleSlot(sql, q.slot, 5_001, DAY, 3000)).toEqual({ retryAt: 2000 + ONRAMP_DAY_MS });
    // With a quote to spare the places alone say it.
    const { sql: other } = sqlite();
    takeSlot(other, ALICE, 50_000, DAY, 1000);
    ask(other, ALICE, Array.from({ length: N - 1 }, () => 2000));
    expect(noRoom(other, ALICE, 50_001, DAY, 3000)).toEqual({ over: 'amount', retryAt: 1000 + ONRAMP_DAY_MS });
    expect(noRoom(other, ALICE, 100, DAY, 3000)).toBeNull();
    // And after the quotes, the places still do.
    const { sql: late } = sqlite();
    ask(late, ALICE, Array.from({ length: N }, () => 1000));
    takeSlot(late, ALICE, 50_000, DAY, 2000);
    expect(noRoom(late, ALICE, 50_001, DAY, 3000)).toEqual({ over: 'amount', retryAt: 2000 + ONRAMP_DAY_MS });
  });

  it('outlive the reference, the rows and the places, and go at the sweep after their day', () => {
    const { sql, db } = sqlite();
    ask(sql, ALICE, Array.from({ length: N }, () => 1000));
    db.exec('DELETE FROM onramp_refs; DELETE FROM onramp_orders; DELETE FROM onramp_slots');
    expect(sweepOrders(sql, 1000 + ONRAMP_DAY_MS - 1)).toBe(true);
    expect(one(sql, ALICE, 1000 + ONRAMP_DAY_MS - 1)).toHaveProperty('retryAt');
    expect(sweepOrders(sql, 1000 + ONRAMP_DAY_MS)).toBe(false);
    expect(db.prepare('SELECT * FROM onramp_quotes').all()).toEqual([]);
  });
});

describe('a withheld order (the founder, 2026-12-01)', () => {
  const cents = (t: ReturnType<typeof harness>) => t.store.db.prepare('SELECT cents FROM onramp_slots ORDER BY rowid').all().map((r) => Number(r.cents));
  const WITHHELD = '999e4567-e89b-12d3-a456-426614174000';
  const SECRET_LINK = 'https://pay.coinbase.com/v2/api-onramp/embedded?sessionToken=withheld';

  for (const over of ['total', 'cap'] as const) {
    it(`over the ${over === 'cap' ? 'cap' : 'day'} keeps its place and counts no money, and no path gives its link`, async () => {
      const t = harness({ env: { WORK_PSEUDONYM_KEY: 'w'.repeat(40) } });
      const prior = over === 'total' ? 6_500 : 0;
      if (prior) t.store.db.prepare('INSERT INTO onramp_slots (slot, identity, cents, taken_at) VALUES (?, ?, ?, ?)').run('old', (await onrampIdentityOf(t.env, ACCOUNT))!, prior, NOW - 1000);
      const before = prior ? [prior] : [];
      Object.assign(t.cdp.state, { id: () => WITHHELD, order: { paymentTotal: over === 'cap' ? '25.01' : '10.01' }, link: { url: SECRET_LINK } });
      const answers: unknown[] = [];
      const r = await t.order();
      answers.push(r.body);
      expect(r.body).toEqual({ ok: false, error: over === 'cap' ? 'over_cap' : 'daily_limit', detail: 'total' });
      expect(cents(t)).toEqual([...before, 0]);
      // A status read of it answers as an unknown order's, and asks Coinbase nothing: it has no row.
      const asked = t.cdp.all.length;
      const read = await t.status({ orderId: WITHHELD });
      answers.push(read.body);
      expect([read.status, t.cdp.all.length]).toEqual([404, asked]);
      const told = await t.deliver({ orderId: WITHHELD, eventType: 'onramp.transaction.updated', paymentLink: { url: SECRET_LINK } });
      answers.push(told.body);
      expect([told.body, t.cdp.all.length]).toEqual([{ ok: true, applied: false }, asked]);
      const half = await t.send('/link', { account: ACCOUNT }, { token: fx.fast });
      expect(half.status).toBe(200);
      answers.push(half.body);
      // Asked again, under the same reference, it is quoted and made anew with a place of its own; its dollars are free for it.
      Object.assign(t.cdp.state, { id: () => ORDER, order: {}, link: {} });
      t.cdp.state.order = { paymentTotal: '10' };
      const again = await t.order();
      answers.push(again.body);
      expect([again.status, again.body.orderId, again.body.paymentLink]).toEqual([200, ORDER, `${LINK}&useApplePaySandbox=true`]);
      expect(t.cdp.seen.filter((s) => s.method === 'POST').map((s) => s.body!.partnerUserRef)).toEqual(Array(2).fill(t.cdp.seen[0]!.body!.partnerUserRef));
      expect(cents(t)).toEqual([...before, 0, 1000]);
      const everything = JSON.stringify([answers, lines, ['onramp_refs', 'onramp_orders', 'onramp_slots'].map((n) => t.store.db.prepare(`SELECT * FROM ${n}`).all())]);
      for (const never of ['sessionToken=withheld', WITHHELD]) expect(everything).not.toContain(never);
    });
  }

  it('given again by Coinbase for a later request, its link leaves only once counted', async () => {
    const t = harness();
    t.cdp.state.order = { paymentTotal: '25.01' };
    await t.order();
    // The same order id and link, now under the cap: it is a place and dollars of its own before it leaves.
    t.cdp.state.order = { paymentTotal: '11' };
    expect([(await t.order()).status, cents(t)]).toEqual([200, [0, 1100]]);
  });

  it('counts among the six', async () => {
    const t = harness();
    t.cdp.state.id = () => crypto.randomUUID();
    t.cdp.state.order = { paymentTotal: '25.01' };
    for (let i = 0; i < 6; i++) expect((await t.order()).status).toBe(422);
    expect([(await t.order()).body.detail, t.cdp.seen.length, cents(t)]).toEqual(['orders', 6, [0, 0, 0, 0, 0, 0]]);
  });

  it('happens once to a place still open: one settled keeps its dollars, and one withheld settles no more', () => {
    const { sql, db } = sqlite();
    const a = takeSlot(sql, ALICE, 1000, 75_000, 1000) as { slot: string };
    expect(settleSlot(sql, a.slot, 1100, 75_000, 1000)).toEqual({ settled: true });
    withholdSlot(sql, a.slot);
    freeSlot(sql, a.slot);
    for (const cents of [1100, 75_000]) expect(() => settleSlot(sql, a.slot, cents, 75_000, 1000)).toThrow(/no such place/);
    const b = takeSlot(sql, ALICE, 1000, 75_000, 1000) as { slot: string };
    withholdSlot(sql, b.slot);
    expect(() => settleSlot(sql, b.slot, 1000, 75_000, 1000)).toThrow(/no such place/);
    freeSlot(sql, b.slot);
    expect(db.prepare('SELECT cents FROM onramp_slots ORDER BY rowid').all()).toEqual([{ cents: 1100 }, { cents: 0 }]);
  });
});

describe('a status', () => {
  it('answers the owner alone, and asks Coinbase only for the owner', async () => {
    const t = harness();
    await t.order();
    t.cdp.state.status = 'ONRAMP_ORDER_STATUS_PROCESSING';
    expect((await t.status()).body).toEqual({ ok: true, orderId: ORDER, status: 'processing', test: true });
    const asked = t.cdp.seen.length;
    expect(await t.status({ orderId: '00000000-0000-4000-8000-000000000000' })).toMatchObject({ status: 404, body: { error: 'order_not_found' } });
    t.store.db.prepare('UPDATE onramp_orders SET identity = ?').run(BOB);
    expect(await t.status()).toMatchObject({ status: 404, body: { error: 'order_not_found' } });
    for (const orderId of ['x', '../accounts', 7, undefined]) expect((await t.status({ orderId })).status).toBe(400);
    expect(t.cdp.seen).toHaveLength(asked);
  });

  it('refuses another order, another reference, and says when Coinbase does not answer', async () => {
    const t = harness();
    await t.order();
    t.cdp.state.order = { orderId: '00000000-0000-4000-8000-000000000000' };
    expect((await t.status()).status).toBe(503);
    t.cdp.state.order = { partnerUserRef: 'sandbox-other' };
    expect((await t.status()).status).toBe(503);
    t.cdp.state.reply = () => new Response('{}', { status: 404 });
    expect((await t.status()).status).toBe(404);
    t.cdp.state.reply = () => new Response('{}', { status: 500 });
    expect((await t.status()).status).toBe(503);
  });
});

describe('the mode of an order', () => {
  it('is its own: a switch turned since changes neither what is read nor what is said', async () => {
    const t = harness();
    // A live order, read on a plane that is live no more (a brake pulled while a card is charged).
    await t.store.record(ORDER, (await onrampIdentityOf(t.env, ACCOUNT))!, 'live-ref', 'payment');
    t.cdp.state.order = { partnerUserRef: 'live-ref', status: 'ONRAMP_ORDER_STATUS_COMPLETED' };
    expect((await t.status()).body).toEqual({ ok: true, orderId: ORDER, status: 'completed', test: false });
    expect((await t.deliver({ orderId: ORDER })).body).toEqual({ ok: true, applied: true });
    // Coinbase leaving the reference out says nothing else.
    t.cdp.state.order = { partnerUserRef: undefined };
    expect((await t.status()).body.test).toBe(false);
  });

  it('survives its reference being swept while Coinbase was answering', async () => {
    const t = harness();
    const record = t.store.record.bind(t.store);
    vi.spyOn(t.store, 'record').mockImplementationOnce((...args) => {
      t.store.db.prepare('DELETE FROM onramp_refs').run();
      return record(...args);
    });
    await t.order();
    const first = t.cdp.seen[0]!.body!.partnerUserRef;
    t.cdp.state.order = { orderId: '223e4567-e89b-12d3-a456-426614174000' };
    await t.order();
    expect(t.cdp.seen[1]!.body!.partnerUserRef).not.toBe(first);
    t.cdp.state.order = { partnerUserRef: first };
    expect((await t.status()).status).toBe(200);
  });
});

describe('the orders of a day', () => {
  const counted = (t: ReturnType<typeof harness>) => (t.store.db.prepare('SELECT COUNT(*) AS n FROM onramp_slots').get() as { n: number }).n;
  const unique = (t: ReturnType<typeof harness>) => {
    t.cdp.state.id = () => crypto.randomUUID();
    return t;
  };

  /** The dollars a person's places hold. */
  const held = (t: ReturnType<typeof harness>) => t.store.db.prepare('SELECT cents FROM onramp_slots ORDER BY taken_at, rowid').all().map((r) => Number(r.cents));
  const LIVE = ONRAMP_LIVE_DAY_CENTS;
  const place = (sql: OnrampSql, who: string, at: number, cents = 0) => takeSlot(sql, who, cents, LIVE, at);

  it('are six for a person, and the seventh asks nothing of Coinbase or of the proof', async () => {
    const t = unique(harness());
    for (let i = 0; i < 6; i++) expect((await t.order()).status).toBe(200);
    const r = await t.order();
    expect([r.status, r.body, r.headers.get('retry-after')]).toEqual([429, { ok: false, error: 'daily_limit', detail: 'orders' }, '86400']);
    expect([t.cdp.seen.length, t.cdp.quotes.length, t.claims.length, counted(t)]).toEqual([6, 6, 6, 6]);
    expect(t.store.db.prepare('SELECT DISTINCT identity FROM onramp_slots').all()).toEqual([{ identity: await onrampIdentityOf(t.env, ACCOUNT) }]);
    expect(JSON.parse(lines.at(-1)!)).toEqual({ kind: 'onramp', op: 'create', refused: 'daily_limit', detail: 'orders' });
    // A read still answers.
    const orderId = t.store.db.prepare('SELECT order_id FROM onramp_orders').get()!.order_id;
    t.cdp.state.id = () => String(orderId);
    expect((await t.status({ orderId })).status).toBe(200);
  });

  it('are six however many start at once', async () => {
    const t = unique(harness());
    t.cdp.state.order = { purchaseAmount: '5', paymentTotal: '5.40' };
    const all = await Promise.all(Array.from({ length: 9 }, () => t.order({ purchaseAmount: '5' })));
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 429, 429, 429]);
    expect([t.cdp.seen.length, held(t)]).toEqual([6, [540, 540, 540, 540, 540, 540]]);
  });

  it('count under the identity hash, whatever account it came from; another hash has its own', () => {
    const { sql } = sqlite();
    for (let i = 0; i < ONRAMP_DAILY_ORDERS; i++) expect(place(sql, ALICE, 1000 + i, 1000)).toHaveProperty('slot');
    expect(place(sql, ALICE, 2000)).toEqual({ over: 'orders', retryAt: 1000 + ONRAMP_DAY_MS });
    expect(place(sql, BOB, 2000, LIVE)).toHaveProperty('slot');
    expect(() => place(sql, '0xabc', 1000)).toThrow();
  });

  it('pay US$750 where a real card can be charged and US$75 elsewhere, by the plane mode alone', async () => {
    expect([ONRAMP_LIVE_DAY_CENTS, ONRAMP_TEST_DAY_CENTS, ONRAMP_DAILY_ORDERS]).toEqual([75_000, 7_500, 6]);
    const env = { CDP_ONRAMP_API_KEY_ID: 'k', CDP_ONRAMP_API_KEY_SECRET: key.apiKeySecret };
    const dayOf = (e: object) => onrampDayCents(onrampConfigOf({ ...env, ...e })!);
    expect(dayOf({ ENVIRONMENT: 'production', CDP_ONRAMP_LIVE: 'true' })).toBe(75_000);
    for (const e of [{ ENVIRONMENT: 'production' }, { ENVIRONMENT: 'staging', CDP_ONRAMP_LIVE: 'true' }, { CDP_ONRAMP_LIVE: 'true' }, {}]) expect([e, dayOf(e)]).toEqual([e, 7_500]);
    for (const live of [undefined, null, 'true', 1, {}]) expect(onrampDayCents({ live: live as unknown as boolean })).toBe(7_500);
  });

  it('hold the day to the last cent, before Coinbase is asked and on the card total before the link', async () => {
    const run = async (amounts: [string, string][]) => {
      const t = unique(harness());
      const said: unknown[] = [];
      for (const [purchaseAmount, paymentTotal] of amounts) {
        t.cdp.state.order = { purchaseAmount, paymentTotal };
        const r = await t.order({ purchaseAmount });
        expect(r.status === 200).toBe(JSON.stringify(r.body).includes('pay.coinbase'));
        said.push(r.status === 200 ? 200 : [r.status, r.body, r.headers.get('retry-after')]);
      }
      return { said, asked: t.cdp.seen.length, held: held(t), rows: Number(t.store.db.prepare('SELECT COUNT(*) AS n FROM onramp_orders').get()!.n) };
    };
    const full: [string, string] = ['24', '25'];
    const no = [429, { ok: false, error: 'daily_limit', detail: 'amount' }, '86400'];
    const withheld = [429, { ok: false, error: 'daily_limit', detail: 'total' }, '86400'];
    // US$75.00 fits; a cent more does not, and is refused before Coinbase when the purchase alone passes it.
    expect(await run([full, full, ['24', '25.00']])).toEqual({ said: [200, 200, 200], asked: 3, held: [2500, 2500, 2500], rows: 3 });
    expect(await run([full, full, ['24', '25'], ['1', '1']])).toEqual({ said: [200, 200, 200, no], asked: 3, held: [2500, 2500, 2500], rows: 3 });
    expect(await run([full, full, ['23', '24'], ['1', '1.00']])).toEqual({ said: [200, 200, 200, 200], asked: 4, held: [2500, 2500, 2400, 100], rows: 4 });
    // Its quote fits and its total does not, by a cent or by a millionth of a dollar: withheld, no row, its place kept and no dollars, so the same purchase fits after.
    for (const total of ['1.01', '1.000001']) expect(await run([full, full, ['23', '24'], ['1', total], ['1', '1']])).toEqual({ said: [200, 200, 200, withheld, 200], asked: 5, held: [2500, 2500, 2400, 0, 100], rows: 4 });
    // A total under the quote counts the quote, whatever Coinbase says.
    for (const total of ['23.99', '0', '0.00']) expect(await run([full, full, ['24', total], ['1', '1'], ['1', '1']])).toEqual({ said: [200, 200, 200, 200, no], asked: 4, held: [2500, 2500, 2400, 100], rows: 4 });
    // Too large for what is left, where a smaller one fits.
    expect(await run([full, full, ['10', '10.50'], ['20', '21'], ['13', '14']])).toEqual({ said: [200, 200, 200, no, 200], asked: 4, held: [2500, 2500, 1050, 1400], rows: 4 });
  });

  it('take four orders of US$179 live, which a reserve of the cap would not', () => {
    const { sql } = sqlite();
    for (let i = 0; i < 4; i++) {
      const p = place(sql, ALICE, 1000 + i, 17_000) as { slot: string };
      expect(settleSlot(sql, p.slot, 17_900, LIVE, 1000 + i)).toEqual({ settled: true });
    }
    expect(place(sql, ALICE, 2000, 3_400)).toHaveProperty('slot');
    expect(place(sql, ALICE, 2000, 1)).toEqual({ over: 'amount', retryAt: 1000 + ONRAMP_DAY_MS });
  });

  it('never pass the dollars however many start at once: not all the purchases, nor all the totals', async () => {
    const t = unique(harness());
    t.cdp.state.order = { purchaseAmount: '20', paymentTotal: '21' };
    let release = () => undefined as void;
    const answers = new Promise<void>((r) => (release = r));
    const settle = t.store.settle.bind(t.store);
    vi.spyOn(t.store, 'settle').mockImplementation(async (...a) => (await answers, settle(...a)));
    const all = Promise.all(Array.from({ length: 5 }, () => t.order({ purchaseAmount: '20' })));
    await vi.waitFor(() => expect(t.cdp.seen).toHaveLength(3));
    expect(held(t)).toEqual([2000, 2000, 2000]);
    release();
    expect((await all).map((r) => r.status).sort()).toEqual([200, 200, 200, 429, 429]);
    expect(held(t)).toEqual([2100, 2100, 2100]);

    // Three whose quotes fit and whose totals do not: the first is withheld, and its dollars leave room for the other two.
    const u = unique(harness());
    u.cdp.state.order = { purchaseAmount: '24.50', paymentTotal: '25' };
    u.store.db.prepare('INSERT INTO onramp_slots (slot, identity, cents, taken_at) VALUES (?, ?, ?, ?)').run('old', (await onrampIdentityOf(u.env, ACCOUNT))!, 100, NOW - 5000);
    const three = await Promise.all([1, 2, 3].map(() => u.order({ purchaseAmount: '24.50' })));
    expect(three.map((r) => r.status).sort()).toEqual([200, 200, 429]);
    expect(held(u).sort((x, y) => x - y)).toEqual([0, 100, 2500, 2500]);
    expect(u.store.db.prepare('SELECT COUNT(*) AS n FROM onramp_orders').get()).toEqual({ n: 2 });
    const withheld = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.detail === 'total');
    expect(withheld).toEqual(Array(1).fill({ kind: 'onramp', op: 'create', refused: 'daily_limit', detail: 'total' }));
  });

  it('leave the link here when the total cannot be settled, and count the quote', async () => {
    const t = unique(harness());
    vi.spyOn(t.store, 'settle').mockRejectedValueOnce(new Error('down'));
    const r = await t.order();
    expect([r.status, r.body, held(t)]).toEqual([503, { ok: false, error: 'onramp_unavailable' }, [1000]]);
    expect(t.store.db.prepare('SELECT COUNT(*) AS n FROM onramp_orders').get()).toEqual({ n: 0 });
    // Its place gone from under it: nothing to settle, so no link.
    const take = t.store.take.bind(t.store);
    vi.spyOn(t.store, 'take').mockImplementationOnce(async (...a) => {
      const p = await take(...a);
      t.store.db.exec('DELETE FROM onramp_slots');
      return p;
    });
    expect((await t.order()).status).toBe(503);
  });

  it('keep the quoted total of an order of unknown fate, and free the dollars of one surely not made or withheld over the cap', async () => {
    for (const [status, dollars] of [[500, [1031]], [408, [1031]], [409, [1031]], [400, []]] as const) {
      const t = unique(harness());
      t.cdp.state.quote = { paymentTotal: '10.301' };
      t.cdp.state.reply = () => new Response('{"errorType":"x"}', { status });
      await t.order();
      expect([status, held(t)]).toEqual([status, dollars]);
    }
    // No answer, a redirect, an answer that is not the order asked for: its fate, or what it says, is not known.
    for (const change of [{ reply: () => { throw new TypeError('network'); } }, { reply: () => new Response(null, { status: 307 }) }, { order: { destinationNetwork: 'ethereum' } }, { order: { paymentTotal: 'x' } }, { link: { url: 'http://pay.coinbase.com/x' } }]) {
      const t = unique(harness());
      Object.assign(t.cdp.state, { quote: { paymentTotal: '10.301' } }, change);
      expect([(await t.order()).status, held(t)]).toEqual([503, [1031]]);
    }
    const over = unique(harness());
    over.cdp.state.order = { paymentTotal: '25.01' };
    const r = await over.order();
    expect([r.status, r.body, held(over)]).toEqual([422, { ok: false, error: 'over_cap', detail: 'total' }, [0]]);
    // When even that cannot be written, the dollars stay, and nothing is answered but the refusal.
    vi.spyOn(over.store, 'withhold').mockRejectedValueOnce(new Error('down'));
    expect([(await over.order()).body.error, held(over), lines.some((l) => l === JSON.stringify({ kind: 'onramp', op: 'withhold', error: 'Error' }))]).toEqual(['over_cap', [0, 1000], true]);
  });

  it('follow the mode of the plane now: what a person spent in the other one counts', () => {
    // Live, then not: the live dollars are over the test day until they go.
    const { sql } = sqlite();
    place(sql, ALICE, 1000, 8_000);
    expect(takeSlot(sql, ALICE, 100, ONRAMP_TEST_DAY_CENTS, 2000)).toEqual({ over: 'amount', retryAt: 1000 + ONRAMP_DAY_MS });
    expect(takeSlot(sql, ALICE, 100, ONRAMP_TEST_DAY_CENTS, 1000 + ONRAMP_DAY_MS)).toHaveProperty('slot');
    // Not live, then live: the test dollars count.
    const { sql: other } = sqlite();
    for (let i = 0; i < 3; i++) expect(takeSlot(other, ALICE, 2_500, ONRAMP_TEST_DAY_CENTS, 1000 + i)).toHaveProperty('slot');
    expect(takeSlot(other, ALICE, 100, ONRAMP_TEST_DAY_CENTS, 2000)).toHaveProperty('over', 'amount');
    expect(place(other, ALICE, 2000, LIVE - 7_499)).toHaveProperty('over', 'amount');
    expect(place(other, ALICE, 2000, LIVE - 7_500)).toHaveProperty('slot');
    // A switch between the place and its total: the limit of the one who settles.
    const { sql: turned, db } = sqlite();
    const p = place(turned, ALICE, 1000, 7_000) as { slot: string };
    expect(settleSlot(turned, p.slot, 7_400, ONRAMP_TEST_DAY_CENTS, 1000)).toEqual({ settled: true });
    expect(() => settleSlot(turned, (place(turned, BOB, 1000, 7_000) as { slot: string }).slot, 7_501, ONRAMP_TEST_DAY_CENTS, 1000)).toThrow();
    expect(db.prepare('SELECT cents FROM onramp_slots WHERE slot = ?').get(p.slot)).toEqual({ cents: 7_400 });
  });

  it('take whole cents within the day only, so no odd number compares as fitting', () => {
    const { sql, db } = sqlite();
    const p = place(sql, ALICE, 1000, 100) as { slot: string };
    for (const [cents, day] of [[NaN, LIVE], [-1, LIVE], [0.5, LIVE], [Infinity, Infinity], [100, NaN], [100, Infinity], [LIVE + 1, LIVE], ['100', LIVE], [undefined, LIVE], [100, undefined]] as [number, number][]) {
      expect(() => takeSlot(sql, ALICE, cents, day, 1000)).toThrow(/whole/);
      expect(() => settleSlot(sql, p.slot, cents, day, 1000)).toThrow(/whole/);
    }
    expect(() => settleSlot(sql, 'none', 100, LIVE, 1000)).toThrow(/no such place/);
    expect(db.prepare('SELECT cents FROM onramp_slots').all()).toEqual([{ cents: 100 }]);
  });

  it('count from when they settle, so no 24 hours of them pass the limit', () => {
    const { sql, db } = sqlite();
    const DAY = ONRAMP_DAY_MS;
    const late = 20_000;
    // Three of US$250, settled twenty seconds after they were taken.
    const three = [0, 1, 2].map((i) => place(sql, ALICE, 1000 + i, 20_000) as { slot: string });
    for (const p of three) expect(settleSlot(sql, p.slot, 25_000, LIVE, 1000 + late)).toEqual({ settled: true });
    expect(place(sql, ALICE, 1000 + DAY, 100)).toEqual({ over: 'amount', retryAt: 1000 + late + DAY });
    expect(place(sql, ALICE, 1000 + late + DAY - 1, 100)).toHaveProperty('retryAt');
    expect(place(sql, ALICE, 1000 + late + DAY, 25_000)).toHaveProperty('slot');
    // One that ended its day while Coinbase was answering is no reason to withhold.
    place(sql, BOB, 1000, 50_000);
    const p = place(sql, BOB, 1000 + DAY - 1, 25_000) as { slot: string };
    const early = place(sql, BOB, 1000 + DAY - 1, 0) as { slot: string };
    expect(settleSlot(sql, early.slot, 1, LIVE, 1000 + DAY - 1)).toEqual({ retryAt: 1000 + DAY });
    expect(settleSlot(sql, p.slot, 25_001, LIVE, 1000 + DAY)).toEqual({ settled: true });
    sweepOrders(sql, 1000 + DAY);
    // Past its own day, not swept, its room may be another's: it settles no more.
    const { sql: stale } = sqlite();
    const old = place(stale, ALICE, 1000, 20_000) as { slot: string };
    expect(() => settleSlot(stale, old.slot, 20_000, LIVE, 1000 + DAY)).toThrow(/no such place/);
    expect(settleSlot(stale, old.slot, 20_000, LIVE, 1000 + DAY - 1)).toEqual({ settled: true });
    // A clock set back moves no place back.
    const back = place(sql, BOB, 1000 + DAY, 100) as { slot: string };
    expect(settleSlot(sql, back.slot, 101, LIVE, 5)).toEqual({ settled: true });
    expect(db.prepare('SELECT taken_at, cents FROM onramp_slots WHERE slot = ?').get(back.slot)).toEqual({ taken_at: 1000 + DAY, cents: 101 });
  });

  it('say a withheld order apart, and when its total has room', () => {
    const { sql, db } = sqlite();
    for (const [i, cents] of [1_000, 20_000, 20_000, 10_200].entries()) place(sql, ALICE, 1000 + i, cents);
    // The purchase fits when the first is gone; with its fees it does not.
    expect(place(sql, ALICE, 2000, 24_500)).toEqual({ over: 'amount', retryAt: 1000 + ONRAMP_DAY_MS });
    const p = place(sql, ALICE, 1000 + ONRAMP_DAY_MS, 24_500) as { slot: string };
    // Withheld it counts nothing, so its total has room as soon as the next place goes.
    expect(settleSlot(sql, p.slot, 25_000, LIVE, 1000 + ONRAMP_DAY_MS)).toEqual({ retryAt: 1001 + ONRAMP_DAY_MS });
    expect(db.prepare('SELECT cents, taken_at FROM onramp_slots WHERE slot = ?').get(p.slot)).toEqual({ cents: 0, taken_at: 1000 + ONRAMP_DAY_MS });
    expect(place(sql, ALICE, 1001 + ONRAMP_DAY_MS, 25_000)).toHaveProperty('slot');
    // By its total, where its purchase would have room sooner.
    for (const [i, cents] of [400, 25_000, 24_900].entries()) place(sql, BOB, 1000 + i, cents);
    const q = place(sql, BOB, 2000, 24_500) as { slot: string };
    expect(settleSlot(sql, q.slot, 25_200, LIVE, 2000)).toEqual({ retryAt: 1001 + ONRAMP_DAY_MS });
    expect(place(sql, BOB, 2001, 24_700)).toHaveProperty('slot');
  });

  it('say when both limits leave room again', () => {
    const { sql } = sqlite();
    for (const [i, cents] of [10_000, 30_000, 5_000, 5_000, 5_000, 5_000].entries()) place(sql, ALICE, 1000 + i, cents);
    // Six places: the first gone is room for the count, and the second for the dollars.
    expect(place(sql, ALICE, 2000, 25_000)).toEqual({ over: 'orders', retryAt: 1000 + ONRAMP_DAY_MS });
    expect(place(sql, ALICE, 2000, 25_001)).toEqual({ over: 'orders', retryAt: 1001 + ONRAMP_DAY_MS });
    const { sql: two } = sqlite();
    for (const [i, cents] of [10_000, 30_000, 30_000].entries()) place(two, ALICE, 1000 + i, cents);
    expect(place(two, ALICE, 2000, 15_000)).toEqual({ over: 'amount', retryAt: 1000 + ONRAMP_DAY_MS });
    expect(place(two, ALICE, 2000, 15_001)).toEqual({ over: 'amount', retryAt: 1001 + ONRAMP_DAY_MS });
  });

  it('do not count what Coinbase refused, and count what it made or may have made, whatever becomes of it', async () => {
    const t = unique(harness());
    const reply = (status: number, errorType = 'x') => () => (t.cdp.state.reply = () => new Response(JSON.stringify({ errorType }), { status }));
    const cases: [string, 0 | 1, () => void][] = [
      ['refused', 0, reply(400, 'guest_region_forbidden')],
      ['refused by the person limit', 0, reply(429, 'guest_transaction_limit')],
      ['rate limited', 0, reply(429, 'rate_limit_exceeded')],
      ['a bad key', 0, reply(401)],
      ['refused, 499', 0, reply(499)],
      ['timed out', 1, reply(408)],
      ['a conflict', 1, reply(409)],
      ['refused, 407', 0, reply(407)],
      ['refused, 410', 0, reply(410)],
      ['no answer', 1, () => (t.cdp.state.reply = () => { throw new TypeError('network'); })],
      ['a 5xx', 1, reply(500)],
      ['a redirect', 1, reply(307)],
      ['over the cap', 1, () => (t.cdp.state.order = { paymentTotal: '25.01' })],
      ['another order than asked', 1, () => (t.cdp.state.order = { destinationNetwork: 'ethereum' })],
      ['no order in the answer', 1, reply(200)],
      ['not recorded', 1, () => void vi.spyOn(t.store, 'record').mockRejectedValueOnce(new Error('full'))],
    ];
    for (const [name, n, set] of cases) {
      set();
      expect([name, (await t.order()).body.ok, counted(t)]).toEqual([name, false, n]);
      Object.assign(t.cdp.state, { reply: null, order: {} });
      t.store.db.exec('DELETE FROM onramp_slots');
    }
    // Refused before it was asked.
    expect([noOrderMade(new OnrampRefusal('over_cap')), noOrderMade(new OnrampRefusal('over_cap', undefined, true)), noOrderMade(new Error('x'))]).toEqual([true, false, false]);
    for (const verifier of [() => Promise.resolve(false), () => Promise.reject(new Error('down'))]) {
      const no = harness({ verifier });
      for (let i = 0; i < 8; i++) expect((await no.order()).status).not.toBe(429);
      expect(counted(no)).toBe(0);
    }
    const unmade = harness({ deps: { client: () => { throw new Error('no key'); } } });
    expect([(await unmade.order()).status, counted(unmade)]).toEqual([503, 0]);
    // A key that cannot be read: nothing was sent.
    const badKey = harness({ env: { CDP_ONRAMP_API_KEY_SECRET: 'not-a-key' } });
    expect([(await badKey.order()).status, counted(badKey), badKey.cdp.all.length]).toEqual([503, 0, 0]);
    // A card declined, a link left unpaid: counted.
    for (let i = 0; i < 6; i++) expect((await t.order()).status).toBe(200);
    t.store.db.prepare(`UPDATE onramp_orders SET status = 'failed'`).run();
    expect((await t.order()).status).toBe(429);
  });

  it('are ended before the answer, by work the Worker is kept alive for', async () => {
    const t = unique(harness());
    t.cdp.state.reply = () => new Response('{"errorType":"guest_region_forbidden"}', { status: 400 });
    const free = t.store.free.bind(t.store);
    let release = () => undefined as void;
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(t.store, 'free').mockImplementation(async (slot) => {
      await gate;
      return free(slot);
    });
    const kept: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void kept.push(p), passThroughOnException: () => undefined } as unknown as ExecutionContext;
    // The caller is gone: only what the Worker was asked to wait for is awaited.
    let ended = false;
    let answered = false;
    const answer = t.order({}, { ctx }).then((r) => ((answered = true), r));
    await vi.waitFor(() => expect(kept).toHaveLength(1));
    void kept[0]!.then(() => (ended = true));
    await new Promise((r) => setTimeout(r, 20));
    expect([ended, answered, counted(t)]).toEqual([false, false, 1]);
    release();
    expect([await kept[0], counted(t)]).toEqual([undefined, 0]);
    expect((await answer).status).toBe(422);
  });

  it('answer a withheld order only once its dollars are off, in work the Worker is kept alive for', async () => {
    const t = unique(harness());
    t.cdp.state.order = { paymentTotal: '25.01' };
    const withhold = t.store.withhold.bind(t.store);
    let release = () => undefined as void;
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(t.store, 'withhold').mockImplementation(async (slot) => (await gate, withhold(slot)));
    const kept: Promise<unknown>[] = [];
    let ended = false;
    const answer = t.order({}, { ctx: { waitUntil: (p: Promise<unknown>) => void kept.push(p), passThroughOnException: () => undefined } as unknown as ExecutionContext });
    await vi.waitFor(() => expect(kept).toHaveLength(1));
    void kept[0]!.then(() => (ended = true));
    await new Promise((r) => setTimeout(r, 20));
    expect([ended, held(t)]).toEqual([false, [1000]]);
    release();
    await kept[0];
    expect([(await answer).status, held(t)]).toEqual([422, [0]]);
  });

  it('say when there is room, in whole seconds and never under one', async () => {
    for (const [inMs, said] of [[90_500, '91'], [1, '1'], [-5_000, '1']] as const) {
      const t = harness();
      vi.spyOn(t.store, 'take').mockResolvedValue({ over: 'orders', retryAt: NOW + inMs });
      expect((await t.order()).headers.get('retry-after')).toBe(said);
      expect(t.cdp.seen).toHaveLength(0);
    }
  });

  it('count when the place cannot be given back, and refuse when it cannot be taken', async () => {
    const t = unique(harness());
    t.cdp.state.reply = () => new Response('{}', { status: 400 });
    vi.spyOn(t.store, 'free').mockRejectedValue(new Error('down'));
    expect((await t.order()).status).toBe(422);
    expect(counted(t)).toBe(1);
    expect(lines.at(-1)).toBe(JSON.stringify({ kind: 'onramp', op: 'free', error: 'Error' }));
    const shut = harness();
    vi.spyOn(shut.store, 'take').mockRejectedValue(new Error('down'));
    expect((await shut.order()).status).toBe(503);
    expect(shut.cdp.seen).toHaveLength(0);
    // Nor asked for a quote when the day cannot be read.
    const blind = harness();
    vi.spyOn(blind.store, 'noRoom').mockRejectedValue(new Error('down'));
    expect([(await blind.order()).status, blind.cdp.all.length, blind.claims.length]).toEqual([503, 0, 0]);
  });

  it('are of the 24 hours before, to the millisecond, and no midnight resets them', () => {
    const { sql } = sqlite();
    const late = Date.UTC(2026, 11, 1, 23, 59);
    for (const at of [late - 1000, late, late, late, late, late]) place(sql, ALICE, at);
    expect(place(sql, ALICE, late + 120_000)).toEqual({ over: 'orders', retryAt: late - 1000 + ONRAMP_DAY_MS });
    expect(place(sql, ALICE, late - 1000 + ONRAMP_DAY_MS - 1)).toHaveProperty('retryAt');
    expect(place(sql, ALICE, late - 1000 + ONRAMP_DAY_MS)).toHaveProperty('slot');
    expect(place(sql, ALICE, late - 1000 + ONRAMP_DAY_MS)).toEqual({ over: 'orders', retryAt: late + ONRAMP_DAY_MS });
    // A clock set back frees nothing.
    expect(place(sql, ALICE, late - 60_000)).toHaveProperty('retryAt');
    // Nor the dollars, to the millisecond.
    place(sql, BOB, late, LIVE);
    expect(place(sql, BOB, late + ONRAMP_DAY_MS - 1, 1)).toEqual({ over: 'amount', retryAt: late + ONRAMP_DAY_MS });
    expect(place(sql, BOB, late - 60_000, 1)).toHaveProperty('retryAt');
    expect(place(sql, BOB, late + ONRAMP_DAY_MS, LIVE)).toHaveProperty('slot');
  });

  it('outlive the reference, the order rows and the sweep, and go after their day', () => {
    const { sql, db } = sqlite();
    refOf(sql, ALICE, 0);
    for (let i = 0; i < 6; i++) place(sql, ALICE, 1000);
    const one = place(sql, BOB, 1000, LIVE) as { slot: string };
    freeSlot(sql, one.slot);
    expect(place(sql, BOB, 1000, LIVE)).not.toEqual(one);
    db.exec('DELETE FROM onramp_refs; DELETE FROM onramp_orders');
    expect(sweepOrders(sql, 1000 + ONRAMP_DAY_MS - 1)).toBe(true);
    expect(place(sql, ALICE, 1000 + ONRAMP_DAY_MS - 1)).toHaveProperty('retryAt');
    expect(sweepOrders(sql, 1000 + ONRAMP_DAY_MS)).toBe(false);
    expect(db.prepare('SELECT * FROM onramp_slots').all()).toEqual([]);
  });
});

describe('what is kept', () => {
  it('is the reference, the order row and the place with its dollars, and no address, link, token, IP or account; no log line carries one either', async () => {
    const t = harness();
    const r = await t.order();
    await t.status();
    const tables = t.store.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as { name: string }[];
    expect(tables.map((x) => x.name)).toEqual(['onramp_orders', 'onramp_quotes', 'onramp_refs', 'onramp_slots']);
    expect((t.store.db.prepare('PRAGMA table_info(onramp_quotes)').all() as { name: string }[]).map((c) => c.name)).toEqual(['identity', 'asked_at']);
    const columns = (n: string) => (t.store.db.prepare(`PRAGMA table_info(${n})`).all() as { name: string }[]).map((c) => c.name);
    expect([columns('onramp_slots'), columns('onramp_refs'), columns('onramp_orders')]).toEqual([['slot', 'identity', 'cents', 'taken_at', 'open'], ['identity', 'ref', 'asked_at'], ['order_id', 'identity', 'ref', 'status', 'created_at', 'updated_at']]);
    const rows = JSON.stringify(tables.map((x) => t.store.db.prepare(`SELECT * FROM ${x.name}`).all()));
    for (const text of [rows, lines.join('\n')]) {
      for (const v of [TO, '10.50', 'pay.coinbase', 'sessionToken', 'auth-token', IP, ACCOUNT.slice(2), '0xabc']) expect(text.toLowerCase()).not.toContain(v.toLowerCase());
    }
    expect(lines.join('\n')).not.toContain(ORDER);
    expect(JSON.stringify(r.body)).not.toContain('auth-token');
    expect(rows).toContain((await onrampIdentityOf(t.env, ACCOUNT))!);
  });

  it('moves forward only, and goes after its time with a reference nothing uses', () => {
    const { sql, db } = sqlite();
    const ref = refOf(sql, ALICE, 1000);
    expect(refOf(sql, ALICE, 1000)).toBe(ref);
    expect(refOf(sql, BOB, 1000)).not.toBe(ref);
    expect(() => refOf(sql, '0xabc', 1000)).toThrow();
    recordOrder(sql, ORDER, ALICE, `sandbox-${ref}`, 'verification', 1000);
    expect(() => recordOrder(sql, ORDER, BOB, 'sandbox-x', 'verification', 1000)).toThrow();
    const walk: [OnrampStatus, OnrampStatus][] = [['payment', 'payment'], ['verification', 'payment'], ['processing', 'processing'], ['completed', 'completed'], ['failed', 'completed'], ['processing', 'completed']];
    for (const [said, kept] of walk) expect(followOrder(sql, ORDER, said, 2000)).toBe(kept);
    recordOrder(sql, 'f'.repeat(36), ALICE, 'sandbox-x', 'failed', 2000);
    expect(followOrder(sql, 'f'.repeat(36), 'completed', 2000)).toBe('failed');
    expect(followOrder(sql, '0'.repeat(36), 'completed', 2000)).toBeNull();
    expect(rowOf(sql, ORDER)).toEqual({ identity: ALICE, ref: `sandbox-${ref}`, status: 'completed' });
    expect(sweepOrders(sql, 2000 + ONRAMP_KEEP_MS - 1)).toBe(true);
    expect(db.prepare('SELECT identity FROM onramp_refs').all()).toEqual([{ identity: ALICE }]);
    expect(sweepOrders(sql, 2000 + ONRAMP_KEEP_MS)).toBe(false);
    expect(db.prepare('SELECT * FROM onramp_refs').all()).toEqual([]);
  });

  it('keeps a reference no order uses for a day after it was asked for, so a signed statement still names it', () => {
    const { sql, db } = sqlite();
    const ref = refOf(sql, ALICE, 1000);
    // The daily sweep, between /link and /orders.
    expect(sweepOrders(sql, 1000 + ONRAMP_REF_KEEP_MS - 1)).toBe(true);
    expect(refOf(sql, ALICE, 1000 + ONRAMP_REF_KEEP_MS - 1)).toBe(ref);
    expect(sweepOrders(sql, 1000 + ONRAMP_REF_KEEP_MS)).toBe(true);
    expect(refOf(sql, ALICE, 5000)).toBe(ref);
    expect(sweepOrders(sql, 5000 + ONRAMP_REF_KEEP_MS)).toBe(false);
    expect(db.prepare('SELECT * FROM onramp_refs').all()).toEqual([]);
    expect(refOf(sql, ALICE, 6000)).not.toBe(ref);
  });

  it('hashes the account under a key and a domain of its own', async () => {
    const { kycIdentityOf } = await import('../src/services/kyc/config.js');
    const secret = 's'.repeat(40);
    const id = await onrampIdentityOf({ ONRAMP_IDENTITY_KEY: secret }, ACCOUNT);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(await onrampIdentityOf({ ONRAMP_IDENTITY_KEY: secret }, ACCOUNT.toUpperCase().replace('0X', '0x'))).toBe(id);
    expect(await kycIdentityOf({ KYC_IDENTITY_KEY: secret }, ACCOUNT)).not.toBe(id);
    expect(await onrampIdentityOf({}, ACCOUNT)).toBeNull();
  });
});

describe('OnrampDO', () => {
  it('runs the store under the environment object, and sweeps on an alarm it keeps while rows are left', async () => {
    const { OnrampDO } = await import('../src/services/onrampDO.js');
    const { sql, db } = sqlite();
    let alarm: number | null = null;
    const ctx = {
      blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
      storage: { sql, transactionSync: <T>(fn: () => T) => fn(), getAlarm: () => Promise.resolve(alarm), setAlarm: (t: number) => Promise.resolve(void (alarm = t)) },
    };
    const object = new OnrampDO(ctx as unknown as DurableObjectState, {} as Env);
    const names: string[] = [];
    const ns = { idFromName: (n: string) => (names.push(n), n), get: () => object } as unknown as Env['ONRAMP_DO'];
    const store = onrampStoreOf({ ENVIRONMENT: 'staging', ONRAMP_DO: ns })!;
    const ref = await store.ref(ALICE);
    // A reference alone, from /link, is swept too.
    expect(alarm).not.toBeNull();
    alarm = null;
    expect(await store.ref(ALICE)).toBe(ref);
    await store.record(ORDER, ALICE, `sandbox-${ref}`, 'verification');
    expect(alarm).not.toBeNull();
    expect(await store.row(ORDER)).toEqual({ identity: ALICE, ref: `sandbox-${ref}`, status: 'verification' });
    expect(await store.follow(ORDER, 'payment')).toBe('payment');
    expect(new Set(names)).toEqual(new Set(['onramp:staging']));
    alarm = null;
    await object.alarm();
    expect(alarm).not.toBeNull();
    db.prepare('UPDATE onramp_orders SET updated_at = 0').run();
    alarm = null;
    await object.alarm();
    // The order is gone and its reference was asked for today.
    expect([alarm !== null, db.prepare('SELECT COUNT(*) AS n FROM onramp_orders').get()]).toEqual([true, { n: 0 }]);
    db.prepare('UPDATE onramp_refs SET asked_at = 0').run();
    // The day's quotes, through the object: counted, and swept.
    alarm = null;
    const asked = await Promise.all(Array.from({ length: 32 }, () => store.takeQuote(BOB, 100, 75_000)));
    expect([alarm !== null, asked.filter((q) => q === null).length, asked.filter((q) => q !== null && q.retryAt > Date.now()).length]).toEqual([true, 30, 2]);
    expect(await store.noRoom(BOB, 100, 75_000)).toMatchObject({ over: 'quotes' });
    db.prepare('UPDATE onramp_quotes SET asked_at = 0').run();
    alarm = null;
    await object.alarm();
    expect([alarm, db.prepare('SELECT * FROM onramp_quotes').all()]).toEqual([null, []]);
    // The day's places, through the object: taken at once, six and no more, settled and given back.
    alarm = null;
    const places = await Promise.all(Array.from({ length: 8 }, () => store.take(BOB, 10_000, 75_000)));
    expect([alarm !== null, places.filter((p) => 'slot' in p).length]).toEqual([true, 6]);
    const first = (places[0] as { slot: string }).slot;
    const takenAt = () => Number(db.prepare('SELECT taken_at FROM onramp_slots WHERE slot = ?').get(first)!.taken_at);
    db.prepare('UPDATE onramp_slots SET taken_at = taken_at - 60000 WHERE slot = ?').run(first);
    const before = takenAt();
    expect(await store.settle(first, 25_000, 75_000)).toEqual({ settled: true });
    expect(takenAt()).toBeGreaterThanOrEqual(before + 60_000);
    expect(await store.settle((places[1] as { slot: string }).slot, 10_001, 75_000)).toHaveProperty('retryAt');
    // A settled place is not given back, nor withheld; one still open is, its place kept.
    const cents = () => db.prepare("SELECT cents FROM onramp_slots WHERE identity = ? ORDER BY rowid").all(BOB).map((r) => Number(r.cents));
    await store.free(first);
    await store.withhold(first);
    expect(cents()).toEqual([25_000, 0, 10_000, 10_000, 10_000, 10_000]);
    await store.withhold((places[2] as { slot: string }).slot);
    expect(cents()).toEqual([25_000, 0, 0, 10_000, 10_000, 10_000]);
    expect(await store.noRoom(BOB, 20_000, 75_000)).toMatchObject({ over: 'orders' });
    await store.free((places[3] as { slot: string }).slot);
    expect(await store.noRoom(BOB, 30_001, 75_000)).toMatchObject({ over: 'amount' });
    expect(await store.noRoom(BOB, 30_000, 75_000)).toBeNull();
    expect(cents()).toHaveLength(5);
    expect(await store.take(BOB, 30_000, 75_000)).toHaveProperty('slot');
    // A quote looks at the dollars asked for, through the object too, and one refused is not counted.
    await store.take(ALICE, 50_000, 75_000);
    expect(await store.takeQuote(ALICE, 25_001, 75_000)).toMatchObject({ over: 'amount' });
    expect(db.prepare('SELECT * FROM onramp_quotes').all()).toEqual([]);
    expect(await store.takeQuote(ALICE, 25_000, 75_000)).toBeNull();
    db.prepare('UPDATE onramp_quotes SET asked_at = 0').run();
    db.prepare('UPDATE onramp_slots SET taken_at = 0').run();
    alarm = null;
    await object.alarm();
    expect([alarm, db.prepare('SELECT COUNT(*) AS n FROM onramp_orders').get()]).toEqual([null, { n: 0 }]);
    expect(onrampStoreOf({ ENVIRONMENT: 'staging' })).toBeNull();
  });
});

describe('the webhook', () => {
  it('answers GET and HEAD with 200', async () => {
    const t = harness();
    for (const method of ['GET', 'HEAD']) expect((await t.send('/webhooks/cdp', null, { method, token: null })).status).toBe(200);
  });

  it('a signed delivery makes the row follow Coinbase, whatever the delivery says', async () => {
    const t = harness();
    await t.order();
    t.cdp.state.status = 'ONRAMP_ORDER_STATUS_PROCESSING';
    expect((await t.deliver({ orderId: ORDER, eventType: 'onramp.transaction.success', status: 'ONRAMP_ORDER_STATUS_COMPLETED', partnerUserRef: 'sandbox-x' })).body).toEqual({ ok: true, applied: true });
    expect((await t.store.row(ORDER))?.status).toBe('processing');
    expect(t.cdp.seen.at(-1)!.url).toBe(`https://api.cdp.coinbase.com/platform/v2/onramp/orders/${ORDER}`);
  });

  it('refuses an unsigned one, and asks Coinbase nothing for an order of no row', async () => {
    const t = harness();
    await t.order();
    const asked = t.cdp.seen.length;
    expect(await t.deliver({ orderId: ORDER }, 'wrong')).toMatchObject({ status: 401, body: { error: 'invalid_signature' } });
    expect((await t.send('/webhooks/cdp', { orderId: ORDER }, { token: null })).status).toBe(401);
    for (const body of [{ orderId: '00000000-0000-4000-8000-000000000000' }, { transactionId: ORDER }, { orderId: 7 }, null, 'x', []]) {
      expect(await t.deliver(body)).toMatchObject({ status: 200, body: { ok: true, applied: false } });
    }
    expect(t.cdp.seen).toHaveLength(asked);
    expect(await harness({ env: { CDP_ONRAMP_WEBHOOK_SECRET: ' , ' } }).deliver({ orderId: ORDER }, 'any')).toMatchObject({ status: 503 });
  });

  it('answers 503 for a redelivery when Coinbase does not answer, caps the body, and has buckets of its own', async () => {
    const t = harness();
    await t.order();
    t.cdp.state.reply = () => new Response('{}', { status: 502 });
    expect((await t.deliver({ orderId: ORDER })).status).toBe(503);
    expect((await t.send('/webhooks/cdp', 'x'.repeat(ONRAMP_MAX_WEBHOOK + 1), { token: null })).status).toBe(413);
    const seen: string[] = [];
    const record = limiter((k) => (seen.push(k), true));
    const own = harness({ env: { ONRAMP_WEBHOOK_RL: record } });
    await own.deliver({ orderId: ORDER }, 'wrong');
    expect(seen.splice(0)).toEqual([`onramp-webhook-ip:${IP}`]);
    await own.deliver({ orderId: ORDER });
    expect(seen).toEqual([`onramp-webhook-ip:${IP}`, 'onramp-webhook:global']);
    for (const refuse of ['onramp-webhook-ip', 'onramp-webhook:global']) expect((await harness({ env: { ONRAMP_WEBHOOK_RL: limiter((k) => !k.startsWith(refuse)) } }).deliver({ orderId: ORDER })).status).toBe(429);
    expect((await harness({ env: { ONRAMP_IP_RL: limiter(() => false), ONRAMP_GLOBAL_RL: limiter(() => false) } }).deliver({ orderId: ORDER })).status).toBe(200);
  });
});

describe('never a KYC result (0103 question 19)', () => {
  it('neither side imports the other', () => {
    const read = (dir: string) => readdirSync(new URL(`../src/${dir}`, import.meta.url)).map((f) => readFileSync(new URL(`../src/${dir}/${f}`, import.meta.url), 'utf8'));
    const file = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    const imports = (s: string) => [...s.matchAll(/(?:from|import\()\s*'([^']+)'/g)].map((m) => m[1]!);
    const onramp = [...read('services/onramp'), file('services/onrampDO.ts'), file('routes/onramp.ts')].flatMap(imports);
    const kyc = [...read('services/kyc'), file('services/kycDO.ts'), file('routes/kyc.ts')].flatMap(imports);
    expect(onramp.length).toBeGreaterThan(10);
    expect(onramp.filter((i) => /kyc/i.test(i))).toEqual([]);
    expect(kyc.filter((i) => /onramp/i.test(i))).toEqual([]);
  });

  it('the config keeps it off and never live', () => {
    const config = readFileSync(new URL('../cloudflare.config.ts', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    expect(config).toContain('ONRAMP_ENABLED: bindings.text("false")');
    expect(config).not.toContain('CDP_ONRAMP_LIVE');
  });
});
