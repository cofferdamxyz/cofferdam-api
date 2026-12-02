// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The class keys the gate checks tokens against: the plane's public `GET /v1/messages/attachments/keys`, read over the
 * service binding and checked against the gate's own table before any is trusted (each epoch's dates from
 * `classes.ts`, each class's bytes, a 2048-bit RSA-PSS key whose token key id the gate computes itself). A key is
 * used only while its epoch is live; the next epoch's keys, served three days early, wait for their start.
 */

import { convertRSASSAPSSToEnc } from '@cloudflare/privacypass-ts/lib/src/pub_verif_token.js';

import { ATTACHMENT_CLASSES, epochNotAfter, epochNotBefore } from '../../../src/services/attachments/classes.js';

export interface GateKey {
  epoch: number;
  class: number;
  bytes: number;
  notBefore: number;
  notAfter: number;
  /** SHA-256 of the key as a token names it (RSASSA-PSS SubjectPublicKeyInfo), hex. */
  keyId: string;
  publicKey: CryptoKey;
}

export class KeysError extends Error {
  override readonly name = 'KeysError';
}

export function fromB64url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new KeysError('not base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256(bytes: Uint8Array | string): Promise<Uint8Array> {
  const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

const RSA_PSS = { name: 'RSA-PSS', hash: 'SHA-384' } as const;

/** Reads the plane's answer into keys by token key id; throws on anything the gate's own table does not hold. */
export async function readKeys(body: unknown): Promise<Map<string, GateKey>> {
  const b = body as { ok?: unknown; tokenType?: unknown; epochs?: unknown };
  if (b?.ok !== true || b.tokenType !== 2 || !Array.isArray(b.epochs)) throw new KeysError('not a keys answer');
  const out = new Map<string, GateKey>();
  for (const raw of b.epochs as unknown[]) {
    const e = raw as { epoch?: unknown; notBefore?: unknown; notAfter?: unknown; classes?: unknown };
    if (typeof e?.epoch !== 'number' || !Number.isInteger(e.epoch) || e.epoch < 0) throw new KeysError('bad epoch');
    const notBefore = epochNotBefore(e.epoch);
    const notAfter = epochNotAfter(e.epoch);
    if (typeof e.notBefore !== 'string' || Date.parse(e.notBefore) !== notBefore) throw new KeysError(`epoch ${e.epoch}: notBefore`);
    if (typeof e.notAfter !== 'string' || Date.parse(e.notAfter) !== notAfter) throw new KeysError(`epoch ${e.epoch}: notAfter`);
    if (!Array.isArray(e.classes) || e.classes.length !== ATTACHMENT_CLASSES.length) throw new KeysError(`epoch ${e.epoch}: classes`);
    for (const [i, rawClass] of (e.classes as unknown[]).entries()) {
      const c = rawClass as { class?: unknown; bytes?: unknown; publicKey?: unknown };
      if (c?.class !== i || c.bytes !== ATTACHMENT_CLASSES[i]) throw new KeysError(`epoch ${e.epoch}: class ${i}`);
      if (typeof c.publicKey !== 'string') throw new KeysError(`epoch ${e.epoch}: class ${i} key`);
      const spki = fromB64url(c.publicKey);
      let publicKey: CryptoKey;
      try {
        publicKey = await crypto.subtle.importKey('spki', convertRSASSAPSSToEnc(spki), RSA_PSS, false, ['verify']);
      } catch {
        throw new KeysError(`epoch ${e.epoch}: class ${i} key does not import`);
      }
      if ((publicKey.algorithm as { modulusLength?: number }).modulusLength !== 2048) throw new KeysError(`epoch ${e.epoch}: class ${i} size`);
      const keyId = toHex(await sha256(spki));
      out.set(keyId, { epoch: e.epoch, class: i, bytes: ATTACHMENT_CLASSES[i]!, notBefore, notAfter, keyId, publicKey });
    }
  }
  return out;
}

/**
 * How long an isolate trusts the keys it read; how soon it asks the plane again after any attempt, for a key it lacks or
 * for stale keys (attempts, not successes, are paced, so a failing plane is not asked on every request); and how soon an
 * isolate with no keys at all tries again after a failure.
 */
export const KEYS_TTL_MS = 10 * 60 * 1000;
export const KEYS_MISS_RETRY_MS = 60 * 1000;
export const KEYS_EMPTY_RETRY_MS = 5 * 1000;

/**
 * The keys of one isolate. A token naming a key the isolate lacks asks the plane again at most once a minute; within
 * the minute it reads as unknown (`null`). While the last read failed, a key the isolate lacks throws, as does an
 * isolate with no keys, so the gate answers 503 and the phone keeps its token; stale keys stay in use meanwhile.
 */
export class KeyCache {
  private keys: Map<string, GateKey> | null = null;
  private readAt = -Infinity;
  private triedAt = -Infinity;
  /** Whether the last attempt failed: until one succeeds, a key the isolate lacks is a 503, never unknown. */
  private failed = false;
  private loading: Promise<Map<string, GateKey>> | null = null;

  constructor(private readonly fetchKeys: () => Promise<unknown>) {}

  private load(now: number): Promise<Map<string, GateKey>> {
    if (!this.loading) {
      this.triedAt = now;
      this.loading = (async () => {
        try {
          const keys = await readKeys(await this.fetchKeys());
          this.keys = keys;
          this.readAt = now;
          this.failed = false;
          return keys;
        } catch (err) {
          this.failed = true;
          throw err;
        } finally {
          this.loading = null;
        }
      })();
    }
    return this.loading;
  }

  /** The key a token names; null when the plane does not serve it. Throws when the keys cannot be read (above). */
  async lookup(keyId: string, now: number): Promise<GateKey | null> {
    if (this.loading) await this.loading.catch(() => undefined);
    if (!this.keys) {
      if (now - this.triedAt < KEYS_EMPTY_RETRY_MS) throw new KeysError('no keys yet');
      await this.load(now);
    } else if (now - this.readAt >= KEYS_TTL_MS && now - this.triedAt >= KEYS_MISS_RETRY_MS) {
      await this.load(now).catch(() => undefined);
    }
    const hit = this.keys!.get(keyId);
    if (hit) return hit;
    if (now - this.triedAt < KEYS_MISS_RETRY_MS) {
      if (this.failed) throw new KeysError('keys unavailable');
      return null;
    }
    return (await this.load(now)).get(keyId) ?? null;
  }
}
