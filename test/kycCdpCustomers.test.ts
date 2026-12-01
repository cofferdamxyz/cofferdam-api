// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

// The `cdp-customers` KYC adapter (workspace decision 0103 rule 9) against a
// fake CDP Customers API modelled on the Sandbox's answers of 2026-11-27, with
// the Sandbox's magic values only.

import { inspect } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';

import { CdpApiError } from '../src/services/cdp/client.js';
import {
  CDP_CUSTOMERS_LIVE_BASE,
  CDP_CUSTOMERS_SANDBOX_BASE,
  cdpCustomersAdapter,
  cdpCustomersConfigOf,
  normalizeSsn,
  parseSubmit,
  viewOfCustomer,
  type CdpCustomersConfig,
} from '../src/services/kyc/cdpCustomers.js';
import { KycConfigError } from '../src/services/kyc/core.js';
import { KycInputError, KycProviderError, type KycAdapter } from '../src/services/kyc/types.js';
import { fakeCdpCustomers, KEY_ID, magicIndividual, signedDelivery, testKey, TOS_URL, TOS_VERSION, type TestKey } from './fixtures/kyc/fakeCdpCustomers.js';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const ISO_NOW = new Date(NOW_MS - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const IP = '203.0.113.10';
const SECRET = 'whsec-test-0123456789abcdef';

let key: TestKey;
beforeAll(async () => {
  key = await testKey();
});

function setup(overrides: Partial<CdpCustomersConfig> = {}) {
  const cdp = fakeCdpCustomers({ key, nowSeconds: NOW_S });
  const config: CdpCustomersConfig = {
    apiKeyId: KEY_ID,
    apiKeySecret: key.apiKeySecret,
    baseUrl: CDP_CUSTOMERS_SANDBOX_BASE,
    webhookSecrets: [SECRET],
    taxAttestation: true,
    allowLive: false,
    ...overrides,
  };
  const adapter = cdpCustomersAdapter(config, { fetch: cdp.fetchFn, now: () => NOW_MS });
  return { cdp, adapter };
}

/** A start as the core makes it, under one identity's keys. */
const start = (adapter: KycAdapter, ip = IP, input?: unknown) =>
  adapter.start({ taxIdCountry: 'US', input, idempotencyKey: (n) => Promise.resolve(`00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`) }, { requesterIp: ip });

const w9 = { isExemptBackupWithholding: false, edeliveryConsent: true, acceptedAt: ISO_NOW };
const tos = [{ versionId: TOS_VERSION, language: 'en', acceptedAt: ISO_NOW }];

async function approved(adapter: KycAdapter) {
  const started = await start(adapter);
  await adapter.submit!(started.profileId, { individual: magicIndividual('approve'), taxAttestation: w9 }, { requesterIp: IP });
  return adapter.submit!(started.profileId, { tosAcceptances: tos }, { requesterIp: IP });
}

describe('cdp-customers: the flow', () => {
  it('opens a customer asking for transferStablecoin alone, with the end user IP, and lists the form', async () => {
    const { cdp, adapter } = setup();
    const view = await start(adapter);
    expect(view.status).toBe('pending');
    expect(view.profileId).toMatch(/^customer_[0-9a-f-]{36}$/);
    const [create, ask] = cdp.seen;
    // The create carries nothing of the person, not even the IP, and the identity's own key.
    expect([create!.method, create!.body]).toEqual(['POST', { type: 'individual', individual: {} }]);
    expect(create!.headers['x-idempotency-key']).toBe('00000000-0000-4000-8000-000000000000');
    expect([ask!.method, ask!.body]).toEqual(['PUT', { capabilities: { transferStablecoin: { requested: true } }, compliance: { requesterIpAddress: IP } }]);
    expect(view.next.kind).toBe('form');
    if (view.next.kind !== 'form') return;
    expect(view.next.fields.map((f) => f.key)).toContain('fullSsn');
    expect(view.next.fields.every((f) => f.state === 'due')).toBe(true);
    expect(view.next.terms).toEqual([]); // ToS is listed only once the identity fields arrive
    expect(view.next.taxForms).toEqual(['us_w9']);
    expect(cdp.problems).toEqual([]);
  });

  it('approves with the approve values, the W-9 and the ToS shown from its URL', async () => {
    const { cdp, adapter } = setup();
    const started = await start(adapter);
    const afterFields = await adapter.submit!(started.profileId, { individual: magicIndividual('approve'), taxAttestation: w9 }, { requesterIp: IP });
    expect(afterFields.status).toBe('pending');
    expect(afterFields.next).toEqual({ kind: 'form', fields: [], terms: [{ versionId: TOS_VERSION, languages: ['en'], url: TOS_URL }], taxForms: [] });
    const done = await adapter.submit!(started.profileId, { tosAcceptances: tos }, { requesterIp: IP });
    expect(done).toEqual({ profileId: started.profileId, status: 'approved', next: { kind: 'none' } });
    expect(await adapter.status(started.profileId)).toEqual(done);

    const put = cdp.seen.find((r) => r.method === 'PUT' && r.body?.individual)!;
    expect(put.body).toMatchObject({
      capabilities: { transferStablecoin: { requested: true } },
      individual: { fullSsn: '000-00-0000', address: { countryCode: 'US', state: 'MA' } },
      taxAttestations: [{ form: 'us_w9', isExemptBackupWithholding: false, edeliveryConsent: true, acceptedAt: ISO_NOW }],
      compliance: { requesterIpAddress: IP },
    });
    expect(put.body).not.toHaveProperty('tosAcceptances'); // never an empty array
    expect(cdp.problems).toEqual([]);
  });

  it('with the W-9 flag off, refuses an attestation and the capability stays pending on the W-9', async () => {
    const { adapter } = setup({ taxAttestation: false });
    const started = await start(adapter);
    await expect(adapter.submit!(started.profileId, { individual: magicIndividual('approve'), taxAttestation: w9 }, { requesterIp: IP })).rejects.toMatchObject({
      code: 'tax_attestation_disabled',
    });
    await adapter.submit!(started.profileId, { individual: magicIndividual('approve') }, { requesterIp: IP });
    const view = await adapter.submit!(started.profileId, { tosAcceptances: tos }, { requesterIp: IP });
    expect(view.status).toBe('pending');
    expect(view.next).toEqual({ kind: 'form', fields: [], terms: [], taxForms: ['us_w9'] });
  });

  it('a decline is retry with the rejected fields, and a passing SSN with a new W-9 approves', async () => {
    const { adapter } = setup();
    const started = await start(adapter);
    const declined = await adapter.submit!(
      started.profileId,
      { individual: { ...magicIndividual('approve'), fullSsn: '000-00-0001' }, taxAttestation: w9, tosAcceptances: tos },
      { requesterIp: IP },
    );
    expect(declined.status).toBe('retry');
    if (declined.next.kind !== 'form') throw new Error('expected a form');
    expect(declined.next.fields).toContainEqual({ key: 'fullSsn', state: 'rejected' });
    expect((await adapter.reset(started.profileId, { requesterIp: IP }))?.status).toBe('retry');

    const again = await adapter.submit!(started.profileId, { individual: { fullSsn: '000-00-0000' }, taxAttestation: w9 }, { requesterIp: IP });
    expect(again.status).toBe('approved');
  });

  it('a block is blocked, final, and shows nothing to do', async () => {
    const { adapter } = setup();
    const started = await start(adapter);
    const view = await adapter.submit!(started.profileId, { individual: magicIndividual('block'), taxAttestation: w9 }, { requesterIp: IP });
    expect(view).toEqual({ profileId: started.profileId, status: 'blocked', next: { kind: 'none' } });
    const after = await adapter.submit!(started.profileId, { individual: { fullSsn: '000-00-0000' }, taxAttestation: w9 }, { requesterIp: IP });
    expect(after.status).toBe('blocked');
  });

  it('reads a deleted customer as gone, and deletes through DELETE only', async () => {
    const { cdp, adapter } = setup();
    const view = await approved(adapter);
    await adapter.remove!(view.profileId);
    expect(await adapter.status(view.profileId)).toBeNull();
    expect(cdp.seen.map((r) => r.method)).toContain('DELETE');
  });

  it('never calls anything but /v2/customers, and never asks for a custodial capability', async () => {
    const { cdp, adapter } = setup();
    const view = await approved(adapter);
    await adapter.status(view.profileId);
    await adapter.remove!(view.profileId);
    expect(cdp.problems).toEqual([]);
    for (const r of cdp.seen) {
      expect(r.path).toMatch(/^\/platform\/v2\/customers(\/customer_[0-9a-f-]{36})?$/);
      const caps = Object.keys((r.body?.capabilities as object | undefined) ?? {});
      expect(caps.every((c) => c === 'transferStablecoin')).toBe(true);
    }
  });
});

describe('cdp-customers: the form', () => {
  const opts = { taxAttestation: true, now: NOW_MS };

  it('names every bad field and never a value', () => {
    let err: unknown;
    try {
      parseSubmit(
        {
          individual: {
            fullSsn: '000-00-000X',
            dateOfBirth: { year: '1919', month: '02', day: '30' },
            email: 'not an email',
            phoneNumber: '5555550100',
            purposeOfAccount: 'smuggling',
            address: { line1: 'x'.repeat(36), city: 'MagicApprove', state: 'Mass', postCode: '00000' },
            ssnLast4: '0000',
          },
          extra: 1,
          '000000000': 1,
        },
        opts,
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(KycInputError);
    const e = err as KycInputError;
    expect(e.code).toBe('bad_fields');
    expect(e.fields.sort()).toEqual(
      [
        'extra',
        '<key>',
        'individual.ssnLast4',
        'individual.fullSsn',
        'individual.dateOfBirth',
        'individual.email',
        'individual.phoneNumber',
        'individual.purposeOfAccount',
        'individual.address.line1',
        'individual.address.state',
      ].sort(),
    );
    const printed = `${e.message} ${inspect(e)} ${JSON.stringify(e)}`;
    for (const v of ['000-00-000X', 'not an email', '5555550100', 'smuggling']) expect(printed).not.toContain(v);
  });

  it('normalizes the SSN and the date, and fixes the country to US', () => {
    expect(normalizeSsn('000000000')).toBe('000-00-0000');
    expect(normalizeSsn('***-**-0000')).toBeNull();
    const p = parseSubmit({ individual: { fullSsn: '000000001', dateOfBirth: { year: '1919', month: '1', day: '2' }, address: { line1: 'MagicApprove', city: 'MagicApprove', state: 'MA', postCode: '00000' } }, taxAttestation: w9 }, opts);
    expect(p.individual).toEqual({
      fullSsn: '000-00-0001',
      dateOfBirth: { year: '1919', month: '01', day: '02' },
      address: { line1: 'MagicApprove', city: 'MagicApprove', state: 'MA', postCode: '00000', countryCode: 'US' },
    });
    expect(p.taxId).toBe('000000001');
  });

  it('with the W-9 on, a change of name or SSN carries the attestation', () => {
    expect(() => parseSubmit({ individual: { fullSsn: '000-00-0000' } }, opts)).toThrow(/tax_attestation_required/);
    expect(() => parseSubmit({ individual: { email: 'magic-approve@example.com' } }, opts)).not.toThrow();
    expect(() => parseSubmit({ individual: { fullSsn: '000-00-0000' } }, { ...opts, taxAttestation: false })).not.toThrow();
  });

  it('takes an acceptance only from the last day, never from the future', () => {
    const at = (ms: number) => new Date(ms).toISOString();
    expect(() => parseSubmit({ tosAcceptances: [{ versionId: TOS_VERSION, language: 'en', acceptedAt: at(NOW_MS - 25 * 3600_000) }] }, opts)).toThrow(/tosAcceptances\.0/);
    expect(() => parseSubmit({ tosAcceptances: [{ versionId: TOS_VERSION, language: 'en', acceptedAt: at(NOW_MS + 10 * 60_000) }] }, opts)).toThrow(/tosAcceptances\.0/);
    expect(() => parseSubmit({ tosAcceptances: [] }, opts)).toThrow(/tosAcceptances/);
    expect(() => parseSubmit({}, opts)).toThrow(/empty/);
  });

  it('refuses a submit without the end user IP before any request', async () => {
    const { cdp, adapter } = setup();
    const started = await start(adapter);
    const n = cdp.seen.length;
    await expect(adapter.submit!(started.profileId, { individual: { email: 'magic-approve@example.com' } }, {})).rejects.toMatchObject({ code: 'requester_ip_required' });
    await expect(start(adapter, '10.0.0.999')).rejects.toMatchObject({ code: 'requester_ip_required' });
    expect(cdp.seen.length).toBe(n);
    expect((await start(adapter, '2001:db8::1')).status).toBe('pending');
  });

  it('runs beforeSend after validation and before the request, and stops on its throw', async () => {
    const { cdp, adapter } = setup();
    const started = await start(adapter);
    const n = cdp.seen.length;
    const seen: (string | null)[] = [];
    await expect(
      adapter.submit!(started.profileId, { individual: { fullSsn: 'bad' } }, { requesterIp: IP }, { beforeSend: (t) => Promise.resolve(void seen.push(t)) }),
    ).rejects.toBeInstanceOf(KycInputError);
    expect(seen).toEqual([]);
    await expect(
      adapter.submit!(started.profileId, { individual: { fullSsn: '000-00-0000' }, taxAttestation: w9 }, { requesterIp: IP }, {
        beforeSend: (t) => {
          seen.push(t);
          return Promise.reject(new KycInputError('tax_id_in_use'));
        },
      }),
    ).rejects.toMatchObject({ code: 'tax_id_in_use' });
    expect(seen).toEqual(['000000000']);
    expect(cdp.seen.length).toBe(n);
  });
});

describe('cdp-customers: reading CDP', () => {
  const customer = (capStatus: string, requirements: unknown) => ({
    customerId: 'customer_af2937b0-9846-4fe7-bfe9-ccc22d935114',
    capabilities: { transferStablecoin: { requested: true, status: capStatus } },
    requirements,
  });

  it('maps the four statuses', () => {
    expect(viewOfCustomer(customer('active', null)).status).toBe('approved');
    expect(viewOfCustomer(customer('inactive', null)).status).toBe('blocked');
    expect(viewOfCustomer(customer('pending', { fullSsn: { status: 'pending', impact: ['transferStablecoin'] } }))).toMatchObject({ status: 'pending', next: { kind: 'none' } });
    expect(viewOfCustomer(customer('pending', { fullSsn: { status: 'rejected', impact: ['transferStablecoin'] } })).status).toBe('retry');
    // A rejection that blocks only another capability does not make this one retry.
    expect(viewOfCustomer(customer('pending', { citizenship: { status: 'rejected', impact: ['tradeCrypto'] } })).status).toBe('pending');
    expect(() => viewOfCustomer(customer('frozen', null))).toThrow(KycProviderError);
    expect(() => viewOfCustomer({ customerId: 'customer_x', capabilities: {} })).toThrow(KycProviderError);
  });

  it('shows a ToS only from coinbase.com over https', () => {
    const tosAt = (url: string) => customer('pending', { tos: { status: 'due', impact: ['transferStablecoin'], tosVersions: [{ versionId: TOS_VERSION, languages: ['en'], url }] } });
    expect(viewOfCustomer(tosAt(TOS_URL)).next).toMatchObject({ kind: 'form', terms: [{ url: TOS_URL }] });
    expect(() => viewOfCustomer(tosAt('https://coinbase.com.evil.example/terms'))).toThrow(KycProviderError);
    expect(() => viewOfCustomer(tosAt('http://www.coinbase.com/legal'))).toThrow(KycProviderError);
  });
});

describe('cdp-customers: transport', () => {
  it('resends a 5xx once under the same idempotency key', async () => {
    const { cdp, adapter } = setup();
    cdp.failNext(1, () => new Response('{"errorType":"internal_server_error","errorMessage":"x"}', { status: 500 }));
    const view = await start(adapter);
    expect(view.status).toBe('pending');
    const posts = cdp.seen.filter((r) => r.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]!.headers['x-idempotency-key']).toBe(posts[1]!.headers['x-idempotency-key']);
  });

  it('finds the customer of a start whose answer was lost, however it was lost, from any IP', async () => {
    const answers: [string, () => Response][] = [
      ['a 5xx', () => new Response('{}', { status: 503 })],
      ['a 409 in progress', () => new Response('{"errorType":"x"}', { status: 409 })],
      ['an unreadable success', () => new Response('<html>', { status: 201 })],
      ['a 401', () => new Response('{}', { status: 401 })],
    ];
    for (const [name, answer] of answers) {
      const { cdp, adapter } = setup();
      cdp.loseNextCreate(answer);
      await start(adapter).catch(() => undefined);
      const view = await start(adapter, '203.0.113.99');
      expect([name, cdp.customers.size, [...cdp.customers.keys()]]).toEqual([name, 1, [view.profileId]]);
    }
    // The same when the create was answered and the capability was not.
    const { cdp, adapter } = setup();
    const first = await start(adapter);
    expect((await start(adapter)).profileId).toBe(first.profileId);
    expect(cdp.customers.size).toBe(1);
  });

  it('opens a new customer once the old one is deleted, and past the keys it waits rather than orphan one', async () => {
    const { cdp, adapter } = setup();
    const ids = new Set<string>();
    for (let n = 0; n < 20; n++) {
      const { profileId } = await start(adapter);
      ids.add(profileId);
      await adapter.remove!(profileId);
    }
    expect(ids.size).toBe(20);
    await expect(start(adapter)).rejects.toBeInstanceOf(KycProviderError);
    expect(cdp.customers.size).toBe(20);
    expect(cdp.problems).toEqual([]);
  });

  it('finds the customer of a lost start after a forget too', async () => {
    const { cdp, adapter } = setup();
    for (let n = 0; n < 2; n++) await adapter.remove!((await start(adapter)).profileId);
    cdp.loseNextCreate(() => new Response('{}', { status: 409 }));
    await expect(start(adapter)).rejects.toBeInstanceOf(CdpApiError);
    await start(adapter);
    expect([...cdp.customers.values()].filter((c) => !c.deleted)).toHaveLength(1);
  });

  it('a refused capability request is the provider refusing, on one customer', async () => {
    const { cdp, adapter } = setup();
    const { fetchFn } = cdp;
    const refused = cdpCustomersAdapter(
      { apiKeyId: KEY_ID, apiKeySecret: key.apiKeySecret, baseUrl: CDP_CUSTOMERS_SANDBOX_BASE, webhookSecrets: [], taxAttestation: false, allowLive: false },
      { now: () => NOW_MS, fetch: ((u: string, i: RequestInit) => (i.method === 'PUT' ? Promise.resolve(new Response('{"errorType":"invalid_request"}', { status: 400 })) : fetchFn(u, i))) as typeof fetch },
    );
    await expect(start(refused)).rejects.toMatchObject({ code: 'provider_refused', detail: 'invalid_request' });
    expect(cdp.customers.size).toBe(1);
    expect((await start(adapter)).profileId).toBe([...cdp.customers.keys()][0]);
  });

  it('needs nothing of the person to start', async () => {
    const { cdp, adapter } = setup();
    await expect(start(adapter, IP, { fullSsn: '000-00-0000' })).rejects.toMatchObject({ code: 'bad_fields', fields: ['form'] });
    expect(cdp.seen).toHaveLength(0);
  });

  it('refuses a redirect rather than follow it with the form', async () => {
    const { cdp, adapter } = setup();
    const started = await start(adapter);
    cdp.failNext(2, () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } }));
    await expect(adapter.submit!(started.profileId, { individual: { email: 'magic-approve@example.com' } }, { requesterIp: IP })).rejects.toMatchObject({ errorType: 'redirect' });
  });

  it('turns a 400 into provider_refused with the error type only', async () => {
    const { adapter } = setup();
    const started = await start(adapter);
    const err = await adapter.submit!(started.profileId, { tosAcceptances: [{ versionId: TOS_VERSION, language: 'fr', acceptedAt: ISO_NOW }] }, { requesterIp: IP }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KycInputError);
    expect(err).toMatchObject({ code: 'provider_refused', detail: 'unsupported_tos_language' });
    expect(inspect(err)).not.toContain('not published');
  });

  it('an error from CDP names its status and type, never its message', async () => {
    const { cdp, adapter } = setup();
    cdp.failNext(2, () => new Response('{"errorType":"unauthorized","errorMessage":"key b414 is wrong"}', { status: 401 }));
    const err = await start(adapter).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CdpApiError);
    expect((err as CdpApiError).errorMessage).toBe(''); // not even on the non-enumerable property
    expect(inspect(err, { showHidden: true })).not.toContain('b414');
  });

  it('a 409 or 422 on a write is provider_refused too', async () => {
    const { cdp, adapter } = setup();
    const started = await start(adapter);
    cdp.failNext(1, () => new Response('{"errorType":"idempotency_error","errorMessage":"000-00-0000"}', { status: 422 }));
    await expect(adapter.submit!(started.profileId, { individual: { email: 'magic-approve@example.com' } }, { requesterIp: IP })).rejects.toMatchObject({
      code: 'provider_refused',
      detail: 'idempotency_error',
    });
  });

  it('refuses an answer about another customer than the one asked for', async () => {
    const { cdp, adapter } = setup();
    const started = await start(adapter);
    const other = { customerId: 'customer_00000000-0000-4000-8000-000000000000', capabilities: { transferStablecoin: { requested: true, status: 'active' } }, requirements: null };
    cdp.failNext(1, () => new Response(JSON.stringify(other), { status: 200 }));
    await expect(adapter.status(started.profileId)).rejects.toBeInstanceOf(KycProviderError);
    // Nor on a start's second call: the create answers one customer, the update another.
    const inner = cdp.fetchFn;
    const swapped = cdpCustomersAdapter(
      { apiKeyId: KEY_ID, apiKeySecret: key.apiKeySecret, baseUrl: CDP_CUSTOMERS_SANDBOX_BASE, webhookSecrets: [], taxAttestation: false, allowLive: false },
      { now: () => NOW_MS, fetch: ((u: string, i: RequestInit) => (i.method === 'PUT' ? Promise.resolve(new Response(JSON.stringify(other))) : inner(u, i))) as typeof fetch },
    );
    await expect(start(swapped)).rejects.toBeInstanceOf(KycProviderError);
  });
});

