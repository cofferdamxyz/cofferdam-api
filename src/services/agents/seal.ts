// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's name, instruction and results sealed at rest (workspace decision 0133 rule 6 (a) and question 2's
 * recommendation: a routine's instruction and its last result are the one thing a person asks the plane to keep,
 * sealed to the account).
 *
 * AES-256-GCM under a key derived from the secret `AGENT_KEY` with HKDF-SHA-256, a fresh 96-bit IV per seal, and the
 * agent's own name on the Durable Object (`<root>:<id>`) plus the field as additional data, so a blob copied to
 * another agent or field does not open. Unset or shorter than 32 characters, there is no key and the routes answer
 * `503 agent_key_unprovisioned`. Rotating the secret makes every stored agent unreadable (their runs answer
 * `unreadable`), so it is set once.
 */

export const AGENT_KEY_MIN_CHARS = 32;
const PREFIX = 'v1.';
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

/** The sealing key from the secret, or null when it is unset or too short. One derivation per secret per isolate. */
export function agentKey(secret: string | undefined): Promise<CryptoKey> | null {
  if (!secret || secret.length < AGENT_KEY_MIN_CHARS) return null;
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

/** The additional data that binds a blob to its agent and field. */
export const sealContext = (agentName: string, field: 'name' | 'instruction' | 'result') => `${agentName}|${field}`;

export async function seal(key: CryptoKey, plaintext: string, context: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(context) }, key, enc.encode(plaintext)),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return PREFIX + toB64Url(out);
}

/** The plaintext, or null when the blob is malformed, under another key, or bound to another agent or field. */
export async function open(key: CryptoKey, sealed: string, context: string): Promise<string | null> {
  if (!sealed.startsWith(PREFIX)) return null;
  const bytes = fromB64Url(sealed.slice(PREFIX.length));
  if (!bytes || bytes.length < 12 + 16) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: enc.encode(context) },
      key,
      bytes.slice(12),
    );
    return dec.decode(pt);
  } catch {
    return null;
  }
}
