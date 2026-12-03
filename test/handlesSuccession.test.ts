// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** The succession statement and the handles map following it (workspace decisions 0025 and 0114, Q2). */

import { DatabaseSync } from 'node:sqlite';

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { concat, getAddress, hashTypedData, keccak256, toHex, type Address, type Hex } from 'viem';

import type { PlaneGeneration } from '../src/chain/generations.js';
import type { Env } from '../src/env.js';
import { createHandlesSuccessionRoutes } from '../src/routes/handlesSuccession.js';
import {
  AccountMovedError,
  accountRootOf,
  forgetRoots,
  rootRefusal,
  sqlSuccessionStore,
  type AccountSuccessionPort,
  type SuccessionSql,
} from '../src/services/accountSuccession.js';
import { kycIdentityOf } from '../src/services/kyc/config.js';
import { mapKeysOf } from '../src/services/handles/mapKey.js';
import { D1HandleRegistry } from '../src/services/handles/registry.js';
import { ENTRY_POINT_V07, ENTRY_POINT_V09 } from '../src/services/userOp.js';
import { MAX_AGE_S, successionDigest, type AccountSuccession, type SuccessionChain } from '../src/services/succession.js';
import { handlesD1, insertHandle } from './fixtures/handles/d1.js';

const NOW_S = 1_796_000_000;
const MAP_KEY = '5a'.repeat(32);
const MODULE: Address = '0xd62c4deDeD3E2fEF52c8733aa1c899C7714a87C5';
const OLD_FACTORY: Address = '0xbfe7c71A3D423316bc8B7C40858eC6B9736847E2';
const NEW_FACTORY: Address = getAddress('0x00000000000000000000000000000000000009f0');
const GENERATIONS: PlaneGeneration[] = [
  { id: 'base-sepolia-2', entryPoint: ENTRY_POINT_V09, factory: NEW_FACTORY, paymaster: getAddress('0x00000000000000000000000000000000000009a0'), passkeyModule: MODULE },
  { id: 'base-sepolia-1', entryPoint: ENTRY_POINT_V07, factory: OLD_FACTORY, paymaster: '0x706eD953bd3172D8B1B2875ccba1F3eAa1eDB548', passkeyModule: MODULE },
];
const CONFIG: Hex = ('0x' + '11'.repeat(64)) as Hex; // abi.encode(qx, qy)
const SALT: Hex = keccak256(toHex('cofferdam-native-account|cofferdam-1'));

/** `node:sqlite` behind the slice of `ctx.storage.sql` the succession store uses. */
function sqlite(): SuccessionSql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

/** CREATE2 stand-in: an address that is a function of (factory, config, salt). */
const derived = (factory: Address, config: Hex, salt: Hex): Address => getAddress('0x' + keccak256(concat([factory, config, salt])).slice(26));
const PREVIOUS = derived(OLD_FACTORY, CONFIG, SALT);
const SUCCESSOR = derived(NEW_FACTORY, CONFIG, SALT);
const GOOD_SIG: Hex = '0x' + '00'.repeat(32) + 'ab'.repeat(40) as Hex;

function fakeChain(o: { tier?: number; active?: boolean; signs?: (digest: Hex, sig: Hex) => boolean; down?: boolean } = {}) {
  const signed: Hex[] = [];
  const chain: SuccessionChain = {
    async authority(account, id) {
      if (o.down) throw new Error('rpc down');
      expect(account).toBe(PREVIOUS);
      expect(id).toBe(0n);
      return { module: MODULE, tier: o.tier ?? 3, active: o.active ?? true, config: CONFIG };
    },
    async isValidSignature(account, digest, sig) {
      expect(account).toBe(PREVIOUS);
      signed.push(digest);
      return (o.signs ?? ((_d, s) => s === GOOD_SIG))(digest, sig);
    },
    async derive(factory, module, config, salt) {
      expect(module).toBe(MODULE);
      return derived(factory, config, salt);
    },
  };
  return { chain, signed };
}

function statement(over: Partial<AccountSuccession> = {}): AccountSuccession {
  return { previous: PREVIOUS, successor: SUCCESSOR, successorFactory: NEW_FACTORY, salt: SALT, authorityId: 0n, issuedAt: NOW_S - 5, ...over };
}
const wire = (s: AccountSuccession, signature: Hex = GOOD_SIG) => ({ statement: { ...s, authorityId: s.authorityId.toString() }, signature });

