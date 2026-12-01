// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** Synthetic certificates, key descriptions and App Attest objects, under throwaway test roots. */

import { createHash, generateKeyPairSync, sign as nodeSign, type KeyObject } from 'node:crypto';
import { parseCertificate, type Certificate } from '../../src/services/integrity/x509.js';

export type B = Uint8Array<ArrayBuffer>;
export const u8 = (b: Uint8Array | readonly number[]): B => new Uint8Array(b);
export const cat = (...p: readonly Uint8Array[]): B => u8(Buffer.concat(p));
export const sha = (...p: readonly Uint8Array[]): B => u8(createHash('sha256').update(cat(...p)).digest());

export function der(id: readonly number[] | number, ...content: readonly Uint8Array[]): B {
  const body = cat(...content);
  const head = typeof id === 'number' ? [id] : id;
  const n = body.length;
  const len = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return cat(u8([...head, ...len]), body);
}
export const seq = (...c: readonly Uint8Array[]) => der(0x30, ...c);
export const set = (...c: readonly Uint8Array[]) => der(0x31, ...c);
export const oct = (c: Uint8Array) => der(0x04, c);
export const int = (n: number) => der(0x02, u8(n < 128 ? [n] : n < 32768 ? [n >> 8, n & 255] : [n >> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]));
export const en = (n: number) => der(0x0a, u8([n]));
export const bool = (b: boolean) => der(0x01, u8([b ? 255 : 0]));
export const oid = (dotted: string) => {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [a! * 40 + b!];
  for (const n of rest) {
    const groups = [n & 127];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) groups.unshift((v & 127) | 128);
    out.push(...groups);
  }
  return der(0x06, u8(out));
};
/** [tag] EXPLICIT. */
export const ctx = (tag: number, ...c: readonly Uint8Array[]) =>
  der(tag < 31 ? 0xa0 | tag : tag < 128 ? [0xbf, tag] : [0xbf, 0x80 | (tag >> 7), tag & 127], ...c);
const utcTime = (ms: number) => der(0x18, Buffer.from(new Date(ms).toISOString().replace(/[-:T]|\.\d+/g, '')));
/** A name of one attribute (a common name unless said), or of each given. */
export const name = (cn: string, type = '2.5.4.3', ...more: readonly (readonly [string, string])[]) =>
  seq(...[[type, cn] as const, ...more].map(([t, v]) => set(seq(oid(t), der(0x0c, Buffer.from(v))))));

export interface Pair {
  publicKey: KeyObject;
  privateKey: KeyObject;
}
export const p256 = (): Pair => generateKeyPairSync('ec', { namedCurve: 'P-256' });
export const pointOf = (k: Pair): B => u8(k.publicKey.export({ type: 'spki', format: 'der' }).subarray(-65));

export interface CertSpec {
  subject: B;
  issuer: B;
  key: Pair;
  signer: Pair;
  from?: number;
  to?: number;
  serial?: number;
  extensions?: readonly B[];
}
export const ext = (id: string, value: Uint8Array) => seq(oid(id), oct(value));
export const CA = ext('2.5.29.19', seq(bool(true)));

export function cert(c: CertSpec): B {
  const algorithm = seq(oid('1.2.840.10045.4.3.2'));
  const tbs = seq(
    ctx(0, int(2)),
    int(c.serial ?? 7),
    algorithm,
    c.issuer,
    seq(utcTime(c.from ?? Date.UTC(2026, 0, 1)), utcTime(c.to ?? Date.UTC(2027, 0, 1))),
    c.subject,
    u8(c.key.publicKey.export({ type: 'spki', format: 'der' })),
    ...(c.extensions?.length ? [ctx(3, seq(...c.extensions))] : []),
  );
  return seq(tbs, algorithm, der(0x03, u8([0]), nodeSign('sha256', tbs, c.signer.privateKey)));
}

/* ── Android ─────────────────────────────────────────────────────────────── */

export const PACKAGE = 'xyz.cofferdam.app';
export const SIGNER = 'ab'.repeat(32);

export interface Description {
  attestationLevel?: number;
  keyLevel?: number;
  challenge: Uint8Array;
  purposes?: readonly number[];
  algorithm?: number;
  curve?: number;
  origin?: number | null;
  locked?: boolean;
  bootState?: number;
  rootOfTrust?: boolean;
  packages?: readonly string[];
  digests?: readonly string[];
  /** Puts `allApplications` in one of the lists. */
  allApplications?: 'hardware' | 'software';
  reverse?: boolean;
  /** Moves a hardware tag (or 709, the application id) to the other list. */
  swap?: number;
}

