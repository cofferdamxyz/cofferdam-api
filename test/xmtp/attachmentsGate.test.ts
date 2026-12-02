/**
 * The attachments gate (workspace decision 0093, rule 4): tokens made as the phone makes them (Cloudflare's client)
 * and signed by the plane's own issuer, keys read from the plane's own `/keys` route, an R2 bucket that checks the
 * SHA-256 and the create-only condition as R2 does, and the spent tables on node:sqlite. A token spends once, a write
 * that does not happen gives it back, only the uploader's delete token removes an object, and the gate logs nothing.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { BlindRSAMode, Client, Origin, TokenResponse } from '@cloudflare/privacypass-ts/lib/src/pub_verif_token.js';
import { Hono } from 'hono';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createGate, type Env } from '../../xmtp/attachments-gate/src/index.js';
import { KeyCache, KeysError, readKeys } from '../../xmtp/attachments-gate/src/keys.js';
import { migrateSpent, spend, unspend, type SpentSql } from '../../xmtp/attachments-gate/src/spentStore.js';
import { TOKEN_BYTES } from '../../xmtp/attachments-gate/src/token.js';
import { gateKeys } from '../../src/routes/attachmentKeysEntrypoint.js';
import { createAttachmentRoutes, type AttachmentRouteDeps } from '../../src/routes/attachments.js';
import { ATTACHMENT_CLASSES, ATTACHMENT_ISSUER_NAME, epochNotAfter, epochNotBefore } from '../../src/services/attachments/classes.js';
import { issueTokens, loadEpochIssuers, type ClassIssuer, type IssuerKeySource } from '../../src/services/attachments/issuer.js';
import { generateEpochKeys, importWrapKey, migrateIssuerTables, readEpoch, wrapKeyId, writeEpoch, type IssuerSql } from '../../src/services/attachments/issuerKeys.js';
import { createAuthorityMemo } from '../../src/services/chat/authorityMemo.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

const DAY = 86_400_000;
/** Ten days into epoch 1: the gate's clock and the issuer's. */
const AT = epochNotBefore(1) + 10 * DAY;
const WRAP = Buffer.alloc(32, 3).toString('base64');

