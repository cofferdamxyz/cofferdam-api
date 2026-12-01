// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Android key attestation (Google, "Verify hardware-backed key pairs with key
 * attestation", and the schema at source.android.com; read 2026-11-30): an
 * Android phone's proof that a key was made in its secure hardware, by an app
 * signed with our certificate, on a locked phone whose system is verified.
 * Like App Attest it names no phone and no person.
 *
 * The chain's shape is Google's own verifier's (github.com/android/keyattestation,
 * Apache-2.0, read at d23d7f5), one role per position and no other length:
 *
 *   remote    leaf, attestation key (O: TEE or StrongBox), server, Droid CA2, root
 *   factory   leaf, attestation key, intermediate (named by a serial number), root
 *
 * so no certificate can be put under an attested key, whoever attested it (a
 * protected VM's key included), and a root never stands inside the path. The
 * leaf's dates are the phone's to set and are not checked, and a factory
 * chain's expired certificates pass, because those keys cannot be rotated. A
 * remotely provisioned chain's certificates live days, so a chain is verified
 * when its key is made and never kept.
 */

import { equal, toHex, type Bytes } from './bytes.js';
import { boolean, octets, oid, readOne, sequence, set, smallInt, type Tlv } from './der.js';
import { refuse } from './errors.js';
import { ANDROID_ATTESTATION_ROOTS } from './roots.js';
import { isCa, isSignedBy, p256Point, parseCertificate, type Certificate } from './x509.js';

export interface KeyAttestationPolicy {
  /** The app's package. */
  readonly packageName: string;
  /** SHA-256 digests of the signing certificates allowed, lower-case hex. */
  readonly signingDigests: readonly string[];
  /** Whether a serial (lower-case hex) is on Google's list of revoked certificates. */
  readonly isRevoked: (serial: string) => boolean;
  /** For the tests; Google's own roots otherwise. */
  readonly roots?: readonly Certificate[];
}

const OID_KEY_DESCRIPTION = '1.3.6.1.4.1.11129.2.1.17';
const ATTRIBUTE = { commonName: '2.5.4.3', serialNumber: '2.5.4.5', organization: '2.5.4.10', title: '2.5.4.12' } as const;

// KeyMint tags, each [tag] EXPLICIT in an authorization list.
const TAG = { purpose: 1, algorithm: 2, ecCurve: 10, allApplications: 600, origin: 702, rootOfTrust: 704, applicationId: 709 } as const;
const PURPOSE_SIGN = 2;
const PURPOSE_VERIFY = 3;
const ALGORITHM_EC = 3;
const CURVE_P256 = 1;
const ORIGIN_GENERATED = 0;
const BOOT_VERIFIED = 0;
const LEVEL = { tee: 1, strongbox: 2 } as const;

/** An authorization list by tag: ascending, none twice. */
function authorizations(tlv: Tlv | undefined): Map<number, Tlv> {
  const out = new Map<number, Tlv>();
  let last = -1;
  for (const field of sequence(tlv, 64)) {
    if (field.cls !== 2 || !field.constructed || field.tag <= last) refuse('key_description');
    last = field.tag;
    out.set(field.tag, readOne(field.value));
  }
  return out;
}

/** A name's attributes by OID; one named twice is refused, so nothing can be read two ways. */
function nameOf(der: Bytes): Map<string, string> {
  const out = new Map<string, string>();
  for (const rdn of sequence(readOne(der), 16)) {
    for (const attribute of set(rdn)) {
      const [id, value] = sequence(attribute, 2);
      const key = oid(id);
      if (!value || out.has(key)) refuse('chain');
      out.set(key, new TextDecoder().decode(value.value));
    }
  }
  return out;
}

/**
 * The provisioning method, from the certificate the root signed, and the
 * security level the chain itself vouches for (null where a factory chain says
 * nothing; only StrongBox ones are sure to).
 */
function shapeOf(path: readonly Certificate[]): { factory: boolean; level: number | null } {
  const top = nameOf(path[path.length - 1]!.subject);
  const attestation = nameOf(path[1]!.subject);
  if (top.get(ATTRIBUTE.commonName) === 'Droid CA2' && top.get(ATTRIBUTE.organization) === 'Google LLC') {
    if (path.length !== 4) refuse('chain');
    const level = { TEE: LEVEL.tee, StrongBox: LEVEL.strongbox }[attestation.get(ATTRIBUTE.organization) ?? ''];
    return { factory: false, level: level ?? refuse('chain') };
  }
  if (top.has(ATTRIBUTE.serialNumber)) {
    if (path.length !== 3) refuse('chain');
    const says = [attestation, top].some((n) => [...n.values()].some((v) => v.toLowerCase().includes('strongbox')));
    return { factory: true, level: says ? LEVEL.strongbox : null };
  }
  return refuse('chain');
}

/**
 * Verifies a chain (leaf first, root last, as the Keystore gives it) whose key
 * was made for `challenge`, and answers the key's uncompressed P-256 point.
 */
export async function verifyKeyAttestation(
  ders: readonly Bytes[],
  challenge: Bytes,
  policy: KeyAttestationPolicy,
  now: number,
): Promise<{ point: Bytes; securityLevel: 'tee' | 'strongbox'; signer: string }> {
  if (ders.length !== 4 && ders.length !== 5) refuse('chain');
  const chain = ders.map(parseCertificate);
  const leaf = chain[0]!;
  const top = chain[chain.length - 1]!;
  const roots = policy.roots ?? ANDROID_ATTESTATION_ROOTS;
  const root = roots.find((r) => equal(r.spki, top.spki) && equal(r.subject, top.subject));
  if (!root) refuse('root');

  const path = chain.slice(0, -1);
  if (path.some((cert) => roots.some((r) => equal(r.spki, cert.spki)))) refuse('chain');
  const { factory, level } = shapeOf(path);
  for (const [i, cert] of path.entries()) {
    const signer = i + 1 < path.length ? path[i + 1]! : root;
    if (!equal(cert.issuer, signer.subject)) refuse('chain');
    if (!(await isSignedBy(cert, signer.spki))) refuse('chain');
    if (i > 0) {
      if (!isCa(cert)) refuse('chain');
      if (now < cert.notBefore) refuse('chain_expired');
      if (now > cert.notAfter && !factory) refuse('chain_expired');
    }
    // Only the leaf may describe a key: an attested key that signed a further
    // certificate would otherwise describe one of its own making.
    if (cert.extensions.has(OID_KEY_DESCRIPTION) !== (i === 0)) refuse('chain');
  }
  if (chain.some((cert) => policy.isRevoked(cert.serial))) refuse('revoked');

  const description = sequence(readOne(leaf.extensions.get(OID_KEY_DESCRIPTION)!), 8);
  if (description.length !== 8) refuse('key_description');
  const attestationLevel = smallInt(description[1], 0x0a);
  const keyLevel = smallInt(description[3], 0x0a);
  // 1 the phone's trusted environment, 2 StrongBox; 0 is software.
  if ((attestationLevel !== 1 && attestationLevel !== 2) || keyLevel !== attestationLevel) refuse('security_level');
  // What the chain vouches for, not only what the leaf claims of itself.
  if (level === null ? attestationLevel === LEVEL.strongbox : attestationLevel !== level) refuse('security_level');
  if (!equal(octets(description[4]), challenge)) refuse('challenge');
  const software = authorizations(description[6]);
  const hardware = authorizations(description[7]);

  // The key: made in the hardware, to sign, on P-256.
  if (hardware.get(TAG.origin) === undefined || smallInt(hardware.get(TAG.origin)) !== ORIGIN_GENERATED) refuse('origin');
  const purposes = set(hardware.get(TAG.purpose)).map((p) => smallInt(p));
  // Verifying is a public operation; a key that may do anything else (agree, attest) is not one this app makes.
  if (!purposes.includes(PURPOSE_SIGN) || !purposes.every((p) => p === PURPOSE_SIGN || p === PURPOSE_VERIFY)) refuse('purpose');
  if (smallInt(hardware.get(TAG.algorithm)) !== ALGORITHM_EC || smallInt(hardware.get(TAG.ecCurve)) !== CURVE_P256) refuse('algorithm');

  // The phone: locked, its system verified.
  const rootOfTrust = hardware.get(TAG.rootOfTrust);
  if (!rootOfTrust) refuse('boot_state');
  const [, locked, state] = sequence(rootOfTrust, 4);
  if (!boolean(locked) || smallInt(state, 0x0a) !== BOOT_VERIFIED) refuse('boot_state');

  // The app: our package, our certificate, and no other app sharing the key. The
  // system writes this, so it is worth what the verified system above is worth.
  if (hardware.has(TAG.allApplications) || software.has(TAG.allApplications)) refuse('app_id');
  const application = software.get(TAG.applicationId);
  if (!application) refuse('app_id');
  const [packages, digests] = sequence(readOne(octets(application)), 2);
  const names = set(packages).map((p) => new TextDecoder().decode(octets(sequence(p, 2)[0])));
  if (names.length !== 1 || names[0] !== policy.packageName) refuse('app_id');
  const signers = set(digests).map((d) => toHex(octets(d)));
  if (signers.length !== 1 || !policy.signingDigests.includes(signers[0]!)) refuse('app_signer');

  return { point: p256Point(leaf.spki), securityLevel: attestationLevel === LEVEL.strongbox ? 'strongbox' : 'tee', signer: signers[0]! };
}
