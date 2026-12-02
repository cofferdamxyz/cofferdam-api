// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * cofferdam-attachments-gate: the only way into and out of the XMTP attachments bucket (workspace decision 0093, rule
 * 4; the founder's rulings of 2026-11-23 and 2026-12-02). A phone pads and encrypts an attachment to a size class,
 * spends one blind token of that class here, and the gate writes the ciphertext under its SHA-256. It never sees an
 * account: the token was signed blind by the plane, which never saw it, and the gate checks it against a live epoch's
 * public class key alone. Fixed paths, the object's digest in a header, so no request line names an object.
 *
 *   PUT  /upload   Authorization: PrivateToken token=<base64url>
 *                  X-Cofferdam-SHA256: <hex SHA-256 of the body>
 *                  Content-Length: exactly the token's class bytes
 *                  → 201 { ok, deleteToken }    the sender's, to remove the object (Delete for everyone)
 *   GET  /fetch    X-Cofferdam-SHA256: <hex>     → 200 the ciphertext
 *   POST /delete   X-Cofferdam-SHA256: <hex>, X-Cofferdam-Delete: <deleteToken>   → 200 { ok }
 *
 * An upload runs, in order: the per-IP ceiling and the global brake, the bindings, the digest's form, the token (its
 * shape, the issuer's challenge, a key of a live epoch, the signature), the length against the class, an object
 * already there (`409 exists`, the token kept), the token spent once in its epoch's `SpentTokensDO`, then a
 * create-only write that R2 checks against the digest. A refused checksum, or another uploader's object, gives the token
 * back; any other store error keeps it spent. A phone treats `401 token_key` as retry-later while its own read of the
 * plane's keys still lists the token's key (a re-key reaches the gate within a minute). The object
 * keeps SHA-256 of a random delete token, so only the uploader can remove it before R2's 30-day lifecycle does. The
 * class keys come from the plane's `AttachmentKeysEntrypoint` over the service binding, never the public route.
 *
 * It stores nothing else and logs nothing (no console call, observability and Logpush off). What it learns per request
 * (an IP, which the limiters hold in memory only, a token, a digest, a time) dies with the request.
 */

import { KeyCache, KeysError, sha256, toHex, type GateKey } from './keys.js';
import type { SpentTokensDO } from './spentDO.js';
import { checkToken, readAuthorization } from './token.js';

export { SpentTokensDO } from './spentDO.js';

export interface Env {
  /** R2 `cofferdam-xmtp-attachments`. */
  ATTACHMENTS?: R2Bucket;
  /** `SpentTokensDO`, one object per key epoch. */
  SPENT?: DurableObjectNamespace<SpentTokensDO>;
  /** The plane's `AttachmentKeysEntrypoint`: the public class keys, over this binding only. */
  PLANE?: { keys(): Promise<unknown> };
  /**
   * Every request per caller, per Cloudflare location. Keyed by an unsalted hash of the connecting IP, which anyone
   * could reverse by trying addresses: it keeps the raw IP out of the key's text, nothing more, and the limiter holds
   * it in memory only.
   */
  GATE_IP_RL?: RateLimit;
  /** Every request across callers, per Cloudflare location. */
  GATE_GLOBAL_RL?: RateLimit;
}

export interface GateDeps {
  now(): number;
  /** The plane's keys answer, parsed JSON. */
  fetchKeys(env: Env): Promise<unknown>;
}

export const defaultGateDeps: GateDeps = {
  now: () => Date.now(),
  async fetchKeys(env) {
    if (!env.PLANE) throw new KeysError('PLANE is not bound');
    return env.PLANE.keys();
  },
};

const DIGEST = /^[0-9a-f]{64}$/;
const DELETE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** R2's error code for a checksum that does not match the bytes (`BadDigest`), as `src/services/vault/store.ts` reads it. */
const R2_BAD_DIGEST = 10037;

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

function isChecksumMismatch(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  return code === R2_BAD_DIGEST || (typeof message === 'string' && message.endsWith(`(${R2_BAD_DIGEST})`));
}

function b64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Equal hex strings in time independent of where they differ. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    return !(await rl.limit({ key })).success;
  } catch {
    // A limiter that does not answer never becomes the outage; the tokens bound the uploads.
    return false;
  }
}

