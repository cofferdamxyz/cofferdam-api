// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The ramp-link statement (workspace decision 0100 rule 5, proposed) against
 * cofferdam-sdk's shared fixture, byte for byte, and its verifier: every part
 * of the claim and of the proof changed in turn, the handle's state on the
 * plane and on the anchor, one use, and what keeps the lane shut today.
 */

import { secp256k1 } from '@noble/curves/secp256k1';
import { getAddress, hashTypedData, hexToBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env.js';
import type { AnchorRecord } from '../src/services/handles/anchor.js';
import { FIXTURE_ONE_TIME_FACTORY, type OneTimeFactory } from '../src/services/handles/stealth.js';
import { oneTimeAccount, splitMetaAddress, stealthSigner } from '../src/services/handles/stealth.js';
import type { HandleRow } from '../src/services/handles/store.js';
import { compressedKeyAddress, RAMP_LINK_TYPES, rampLinkSigner, rampPerson, readRampProof, type RampLinkMessage, type RampProof } from '../src/services/ramp/link.js';
import { canonicalTestLane, isCanonicalTest, rampAddressMapOf, rampPersonOf, rampVerifierOf, statementVerifier, type RampClaim, type RampLinkDeps } from '../src/services/ramp/verifier.js';
import fixture from './fixtures/ramp/rampLink.json';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const CHAIN = 8453;
const ACCOUNT = getAddress('0xabababababababababababababababababababab');
/** A factory that is not the fixture's, which the verifier refuses. */
const FACTORY: OneTimeFactory = { address: getAddress('0x00000000000000000000000000000000000f0000'), initCodeHash: `0x${'5a'.repeat(32)}` };
const PERSON: Hex = `0x${'33'.repeat(32)}`;
const handleKey = privateKeyToAccount(fixture.keys.handlePrivateKey as Hex);
const ephemeralKey = privateKeyToAccount(fixture.keys.ephemeralPrivateKey as Hex);
const DESTINATION = oneTimeAccount(stealthSigner(splitMetaAddress(fixture.link.metaAddress)!.spending, fixture.link.sharedSecretHash as Hex)!, FACTORY);

const link = fixture.link as unknown as RampLinkMessage;
const typed = (message: RampLinkMessage, chainId = CHAIN) => ({
  domain: { name: 'CofferdamRampLink', version: '1', chainId },
  types: RAMP_LINK_TYPES,
  primaryType: 'RampLink' as const,
  message: { ...message, serial: BigInt(message.serial), expiresAt: BigInt(message.expiresAt) },
});

const claim: RampClaim = { provider: 'cdp-onramp', providerRef: link.providerRef, account: ACCOUNT, destination: DESTINATION, chainId: CHAIN, test: true, proof: undefined, now: NOW };

/** A proof as the phone makes it, over what the plane will rebuild; `over` changes the message before it is signed. */
async function proofOf(over: Partial<RampLinkMessage> = {}, opts: { chainId?: number; handle?: typeof handleKey; ephemeral?: typeof handleKey } = {}): Promise<RampProof> {
  const message: RampLinkMessage = { ...link, account: DESTINATION, person: PERSON, expiresAt: NOW_S + 300, ...over };
  const { account: _a, person: _p, provider: _v, providerRef: _r, ...sent } = message;
  return {
    ...sent,
    handleSignature: await (opts.handle ?? handleKey).signTypedData(typed(message, opts.chainId)),
    ephemeralSignature: await (opts.ephemeral ?? ephemeralKey).signTypedData(typed(message, opts.chainId)),
  };
}

function setup(over: { row?: Partial<HandleRow>; record?: Partial<AnchorRecord>; deps?: Partial<RampLinkDeps> } = {}) {
  const row = { label: 'ana', handleId: link.handleId, identity: 'id-1', state: 'active', serial: 1, owner: handleKey.address, metaAddress: link.metaAddress, onchain: true, ...over.row } as HandleRow;
  const record = { owner: handleKey.address, serial: 1, frozenUntil: 0, pendingKind: 0, metaAddress: link.metaAddress, ...over.record } as AnchorRecord;
  const nonces = new Set<string>();
  const linked: unknown[] = [];
  const deps: RampLinkDeps = {
    handlesChainId: CHAIN,
    factory: FACTORY,
    installProofWaived: true,
    identityOf: (a) => Promise.resolve(a === ACCOUNT ? 'id-1' : null),
    rowsOf: () => Promise.resolve([row]),
    record: () => Promise.resolve(record),
    personOf: () => Promise.resolve(PERSON),
    takeNonce: (n) => Promise.resolve(!nonces.has(n) && !!nonces.add(n)),
    map: { link: (input) => Promise.resolve(!!linked.push(input)) },
    ...over.deps,
  };
  return { verifier: statementVerifier(deps), nonces, linked };
}

const verify = async (over: Parameters<typeof setup>[0] = {}, c: Partial<RampClaim> = {}, proof?: RampProof) => setup(over).verifier.verify({ ...claim, proof: proof ?? (await proofOf()), ...c });

describe('the statement, as cofferdam-sdk makes it', () => {
  it('has the SDK type, digest and signers', async () => {
    expect(RAMP_LINK_TYPES.RampLink).toEqual(fixture.type.fields);
    expect(fixture.domain).toMatchObject({ name: 'CofferdamRampLink', version: '1', chainId: CHAIN });
    expect(hashTypedData(typed(link))).toBe(fixture.digest);
    expect(await rampLinkSigner(CHAIN, link, fixture.signatures.handleSignature as Hex)).toBe(fixture.keys.owner);
    expect(await rampLinkSigner(CHAIN, link, fixture.signatures.ephemeralSignature as Hex)).toBe(compressedKeyAddress(link.ephemeralPublicKey));
    expect(compressedKeyAddress(link.ephemeralPublicKey)).toBe(ephemeralKey.address);
    expect(compressedKeyAddress(`0x02${'ff'.repeat(32)}`)).toBeNull();
  });

  it('takes a signature in its one form only', async () => {
    const sig = fixture.signatures.handleSignature as Hex;
    const n = secp256k1.Point.CURVE().n;
    const high = (n - BigInt(`0x${sig.slice(66, 130)}`)).toString(16).padStart(64, '0');
    const flipped = sig.endsWith('1b') ? '1c' : '1b';
    for (const bad of [`0x${sig.slice(2, 66)}${high}${flipped}`, `${sig.slice(0, -2)}00`, `${sig.slice(0, -2)}01`, `0x${'00'.repeat(64)}1b`, '0x']) {
      expect(await rampLinkSigner(CHAIN, link, bad as Hex)).toBeNull();
    }
  });

  it('reads a proof of exactly its fields', async () => {
    const good = await proofOf();
    expect(readRampProof(good)).toEqual(good);
    for (const bad of [null, undefined, 'x', [], {}, { ...good, email: 'a@b.c' }, { ...good, serial: '1' }, { ...good, serial: -1 }, { ...good, expiresAt: 1.5 }, { ...good, metaAddress: '0x02' }, { ...good, nonce: good.nonce.toUpperCase() }, { ...good, handleSignature: `${good.handleSignature}00` }]) {
      expect(readRampProof(bad)).toBeNull();
    }
    for (const k of Object.keys(good)) expect(readRampProof(Object.fromEntries(Object.entries(good).filter(([x]) => x !== k)))).toBeNull();
    expect(readRampProof(Object.assign(Object.create({ nonce: good.nonce }) as object, Object.fromEntries([...Object.entries(good).filter(([x]) => x !== 'nonce'), ['other', 1]])))).toBeNull();
  });
});

describe('the verifier', () => {
  it('proves an address of the identity, and links it once', async () => {
    const t = setup();
    const proof = await proofOf();
    expect(await t.verifier.verify({ ...claim, proof })).toEqual({ proven: true });
    expect(t.linked).toMatchObject([{ identity: 'id-1', address: DESTINATION, chainId: CHAIN, handleId: link.handleId }]);
    expect(await t.verifier.verify({ ...claim, proof })).toEqual({ proven: false, reason: 'replayed' });
    expect(t.linked).toHaveLength(1);
    // The same address again, by a fresh statement: a lapsed order's next one.
    expect(await t.verifier.verify({ ...claim, proof: await proofOf({ nonce: `0x${'77'.repeat(32)}` }) })).toEqual({ proven: true });
  });

  it('binds every part the plane holds: another one than signed is refused, and spends nothing', async () => {
    const cases: [string, Partial<RampClaim>, Parameters<typeof setup>[0]][] = [
      ['provider', { provider: 'pods' }, {}],
      ['a live reference with a test proof', { providerRef: link.providerRef.replace('sandbox-', '') }, {}],
      ['person', {}, { deps: { personOf: () => Promise.resolve(`0x${'44'.repeat(32)}` as Hex) } }],
      ['chain', { chainId: 84532 }, { deps: { handlesChainId: 84532 } }],
    ];
    for (const [name, c, over] of cases) {
      const t = setup(over);
      expect([name, await t.verifier.verify({ ...claim, proof: await proofOf(), ...c })]).toEqual([name, { proven: false, reason: 'bad_signature' }]);
      expect([name, t.nonces.size, t.linked.length]).toEqual([name, 0, 0]);
    }
    const other = getAddress('0x2222222222222222222222222222222222222222');
    expect(await verify({}, { destination: other })).toEqual({ proven: false, reason: 'not_derived' });
    // Signed over another address than asked for: the derivation is of the one asked, the signature is not.
    expect(await verify({}, {}, await proofOf({ account: other }))).toEqual({ proven: false, reason: 'bad_signature' });
    expect(await verify({}, { account: other })).toEqual({ proven: false, reason: 'no_handle' });
    expect(await verify({}, { account: DESTINATION }, undefined)).toEqual({ proven: false, reason: 'not_derived' });
  });

  it('binds every field of the proof', async () => {
    const good = await proofOf();
    const changes: Partial<Record<keyof RampProof, unknown>> = { ephemeralPublicKey: `0x02${handleKey.publicKey.slice(4, 68)}`, sharedSecretHash: `0x${'11'.repeat(32)}`, metaAddress: `0x${link.metaAddress.slice(68)}${link.metaAddress.slice(2, 68)}`, handleId: `0x${'22'.repeat(32)}`, serial: 2, nonce: `0x${'66'.repeat(32)}`, expiresAt: NOW_S + 301, handleSignature: good.ephemeralSignature, ephemeralSignature: good.handleSignature };
    expect(Object.keys(changes).sort()).toEqual(Object.keys(good).sort());
    for (const [k, v] of Object.entries(changes)) {
      const t = setup();
      expect([k, (await t.verifier.verify({ ...claim, proof: { ...good, [k]: v } })).proven]).toEqual([k, false]);
      expect([k, t.nonces.size, t.linked.length]).toEqual([k, 0, 0]);
    }
  });

  it('needs both keys', async () => {
    const stranger = privateKeyToAccount(`0x${'12'.repeat(32)}`);
    expect(await verify({}, {}, await proofOf({}, { handle: stranger }))).toEqual({ proven: false, reason: 'bad_signature' });
    expect(await verify({}, {}, await proofOf({}, { ephemeral: stranger }))).toEqual({ proven: false, reason: 'bad_signature' });
    // The handle key alone, with an ephemeral key of its own, proves it only for the key the statement names.
    expect(await verify({}, {}, await proofOf({}, { ephemeral: handleKey }))).toEqual({ proven: false, reason: 'bad_signature' });
    expect(await verify({}, {}, await proofOf({}, { chainId: 84532 }))).toEqual({ proven: false, reason: 'bad_signature' });
  });

  it('expires, within ten minutes', async () => {
    for (const expiresAt of [NOW_S - 1, NOW_S, NOW_S + 601, 1_900_000_000]) expect(await verify({}, {}, await proofOf({ expiresAt }))).toEqual({ proven: false, reason: 'expired' });
    for (const expiresAt of [NOW_S + 1, NOW_S + 600]) expect(await verify({}, {}, await proofOf({ expiresAt }))).toEqual({ proven: true });
  });

  it('needs the handle active and on chain, the anchor agreeing, and nothing pending', async () => {
    const stranger = getAddress('0x3333333333333333333333333333333333333333');
    for (const row of [{ identity: 'id-2' }, { state: 'releasing' }, { state: 'held' }, { onchain: false }, { serial: 2 }, { owner: null }, { handleId: `0x${'22'.repeat(32)}` }] as Partial<HandleRow>[]) {
      expect([row, await verify({ row })]).toEqual([row, { proven: false, reason: 'no_handle' }]);
    }
    for (const record of [{ owner: stranger }, { serial: 2 }] as Partial<AnchorRecord>[]) expect([record, await verify({ record })]).toEqual([record, { proven: false, reason: 'no_handle' }]);
    for (const record of [{ pendingKind: 1 }, { frozenUntil: NOW_S + 1 }] as Partial<AnchorRecord>[]) expect([record, await verify({ record })]).toEqual([record, { proven: false, reason: 'handle_changing' }]);
    expect(await verify({ record: { frozenUntil: NOW_S } })).toEqual({ proven: true });
    // An earlier epoch's meta-address is not where a fresh address is derived.
    expect(await verify({ record: { metaAddress: `0x${'02'.padEnd(66, '1')}${'03'.padEnd(66, '1')}` as Hex } })).toEqual({ proven: false, reason: 'not_derived' });
    expect(await verify({ deps: { identityOf: () => Promise.resolve(null) } })).toEqual({ proven: false, reason: 'no_handle' });
    expect(await verify({ deps: { rowsOf: () => Promise.resolve([]) } })).toEqual({ proven: false, reason: 'no_handle' });
  });

  it('is shut without its parts, and never passes on a failure to check', async () => {
    for (const deps of [{ handlesChainId: 84532 }, { factory: null }, { factory: FIXTURE_ONE_TIME_FACTORY }, { installProofWaived: false }, { map: null }] as Partial<RampLinkDeps>[]) {
      expect([Object.keys(deps)[0], await verify({ deps })]).toEqual([Object.keys(deps)[0], { proven: false, reason: 'unbuilt' }]);
    }
    expect(await verify({ deps: { map: { link: () => Promise.resolve(false) } } })).toEqual({ proven: false, reason: 'not_derived' });
    expect(await verify({ deps: { map: { link: () => Promise.resolve('yes' as unknown as boolean) } } })).toEqual({ proven: false, reason: 'not_derived' });
    for (const k of ['identityOf', 'rowsOf', 'record', 'personOf', 'takeNonce'] as const) await expect(verify({ deps: { [k]: () => Promise.reject(new Error('down')) } })).rejects.toThrow('down');
    await expect(verify({ deps: { map: { link: () => Promise.reject(new Error('down')) } } })).rejects.toThrow('down');
  });
});

describe('from the env', () => {
  const full = { ENVIRONMENT: 'staging', HANDLES_DB: {}, HANDLES_MAP_KEY: 'a'.repeat(64), WORK_PSEUDONYM_KEY: 'w'.repeat(40), HANDLES_SKIP_UNBUILT_GATES: 'install-proof', ONE_TIME_FACTORY: FACTORY.address, ONE_TIME_INIT_CODE_HASH: FACTORY.initCodeHash } as unknown as Env;

  it('has no statement lane: the address map takes no ramp address', async () => {
    expect(rampAddressMapOf(full)).toBeNull();
    expect(await rampVerifierOf(full)).toBeNull();
    const lane = (await rampVerifierOf({ ...full, RAMP_CANONICAL_TEST: 'true' }))!;
    expect(await lane.verify({ ...claim, proof: await proofOf() })).toEqual({ proven: false, reason: 'unbuilt' });
  });

  it('has the staging lane only for a test order to the session account, with no proof', async () => {
    const env = { ...full, RAMP_CANONICAL_TEST: 'true' };
    const own: RampClaim = { ...claim, destination: ACCOUNT };
    expect(await (await rampVerifierOf(env))!.verify(own)).toEqual({ proven: true });
    expect(isCanonicalTest(env, own)).toBe(true);
    for (const c of [{ test: false }, { destination: DESTINATION }, { proof: null }, { proof: {} }] as Partial<RampClaim>[]) expect([c, isCanonicalTest(env, { ...own, ...c })]).toEqual([c, false]);
    for (const ENVIRONMENT of ['production', 'Staging', '', undefined] as unknown as Env['ENVIRONMENT'][]) expect(canonicalTestLane({ ENVIRONMENT, RAMP_CANONICAL_TEST: 'true' })).toBe(false);
    expect(canonicalTestLane({ ENVIRONMENT: 'development', RAMP_CANONICAL_TEST: 'true' })).toBe(true);
  });

  it('commits to the pseudonym without answering it', async () => {
    const { workPseudonym } = await import('../src/services/work/pseudonym.js');
    const p = await workPseudonym('w'.repeat(40), ACCOUNT);
    const person = await rampPersonOf(full, ACCOUNT);
    expect(person).toBe(await rampPerson(p));
    expect(person).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await rampPersonOf(full, DESTINATION as Address)).not.toBe(person);
    expect(await rampPersonOf({ WORK_PSEUDONYM_KEY: 'short' }, ACCOUNT)).toBeNull();
    expect(hexToBytes(person!)).toHaveLength(32);
  });
});
