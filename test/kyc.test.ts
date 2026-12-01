// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

// The provider-neutral KYC core (workspace decision 0103, rules 2 and 9): the
// router, the record of rule 2 on node:sqlite, the checkpoints that fail
// closed, webhooks as hints, `blocked` as final, and the uniqueness tag behind
// its flag (question 16). The `cdp-customers` adapter runs against the fake
// CDP with the Sandbox's magic values only.

import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';

import { CDP_CUSTOMERS_SANDBOX_BASE, cdpCustomersAdapter } from '../src/services/kyc/cdpCustomers.js';
import {
  checkAward,
  checkFunding,
  forgetKyc,
  handleKycWebhook,
  KycConfigError,
  kycRouter,
  normalizeCountry,
  refreshKyc,
  resetKyc,
  startKyc,
  submitKyc,
  uniquenessOf,
  type KycDeps,
} from '../src/services/kyc/core.js';
import { sqlKycStore, type KycSql } from '../src/services/kyc/store.js';
import { KycInputError, type KycAdapter, type KycView } from '../src/services/kyc/types.js';
import { fakeCdpCustomers, KEY_ID, magicIndividual, signedDelivery, testKey, TOS_VERSION, type FakeCdp, type TestKey } from './fixtures/kyc/fakeCdpCustomers.js';

const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const ISO_NOW = new Date(NOW_MS - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const IP = '203.0.113.10';
const SECRET = 'whsec-test-0123456789abcdef';
const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const CTX = { requesterIp: IP };
const W9 = { isExemptBackupWithholding: false, edeliveryConsent: true, acceptedAt: ISO_NOW };
const TOS = [{ versionId: TOS_VERSION, language: 'en', acceptedAt: ISO_NOW }];

function sqlite(): { sql: KycSql; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  return {
    db,
    sql: {
      exec(query, ...bindings) {
        const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      },
    },
  };
}

/** A hosted-page adapter standing in for `pods-hosted` (BR), whose status the test sets. */
function stubAdapter(id: 'pods-hosted' | 'avenia-mxn', country: string) {
  const statuses = new Map<string, KycView['status'] | null>();
  const removed: string[] = [];
  let n = 0;
  let failing = false;
  const adapter: KycAdapter = {
    id,
    dedupesTaxId: true,
    subject: 'individual',
    covers: (c) => c === country,
    start: () => {
      const profileId = `${id}-${++n}`;
      statuses.set(profileId, 'pending');
      return Promise.resolve({ profileId, status: 'pending', next: { kind: 'hosted', url: `https://kyc.example/${profileId}` } });
    },
    status: (profileId) => {
      if (failing) return Promise.reject(new Error('provider down'));
      const s = statuses.get(profileId);
      return Promise.resolve(s ? { profileId, status: s, next: { kind: 'none' } } : null);
    },
    reset: (profileId) => Promise.resolve({ profileId, status: 'pending', next: { kind: 'hosted', url: `https://kyc.example/${profileId}/again` } }),
    remove: (profileId) => {
      removed.push(profileId);
      statuses.delete(profileId);
      return Promise.resolve();
    },
    verifyWebhook: () => Promise.resolve(null),
  };
  return {
    adapter,
    removed,
    set: (profileId: string, s: KycView['status'] | null) => statuses.set(profileId, s),
    fail: (on: boolean) => {
      failing = on;
    },
  };
}

let key: TestKey;
beforeAll(async () => {
  key = await testKey();
});

interface World {
  deps: KycDeps;
  cdp: FakeCdp;
  pods: ReturnType<typeof stubAdapter>;
  db: DatabaseSync;
}

function world(opts: { taxAttestation?: boolean; uniqueness?: KycDeps['uniqueness'] } = {}): World {
  const cdp = fakeCdpCustomers({ key, nowSeconds: NOW_S });
  const adapter = cdpCustomersAdapter(
    { apiKeyId: KEY_ID, apiKeySecret: key.apiKeySecret, baseUrl: CDP_CUSTOMERS_SANDBOX_BASE, webhookSecrets: [SECRET], taxAttestation: opts.taxAttestation ?? true, allowLive: false },
    { fetch: cdp.fetchFn, now: () => NOW_MS },
  );
  const pods = stubAdapter('pods-hosted', 'BR');
  const { sql, db } = sqlite();
  return { deps: { store: sqlKycStore(sql), router: kycRouter([adapter, pods.adapter]), uniqueness: opts.uniqueness ?? null, now: () => NOW_MS }, cdp, pods, db };
}

async function approve(w: World, identity: string, individual: Record<string, unknown> = magicIndividual('approve')) {
  await startKyc(w.deps, identity, { subject: 'individual', taxIdCountry: 'us' }, CTX);
  await submitKyc(w.deps, identity, { individual, taxAttestation: W9 }, CTX);
  return submitKyc(w.deps, identity, { tosAcceptances: TOS }, CTX);
}

describe('router', () => {
  it('picks the adapter by the tax id country and the subject', () => {
    const w = world();
    expect(w.deps.router.adapterFor('individual', 'US')?.id).toBe('cdp-customers');
    expect(w.deps.router.adapterFor('individual', 'br')?.id).toBe('pods-hosted');
    expect(w.deps.router.adapterFor('company', 'US')).toBeNull();
    expect(w.deps.router.adapterFor('individual', 'MX')).toBeNull();
    expect(w.deps.router.adapterFor('individual', 'USA')).toBeNull();
    expect(normalizeCountry(' us ')).toBe('US');
    expect(() => kycRouter([w.pods.adapter, w.pods.adapter])).toThrow(/twice/);
  });

  it('refuses a country no provider covers, a bad country and a bad identity', async () => {
    const w = world();
    await expect(startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'MX' }, CTX)).rejects.toMatchObject({ code: 'no_provider' });
    await expect(startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'U1' }, CTX)).rejects.toMatchObject({ code: 'bad_country' });
    await expect(startKyc(w.deps, '0xabc', { subject: 'individual', taxIdCountry: 'US' }, CTX)).rejects.toMatchObject({ code: 'bad_identity' });
  });
});