export function keyDescription(d: Description): B {
  const application = seq(
    set(...(d.packages ?? [PACKAGE]).map((p) => seq(oct(Buffer.from(p)), int(1)))),
    set(...(d.digests ?? [SIGNER]).map((s) => oct(Buffer.from(s, 'hex')))),
  );
  const all: [number, B, 'hardware' | 'software'][] = [
    [1, set(...(d.purposes ?? [2]).map(int)), 'hardware'],
    [2, int(d.algorithm ?? 3), 'hardware'],
    [10, int(d.curve ?? 1), 'hardware'],
    ...(d.allApplications ? ([[600, der(0x05), d.allApplications]] as [number, B, 'hardware'][]) : []),
    ...(d.origin === null ? [] : ([[702, int(d.origin ?? 0), 'hardware']] as [number, B, 'hardware'][])),
    ...(d.rootOfTrust === false ? [] : ([[704, seq(oct(u8([1])), bool(d.locked ?? true), en(d.bootState ?? 0), oct(u8([2]))), 'hardware']] as [number, B, 'hardware'][])),
    [709, oct(application), 'software'],
  ];
  const of = (list: 'hardware' | 'software') => {
    const fields = all.filter(([tag, , at]) => (tag === d.swap ? at !== list : at === list)).map(([tag, v]) => ctx(tag, v));
    return seq(...(d.reverse ? fields.reverse() : fields));
  };
  return seq(int(400), en(d.attestationLevel ?? 1), int(400), en(d.keyLevel ?? 1), oct(d.challenge), oct(u8([])), of('software'), of('hardware'));
}

export const KEY_DESCRIPTION = '1.3.6.1.4.1.11129.2.1.17';

export interface AndroidChain {
  ders: B[];
  roots: Certificate[];
  leaf: Pair;
  attestation: Pair;
  names: { root: B; mid: B; server: B; att: B; leaf: B };
}

export interface ChainOptions {
  /** Four certificates, the intermediate named by a serial number; else Google's five. */
  factory?: boolean;
  /** The remote attestation key's O, or a factory one's title. */
  says?: string;
  mid?: B;
  midTo?: number;
  serverTo?: number;
  attTo?: number;
  attFrom?: number;
  attExtensions?: readonly B[];
  attIssuer?: B;
  leafIssuer?: B;
  leafExtensions?: readonly B[];
}

export function androidChain(description: Description, o: ChainOptions = {}): AndroidChain {
  const [root, mid, server, att, leaf] = [p256(), p256(), p256(), p256(), p256()];
  const names = {
    root: name('Test Root'),
    mid: o.mid ?? (o.factory ? name('00aa', '2.5.4.5') : name('Droid CA2', '2.5.4.3', ['2.5.4.10', 'Google LLC'])),
    server: name('Droid CA3', '2.5.4.3', ['2.5.4.10', 'Google LLC']),
    att: o.factory ? name('00bb', '2.5.4.5', ['2.5.4.12', o.says ?? 'TEE']) : name('f165', '2.5.4.3', ['2.5.4.10', o.says ?? 'TEE']),
    leaf: name('Android Keystore Key'),
  };
  const rootDer = cert({ subject: names.root, issuer: names.root, key: root, signer: root, extensions: [CA] });
  const above = o.factory ? { name: names.mid, key: mid } : { name: names.server, key: server };
  return {
    ders: [
      cert({ subject: names.leaf, issuer: o.leafIssuer ?? names.att, key: leaf, signer: att, from: 0, to: Date.UTC(2048, 0, 1), serial: 1, extensions: o.leafExtensions ?? [ext(KEY_DESCRIPTION, keyDescription(description))] }),
      cert({ subject: names.att, issuer: o.attIssuer ?? above.name, key: att, signer: above.key, serial: 0x1234, from: o.attFrom, to: o.attTo, extensions: o.attExtensions ?? [CA] }),
      ...(o.factory ? [] : [cert({ subject: names.server, issuer: names.mid, key: server, signer: mid, serial: 11, to: o.serverTo, extensions: [CA] })]),
      cert({ subject: names.mid, issuer: names.root, key: mid, signer: root, serial: 9, to: o.midTo, extensions: [CA] }),
      rootDer,
    ],
    roots: [parseCertificate(rootDer)],
    leaf,
    attestation: att,
    names,
  };
}

/* ── App Attest ──────────────────────────────────────────────────────────── */

export const APP_ID = '4DCX2H37VW.xyz.cofferdam.app';

