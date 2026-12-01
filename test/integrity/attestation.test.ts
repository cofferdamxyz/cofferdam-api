// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * App Attest and Android key attestation against what their makers publish
 * (Apple's sample, Google's captured phones) and against synthetic chains that
 * break one rule at a time.
 */

import { describe, expect, it } from 'vitest';
import apple from '../fixtures/integrity/appleSample.json';
import chains from '../fixtures/integrity/androidChains.json';
import { verifyAppAssertion, verifyAppAttestation } from '../../src/services/integrity/appAttest.js';
import { fromBase64Url } from '../../src/services/integrity/bytes.js';
import { decodeCbor } from '../../src/services/integrity/cbor.js';
import { boolean, oid as oidOf, readOne, time, unsigned } from '../../src/services/integrity/der.js';
import { verifyKeyAttestation, type KeyAttestationPolicy } from '../../src/services/integrity/keyAttestation.js';
import { ANDROID_ATTESTATION_ROOTS, APPLE_APP_ATTEST_ROOT } from '../../src/services/integrity/roots.js';
import { isSignedBy, parseCertificate } from '../../src/services/integrity/x509.js';
import {
  androidChain,
  APP_ID,
  appleAssertion,
  appleAttestation,
  CA,
  cbytes,
  cert,
  cint,
  cmap,
  ctext,
  ext,
  keyDescription,
  KEY_DESCRIPTION,
  name,
  p256,
  PACKAGE,
  pointOf,
  sha,
  SIGNER,
  u8,
  seq as seqOf,
  type AndroidChain,
  type AppleSpec,
  type B,
  type ChainOptions,
  type Description,
} from './builder.js';

const b64 = (s: string) => u8(Buffer.from(s, 'base64'));
const NOW = Date.UTC(2026, 5, 1);
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );

describe('the pinned roots', () => {
  it('are self-signed and the ones their publishers list', async () => {
    const hex = (d: Uint8Array) => Buffer.from(sha(d)).toString('hex');
    expect([APPLE_APP_ATTEST_ROOT, ...ANDROID_ATTESTATION_ROOTS].map((r) => hex(r.der))).toEqual([
      '1cb9823ba28ba6ad2d33a006941de2ae4f513ef1d4e831b9f7e0fa7b6242c932',
      'cedb1cb6dc896ae5ec797348bce9286753c2b38ee71ce0fbe34a9a1248800dfc',
      '6d9db4ce6c5c0b293166d08986e05774a8776ceb525d9e4329520de12ba4bcc0',
    ]);
    for (const r of [APPLE_APP_ATTEST_ROOT, ...ANDROID_ATTESTATION_ROOTS]) expect(await isSignedBy(r, r.spki)).toBe(true);
    expect(await isSignedBy(APPLE_APP_ATTEST_ROOT, ANDROID_ATTESTATION_ROOTS[1]!.spki)).toBe(false);
  });
});

describe("App Attest, Apple's own sample", () => {
  const policy = { appIds: [apple.appId], environments: ['production'] as const };
  const at = Date.UTC(2026, 3, 21);
  // The guide's composite takes the challenge's own bytes where an app passes its hash.
  const run = (o: { object?: Uint8Array<ArrayBuffer>; hash?: Uint8Array; appIds?: string[]; now?: number; env?: 'development' } = {}) =>
    verifyAppAttestation(
      o.object ?? b64(apple.attestationObject),
      b64(apple.keyId),
      u8(o.hash ?? Buffer.from(apple.challenge)),
      { appIds: o.appIds ?? policy.appIds, environments: o.env ? [o.env] : policy.environments },
      o.now ?? at,
    );

  it('verifies under the pinned root', async () => {
    const out = await run();
    expect(out.environment).toBe('production');
    expect(Buffer.from(sha(out.point)).toString('base64')).toBe(apple.keyId);
  });

  it('is refused for another challenge, app, environment or day', async () => {
    expect(await codeOf(run({ hash: sha(Buffer.from('other')) }))).toBe('nonce');
    expect(await codeOf(run({ appIds: [APP_ID] }))).toBe('app_id');
    expect(await codeOf(run({ env: 'development' }))).toBe('environment');
    expect(await codeOf(run({ now: Date.UTC(2026, 3, 30) }))).toBe('chain_expired');
  });

  it('is refused with any one byte of it changed', async () => {
    const whole = b64(apple.attestationObject);
    // The receipt is Apple's fraud metric, which nothing here reads, so a change inside it passes.
    const receiptAt = Buffer.from(whole).indexOf('receipt');
    const authAt = Buffer.from(whole).indexOf('authData');
    let refused = 0;
    let tried = 0;
    for (let i = 0; i < whole.length; i += 7) {
      if (i > receiptAt && i < authAt) continue;
      const changed = u8(whole);
      changed[i]! ^= 0x01;
      tried += 1;
      if ((await codeOf(run({ object: changed }))) !== 'ok') refused += 1;
    }
    expect(tried).toBeGreaterThan(200);
    expect(refused).toBe(tried);
  });
});