describe('the record of rule 2', () => {
  it('keeps adapter, profile id, status, country and time, and nothing of the form', async () => {
    const w = world();
    const out = await approve(w, ALICE);
    expect(out.record).toEqual({ adapter: 'cdp-customers', profileId: expect.stringMatching(/^customer_/) as unknown, status: 'approved', taxIdCountry: 'US', updatedAt: NOW_MS });
    expect(out.next).toEqual({ kind: 'none' });

    const tables = w.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[];
    expect(tables.map((t) => t.name).sort()).toEqual(['kyc_records', 'kyc_tax_id_tags']);
    const columns = (w.db.prepare('PRAGMA table_info(kyc_records)').all() as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(['identity', 'adapter', 'profile_id', 'status', 'tax_id_country', 'updated_at']);
    expect(w.db.prepare('SELECT COUNT(*) AS n FROM kyc_tax_id_tags').get()).toEqual({ n: 0 }); // the flag is off
    // Every stored value but the clock (whose digits would match the magic SSN's).
    const dump = JSON.stringify(
      tables.map((t) => (w.db.prepare(`SELECT * FROM ${t.name}`).all() as Record<string, unknown>[]).map(({ updated_at: _clock, ...rest }) => rest)),
    );
    for (const v of ['000-00-0000', '000000000', 'MagicApprove', 'magic-approve', '+15555550100', '1919', '00000', IP]) expect(dump).not.toContain(v);
  });

  it('picks up an existing profile instead of opening a second one', async () => {
    const w = world();
    const first = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX);
    const again = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX);
    expect(again.record.profileId).toBe(first.record.profileId);
    expect(w.cdp.seen.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it('opens a new profile when the provider deleted the old one', async () => {
    const w = world();
    const first = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX);
    w.cdp.customers.get(first.record.profileId)!.deleted = true;
    const again = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX);
    expect(again.record.profileId).not.toBe(first.record.profileId);
  });

  it('refuses, and leaves alone, a profile another identity holds', async () => {
    const w = world();
    const a = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'BR' }, CTX);
    w.pods.set(a.record.profileId, 'approved');
    // A provider that reuses profiles by tax id answers Alice's to Bob.
    w.pods.adapter.start = () => Promise.resolve({ profileId: a.record.profileId, status: 'approved', next: { kind: 'none' } });
    await expect(startKyc(w.deps, BOB, { subject: 'individual', taxIdCountry: 'BR' }, CTX)).rejects.toMatchObject({ code: 'tax_id_in_use' });
    expect(w.pods.removed).toEqual([]);
    expect(await w.deps.store.get(BOB)).toBeNull();
    expect(await checkAward(w.deps, ALICE)).toMatchObject({ ok: true });
  });

  it('gives a start what the person sent with it, for a provider that needs it, and keeps nothing', async () => {
    const w = world();
    const seen: unknown[] = [];
    const start = w.pods.adapter.start.bind(w.pods.adapter);
    w.pods.adapter.start = async (req, ctx) => {
      seen.push(req.input, req.taxIdCountry, await req.idempotencyKey(0, 'a'), await req.idempotencyKey(0, 'a'), await req.idempotencyKey(1, 'a'), await req.idempotencyKey(0, 'b'));
      return start(req, ctx);
    };
    await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'br', input: { taxId: 'magic' } }, CTX);
    const [input, country, k0, again, k1, other] = seen;
    expect([input, country]).toEqual([{ taxId: 'magic' }, 'BR']);
    expect(k0).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(again).toBe(k0);
    expect(new Set([k0, k1, other]).size).toBe(3);
    await startKyc(w.deps, BOB, { subject: 'individual', taxIdCountry: 'BR' }, CTX);
    expect(seen[8]).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen[8]).not.toBe(k0);
    expect(JSON.stringify(w.db.prepare('SELECT * FROM kyc_records').all())).not.toContain('magic');
  });

  it('keys a start by the adapter and the country too', async () => {
    const keys: string[] = [];
    for (const [id, country] of [['pods-hosted', 'BR'], ['pods-hosted', 'MX'], ['avenia-mxn', 'MX']] as const) {
      const stub = stubAdapter(id, country);
      const start = stub.adapter.start.bind(stub.adapter);
      stub.adapter.start = async (req, ctx) => {
        keys.push(await req.idempotencyKey(0, 'x'));
        return start(req, ctx);
      };
      await startKyc({ store: sqlKycStore(sqlite().sql), router: kycRouter([stub.adapter]) }, ALICE, { subject: 'individual', taxIdCountry: country }, CTX);
    }
    expect(new Set(keys).size).toBe(3);
  });

  it('refuses a form once a check is under way, and a form at the start claims its tax id', async () => {
    const w = world();
    const input = { subject: 'individual' as const, taxIdCountry: 'BR', input: { taxId: '1' } };
    await startKyc(w.deps, ALICE, input, CTX);
    await expect(startKyc(w.deps, ALICE, input, CTX)).rejects.toMatchObject({ code: 'already_started' });
    expect(await forgetKyc(w.deps, ALICE)).toBe(true);
    expect((await startKyc(w.deps, ALICE, input, CTX)).record.status).toBe('pending');

    const uniqueness = await uniquenessOf({ KYC_UNIQUENESS_ENABLED: 'true', KYC_UNIQUENESS_KEY: 'k'.repeat(40) });
    const u = world({ uniqueness });
    const start = u.pods.adapter.start.bind(u.pods.adapter);
    const taking: KycAdapter = { ...u.pods.adapter, dedupesTaxId: false, start: async (req, ctx, hooks) => (await hooks?.beforeSend?.('123'), start(req, ctx)) };
    const deps = { ...u.deps, router: kycRouter([taking]) };
    await startKyc(deps, ALICE, input, CTX);
    await expect(startKyc(deps, BOB, input, CTX)).rejects.toMatchObject({ code: 'tax_id_in_use' });
    // A start that fails after the claim leaves a tag and no record; forgetting frees it.
    const failing: KycAdapter = { ...taking, start: async (_req, _ctx, hooks) => (await hooks?.beforeSend?.('456'), Promise.reject(new Error('provider down'))) };
    await expect(startKyc({ ...deps, router: kycRouter([failing]) }, BOB, input, CTX)).rejects.toBeTruthy();
    const tags = () => (u.db.prepare('SELECT COUNT(*) AS n FROM kyc_tax_id_tags WHERE identity = ?').get(BOB) as { n: number }).n;
    expect(tags()).toBe(1);
    expect(await forgetKyc(deps, BOB)).toBe(false);
    expect(tags()).toBe(0);
  });

  it('finds again the profile the same identity already holds', async () => {
    const w = world();
    const first = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'BR' }, CTX);
    const { profileId } = first.record;
    w.pods.set(profileId, null); // unreadable now, and opened again under the same id
    w.pods.adapter.start = () => Promise.resolve({ profileId, status: 'pending', next: { kind: 'none' } });
    expect((await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'BR' }, CTX)).record.profileId).toBe(profileId);
  });

  it('an approval the record has not seen is not replaced by another country', async () => {
    const w = world();
    const br = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'BR' }, CTX);
    w.pods.set(br.record.profileId, 'approved');
    await expect(startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX)).rejects.toMatchObject({ code: 'already_verified' });
    expect(w.pods.removed).toEqual([]);
  });

  it('a row under an adapter this build does not know fails closed everywhere, and is never overwritten', async () => {
    const w = world();
    w.db.prepare('INSERT INTO kyc_records VALUES (?, ?, ?, ?, ?, ?)').run(ALICE, 'retired-adapter', 'p-1', 'pending', 'US', 1);
    const unknown = { code: 'unknown_adapter' };
    await expect(startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX)).rejects.toMatchObject(unknown);
    await expect(refreshKyc(w.deps, ALICE)).rejects.toMatchObject(unknown);
    await expect(resetKyc(w.deps, ALICE, CTX)).rejects.toMatchObject(unknown);
    await expect(forgetKyc(w.deps, ALICE)).rejects.toMatchObject(unknown);
    expect(await checkAward(w.deps, ALICE)).toEqual({ ok: false, reason: 'unavailable' });
    expect(w.db.prepare('SELECT adapter, status FROM kyc_records').all()).toEqual([{ adapter: 'retired-adapter', status: 'pending' }]);
    expect(w.cdp.seen).toHaveLength(0);
  });

  it('replaces a pending profile at another provider, deleting it there, but never an approved one', async () => {
    const w = world();
    const br = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'BR' }, CTX);
    expect(br.next).toEqual({ kind: 'hosted', url: `https://kyc.example/${br.record.profileId}` });
    const us = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX);
    expect(us.record.adapter).toBe('cdp-customers');
    expect(w.pods.removed).toEqual([br.record.profileId]);

    const w2 = world();
    await approve(w2, BOB);
    await expect(startKyc(w2.deps, BOB, { subject: 'individual', taxIdCountry: 'BR' }, CTX)).rejects.toMatchObject({ code: 'already_verified' });
  });

  it('refuses a submit before a start, after approval, and to a hosted adapter', async () => {
    const w = world();
    await expect(submitKyc(w.deps, ALICE, { individual: {} }, CTX)).rejects.toMatchObject({ code: 'not_started' });
    await approve(w, ALICE);
    await expect(submitKyc(w.deps, ALICE, { individual: { email: 'magic-approve@example.com' } }, CTX)).rejects.toMatchObject({ code: 'already_verified' });
    await startKyc(w.deps, BOB, { subject: 'individual', taxIdCountry: 'BR' }, CTX);
    await expect(submitKyc(w.deps, BOB, { individual: {} }, CTX)).rejects.toMatchObject({ code: 'not_supported' });
  });

  it('retry then reset shows the rejected fields again, and a passing value approves', async () => {
    const w = world();
    const out = await approve(w, ALICE, { ...magicIndividual('approve'), fullSsn: '000-00-0001' });
    expect(out.record.status).toBe('retry');
    const reset = await resetKyc(w.deps, ALICE, CTX);
    expect(reset?.next).toMatchObject({ kind: 'form', fields: expect.arrayContaining([{ key: 'fullSsn', state: 'rejected' }]) as unknown });
    const fixed = await submitKyc(w.deps, ALICE, { individual: { fullSsn: '000-00-0000' }, taxAttestation: W9 }, CTX);
    expect(fixed.record.status).toBe('approved');
  });
});