describe('cdp-customers: configuration', () => {
  const env = { ENVIRONMENT: 'staging', CDP_CUSTOMERS_API_KEY_ID: KEY_ID, CDP_CUSTOMERS_API_KEY_SECRET: 'c2VjcmV0' };

  it('is unconfigured without its key, and defaults to the Sandbox with both flags off', () => {
    expect(cdpCustomersConfigOf({})).toBeNull();
    expect(cdpCustomersConfigOf(env)).toMatchObject({ baseUrl: CDP_CUSTOMERS_SANDBOX_BASE, taxAttestation: false, allowLive: false, webhookSecrets: [] });
    expect(cdpCustomersConfigOf({ ...env, KYC_CDP_TAX_ATTESTATION: 'true', CDP_CUSTOMERS_WEBHOOK_SECRET: 'a, b' })).toMatchObject({ taxAttestation: true, webhookSecrets: ['a', 'b'] });
  });

  it('refuses the Live host without both production switches, and any other host', () => {
    expect(() => cdpCustomersConfigOf({ ...env, CDP_CUSTOMERS_BASE_URL: CDP_CUSTOMERS_LIVE_BASE })).toThrow(KycConfigError);
    expect(() => cdpCustomersConfigOf({ ...env, CDP_CUSTOMERS_BASE_URL: CDP_CUSTOMERS_LIVE_BASE, CDP_CUSTOMERS_LIVE: 'true', ENVIRONMENT: 'staging' })).toThrow(KycConfigError);
    expect(() => cdpCustomersConfigOf({ ...env, CDP_CUSTOMERS_BASE_URL: CDP_CUSTOMERS_LIVE_BASE, ENVIRONMENT: 'production' })).toThrow(KycConfigError);
    expect(cdpCustomersConfigOf({ ...env, CDP_CUSTOMERS_BASE_URL: CDP_CUSTOMERS_LIVE_BASE, CDP_CUSTOMERS_LIVE: 'true', ENVIRONMENT: 'production' })?.allowLive).toBe(true);
    expect(() => cdpCustomersConfigOf({ ...env, CDP_CUSTOMERS_BASE_URL: 'https://sandbox.cdp.coinbase.com.evil.example/platform' })).toThrow(KycConfigError);
    // Production never falls back to the Sandbox, whose magic values pass every checkpoint.
    expect(() => cdpCustomersConfigOf({ ...env, ENVIRONMENT: 'production' })).toThrow(KycConfigError);
    expect(() => cdpCustomersConfigOf({ ...env, ENVIRONMENT: 'production', CDP_CUSTOMERS_BASE_URL: CDP_CUSTOMERS_SANDBOX_BASE, CDP_CUSTOMERS_LIVE: 'true' })).toThrow(KycConfigError);
    expect(() => setup({ production: true })).toThrow(KycConfigError);
    // An unset or mistyped ENVIRONMENT counts as production.
    expect(() => cdpCustomersConfigOf({ ...env, ENVIRONMENT: undefined })).toThrow(KycConfigError);
    expect(() => cdpCustomersConfigOf({ ...env, ENVIRONMENT: 'Staging' })).toThrow(KycConfigError);
  });

  it('refuses the W-9 in production, whatever the var says', () => {
    const live = { ...env, ENVIRONMENT: 'production', CDP_CUSTOMERS_BASE_URL: CDP_CUSTOMERS_LIVE_BASE, CDP_CUSTOMERS_LIVE: 'true' };
    expect(cdpCustomersConfigOf(live)?.taxAttestation).toBe(false);
    expect(() => cdpCustomersConfigOf({ ...live, KYC_CDP_TAX_ATTESTATION: 'true' })).toThrow(/KYC_CDP_TAX_ATTESTATION/);
    expect(() => cdpCustomersAdapter({ apiKeyId: KEY_ID, apiKeySecret: 'x', baseUrl: CDP_CUSTOMERS_LIVE_BASE, webhookSecrets: [], taxAttestation: true, allowLive: true, production: true })).toThrow(KycConfigError);
    expect(cdpCustomersConfigOf({ ...env, KYC_CDP_TAX_ATTESTATION: 'true' })?.taxAttestation).toBe(true);
  });

  it('never defaults a W-9 answer', () => {
    for (const missing of ['isExemptBackupWithholding', 'edeliveryConsent', 'acceptedAt'] as const) {
      const { [missing]: _drop, ...rest } = w9;
      expect(() => parseSubmit({ taxAttestation: rest }, { taxAttestation: true, now: NOW_MS })).toThrow(/taxAttestation/);
    }
    expect(() => cdpCustomersAdapter({ apiKeyId: KEY_ID, apiKeySecret: 'x', baseUrl: CDP_CUSTOMERS_LIVE_BASE, webhookSecrets: [], taxAttestation: false, allowLive: false })).toThrow(KycConfigError);
  });

  it('covers US individuals only', () => {
    const { adapter } = setup();
    expect(adapter.subject).toBe('individual');
    expect(adapter.covers('US')).toBe(true);
    expect(adapter.covers('BR')).toBe(false);
    expect(adapter.dedupesTaxId).toBe(false);
  });
});