describe('App Attest, one rule at a time', () => {
  const hash = sha(Buffer.from('challenge'));
  const run = (s: Partial<AppleSpec> = {}, o: { keyId?: Uint8Array<ArrayBuffer>; environments?: ('production' | 'development')[]; now?: number } = {}) => {
    const a = appleAttestation({ clientDataHash: hash, ...s });
    return codeOf(
      verifyAppAttestation(a.object, o.keyId ?? a.keyId, hash, { appIds: ['X.other', APP_ID], environments: o.environments ?? ['production'], root: a.root }, o.now ?? NOW),
    );
  };

  it('accepts a whole one, and the trailing extensions newer systems add', async () => {
    expect(await run()).toBe('ok');
    expect(await run({ extra: cmap([ctext('apple_bundle_version_01'), ctext('1.0')]) })).toBe('ok');
    expect(await run({ aaguid: 'appattestdevelop' }, { environments: ['development'] })).toBe('ok');
  });

  it('refuses each departure by name', async () => {
    expect(await run({ fmt: 'packed' })).toBe('attestation');
    expect(await run({ nonce: sha(Buffer.from('x')) })).toBe('nonce');
    expect(await run({ appId: 'EVIL000000.xyz.cofferdam.app' })).toBe('app_id');
    expect(await run({ counter: 1 })).toBe('counter');
    expect(await run({ aaguid: 'appattestdevelop' })).toBe('environment');
    expect(await run({ aaguid: 'something' })).toBe('environment');
    expect(await run({ credentialId: sha(Buffer.from('x')) })).toBe('key_id');
    expect(await run({}, { keyId: sha(Buffer.from('x')) })).toBe('key_id');
    expect(await run({ coseOf: p256() })).toBe('public_key');
    expect(await run({ leafTo: NOW - 1 })).toBe('chain_expired');
    expect(await run({}, { now: Date.UTC(2025, 0, 1) })).toBe('chain_expired');
    expect(await run({ leafIssuer: name('Other') })).toBe('chain');
    expect(await run({ leafSigner: p256() })).toBe('chain');
    expect(await run({ midExtensions: [] })).toBe('chain');
    expect(await run({ leafExtra: [CA] })).toBe('chain');
    expect(await run({ midIssuer: name('Other') })).toBe('chain');
    expect(await run({ third: true })).toBe('chain');
    expect(await run({ midTo: NOW - 1000 })).toBe('chain_expired');
    expect(await run({ rootTo: NOW - 1000 })).toBe('chain_expired');
    // A key id the credential names but the certificate's key does not hash to.
    expect(await run({ claimKeyId: sha(Buffer.from('someone else')) })).toBe('key_id');
    const good = [[cint(1), cint(2)], [cint(3), cint(-7)], [cint(-1), cint(1)]] as const;
    for (const [i, wrong] of [cint(3), cint(-8), cint(2)].entries()) {
      expect(await run({ cose: good.map(([k, v], at) => [k, at === i ? wrong : v] as const) })).toBe('public_key');
    }
  });

  it("refuses a chain of somebody else's root", async () => {
    const a = appleAttestation({ clientDataHash: hash });
    expect(await codeOf(verifyAppAttestation(a.object, a.keyId, hash, { appIds: [APP_ID], environments: ['production'] }, NOW))).toBe('chain');
  });

  it('refuses malformed objects without throwing anything else', async () => {
    const a = appleAttestation({ clientDataHash: hash });
    const at = (o: Uint8Array<ArrayBuffer>) => codeOf(verifyAppAttestation(o, a.keyId, hash, { appIds: [APP_ID], environments: ['production'], root: a.root }, NOW));
    const known = /^(cbor|attestation|chain|certificate|der|nonce|key_id|auth_data|app_id|counter|environment|public_key|signature|chain_expired)$/;
    for (const o of [u8([]), u8([0xff]), u8([0xbf]), cint(1), cbytes(u8([1])), cmap(), cmap([ctext('fmt'), ctext('apple-appattest')])]) expect(await at(o)).toMatch(known);
    for (let n = 1; n < a.object.length; n += 11) expect(await at(a.object.slice(0, n))).toMatch(known);
  });
});

