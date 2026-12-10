// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * POST /v1/work/corrections (workspace decision 0075 rule 5): the gate, the
 * body's check, the tokens, the binding, the marks and what is kept, on
 * node:sqlite with the real migrations.
 */

import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CORRECTION_KEYS, createWorkCorrectionRoutes, MAX_CORRECTIONS, readCorrections, type CorrectionRouteDeps } from '../src/routes/workCorrections.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { correctionMark, D1LayerStore } from '../src/services/work/layer.js';
import { D1RegistryStore, labelIdOf, labelNorm, type RegistryToken, type TokenKind } from '../src/services/work/registry.js';
import { sqliteD1, workMigrations } from './fixtures/work/d1.js';
import fixtures from './fixtures/sdk-attestations.json';

const fxAccount = fixtures.fields.accountAddress as string;
const issuedAt = fixtures.fields.issuedAt as number;
const now = issuedAt + 5_000;
const bearer = { authorization: `Bearer ${fixtures.p256.token}` };
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: fxAccount as `0x${string}`, tier: 3 };
const KEY = 'synthetic-work-correction-key-for-tests-01';
const STAGING = { ENVIRONMENT: 'staging', WORK_CORRECTION_KEY: KEY };

const token = (t: string, kind: TokenKind, status: RegistryToken['status'] = 'active'): RegistryToken => ({
  token: t,
  kind,
  source: 'esco',
  labelEn: t.split(':')[1]!.replace(/-/g, ' '),
  escoUri: `esco:${t}`,
  iscoCode: null,
  status,
  mergedInto: null,
});

const BODY = {
  account: fxAccount,
  region: 'br-sp',
  lang: 'pt',
  source: 'cv_review',
  corrections: [
    { kind: 'pos', text: 'Encanador', token: 'pos:plumber', proposed: 'pos:carpet-fitter' },
    { kind: 'skill', text: 'Solda MIG', token: 'skill:mig-welding', proposed: null },
  ],
};

function limiter(deny: (key: string) => boolean = () => false) {
  const keys: string[] = [];
  return { keys, limit: async ({ key }: { key: string }) => (keys.push(key), { success: !deny(key) }) };
}