const head = (major: number, n: number) => u8(n < 24 ? [(major << 5) | n] : n < 256 ? [(major << 5) | 24, n] : [(major << 5) | 25, n >> 8, n & 255]);
export const cbytes = (b: Uint8Array) => cat(head(2, b.length), b);
export const ctext = (s: string) => cat(head(3, Buffer.byteLength(s)), Buffer.from(s));
export const cint = (n: number) => (n >= 0 ? head(0, n) : head(1, -1 - n));
export const carr = (...i: readonly Uint8Array[]) => cat(head(4, i.length), ...i);
export const cmap = (...kv: readonly (readonly [Uint8Array, Uint8Array])[]) => cat(head(5, kv.length), ...kv.flat());

export interface AppleSpec {
  clientDataHash: Uint8Array;
  appId?: string;
  counter?: number;
  aaguid?: string;
  nonce?: Uint8Array;
  coseOf?: Pair;
  credentialId?: Uint8Array;
  leafTo?: number;
  leafIssuer?: B;
  leafSigner?: Pair;
  midExtensions?: readonly B[];
  fmt?: string;
  extra?: B;
  /** The intermediate's issuer name, end and the root's end. */
  midIssuer?: B;
  midTo?: number;
  rootTo?: number;
  leafExtra?: readonly B[];
  /** A further certificate after the two. */
  third?: boolean;
  cose?: readonly (readonly [Uint8Array, Uint8Array])[];
  /** Signs the nonce over this key's certificate but names another key id. */
  claimKeyId?: Uint8Array;
}

export function appleAttestation(s: AppleSpec): { object: B; keyId: B; key: Pair; root: Certificate } {
  const [rootKey, midKey, key] = [p256(), p256(), p256()];
  const [rootName, midName] = [name('Root'), name('Intermediate')];
  const rootDer = cert({ subject: rootName, issuer: rootName, key: rootKey, signer: rootKey, to: s.rootTo, extensions: [CA] });
  const mid = cert({ subject: midName, issuer: s.midIssuer ?? rootName, key: midKey, signer: rootKey, to: s.midTo, extensions: s.midExtensions ?? [CA] });
  const keyId = s.claimKeyId ? u8(s.claimKeyId) : sha(pointOf(key));
  const aaguid = Buffer.alloc(16);
  aaguid.write(s.aaguid ?? 'appattest');
  const cosePoint = pointOf(s.coseOf ?? key);
  const credentialId = s.credentialId ?? keyId;
  const authData = cat(
    sha(Buffer.from(s.appId ?? APP_ID)),
    u8([0x40, 0, 0, 0, s.counter ?? 0]),
    aaguid,
    u8([0, credentialId.length]),
    credentialId,
    cmap(...(s.cose ?? [[cint(1), cint(2)], [cint(3), cint(-7)], [cint(-1), cint(1)]]), [cint(-2), cbytes(cosePoint.slice(1, 33))], [cint(-3), cbytes(cosePoint.slice(33))]),
    s.extra ?? u8([]),
  );
  const nonce = s.nonce ?? sha(authData, s.clientDataHash);
  const leaf = cert({
    subject: name('leaf'),
    issuer: s.leafIssuer ?? midName,
    key,
    signer: s.leafSigner ?? midKey,
    to: s.leafTo,
    extensions: [ext('1.2.840.113635.100.8.2', seq(ctx(1, oct(nonce)))), ...(s.leafExtra ?? [])],
  });
  const object = cmap(
    [ctext('fmt'), ctext(s.fmt ?? 'apple-appattest')],
    [ctext('attStmt'), cmap([ctext('x5c'), carr(cbytes(leaf), cbytes(mid), ...(s.third ? [cbytes(rootDer)] : []))], [ctext('receipt'), cbytes(u8([1]))])],
    [ctext('authData'), cbytes(authData)],
  );
  return { object, keyId, key, root: parseCertificate(rootDer) };
}

export function appleAssertion(key: Pair, clientDataHash: Uint8Array, o: { appId?: string; counter?: number } = {}): B {
  const authData = cat(sha(Buffer.from(o.appId ?? APP_ID)), u8([0x40, 0, 0, 0, o.counter ?? 1]));
  const signature = u8(nodeSign('sha256', sha(authData, clientDataHash), key.privateKey));
  return cmap([ctext('signature'), cbytes(signature)], [ctext('authenticatorData'), cbytes(authData)]);
}

export const androidSignature = (key: Pair, message: Uint8Array): B => u8(nodeSign('sha256', message, key.privateKey));