function harness(
  chainOpts: Parameters<typeof fakeChain>[0] = {},
  generations: PlaneGeneration[] = GENERATIONS,
  records: () => Promise<'kyc' | 'work' | null> = async () => null,
) {
  const db = handlesD1();
  const registry = new D1HandleRegistry(db.d1);
  const { chain, signed } = fakeChain(chainOpts);
  const reads = { n: 0 };
  const counted: SuccessionChain = {
    authority: (...a) => (reads.n++, chain.authority(...a)),
    isValidSignature: (...a) => (reads.n++, chain.isValidSignature(...a)),
    derive: (...a) => (reads.n++, chain.derive(...a)),
  };
  const keys: string[] = [];
  const rl = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }) };
  const h = new Hono<{ Bindings: Env }>();
  const successions = sqlSuccessionStore(sqlite());
  h.route(
    '/v1/handles',
    createHandlesSuccessionRoutes({
      now: () => NOW_S * 1000,
      chain: () => counted,
      registry: () => registry,
      successions: () => successions,
      successorRecords: records,
      generations,
    }),
  );
  const env = { HANDLES_MAP_KEY: MAP_KEY, HANDLES_ACCOUNT_RL: rl } as unknown as Env;
  const post = async (body: unknown) => {
    const res = await h.request('/v1/handles/succession', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }, env);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const tag = async (a: Address) => (await mapKeysOf(MAP_KEY))!.tag('account', a);
  const get = async (account: string) => {
    const res = await h.request(`/v1/handles/succession/${account}`, {}, env);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { db, registry, post, get, tag, signed, reads, keys, successions };
}

describe('the succession digest', () => {
  it("matches the SDK's vector (cofferdam-sdk test/generations.test.ts)", () => {
    const s = {
      previous: getAddress('0x00000000000000000000000000000000000000a0'),
      successor: getAddress('0x00000000000000000000000000000000000000b0'),
      successorFactory: getAddress('0x00000000000000000000000000000000000fac70'),
      salt: keccak256(toHex('cofferdam-native-account|cofferdam-1')),
      authorityId: 0n,
      issuedAt: 1_796_000_000,
    };
    expect(successionDigest(84532, s)).toBe('0x5075ea16dbcb402b30024a5bc90f6d658f39e2eae707b83ea860eb303f817cc5');
  });
});