describe('an App Attest assertion', () => {
  const key = p256();
  const hash = sha(Buffer.from('request'));
  const run = (o: Uint8Array<ArrayBuffer>, h = hash, k = key) => codeOf(verifyAppAssertion(o, pointOf(k), h, APP_ID));

  it('verifies for its key, request and app alone', async () => {
    expect(await run(appleAssertion(key, hash))).toBe('ok');
    expect(await run(appleAssertion(key, hash), sha(Buffer.from('other')))).toBe('signature');
    expect(await run(appleAssertion(p256(), hash))).toBe('signature');
    expect(await run(appleAssertion(key, hash, { appId: 'X.other' }))).toBe('app_id');
    expect(await run(appleAssertion(key, hash, { counter: 0 }))).toBe('counter');
    expect(await run(cmap([ctext('signature'), cbytes(u8([1]))]))).toBe('attestation');
  });
});

describe("Android, Google's captured phones", () => {
  const CHALLENGE: Record<string, string> = {
    tegu2026Tee: 'NjQxN2Y5MmMtZGFlZi00Y2MxLTg4MjgtNWJiMzkzMzhmZmQ1',
    tegu2026StrongBox: 'OTA1NzhlMWQtZjViZi00Y2NmLWEyN2YtYTRmNGQ4OWVlMjFm',
    frankel2026Tee: 'MTQ2YWFmMTYtNzgxNC00ZTQ0LWFjZGItZTVkNjUyYTdiNjAy',
    caimanRkpTee: 'ZDY4OGQ3NjMtNjExOC00Y2E2LTk0YjItZTZjZDllZDdlNGU0',
    caimanRkpStrongBox: 'N2NjYWMxZWEtNDg0NS00ODJlLTg1OGQtZjZmYTlhYThjMjk1',
    bluelineFactoryTee: 'Y2hhbGxlbmdl',
    akitaFactoryTee: 'Y2hhbGxlbmdl',
  };
  type Name = Exclude<keyof typeof chains, 'source'>;
  const ders = (n: Name) => chains[n].map(b64);
  /** A moment every certificate but the leaf was valid. */
  const during = (n: Name) => Math.max(...ders(n).slice(1, -1).map((d) => parseCertificate(d).notBefore)) + 60_000;
  const POLICY: KeyAttestationPolicy = {
    packageName: 'com.google.android.attestation',
    signingDigests: ['103938ee4537e59e8ee792f654504fb8346fc6b346d0bbc4415fc339fcfc8ec1'],
    isRevoked: () => false,
  };
  const run = (n: Name, p: Partial<KeyAttestationPolicy> = {}, now = during(n)) => verifyKeyAttestation(ders(n), b64(CHALLENGE[n] ?? ''), { ...POLICY, ...p }, now);

  it('verify under both roots, the one that signs since 2026 included', async () => {
    expect((await run('tegu2026Tee')).securityLevel).toBe('tee');
    expect((await run('tegu2026StrongBox')).securityLevel).toBe('strongbox');
    expect((await run('frankel2026Tee')).securityLevel).toBe('tee');
    expect((await run('caimanRkpTee')).securityLevel).toBe('tee');
    expect((await run('caimanRkpStrongBox')).securityLevel).toBe('strongbox');
  });

  it('are refused unlocked, unverified or another app', async () => {
    const collector = { packageName: 'com.google.wireless.android.security.attestationverifier.collector' };
    expect(await codeOf(run('bluelineFactoryTee', collector))).toBe('boot_state');
    expect(await codeOf(run('akitaFactoryTee', collector))).toBe('boot_state');
    expect(await codeOf(run('tegu2026Tee', { packageName: PACKAGE }))).toBe('app_id');
    expect(await codeOf(run('tegu2026Tee', { signingDigests: [SIGNER] }))).toBe('app_signer');
  });

  it('are refused once their short certificates end, and before they begin', async () => {
    expect(await codeOf(run('tegu2026Tee', {}, during('tegu2026Tee') + 60 * 86400_000))).toBe('chain_expired');
    expect(await codeOf(run('tegu2026Tee', {}, Date.UTC(2026, 0, 1)))).toBe('chain_expired');
    // A factory chain's dates are past and pass: it fails on the phone's state, after the chain.
    expect(await codeOf(run('bluelineFactoryTee', { packageName: 'x' }, Date.UTC(2035, 0, 1)))).toBe('boot_state');
    expect(parseCertificate(ders('bluelineFactoryTee')[1]!).notAfter).toBeLessThan(Date.UTC(2035, 0, 1));
  });

  it('are refused when any certificate of the chain is revoked', async () => {
    for (const der of ders('tegu2026Tee')) {
      const { serial } = parseCertificate(der);
      expect(await codeOf(run('tegu2026Tee', { isRevoked: (s) => s === serial }))).toBe('revoked');
    }
  });

  it("are refused as Google's malformed ones are", async () => {
    expect(await codeOf(run('invalidTagOrder'))).not.toBe('ok');
    expect(await codeOf(run('invalidLocked'))).not.toBe('ok');
  });

  it('are refused with one byte of any signed certificate changed', async () => {
    const whole = ders('tegu2026Tee');
    for (const [i, der] of whole.slice(0, -1).entries()) {
      for (let at = 5; at < der.length; at += 41) {
        const changed = u8(der);
        changed[at]! ^= 0x01;
        const list = whole.map((d, j) => (j === i ? changed : d));
        expect(await codeOf(verifyKeyAttestation(list, b64(CHALLENGE.tegu2026Tee!), POLICY, during('tegu2026Tee')))).not.toBe('ok');
      }
    }
  });
});

