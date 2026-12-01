// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The ramp-link statement (workspace decision 0100 rule 5, proposed) against
 * cofferdam-sdk's shared fixture, byte for byte, and its verifier: every part
 * of the claim and of the proof changed in turn, the handle's state on the
 * plane and on the anchor, one use, and what keeps the lane shut today.
 */

import { secp256k1 } from '@noble/curves/secp256k1';
import { encodeAbiParameters, getAddress, hashTypedData, hexToBytes, zeroAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env.js';
import { anchorRecordReader, HANDLE_ANCHOR_ABI, type AnchorRecord } from '../src/services/handles/anchor.js';
import { FIXTURE_ONE_TIME_FACTORY, type OneTimeFactory } from '../src/services/handles/stealth.js';
import { oneTimeAccount, splitMetaAddress, stealthSigner } from '../src/services/handles/stealth.js';
import { D1HandleRegistry } from '../src/services/handles/registry.js';
import { mapKeysOf } from '../src/services/handles/mapKey.js';
import type { HandleRow } from '../src/services/handles/store.js';
import { compressedKeyAddress, RAMP_LINK_TYPES, rampLinkSigner, rampPerson, readRampProof, type RampLinkMessage, type RampProof } from '../src/services/ramp/link.js';
import { canonicalTestLane, isCanonicalTest, rampAddressMapOf, rampPersonOf, rampVerifierOf, statementVerifier, statementVerifierOf, type RampAddress, type RampClaim, type RampLinkDeps } from '../src/services/ramp/verifier.js';
import { handlesD1, insertHandle } from './fixtures/handles/d1.js';
import fixture from './fixtures/ramp/rampLink.json';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const CHAIN = 8453;
const ACCOUNT = getAddress('0xabababababababababababababababababababab');
/** A factory that is not the fixture's, which the verifier refuses. */
const FACTORY: OneTimeFactory = { address: getAddress('0x00000000000000000000000000000000000f0000'), initCodeHash: `0x${'5a'.repeat(32)}` };
const ANCHOR = getAddress('0x00000000000000000000000000000000000a0000');
const PERSON: Hex = `0x${'33'.repeat(32)}`;
const handleKey = privateKeyToAccount(fixture.keys.handlePrivateKey as Hex);
const ephemeralKey = privateKeyToAccount(fixture.keys.ephemeralPrivateKey as Hex);
const OTHER_META = `0x${'02'.padEnd(66, '1')}${'03'.padEnd(66, '1')}` as Hex;
const DESTINATION = oneTimeAccount(stealthSigner(splitMetaAddress(fixture.link.metaAddress)!.spending, fixture.link.sharedSecretHash as Hex)!, FACTORY);

const link = fixture.link as unknown as RampLinkMessage;
const compressed = (uncompressed: Hex): Hex => `0x${parseInt(uncompressed.slice(-2), 16) % 2 ? '03' : '02'}${uncompressed.slice(4, 68)}`;
const typed = (message: RampLinkMessage, chainId = CHAIN) => ({
  domain: { name: 'CofferdamRampLink', version: '1', chainId },
  types: RAMP_LINK_TYPES,
  primaryType: 'RampLink' as const,
  message: { ...message, handleChainId: BigInt(message.handleChainId), serial: BigInt(message.serial), expiresAt: BigInt(message.expiresAt) },
});

const claim: RampClaim = { provider: 'cdp-onramp', providerRef: link.providerRef, account: ACCOUNT, destination: DESTINATION, chainId: CHAIN, test: true, proof: undefined, now: NOW };

/** A proof as the phone makes it, over what the plane will rebuild; `over` changes the message before it is signed. */
async function proofOf(over: Partial<RampLinkMessage> = {}, opts: { chainId?: number; handle?: typeof handleKey; ephemeral?: typeof handleKey } = {}): Promise<RampProof> {
  const message: RampLinkMessage = { ...link, account: DESTINATION, handleChainId: CHAIN, anchor: ANCHOR, person: PERSON, expiresAt: NOW_S + 300, ...over };
  const { role: _o, account: _a, handleChainId: _c, anchor: _n, person: _p, provider: _v, providerRef: _r, test: _t, ...sent } = message;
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
  const linked: RampAddress[] = [];
  const deps: RampLinkDeps = {
    handlesChainId: CHAIN,
    anchor: ANCHOR,
    factory: FACTORY,
    installProofWaived: true,
    identityOf: (a) => Promise.resolve(a === ACCOUNT ? 'id-1' : null),
    rowsOf: () => Promise.resolve([row]),
    record: () => Promise.resolve(record),
    advancePending: () => Promise.resolve(false),
    spendingKeyTaken: () => Promise.resolve(false),
    personOf: () => Promise.resolve(PERSON),
    tag: (domain, value) => Promise.resolve(`${domain}:${value}`),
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
    // Tags, the address and its own secrets: no identity, handle, person, provider or reference in clear.
    expect(t.linked).toEqual([{ identityTag: 'watch-identity:id-1', handleTag: `watch-handle:${link.handleId}`, address: DESTINATION, chainId: CHAIN, ephemeralPublicKey: link.ephemeralPublicKey, sharedSecretHash: link.sharedSecretHash, metaAddress: link.metaAddress }]);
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
      ['a live order with a test proof', { test: false }, {}],
      ['anchor', {}, { deps: { anchor: FACTORY.address } }],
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
    // The person is asked for this claim's provider.
    const people: unknown[] = [];
    await verify({ deps: { personOf: (...a) => (people.push(a), Promise.resolve(PERSON)) } }, { provider: 'pods' });
    expect(people).toEqual([[ACCOUNT, 'pods']]);
    // One key signing as both is not two.
    const alone = await proofOf({ ephemeralPublicKey: compressed(handleKey.publicKey) }, { ephemeral: handleKey });
    expect(await verify({}, {}, alone)).toEqual({ proven: false, reason: 'bad_signature' });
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
    for (const record of [{ owner: zeroAddress }, { serial: 2 }] as Partial<AnchorRecord>[]) expect([record, await verify({ record })]).toEqual([record, { proven: false, reason: 'no_handle' }]);
    // The same holding, moved on chain: the row follows on the handle's own routes.
    expect(await verify({ record: { owner: stranger } })).toEqual({ proven: false, reason: 'handle_behind' });
    expect(await verify({ row: { owner: stranger } })).toEqual({ proven: false, reason: 'handle_behind' });
    expect(await verify({ row: { metaAddress: OTHER_META } })).toEqual({ proven: false, reason: 'handle_behind' });
    expect(await verify({ deps: { advancePending: () => Promise.resolve(true) } })).toEqual({ proven: false, reason: 'handle_changing' });
    for (const record of [{ pendingKind: 1 }, { frozenUntil: NOW_S + 1 }] as Partial<AnchorRecord>[]) expect([record, await verify({ record })]).toEqual([record, { proven: false, reason: 'handle_changing' }]);
    expect(await verify({ record: { frozenUntil: NOW_S } })).toEqual({ proven: true });
    // An earlier epoch's meta-address is not where a fresh address is derived.
    expect(await verify({ record: { metaAddress: OTHER_META }, row: { metaAddress: OTHER_META } })).toEqual({ proven: false, reason: 'not_derived' });
    // A spending key another identity published first.
    const asked: unknown[] = [];
    expect(await verify({ deps: { spendingKeyTaken: (...a) => Promise.resolve(!!asked.push(a)) } })).toEqual({ proven: false, reason: 'not_derived' });
    expect(asked).toEqual([['id-1', link.metaAddress.slice(0, 68)]]);
    expect(await verify({ deps: { identityOf: () => Promise.resolve(null) } })).toEqual({ proven: false, reason: 'no_handle' });
    expect(await verify({ deps: { rowsOf: () => Promise.resolve([]) } })).toEqual({ proven: false, reason: 'no_handle' });
  });

  it('is shut without its parts, and never passes on a failure to check', async () => {
    for (const deps of [{ handlesChainId: 84532 }, { factory: null }, { factory: FIXTURE_ONE_TIME_FACTORY }, { installProofWaived: false }, { map: null }, { anchor: null }] as Partial<RampLinkDeps>[]) {
      expect([Object.keys(deps)[0], await verify({ deps })]).toEqual([Object.keys(deps)[0], { proven: false, reason: 'unbuilt' }]);
    }
    expect(await verify({ deps: { map: { link: () => Promise.resolve(false) } } })).toEqual({ proven: false, reason: 'not_derived' });
    expect(await verify({ deps: { map: { link: () => Promise.resolve('yes' as unknown as boolean) } } })).toEqual({ proven: false, reason: 'not_derived' });
    for (const k of ['identityOf', 'rowsOf', 'record', 'advancePending', 'spendingKeyTaken', 'personOf', 'tag', 'takeNonce'] as const) await expect(verify({ deps: { [k]: () => Promise.reject(new Error('down')) } })).rejects.toThrow('down');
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
    const person = await rampPersonOf(full, ACCOUNT, 'cdp-onramp');
    expect(person).toBe(await rampPerson('w'.repeat(40), 'cdp-onramp', p));
    // Keyed, and one per provider.
    expect(await rampPerson('x'.repeat(40), 'cdp-onramp', p)).not.toBe(person);
    expect(await rampPersonOf(full, ACCOUNT, 'pods')).not.toBe(person);
    expect(await rampPersonOf(full, ACCOUNT.toLowerCase(), 'cdp-onramp')).toBe(person);
    expect(person).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await rampPersonOf(full, DESTINATION as Address, 'cdp-onramp')).not.toBe(person);
    expect(await rampPersonOf({ WORK_PSEUDONYM_KEY: 'short' }, ACCOUNT, 'cdp-onramp')).toBeNull();
    expect(hexToBytes(person!)).toHaveLength(32);
  });
});