describe('POST /v1/handles/succession', () => {
  it("moves the previous account's identity, and its handle, to the successor", async () => {
    const t = harness();
    const identity = await t.registry.ensureIdentity(await t.tag(PREVIOUS), NOW_S * 1000);
    insertHandle(t.db, { label: 'ana', handle_id: '0x' + '01'.repeat(32), identity });
    const res = await t.post(wire(statement()));
    expect(res).toEqual({ status: 200, body: { ok: true, result: 'moved', recorded: 'recorded' } });
    expect(await t.registry.identityOf(await t.tag(SUCCESSOR))).toBe(identity);
    expect(await t.registry.identityOf(await t.tag(PREVIOUS))).toBeNull();
    // The previous account signed the statement's EIP-712 digest.
    expect(t.signed[0]).toBe(successionDigest(84532, statement()));
    expect(t.signed[0]).toBe(
      hashTypedData({
        domain: { name: 'Cofferdam Succession', version: '1', chainId: 84532 },
        types: {
          AccountSuccession: [
            { name: 'previous', type: 'address' },
            { name: 'successor', type: 'address' },
            { name: 'successorFactory', type: 'address' },
            { name: 'salt', type: 'bytes32' },
            { name: 'authorityId', type: 'uint256' },
            { name: 'issuedAt', type: 'uint48' },
          ],
        },
        primaryType: 'AccountSuccession',
        message: statement(),
      }),
    );
    // A repeat is idempotent.
    expect((await t.post(wire(statement()))).body).toEqual({ ok: true, result: 'already', recorded: 'already' });
  });

  it('replaces an empty identity the new account minted before the move, never one holding a handle', async () => {
    const t = harness();
    const old = await t.registry.ensureIdentity(await t.tag(PREVIOUS), NOW_S * 1000);
    await t.registry.ensureIdentity(await t.tag(SUCCESSOR), NOW_S * 1000);
    expect((await t.post(wire(statement()))).body).toEqual({ ok: true, result: 'moved', recorded: 'recorded' });
    expect(await t.registry.identityOf(await t.tag(SUCCESSOR))).toBe(old);

    const u = harness();
    await u.registry.ensureIdentity(await u.tag(PREVIOUS), NOW_S * 1000);
    const taken = await u.registry.ensureIdentity(await u.tag(SUCCESSOR), NOW_S * 1000);
    insertHandle(u.db, { label: 'bob', handle_id: '0x' + '02'.repeat(32), identity: taken });
    expect(await u.post(wire(statement()))).toMatchObject({ status: 409, body: { error: 'successor_taken' } });
    // Refused before the succession is written: the root stays the successor's own.
    expect(await u.successions.previousOf(SUCCESSOR)).toBeNull();
    expect(await u.registry.identityOf(await u.tag(SUCCESSOR))).toBe(taken);
  });

  it('answers no_identity when the previous account never had one', async () => {
    expect((await harness().post(wire(statement()))).body).toEqual({ ok: true, result: 'no_identity', recorded: 'recorded' });
  });

  it('refuses a stale statement, another generation, a non-High signer, a bad signature and another passkey', async () => {
    const t = harness();
    const id = await t.registry.ensureIdentity(await t.tag(PREVIOUS), NOW_S * 1000);
    const refused = async (body: unknown, error: string, h = t) => expect((await h.post(body)).body).toMatchObject({ ok: false, error });
    await refused(wire(statement({ issuedAt: NOW_S - MAX_AGE_S - 1 })), 'stale');
    await refused(wire(statement({ issuedAt: NOW_S + 120 })), 'stale');
    await refused(wire(statement({ successorFactory: OLD_FACTORY })), 'not_current_generation');
    await refused(wire(statement(), ('0x' + '00'.repeat(32) + 'cd'.repeat(40)) as Hex), 'bad_signature');
    // A successor another passkey derives, and a previous account no listed generation derives.
    await refused(wire(statement({ successor: derived(NEW_FACTORY, ('0x' + '22'.repeat(64)) as Hex, SALT) })), 'not_same_genesis');
    await refused(wire(statement({ salt: keccak256(toHex('other')) })), 'not_same_genesis');
    await refused(wire(statement({ successor: PREVIOUS })), 'not_same_genesis');
    await refused(wire(statement()), 'not_a_high', harness({ tier: 4 }));
    await refused(wire(statement()), 'not_a_high', harness({ active: false }));
    expect(await harness({ down: true }).post(wire(statement()))).toMatchObject({ status: 503, body: { error: 'chain_unavailable' } });
    await refused({ statement: { ...wire(statement()).statement, salt: '0x12' }, signature: GOOD_SIG }, 'bad_request');
    await refused({ statement: wire(statement()).statement }, 'bad_request');
    // Nothing moved.
    expect(await t.registry.identityOf(await t.tag(PREVIOUS))).toBe(id);
    expect(await t.registry.identityOf(await t.tag(SUCCESSOR))).toBeNull();
  });

  it('refuses before reading Base while one generation is listed', async () => {
    const t = harness({}, [GENERATIONS[0]!]);
    expect(await t.post(wire(statement()))).toMatchObject({ status: 400, body: { error: 'no_previous_generation' } });
    expect(t.reads.n).toBe(0);
  });

  it('refuses a signature by another authority than the statement names', async () => {
    const other = ('0x' + '00'.repeat(31) + '01' + 'ab'.repeat(40)) as Hex;
    const t = harness({ signs: () => true });
    expect((await t.post(wire(statement(), other))).body).toMatchObject({ error: 'bad_signature' });
  });

  it("counts the account's own bucket only once the statement checks, apart from the handle writes' bucket", async () => {
    const t = harness();
    await t.post(wire(statement(), ('0x' + '00'.repeat(32) + 'cd'.repeat(40)) as Hex));
    expect(t.keys).toEqual([]);
    await t.post(wire(statement()));
    expect(t.keys).toEqual([`handles-succession:${PREVIOUS.toLowerCase()}`]);
  });
});