async function app(env: Record<string, unknown> = STAGING, deps: Partial<CorrectionRouteDeps> = {}, migrations = workMigrations()) {
  const db = sqliteD1(migrations);
  const store = new D1RegistryStore(db.d1);
  for (const t of [token('pos:plumber', 'pos'), token('pos:carpet-fitter', 'pos'), token('skill:mig-welding', 'skill'), token('pos:pending-thing', 'pos', 'pending')]) {
    const label = t.labelEn;
    await store.insertToken(t, [{ labelId: await labelIdOf(t.token, 'en', labelNorm(label)), token: t.token, lang: 'en', label, labelNorm: labelNorm(label), kind: 'preferred', embedded: true }], 0);
  }
  const checks = { binding: 0 };
  const h = new Hono();
  h.route(
    '/v1/work',
    createWorkCorrectionRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => now,
      authorityCheck: async () => HIGH,
      authorityMemo: createAuthorityMemo({ edge: null }),
      inference: () => null,
      layerStore: () => new D1LayerStore(db.d1),
      accountBound: async () => (checks.binding++, true),
      ...deps,
    }),
  );
  const post = (body: unknown, headers: Record<string, string> = bearer) =>
    h.request('/v1/work/corrections', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }, env as never);
  const rows = () => db.sqlite.prepare('SELECT label, label_norm, lang, region, kind, token, workers, unbound FROM registry_corrections ORDER BY token').all();
  const marks = () => db.sqlite.prepare('SELECT * FROM registry_correction_marks ORDER BY proposed').all() as Record<string, unknown>[];
  return { db, checks, post, rows, marks };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /v1/work/corrections', () => {
  it('counts a passport-bound worker once per string, under a mark of the account, and keeps no account', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const a = await app();
    const res = await a.post(BODY);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, recorded: 2, skipped: 0, counted: true });
    expect(a.rows()).toEqual([
      { label: 'Encanador', label_norm: 'encanador', lang: 'pt', region: 'br-sp', kind: 'pos', token: 'pos:plumber', workers: 1, unbound: 0 },
      { label: 'Solda MIG', label_norm: 'solda mig', lang: 'pt', region: 'br-sp', kind: 'skill', token: 'skill:mig-welding', workers: 1, unbound: 0 },
    ]);
    const marks = a.marks();
    expect(marks.map((m) => m.mark)).toEqual(
      expect.arrayContaining([await correctionMark(KEY, fxAccount, 'encanador', 'pt', 'pos'), await correctionMark(KEY, fxAccount, 'solda mig', 'pt', 'skill')]),
    );
    // The UTC day, not the moment: the request's strings cannot be joined by time.
    expect(new Set(marks.map((m) => m.at))).toEqual(new Set([Math.floor(now / 86_400_000) * 86_400_000]));
    const kept = JSON.stringify(a.db.sqlite.prepare('SELECT * FROM registry_corrections').all()) + JSON.stringify(marks);
    expect(kept.toLowerCase()).not.toContain(fxAccount.slice(2).toLowerCase());
    // The log line: counts only, never a string, a token or the account.
    const lines = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(lines).toContain('"event":"work_corrections"');
    for (const secret of ['Encanador', 'encanador', 'Solda', 'pos:plumber', 'skill:mig-welding', fxAccount.slice(2).toLowerCase()]) expect(lines.toLowerCase()).not.toContain(secret.toLowerCase());
  });

  it('is safe to resend: the same request counts the same worker once', async () => {
    const a = await app();
    await a.post(BODY);
    expect((await a.post(BODY)).status).toBe(200);
    expect(a.rows().map((r) => (r as { workers: number }).workers)).toEqual([1, 1]);
    expect(a.marks()).toHaveLength(2);
  });

  it('moves a worker who changes their mind, and keeps an account with no passport apart', async () => {
    const a = await app();
    await a.post(BODY);
    await a.post({ ...BODY, corrections: [{ kind: 'pos', text: 'encanador', token: 'pos:carpet-fitter', proposed: null }] });
    expect(a.rows().filter((r) => (r as { kind: string }).kind === 'pos')).toEqual([
      expect.objectContaining({ token: 'pos:carpet-fitter', workers: 1 }),
      expect.objectContaining({ token: 'pos:plumber', workers: 0 }),
    ]);
    const b = await app(STAGING, { accountBound: async () => false });
    expect(await (await b.post(BODY)).json()).toEqual({ ok: true, recorded: 2, skipped: 0, counted: false });
    expect(b.rows()).toEqual([expect.objectContaining({ workers: 0, unbound: 1 }), expect.objectContaining({ workers: 0, unbound: 1 })]);
    expect(b.marks().every((m) => m.tier === 'unbound')).toBe(true);
  });

  it('counts on keys of its own, after the session', async () => {
    const rl = limiter();
    const ip = limiter();
    const a = await app({ ...STAGING, WORK_RL: rl, WORK_IP_RL: ip });
    await a.post(BODY, { ...bearer, 'cf-connecting-ip': '203.0.113.9' });
    expect(rl.keys).toEqual([CORRECTION_KEYS.global, `${CORRECTION_KEYS.account}${fxAccount.toLowerCase()}`]);
    expect(ip.keys).toEqual([`${CORRECTION_KEYS.ip}203.0.113.9`]);
    const denied = await app({ ...STAGING, WORK_RL: limiter((k) => k.startsWith('work-fix:0x')) });
    expect((await denied.post(BODY)).status).toBe(429);
    expect(denied.rows()).toEqual([]);
  });

  it('refuses a request without a session, in development too (WORK_DB is the live database there)', async () => {
    for (const env of [STAGING, { ...STAGING, ENVIRONMENT: 'development' }]) {
      const a = await app(env);
      const res = await a.post(BODY, {});
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error: string }).error).toBe('attestation_required');
      expect(a.rows()).toEqual([]);
    }
  });

  it("keys the mark on the account's root, so a new account generation counts once", async () => {
    const ROOT = '0x00000000000000000000000000000000000000aa';
    const a = await app(STAGING, { rootOf: async () => ROOT });
    await a.post(BODY);
    expect(a.marks().map((m) => m.mark)).toContain(await correctionMark(KEY, ROOT, 'encanador', 'pt', 'pos'));
    expect(a.marks().map((m) => m.mark)).not.toContain(await correctionMark(KEY, fxAccount, 'encanador', 'pt', 'pos'));
  });

  it('keeps no write order: both tables are WITHOUT ROWID', async () => {
    const a = await app();
    await a.post(BODY);
    expect(() => a.db.sqlite.prepare('SELECT rowid FROM registry_correction_marks').all()).toThrow();
    expect(() => a.db.sqlite.prepare('SELECT rowid FROM registry_corrections').all()).toThrow();
  });

  it('counts the same words once, and neither of two tokens for one string', async () => {
    const a = await app();
    const same = await a.post({ ...BODY, corrections: [BODY.corrections[0], { ...BODY.corrections[0], text: 'ENCANADOR' }] });
    expect(await same.json()).toEqual({ ok: true, recorded: 1, skipped: 0, counted: true });
    const b = await app();
    const split = await b.post({ ...BODY, corrections: [BODY.corrections[0], BODY.corrections[1], { kind: 'pos', text: 'encanador', token: 'pos:carpet-fitter', proposed: null }] });
    expect(await split.json()).toEqual({ ok: true, recorded: 1, skipped: 1, counted: true });
    expect(b.rows()).toEqual([expect.objectContaining({ token: 'skill:mig-welding', workers: 1 })]);
  });

  it('may be resent after a failure part-way: each correction counts once', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    let fail = true;
    const a = await app(STAGING, {
      layerStore: () => {
        const real = new D1LayerStore(a.db.d1);
        const calls = { n: 0 };
        return Object.assign(Object.create(real) as D1LayerStore, {
          recordCorrection: (c: Parameters<D1LayerStore['recordCorrection']>[0]) => {
            if (fail && ++calls.n === 2) return Promise.reject(new Error('D1 hiccup'));
            return real.recordCorrection(c);
          },
        });
      },
    });
    expect((await a.post(BODY)).status).toBe(503);
    expect(a.rows()).toHaveLength(1);
    fail = false;
    expect((await a.post(BODY)).status).toBe(200);
    expect(a.rows().map((r) => (r as { workers: number }).workers)).toEqual([1, 1]);
  });

  it('refuses what is not a correction, by name and place, before any store', async () => {
    const a = await app();
    const cases: [unknown, number, string, number?][] = [
      [{ ...BODY, profileId: 'main' }, 400, 'unknown_key'],
      [{ ...BODY, region: 'Brazil' }, 400, 'bad_region'],
      [{ ...BODY, lang: 'fr' }, 400, 'bad_lang'],
      [{ ...BODY, source: 'hirer' }, 400, 'bad_source'],
      [{ ...BODY, corrections: [] }, 400, 'none'],
      [{ ...BODY, corrections: Array.from({ length: MAX_CORRECTIONS + 1 }, (_, i) => ({ kind: 'pos', text: `t${i}`, token: 'pos:plumber', proposed: null })) }, 400, 'too_many'],
      [{ ...BODY, corrections: [{ ...BODY.corrections[0], listing: 'x' }] }, 400, 'bad_item', 0],
      [{ ...BODY, corrections: [{ ...BODY.corrections[0], text: 'x'.repeat(121) }] }, 400, 'too_long', 0],
      [{ ...BODY, corrections: [{ ...BODY.corrections[0], text: ' -- ' }] }, 400, 'empty_text', 0],
      [{ ...BODY, corrections: [{ ...BODY.corrections[0], token: 'skill:mig-welding' }] }, 400, 'bad_token', 0],
      [{ ...BODY, corrections: [{ ...BODY.corrections[0], proposed: 'pos:plumber' }] }, 400, 'not_a_correction', 0],
      [{ ...BODY, corrections: [BODY.corrections[1], { ...BODY.corrections[0], text: 'Encanador ana@example.com' }] }, 422, 'refused_pattern', 1],
    ];
    for (const [body, status, reason, index] of cases) {
      const res = await a.post(body);
      expect(res.status, reason).toBe(status);
      const got = (await res.json()) as { reason: string; index?: number };
      expect(got.reason).toBe(reason);
      expect(got.index).toBe(index);
    }
    expect(a.checks.binding).toBe(0);
    expect(a.rows()).toEqual([]);
  });

  it('takes only an active token of the claim’s kind the registry holds, and a proposed one it holds', async () => {
    const a = await app();
    for (const [x, reason] of [
      [{ kind: 'pos', text: 'Encanador', token: 'pos:no-such-job', proposed: null }, 'unknown_token'],
      [{ kind: 'pos', text: 'Encanador', token: 'pos:pending-thing', proposed: null }, 'unknown_token'],
      [{ kind: 'pos', text: 'Encanador', token: 'pos:plumber', proposed: 'pos:no-such-job' }, 'unknown_proposed'],
    ] as const) {
      const res = await a.post({ ...BODY, corrections: [BODY.corrections[1], x] });
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ ok: false, error: 'correction_refused', reason, index: 1 });
    }
    expect(a.rows()).toEqual([]);
  });

  it('answers 503 without its store, its key, the binding, or migration 0004', async () => {
    expect(await (await (await app(STAGING, { layerStore: () => null })).post(BODY)).json()).toEqual({ ok: false, error: 'work_db_unprovisioned' });
    for (const env of [{ ENVIRONMENT: 'staging' }, { ENVIRONMENT: 'staging', WORK_CORRECTION_KEY: 'short' }]) {
      const res = await (await app(env)).post(BODY);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: 'correction_key_unprovisioned' });
    }
    const unreadable = await app(STAGING, {
      accountBound: async () => {
        throw new Error('node down');
      },
    });
    expect(await (await unreadable.post(BODY)).json()).toEqual({ ok: false, error: 'binding_check_unavailable' });
    expect(unreadable.rows()).toEqual([]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const before = await app(STAGING, {}, workMigrations().slice(0, 3));
    const res = await before.post(BODY);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: 'corrections_unavailable' });
  });
});

describe('readCorrections', () => {
  it('reads a missing proposed as none', () => {
    const read = readCorrections({ ...BODY, corrections: [{ kind: 'pos', text: 'Encanador', token: 'pos:plumber' }] });
    expect(read).toEqual({ region: 'br-sp', lang: 'pt', source: 'cv_review', corrections: [{ index: 0, kind: 'pos', text: 'Encanador', token: 'pos:plumber', proposed: null }], skipped: 0 });
  });
});
