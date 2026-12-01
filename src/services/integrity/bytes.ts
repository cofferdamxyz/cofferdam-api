// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** A byte array WebCrypto takes as it is (never over a SharedArrayBuffer). */
export type Bytes = Uint8Array<ArrayBuffer>;

export function concat(...parts: readonly Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Equality of two public values; no secret is compared here. */
export function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export const utf8 = (s: string): Bytes => concat(new TextEncoder().encode(s));

export async function sha256(...parts: readonly Uint8Array[]): Promise<Bytes> {
  return new Uint8Array((await crypto.subtle.digest('SHA-256', concat(...parts))) as ArrayBuffer);
}

export function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Canonical base64url without padding, at most `max` bytes, else null: one value has one encoding. */
export function fromBase64Url(text: unknown, max: number): Bytes | null {
  if (typeof text !== 'string' || text.length > Math.ceil((max * 4) / 3) || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  let raw: string;
  try {
    raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return null;
  }
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out.length <= max && toBase64Url(out) === text ? out : null;
}

export const toHex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