export function createGate(deps: GateDeps = defaultGateDeps) {
  // Per isolate: the keys the gate checks tokens against.
  let cache: KeyCache | null = null;
  const keysOf = (env: Env) => (cache ??= new KeyCache(() => deps.fetchKeys(env)));

  async function limited(request: Request, env: Env): Promise<Response | null> {
    const ip = request.headers.get('cf-connecting-ip') ?? '';
    const ipKey = `gate-ip:${toHex(await sha256(`cofferdam-attachments-gate-ip:${ip}`)).slice(0, 32)}`;
    if (await overLimit(env.GATE_IP_RL, ipKey)) return json(429, { ok: false, error: 'busy' });
    if (await overLimit(env.GATE_GLOBAL_RL, 'gate')) return json(429, { ok: false, error: 'busy' });
    return null;
  }

  function digestOf(request: Request): string | null {
    const d = (request.headers.get('x-cofferdam-sha256') ?? '').trim().toLowerCase();
    return DIGEST.test(d) ? d : null;
  }

  async function upload(request: Request, env: Env, bucket: R2Bucket, spent: DurableObjectNamespace<SpentTokensDO>): Promise<Response> {
    const digest = digestOf(request);
    if (!digest) return json(400, { ok: false, error: 'bad_digest' });
    const tokenBytes = readAuthorization(request.headers.get('authorization'));
    if (!tokenBytes) return json(401, { ok: false, error: 'token_missing' });
    const now = deps.now();
    const keys = keysOf(env);
    let check: Awaited<ReturnType<typeof checkToken>>;
    try {
      check = await checkToken(tokenBytes, (id) => keys.lookup(id, now), now);
    } catch {
      return json(503, { ok: false, error: 'keys_unavailable' });
    }
    if (!check.ok) return json(401, { ok: false, error: check.error });
    const key: GateKey = check.key;
    const length = request.headers.get('content-length');
    if (length === null || !/^\d+$/.test(length)) return json(411, { ok: false, error: 'length_required' });
    if (Number(length) !== key.bytes) return json(400, { ok: false, error: 'wrong_size', bytes: key.bytes });
    if (!request.body) return json(400, { ok: false, error: 'wrong_size', bytes: key.bytes });

    try {
      if (await bucket.head(digest)) return json(409, { ok: false, error: 'exists' });
    } catch {
      return json(503, { ok: false, error: 'store_unavailable' });
    }

    const epoch = spent.getByName(`epoch:${key.epoch}:${check.spentKey[0]}`);
    let fresh: boolean;
    try {
      fresh = await epoch.spend(check.spentKey, key.notAfter);
    } catch {
      return json(503, { ok: false, error: 'spent_store_unavailable' });
    }
    if (!fresh) return json(409, { ok: false, error: 'token_spent' });
    const giveBack = async () => {
      try {
        await epoch.unspend(check.spentKey);
      } catch {
        // The token stays spent: decision 0093, question 7, gives none back in the first build anyway.
      }
    };

    const deleteToken = crypto.getRandomValues(new Uint8Array(32));
    const dh = toHex(await sha256(deleteToken));
    let written: R2Object | null;
    try {
      written = await bucket.put(digest, request.body, {
        sha256: digest,
        // Create-only: the first object under a digest stays, with its uploader's delete token.
        onlyIf: new Headers({ 'if-none-match': '*' }),
        customMetadata: { dh },
        httpMetadata: { contentType: 'application/octet-stream' },
      });
    } catch (err) {
      if (isChecksumMismatch(err)) {
        await giveBack();
        return json(400, { ok: false, error: 'checksum_mismatch' });
      }
      // R2 may have stored the bytes before the error reached us, or may still be storing them: the object is ours if
      // it carries this request's delete hash. Only another uploader's object, which create-only means ours never
      // replaced, gives the token back; absent or unreadable, the token stays spent (decision 0093, question 7: no
      // refunds), since a write still landing would otherwise leave the token reusable and the object undeletable.
      try {
        const head = await bucket.head(digest);
        if (head?.customMetadata?.dh === dh) return json(201, { ok: true, deleteToken: b64url(deleteToken) });
        if (head) {
          await giveBack();
          return json(409, { ok: false, error: 'exists' });
        }
      } catch {
        // Cannot tell: the token stays spent.
      }
      return json(503, { ok: false, error: 'store_unavailable' });
    }
    if (!written) {
      await giveBack();
      return json(409, { ok: false, error: 'exists' });
    }
    return json(201, { ok: true, deleteToken: b64url(deleteToken) });
  }

  async function fetchObject(request: Request, bucket: R2Bucket): Promise<Response> {
    const digest = digestOf(request);
    if (!digest) return json(400, { ok: false, error: 'bad_digest' });
    let object: R2ObjectBody | null;
    try {
      object = await bucket.get(digest);
    } catch {
      return json(503, { ok: false, error: 'store_unavailable' });
    }
    if (!object) return json(404, { ok: false, error: 'not_found' });
    return new Response(object.body, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(object.size), 'cache-control': 'no-store' },
    });
  }

  async function remove(request: Request, bucket: R2Bucket): Promise<Response> {
    const digest = digestOf(request);
    if (!digest) return json(400, { ok: false, error: 'bad_digest' });
    const token = (request.headers.get('x-cofferdam-delete') ?? '').trim();
    if (!DELETE_TOKEN.test(token)) return json(401, { ok: false, error: 'delete_token_missing' });
    // R2's delete takes no condition: between this read and the delete, the object could be deleted and the same
    // ciphertext uploaded again by another holder (a recipient), whose object this token would then remove.
    try {
      const head = await bucket.head(digest);
      if (!head) return json(404, { ok: false, error: 'not_found' });
      const bin = atob(token.replace(/-/g, '+').replace(/_/g, '/') + '=');
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      if (!sameHex(toHex(await sha256(bytes)), head.customMetadata?.dh ?? '')) return json(403, { ok: false, error: 'delete_refused' });
      await bucket.delete(digest);
    } catch {
      return json(503, { ok: false, error: 'store_unavailable' });
    }
    return json(200, { ok: true });
  }

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const { pathname } = new URL(request.url);
      const route = `${request.method} ${pathname}`;
      if (route !== 'PUT /upload' && route !== 'GET /fetch' && route !== 'POST /delete') {
        const known = pathname === '/upload' || pathname === '/fetch' || pathname === '/delete';
        return json(known ? 405 : 404, { ok: false, error: known ? 'method_not_allowed' : 'not_found' });
      }
      const refused = await limited(request, env);
      if (refused) return refused;
      const bucket = env.ATTACHMENTS;
      if (!bucket) return json(503, { ok: false, error: 'gate_unprovisioned' });
      if (route === 'GET /fetch') return fetchObject(request, bucket);
      if (route === 'POST /delete') return remove(request, bucket);
      if (!env.SPENT || !env.PLANE) return json(503, { ok: false, error: 'gate_unprovisioned' });
      return upload(request, env, bucket, env.SPENT);
    },
  };
}

const gate = createGate();

export default {
  fetch: (request: Request, env: Env) => gate.fetch(request, env),
} satisfies ExportedHandler<Env>;
