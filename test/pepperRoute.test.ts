// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /v1/pepper/evaluate` (workspace decision 0080, build order step 3) with
 * the SDK-made v2 fixture tokens, a synthetic attested key, the quota's own SQL
 * on node:sqlite and a fake attester: the order of the gate, the quota per
 * account and passkey, what is given back, and what is never logged.
 */

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { p256 } from '@noble/curves/p256';
import { Hono } from 'hono';
import { getAddress, hexToBytes, sha256, type Address, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEPLOYMENTS_BY_CHAIN } from '../src/chain/deployments.js';
import type { Env } from '../src/env.js';
import { chainsOf, createPepperRoutes, PEPPER_MAX_BODY } from '../src/routes/pepper.js';
import { migrateQuotaTables, release, reserve, type QuotaSql } from '../src/services/attachments/quotaStore.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { TIER } from '../src/services/ceremony.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { digestText, REQUEST_PREFIX } from '../src/services/integrity/assertion.js';
import { concat, toBase64Url, utf8 } from '../src/services/integrity/bytes.js';
import { sealCertificate } from '../src/services/integrity/token.js';
import type { Provenance } from '../src/services/pepper/provenance.js';
import { durablePepperCounter, PEPPER_LIMIT, PEPPER_WINDOW_DAYS, takeEvaluation, type PepperCounter } from '../src/services/pepper/quota.js';
import { migrateReplayTable, claimOnce, type ReplayStore } from '../src/services/popReplayStore.js';
import { forkTables } from '../src/services/testRelay.js';
import { popAth } from '../src/services/sessionAttestation.js';
import v1 from './fixtures/sdk-attestations.json';
import v2 from './fixtures/sdk-attestations-v2.json';
import { androidSignature, p256 as keyPair, PACKAGE, pointOf, SIGNER } from './integrity/builder.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

const ACCOUNT = v2.account as Address;
const NOW = v2.issuedAt + 1_000;
const NOW_S = Math.floor(NOW / 1000);
const DAY = 86_400_000;
const PATH = '/v1/pepper/evaluate';
const URL_ = `https://api.cofferdam.xyz${PATH}`;
const SECRET = 'p'.repeat(40);
const SALT: Hex = `0x${'5a'.repeat(32)}`;
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: ACCOUNT, tier: TIER.High };
const QUERY = { x: '0xabc123abc123abc1', y: '0xdef456def456def4' };
const ANSWER = { pk: { x: '0x1aaa1aaa1aaa1aaa', y: '0x2' }, response_blinded: { x: '0x3bbb3bbb3bbb3bbb', y: '0x4' }, dlog_e: '0x5', dlog_s: '0x6ccc6ccc6ccc6ccc' };
const SLOW = v2.tokens.p256.slow;

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
function dpop(token: string, nowS = NOW_S): string {
  const priv = hexToBytes(v2.devicePrivateKey as Hex);
  const pub = p256.getPublicKey(priv, false);
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256', x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)) } };
  const payload = { htm: 'POST', htu: URL_, iat: nowS, jti: b64url(crypto.getRandomValues(new Uint8Array(16))), ath: popAth(token) };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  return `${input}.${b64url(p256.sign(hexToBytes(sha256(new TextEncoder().encode(input))), priv).toCompactRawBytes())}`;
}

const sqlOf = (db: DatabaseSync): QuotaSql => ({
  exec: (q, ...b) => {
    const rows = db.prepare(q).all(...b) as Record<string, unknown>[];
    return { toArray: () => rows };
  },
});