describe('Android, one rule at a time', () => {
  const challenge = sha(Buffer.from('challenge'));
  const policyOf = (roots: KeyAttestationPolicy['roots']): KeyAttestationPolicy => ({ packageName: PACKAGE, signingDigests: [SIGNER], isRevoked: () => false, roots });
  const run = (d: Partial<Description> = {}, o: ChainOptions = {}, p: Partial<KeyAttestationPolicy> = {}, now = NOW) => {
    const c = androidChain({ challenge, ...d }, o);
    return codeOf(verifyKeyAttestation(c.ders, challenge, { ...policyOf(c.roots), ...p }, now));
  };
  const STRONGBOX = { attestationLevel: 2, keyLevel: 2 };

  it('accepts a whole one of each shape', async () => {
    expect(await run()).toBe('ok');
    expect(await run({ purposes: [2, 3] })).toBe('ok');
    expect(await run(STRONGBOX, { says: 'StrongBox' })).toBe('ok');
    expect(await run({}, { factory: true })).toBe('ok');
    expect(await run(STRONGBOX, { factory: true, says: 'StrongBox' })).toBe('ok');
    // A factory chain's dates cannot be renewed, so they pass once over.
    expect(await run({}, { factory: true, midTo: NOW - 1000, attTo: NOW - 1000 })).toBe('ok');
  });

  it('refuses each departure of the key description by name', async () => {
    expect(await run({ challenge: sha(Buffer.from('x')) })).toBe('challenge');
    expect(await run({ attestationLevel: 0, keyLevel: 0 })).toBe('security_level');
    expect(await run({ attestationLevel: 1, keyLevel: 0 })).toBe('security_level');
    expect(await run({ attestationLevel: 2, keyLevel: 1 }, { says: 'StrongBox' })).toBe('security_level');
    expect(await run({ origin: 2 })).toBe('origin');
    expect(await run({ origin: null })).toBe('origin');
    expect(await run({ purposes: [] })).toBe('purpose');
    expect(await run({ purposes: [3] })).toBe('purpose');
    expect(await run({ purposes: [2, 7] })).toBe('purpose');
    expect(await run({ algorithm: 1 })).toBe('algorithm');
    expect(await run({ curve: 2 })).toBe('algorithm');
    expect(await run({ locked: false })).toBe('boot_state');
    for (const bootState of [1, 2, 3]) expect(await run({ bootState })).toBe('boot_state');
    expect(await run({ rootOfTrust: false })).toBe('boot_state');
    expect(await run({ packages: ['com.evil'] })).toBe('app_id');
    expect(await run({ packages: [PACKAGE, 'com.evil'] })).toBe('app_id');
    expect(await run({ packages: [] })).toBe('app_id');
    expect(await run({ allApplications: 'hardware' })).toBe('app_id');
    expect(await run({ allApplications: 'software' })).toBe('app_id');
    expect(await run({ digests: ['cd'.repeat(32)] })).toBe('app_signer');
    expect(await run({ digests: [SIGNER, 'cd'.repeat(32)] })).toBe('app_signer');
    expect(await run({ reverse: true })).toBe('key_description');
  });

  it('believes each tag only where it is enforced', async () => {
    // What only software enforces, a rooted phone writes.
    expect(await run({ swap: 1 })).not.toBe('ok');
    expect(await run({ swap: 2 })).not.toBe('ok');
    expect(await run({ swap: 10 })).not.toBe('ok');
    expect(await run({ swap: 702 })).toBe('origin');
    expect(await run({ swap: 704 })).toBe('boot_state');
    expect(await run({ swap: 709 })).toBe('app_id');
  });

  it("takes the level from the chain, not from the leaf's word", async () => {
    expect(await run(STRONGBOX)).toBe('security_level');
    expect(await run({}, { says: 'StrongBox' })).toBe('security_level');
    expect(await run(STRONGBOX, { factory: true })).toBe('security_level');
    expect(await run({}, { factory: true, says: 'StrongBox' })).toBe('security_level');
    for (const says of ['AVF', 'tee', '']) expect(await run({}, { says })).toBe('chain');
  });

  it('holds a remote chain to its dates, and a factory one to its beginning', async () => {
    for (const o of [{ midTo: NOW - 1000 }, { serverTo: NOW - 1000 }, { attTo: NOW - 1000 }, { attFrom: NOW + 1000 }]) expect(await run({}, o)).toBe('chain_expired');
    expect(await run({}, { attFrom: NOW + 1000, factory: true })).toBe('chain_expired');
  });

  it('holds the names, the authorities and the revocations', async () => {
    expect(await run({}, { leafIssuer: name('Other') })).toBe('chain');
    expect(await run({}, { attIssuer: name('Other') })).toBe('chain');
    expect(await run({}, { attExtensions: [] })).toBe('chain');
    expect(await run({}, { attExtensions: [ext('2.5.29.19', u8([0x30, 0x00]))] })).toBe('chain');
    expect(await run({}, {}, { roots: undefined })).toBe('root');
    for (const serial of ['1', '1234', 'b', '9', '7']) expect(await run({}, {}, { isRevoked: (s) => s === serial })).toBe('revoked');
    expect(await run({}, { leafExtensions: [CA] })).toBe('chain');
    expect(await run({}, { attExtensions: [CA, ext(KEY_DESCRIPTION, keyDescription({ challenge }))] })).toBe('chain');
  });

  it('knows its two shapes by the name the root signed, and nothing else', async () => {
    for (const mid of [name('Droid CA2'), name('Droid CA9', '2.5.4.3', ['2.5.4.10', 'Google LLC']), name('Droid CA2', '2.5.4.3', ['2.5.4.10', 'Evil']), name('x', '2.5.4.11'), name('Droid CA2', '2.5.4.3', ['2.5.4.3', 'x'])]) {
      expect(await run({}, { mid })).toBe('chain');
    }
    // Each shape at the other's length.
    expect(await run({}, { mid: name('00aa', '2.5.4.5') })).toBe('chain');
    expect(await run({}, { factory: true, mid: name('Droid CA2', '2.5.4.3', ['2.5.4.10', 'Google LLC']) })).toBe('chain');
    // An empty attribute: a refusal, not a crash.
    expect(await run({}, { mid: u8([0x30, 0x04, 0x31, 0x02, 0x30, 0x00]) })).toBe('der');
  });

  it('refuses a root standing inside the path', async () => {
    // The review's chain: an expired remote chain with Google's RSA root sent twice read as a factory one.
    const ders = chains.caimanRkpTee.map(b64);
    const google = { packageName: 'com.google.android.attestation', signingDigests: ['103938ee4537e59e8ee792f654504fb8346fc6b346d0bbc4415fc339fcfc8ec1'], isRevoked: () => false };
    const ask = b64('ZDY4OGQ3NjMtNjExOC00Y2E2LTk0YjItZTZjZDllZDdlNGU0');
    const late = Date.UTC(2033, 0, 1);
    expect(await codeOf(verifyKeyAttestation(ders, ask, google, late))).toBe('chain_expired');
    expect(await codeOf(verifyKeyAttestation([...ders, ders[4]!], ask, google, late))).toBe('chain');
    for (let drop = 1; drop < 4; drop += 1) {
      const five = [...ders.filter((_, i) => i !== drop), ders[4]!];
      expect(await codeOf(verifyKeyAttestation(five, ask, google, late))).not.toBe('ok');
    }
  });

  it('refuses a short chain whose names are right', async () => {
    // Four certificates in which the last below the root is named Droid CA2 and the one under it TEE.
    const droid = name('Droid CA2', '2.5.4.3', ['2.5.4.10', 'Google LLC']);
    const [root, mid, att, leaf] = [p256(), p256(), p256(), p256()];
    const [rootName, attName] = [name('00cc', '2.5.4.5'), name('f165', '2.5.4.3', ['2.5.4.10', 'TEE'])];
    const description = [ext(KEY_DESCRIPTION, keyDescription({ challenge }))];
    const rootDer = cert({ subject: rootName, issuer: rootName, key: root, signer: root, extensions: [CA] });
    const policy = policyOf([parseCertificate(rootDer)]);
    const short = [
      cert({ subject: name('leaf'), issuer: attName, key: leaf, signer: att, extensions: description }),
      cert({ subject: attName, issuer: droid, key: att, signer: mid, extensions: [CA] }),
      cert({ subject: droid, issuer: rootName, key: mid, signer: root, extensions: [CA] }),
      rootDer,
    ];
    expect(await codeOf(verifyKeyAttestation(short, challenge, policy, NOW))).toBe('chain');
    // And a root named by a serial number, as Google's is, standing as the intermediate.
    const doubled = [short[0]!, cert({ subject: attName, issuer: rootName, key: att, signer: root, extensions: [CA] }), rootDer, rootDer];
    expect(await codeOf(verifyKeyAttestation(doubled, challenge, policy, NOW))).toBe('chain');
  });

  it('refuses any certificate put under an attested key', async () => {
    for (const factory of [true, false]) {
      // The phone's honest key signs a certificate describing a key of the attacker's own.
      const honest = androidChain({ challenge: sha(Buffer.from('honest')) }, { factory });
      const put = (c: AndroidChain) =>
        cert({ subject: name('fake'), issuer: c.names.leaf, key: p256(), signer: c.leaf, extensions: [ext(KEY_DESCRIPTION, keyDescription({ challenge }))] });
      const at = (c: AndroidChain) => codeOf(verifyKeyAttestation([put(c), ...c.ders], challenge, policyOf(c.roots), NOW));
      expect(await at(honest)).toBe('chain');
      // And so does a key attested without a description (a protected VM's), a CA or not.
      for (const leafExtensions of [[ext('1.3.6.1.4.1.11129.2.1.29.1', seqOf())], [ext('1.3.6.1.4.1.11129.2.1.29.1', seqOf()), CA]]) {
        expect(await at(androidChain({ challenge }, { factory, leafExtensions }))).toBe('chain');
      }
    }
  });

  it('refuses a shuffled, short or long chain, and any other root', async () => {
    const c = androidChain({ challenge });
    const at = (d: B[]) => codeOf(verifyKeyAttestation(d, challenge, policyOf(c.roots), NOW));
    expect(await at(c.ders)).toBe('ok');
    expect(await at(c.ders.slice(1))).toBe('chain');
    expect(await at([c.ders[0]!, c.ders[2]!, c.ders[1]!, c.ders[3]!, c.ders[4]!])).toBe('chain');
    expect(await at([])).toBe('chain');
    expect(await at([...c.ders.slice(0, 4), androidChain({ challenge }).ders[4]!])).toBe('root');
  });

  it("takes the root's key from the pin, whatever the chain's last certificate says of itself", async () => {
    const c = androidChain({ challenge });
    const other = androidChain({ challenge });
    // The pinned name over the attacker's key, and the pinned key under another name.
    const key = p256();
    const sameName = cert({ subject: c.names.root, issuer: c.names.root, key, signer: key, extensions: [CA] });
    expect(await codeOf(verifyKeyAttestation([...other.ders.slice(0, 4), sameName], challenge, policyOf(c.roots), NOW))).toBe('root');
    const renamed = { ...c.roots[0]!, subject: name('Renamed') };
    expect(await codeOf(verifyKeyAttestation(c.ders, challenge, policyOf([renamed]), NOW))).toBe('root');
  });

  it('refuses truncated certificates without throwing anything else', async () => {
    const c = androidChain({ challenge });
    for (let n = 0; n < c.ders[0]!.length; n += 9) {
      const list = [c.ders[0]!.slice(0, n), ...c.ders.slice(1)];
      expect(await codeOf(verifyKeyAttestation(list, challenge, policyOf(c.roots), NOW))).toMatch(/^(der|certificate)$/);
    }
  });
});

