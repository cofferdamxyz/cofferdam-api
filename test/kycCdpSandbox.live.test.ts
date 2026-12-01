// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The KYC core and `cdp-customers` against CDP's Customers API **Sandbox**
 * (opt-in, from the Mac):
 *
 *   CDP_SANDBOX_KEY_FILE=../cofferdam-secrets/cdp_api_key_sandbox.json \
 *     yarn vitest run test/kycCdpSandbox.live.test.ts
 *
 * The key file is the Portal's Sandbox Secret API key (Customers read and
 * write only). It is read here, in the process, and never printed. The base
 * URL is fixed to the Sandbox host and the adapter refuses Live. Only the
 * Sandbox's magic values are sent, and every customer created is deleted at
 * the end and read back as 404.
 */

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';

import { CDP_CUSTOMERS_SANDBOX_BASE, cdpCustomersAdapter } from '../src/services/kyc/cdpCustomers.js';
import { checkAward, checkFunding, kycRouter, refreshKyc, startKyc, submitKyc, type KycDeps, type KycOutcome } from '../src/services/kyc/core.js';
import { sqlKycStore, type KycSql } from '../src/services/kyc/store.js';
import type { KycAdapter } from '../src/services/kyc/types.js';
import { magicIndividual } from './fixtures/kyc/fakeCdpCustomers.js';

const KEY_FILE = process.env.CDP_SANDBOX_KEY_FILE;
const IP = '203.0.113.10'; // TEST-NET-3, documentation range
const CTX = { requesterIp: IP };

function sandbox(taxAttestation: boolean): { deps: KycDeps; adapter: KycAdapter } {
  const key = JSON.parse(readFileSync(KEY_FILE!, 'utf8')) as { id?: unknown; privateKey?: unknown };
  if (typeof key.id !== 'string' || typeof key.privateKey !== 'string') throw new Error('the key file must hold `id` and `privateKey`');
  const adapter = cdpCustomersAdapter({
    apiKeyId: key.id,
    apiKeySecret: key.privateKey,
    baseUrl: CDP_CUSTOMERS_SANDBOX_BASE,
    webhookSecrets: [],
    taxAttestation,
    allowLive: false,
  });
  const db = new DatabaseSync(':memory:');
  const sql: KycSql = {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  return { deps: { store: sqlKycStore(sql), router: kycRouter([adapter]) }, adapter };
}

const created: { adapter: KycAdapter; profileId: string }[] = [];
/** Random, so no run resumes another's customers (a start's key comes from the identity). */
const identity = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
const acceptedAt = () => new Date(Date.now() - 5_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Verification is asynchronous: read again until the status leaves `pending` or the time runs out. */
async function settle(deps: KycDeps, id: string, until: (o: KycOutcome) => boolean, ms = 30_000): Promise<KycOutcome> {
  const end = Date.now() + ms;
  for (;;) {
    const out = await refreshKyc(deps, id);
    if (!out) throw new Error('the customer is gone');
    if (until(out) || Date.now() > end) return out;
    await new Promise((r) => setTimeout(r, 1_500));
  }
}

async function open(world: { deps: KycDeps; adapter: KycAdapter }, id: string) {
  const out = await startKyc(world.deps, id, { subject: 'individual', taxIdCountry: 'US' }, CTX);
  created.push({ adapter: world.adapter, profileId: out.record.profileId });
  return out;
}

/** Identity fields (and the W-9 when on), then the ToS the answer lists, from its URL. */
async function runForm(world: { deps: KycDeps }, id: string, individual: Record<string, unknown>, w9: boolean) {
  const first = await submitKyc(world.deps, id, { individual, ...(w9 ? { taxAttestation: { isExemptBackupWithholding: false, edeliveryConsent: true, acceptedAt: acceptedAt() } } : {}) }, CTX);
  if (first.next.kind === 'form' && first.next.terms.length) {
    for (const t of first.next.terms) expect(new URL(t.url).hostname).toMatch(/(^|\.)coinbase\.com$/);
    return submitKyc(world.deps, id, { tosAcceptances: first.next.terms.map((t) => ({ versionId: t.versionId, language: t.languages[0]!, acceptedAt: acceptedAt() })) }, CTX);
  }
  return first;
}

describe.skipIf(!KEY_FILE)('cdp-customers on the CDP Sandbox (live)', () => {
  afterAll(async () => {
    for (const c of created) {
      await c.adapter.remove!(c.profileId);
      expect(await c.adapter.status(c.profileId)).toBeNull();
    }
  }, 60_000);

  it('approve: approved, and both checkpoints pass', async () => {
    const world = sandbox(true);
    const id = identity();
    const started = await open(world, id);
    expect(started.next).toMatchObject({ kind: 'form', taxForms: ['us_w9'] });
    await runForm(world, id, magicIndividual('approve'), true);
    const out = await settle(world.deps, id, (o) => o.record.status !== 'pending');
    expect(out.record.status).toBe('approved');
    expect(await checkFunding(world.deps, id)).toMatchObject({ ok: true, record: { taxIdCountry: 'US' } });
    expect((await checkAward(world.deps, id)).ok).toBe(true);
  }, 60_000);

  it('without the W-9 (the flag off), the capability stays pending on it', async () => {
    const world = sandbox(false);
    const id = identity();
    await open(world, id);
    await runForm(world, id, magicIndividual('approve'), false);
    const out = await settle(world.deps, id, (o) => o.next.kind === 'form' && o.next.taxForms.length > 0 && o.next.fields.length === 0, 15_000);
    expect(out.record.status).toBe('pending');
    expect(out.next).toMatchObject({ kind: 'form', fields: [], terms: [], taxForms: ['us_w9'] });
    expect((await checkAward(world.deps, id)).ok).toBe(false);
  }, 60_000);

  it('decline: retry, then a passing SSN with a new W-9 approves', async () => {
    const world = sandbox(true);
    const id = identity();
    await open(world, id);
    await runForm(world, id, { ...magicIndividual('approve'), fullSsn: '000-00-0001' }, true);
    const declined = await settle(world.deps, id, (o) => o.record.status !== 'pending');
    expect(declined.record.status).toBe('retry');
    expect(await checkFunding(world.deps, id)).toEqual({ ok: false, reason: 'retry' });
    await submitKyc(
      world.deps,
      id,
      { individual: { fullSsn: '000-00-0000' }, taxAttestation: { isExemptBackupWithholding: false, edeliveryConsent: true, acceptedAt: acceptedAt() } },
      CTX,
    );
    const fixed = await settle(world.deps, id, (o) => o.record.status !== 'pending' && o.record.status !== 'retry');
    expect(fixed.record.status).toBe('approved');
  }, 90_000);

  it('block: blocked, and both checkpoints fail closed', async () => {
    const world = sandbox(true);
    const id = identity();
    await open(world, id);
    await runForm(world, id, magicIndividual('block'), true);
    const out = await settle(world.deps, id, (o) => o.record.status !== 'pending');
    expect(out).toMatchObject({ record: { status: 'blocked' }, next: { kind: 'none' } });
    expect(await checkFunding(world.deps, id)).toEqual({ ok: false, reason: 'blocked' });
    expect(await checkAward(world.deps, id)).toEqual({ ok: false, reason: 'blocked' });
  }, 60_000);
});
