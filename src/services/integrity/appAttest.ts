// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * App Attest (Apple, DeviceCheck, "Validating apps that connect to your
 * server", read 2026-11-30): an iPhone's proof that a Secure Enclave key was
 * made by a genuine copy of this app, and the assertions that key signs. It
 * says nothing of who holds the phone, and the key does not survive a
 * reinstall, so it names an installation, never a phone (workspace decision
 * 0080, L5).
 *
 * One departure from Apple's text: the plane keeps no counter per key. What an
 * assertion signs is single use instead (`assertion.ts`), so a repeated one is
 * refused whatever its counter.
 */

import { concat, equal, sha256, utf8, type Bytes } from './bytes.js';
import { decodeCbor, decodeCborPrefix, type Cbor } from './cbor.js';
import { octets, readOne, sequence } from './der.js';
import { refuse } from './errors.js';
import { APPLE_APP_ATTEST_ROOT } from './roots.js';
import { isCa, isSignedBy, p256Point, parseCertificate, verifyP256, type Certificate } from './x509.js';

export type AppAttestEnvironment = 'production' | 'development';

export interface AppAttestPolicy {
  /** `<team id>.<bundle id>`, each allowed. */
  readonly appIds: readonly string[];
  /** Which of Apple's environments a key may come from. */
  readonly environments: readonly AppAttestEnvironment[];
  /** For the tests; Apple's own root otherwise. */
  readonly root?: Certificate;
}

const OID_NONCE = '1.2.840.113635.100.8.2';
const AAGUID: Record<AppAttestEnvironment, Bytes> = {
  development: utf8('appattestdevelop'),
  production: concat(utf8('appattest'), new Uint8Array(7)),
};

const bytesOf = (v: Cbor | undefined): Bytes => (v instanceof Uint8Array ? v : refuse('attestation'));
const mapOf = (v: Cbor | undefined): Map<number | string, Cbor> => (v instanceof Map ? v : refuse('attestation'));

async function appIdOf(rpIdHash: Bytes, appIds: readonly string[]): Promise<string> {
  for (const id of appIds) if (equal(await sha256(utf8(id)), rpIdHash)) return id;
  return refuse('app_id');
}

/**
 * Verifies an attestation object for `clientDataHash` and answers the attested
 * key: its uncompressed P-256 point and the environment that made it.
 */
export async function verifyAppAttestation(
  object: Bytes,
  keyId: Bytes,
  clientDataHash: Bytes,
  policy: AppAttestPolicy,
  now: number,
): Promise<{ point: Bytes; environment: AppAttestEnvironment; appId: string }> {
  const attestation = mapOf(decodeCbor(object));
  if (attestation.get('fmt') !== 'apple-appattest') refuse('attestation');
  const statement = mapOf(attestation.get('attStmt'));
  const authData = bytesOf(attestation.get('authData'));

  // 1. The chain: exactly the credential certificate and its intermediate, up to Apple's root.
  const x5c = statement.get('x5c');
  if (!Array.isArray(x5c) || x5c.length !== 2) refuse('chain');
  const [leaf, intermediate] = x5c.map((c) => parseCertificate(bytesOf(c)));
  if (!leaf || !intermediate) refuse('chain');
  const root = policy.root ?? APPLE_APP_ATTEST_ROOT;
  if (!equal(leaf.issuer, intermediate.subject) || !equal(intermediate.issuer, root.subject)) refuse('chain');
  if (!isCa(intermediate) || isCa(leaf)) refuse('chain');
  for (const cert of [leaf, intermediate, root]) if (now < cert.notBefore || now > cert.notAfter) refuse('chain_expired');
  if (!(await isSignedBy(intermediate, root.spki)) || !(await isSignedBy(leaf, intermediate.spki))) refuse('chain');

  // 2 to 4. The nonce: what the phone was asked, inside the credential certificate.
  const extension = leaf.extensions.get(OID_NONCE);
  if (!extension) refuse('nonce');
  const [wrapped] = sequence(readOne(extension), 2);
  if (!wrapped || wrapped.cls !== 2 || wrapped.tag !== 1) refuse('nonce');
  if (!equal(octets(readOne(wrapped.value)), await sha256(authData, clientDataHash))) refuse('nonce');

  // 5 and 9. The key identifier is the key's own hash, and the credential's id.
  const point = p256Point(leaf.spki);
  if (!equal(await sha256(point), keyId)) refuse('key_id');

  // 6 to 9. The authenticator data.
  if (authData.length < 55 || authData.length > 1024) refuse('auth_data');
  const appId = await appIdOf(authData.slice(0, 32), policy.appIds);
  if (!equal(authData.slice(33, 37), new Uint8Array(4))) refuse('counter');
  const aaguid = authData.slice(37, 53);
  const environment = (['production', 'development'] as const).find((e) => equal(aaguid, AAGUID[e]));
  if (!environment || !policy.environments.includes(environment)) refuse('environment');
  const idLength = authData[53]! * 256 + authData[54]!;
  if (!equal(authData.slice(55, 55 + idLength), keyId)) refuse('key_id');

  // The credential's public key (COSE, ES256) is the certificate's.
  const [cose] = decodeCborPrefix(authData, 55 + idLength);
  const key = mapOf(cose);
  if (key.get(1) !== 2 || key.get(3) !== -7 || key.get(-1) !== 1) refuse('public_key');
  if (!equal(concat(Uint8Array.of(4), bytesOf(key.get(-2)), bytesOf(key.get(-3))), point)) refuse('public_key');
  return { point, environment, appId };
}

/** Verifies an assertion by an attested key over `clientDataHash`. */
export async function verifyAppAssertion(
  object: Bytes,
  point: Bytes,
  clientDataHash: Bytes,
  appId: string,
): Promise<void> {
  const assertion = mapOf(decodeCbor(object));
  const signature = bytesOf(assertion.get('signature'));
  const authData = bytesOf(assertion.get('authenticatorData'));
  if (authData.length < 37 || authData.length > 512) refuse('auth_data');
  await appIdOf(authData.slice(0, 32), [appId]);
  // The counter starts at zero at the attestation and counts every assertion after it.
  if (equal(authData.slice(33, 37), new Uint8Array(4))) refuse('counter');
  const nonce = await sha256(authData, clientDataHash);
  if (!(await verifyP256(point, signature, nonce))) refuse('signature');
}