describe('D1HandleRegistry.succeed', () => {
  it('moves once when two requests race, and never deletes the moved row', async () => {
    const db = handlesD1();
    const registry = new D1HandleRegistry(db.d1);
    const tag = async (a: Address) => (await mapKeysOf(MAP_KEY))!.tag('account', a);
    const [from, to] = [await tag(PREVIOUS), await tag(SUCCESSOR)];
    const identity = await registry.ensureIdentity(from, NOW_S * 1000);
    // B reads both tags before A's batch runs (D1 serialises the batches; the fake replays B's stale reads).
    const stale = new D1HandleRegistry(db.d1);
    // B's first two reads are stale (from = the identity, to = none); its final read after the batch is live.
    let n = 0;
    stale.identityOf = async (t: string) => (n++ < 2 ? (t === from ? identity : null) : registry.identityOf(t));
    expect(await registry.succeed(from, to)).toBe('moved');
    expect(await stale.succeed(from, to)).toBe('already');
    expect(n).toBe(3);
    expect(await registry.identityOf(to)).toBe(identity);
    expect(await registry.identityOf(from)).toBeNull();
  });

  it('keeps an identity the successor claimed a handle with after the check', async () => {
    const db = handlesD1();
    const registry = new D1HandleRegistry(db.d1);
    const tag = async (a: Address) => (await mapKeysOf(MAP_KEY))!.tag('account', a);
    const [from, to] = [await tag(PREVIOUS), await tag(SUCCESSOR)];
    await registry.ensureIdentity(from, NOW_S * 1000);
    const taken = await registry.ensureIdentity(to, NOW_S * 1000);
    // The handle lands between succeed's read of rowsOf(to) and its batch.
    const rowsOf = registry.rowsOf.bind(registry);
    registry.rowsOf = async (identity: string) => {
      const rows = await rowsOf(identity);
      insertHandle(db, { label: 'late', handle_id: '0x' + '03'.repeat(32), identity: taken });
      return rows;
    };
    expect(await registry.succeed(from, to)).toBe('successor_taken');
    expect(await registry.identityOf(to)).toBe(taken);
    expect(await registry.identityOf(from)).not.toBeNull();
  });
});

describe('the account succession record and the root (decision 0114)', () => {
  it('records the succession with the handles map, and answers the successor to a linked phone', async () => {
    const t = harness();
    await t.registry.ensureIdentity(await t.tag(PREVIOUS), NOW_S * 1000);
    expect((await t.post(wire(statement()))).body).toMatchObject({ ok: true, recorded: 'recorded' });
    expect(await t.get(PREVIOUS.toLowerCase())).toEqual({ status: 200, body: { ok: true, successor: SUCCESSOR } });
    expect(await t.get(SUCCESSOR)).toEqual({ status: 200, body: { ok: true, successor: null } });
    expect((await t.get('0x1234')).status).toBe(400);
  });

  it('refuses a second successor for one account, and an account succeeding two', async () => {
    const store = sqlSuccessionStore(sqlite());
    const [a, b, c] = ['0x' + 'aa'.repeat(20), '0x' + 'bb'.repeat(20), '0x' + 'cc'.repeat(20)];
    expect(await store.record(a, b, 1)).toBe('recorded');
    expect(await store.record(a.toUpperCase().replace('0X', '0x'), b, 2)).toBe('already');
    expect(await store.record(a, c, 3)).toBe('conflict');
    expect(await store.record(c, b, 4)).toBe('conflict');
    expect(await store.record(c, c, 5)).toBe('conflict');
    // A loop: b's successor cannot be a, nor any account that is a previous one already.
    expect(await store.record(b, a, 6)).toBe('conflict');
    expect(await store.previousOf(b)).toBe(a);
    expect(await store.successorOf(a)).toBe(b);
  });

  it('resolves an account to the first of its chain, itself without one, and fails closed', async () => {
    forgetRoots();
    const store = sqlSuccessionStore(sqlite());
    const [a, b, c] = ['0x' + 'a1'.repeat(20), '0x' + 'b1'.repeat(20), '0x' + 'c1'.repeat(20)];
    await store.record(a, b, 1);
    await store.record(b, c, 2);
    const env = { ENVIRONMENT: 'test' } as unknown as Env;
    expect(await accountRootOf(env, c, store, 10)).toBe(a);
    // The accounts that have moved answer as moved, not as roots.
    await expect(accountRootOf(env, b.toUpperCase().replace('0X', '0x'), store, 10)).rejects.toBeInstanceOf(AccountMovedError);
    await expect(accountRootOf(env, a, store, 10)).rejects.toBeInstanceOf(AccountMovedError);
    expect(await accountRootOf(env, '0x' + 'dd'.repeat(20), null)).toBe('0x' + 'dd'.repeat(20));
    const broken: AccountSuccessionPort = { ...store, previousOf: async () => Promise.reject(new Error('down')) };
    await expect(accountRootOf(env, '0x' + 'ee'.repeat(20), broken, 10)).rejects.toThrow('down');
    forgetRoots();
  });

  it("keys the KYC identity on the root, so a moved account keeps its record (a block included)", async () => {
    forgetRoots();
    const store = sqlSuccessionStore(sqlite());
    await store.record(PREVIOUS, SUCCESSOR, 1);
    const ns = { get: () => store, idFromName: () => 'id' } as unknown as Env['ACCOUNT_SUCCESSION_DO'];
    const env = { KYC_IDENTITY_KEY: 'k'.repeat(40), ACCOUNT_SUCCESSION_DO: ns, ENVIRONMENT: 'test' } as unknown as Env;
    const plain = { KYC_IDENTITY_KEY: 'k'.repeat(40), ENVIRONMENT: 'test' } as unknown as Env;
    expect(await kycIdentityOf(env, SUCCESSOR)).toBe(await kycIdentityOf(plain, PREVIOUS));
    expect(await kycIdentityOf(plain, SUCCESSOR)).not.toBe(await kycIdentityOf(plain, PREVIOUS));
    forgetRoots();
  });
});

