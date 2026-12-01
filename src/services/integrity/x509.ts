// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * X.509 as far as two attestation chains need it: parse, verify one signature,
 * and the few extensions that matter. Path rules are each caller's, since
 * Apple's and Android's differ. WebCrypto verifies every signature.
 */

import { concat, equal, type Bytes } from './bytes.js';
import { bitString, boolean, isUniversal, octets, oid, readOne, sequence, time, unsigned } from './der.js';
import { refuse } from './errors.js';

export interface Certificate {
  readonly der: Bytes;
  readonly tbs: Bytes;
  /** The issuer's and the subject's names, DER. */
  readonly issuer: Bytes;
  readonly subject: Bytes;
  /** Lower-case hex without leading zeros, as Google's revocation list writes it. */
  readonly serial: string;
  readonly notBefore: number;
  readonly notAfter: number;
  readonly spki: Bytes;
  readonly signatureAlgorithm: string;
  readonly signature: Bytes;
  /** Extension values (the octet string's content) by OID. */
  readonly extensions: ReadonlyMap<string, Bytes>;
}

const OID_EC = '1.2.840.10045.2.1';
const OID_RSA = '1.2.840.113549.1.1.1';
const CURVES: Record<string, { name: 'P-256' | 'P-384'; bytes: number }> = {
  '1.2.840.10045.3.1.7': { name: 'P-256', bytes: 32 },
  '1.3.132.0.34': { name: 'P-384', bytes: 48 },
};
const SIGNATURES: Record<string, { kind: 'ec' | 'rsa'; hash: 'SHA-256' | 'SHA-384' }> = {
  '1.2.840.10045.4.3.2': { kind: 'ec', hash: 'SHA-256' },
  '1.2.840.10045.4.3.3': { kind: 'ec', hash: 'SHA-384' },
  '1.2.840.113549.1.1.11': { kind: 'rsa', hash: 'SHA-256' },
};

/** Parses one DER certificate (X.509 v3); anything else is `certificate`. */
export function parseCertificate(der: Bytes): Certificate {
  if (der.length > 8192) refuse('certificate');
  const parts = sequence(readOne(der), 3);
  const [tbsTlv, algorithm, signature] = parts;
  if (parts.length !== 3 || !tbsTlv) refuse('certificate');
  const tbs = sequence(tbsTlv, 16);
  // [0] EXPLICIT version, v3.
  const version = tbs[0];
  if (!version || version.cls !== 2 || version.tag !== 0 || unsigned(readOne(version.value)) !== 2n) refuse('certificate');
  const [, serial, innerAlgorithm, issuer, validity, subject, spki] = tbs;
  if (!serial || !innerAlgorithm || !algorithm || !issuer || !validity || !subject || !spki) refuse('certificate');
  // The signed algorithm and the outer one are the same bytes (RFC 5280, 4.1.1.2).
  if (!equal(innerAlgorithm.raw, algorithm.raw)) refuse('certificate');
  if (!isUniversal(serial, 0x02) || serial.value.length === 0 || serial.value.length > 21) refuse('certificate');
  const [notBefore, notAfter] = sequence(validity, 2);
  const extensions = new Map<string, Bytes>();
  for (const field of tbs.slice(7)) {
    if (field.cls !== 2 || field.tag !== 3) continue;
    for (const ext of sequence(readOne(field.value), 32)) {
      const inner = sequence(ext, 3);
      const id = oid(inner[0]);
      // extnID, critical DEFAULT FALSE, extnValue.
      if (inner.length === 3) boolean(inner[1]);
      else if (inner.length !== 2) refuse('certificate');
      if (extensions.has(id)) refuse('certificate');
      extensions.set(id, octets(inner[inner.length - 1]));
    }
  }
  return {
    der,
    tbs: tbsTlv.raw,
    issuer: issuer.raw,
    subject: subject.raw,
    serial: [...serial.value].map((b) => b.toString(16).padStart(2, '0')).join('').replace(/^0+(?=.)/, ''),
    notBefore: time(notBefore),
    notAfter: time(notAfter),
    spki: spki.raw,
    signatureAlgorithm: oid(sequence(algorithm)[0]),
    signature: bitString(signature),
    extensions,
  };
}

/** The public key's kind, curve and bits, from its SubjectPublicKeyInfo. */
export function publicKeyOf(spki: Bytes): { curve: 'P-256' | 'P-384' | null; point: Bytes } {
  const [algorithm, bits] = sequence(readOne(spki), 2);
  const [id, params] = sequence(algorithm, 2);
  const kind = oid(id);
  if (kind === OID_EC) {
    const curve = CURVES[oid(params)];
    const point = bitString(bits);
    if (!curve || point.length !== 1 + 2 * curve.bytes || point[0] !== 4) refuse('public_key');
    return { curve: curve.name, point };
  }
  if (kind === OID_RSA) return { curve: null, point: bitString(bits) };
  return refuse('public_key');
}

/** The EC point of a P-256 key, uncompressed (65 bytes); any other key is refused. */
export function p256Point(spki: Bytes): Bytes {
  const key = publicKeyOf(spki);
  if (key.curve !== 'P-256') refuse('public_key');
  return key.point;
}

/** A DER ECDSA signature as WebCrypto's `r ‖ s`. */
export function rawEcdsa(der: Bytes, width: number): Bytes {
  const parts = sequence(readOne(der), 2);
  if (parts.length !== 2) refuse('signature');
  const fixed = (n: bigint): Bytes => {
    if (n <= 0n || n >= 1n << BigInt(width * 8)) refuse('signature');
    return Uint8Array.from(n.toString(16).padStart(width * 2, '0').match(/../g)!, (h) => parseInt(h, 16));
  };
  return concat(fixed(unsigned(parts[0])), fixed(unsigned(parts[1])));
}

/** Whether `signer`'s key made `cert`'s signature. An unknown algorithm, or a key it does not fit, is false. */
export async function isSignedBy(cert: Certificate, signerSpki: Bytes): Promise<boolean> {
  const algorithm = SIGNATURES[cert.signatureAlgorithm];
  if (!algorithm) return false;
  try {
    const key = publicKeyOf(signerSpki);
    if (algorithm.kind === 'rsa') {
      if (key.curve !== null) return false;
      const rsa = await crypto.subtle.importKey('spki', signerSpki, { name: 'RSASSA-PKCS1-v1_5', hash: algorithm.hash }, false, ['verify']);
      return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', rsa, cert.signature, cert.tbs);
    }
    if (key.curve === null) return false;
    const ec = await crypto.subtle.importKey('spki', signerSpki, { name: 'ECDSA', namedCurve: key.curve }, false, ['verify']);
    const raw = rawEcdsa(cert.signature, key.curve === 'P-256' ? 32 : 48);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: algorithm.hash }, ec, raw, cert.tbs);
  } catch {
    // A point off its curve, a malformed signature: not signed by this key.
    return false;
  }
}

/** Whether the certificate says it may sign certificates (basicConstraints, cA). */
export function isCa(cert: Certificate): boolean {
  const value = cert.extensions.get('2.5.29.19');
  if (!value) return false;
  const first = sequence(readOne(value), 2)[0];
  return isUniversal(first, 0x01) && boolean(first);
}

/** Verifies an ECDSA P-256 SHA-256 signature (DER) over `message` by an uncompressed point. */
export async function verifyP256(point: Bytes, derSignature: Bytes, message: Bytes): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', point, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, rawEcdsa(derSignature, 32), message);
  } catch {
    return false;
  }
}