describe('checkpoints', () => {
  it('pass only approved, read from the provider at that moment', async () => {
    const w = world();
    expect(await checkFunding(w.deps, ALICE)).toEqual({ ok: false, reason: 'none' });
    await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX);
    expect(await checkAward(w.deps, ALICE)).toEqual({ ok: false, reason: 'pending' });
    await approve(w, ALICE);
    const reads = w.cdp.seen.filter((r) => r.method === 'GET').length;
    const funding = await checkFunding(w.deps, ALICE);
    expect(funding).toMatchObject({ ok: true, record: { status: 'approved', taxIdCountry: 'US' } });
    expect(w.cdp.seen.filter((r) => r.method === 'GET').length).toBe(reads + 1);
  });

  it('fail closed on a block set by monitoring since the last read', async () => {
    const w = world();
    const out = await approve(w, ALICE);
    w.cdp.block(out.record.profileId);
    expect(await checkAward(w.deps, ALICE)).toEqual({ ok: false, reason: 'blocked' });
    expect((await w.deps.store.get(ALICE))?.status).toBe('blocked');
  });

  it('fail closed when the provider does not answer, and on a profile deleted there', async () => {
    const w = world();
    const out = await approve(w, ALICE);
    w.cdp.failNext(2, () => new Response('{}', { status: 503 }));
    expect(await checkFunding(w.deps, ALICE)).toEqual({ ok: false, reason: 'unavailable' });
    expect((await w.deps.store.get(ALICE))?.status).toBe('approved'); // nothing written on a failed read
    w.cdp.customers.get(out.record.profileId)!.deleted = true;
    expect(await checkAward(w.deps, ALICE)).toEqual({ ok: false, reason: 'none' });
    expect(await w.deps.store.get(ALICE)).toBeNull();
  });

  it('report retry, and refuse a malformed identity without reading anything', async () => {
    const w = world();
    await approve(w, ALICE, { ...magicIndividual('approve'), fullSsn: '000-00-0001' });
    expect(await checkAward(w.deps, ALICE)).toEqual({ ok: false, reason: 'retry' });
    expect(await checkAward(w.deps, 'nope')).toEqual({ ok: false, reason: 'none' });
  });
});

