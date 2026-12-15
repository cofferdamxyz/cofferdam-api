// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's name, instruction, place (locale and zone) and results sealed at rest (workspace decision 0133 rule 6 (a)
 * and question 2's recommendation: a routine's instruction and its last result are the one thing a person asks the
 * plane to keep, sealed to the account).
 *
 * AES-256-GCM under a key derived from the secret `AGENT_KEY` with HKDF-SHA-256, a fresh 96-bit IV per seal, and the
 * agent's own name on the Durable Object (`<root>:<id>`) plus the field as additional data, so a blob copied to
 * another agent or field does not open. Unset, shorter than 32 characters or a malformed key ring, there is no key and
 * the routes answer `503 agent_key_unprovisioned`.
 *
 * Key ids, so the secret can rotate (the agents review of 2026-12-14, risk 10; every key rotates at launch):
 *  - A blob is `v2.<kid>.<base64url(iv | ciphertext)>`, `kid` a whole number from 1 to 999. A `v1.` blob, written
 *    before key ids, has no id and is read as key 1.
 *  - `AGENT_KEY` is either one secret, which is key 1, or a key ring `<kid>=<secret>,<kid>=<secret>,…`, every secret
 *    32 characters or more; the first entry is the one that seals, every entry opens. To rotate: put the new key
 *    first and keep the old one after it (`2=<new>,1=<old>`); a blob is sealed under the new key the next time its
 *    field is written, and the old entry may go once no blob names it.
 */

export const AGENT_KEY_MIN_CHARS = 32;
const PREFIX_V1 = 'v1.';
const PREFIX_V2 = 'v2.';
const INFO = 'cofferdam-agents-at-rest-v1';

const enc = new TextEncoder();
const dec = new TextDecoder();

function toB64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

const keys = new Map<string, Promise<CryptoKey>>();

function derive(secret: string): Promise<CryptoKey> {
  let key = keys.get(secret);
  if (!key) {
    key = (async () => {
      const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode(INFO) },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    })();
    keys.set(secret, key);
  }
  return key;
}

/** The keys that open blobs, by id, and the one that seals. */
export interface AgentKeyring {
  current: number;
  keys: ReadonlyMap<number, CryptoKey>;
}

/** A bare key is a ring of one, key 1 (the tests and older callers pass one). */
export type SealKey = CryptoKey | AgentKeyring;

const RING_ENTRY = /^([1-9][0-9]{0,2})=(.+)$/s;
/** A part shaped like a ring entry, whatever its id or length: `<digits>=…`. */
const RING_LIKE = /^\s*[0-9]+\s*=/;

/**
 * The secret's entries: a ring `<kid>=<secret>,…` when every part reads as one, else the whole secret as key 1.
 *
 * A secret with any part shaped like a ring entry (`<digits>=…`) is read as a ring and nothing else: one bad entry (a
 * short secret, an id of 0 or past 999, a repeated id, an empty part from a stray comma) refuses the whole secret, so
 * the routes answer `503 agent_key_unprovisioned`. It is never read as one long secret named key 1: that key would
 * seal new blobs under a guess and fail to open every blob sealed under the real key 1. A passphrase with a comma and
 * no `<digits>=` part is still one secret.
 */
export function parseAgentSecret(secret: string | undefined): { kid: number; secret: string }[] | null {
  if (!secret) return null;
  const parts = secret.split(',');
  const ring = parts.map((p) => RING_ENTRY.exec(p.trim()));
  const ringLike = parts.some((p) => RING_LIKE.test(p));
  const valid = ring.every((m) => (m?.[2]?.length ?? 0) >= AGENT_KEY_MIN_CHARS);
  if (ringLike && !valid) return null;
  if (valid) {
    const out: { kid: number; secret: string }[] = [];
    for (const m of ring) {
      const kid = Number(m?.[1]);
      if (out.some((e) => e.kid === kid)) return null;
      out.push({ kid, secret: m?.[2] ?? '' });
    }
    return out;
  }
  return secret.length >= AGENT_KEY_MIN_CHARS ? [{ kid: 1, secret }] : null;
}

/** The key ring from the secret, or null when it is unset, too short or a malformed ring (never a guessed key 1). */
export function agentKeyring(secret: string | undefined): Promise<AgentKeyring> | null {
  const entries = parseAgentSecret(secret);
  if (!entries) return null;
  return (async () => {
    const map = new Map<number, CryptoKey>();
    for (const e of entries) map.set(e.kid, await derive(e.secret));
    return { current: entries[0]!.kid, keys: map };
  })();
}

/**
 * The ring's first key, or null when the secret gives none: the routes' provisioned check. Seal and open through
 * `agentKeyring`: a bare key counts as key 1, so it names the right id only for a one-key secret.
 */
export function agentKey(secret: string | undefined): Promise<CryptoKey> | null {
  const entries = parseAgentSecret(secret);
  return entries ? derive(entries[0]!.secret) : null;
}

function ringOf(key: SealKey): AgentKeyring {
  return 'current' in key && 'keys' in key ? key : { current: 1, keys: new Map([[1, key]]) };
}

/** The additional data that binds a blob to its agent and field. */
export const sealContext = (agentName: string, field: 'name' | 'instruction' | 'place' | 'result' | 'paid' | 'task') => `${agentName}|${field}`;

export async function seal(key: SealKey, plaintext: string, context: string): Promise<string> {
  const ring = ringOf(key);
  const k = ring.keys.get(ring.current);
  if (!k) throw new Error('the key ring has no sealing key');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(context) }, k, enc.encode(plaintext)),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return `${PREFIX_V2}${ring.current}.${toB64Url(out)}`;
}

/** The key id a blob names (`v1.` blobs are key 1), or null when it is not a blob. */
export function sealedKeyId(sealed: string): number | null {
  if (sealed.startsWith(PREFIX_V1)) return 1;
  if (!sealed.startsWith(PREFIX_V2)) return null;
  const m = /^([1-9][0-9]{0,2})\./.exec(sealed.slice(PREFIX_V2.length));
  return m ? Number(m[1]) : null;
}

/** The plaintext, or null when the blob is malformed, under a key the ring lacks, or bound to another agent or field. */
export async function open(key: SealKey, sealed: string, context: string): Promise<string | null> {
  const kid = sealedKeyId(sealed);
  if (kid == null) return null;
  const k = ringOf(key).keys.get(kid);
  if (!k) return null;
  const body = sealed.startsWith(PREFIX_V1) ? sealed.slice(PREFIX_V1.length) : sealed.slice(PREFIX_V2.length + String(kid).length + 1);
  const bytes = fromB64Url(body);
  if (!bytes || bytes.length < 12 + 16) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: enc.encode(context) },
      k,
      bytes.slice(12),
    );
    return dec.decode(pt);
  } catch {
    return null;
  }
}
