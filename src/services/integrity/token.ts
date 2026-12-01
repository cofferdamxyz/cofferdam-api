// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The plane's two sealed values, under one secret (`INTEGRITY_KEY`) and a
 * domain of their own each, so nothing of an attestation is stored:
 *
 * - a **challenge**, which a phone's attestation must be made for, ten minutes;
 * - a **certificate**, what a verified attestation is remembered by: the
 *   attested key, the platform and the app with its Android signer, for 30 days.
 *   The phone keeps it and shows it with every signed request. It names no
 *   account and no phone, and it is no bearer token: it is worth nothing without
 *   the key it names. A key Google revokes after its attestation keeps its
 *   certificate until it ends.
 */

import { concat, fromBase64Url, toBase64Url, utf8, type Bytes } from './bytes.js';
import { refuse } from './errors.js';

export const CHALLENGE_TTL_S = 600;
export const CERTIFICATE_TTL_S = 30 * 24 * 3600;
const MIN_SECRET = 32;

async function mac(secret: string, domain: string, data: Uint8Array): Promise<Bytes> {
  if (secret.length < MIN_SECRET) throw new Error('INTEGRITY_KEY is too short');
  const key = await crypto.subtle.importKey('raw', utf8(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, concat(utf8(`${domain}\0`), data)));
}

/** Constant time over two MACs of one length. */
function sameMac(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

const CHALLENGE = 'cofferdam.integrity.challenge:v1';
const CERTIFICATE = 'cofferdam.integrity.certificate:v1';
const ANCHOR = 'cofferdam.integrity.anchor:v1';

/** 16 random bytes, the expiry (seconds, 6 bytes), the MAC. */
export async function issueChallenge(secret: string, now: number): Promise<{ challenge: string; expiresAt: number }> {
  const expiresAt = Math.floor(now / 1000) + CHALLENGE_TTL_S;
  const body = new Uint8Array(22);
  crypto.getRandomValues(body.subarray(0, 16));
  new DataView(body.buffer).setUint16(16, Math.floor(expiresAt / 2 ** 32));
  new DataView(body.buffer).setUint32(18, expiresAt % 2 ** 32);
  return { challenge: toBase64Url(concat(body, await mac(secret, CHALLENGE, body))), expiresAt };
}

/** The challenge's bytes, if the plane issued it and it still holds. */
export async function openChallenge(secret: string, challenge: unknown, now: number): Promise<Bytes> {
  const raw = fromBase64Url(challenge, 54);
  if (!raw || raw.length !== 54) return refuse('challenge');
  const body = raw.slice(0, 22);
  if (!sameMac(raw.slice(22), await mac(secret, CHALLENGE, body))) refuse('challenge');
  const view = new DataView(body.buffer);
  const expiresAt = view.getUint16(16) * 2 ** 32 + view.getUint32(18);
  if (now / 1000 >= expiresAt) refuse('challenge_expired');
  return raw;
}

export interface IntegrityCertificate {
  readonly platform: 'ios' | 'android';
  /** The attested key's uncompressed P-256 point. */
  readonly point: Bytes;
  /** The app the key was attested to: `<team>.<bundle>`, or `<package>:<signing certificate's SHA-256>`. */
  readonly app: string;
  /** Apple's environment, or the Android key's security level. */
  readonly level: string;
  /** Unix seconds. */
  readonly expiresAt: number;
}

export async function sealCertificate(secret: string, cert: Omit<IntegrityCertificate, 'expiresAt'>, now: number): Promise<{ certificate: string; expiresAt: number }> {
  const expiresAt = Math.floor(now / 1000) + CERTIFICATE_TTL_S;
  const body = utf8(JSON.stringify({ p: cert.platform, k: toBase64Url(cert.point), a: cert.app, l: cert.level, x: expiresAt }));
  return { certificate: `cdi1.${toBase64Url(body)}.${toBase64Url(await mac(secret, CERTIFICATE, body))}`, expiresAt };
}

export async function openCertificate(secret: string, text: unknown, now: number): Promise<IntegrityCertificate> {
  const parts = typeof text === 'string' ? text.split('.') : [];
  const body = fromBase64Url(parts[1], 512);
  const tag = fromBase64Url(parts[2], 32);
  if (parts.length !== 3 || parts[0] !== 'cdi1' || !body || !tag) return refuse('certificate');
  if (!sameMac(tag, await mac(secret, CERTIFICATE, body))) return refuse('certificate');
  // Ours from here on: the MAC covers every byte.
  const v = JSON.parse(new TextDecoder().decode(body)) as { p: 'ios' | 'android'; k: string; a: string; l: string; x: number };
  const point = fromBase64Url(v.k, 65);
  if (!point || point.length !== 65) return refuse('certificate');
  if (now / 1000 >= v.x) return refuse('certificate_expired');
  return { platform: v.p, point, app: v.a, level: v.l, expiresAt: v.x };
}

/** A keyed hash of `data` under a domain of the caller's own, in base64url (144 bits): a name that reveals nothing without the secret. */
export async function keyedName(secret: string, domain: string, data: Uint8Array): Promise<string> {
  return toBase64Url((await mac(secret, domain, data)).slice(0, 18));
}

/**
 * The attested key's name on the plane, for the replay store and a rate limit:
 * a keyed hash of it, never the key. A phone can attest as many keys as it
 * likes, so it bounds nothing about a phone or a person; the account and its
 * passkey do.
 */
export async function anchorOf(secret: string, point: Bytes): Promise<string> {
  return keyedName(secret, ANCHOR, point);
}