describe('blocked is final', () => {
  it('no start, submit, read, webhook or deletion lifts it', async () => {
    const w = world();
    const out = await approve(w, ALICE, magicIndividual('block'));
    expect(out).toEqual({ record: expect.objectContaining({ status: 'blocked' }) as unknown, next: { kind: 'none' } });
    const calls = w.cdp.seen.length;
    expect((await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX)).record.status).toBe('blocked');
    expect((await submitKyc(w.deps, ALICE, { individual: { fullSsn: '000-00-0000' }, taxAttestation: W9 }, CTX)).record.status).toBe('blocked');
    expect((await refreshKyc(w.deps, ALICE))?.record.status).toBe('blocked');
    expect(await checkFunding(w.deps, ALICE)).toEqual({ ok: false, reason: 'blocked' });
    expect(w.cdp.seen.length).toBe(calls); // a blocked identity costs no provider call

    // Even a provider that later says approved, or deleted, changes nothing.
    await w.deps.store.put(ALICE, { ...out.record, status: 'approved' });
    expect((await w.deps.store.get(ALICE))?.status).toBe('blocked');
    expect(await forgetKyc(w.deps, ALICE)).toBe(false);
    expect(await w.deps.store.remove(ALICE)).toBe(false);
    expect((await w.deps.store.get(ALICE))?.status).toBe('blocked');
  });
});