describe('the readers', () => {
  const throws = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      return (e as { code?: string }).code;
    }
    return 'ok';
  };
  const hex = (s: string) => u8(Buffer.from(s.replace(/ /g, ''), 'hex'));

  it('take DER one way only', () => {
    expect(throws(() => readOne(hex('30 00')))).toBe('ok');
    for (const bad of ['', '30', '30 80 00 00', '30 01', '30 00 00', '30 81 00', '30 81 7f', '30 82 00 80', '30 84 00 00 00 01 00', '1f 1e 00', '1f 80 01 00', '1f ff ff ff 7f 00']) {
      expect(throws(() => readOne(hex(bad)))).toBe('der');
    }
    for (const bad of ['02 00', '02 01 80', '02 02 00 01', '04 01 01']) expect(throws(() => unsigned(readOne(hex(bad))))).toBe('der');
    for (const bad of ['01 01 01', '01 00', '01 02 ff ff']) expect(throws(() => boolean(readOne(hex(bad))))).toBe('der');
    for (const bad of ['06 00', '06 01 80', '06 02 2a 80', '06 03 2a 80 01']) expect(throws(() => oidOf(readOne(hex(bad))))).toBe('der');
    expect(oidOf(readOne(hex('06 03 55 04 05')))).toBe('2.5.4.5');
    expect(oidOf(readOne(hex('06 0a 2b 06 01 04 01 d6 79 02 01 11')))).toBe(KEY_DESCRIPTION);
    expect(throws(() => time(readOne(hex('17 0b 32 36 30 31 30 31 30 30 30 30 5a'))))).toBe('der');
  });

  it('take CBOR one way only', () => {
    for (const bad of ['', '5f ff', '9f ff', 'bf ff', 'f6', 'fb 00 00 00 00 00 00 00 00', 'c0 00', '41', '1b 00 00 00 00 00 00 00 01', '62 ff ff', 'a2 01 01 01 02', 'a1 41 01 01', '01 01', '81 81 81 81 81 81 81 01', '98 41']) {
      expect(throws(() => decodeCbor(hex(bad)))).toBe('cbor');
    }
    expect(decodeCbor(hex('a1 01 20'))).toEqual(new Map([[1, -1]]));
  });

  it('take base64url one way only', () => {
    expect(fromBase64Url('AQ', 8)).toEqual(u8([1]));
    for (const bad of ['AR', 'AQ==', 'A', '', 'A+', 'A/', 'AQID', 5, null]) expect(fromBase64Url(bad, 2)).toBeNull();
  });

  it('take a certificate with no extension twice, one algorithm and version 3', () => {
    const key = p256();
    const make = (o: Partial<Parameters<typeof cert>[0]> = {}) => cert({ subject: name('a'), issuer: name('a'), key, signer: key, ...o });
    expect(throws(() => parseCertificate(make()))).toBe('ok');
    expect(throws(() => parseCertificate(make({ extensions: [CA, CA] })))).toBe('certificate');
    const good = make();
    expect(throws(() => parseCertificate(u8([...good, 0])))).toBe('der');
    // The version's 2 made a 1, and the outer algorithm made SHA-384 over SHA-256's signature.
    const version = u8(good);
    version[Buffer.from(good).indexOf(Buffer.from('a003020102', 'hex')) + 4] = 1;
    expect(throws(() => parseCertificate(version))).toBe('certificate');
    const algorithm = u8(good);
    algorithm[Buffer.from(good).lastIndexOf(Buffer.from('2a8648ce3d040302', 'hex')) + 7] = 3;
    expect(throws(() => parseCertificate(algorithm))).toBe('certificate');
  });
});