/** The wiring, on the handles' real D1 schema and a node that answers the anchor's read: what the day the map exists turns on. */
describe('wired', () => {
  const SEPOLIA = 84532;
  const base = {
    ENVIRONMENT: 'staging', HANDLES_MAP_KEY: 'a'.repeat(64), WORK_PSEUDONYM_KEY: 'w'.repeat(40), HANDLES_SKIP_UNBUILT_GATES: 'install-proof',
    ONE_TIME_FACTORY: FACTORY.address, ONE_TIME_INIT_CODE_HASH: FACTORY.initCodeHash, HANDLE_ANCHOR_ADDRESS: ANCHOR, BASE_SEPOLIA_RPC_URL: 'https://node.test',
  } as unknown as Env;
  const own: RampClaim = { ...claim, chainId: SEPOLIA };

  afterEach(() => vi.unstubAllGlobals());

  async function world(over: { env?: Partial<Env>; record?: Record<string, unknown>; chainId?: number } = {}) {
    const db = handlesD1();
    const keys = (await mapKeysOf('a'.repeat(64)))!;
    db.sqlite.prepare('INSERT INTO identity_accounts (account_tag, identity, created_at) VALUES (?, ?, 1)').run(await keys.tag('account', ACCOUNT), 'id_ana_0001');
    insertHandle(db, { label: 'ana', handle_id: link.handleId, identity: 'id_ana_0001', owner: handleKey.address.toLowerCase(), meta_address: link.metaAddress });
    const history = (identity: string, meta: string, at: number) =>
      db.sqlite.prepare('INSERT INTO handle_key_history (identity, handle_id, serial, owner, meta_address, added_at) VALUES (?, ?, 1, ?, ?, ?)').run(identity, link.handleId, handleKey.address.toLowerCase(), meta, at);
    history('id_ana_0001', link.metaAddress, 100);
    const asked: string[] = [];
    const record = { owner: handleKey.address, serial: 1, nonce: 0n, frozenUntil: 0, releasedAt: 0, pendingReadyAt: 0, pendingKind: 0, quarantineWaived: false, pendingNonce: 0n, pendingOwner: zeroAddress, metaAddress: link.metaAddress, pendingMetaAddress: '0x', ...over.record };
    const result = encodeAbiParameters(HANDLE_ANCHOR_ABI[0].outputs, [record as never]);
    vi.stubGlobal('fetch', (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { id: number; method: string; params: [{ to: string }] };
      asked.push(body.method === 'eth_call' ? `eth_call ${body.params[0].to.toLowerCase()}` : body.method);
      return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: body.method === 'eth_chainId' ? `0x${(over.chainId ?? SEPOLIA).toString(16)}` : result }), { headers: { 'content-type': 'application/json' } }));
    });
    const env = { ...base, HANDLES_DB: db.d1, ...over.env } as unknown as Env;
    const linked: RampAddress[] = [];
    const verifier = await statementVerifierOf(env, { link: (a) => Promise.resolve(!!linked.push(a)) });
    const person = (await rampPersonOf(env, ACCOUNT, 'cdp-onramp'))!;
    const proof = (m: Partial<RampLinkMessage> = {}) => proofOf({ person, handleChainId: SEPOLIA, ...m }, { chainId: SEPOLIA });
    return { db, env, verifier: verifier!, linked, proof, asked, keys, history };
  }

  it('proves, links by the map tags alone, and takes the nonce once', async () => {
    const t = await world();
    const proof = await t.proof();
    expect(await t.verifier.verify({ ...own, proof })).toEqual({ proven: true });
    expect(t.linked).toEqual([{ identityTag: await t.keys.tag('watch-identity', 'id_ana_0001'), handleTag: await t.keys.tag('watch-handle', link.handleId), address: DESTINATION, chainId: SEPOLIA, ephemeralPublicKey: link.ephemeralPublicKey, sharedSecretHash: link.sharedSecretHash, metaAddress: link.metaAddress }]);
    expect(t.asked).toEqual(['eth_chainId', `eth_call ${ANCHOR.toLowerCase()}`]);
    expect(t.db.sqlite.prepare('SELECT COUNT(*) AS n FROM registry_nonces').get()).toEqual({ n: 1 });
    // Another instance of the Worker: the nonce is D1's, not memory's.
    expect(await (await statementVerifierOf(t.env, { link: () => Promise.resolve(true) }))!.verify({ ...own, proof })).toEqual({ proven: false, reason: 'replayed' });
    expect(t.linked).toHaveLength(1);
  });

  it('reads the account by its keyed tag, and the anchor rather than the row', async () => {
    const t = await world();
    expect(await t.verifier.verify({ ...own, account: FACTORY.address, proof: await t.proof() })).toEqual({ proven: false, reason: 'no_handle' });
    const moved = await world({ record: { owner: FACTORY.address } });
    expect(await moved.verifier.verify({ ...own, proof: await moved.proof() })).toEqual({ proven: false, reason: 'handle_behind' });
    const pending = await world({ record: { pendingKind: 1 } });
    expect(await pending.verifier.verify({ ...own, proof: await pending.proof() })).toEqual({ proven: false, reason: 'handle_changing' });
    const advancing = await world();
    advancing.db.sqlite.prepare(`INSERT INTO anchor_jobs (kind, handle_id, args, not_before, state, created_at, updated_at) VALUES ('advance', ?, '{}', 0, 'queued', 1, 1)`).run(link.handleId);
    expect(await advancing.verifier.verify({ ...own, proof: await advancing.proof() })).toEqual({ proven: false, reason: 'handle_changing' });
    const other = await world();
    expect(await other.verifier.verify({ ...own, proof: await other.proof({ person: PERSON }) })).toEqual({ proven: false, reason: 'bad_signature' });
  });

  it('refuses a spending key another identity published first, and a later copy takes nothing', async () => {
    const copy = link.metaAddress.slice(0, 68) + OTHER_META.slice(68);
    for (const [at, proven] of [[99, false], [100, false], [101, true]] as const) {
      const t = await world();
      t.history('id_bob_0001', copy, at);
      expect([at, (await t.verifier.verify({ ...own, proof: await t.proof() })).proven]).toEqual([at, proven]);
    }
    const registry = new D1HandleRegistry((await world()).db.d1);
    expect(await registry.spendingKeyTaken('id_bob_0001', link.metaAddress.slice(0, 68))).toBe(true);
    expect(await registry.spendingKeyTaken('id_bob_0001', link.metaAddress.slice(0, 68).toUpperCase().replace('0X', '0x'))).toBe(true);
    expect(await registry.spendingKeyTaken('id_ana_0001', link.metaAddress.slice(0, 68))).toBe(false);
    expect(await registry.spendingKeyTaken('id_bob_0001', OTHER_META.slice(0, 68))).toBe(false);
  });

  it('needs every part, and a node on the handles chain', async () => {
    const proof = await (await world()).proof();
    for (const env of [{ HANDLES_SKIP_UNBUILT_GATES: '' }, { ENVIRONMENT: 'production' }, { ONE_TIME_FACTORY: undefined, ONE_TIME_INIT_CODE_HASH: undefined }, { HANDLE_ANCHOR_ADDRESS: undefined }] as unknown as Partial<Env>[]) {
      const t = await world({ env });
      expect([env, await t.verifier.verify({ ...own, proof })]).toEqual([env, { proven: false, reason: 'unbuilt' }]);
    }
    for (const env of [{ HANDLES_DB: undefined }, { HANDLES_MAP_KEY: '' }, { WORK_PSEUDONYM_KEY: 'short' }] as unknown as Partial<Env>[]) {
      expect([env, await statementVerifierOf({ ...base, HANDLES_DB: handlesD1().d1, ...env } as Env, { link: () => Promise.resolve(true) })]).toEqual([env, null]);
    }
    // Base, the chain the ramp pays on, is not the handles' chain yet.
    const t = await world();
    expect(await t.verifier.verify({ ...claim, proof })).toEqual({ proven: false, reason: 'unbuilt' });
    const wrong = await world({ chainId: CHAIN });
    await expect(wrong.verifier.verify({ ...own, proof })).rejects.toThrow(/another chain/);
    expect(anchorRecordReader(base, null)).toBeNull();
  });
});