describe('the successor and the moved account (decision 0114, review round 1)', () => {
  it("refuses a successor that holds a KYC record or listings of its own, before anything is written (no block escape)", async () => {
    for (const held of ['kyc', 'work'] as const) {
      const t = harness({}, GENERATIONS, async () => held);
      await t.registry.ensureIdentity(await t.tag(PREVIOUS), NOW_S * 1000);
      expect(await t.post(wire(statement()))).toMatchObject({ status: 409, body: { error: 'successor_has_records', records: held } });
      expect(await t.successions.previousOf(SUCCESSOR)).toBeNull();
      expect(await t.registry.identityOf(await t.tag(SUCCESSOR))).toBeNull();
    }
    // A store that cannot be read: 503, nothing written.
    const down = harness({}, GENERATIONS, async () => Promise.reject(new Error('kyc down')));
    expect(await down.post(wire(statement()))).toMatchObject({ status: 503, body: { error: 'succession_unavailable' } });
    expect(await down.successions.previousOf(SUCCESSOR)).toBeNull();
  });

  it('answers a repeat of a recorded succession without the successor checks, which its own records would now fail', async () => {
    let calls = 0;
    const t = harness({}, GENERATIONS, async () => (calls++ === 0 ? null : 'kyc'));
    expect((await t.post(wire(statement()))).body).toMatchObject({ ok: true, recorded: 'recorded' });
    expect((await t.post(wire(statement()))).body).toMatchObject({ ok: true, recorded: 'already' });
  });

  it('refuses the moved account on every root-keyed route (409 account_moved), and fails closed on a store error', async () => {
    forgetRoots();
    const store = sqlSuccessionStore(sqlite());
    const [p, s2] = ['0x' + 'a2'.repeat(20), '0x' + 'b2'.repeat(20)];
    await store.record(p, s2, 1);
    const env = { ENVIRONMENT: 'test' } as unknown as Env;
    await expect(accountRootOf(env, p, store, 10)).rejects.toBeInstanceOf(AccountMovedError);
    expect(await accountRootOf(env, s2, store, 10)).toBe(p);
    const ns = (port: AccountSuccessionPort) => ({ get: () => port, idFromName: () => 'id' }) as unknown as Env['ACCOUNT_SUCCESSION_DO'];
    forgetRoots();
    expect(await rootRefusal({ ACCOUNT_SUCCESSION_DO: ns(store), ENVIRONMENT: 'staging' }, p)).toEqual({
      status: 409,
      body: { ok: false, error: 'account_moved', successor: s2 },
    });
    expect(await rootRefusal({ ACCOUNT_SUCCESSION_DO: ns(store), ENVIRONMENT: 'staging' }, s2)).toBeNull();
    const broken: AccountSuccessionPort = { ...store, successorOf: async () => Promise.reject(new Error('down')) };
    forgetRoots();
    expect(await rootRefusal({ ACCOUNT_SUCCESSION_DO: ns(broken), ENVIRONMENT: 'staging' }, '0x' + 'c2'.repeat(20))).toEqual({
      status: 503,
      body: { ok: false, error: 'succession_unavailable' },
    });
    forgetRoots();
  });

  it('remembers "no predecessor" for seconds only, so a succession written in another isolate takes over fast', async () => {
    forgetRoots();
    const store = sqlSuccessionStore(sqlite());
    const [p, s2] = ['0x' + 'a3'.repeat(20), '0x' + 'b3'.repeat(20)];
    const env = { ENVIRONMENT: 'test' } as unknown as Env;
    expect(await accountRootOf(env, s2, store, 1_000)).toBe(s2);
    await store.record(p, s2, 2);
    expect(await accountRootOf(env, s2, store, 2_000)).toBe(s2); // within the open TTL
    expect(await accountRootOf(env, s2, store, 7_000)).toBe(p); // past it
    forgetRoots();
  });
});