describe('a block the record has not seen yet', () => {
  it('forget reads the provider first: a block set by monitoring is kept, and CDP keeps the customer', async () => {
    const w = world();
    const out = await approve(w, ALICE);
    w.cdp.block(out.record.profileId);
    expect((await w.deps.store.get(ALICE))?.status).toBe('approved'); // stale
    expect(await forgetKyc(w.deps, ALICE)).toBe(false);
    expect((await w.deps.store.get(ALICE))?.status).toBe('blocked');
    expect(w.cdp.customers.get(out.record.profileId)?.deleted).toBe(false);
    expect(w.cdp.seen.some((r) => r.method === 'DELETE')).toBe(false);
  });

  it('forget deletes nothing when the provider cannot be read', async () => {
    const w = world();
    const out = await approve(w, ALICE);
    w.cdp.failNext(2, () => new Response('{}', { status: 503 }));
    await expect(forgetKyc(w.deps, ALICE)).rejects.toBeTruthy();
    expect((await w.deps.store.get(ALICE))?.status).toBe('approved');
    expect(w.cdp.customers.get(out.record.profileId)?.deleted).toBe(false);
  });

  it('switching to another country reads the old provider first and keeps its block', async () => {
    const w = world();
    const br = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'BR' }, CTX);
    w.pods.set(br.record.profileId, 'blocked');
    const out = await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX);
    expect(out.record).toMatchObject({ adapter: 'pods-hosted', status: 'blocked' });
    expect(w.pods.removed).toEqual([]);
    expect(w.cdp.seen).toHaveLength(0);
  });

  it('a blocked row stays blocked under an adapter id this build no longer knows', async () => {
    const w = world();
    w.db.prepare('INSERT INTO kyc_records VALUES (?, ?, ?, ?, ?, ?)').run(ALICE, 'retired-adapter', 'p-1', 'blocked', 'US', 1);
    await w.deps.store.put(ALICE, { adapter: 'cdp-customers', profileId: 'customer_x', status: 'approved', taxIdCountry: 'US', updatedAt: 2 });
    expect(await w.deps.store.remove(ALICE)).toBe(false);
    expect(w.db.prepare('SELECT status, adapter FROM kyc_records WHERE identity = ?').get(ALICE)).toEqual({ status: 'blocked', adapter: 'retired-adapter' });
    expect((await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'US' }, CTX)).record.status).toBe('blocked');
    expect(await checkAward(w.deps, ALICE)).toEqual({ ok: false, reason: 'blocked' });
    expect(w.cdp.seen).toHaveLength(0);
  });
});