function sqlite(): SpentSql & IssuerSql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query: string, ...bindings: (string | number)[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

function memoryIssuerKeys(secret = WRAP): IssuerKeySource {
  const sql = sqlite();
  migrateIssuerTables(sql);
  return {
    async epochKeys(epoch) {
      const id = await wrapKeyId(secret);
      return readEpoch(sql, epoch, id) ?? writeEpoch(sql, await generateEpochKeys(epoch, await importWrapKey(secret), id));
    },
    async storedEpoch(epoch) {
      return readEpoch(sql, epoch, await wrapKeyId(secret));
    },
  };
}

const keySource = memoryIssuerKeys();
let issuers: ClassIssuer[] = [];
let planeKeys: unknown;

const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
/** Limiters that refuse everything, as the public route's would under a flood. */
const refusing = { limit: async () => ({ success: false }) };

/** The plane's own `/keys` route, as the gate reads it over the plane's `AttachmentKeysEntrypoint`. */
function planeRoutes(now: number) {
  const deps: AttachmentRouteDeps = {
    attestationMaxAgeMs: 3_600_000,
    now: () => now,
    authorityCheck: () => Promise.reject(new Error('unused')),
    authorityMemo: createAuthorityMemo({ edge: null }),
    quota: () => null,
    keys: () => ({ source: keySource, wrapSecret: WRAP }),
    allowJsSigning: true,
  };
  return createAttachmentRoutes(deps);
}

async function readPlaneKeys(now: number): Promise<unknown> {
  return gateKeys(planeRoutes(now), { ATTACHMENT_IP_RL: refusing, ATTACHMENT_GLOBAL_RL: refusing } as never, ctx);
}

beforeAll(async () => {
  issuers = await loadEpochIssuers(keySource, WRAP, 1, { allowJsSigning: true });
  planeKeys = await readPlaneKeys(AT);
}, 180_000);

afterEach(() => vi.restoreAllMocks());

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

/** A token as a phone gets one: blinded under the class key, signed blind by the plane's issuer, unblinded. */
async function mint(c: number, opts: { issuerName?: string; keys?: ClassIssuer[] } = {}): Promise<Uint8Array> {
  const keys = opts.keys ?? issuers;
  const challenge = new Origin(BlindRSAMode.PSS).createTokenChallenge(opts.issuerName ?? ATTACHMENT_ISSUER_NAME, new Uint8Array(0));
  const client = new Client(BlindRSAMode.PSS);
  const request = await client.createTokenRequest(challenge, keys[c]!.publicKeyBytes);
  const [response] = await issueTokens(keys, [c], [request]);
  return (await client.finalize(TokenResponse.deserialize(response!))).serialize();
}

/** R2 as the gate uses it: `sha256` checked against the bytes (BadDigest, 10037), `If-None-Match: *` create-only. */
class MemoryBucket {
  objects = new Map<string, { bytes: Uint8Array; meta: Record<string, string> }>();
  failPut = false;
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { key, size: o.bytes.length, customMetadata: o.meta } : null;
  }
  async get(key: string) {
    const o = this.objects.get(key);
    return o ? { key, size: o.bytes.length, body: new Response(o.bytes).body } : null;
  }
  /** Stores the bytes, then throws as if the answer were lost. */
  failAfterStore = false;
  async put(key: string, body: ReadableStream, opts: { sha256?: string; onlyIf?: Headers; customMetadata?: Record<string, string> }) {
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    if (this.failPut) throw new Error('put: internal error (10001)');
    if (this.failAfterStore) {
      this.objects.set(key, { bytes, meta: opts.customMetadata ?? {} });
      throw new Error('put: internal error (10001)');
    }
    if (opts.sha256 !== (await sha256Hex(bytes))) {
      throw Object.assign(new Error('put: The SHA-256 checksum you specified did not match what we received. (10037)'), { code: 10037 });
    }
    if (opts.onlyIf?.get('if-none-match') === '*' && this.objects.has(key)) return null;
    this.objects.set(key, { bytes, meta: opts.customMetadata ?? {} });
    return { key };
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
}

/** The spent objects on node:sqlite, one database per object name, as the Durable Objects keep them. */
function memorySpent() {
  const objects = new Map<string, SpentSql>();
  const alarms = new Map<string, number>();
  const of = (name: string) => {
    let sql = objects.get(name);
    if (!sql) {
      sql = sqlite();
      migrateSpent(sql);
      objects.set(name, sql);
    }
    return sql;
  };
  return {
    objects,
    alarms,
    getByName(name: string) {
      return {
        async spend(key: string, dieAt: number) {
          if (!alarms.has(name)) alarms.set(name, dieAt);
          return spend(of(name), key);
        },
        async unspend(key: string) {
          unspend(of(name), key);
        },
      };
    },
  };
}

function harness(opts: { now?: number | (() => number); keys?: () => Promise<unknown> } = {}) {
  const bucket = new MemoryBucket();
  const spent = memorySpent();
  let keyFetches = 0;
  const gate = createGate({
    now: () => (typeof opts.now === 'function' ? opts.now() : (opts.now ?? AT)),
    fetchKeys: () => {
      keyFetches++;
      return opts.keys ? opts.keys() : Promise.resolve(planeKeys);
    },
  });
  const env = { ATTACHMENTS: bucket, SPENT: spent, PLANE: {} } as unknown as Env;
  const call = (method: string, path: string, headers: Record<string, string>, body?: Uint8Array) =>
    gate.fetch(new Request(`https://gate.test${path}`, { method, headers: { 'cf-connecting-ip': '198.51.100.4', ...headers }, body }), env);
  const upload = async (token: Uint8Array | null, bytes: Uint8Array, digest?: string, extra: Record<string, string> = {}) =>
    call(
      'PUT',
      '/upload',
      {
        ...(token ? { authorization: `PrivateToken token=${b64url(token)}` } : {}),
        'x-cofferdam-sha256': digest ?? (await sha256Hex(bytes)),
        'content-length': String(bytes.length),
        ...extra,
      },
      bytes,
    );
  return { bucket, spent, call, upload, keyFetches: () => keyFetches };
}

const blob = (c: number) => fill(ATTACHMENT_CLASSES[c]!);

function fill(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  return out;
}

describe('the attachments gate', () => {
  it('writes a class-sized ciphertext under its digest for a fresh token, and serves it back by digest', async () => {
    const t = harness();
    const bytes = blob(0);
    const res = await t.upload(await mint(0), bytes);
    expect(res.status).toBe(201);
    const { deleteToken } = (await res.json()) as { deleteToken: string };
    expect(deleteToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const digest = await sha256Hex(bytes);
    expect(t.bucket.objects.get(digest)!.meta.dh).toBe(await sha256Hex(Buffer.from(deleteToken, 'base64url')));
    // The spent object is the token's epoch's, emptied a day after the epoch ends.
    const [[name, dieAt]] = [...t.spent.alarms] as [[string, number]];
    expect(name).toMatch(/^epoch:1:[0-9a-f]$/);
    expect(dieAt).toBe(epochNotAfter(1));
    const got = await t.call('GET', '/fetch', { 'x-cofferdam-sha256': digest });
    expect(got.status).toBe(200);
    expect(got.headers.get('cache-control')).toBe('no-store');
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
  }, 60_000);

  it('spends a token once', async () => {
    const t = harness();
    const token = await mint(0);
    expect((await t.upload(token, blob(0))).status).toBe(201);
    const again = await t.upload(token, blob(0));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'token_spent' });
  }, 60_000);

  it('takes only a body of exactly the token class, and keeps the token when it refuses the size', async () => {
    const t = harness();
    const token = await mint(1);
    const short = await t.upload(token, fill(ATTACHMENT_CLASSES[1]! - 1));
    expect(short.status).toBe(400);
    expect(await short.json()).toMatchObject({ error: 'wrong_size', bytes: ATTACHMENT_CLASSES[1] });
    expect((await t.upload(token, fill(ATTACHMENT_CLASSES[0]!))).status).toBe(400);
    expect((await t.upload(token, blob(1))).status).toBe(201);
  }, 60_000);

  it('gives the token back when R2 refuses the checksum, and keeps it spent on any other store error', async () => {
    const t = harness();
    const token = await mint(0);
    const bytes = blob(0);
    const wrong = await t.upload(token, bytes, '0'.repeat(64));
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: 'checksum_mismatch' });
    expect((await t.upload(token, bytes)).status).toBe(201);
    // A store error with nothing to show: the write may still land, so the token is not given back.
    const other = await mint(0);
    t.bucket.failPut = true;
    expect((await t.upload(other, blob(0))).status).toBe(503);
    t.bucket.failPut = false;
    expect(await (await t.upload(other, blob(0))).json()).toMatchObject({ error: 'token_spent' });
  }, 60_000);

  it('keeps the token spent and answers the delete token when R2 stored the bytes before its error', async () => {
    const t = harness();
    const token = await mint(0);
    const bytes = blob(0);
    t.bucket.failAfterStore = true;
    const res = await t.upload(token, bytes);
    expect(res.status).toBe(201);
    const { deleteToken } = (await res.json()) as { deleteToken: string };
    expect(t.bucket.objects.get(await sha256Hex(bytes))!.meta.dh).toBe(await sha256Hex(Buffer.from(deleteToken, 'base64url')));
    t.bucket.failAfterStore = false;
    expect(await (await t.upload(token, blob(0))).json()).toMatchObject({ error: 'token_spent' });
  }, 60_000);

  it('answers exists for a digest already stored, keeping both the token and the first object', async () => {
    const t = harness();
    const bytes = blob(0);
    const first = (await (await t.upload(await mint(0), bytes)).json()) as { deleteToken: string };
    const token = await mint(0);
    const res = await t.upload(token, bytes);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'exists' });
    expect(t.bucket.objects.get(await sha256Hex(bytes))!.meta.dh).toBe(await sha256Hex(Buffer.from(first.deleteToken, 'base64url')));
    expect((await t.upload(token, blob(0))).status).toBe(201);
  }, 60_000);

  it('refuses a token under another challenge, a forged one, one of a dead epoch, and none at all', async () => {
    const t = harness();
    const other = await t.upload(await mint(0, { issuerName: 'someone.else.example' }), blob(0));
    expect(await other.json()).toMatchObject({ error: 'token_challenge' });

    const forged = await mint(0);
    forged[TOKEN_BYTES - 1] = forged[TOKEN_BYTES - 1]! ^ 1;
    const bad = await t.upload(forged, blob(0));
    expect(bad.status).toBe(401);
    expect(await bad.json()).toMatchObject({ error: 'token_invalid' });

    expect(await (await t.upload(new Uint8Array(40), blob(0))).json()).toMatchObject({ error: 'token_malformed' });
    expect(await (await t.upload(null, blob(0))).json()).toMatchObject({ error: 'token_missing' });

    // Past the epoch's end, its tokens are dead whatever the plane still serves.
    const late = harness({ now: epochNotAfter(1) });
    const dead = await late.upload(await mint(0), blob(0));
    expect(await dead.json()).toMatchObject({ error: 'token_key' });
    // A key the plane never served.
    // (A wrap secret of its own: the issuer cache is keyed by epoch and secret.)
    const otherWrap = Buffer.alloc(32, 4).toString('base64');
    const stranger = await loadEpochIssuers(memoryIssuerKeys(otherWrap), otherWrap, 1, { allowJsSigning: true });
    expect(await (await t.upload(await mint(0, { keys: stranger }), blob(0))).json()).toMatchObject({ error: 'token_key' });
  }, 180_000);

  it('removes an object only with its uploader delete token', async () => {
    const t = harness();
    const bytes = blob(0);
    const digest = await sha256Hex(bytes);
    const { deleteToken } = (await (await t.upload(await mint(0), bytes)).json()) as { deleteToken: string };
    const wrong = await t.call('POST', '/delete', { 'x-cofferdam-sha256': digest, 'x-cofferdam-delete': b64url(fill(32)) });
    expect(wrong.status).toBe(403);
    expect(t.bucket.objects.has(digest)).toBe(true);
    expect((await t.call('POST', '/delete', { 'x-cofferdam-sha256': digest, 'x-cofferdam-delete': deleteToken })).status).toBe(200);
    expect(t.bucket.objects.has(digest)).toBe(false);
    expect((await t.call('GET', '/fetch', { 'x-cofferdam-sha256': digest })).status).toBe(404);
    expect((await t.call('POST', '/delete', { 'x-cofferdam-sha256': digest, 'x-cofferdam-delete': deleteToken })).status).toBe(404);
  }, 60_000);

  it('serves fixed paths only, the digest in a header', async () => {
    const t = harness();
    expect((await t.call('GET', '/fetch', {})).status).toBe(400);
    expect((await t.call('GET', '/fetch', { 'x-cofferdam-sha256': 'ab' })).status).toBe(400);
    expect((await t.call('GET', `/fetch/${'a'.repeat(64)}`, {})).status).toBe(404);
    expect((await t.call('POST', '/upload', {})).status).toBe(405);
    expect((await t.call('HEAD', '/fetch', {})).status).toBe(405);
  });

  it('answers 503, never token_key, for a key it lacks while the plane cannot be read', async () => {
    let clock = AT;
    let fail = false;
    const t = harness({ now: () => clock, keys: () => (fail ? Promise.reject(new Error('plane down')) : Promise.resolve(planeKeys)) });
    expect((await t.upload(await mint(0), blob(0))).status).toBe(201);
    const otherWrap = Buffer.alloc(32, 6).toString('base64');
    const fresh = await loadEpochIssuers(memoryIssuerKeys(otherWrap), otherWrap, 1, { allowJsSigning: true });
    // Within the minute of the last read, an unknown key is unknown.
    expect(await (await t.upload(await mint(0, { keys: fresh }), blob(0))).json()).toMatchObject({ error: 'token_key' });
    fail = true;
    clock += 2 * 60_000;
    const res = await t.upload(await mint(0, { keys: fresh }), blob(0));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'keys_unavailable' });
    // Keys it holds still check tokens while the plane is down.
    expect((await t.upload(await mint(0), blob(0))).status).toBe(201);
  }, 180_000);

  it('refuses an upload while the keys cannot be read, and serves downloads all the same', async () => {
    const t = harness({ keys: () => Promise.reject(new Error('plane down')) });
    const res = await t.upload(await mint(0), blob(0));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'keys_unavailable' });
    expect((await t.call('GET', '/fetch', { 'x-cofferdam-sha256': 'a'.repeat(64) })).status).toBe(404);
  }, 60_000);

  it('logs nothing, and its source has no console call', async () => {
    const calls: unknown[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a) => void calls.push(a));
    const t = harness();
    const bytes = blob(0);
    await t.upload(await mint(0), bytes);
    await t.upload(await mint(0, { issuerName: 'x.example' }), bytes);
    await t.call('GET', '/fetch', { 'x-cofferdam-sha256': await sha256Hex(bytes) });
    expect(calls).toEqual([]);
    const dir = join(__dirname, '../../xmtp/attachments-gate/src');
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), 'utf8')).not.toMatch(/\bconsole\./);
  }, 60_000);
});

