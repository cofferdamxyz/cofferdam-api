// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The one configuration of the card ramp that charges a card: a production
 * plane with `CDP_ONRAMP_LIVE="true"`, on mocked HTTP. Its session is on Base,
 * which no fixture token names, so the session check is a stub here and only
 * here (`test/onramp.test.ts` runs the real one).
 */

import { Hono } from 'hono';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env.js';
import { createOnrampRoutes } from '../src/routes/onramp.js';
import { TIER } from '../src/services/ceremony.js';
import { createOnrampClient, type OnrampStatus } from '../src/services/onramp/client.js';
import type { OnrampRow } from '../src/services/onramp/store.js';
import type { RampClaim } from '../src/services/ramp/verifier.js';
import { testKey, type TestKey } from './fixtures/kyc/fakeCdpCustomers.js';

const ACCOUNT = '0xabababababababababababababababababababab';
const TO = '0x1111111111111111111111111111111111111111';
const ORDER = '123e4567-e89b-12d3-a456-426614174000';
const LINK = 'https://pay.coinbase.com/v2/api-onramp/embedded?sessionToken=abc';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));
vi.mock('../src/services/sessionGate.js', () => ({
  checkSession: () => Promise.resolve({ session: { accountAddress: ACCOUNT, chainId: 8453 }, tier: 'slow' }),
  isRefusal: () => false,
  sessionToken: () => null,
}));