describe('webhooks', () => {
  it('a verified delivery makes the core read the customer again', async () => {
    const w = world();
    const out = await approve(w, ALICE);
    w.cdp.block(out.record.profileId);
    const d = await signedDelivery(SECRET, { customerId: out.record.profileId, capabilities: [{ code: 'transferStablecoin', status: 'inactive' }] }, NOW_S, 'customers.capability.changed');
    expect(await handleKycWebhook(w.deps, 'cdp-customers', d)).toEqual({ ok: true, applied: true, event: 'customers.capability.changed' });
    expect((await w.deps.store.get(ALICE))?.status).toBe('blocked');
  });

  it('the body is a hint only: a forged event type or a stale status changes nothing wrong', async () => {
    const w = world();
    const out = await approve(w, ALICE);
    // Signed, but claims a deletion and an inactive status the provider does not hold.
    const d = await signedDelivery(SECRET, { customerId: out.record.profileId, capabilities: [{ code: 'transferStablecoin', status: 'inactive' }] }, NOW_S, 'customers.customer.deleted');
    expect((await handleKycWebhook(w.deps, 'cdp-customers', d)).ok).toBe(true);
    expect((await w.deps.store.get(ALICE))?.status).toBe('approved');
  });

  it('a deletion at the provider removes the record', async () => {
    const w = world();
    const out = await approve(w, ALICE);
    w.cdp.customers.get(out.record.profileId)!.deleted = true;
    const d = await signedDelivery(SECRET, { customerId: out.record.profileId }, NOW_S, 'customers.customer.deleted');
    expect(await handleKycWebhook(w.deps, 'cdp-customers', d)).toMatchObject({ ok: true, applied: true });
    expect(await w.deps.store.get(ALICE)).toBeNull();
  });

  it('refuses a bad signature, ignores an unknown customer, and propagates a provider failure for a redelivery', async () => {
    const w = world();
    const out = await approve(w, ALICE);
    const forged = await signedDelivery('wrong', { customerId: out.record.profileId }, NOW_S, 'customers.capability.changed');
    expect(await handleKycWebhook(w.deps, 'cdp-customers', forged)).toEqual({ ok: false, reason: 'signature' });
    const other = await signedDelivery(SECRET, { customerId: 'customer_00000000-0000-4000-8000-000000000000' }, NOW_S, 'customers.capability.changed');
    expect(await handleKycWebhook(w.deps, 'cdp-customers', other)).toEqual({ ok: true, applied: false, event: 'customers.capability.changed' });
    expect(await handleKycWebhook(w.deps, 'avenia-mxn', other)).toEqual({ ok: false, reason: 'unknown_adapter' });
    w.cdp.failNext(2, () => new Response('{}', { status: 502 }));
    const d = await signedDelivery(SECRET, { customerId: out.record.profileId }, NOW_S, 'customers.capability.changed');
    await expect(handleKycWebhook(w.deps, 'cdp-customers', d)).rejects.toBeTruthy();
  });
});

describe('forget', () => {
  it('deletes the customer at CDP and the record', async () => {
    const w = world();
    const out = await approve(w, ALICE);
    expect(await forgetKyc(w.deps, ALICE)).toBe(true);
    expect(w.cdp.customers.get(out.record.profileId)?.deleted).toBe(true);
    expect(await w.deps.store.get(ALICE)).toBeNull();
    expect(await forgetKyc(w.deps, ALICE)).toBe(false);
  });
});