describe('cdp-customers: webhooks', () => {
  const customerId = 'customer_38d54acb-0868-431c-a88e-1ffcb62655eb';

  it('verifies each of the three events by v0 over the raw body', async () => {
    const { adapter } = setup();
    for (const [event, body] of [
      ['customers.capability.changed', { customerId, capabilities: [{ code: 'transferStablecoin', status: 'active' }] }],
      ['customers.requirement.changed', { customerId, requirements: [{ field: 'fullSsn', status: 'cleared' }] }],
      ['customers.customer.deleted', { customerId }],
    ] as const) {
      const d = await signedDelivery(SECRET, body, NOW_S - 10, event);
      expect(await adapter.verifyWebhook(d)).toEqual({ profileId: customerId, event });
    }
  });

  it('refuses a wrong secret, a changed body, a stale delivery and a missing customer', async () => {
    const { adapter } = setup();
    const d = await signedDelivery('another-secret', { customerId }, NOW_S, 'customers.customer.deleted');
    expect(await adapter.verifyWebhook(d)).toBeNull();
    const good = await signedDelivery(SECRET, { customerId }, NOW_S, 'customers.customer.deleted');
    expect(await adapter.verifyWebhook({ ...good, rawBody: good.rawBody.replace('38d5', '38d6') })).toBeNull();
    const stale = await signedDelivery(SECRET, { customerId }, NOW_S - 301, 'customers.customer.deleted');
    expect(await adapter.verifyWebhook(stale)).toBeNull();
    const noId = await signedDelivery(SECRET, { customer: customerId }, NOW_S, 'customers.customer.deleted');
    expect(await adapter.verifyWebhook(noId)).toBeNull();
  });

  it('takes the deprecated X-Hook0-Signature, and verifies nothing without a secret', async () => {
    const d = await signedDelivery(SECRET, { customerId }, NOW_S, 'customers.capability.changed');
    const hook0 = { rawBody: d.rawBody, header: (n: string) => (n === 'x-hook0-signature' ? d.headers['x-webhook-signature']! : n === 'x-webhook-signature' ? null : d.header(n)) };
    expect(await setup().adapter.verifyWebhook(hook0)).toMatchObject({ profileId: customerId });
    expect(await setup({ webhookSecrets: [] }).adapter.verifyWebhook(d)).toBeNull();
    expect(await setup({ webhookSecrets: ['old-secret', SECRET] }).adapter.verifyWebhook(d)).toMatchObject({ profileId: customerId });
  });
});