let key: TestKey;
beforeAll(async () => {
  key = await testKey();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

function plane(env: Partial<Env>, total = '10.5', settles = Infinity, quoted?: string) {
  const quotes: Record<string, unknown>[] = [];
  const withheld: string[] = [];
  const days: [number, number][] = [];
  const sent: Record<string, unknown>[] = [];
  const rows = new Map<string, OnrampRow>();
  const claims: RampClaim[] = [];
  const fetchFn = ((_u: string, init: RequestInit) => {
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    if (body?.isQuote) {
      quotes.push(body);
      return Promise.resolve(new Response(JSON.stringify({ order: { paymentTotal: quoted ?? body.purchaseAmount, paymentCurrency: 'USD', purchaseAmount: body.purchaseAmount, purchaseCurrency: 'USDC' } }), { status: 201 }));
    }
    if (body) sent.push(body);
    const order = { orderId: ORDER, status: 'ONRAMP_ORDER_STATUS_PENDING_PAYMENT', paymentTotal: total, paymentCurrency: 'USD', purchaseAmount: body?.purchaseAmount, purchaseCurrency: 'USDC', destinationAddress: TO, destinationNetwork: 'base', partnerUserRef: sent[0]?.partnerUserRef };
    return Promise.resolve(new Response(JSON.stringify({ order, paymentLink: { url: LINK, paymentLinkType: 'PAYMENT_LINK_TYPE_EMBEDDED_ORDER' } }), { status: 200 }));
  }) as unknown as typeof fetch;
  const routes = createOnrampRoutes({
    now: () => Date.now(),
    authorityCheck: () => Promise.resolve({ status: 'active', authorityId: 0, module: ACCOUNT, tier: TIER.High }),
    authorityMemo: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
    replayStore: () => null,
    store: () => ({
      ref: () => Promise.resolve('r-1'),
      noRoom: () => Promise.resolve(null),
      takeQuote: () => Promise.resolve(null),
      take: (_identity, cents, dayCents) => (days.push([cents, dayCents]), Promise.resolve({ slot: 's' })),
      settle: (_slot, totalCents, dayCents) => (days.push([totalCents, dayCents]), Promise.resolve(totalCents > settles ? { retryAt: Date.now() } : { settled: true })),
      withhold: (slot) => (withheld.push(slot), Promise.resolve()),
      free: () => Promise.resolve(),
      record: (id, identity, ref, status) => Promise.resolve(void rows.set(id, { identity, ref, status })),
      row: (id) => Promise.resolve(rows.get(id) ?? null),
      follow: (_id: string, status: OnrampStatus) => Promise.resolve(status),
    }),
    client: (config) => createOnrampClient(config, { fetch: fetchFn }),
    destination: () => Promise.resolve({ verify: (c) => (claims.push(c), Promise.resolve({ proven: true })) }),
  });
  const app = new Hono<{ Bindings: Env }>().route('/v1/onramp', routes);
  const full = { ENVIRONMENT: 'production', ONRAMP_ENABLED: 'true', ONRAMP_IDENTITY_KEY: 'o'.repeat(40), CDP_ONRAMP_API_KEY_ID: 'k', CDP_ONRAMP_API_KEY_SECRET: key.apiKeySecret, ...env } as Env;
  const send = async (path: string, body: unknown) => {
    const res = await app.request(`https://cofferdam.xyz/v1/onramp${path}`, { method: 'POST', body: JSON.stringify(body) }, full);
    return (await res.json()) as Record<string, unknown>;
  };
  return { sent, quotes, withheld, rows, claims, days, order: (purchaseAmount = '10') => send('/orders', { account: ACCOUNT, destination: TO, proof: {}, purchaseAmount, paymentMethod: 'google_pay' }), status: () => send('/orders/status', { account: ACCOUNT, orderId: ORDER }) };
}

describe('a production plane', () => {
  it('with CDP_ONRAMP_LIVE sends a real order and says so', async () => {
    const t = plane({ CDP_ONRAMP_LIVE: 'true' });
    expect(await t.order()).toMatchObject({ ok: true, test: false, paymentLink: LINK });
    expect(t.sent[0]!.partnerUserRef).toBe('r-1');
    expect(t.rows.get(ORDER)!.ref).toBe('r-1');
    expect(t.claims).toMatchObject([{ test: false, providerRef: 'r-1', chainId: 8453 }]);
    expect(await t.status()).toMatchObject({ ok: true, test: false });
  });

  it('caps the card at US$250 with it and at US$25 without it', async () => {
    const live = { CDP_ONRAMP_LIVE: 'true' };
    expect(await plane(live, '250').order('249.99')).toMatchObject({ ok: true });
    expect(await plane(live, '250').order('250')).toMatchObject({ ok: true });
    const made = plane(live, '250.000001');
    expect(await made.order('250')).toEqual({ ok: false, error: 'over_cap', detail: 'total' });
    expect(made.withheld).toEqual(['s']);
    for (const [env, quoted, buy] of [[live, '250.000001', '250'], [{}, '25.01', '25']] as const) {
      const quotedOver = plane(env, buy, Infinity, quoted);
      expect(await quotedOver.order(buy)).toEqual({ ok: false, error: 'over_cap', detail: 'quote' });
      expect([quotedOver.quotes.length, quotedOver.sent.length, quotedOver.days.length, quotedOver.withheld.length]).toEqual([1, 0, 0, 0]);
    }
    const over = plane(live, '250');
    expect(await over.order('250.01')).toEqual({ ok: false, error: 'bad_amount' });
    expect([over.sent.length, over.quotes.length]).toEqual([0, 0]);
    expect(await plane({}, '25').order('25')).toMatchObject({ ok: true, test: true });
    expect(await plane({}, '25.01').order('25')).toEqual({ ok: false, error: 'over_cap', detail: 'total' });
    expect(await plane({}, '25').order('25.01')).toEqual({ ok: false, error: 'bad_amount' });
  });

  it('counts the day to US$750 with it and to US$75 without it, the quoted total then the order\'s', async () => {
    for (const [env, day] of [[{ CDP_ONRAMP_LIVE: 'true' }, 75_000], [{}, 7_500]] as const) {
      const t = plane(env, '10.501', Infinity, '10.301');
      expect(await t.order()).toMatchObject({ ok: true });
      expect(t.days).toEqual([[1031, day], [1051, day]]);
      const withheld = plane(env, '10.5', 1049);
      expect(await withheld.order()).toEqual({ ok: false, error: 'daily_limit', detail: 'total' });
      expect(withheld.rows.size).toBe(0);
    }
  });

  it('without it sends a test one and says so', async () => {
    for (const CDP_ONRAMP_LIVE of [undefined, 'false', 'TRUE']) {
      const t = plane({ CDP_ONRAMP_LIVE });
      expect(await t.order()).toMatchObject({ ok: true, test: true, paymentLink: `${LINK}&useGooglePaySandbox=true` });
      expect(t.sent[0]!.partnerUserRef).toBe('sandbox-r-1');
      expect(t.claims).toMatchObject([{ test: true, providerRef: 'sandbox-r-1' }]);
      expect(await t.status()).toMatchObject({ ok: true, test: true });
    }
  });
});