describe('uniqueness (0103 question 16, behind its flag)', () => {
  it('is off unless the flag is exactly "true", and refuses to run on without a key', async () => {
    expect(await uniquenessOf({})).toBeNull();
    expect(await uniquenessOf({ KYC_UNIQUENESS_ENABLED: '1', KYC_UNIQUENESS_KEY: 'k'.repeat(40) })).toBeNull();
    await expect(uniquenessOf({ KYC_UNIQUENESS_ENABLED: 'true' })).rejects.toBeInstanceOf(KycConfigError);
    await expect(uniquenessOf({ KYC_UNIQUENESS_ENABLED: 'true', KYC_UNIQUENESS_KEY: 'short' })).rejects.toBeInstanceOf(KycConfigError);
  });

  it('on: one SSN backs one identity, refused before anything reaches CDP; the tag is a keyed hash', async () => {
    const uniqueness = await uniquenessOf({ KYC_UNIQUENESS_ENABLED: 'true', KYC_UNIQUENESS_KEY: 'k'.repeat(40) });
    const w = world({ uniqueness });
    await approve(w, ALICE);
    await startKyc(w.deps, BOB, { subject: 'individual', taxIdCountry: 'US' }, CTX);
    const puts = w.cdp.seen.filter((r) => r.method === 'PUT').length;
    await expect(submitKyc(w.deps, BOB, { individual: magicIndividual('approve'), taxAttestation: W9 }, CTX)).rejects.toMatchObject({ code: 'tax_id_in_use' });
    expect(w.cdp.seen.filter((r) => r.method === 'PUT').length).toBe(puts);

    const tags = w.db.prepare('SELECT tag, identity FROM kyc_tax_id_tags').all() as { tag: string; identity: string }[];
    expect(tags).toEqual([{ tag: await uniqueness!.tag('US', '000000000'), identity: ALICE }]);
    expect(tags[0]!.tag).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(tags)).not.toContain('000000000');

    // An identity keeps every tax id it submitted (CDP may still hold an earlier one), until it is forgotten.
    await submitKyc(w.deps, BOB, { individual: { ...magicIndividual('approve'), fullSsn: '000-00-0001' }, taxAttestation: W9 }, CTX);
    await submitKyc(w.deps, BOB, { individual: { ...magicIndividual('approve'), fullSsn: '000-00-0003' }, taxAttestation: W9 }, CTX);
    expect((w.db.prepare('SELECT COUNT(*) AS n FROM kyc_tax_id_tags WHERE identity = ?').get(BOB) as { n: number }).n).toBe(2);
    const carol = 'c'.repeat(64);
    await startKyc(w.deps, carol, { subject: 'individual', taxIdCountry: 'US' }, CTX);
    await expect(submitKyc(w.deps, carol, { individual: { ...magicIndividual('approve'), fullSsn: '000-00-0001' }, taxAttestation: W9 }, CTX)).rejects.toMatchObject({ code: 'tax_id_in_use' });
    expect(await forgetKyc(w.deps, BOB)).toBe(true);
    expect((w.db.prepare('SELECT COUNT(*) AS n FROM kyc_tax_id_tags WHERE identity = ?').get(BOB) as { n: number }).n).toBe(0);
  });

  it('a blocked identity keeps its tag, so its SSN cannot come back under another identity', async () => {
    const uniqueness = await uniquenessOf({ KYC_UNIQUENESS_ENABLED: 'true', KYC_UNIQUENESS_KEY: 'k'.repeat(40) });
    const w = world({ uniqueness });
    await approve(w, ALICE, { ...magicIndividual('block'), fullSsn: '000-00-0002' });
    expect(await forgetKyc(w.deps, ALICE)).toBe(false);
    await startKyc(w.deps, BOB, { subject: 'individual', taxIdCountry: 'US' }, CTX);
    await expect(submitKyc(w.deps, BOB, { individual: { ...magicIndividual('approve'), fullSsn: '000-00-0002' }, taxAttestation: W9 }, CTX)).rejects.toBeInstanceOf(KycInputError);
  });

  it('a provider that deduplicates gets no tag', async () => {
    const uniqueness = await uniquenessOf({ KYC_UNIQUENESS_ENABLED: 'true', KYC_UNIQUENESS_KEY: 'k'.repeat(40) });
    const w = world({ uniqueness });
    await startKyc(w.deps, ALICE, { subject: 'individual', taxIdCountry: 'BR' }, CTX);
    expect(w.db.prepare('SELECT COUNT(*) AS n FROM kyc_tax_id_tags').get()).toEqual({ n: 0 });
  });
});