/** The quota objects' own SQL, one database per name. */
function memoryCounter() {
  const dbs = new Map<string, DatabaseSync>();
  const of = (name: string) => {
    let db = dbs.get(name);
    if (!db) {
      db = new DatabaseSync(':memory:');
      migrateQuotaTables(sqlOf(db));
      dbs.set(name, db);
    }
    return sqlOf(db);
  };
  const counter: PepperCounter = {
    reserve: (name, day, limit, windowDays) => Promise.resolve(reserve(of(name), day, 1, limit, windowDays)),
    release: (name, day) => Promise.resolve(release(of(name), day, 1)),
  };
  const counts = () => Object.fromEntries([...dbs].map(([n, db]) => [n, Number((db.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM days').get() as { n: number }).n)]));
  return { counter, counts, names: () => [...dbs.keys()] };
}

function memoryReplay(): ReplayStore {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec: (q: string, ...b: unknown[]) => {
      const rows = db.prepare(q).all(...(b as (string | number)[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  migrateReplayTable(sql);
  return { claim: (jkt, key, expiresAt, now) => Promise.resolve(claimOnce(sql, `${jkt}|${key}`, expiresAt, now)) };
}

const lines: string[] = [];
beforeEach(() => {
  lines.length = 0;
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => (a instanceof Error ? `${a.name} ${a.message} ${a.stack ?? ''}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});
const outcomes = () => lines.map((l) => (JSON.parse(l) as { outcome: string }).outcome);

const limiter = (allow: (k: string) => boolean): RateLimit => ({ limit: ({ key }: { key: string }) => Promise.resolve({ success: allow(key) }) }) as unknown as RateLimit;
const attestedKey = keyPair();

interface Opts {
  env?: Partial<Env>;
  authority?: AuthorityCheck;
  evaluate?: (req: unknown) => Promise<unknown>;
  counter?: PepperCounter | null;
  replay?: ReplayStore | null;
  provenance?: Provenance;
  /** Each request as if in a slow session of its own (the fixtures hold one token). */
  freshTokens?: boolean;
}

function harness(o: Opts = {}) {
  const quota = memoryCounter();
  const kept = o.replay === undefined ? memoryReplay() : o.replay;
  const replay: ReplayStore | null =
    kept && o.freshTokens ? { claim: (jkt, key, e, now) => (key.startsWith('tok:') ? Promise.resolve(true) : kept.claim(jkt, key, e, now)) } : kept;
  const evaluated: unknown[] = [];
  const reads = { authority: 0 };
  const asked: unknown[] = [];
  const w = { now: NOW };
  const app = new Hono<{ Bindings: Env }>().route(
    '/v1/pepper',
    createPepperRoutes({
      now: () => w.now,
      authorityCheck: () => {
        reads.authority += 1;
        return Promise.resolve(o.authority ?? HIGH);
      },
      authorityMemo: createAuthorityMemo(),
      replayStore: () => replay,
      counter: () => (o.counter === undefined ? quota.counter : o.counter),
      provenance: (_env, account, chainId, salt) => {
        asked.push([account, chainId, salt]);
        return Promise.resolve(o.provenance ?? 'ours');
      },
    }),
  );
  const env = {
    ENVIRONMENT: 'staging',
    PEPPER_ENABLED: 'true',
    INTEGRITY_ENABLED: 'true',
    INTEGRITY_KEY: SECRET,
    INTEGRITY_ANDROID_PACKAGE: PACKAGE,
    INTEGRITY_ANDROID_SIGNERS: SIGNER,
    ATTESTER: {
      evaluatePepper: (req: unknown) => {
        evaluated.push(req);
        return (o.evaluate ?? (() => Promise.resolve(ANSWER)))(req);
      },
    },
    ...o.env,
  } as unknown as Env;
  const send = async (
    s: { body?: unknown; token?: string | null; integrity?: string | null; signedBody?: string; signedToken?: string; url?: string; scheme?: string; authorization?: string } = {},
  ) => {
    const token = s.token === undefined ? SLOW : s.token;
    const body = typeof s.body === 'string' ? s.body : JSON.stringify(s.body ?? { account: ACCOUNT, salt: SALT, blindedQuery: QUERY });
    const headers: Record<string, string> = { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' };
    if (token) Object.assign(headers, { authorization: s.authorization ?? `DPoP ${token}`, dpop: dpop(token, Math.floor(w.now / 1000)) });
    const integrity = s.integrity === undefined ? await integrityHeader(s.signedBody ?? body, s.signedToken ?? token ?? '', w.now) : s.integrity;
    if (integrity) headers['Cofferdam-Integrity'] = integrity;
    const res = await app.request(s.url ?? URL_, { method: 'POST', body, headers }, env);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { send, evaluated, quota, reads, env, w, asked, replay };
}

async function integrityHeader(body: string, token: string, now: number): Promise<string> {
  const { certificate } = await sealCertificate(SECRET, { platform: 'android', point: pointOf(attestedKey), app: `${PACKAGE}:${SIGNER}`, level: 'tee' }, now);
  const data = utf8(
    JSON.stringify({ htm: 'POST', htu: URL_, bh: await digestText(utf8(body)), ath: await digestText(utf8(token)), iat: Math.floor(now / 1000), jti: b64url(crypto.getRandomValues(new Uint8Array(16))) }),
  );
  return `${certificate}~${toBase64Url(data)}~${toBase64Url(androidSignature(attestedKey, concat(utf8(REQUEST_PREFIX), data)))}`;
}

describe('an evaluation', () => {
  it("answers the attester's evaluation, and sends it the point alone", async () => {
    const h = harness();
    expect(await h.send()).toEqual({ status: 200, body: { ok: true, ...ANSWER } });
    expect(h.evaluated).toEqual([{ blindedQuery: QUERY }]);
    expect(h.reads.authority).toBe(1);
    expect(lines).toEqual([JSON.stringify({ kind: 'pepper', outcome: 'answered' })]);
  });

  it('reads the authority live every time', async () => {
    const h = harness({ freshTokens: true });
    await h.send();
    await h.send();
    expect(h.reads.authority).toBe(2);
  });

  it('is a 404 unless the flag is exactly true', async () => {
    for (const PEPPER_ENABLED of [undefined, '', 'false', 'TRUE', '1']) {
      const h = harness({ env: { PEPPER_ENABLED } });
      expect((await h.send()).status).toBe(404);
      expect(h.reads.authority).toBe(0);
    }
  });

  it('passes on only the fields of an answer', async () => {
    const h = harness({ evaluate: () => Promise.resolve({ ...ANSWER, pk: { ...ANSWER.pk, sk: undefined }, extra: 'x' }) });
    expect((await h.send()).status).toBe(503);
    const g = harness({ evaluate: () => Promise.resolve({ ...ANSWER, extra: 'x' }) });
    expect((await g.send()).body).toEqual({ ok: true, ...ANSWER });
    for (const bad of [{ ...ANSWER, dlog_s: 'zz' }, { ...ANSWER, response_blinded: null }, {}, null]) {
      const f = harness({ evaluate: () => Promise.resolve(bad) });
      expect(await f.send()).toEqual({ status: 503, body: { ok: false, error: 'pepper_unavailable' } });
      expect(Object.values(f.quota.counts())).toEqual([0, 0]);
    }
  });
});

describe('the gate', () => {
  it('needs a slow device-bound session of this account, on a chain served', async () => {
    const none = async (s: Parameters<ReturnType<typeof harness>['send']>[0], o: Opts = {}) => {
      const h = harness(o);
      const r = await h.send(s);
      expect(h.evaluated).toEqual([]);
      expect(h.quota.names()).toEqual([]);
      return [r.status, r.body.error];
    };
    expect(await none({ token: null })).toEqual([401, 'attestation_required']);
    expect(await none({ token: v2.tokens.p256.fast })).toEqual([401, 'step_up_required']);
    expect(await none({ body: { account: '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd', salt: SALT, blindedQuery: QUERY } })).toEqual([401, 'attestation_rejected']);
    expect(await none({ token: v1.p256.token, authorization: `Bearer ${v1.p256.token}` })).toEqual([401, 'attestation_rejected']);
    // The fixture's session is for Base Sepolia: production serves Base alone.
    expect(await none({}, { env: { ENVIRONMENT: 'production' } })).toEqual([401, 'attestation_rejected']);
    expect(await none({}, { env: { ENVIRONMENT: undefined } })).toEqual([401, 'attestation_rejected']);
  });

  it('needs an active High, read on chain', async () => {
    for (const authority of [{ status: 'not_found' }, { status: 'account_not_deployed' }, { ...HIGH, tier: TIER.High + 1 }] as AuthorityCheck[]) {
      const h = harness({ authority });
      expect((await h.send()).status).toBe(401);
      expect(h.evaluated).toEqual([]);
    }
    expect((await harness({ authority: { status: 'check_failed', message: 'x' } }).send()).status).toBe(503);
  });

  it('needs an attested key to have signed these bytes for this session, once', async () => {
    const refused = async (s: Parameters<ReturnType<typeof harness>['send']>[0]) => {
      const h = harness();
      const r = await h.send(s);
      expect(h.evaluated).toEqual([]);
      expect(h.quota.names()).toEqual([]);
      return [r.status, r.body.error, outcomes()[0]];
    };
    expect(await refused({ integrity: null })).toEqual([401, 'integrity_required', 'integrity_integrity_required']);
    lines.length = 0;
    expect(await refused({ integrity: 'x~y~z' })).toEqual([401, 'integrity_rejected', 'integrity_integrity_malformed']);
    lines.length = 0;
    expect(await refused({ signedBody: JSON.stringify({ account: ACCOUNT, salt: SALT, blindedQuery: { x: '0x1', y: '0x2' } }) })).toEqual([401, 'integrity_rejected', 'integrity_request']);
    lines.length = 0;
    expect(await refused({ signedToken: 'csa1:another' })).toEqual([401, 'integrity_rejected', 'integrity_request']);
    lines.length = 0;
    expect(await refused({ url: `${URL_}?x=1` })).toEqual([401, 'integrity_rejected', 'integrity_request']);

    const h = harness();
    const integrity = await integrityHeader(JSON.stringify({ account: ACCOUNT, salt: SALT, blindedQuery: QUERY }), SLOW, NOW);
    expect((await h.send({ integrity })).status).toBe(200);
    expect((await h.send({ integrity })).body.error).toBe('integrity_rejected');
    expect(h.evaluated).toHaveLength(1);
  });

  it("needs an account of our factory's, and asks with the phone's salt", async () => {
    const h = harness();
    await h.send();
    expect(h.asked).toEqual([[getAddress(ACCOUNT), 84532, SALT]]);
    for (const [provenance, status, error, outcome] of [
      ['not_ours', 401, 'attestation_rejected', 'origin'],
      ['unavailable', 503, 'pepper_unavailable', 'origin_unavailable'],
    ] as const) {
      lines.length = 0;
      const f = harness({ provenance });
      expect(await f.send()).toEqual({ status, body: { ok: false, error } });
      expect(f.evaluated).toEqual([]);
      expect(f.quota.names()).toEqual([]);
      expect(outcomes()).toEqual([outcome]);
    }
  });

  it('spends a slow token on one evaluation, whatever comes of it', async () => {
    for (const evaluate of [undefined, () => Promise.reject(new Error('down'))]) {
      const h = harness(evaluate ? { evaluate } : {});
      await h.send();
      expect(await h.send()).toEqual({ status: 401, body: { ok: false, error: 'step_up_required' } });
      expect(h.evaluated).toHaveLength(1);
      expect(Object.values(h.quota.counts())).toEqual(evaluate ? [0, 0] : [1, 1]);
    }
  });

  it('serves Base in production, and a fork of it in development and staging', () => {
    expect(chainsOf({ ENVIRONMENT: 'production' })).toEqual([8453]);
    expect(chainsOf({} as never)).toEqual([8453]);
    expect(chainsOf({ ENVIRONMENT: 'staging' })).toEqual([84532, 8453]);
    expect(chainsOf({ ENVIRONMENT: 'development' })).toEqual([84532, 8453]);
  });

  it('is never open while a part of it is not set', async () => {
    const off: Opts[] = [
      { env: { INTEGRITY_ENABLED: 'false' } },
      { env: { INTEGRITY_KEY: undefined } },
      { env: { INTEGRITY_ANDROID_SIGNERS: undefined } },
      { env: { PEPPER_DAILY_CAP: 'lots' } },
      { counter: null },
    ];
    for (const o of off) {
      const h = harness(o);
      expect(await h.send()).toEqual({ status: 503, body: { ok: false, error: 'pepper_unconfigured' } });
      expect(h.evaluated).toEqual([]);
    }
    // Development lets a session go without the replay cache; this route does not.
    const dev = harness({ env: { ENVIRONMENT: 'development' }, replay: null });
    expect(await dev.send()).toEqual({ status: 503, body: { ok: false, error: 'pepper_unconfigured' } });
  });

  it('takes one point and nothing more', async () => {
    const bad: unknown[] = [
      { account: ACCOUNT, salt: SALT },
      { account: ACCOUNT, blindedQuery: QUERY },
      { account: ACCOUNT, salt: '0x12', blindedQuery: QUERY },
      { account: ACCOUNT, salt: 7, blindedQuery: QUERY },
      { account: ACCOUNT, salt: SALT, blindedQuery: null },
      { account: ACCOUNT, salt: SALT, blindedQuery: [QUERY.x, QUERY.y] },
      { account: ACCOUNT, salt: SALT, blindedQuery: { x: QUERY.x } },
      { account: ACCOUNT, salt: SALT, blindedQuery: { ...QUERY, z: '0x1' } },
      { account: ACCOUNT, salt: SALT, blindedQuery: { x: 'abc', y: QUERY.y } },
      { account: ACCOUNT, salt: SALT, blindedQuery: { x: `0x${'a'.repeat(65)}`, y: QUERY.y } },
      { account: ACCOUNT, salt: SALT, blindedQuery: QUERY, nullifier: '0x1' },
      { blindedQuery: QUERY },
      'not json',
    ];
    for (const body of bad) {
      const h = harness();
      expect((await h.send({ body })).status).toBe(400);
      expect(h.evaluated).toEqual([]);
      expect(h.quota.names()).toEqual([]);
    }
    expect((await harness().send({ body: JSON.stringify({ account: ACCOUNT, salt: SALT, blindedQuery: QUERY, pad: 'x'.repeat(PEPPER_MAX_BODY) }) })).status).toBe(413);
  });

  it('is limited over all, per caller and per account', async () => {
    for (const [name, key] of [
      ['PEPPER_GLOBAL_RL', 'pepper:global'],
      ['PEPPER_IP_RL', 'pepper-ip:203.0.113.9'],
      ['PEPPER_RL', `pepper:${ACCOUNT.toLowerCase()}`],
    ]) {
      const h = harness({ env: { [name as string]: limiter((k) => k !== key) } });
      expect((await h.send()).status).toBe(429);
      expect(h.evaluated).toEqual([]);
    }
  });
});

const A = { chainId: 8453, account: '0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa', publicKey: { qx: '0x11', qy: '0x22' } };
const B = { ...A, account: '0xBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbb' };

describe('the quota', () => {
  it('is ten in seven days, as proposed', () => {
    expect([PEPPER_LIMIT, PEPPER_WINDOW_DAYS]).toEqual([10, 7]);
  });

  it('counts in the Durable Object named, one at a time', async () => {
    const calls: unknown[][] = [];
    const object = (name: string) => ({
      reserve: (...a: unknown[]) => {
        calls.push([name, 'reserve', ...a]);
        return Promise.resolve({ ok: true, used: 1 });
      },
      release: (...a: unknown[]) => {
        calls.push([name, 'release', ...a]);
        return Promise.resolve();
      },
    });
    const counter = durablePepperCounter({ getByName: object } as never);
    const taken = await takeEvaluation(counter, SECRET, A, 50, Date.UTC(2026, 11, 1));
    if (!taken.ok) throw new Error('refused');
    await taken.release();
    expect(calls.map(([n, ...rest]) => [String(n).split(':').slice(0, 2).join(':'), ...rest])).toEqual([
      ['pepper:plane', 'reserve', '2026-12-01', 1, 50, 1],
      ['pepper:account', 'reserve', '2026-12-01', 1, 10, 7],
      ['pepper:passkey', 'reserve', '2026-12-01', 1, 10, 7],
      ['pepper:plane', 'release', '2026-12-01', 1],
      ['pepper:account', 'release', '2026-12-01', 1],
      ['pepper:passkey', 'release', '2026-12-01', 1],
    ]);
  });

  it('counts the account and the passkey, under names that tell neither', async () => {
    const h = harness();
    await h.send();
    expect(h.quota.names()).toHaveLength(2);
    expect(Object.values(h.quota.counts())).toEqual([1, 1]);
    for (const n of h.quota.names()) {
      expect(n).toMatch(/^pepper:(account|passkey):[A-Za-z0-9_-]{24}$/);
      expect(n.toLowerCase()).not.toContain(ACCOUNT.slice(2, 12).toLowerCase());
    }
  });

  it('stops at the limit, says so, and spends no evaluation', async () => {
    const h = harness({ freshTokens: true });
    for (let i = 0; i < PEPPER_LIMIT; i += 1) expect((await h.send()).status).toBe(200);
    expect(await h.send()).toEqual({ status: 429, body: { ok: false, error: 'pepper_quota' } });
    expect(h.evaluated).toHaveLength(PEPPER_LIMIT);
    expect(outcomes().at(-1)).toBe('quota_account');
    expect(Object.values(h.quota.counts())).toEqual([PEPPER_LIMIT, PEPPER_LIMIT]);
  });

  it('gives back what an evaluation that was not made took', async () => {
    for (const [message, status, error] of [
      ['AttesterError: PEPPER_NOT_CONFIGURED: x', 503, 'pepper_unavailable'],
      ['AttesterError: PEPPER_KEY_MISMATCH: x', 503, 'pepper_unavailable'],
      ['the RPC broke', 503, 'pepper_unavailable'],
      ['AttesterError: BAD_BLINDED_QUERY: not in the prime-order subgroup', 400, 'bad_request'],
    ] as const) {
      const h = harness({ evaluate: () => Promise.reject(new Error(message)) });
      expect(await h.send()).toEqual({ status, body: { ok: false, error } });
      expect(Object.values(h.quota.counts())).toEqual([0, 0]);
    }
  });

  it('refuses when its store does not answer, and keeps nothing taken', async () => {
    const q = memoryCounter();
    let n = 0;
    const counter: PepperCounter = { reserve: (...a) => (++n === 2 ? Promise.reject(new Error('down')) : q.counter.reserve(...a)), release: (...a) => q.counter.release(...a) };
    const h = harness({ counter });
    expect(await h.send()).toEqual({ status: 503, body: { ok: false, error: 'pepper_unavailable' } });
    expect(h.evaluated).toEqual([]);
    expect(Object.values(q.counts())).toEqual([0]);
  });

  it('has a brake for the whole plane, off unless set', async () => {
    const h = harness({ env: { PEPPER_DAILY_CAP: '1' }, freshTokens: true });
    expect((await h.send()).status).toBe(200);
    expect(await h.send()).toEqual({ status: 503, body: { ok: false, error: 'pepper_unavailable' } });
    expect(outcomes().at(-1)).toBe('plane_cap');
    expect((await harness({ env: { PEPPER_DAILY_CAP: '0' } }).send()).status).toBe(503);
    expect((await harness({ env: { PEPPER_DAILY_CAP: '' } }).send()).status).toBe(200);
  });


  it('is one over the week, and over the accounts of one passkey and the passkeys of one account', async () => {
    const q = memoryCounter();
    const take = (s: typeof A, now = NOW) => takeEvaluation(q.counter, SECRET, s, null, now).then((r) => (r.ok ? 'ok' : r.over));
    for (let i = 0; i < PEPPER_LIMIT; i += 1) expect(await take(A, NOW + (i % 3) * DAY)).toBe('ok');
    expect(await take(A, NOW + 3 * DAY)).toBe('account');
    expect(await take({ ...A, account: A.account.toLowerCase() }, NOW + 3 * DAY)).toBe('account');
    expect(await take({ ...A, publicKey: { qx: '0x33', qy: '0x44' } }, NOW + 3 * DAY)).toBe('account');
    expect(await take(B, NOW + 3 * DAY)).toBe('passkey');
    // The refused ones took nothing.
    expect(await take({ ...B, publicKey: { qx: '0x33', qy: '0x44' } }, NOW + 3 * DAY)).toBe('ok');
    expect(await take(A, NOW + (PEPPER_WINDOW_DAYS + 3) * DAY)).toBe('ok');
  });

  it('takes all or none: what a refused evaluation had taken is given back', async () => {
    const q = memoryCounter();
    for (let i = 0; i < PEPPER_LIMIT; i += 1) await takeEvaluation(q.counter, SECRET, A, null, NOW);
    // B's account has room and its passkey none, over and over, beside a plane's ceiling.
    for (let i = 0; i < PEPPER_LIMIT + 2; i += 1) expect(await takeEvaluation(q.counter, SECRET, B, 1000, NOW)).toEqual({ ok: false, over: 'passkey' });
    expect(Object.values(q.counts()).sort((x, y) => x - y)).toEqual([0, 0, PEPPER_LIMIT, PEPPER_LIMIT]);
  });

  it('keeps the account and the passkey apart by name, and both by the secret', async () => {
    const q = memoryCounter();
    await takeEvaluation(q.counter, SECRET, A, null, NOW);
    await takeEvaluation(q.counter, 't'.repeat(40), A, null, NOW);
    await takeEvaluation(q.counter, SECRET, { ...A, chainId: 84532 }, null, NOW);
    // Two names the first time, two under another secret, then a new account name and the same passkey.
    expect(q.names()).toHaveLength(5);
    await takeEvaluation(q.counter, SECRET, { ...A, publicKey: { qx: '0x11', qy: '0x99' } }, null, NOW);
    expect(q.names()).toHaveLength(6);
  });
});

describe("a fork's contracts", () => {
  const module = '0x00000000000000000000000000000000000000aa';
  const factory = '0x00000000000000000000000000000000000000bb';
  const on = {
    ENVIRONMENT: 'development',
    BASE_MAINNET_ENABLED: 'true',
    BASE_RPC_URL: 'http://127.0.0.1:8547',
    AA_MAINNET_TEST_RELAY: 'true',
    BASE_MAINNET_TEST_DEPLOYMENTS: JSON.stringify({
      WebAuthnPasskeyAuthority: { address: module },
      CofferdamAccountFactory4337: { address: factory },
      CofferdamIdentityRegistry: { address: factory },
    }),
  };
  it('are read in development alone, behind every switch, and change nothing of Sepolia', () => {
    const tables = forkTables(on)!;
    expect(tables[8453].WebAuthnPasskeyAuthority!.address.toLowerCase()).toBe(module.toLowerCase());
    expect(tables[84532]).toBe(DEPLOYMENTS_BY_CHAIN[84532]);
    expect(tables[8453].CofferdamAccountFactory4337!.address.toLowerCase()).toBe(factory);
    expect(tables[8453].CofferdamAccountFactory4337!.accountCodes).toBe('caller_checks');
    expect(Object.keys(tables[8453]).sort()).toEqual(['CofferdamAccountFactory4337', 'WebAuthnPasskeyAuthority']);
    for (const off of [
      { ENVIRONMENT: 'staging' },
      { ENVIRONMENT: 'production' },
      { ENVIRONMENT: undefined },
      { BASE_MAINNET_ENABLED: 'false' },
      { AA_MAINNET_TEST_RELAY: 'false' },
      { BASE_MAINNET_TEST_DEPLOYMENTS: undefined },
      { BASE_MAINNET_TEST_DEPLOYMENTS: 'null' },
      { BASE_MAINNET_TEST_DEPLOYMENTS: '{"WebAuthnPasskeyAuthority":"0x1"}' },
    ]) {
      expect(forkTables({ ...on, ...off })).toBeUndefined();
    }
  });
});

describe('the whole plane', () => {
  it('mounts the route, off, and cuts its unhandled errors as an identity route does', async () => {
    const { default: plane } = await import('../src/index.js');
    const at = (path: string, env: object) => plane.request(`https://api.cofferdam.xyz${path}`, { method: 'POST', body: '{}' }, env as never, { waitUntil: () => undefined, passThroughOnException: () => undefined } as never);
    expect((await at(PATH, { ENVIRONMENT: 'staging' })).status).toBe(404);
    // On, it is the route that answers: a body that names no account.
    expect((await at(PATH, { ENVIRONMENT: 'staging', PEPPER_ENABLED: 'true' })).status).toBe(400);
    lines.length = 0;
    const throwing = new Proxy({ ENVIRONMENT: 'staging', PEPPER_ENABLED: 'true' } as Record<string, unknown>, {
      get(t, k) {
        if (k === 'PEPPER_GLOBAL_RL') throw new Error(`boom 0x${'ab'.repeat(32)}`);
        return t[k as string];
      },
    });
    expect((await at(PATH, throwing)).status).toBe(500);
    expect(lines.join('\n')).toContain('"event":"unhandled"');
    expect(lines.join('\n')).not.toContain('abababab');
  });

  it('is off in the deployed settings', () => {
    const config = readFileSync(new URL('../cloudflare.config.ts', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    for (const name of ['PEPPER_ENABLED', 'INTEGRITY_ENABLED']) expect(config).toMatch(new RegExp(`${name}:\\s*bindings\\.text\\("false"\\)`));
    expect(config).not.toContain('PEPPER_DAILY_CAP');
  });
});

describe('the log', () => {
  it('never holds an account, a point, an answer, a token or an IP, whatever happens', async () => {
    const runs = [
      harness(),
      harness({ evaluate: () => Promise.reject(new Error(`AttesterError: PEPPER_FAILED: ${QUERY.x} ${ANSWER.dlog_s}`)) }),
      harness({ evaluate: () => Promise.resolve({ ...ANSWER, dlog_s: `bad ${ANSWER.dlog_s}` }) }),
      harness({ env: { PEPPER_DAILY_CAP: '0' } }),
      harness({ counter: { reserve: () => Promise.reject(new Error(ACCOUNT)), release: () => Promise.resolve() } }),
    ];
    for (const h of runs) await h.send();
    await harness().send({ integrity: 'x' });
    const all = lines.join('\n').toLowerCase();
    expect(lines.length).toBeGreaterThanOrEqual(6);
    for (const secret of [ACCOUNT, QUERY.x, QUERY.y, ANSWER.pk.x, ANSWER.response_blinded.x, ANSWER.dlog_s, SLOW.slice(0, 40), '203.0.113.9', SECRET]) {
      expect(all).not.toContain(secret.toLowerCase());
    }
    for (const l of lines) expect(Object.keys(JSON.parse(l) as object)).toEqual(['kind', 'outcome']);
  });
});