describe('the keys the gate trusts', () => {
  it('reads the plane answer into class keys whose ids it computes itself', async () => {
    const keys = await readKeys(planeKeys);
    expect(keys.size).toBe(ATTACHMENT_CLASSES.length);
    for (const i of issuers) expect(keys.get(hex(i.tokenKeyId))).toMatchObject({ epoch: 1, class: i.class, bytes: ATTACHMENT_CLASSES[i.class] });
  });

  it('reaches the plane keys through its entrypoint even while the public route refuses everyone', async () => {
    const routes = planeRoutes(AT);
    const env = { ATTACHMENT_IP_RL: refusing, ATTACHMENT_GLOBAL_RL: refusing } as never;
    const app = new Hono();
    app.route('/v1/messages/attachments', routes);
    const pub = await app.request('https://cofferdam.xyz/v1/messages/attachments/keys', { headers: { 'cf-connecting-ip': '203.0.113.9' } }, env, ctx);
    expect(pub.status).toBe(429);
    expect((await readKeys(await gateKeys(routes, env, ctx))).size).toBe(ATTACHMENT_CLASSES.length);
  });

  it('refuses an answer whose classes or dates are not the gate own', async () => {
    const body = JSON.parse(JSON.stringify(planeKeys)) as { epochs: { notAfter: string; classes: { bytes: number }[] }[] };
    const bytes = structuredClone(body);
    bytes.epochs[0]!.classes[2]!.bytes = 1;
    await expect(readKeys(bytes)).rejects.toThrow(/class 2/);
    const dates = structuredClone(body);
    dates.epochs[0]!.notAfter = new Date(epochNotAfter(1) + DAY).toISOString();
    await expect(readKeys(dates)).rejects.toThrow(/notAfter/);
    await expect(readKeys({ ok: true, tokenType: 1, epochs: [] })).rejects.toThrow();
  });

  it('asks the plane again for a key it lacks at most once a minute, and keeps old keys when the plane is down', async () => {
    let n = 0;
    let fail = false;
    const cache = new KeyCache(() => {
      n++;
      return fail ? Promise.reject(new Error('down')) : Promise.resolve(planeKeys);
    });
    const known = hex(issuers[0]!.tokenKeyId);
    expect(await cache.lookup(known, 0)).not.toBeNull();
    expect(await cache.lookup('ff'.repeat(32), 1_000)).toBeNull();
    expect(n).toBe(1);
    expect(await cache.lookup('ff'.repeat(32), 61_000)).toBeNull();
    expect(n).toBe(2);
    fail = true;
    const later = 61_000 + 11 * 60_000;
    expect(await cache.lookup(known, later)).not.toBeNull();
    expect(n).toBe(3);
    // A failing plane is asked once a minute, however many requests come: stale keys stay in use, a miss is a 503.
    for (let i = 1; i <= 20; i++) expect(await cache.lookup(known, later + i * 1000)).not.toBeNull();
    await expect(cache.lookup('ee'.repeat(32), later + 30_000)).rejects.toBeInstanceOf(KeysError);
    expect(n).toBe(3);
    await expect(cache.lookup('ee'.repeat(32), later + 61_000)).rejects.toThrow();
    expect(n).toBe(4);
  });

  it('with no keys at all, fails fast and tries again after a few seconds', async () => {
    let n = 0;
    const cache = new KeyCache(() => {
      n++;
      return Promise.reject(new Error('down'));
    });
    await expect(cache.lookup('aa', 0)).rejects.toThrow();
    await expect(cache.lookup('aa', 1_000)).rejects.toBeInstanceOf(KeysError);
    expect(n).toBe(1);
    await expect(cache.lookup('aa', 6_000)).rejects.toThrow();
    expect(n).toBe(2);
  });
});

describe('the spent table', () => {
  it('spends a key once and takes it back', () => {
    const sql = sqlite();
    migrateSpent(sql);
    expect(spend(sql, 'a')).toBe(true);
    expect(spend(sql, 'a')).toBe(false);
    unspend(sql, 'a');
    expect(spend(sql, 'a')).toBe(true);
  });
});
