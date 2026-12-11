// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The handle registry's authenticated routes and the anchor relay (workspace
 * decision 0086, rules 3 to 9; runbook step 3), on node:sqlite with the real
 * migrations and an in-memory anchor that checks every signature as the
 * contract does. The phone's side is played with the shared fixture's keys:
 * the epoch 0 and epoch 1 handle keys and meta-addresses, and its stealth
 * vectors under the fixture factory. The console is recorded: no line may
 * carry a label, an account or an inbox id.
 */

import { DatabaseSync } from 'node:sqlite';

import { p256 } from '@noble/curves/p256';
import { Hono } from 'hono';
import { getAddress, hexToBytes, sha256, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHandlesRoutes } from '../src/routes/handles.js';
import { createHandlesWriteRoutes, REGISTRAR_SENDS_PER_DAY } from '../src/routes/handlesWrite.js';
import { forgetRoots, sqlSuccessionStore, type AccountSuccessionPort, type SuccessionSql } from '../src/services/accountSuccession.js';
import { skipsGate, VERIFIED_TTL_S } from '../src/services/handles/config.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { TIER } from '../src/services/ceremony.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { AnchorRevert, CHANGE_KIND, codeBefore, contractRevert, RegistrarSendUncertain, type CodeReader } from '../src/services/handles/anchor.js';
import { readRebindPending, readReportBanned, rebindPendingOn } from '../src/services/handles/binding.js';
import { DEPLOYMENTS_BY_CHAIN } from '../src/chain/deployments.js';
import { mapKeysOf } from '../src/services/handles/mapKey.js';
import { handleIdOf } from '../src/services/handles/grammar.js';
import { D1HandleRegistry, RegistryConflict } from '../src/services/handles/registry.js';
import { runRelay, TRANSIENT_BACKOFF_MS } from '../src/services/handles/relay.js';
import { D1HandleStore } from '../src/services/handles/store.js';
import { registrySigner, signAnchor, signRegistry } from '../src/services/handles/typedData.js';
import type { ReplayStore } from '../src/services/popReplayStore.js';
import { popAth } from '../src/services/sessionAttestation.js';
import fixture from './fixtures/handles/handleAnchorTypes.json';
import { handlesD1, insertHandle } from './fixtures/handles/d1.js';
import { b64, jpeg, SECRET, unb64 } from './fixtures/handles/jpeg.js';
import { memoryAnchor, queueChange, TEST_ANCHOR, type MemoryAnchor } from './fixtures/handles/memoryAnchor.js';
import v2 from './fixtures/sdk-attestations-v2.json';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

const ACCOUNT = v2.account as Address;
const ORIGIN = v2.origin;
const IP = '203.0.113.9';
const MAP_KEY = '5a'.repeat(32);
/** The statement key (a test key, never the registrar's). */
const STATEMENT_KEY = `0x${'7b'.repeat(32)}` as Hex;
const statementKey = privateKeyToAccount(STATEMENT_KEY);
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: ACCOUNT, tier: TIER.High };
const owner0 = privateKeyToAccount(fixture.keys.owner.privateKey as Hex);
const owner1 = privateKeyToAccount(fixture.keys.newOwner.privateKey as Hex);
const META0 = fixture.epochs[0]!.metaAddress as Hex;
const META1 = fixture.epochs[1]!.metaAddress as Hex;
const INBOX = 'ab'.repeat(32);

// ── the session (a copy of vaultRoutes.test.ts's proof signer) ──────────────

function b64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const b64urlJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
function signProof(htm: string, htu: string, token: string, nowMs: number): string {
  const priv = hexToBytes(v2.devicePrivateKey as Hex);
  const pub = p256.getPublicKey(priv, false);
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256', x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)) } };
  const payload = { htm, htu, iat: Math.floor(nowMs / 1000), jti: b64url(crypto.getRandomValues(new Uint8Array(16))), ath: popAth(token) };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const sig = p256.sign(hexToBytes(sha256(new TextEncoder().encode(input))), priv);
  return `${input}.${b64url(sig.toCompactRawBytes())}`;
}
function memoryReplay(): ReplayStore {
  const seen = new Set<string>();
  return { claim: async (jkt, key) => (seen.has(`${jkt}|${key}`) ? false : (seen.add(`${jkt}|${key}`), true)) };
}

// ── the world ───────────────────────────────────────────────────────────────

let lines: string[];
beforeEach(() => {
  lines = [];
  const record = (...args: unknown[]) => void lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  vi.spyOn(console, 'log').mockImplementation(record);
  vi.spyOn(console, 'error').mockImplementation(record);
});
afterEach(() => vi.restoreAllMocks());

interface World {
  db: ReturnType<typeof handlesD1>;
  registry: D1HandleRegistry;
  anchor: MemoryAnchor;
  clock: { ms: number };
  post(path: string, body: Record<string, unknown>, o?: { slow?: boolean; env?: Record<string, unknown> }): Promise<Response>;
  get(path: string): Promise<Response>;
  relay(): Promise<void>;
  /** Move both clocks forward. */
  advance(ms: number): void;
}

/** A binding read's answer in the world: a value, or an error for a node that cannot answer. */
type Read = boolean | Error;
const answer = async (r: Read | undefined, fallback: boolean) => {
  if (r instanceof Error) throw r;
  return r ?? fallback;
};

function world(
  o: { authority?: AuthorityCheck; env?: Record<string, unknown>; anchor?: boolean; bound?: Read; rebindPending?: Read; reportBanned?: Read } = {},
): World {
  const db = handlesD1();
  const clock = { ms: v2.issuedAt + 1_000 };
  const chainClock = { now: Math.floor(clock.ms / 1000) };
  const anchor = memoryAnchor(chainClock);
  const registry = new D1HandleRegistry(db.d1);
  const replay = memoryReplay();
  const app = new Hono();
  app.route('/v1/handles', createHandlesRoutes({ now: () => clock.ms }));
  app.route(
    '/v1/handles',
    createHandlesWriteRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => clock.ms,
      authorityCheck: async () => o.authority ?? HIGH,
      authorityMemo: createAuthorityMemo({ edge: null }),
      replayStore: () => replay,
      registry: () => registry,
      chain: () => (o.anchor === false ? null : anchor),
      bound: () => answer(o.bound, true),
      rebindPending: () => answer(o.rebindPending, false),
      reportBanned: () => answer(o.reportBanned, false),
    }),
  );
  const env = (extra: Record<string, unknown> = {}) => ({
    ENVIRONMENT: 'staging',
    HANDLES_DB: db.d1,
    HANDLES_MAP_KEY: MAP_KEY,
    HANDLE_STATEMENT_KEY: STATEMENT_KEY,
    HANDLES_SKIP_UNBUILT_GATES: 'device-attestation,install-proof,locator-pin',
    HANDLES_RELAY_DELAY_S: '30,120',
    HANDLES_RELEASE_DELAY_S: '60,300',
    HANDLES_QUARANTINE_DAYS: '1',
    ...o.env,
    ...extra,
  });
  return {
    db,
    registry,
    anchor,
    clock,
    post(path, body, p = {}) {
      const url = `${ORIGIN}/v1/handles${path}`;
      // The claim is slow (a co-signing route, review 2026-11-19 L7); `slow: false` sends it fast.
      const token = (p.slow ?? path === '/claim') ? v2.tokens.p256.slow : v2.tokens.p256.fast;
      return Promise.resolve(
        app.request(
          url,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'cf-connecting-ip': IP, authorization: `DPoP ${token}`, dpop: signProof('POST', url, token, clock.ms) },
            body: JSON.stringify({ account: ACCOUNT, ...body }),
          },
          env(p.env) as never,
        ),
      );
    },
    get(path) {
      return Promise.resolve(app.request(`${ORIGIN}/v1/handles${path}`, { headers: { 'cf-connecting-ip': IP } }, env() as never));
    },
    async relay() {
      await runRelay(registry, anchor, clock.ms);
    },
    advance(ms) {
      clock.ms += ms;
      chainClock.now = Math.floor(clock.ms / 1000);
    },
  };
}

const nonce = () => `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')}` as Hex;
const exp = (w: World) => Math.floor(w.clock.ms / 1000) + 300;

/** The phone's claim body for `label` with `key` and `meta`, at the anchor's next serial. */
async function claimBody(w: World, label: string, key = owner0, meta = META0) {
  const handleId = handleIdOf(label);
  const n = nonce();
  const expiresAt = exp(w);
  const rec = await w.anchor.record(handleId);
  const serial = rec.serial + 1;
  return {
    label,
    owner: key.address,
    metaAddress: meta,
    nonce: n,
    expiresAt,
    signature: await signRegistry(key, 84532, 'RegistryClaim', { label, handleId, owner: key.address, metaAddress: meta, nonce: n, expiresAt: BigInt(expiresAt) }),
    serial,
    ownerClaimSignature: await signAnchor(key, 84532, TEST_ANCHOR, 'OwnerClaim', { handleId, metaAddress: meta, serial: BigInt(serial) }),
  };
}

async function claimed(w: World, label = 'ana') {
  const res = await w.post('/claim', await claimBody(w, label));
  expect(res.status).toBe(201);
  w.advance(121_000);
  await w.relay(); // sends the claim
  await w.relay(); // reads its receipt: on chain
}

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const logged = () => lines.join('\n').toLowerCase();

// ── claim and the relay ─────────────────────────────────────────────────────

describe('POST /v1/handles/claim and the relay', () => {
  it('queues the claim, answers it unchecked, then lands it on the anchor after the delay', async () => {
    const w = world();
    const res = await w.post('/claim', await claimBody(w, 'ana'));
    expect(res.status).toBe(201);
    expect(await json(res)).toEqual({
      ok: true,
      label: 'ana',
      handleId: handleIdOf('ana'),
      serial: 1,
      owner: owner0.address,
      metaAddress: META0,
      schemeId: 1,
      onChain: false,
    });
    expect(await json(await w.get('/ana'))).toMatchObject({ onChain: false, owner: owner0.address });

    await w.relay(); // not due yet (30 to 120 s)
    expect(w.anchor.sent).toEqual([]);
    w.advance(121_000);
    await w.relay();
    expect(w.anchor.sent.map((s) => s.functionName)).toEqual(['claim']);
    expect((await w.anchor.record(handleIdOf('ana'))).owner).toBe(owner0.address);
    await w.relay(); // the receipt
    expect(await json(await w.get('/ana'))).toMatchObject({ onChain: true });
    const mine = await json(await w.post('/mine', {}));
    expect(mine.handles).toEqual([expect.objectContaining({ label: 'ana', state: 'active', onChain: true, discoverable: false })]);
    expect(logged()).not.toContain('"ana"');
    expect(logged()).not.toContain(ACCOUNT.toLowerCase());
  });

  it('never marks a claim on chain on a receipt alone: a mined transaction that left the anchor unchanged is sent again (2026-11-22)', async () => {
    const w = world();
    expect((await w.post('/claim', await claimBody(w, 'ana'))).status).toBe(201);
    w.anchor.mineNothing = true;
    w.advance(121_000);
    await w.relay(); // sent, mined, nothing changed
    expect(w.anchor.sent.map((s) => s.functionName)).toEqual(['claim']);
    await w.relay(); // the receipt says success; the record says otherwise
    expect(await json(await w.get('/ana'))).toMatchObject({ onChain: false });
    const [job] = await w.registry.jobsOf(handleIdOf('ana'));
    expect(job).toMatchObject({ state: 'queued', attempts: 1, error: 'not_landed' });

    w.anchor.mineNothing = false;
    w.advance(61_000);
    await w.relay(); // sent again, and it lands
    expect(w.anchor.sent.map((s) => s.functionName)).toEqual(['claim', 'claim']);
    await w.relay();
    expect(await json(await w.get('/ana'))).toMatchObject({ onChain: true });
  });

  it("waits the deployment gap, then the drawn delay after it, when the account was deployed within it or the node cannot say (review 2026-11-19, M4)", async () => {
    for (const deployed of ['recent', 'unknown'] as const) {
      const w = world({ env: { HANDLES_DEPLOY_GAP_S: '3600' } });
      w.anchor.deployedAt.set(ACCOUNT.toLowerCase(), deployed === 'recent' ? w.anchor.clock.now - 600 : null);
      expect((await w.post('/claim', await claimBody(w, 'ana'))).status).toBe(201);
      w.advance(121_000); // past the drawn 30 to 120 s
      await w.relay();
      expect(w.anchor.sent, deployed).toEqual([]);
      // At the gap's end and short of the least draw after it: still waiting (the delay adds to the gap).
      w.advance(3_600_000 + 29_000 - 121_000);
      await w.relay();
      expect(w.anchor.sent, deployed).toEqual([]);
      w.advance(92_000); // the gap plus 121 s: past the longest draw
      await w.relay();
      expect(w.anchor.sent.map((s) => s.functionName), deployed).toEqual(['claim']);
    }
  });

  it('keeps the drawn delay alone for an account deployed before the gap, or with the gap set to 0', async () => {
    for (const env of [{ HANDLES_DEPLOY_GAP_S: '3600' }, { HANDLES_DEPLOY_GAP_S: '0' }]) {
      const w = world({ env });
      w.anchor.deployedAt.set(ACCOUNT.toLowerCase(), env.HANDLES_DEPLOY_GAP_S === '0' ? w.anchor.clock.now - 10 : w.anchor.clock.now - 7200);
      expect((await w.post('/claim', await claimBody(w, 'ana'))).status).toBe(201);
      w.advance(121_000);
      await w.relay();
      expect(w.anchor.sent.map((s) => s.functionName)).toEqual(['claim']);
    }
  });

  it('reads the deployment at a block old enough, at the measured block time, and fails toward the gap', async () => {
    const account = '0x00000000000000000000000000000000000000aa' as Address;
    // 200 ms blocks: 1,000 blocks span 200 s; an hour is 18,000 blocks back, plus one.
    const reader = (o: { deployedAtBlock: bigint; spanS?: bigint; throwAt?: 'code' }): CodeReader & { codeAt: bigint[] } => {
      const head = 1_000_000n;
      const ts = (n: bigint) => 1_800_000_000n - ((head - n) * (o.spanS ?? 200n)) / 1_000n;
      const codeAt: bigint[] = [];
      return {
        codeAt,
        async getBlock(args) {
          const n = 'blockNumber' in args ? args.blockNumber : head;
          return { number: n, timestamp: ts(n) };
        },
        async getCode({ blockNumber }) {
          codeAt.push(blockNumber);
          if (o.throwAt === 'code') throw new Error('missing trie node');
          return blockNumber >= o.deployedAtBlock ? '0x6080' : undefined;
        },
      };
    };
    const old = reader({ deployedAtBlock: 900_000n });
    expect(await codeBefore(old, account, 3600)).toBe(true);
    expect(old.codeAt).toEqual([1_000_000n - 18_001n]);
    expect(await codeBefore(reader({ deployedAtBlock: 999_000n }), account, 3600)).toBe(false);
    await expect(codeBefore(reader({ deployedAtBlock: 0n, throwAt: 'code' }), account, 3600)).rejects.toThrow();
    // Slow blocks (2,000 s each): three blocks back already cover the hour.
    expect(await codeBefore(reader({ deployedAtBlock: 0n, spanS: 2_000_000n }), account, 3600)).toBe(true);
    expect(await codeBefore(reader({ deployedAtBlock: 0n }), account, 0)).toBe(true);
  });

  it('refuses a fast token: the claim ends in the registrar\'s signature (rules/cofferdam-identity.md, review 2026-11-19 L7)', async () => {
    const w = world();
    const res = await w.post('/claim', await claimBody(w, 'ana'), { slow: false });
    expect(res.status).toBe(401);
    expect(await json(res)).toMatchObject({ error: 'step_up_required' });
    expect(await w.registry.row('ana')).toBeNull();
  });

  it('refuses a bad registry signature, an owner claim over another serial, a reserved and a taken label, and a second handle', async () => {
    const w = world();
    const body = await claimBody(w, 'ana');
    expect(await json(await w.post('/claim', { ...body, signature: (await claimBody(w, 'bob')).signature }))).toMatchObject({ error: 'bad_signature' });
    const r = await w.post('/claim', { ...(await claimBody(w, 'ana')), serial: 2 });
    expect(r.status).toBe(401); // the owner's signature is over serial 1
    expect((await w.post('/claim', await claimBody(w, 'support'))).status).toBe(409);
    expect((await w.post('/claim', body)).status).toBe(201);
    expect(await json(await w.post('/claim', body))).toMatchObject({ error: 'identity_has_handle' });
  });

  it('answers serial_mismatch with the expected serial when the anchor moved', async () => {
    const w = world();
    const id = handleIdOf('ana');
    w.anchor.records.set(id, { ...(await w.anchor.record(id)), serial: 3, releasedAt: 1 });
    const body = await claimBody(w, 'ana'); // signs serial 4
    const stale = { ...body, serial: 2, ownerClaimSignature: await signAnchor(owner0, 84532, TEST_ANCHOR, 'OwnerClaim', { handleId: id, metaAddress: META0, serial: 2n }) };
    expect(await json(await w.post('/claim', stale))).toMatchObject({ error: 'serial_mismatch', serial: 4 });
  });

  it('refuses a replayed request nonce', async () => {
    const w = world();
    const body = await claimBody(w, 'ana');
    expect((await w.post('/claim', body)).status).toBe(201);
    // Another identity could not reuse it either: the nonce is spent.
    await w.registry.takeNonce(nonce(), w.clock.ms + 1000);
    expect(await w.registry.takeNonce(body.nonce, w.clock.ms + 1000)).toBe(false);
  });

  it('drops a claim the anchor refuses for good, freeing the label', async () => {
    const w = world();
    expect((await w.post('/claim', await claimBody(w, 'ana'))).status).toBe(201);
    const id = handleIdOf('ana');
    w.anchor.records.set(id, { ...(await w.anchor.record(id)), owner: owner1.address, serial: 1 });
    w.advance(121_000);
    await w.relay();
    expect((await w.get('/ana')).status).toBe(404);
    expect((await w.registry.jobsOf(id))[0]).toMatchObject({ state: 'failed', error: 'owned' });
  });

  it('answers 503 anchor_unconfigured with no anchor, and 503 for the map key and the unbuilt gates', async () => {
    expect(await json(await world({ anchor: false }).post('/claim', {}))).toMatchObject({ error: 'anchor_unconfigured' });
    const w = world();
    expect(await json(await w.post('/claim', await claimBody(w, 'ana'), { env: { HANDLES_MAP_KEY: undefined } }))).toMatchObject({ error: 'handles_map_key_unprovisioned' });
    expect(await json(await w.post('/claim', await claimBody(w, 'ana'), { env: { HANDLES_SKIP_UNBUILT_GATES: 'locator-pin' } }))).toMatchObject({ error: 'device_attestation_unbuilt' });
    expect(await json(await w.post('/claim', await claimBody(w, 'ana'), { env: { ENVIRONMENT: 'production' } }))).toMatchObject({ error: 'device_attestation_unbuilt' });
  });

  it('refuses an account whose session key is not an active High', async () => {
    const w = world({ authority: { status: 'active', authorityId: 0, module: ACCOUNT, tier: TIER.Partner } });
    expect(await json(await w.post('/claim', await claimBody(w, 'ana')))).toMatchObject({ error: 'attestation_rejected', reason: 'authority' });
  });
});

// ── the hold (q20) ──────────────────────────────────────────────────────────

describe('an account that moved to a new generation (workspace decision 0114)', () => {
  function successions(): AccountSuccessionPort {
    const db = new DatabaseSync(':memory:');
    const sql: SuccessionSql = {
      exec(query, ...bindings) {
        const rows = db.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      },
    };
    return sqlSuccessionStore(sql);
  }

  it('is refused with 409 account_moved and the successor, and gets no fresh identity of its own', async () => {
    forgetRoots();
    const store = successions();
    const successor = '0x' + 'b7'.repeat(20);
    await store.record(ACCOUNT.toLowerCase(), successor, 1);
    const ns = { get: () => store, idFromName: () => 'id' };
    const w = world({ env: { ACCOUNT_SUCCESSION_DO: ns } });
    const res = await w.post('/mine', {});
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ ok: false, error: 'account_moved', successor });
    const minted = await w.db.d1.prepare('SELECT COUNT(*) AS n FROM identity_accounts').first<{ n: number }>();
    expect(minted?.n).toBe(0);
    forgetRoots();
  });

  it('serves an account with no succession as before', async () => {
    forgetRoots();
    const ns = { get: () => successions(), idFromName: () => 'id' };
    const res = await world({ env: { ACCOUNT_SUCCESSION_DO: ns } }).post('/mine', {});
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ ok: true, handles: [] });
    forgetRoots();
  });
});

describe('POST /v1/handles/hold', () => {
  async function holdBody(w: World, label: string) {
    const b = await claimBody(w, label);
    return { label, owner: b.owner, metaAddress: b.metaAddress, nonce: b.nonce, expiresAt: b.expiresAt, signature: b.signature };
  }

  it('holds a label for 14 days, answers it taken and absent, then the claim takes it', async () => {
    const w = world();
    const res = await w.post('/hold', await holdBody(w, 'ana'));
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ state: 'held', heldUntil: w.clock.ms + 14 * 86_400_000 });
    expect(await json(await w.get('/ana/available'))).toMatchObject({ available: false, reason: 'taken' });
    expect((await w.get('/ana')).status).toBe(404);
    expect((await w.post('/claim', await claimBody(w, 'ana'))).status).toBe(201);
    const log = w.db.sqlite.prepare('SELECT outcome FROM handle_holds').all();
    expect(log).toEqual([{ outcome: 'claimed' }]);
  });

  it("replaces the identity's earlier hold, refuses a label another holds, and blocks a relapse for 30 days", async () => {
    const w = world();
    await w.post('/hold', await holdBody(w, 'ana'));
    expect((await w.post('/hold', await holdBody(w, 'bob'))).status).toBe(201);
    expect(await json(await w.get('/ana/available'))).toMatchObject({ available: true });
    // Bob's hold lapses (the session's token lives a day, so the clock is moved in the table instead).
    w.db.sqlite.prepare("UPDATE handles SET held_until = ? WHERE label = 'bob'").run(w.clock.ms - 1);
    w.db.sqlite.prepare("UPDATE handle_holds SET held_until = ? WHERE label = 'bob'").run(w.clock.ms - 1);
    await new D1HandleStore(w.db.d1).sweep(w.clock.ms);
    expect(await json(await w.get('/bob/available'))).toMatchObject({ available: true });
    const again = await json(await w.post('/hold', await holdBody(w, 'bob')));
    expect(again).toMatchObject({ error: 'relapse' });
  });

  it('refuses a hold once the identity has an active handle', async () => {
    const w = world();
    await claimed(w, 'ana');
    expect(await json(await w.post('/hold', await holdBody(w, 'bob')))).toMatchObject({ error: 'identity_has_handle' });
  });
});

// ── discovery (rule 6) ──────────────────────────────────────────────────────

describe('discovery, search and inbox', () => {
  async function discoverable(w: World, on: boolean, key = owner0) {
    const n = nonce();
    const expiresAt = exp(w);
    const inboxId = on ? INBOX : '';
    const signature = await signRegistry(key, 84532, 'SetDiscoverable', {
      handleId: handleIdOf('ana'),
      serial: 1n,
      discoverable: on,
      inboxId,
      nonce: n,
      expiresAt: BigInt(expiresAt),
    });
    return w.post('/ana/discoverable', { discoverable: on, inboxId, nonce: n, expiresAt, signature });
  }

  it('is off by default; on, search and inbox find it; off again, both answer as absent', async () => {
    const w = world();
    await claimed(w);
    expect(await json(await w.get('/search?q=an'))).toMatchObject({ error: 'bad_query' });
    expect(await json(await w.get('/search?q=ana'))).toEqual({ ok: true, results: [] });
    expect((await w.get('/ana/inbox')).status).toBe(404);
    expect((await discoverable(w, true)).status).toBe(200);
    expect(await json(await w.get('/search?q=@ANa'))).toEqual({ ok: true, results: [{ label: 'ana', inboxId: INBOX }] });
    expect(await json(await w.get('/ana/inbox'))).toEqual({ ok: true, label: 'ana', inboxId: INBOX });
    expect((await discoverable(w, false)).status).toBe(200);
    expect((await w.get('/ana/inbox')).status).toBe(404);
    expect(logged()).not.toContain(INBOX);
  });

  it('refuses a request signed by any key but the pinned one', async () => {
    const w = world();
    await claimed(w);
    expect(await json(await discoverable(w, true, owner1))).toMatchObject({ error: 'bad_signature' });
  });

  it('turns discovery off on the High session alone, without the handle key or the install proof (q19, review 2026-11-19 L4)', async () => {
    const w = world();
    await claimed(w);
    expect((await discoverable(w, true)).status).toBe(200);
    const noProof = { HANDLES_SKIP_UNBUILT_GATES: 'device-attestation,locator-pin' };
    // On still needs the install proof and the handle key.
    expect(await json(await w.post('/ana/discoverable', { discoverable: true, inboxId: INBOX }, { env: noProof }))).toMatchObject({ error: 'install_proof_unbuilt' });
    expect(await json(await w.post('/ana/discoverable', { discoverable: true, inboxId: INBOX }))).toMatchObject({ error: 'bad_request' });
    // A stale key's signature on an off request is still checked when sent.
    expect(await json(await discoverable(w, false, owner1))).toMatchObject({ error: 'bad_signature' });
    expect((await w.get('/ana/inbox')).status).toBe(200);
    // Off with no signature, and no install proof on this deployment.
    expect(await json(await w.post('/ana/discoverable', { discoverable: false, inboxId: '' }, { env: noProof }))).toEqual({ ok: true, discoverable: false });
    expect((await w.get('/ana/inbox')).status).toBe(404);
    // Only the identity's own handle.
    expect((await w.post('/bob/discoverable', { discoverable: false, inboxId: '' })).status).toBe(404);
  });
});

// ── the handle photo (the founder, 2026-12-02) ─────────────────────────────

describe('the handle photo', () => {
  const PHOTO = b64(jpeg());
  const KEPT = b64(jpeg({ exif: false, comment: false }));
  const photoShown = async (w: World) => ((await json(await w.post('/mine', {}))).handles as { photoShown: boolean }[])[0]!.photoShown;

  it('is off by default; on, the plain lookup shows it without its metadata, without discovery and without a handle-key signature; null hides it', async () => {
    const w = world();
    await claimed(w);
    expect(await photoShown(w)).toBe(false);
    expect((await w.get('/ana/photo')).status).toBe(404);

    const on = await w.post('/ana/photo', { photo: PHOTO });
    expect(on.status).toBe(200);
    expect(on.headers.get('cache-control')).toBe('no-store');
    expect(await json(on)).toEqual({ ok: true, photoShown: true });
    expect(await photoShown(w)).toBe(true);
    // Discovery is still off (its own setting); the photo answers anyway.
    expect((await w.get('/ana/inbox')).status).toBe(404);
    const read = await w.get('/@Ana/photo');
    expect(read.headers.get('cache-control')).toBe('no-store');
    const body = await json(read);
    expect(body).toEqual({ ok: true, label: 'ana', photo: KEPT });
    expect(String.fromCharCode(...unb64(body.photo as string))).not.toContain(SECRET);

    expect(await json(await w.post('/ana/photo', { photo: null }))).toEqual({ ok: true, photoShown: false });
    expect(await photoShown(w)).toBe(false);
    expect((await w.get('/ana/photo')).status).toBe(404);

    // The log names the route and the switch only.
    expect(lines).toContain(JSON.stringify({ kind: 'handles', route: 'photo', on: true }));
    expect(lines).toContain(JSON.stringify({ kind: 'handles', route: 'photo', on: false }));
    expect(logged()).not.toContain('"ana"');
    expect(logged()).not.toContain(ACCOUNT.toLowerCase());
    expect(logged()).not.toContain(PHOTO.slice(0, 40).toLowerCase());
    expect(logged()).not.toContain(KEPT.slice(0, 40).toLowerCase());
  });

  it('needs the install proof to turn it on, never to turn it off (decision 0113 question 3)', async () => {
    const w = world();
    await claimed(w);
    const noProof = { HANDLES_SKIP_UNBUILT_GATES: 'device-attestation,locator-pin' };
    expect(await json(await w.post('/ana/photo', { photo: PHOTO }, { env: noProof }))).toMatchObject({ error: 'install_proof_unbuilt' });
    expect((await w.get('/ana/photo')).status).toBe(404);
    expect((await w.post('/ana/photo', { photo: PHOTO })).status).toBe(200);
    expect(await json(await w.post('/ana/photo', { photo: null }, { env: noProof }))).toEqual({ ok: true, photoShown: false });
    expect((await w.get('/ana/photo')).status).toBe(404);
  });

  it('refuses a photo that is not base64 of a 16 x 16 JPEG of at most 2,048 bytes, and a missing field', async () => {
    const w = world();
    await claimed(w);
    const big = jpeg({ scan: 2048 });
    for (const photo of [
      b64(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13)), // PNG
      b64(jpeg({ width: 32, height: 32 })),
      b64(big),
      `data:image/jpeg;base64,${PHOTO}`,
      'not base64!',
      '',
      16,
      true,
      undefined,
    ]) {
      const res = await w.post('/ana/photo', { photo });
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({ ok: false, error: 'bad_request', field: 'photo' });
    }
    expect(await photoShown(w)).toBe(false);
  });

  it("refuses someone else's row, a held row and a label nobody holds with 404, and changes nothing", async () => {
    const w = world();
    await claimed(w);
    insertHandle(w.db, { label: 'bob', handle_id: handleIdOf('bob'), identity: 'someone-else', owner: owner1.address.toLowerCase() });
    for (const label of ['bob', 'nobody']) {
      expect(await json(await w.post(`/${label}/photo`, { photo: PHOTO }))).toEqual({ ok: false, error: 'not_found' });
      expect(await json(await w.post(`/${label}/photo`, { photo: null }))).toEqual({ ok: false, error: 'not_found' });
    }
    expect(w.db.sqlite.prepare("SELECT photo FROM handles WHERE label = 'bob'").get()).toEqual({ photo: null });

    const h = world();
    const hold = await claimBody(h, 'cleo');
    expect((await h.post('/hold', { label: 'cleo', owner: hold.owner, metaAddress: hold.metaAddress, nonce: hold.nonce, expiresAt: hold.expiresAt, signature: hold.signature })).status).toBe(201);
    expect(await json(await h.post('/cleo/photo', { photo: PHOTO }))).toEqual({ ok: false, error: 'not_found' });
    expect(h.db.sqlite.prepare("SELECT state, photo FROM handles WHERE label = 'cleo'").get()).toEqual({ state: 'held', photo: null });
  });

  it('is cleared when the label is released', async () => {
    const w = world();
    await claimed(w);
    expect((await w.post('/ana/photo', { photo: PHOTO })).status).toBe(200);
    const n = nonce();
    const expiresAt = exp(w);
    const signature = await signRegistry(owner0, 84532, 'ReleaseHandle', { handleId: handleIdOf('ana'), serial: 1n, nonce: n, expiresAt: BigInt(expiresAt) });
    expect((await w.post('/ana/release', { nonce: n, expiresAt, signature, ...(await releaseSig(w, 'ana')) }, { slow: true })).status).toBe(200);
    expect((await w.get('/ana/photo')).status).toBe(404);
    expect(w.db.sqlite.prepare("SELECT state, photo FROM handles WHERE label = 'ana'").get()).toEqual({ state: 'releasing', photo: null });
    expect(await json(await w.post('/ana/photo', { photo: PHOTO }))).toEqual({ ok: false, error: 'not_found' });
  });

  it('is cleared from the old label by a rename, and the new label starts with it off', async () => {
    const w = world();
    await claimed(w);
    expect((await w.post('/ana/photo', { photo: PHOTO })).status).toBe(200);
    const n = nonce();
    const expiresAt = exp(w);
    const message = { handleId: handleIdOf('ana'), serial: 1n, newLabel: 'ana-b', newHandleId: handleIdOf('ana-b'), newOwner: owner1.address, newMetaAddress: META1, nonce: n, expiresAt: BigInt(expiresAt) };
    const claim = await claimBody(w, 'ana-b', owner1, META1);
    const res = await w.post(
      '/ana/rename',
      {
        newLabel: 'ana-b',
        newOwner: owner1.address,
        newMetaAddress: META1,
        nonce: n,
        expiresAt,
        signature: await signRegistry(owner0, 84532, 'RenameHandle', message),
        claim: { nonce: claim.nonce, expiresAt: claim.expiresAt, signature: claim.signature, serial: claim.serial, ownerClaimSignature: claim.ownerClaimSignature },
        ...(await releaseSig(w, 'ana')),
      },
      { slow: true },
    );
    expect(res.status).toBe(201);
    expect((await w.get('/ana/photo')).status).toBe(404);
    expect((await w.get('/ana-b/photo')).status).toBe(404);
    expect(w.db.sqlite.prepare("SELECT label, state, photo FROM handles ORDER BY label").all()).toEqual([
      { label: 'ana', state: 'releasing', photo: null },
      { label: 'ana-b', state: 'active', photo: null },
    ]);
    const mine = (await json(await w.post('/mine', {}))).handles as { label: string; photoShown: boolean }[];
    expect(mine.map((r) => [r.label, r.photoShown])).toEqual([
      ['ana', false],
      ['ana-b', false],
    ]);
  });
});

// ── addresses (rule 5, q18) ─────────────────────────────────────────────────

describe('POST /v1/handles/:label/addresses', () => {
  async function selfBody(w: World, v = fixture.stealth.vectors[0]!, meta = fixture.stealth.metaAddress as Hex, key = owner0) {
    const n = nonce();
    const expiresAt = exp(w);
    const message = {
      handleId: handleIdOf('ana'),
      serial: 1n,
      account: getAddress(v.account),
      ephemeralPublicKey: v.ephemeralPublicKey as Hex,
      sharedSecretHash: v.sharedSecretHash as Hex,
      metaAddress: meta,
      nonce: n,
      expiresAt: BigInt(expiresAt),
    };
    return {
      address: v.account,
      ephemeralPublicKey: v.ephemeralPublicKey,
      sharedSecretHash: v.sharedSecretHash,
      metaAddress: meta,
      nonce: n,
      expiresAt,
      signature: await signRegistry(key, 84532, 'RegisterAddress', message),
    };
  }

  it("watches an address that is the meta-address's for h, sealed, once", async () => {
    const w = world();
    expect(fixture.stealth.metaAddress).toBe(META0);
    await claimed(w);
    const res = await w.post('/ana/addresses', await selfBody(w));
    expect(res.status).toBe(201);
    const row = w.db.sqlite.prepare('SELECT address, source, length(sealed) AS n FROM watched_addresses').get() as Record<string, unknown>;
    expect(row).toEqual({ address: fixture.stealth.vectors[0]!.account.toLowerCase(), source: 'own', n: 12 + 132 + 16 });
    expect((await w.post('/ana/addresses', await selfBody(w))).status).toBe(200);
  });

  it('keeps the identity and the handle id of a watched address as keyed tags, never joinable to the registry rows (review 2026-11-19, M3)', async () => {
    const w = world();
    await claimed(w);
    expect((await w.post('/ana/addresses', await selfBody(w))).status).toBe(201);
    const handle = w.db.sqlite.prepare("SELECT identity, handle_id FROM handles WHERE label = 'ana'").get() as { identity: string; handle_id: string };
    const watched = w.db.sqlite.prepare('SELECT identity, handle_id FROM watched_addresses').get() as { identity: string; handle_id: string };
    expect(watched.identity).not.toBe(handle.identity);
    expect(watched.handle_id).not.toBe(handle.handle_id);
    const joined = w.db.sqlite
      .prepare('SELECT COUNT(*) AS n FROM watched_addresses w JOIN handles h ON w.identity = h.identity OR w.handle_id = h.handle_id')
      .get() as { n: number };
    expect(joined.n).toBe(0);
    const keys = (await mapKeysOf(MAP_KEY))!;
    expect(watched.identity).toBe(await keys.tag('watch-identity', handle.identity));
    expect(watched.handle_id).toBe(await keys.tag('watch-handle', handle.handle_id));
    // The same identity's second registration still answers ours.
    expect((await w.post('/ana/addresses', await selfBody(w))).status).toBe(200);
  });

  it("refuses an address that is not derived for h, a meta-address the identity never had, and another key's signature", async () => {
    const w = world();
    await claimed(w);
    const v = fixture.stealth.vectors[0]!;
    const other = fixture.stealth.vectors[1]!;
    expect(await json(await w.post('/ana/addresses', await selfBody(w, { ...v, sharedSecretHash: other.sharedSecretHash })))).toMatchObject({ error: 'not_derived' });
    expect(await json(await w.post('/ana/addresses', await selfBody(w, v, META1)))).toMatchObject({ error: 'not_your_meta_address' });
    expect(await json(await w.post('/ana/addresses', await selfBody(w, v, META0, owner1)))).toMatchObject({ error: 'bad_signature' });
  });
});

// ── release and rename (rule 7) ─────────────────────────────────────────────

async function releaseSig(w: World, label: string, key = owner0, deadline = Math.floor(w.clock.ms / 1000) + 9 * 86_400) {
  const id = handleIdOf(label);
  const rec = await w.anchor.record(id);
  return { anchorDeadline: deadline, releaseSignature: await signAnchor(key, 84532, TEST_ANCHOR, 'Release', { handleId: id, nonce: rec.nonce, deadline: BigInt(deadline) }) };
}

describe('release and rename', () => {
  it('releases: resolves to nothing at once, relays release then applyChange, then quarantines', async () => {
    const w = world();
    await claimed(w);
    const n = nonce();
    const expiresAt = exp(w);
    const signature = await signRegistry(owner0, 84532, 'ReleaseHandle', { handleId: handleIdOf('ana'), serial: 1n, nonce: n, expiresAt: BigInt(expiresAt) });
    const res = await w.post('/ana/release', { nonce: n, expiresAt, signature, ...(await releaseSig(w, 'ana')) }, { slow: true });
    expect(res.status).toBe(200);
    expect((await w.get('/ana')).status).toBe(404);
    w.advance(121_000);
    await w.relay();
    expect(w.anchor.sent.map((s) => s.functionName)).toEqual(['claim', 'release']);
    await w.relay(); // the receipt queues apply for the anchor's delay
    w.advance(601_000);
    await w.relay();
    await w.relay();
    expect(w.anchor.sent.map((s) => s.functionName)).toEqual(['claim', 'release', 'applyChange']);
    expect(w.db.sqlite.prepare("SELECT state, released_at IS NOT NULL AS r FROM handles WHERE label = 'ana'").get()).toEqual({ state: 'quarantined', r: 1 });
    expect(await json(await w.get('/ana/available'))).toMatchObject({ available: false });
    w.advance(86_400_000);
    expect(await json(await w.get('/ana/available'))).toMatchObject({ available: true });
  });

  it('refuses a release with a deadline that does not cover the relay delay', async () => {
    const w = world();
    await claimed(w);
    const n = nonce();
    const expiresAt = exp(w);
    const signature = await signRegistry(owner0, 84532, 'ReleaseHandle', { handleId: handleIdOf('ana'), serial: 1n, nonce: n, expiresAt: BigInt(expiresAt) });
    const short = await releaseSig(w, 'ana', owner0, Math.floor(w.clock.ms / 1000) + 3600);
    expect(await json(await w.post('/ana/release', { nonce: n, expiresAt, signature, ...short }, { slow: true }))).toMatchObject({ error: 'deadline_too_soon' });
  });

  it('renames: the new label claimed with the next epoch, the old one releasing, a same-identity statement, once in 30 days', async () => {
    const w = world();
    await claimed(w);
    const n = nonce();
    const expiresAt = exp(w);
    const message = {
      handleId: handleIdOf('ana'),
      serial: 1n,
      newLabel: 'ana-b',
      newHandleId: handleIdOf('ana-b'),
      newOwner: owner1.address,
      newMetaAddress: META1,
      nonce: n,
      expiresAt: BigInt(expiresAt),
    };
    const claim = await claimBody(w, 'ana-b', owner1, META1);
    const body = {
      newLabel: 'ana-b',
      newOwner: owner1.address,
      newMetaAddress: META1,
      nonce: n,
      expiresAt,
      signature: await signRegistry(owner0, 84532, 'RenameHandle', message),
      claim: { nonce: claim.nonce, expiresAt: claim.expiresAt, signature: claim.signature, serial: claim.serial, ownerClaimSignature: claim.ownerClaimSignature },
      ...(await releaseSig(w, 'ana')),
    };
    const res = await w.post('/ana/rename', body, { slow: true });
    expect(res.status).toBe(201);
    const out = await json(res);
    expect(out).toMatchObject({ label: 'ana-b', owner: owner1.address, onChain: false });
    const same = out.sameIdentity as { statement: Record<string, unknown>; signature: Hex };
    const signer = await registrySigner(84532, 'SameIdentity', { ...same.statement, newSerial: BigInt(same.statement.newSerial as number), issuedAt: BigInt(same.statement.issuedAt as number) }, same.signature);
    expect(signer).toBe(statementKey.address);
    expect(signer).not.toBe(w.anchor.registrar.address);
    expect((await w.get('/ana')).status).toBe(404);
    expect(await json(await w.get('/ana-b'))).toMatchObject({ onChain: false });
    // The release waits its own delay (60 to 300 s) and for the new label's claim to land.
    w.advance(301_000);
    await w.relay(); // the new claim is sent; the release waits for it
    expect(w.anchor.sent.map((s) => s.functionName)).toEqual(['claim', 'claim']);
    await w.relay(); // the new claim's receipt
    // A second rename within 30 days is refused (asked inside the slow session's life).
    expect(await json(await w.post('/ana-b/rename', body, { slow: true }))).toMatchObject({ error: 'rename_limit' });
    w.advance(601_000);
    await w.relay();
    expect(w.anchor.sent.map((s) => s.functionName)).toEqual(['claim', 'claim', 'release']);
  });
});

// ── the registrar's actions (rule 3, q15) ───────────────────────────────────

describe('hold, veto, advance and unfreeze', () => {
  it('holds a record, refuses a hold on a frozen or pending one, vetoes a pending change, and then refuses unfreeze', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    expect((await w.post('/ana/hold-record', { op: 'hold' }, { slow: true })).status).toBe(200);
    expect((await w.anchor.record(id)).frozenUntil).toBeGreaterThan(0);
    expect(await json(await w.post('/ana/hold-record', { op: 'hold' }, { slow: true }))).toMatchObject({ error: 'frozen' });
    expect((await w.post('/ana/hold-record', { op: 'renew' }, { slow: true })).status).toBe(200);
    // The freeze lapses (a short one, inside the slow session's life); a thief queues a transfer; the user vetoes it.
    w.anchor.records.set(id, { ...(await w.anchor.record(id)), frozenUntil: w.anchor.clock.now - 1 });
    queueChange(w.anchor, id, owner1.address);
    expect(await json(await w.post('/ana/hold-record', { op: 'hold' }, { slow: true }))).toMatchObject({ error: 'change_pending' });
    expect((await w.post('/ana/hold-record', { op: 'veto' }, { slow: true })).status).toBe(200);
    const rec = await w.anchor.record(id);
    expect(rec.pendingKind).toBe(CHANGE_KIND.None);
    const deadline = Math.floor(w.clock.ms / 1000) + 600;
    const ownerSignature = await signAnchor(owner0, 84532, TEST_ANCHOR, 'Unfreeze', { handleId: id, frozenUntil: BigInt(rec.frozenUntil), nonce: rec.nonce, deadline: BigInt(deadline) });
    expect(await json(await w.post('/ana/unfreeze', { frozenUntil: rec.frozenUntil, deadline, ownerSignature }, { slow: true }))).toMatchObject({ error: 'vetoed' });
  });

  it('lifts a hold that saw no veto, with the owner and the registrar', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    await w.post('/ana/hold-record', { op: 'hold' }, { slow: true });
    const rec = await w.anchor.record(id);
    const deadline = Math.floor(w.clock.ms / 1000) + 600;
    const ownerSignature = await signAnchor(owner0, 84532, TEST_ANCHOR, 'Unfreeze', { handleId: id, frozenUntil: BigInt(rec.frozenUntil), nonce: rec.nonce, deadline: BigInt(deadline) });
    expect((await w.post('/ana/unfreeze', { frozenUntil: rec.frozenUntil, deadline, ownerSignature }, { slow: true })).status).toBe(200);
    expect((await w.anchor.record(id)).frozenUntil).toBe(0);
  });

  it('adds the registrar to an advance signed by the old and new keys, open while frozen, and moves the row', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    await w.post('/ana/hold-record', { op: 'hold' }, { slow: true });
    const rec = await w.anchor.record(id);
    const deadline = Math.floor(w.clock.ms / 1000) + 600;
    const fields = { handleId: id, newMetaAddress: META1, nonce: rec.nonce, deadline: BigInt(deadline) };
    const body = {
      newOwner: owner1.address,
      newMetaAddress: META1,
      deadline,
      ownerSignature: await signAnchor(owner0, 84532, TEST_ANCHOR, 'Advance', { ...fields, newOwner: owner1.address }),
      newOwnerSignature: await signAnchor(owner1, 84532, TEST_ANCHOR, 'AdvanceAccept', { ...fields, previousOwner: owner0.address }),
    };
    expect(await json(await w.post('/ana/advance', { ...body, newOwnerSignature: body.ownerSignature }, { slow: true }))).toMatchObject({ error: 'bad_signature' });
    expect((await w.post('/ana/advance', body, { slow: true })).status).toBe(200);
    expect((await w.anchor.record(id)).owner).toBe(owner1.address);
    expect(await json(await w.get('/ana'))).toMatchObject({ owner: owner1.address, metaAddress: META1 });
    // Both epochs' meta-addresses are now the identity's for `addresses`.
    expect(await w.registry.hadMetaAddress((await w.registry.row('ana'))!.identity, META0)).toBe(true);
    expect(await w.registry.hadMetaAddress((await w.registry.row('ana'))!.identity, META1)).toBe(true);
  });

  it('asks a fresh Face ID (slow) for the registrar actions', async () => {
    const w = world();
    await claimed(w);
    expect(await json(await w.post('/ana/hold-record', { op: 'hold' }))).toMatchObject({ error: 'step_up_required' });
  });
});

// ── the Verified statement (rule 9) ─────────────────────────────────────────

/** The phone's `RequestVerified`, signed by `key` over `serial` (the anchor's, as the phone reads it). */
async function verifiedBody(w: World, o: { key?: typeof owner0; serial?: number; label?: string } = {}) {
  const n = nonce();
  const expiresAt = exp(w);
  const message = { handleId: handleIdOf(o.label ?? 'ana'), serial: BigInt(o.serial ?? 1), nonce: n, expiresAt: BigInt(expiresAt) };
  return { nonce: n, expiresAt, signature: await signRegistry(o.key ?? owner0, 84532, 'RequestVerified', message) };
}

/** The statement's signer, recovered as a peer would. */
async function statementSigner(out: Record<string, unknown>) {
  const st = out.statement as Record<string, unknown>;
  return registrySigner(84532, 'VerifiedStatement', { ...st, serial: BigInt(st.serial as number), expiresAt: BigInt(st.expiresAt as number) }, out.signature as Hex);
}

describe('POST /v1/handles/:label/verified', () => {
  it('signs (handleId, serial, owner, bound, expiry) for 14 days (0087 q20), on a slow session only', async () => {
    expect(VERIFIED_TTL_S).toBe(14 * 86_400);
    const w = world();
    await claimed(w);
    expect((await w.post('/ana/verified', await verifiedBody(w))).status).toBe(401); // fast: step_up_required
    const res = await w.post('/ana/verified', await verifiedBody(w), { slow: true });
    expect(res.status).toBe(200);
    const out = await json(res);
    expect(out.statement).toEqual({ handleId: handleIdOf('ana'), serial: 1, owner: owner0.address, bound: true, expiresAt: Math.floor(w.clock.ms / 1000) + 14 * 86_400 });
    expect(await statementSigner(out)).toBe(statementKey.address);
    expect(logged()).not.toContain('"ana"');
    expect(logged()).not.toContain(ACCOUNT.toLowerCase());
  });

  it("needs the handle key's signature: missing, malformed, by another key, for another handle, or replayed, it is refused", async () => {
    const w = world();
    await claimed(w);
    const good = await verifiedBody(w);
    expect(await json(await w.post('/ana/verified', { nonce: good.nonce, expiresAt: good.expiresAt }, { slow: true }))).toMatchObject({ error: 'bad_request', field: 'signature' });
    expect(await json(await w.post('/ana/verified', {}, { slow: true }))).toMatchObject({ error: 'bad_request', field: 'nonce' });
    expect(await json(await w.post('/ana/verified', { ...good, signature: '0x1234' }, { slow: true }))).toMatchObject({ error: 'bad_request', field: 'signature' });
    // Another key (a linked phone has no handle key of this epoch; here the next epoch's, not on the anchor).
    const other = await w.post('/ana/verified', await verifiedBody(w, { key: owner1 }), { slow: true });
    expect(other.status).toBe(401);
    expect(await json(other)).toMatchObject({ error: 'bad_signature', field: 'RequestVerified' });
    // The owner's request for another handle, and the owner's `ReleaseHandle` with the same fields, never pass.
    expect(await json(await w.post('/ana/verified', await verifiedBody(w, { label: 'bob' }), { slow: true }))).toMatchObject({ error: 'bad_signature' });
    const n = nonce();
    const release = await signRegistry(owner0, 84532, 'ReleaseHandle', { handleId: handleIdOf('ana'), serial: 1n, nonce: n, expiresAt: BigInt(exp(w)) });
    expect(await json(await w.post('/ana/verified', { nonce: n, expiresAt: exp(w), signature: release }, { slow: true }))).toMatchObject({ error: 'bad_signature' });
    // An expired request, and a replay of a good one.
    expect(await json(await w.post('/ana/verified', { ...good, expiresAt: Math.floor(w.clock.ms / 1000) - 1 }, { slow: true }))).toMatchObject({ error: 'expired' });
    expect((await w.post('/ana/verified', good, { slow: true })).status).toBe(200);
    expect(await json(await w.post('/ana/verified', good, { slow: true }))).toMatchObject({ error: 'replayed' });
  });

  it('gives a rotated key none: once the anchor names a new owner, the old key is refused and the statement names the new one (the kill switch)', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    const before = await json(await w.post('/ana/verified', await verifiedBody(w), { slow: true }));
    expect((before.statement as Record<string, unknown>).owner).toBe(owner0.address);
    // The handle key rotates on the anchor (an advance or the Safe's rekey): same serial, new owner.
    w.anchor.records.set(id, { ...(await w.anchor.record(id)), owner: owner1.address, metaAddress: META1 });
    const stale = await w.post('/ana/verified', await verifiedBody(w), { slow: true });
    expect(stale.status).toBe(401);
    expect(await json(stale)).toMatchObject({ error: 'bad_signature', field: 'RequestVerified' });
    const out = await json(await w.post('/ana/verified', await verifiedBody(w, { key: owner1 }), { slow: true }));
    expect(out.statement).toMatchObject({ serial: 1, owner: owner1.address, bound: true });
    expect(await statementSigner(out)).toBe(statementKey.address);
  });

  it("reads serial and owner from the anchor at signing, never from the registry's row", async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    // The anchor's record has moved on to serial 3 (a release and a fresh claim by the same key) while the row still says 1.
    w.anchor.records.set(id, { ...(await w.anchor.record(id)), serial: 3 });
    expect((await w.registry.row('ana'))?.serial).toBe(1);
    expect(await json(await w.post('/ana/verified', await verifiedBody(w, { serial: 1 }), { slow: true }))).toMatchObject({ error: 'bad_signature' });
    const out = await json(await w.post('/ana/verified', await verifiedBody(w, { serial: 3 }), { slow: true }));
    expect(out.statement).toMatchObject({ handleId: id, serial: 3, owner: owner0.address, bound: true });
    expect(await statementSigner(out)).toBe(statementKey.address);
    expect((await w.registry.row('ana'))?.serial).toBe(1);
    // Unowned on the anchor (released, or the Safe's forceRelease): nothing to sign about.
    w.anchor.records.set(id, { ...(await w.anchor.record(id)), owner: '0x0000000000000000000000000000000000000000' });
    expect(await json(await w.post('/ana/verified', await verifiedBody(w, { serial: 3 }), { slow: true }))).toMatchObject({ error: 'not_on_chain' });
  });

  it('refuses an unbound account (not_bound), a pending re-bind (rebind_pending) and a Report ban (report_banned), never signing bound: false', async () => {
    for (const [o, status, error] of [
      [{ bound: false }, 403, 'not_bound'],
      [{ rebindPending: true }, 409, 'rebind_pending'],
      [{ reportBanned: true }, 403, 'report_banned'],
      [{ bound: new Error('node down') }, 503, 'binding_check_unavailable'],
      [{ rebindPending: new Error('node down') }, 503, 'binding_check_unavailable'],
      [{ reportBanned: new Error('ban store down') }, 503, 'binding_check_unavailable'],
    ] as const) {
      const w = world(o);
      await claimed(w);
      const res = await w.post('/ana/verified', await verifiedBody(w), { slow: true });
      expect(res.status, error).toBe(status);
      const out = await json(res);
      expect(out, error).toEqual({ ok: false, error });
      expect(out.statement).toBeUndefined();
    }
  });

  it('checks the signature before reading the binding, so a request without the handle key learns nothing of it', async () => {
    const w = world({ bound: false });
    await claimed(w);
    expect(await json(await w.post('/ana/verified', await verifiedBody(w, { key: owner1 }), { slow: true }))).toMatchObject({ error: 'bad_signature' });
  });

  it('refuses without a statement key of its own: unset, or the registrar key itself (review 2026-11-19, M5)', async () => {
    const w = world();
    await claimed(w);
    expect(await json(await w.post('/ana/verified', await verifiedBody(w), { slow: true, env: { HANDLE_STATEMENT_KEY: undefined } }))).toMatchObject({ error: 'statement_key_unprovisioned' });
    const env = { HANDLE_STATEMENT_KEY: fixture.keys.registrar.privateKey, HANDLE_REGISTRAR_KEY: fixture.keys.registrar.privateKey };
    expect(await json(await w.post('/ana/verified', await verifiedBody(w), { slow: true, env }))).toMatchObject({ error: 'statement_key_unprovisioned' });
    // A rename without it is refused before anything is written.
    expect(await json(await w.post('/ana/rename', {}, { slow: true, env: { HANDLE_STATEMENT_KEY: undefined } }))).toMatchObject({ error: 'statement_key_unprovisioned' });
    expect((await w.registry.row('ana'))?.state).toBe('active');
  });
});

describe("the Verified statement's binding reads (services/handles/binding.ts)", () => {
  const REGISTRY = getAddress('0x' + '42'.repeat(20));
  const NEW = getAddress('0x' + '43'.repeat(20));
  const ZERO = '0x0000000000000000000000000000000000000000';
  function reader(answers: Record<string, unknown>) {
    const calls: string[] = [];
    return {
      calls,
      readContract: (args: { functionName: string; address: Address; args: readonly unknown[] }) => {
        calls.push(args.functionName);
        expect(args.address).toBe(REGISTRY);
        // The identifier (or nullifier) goes to pendingRebind, never the account.
        expect(args.args).toEqual(args.functionName === 'pendingRebind' ? [answers.accountToIdentifier ?? answers.accountToNullifier] : [ACCOUNT]);
        return Promise.resolve(answers[args.functionName]);
      },
    };
  }

  it("reads CofferdamIdentityRegistry's account to identifier to pendingRebind", async () => {
    const none = reader({ accountToIdentifier: '0x' + '00'.repeat(32) });
    expect(await rebindPendingOn(none, 'identity', REGISTRY, ACCOUNT)).toBe(false);
    expect(none.calls).toEqual(['accountToIdentifier']);
    const idle = reader({ accountToIdentifier: '0x' + '11'.repeat(32), pendingRebind: [ZERO, ZERO, 0, ZERO] });
    expect(await rebindPendingOn(idle, 'identity', REGISTRY, ACCOUNT)).toBe(false);
    const pending = reader({ accountToIdentifier: '0x' + '11'.repeat(32), pendingRebind: [ACCOUNT, NEW, 1_900_000_000, REGISTRY] });
    expect(await rebindPendingOn(pending, 'identity', REGISTRY, ACCOUNT)).toBe(true);
    expect(pending.calls).toEqual(['accountToIdentifier', 'pendingRebind']);
  });

  it("reads Base Sepolia's NullifierRegistry the same way until the cut-over", async () => {
    expect(await rebindPendingOn(reader({ accountToNullifier: 0n }), 'nullifier', REGISTRY, ACCOUNT)).toBe(false);
    expect(await rebindPendingOn(reader({ accountToNullifier: 7n, pendingRebind: [ZERO, 0] }), 'nullifier', REGISTRY, ACCOUNT)).toBe(false);
    expect(await rebindPendingOn(reader({ accountToNullifier: 7n, pendingRebind: [NEW, 1_900_000_000] }), 'nullifier', REGISTRY, ACCOUNT)).toBe(true);
  });

  it('throws when the node fails, and the Report ban is a seam that answers false until it is built', async () => {
    const down = { readContract: () => Promise.reject(new Error('node down')) };
    await expect(rebindPendingOn(down, 'identity', REGISTRY, ACCOUNT)).rejects.toThrow('node down');
    expect(await readReportBanned({} as never, ACCOUNT, 84532)).toBe(false);
  });

  it('reads the registry readAccountBound reads, and throws on a chain with neither (binding_check_unavailable, never a guess)', async () => {
    const empty = { 84532: {}, 8453: {} } as const;
    await expect(readRebindPending({} as never, ACCOUNT, 84532, empty)).rejects.toThrow('no identity registry on chain 84532');
    // Mainnet is off without BASE_MAINNET_ENABLED: no chain at all.
    await expect(readRebindPending({} as never, ACCOUNT, 8453)).rejects.toThrow('no identity registry on chain 8453');
    // Base Sepolia's table has Self's NullifierRegistry and no CofferdamIdentityRegistry until the cut-over (decision 0080).
    expect(DEPLOYMENTS_BY_CHAIN[84532].NullifierRegistry).toBeDefined();
    expect(DEPLOYMENTS_BY_CHAIN[84532].CofferdamIdentityRegistry).toBeUndefined();
  });
});

describe('GET /v1/handles/registrar', () => {
  it('names the chain, the anchor and the registrar, or 503 while unconfigured', async () => {
    const w = world();
    expect((await w.get('/registrar')).status).toBe(503);
  });
});

// ── review round 1's findings ───────────────────────────────────────────────

describe('review round 1', () => {
  it('takes only a contract revert for the contract refusing; a node error is rethrown and leaves the job queued', async () => {
    expect(contractRevert(new Error('fetch failed'))).toBeNull();
    const w = world();
    expect((await w.post('/claim', await claimBody(w, 'ana'))).status).toBe(201);
    const send = w.anchor.send.bind(w.anchor);
    w.anchor.send = async () => {
      throw new Error('HTTP request failed: 503');
    };
    w.advance(121_000);
    for (let i = 0; i < 5; i++) await w.relay();
    const [job] = await w.registry.jobsOf(handleIdOf('ana'));
    expect(job).toMatchObject({ state: 'queued', attempts: 0 });
    expect(await json(await w.get('/ana'))).toMatchObject({ onChain: false });
    w.anchor.send = send;
    w.advance(61_000); // the node error pushed the job back a minute
    await w.relay();
    await w.relay();
    expect(await json(await w.get('/ana'))).toMatchObject({ onChain: true });
  });

  it('tries one send a run while sends may be going out unanswered, still reads receipts, and sends them all after', async () => {
    const w = world();
    await w.post('/claim', await claimBody(w, 'ana'));
    const id = (n: number) => `0x${String(n).repeat(64)}` as Hex;
    w.advance(121_000);
    await w.relay(); // ana's claim is sent; its receipt is read below
    // Four more jobs, ahead of it in the queue.
    for (const n of [1, 2, 3, 4]) await w.registry.queueApply(id(n), w.clock.ms - 100_000, w.clock.ms);
    const record = w.anchor.record.bind(w.anchor);
    const now = () => Math.floor(w.clock.ms / 1000);
    w.anchor.record = async (h) => ([1, 2, 3, 4].map(id).includes(h) ? { ...(await record(h)), owner: owner0.address, pendingKind: CHANGE_KIND.Release, pendingReadyAt: now() - 10 } : record(h));
    const tried: string[] = [];
    w.anchor.send = async (call) => {
      tried.push(String(call.args[0]));
      throw new RegistrarSendUncertain(new Error('timeout'));
    };
    await w.relay();
    expect(tried).toEqual([id(1)]);
    expect(await json(await w.get('/ana'))).toMatchObject({ onChain: true });
    w.advance(TRANSIENT_BACKOFF_MS + 1_000);
    await w.relay();
    expect(tried).toEqual([id(1), id(2)]); // the failed one waits behind the others
    w.anchor.send = async (call) => {
      tried.push(String(call.args[0]));
      return `0x${'ee'.repeat(32)}`;
    };
    w.advance(TRANSIENT_BACKOFF_MS + 1_000);
    await w.relay();
    expect(tried.slice(2)).toEqual([id(3), id(4), id(1), id(2)]);
  });

  /** `n` due applies, ready to send, and the handle ids in their order. */
  async function dueApplies(w: World, n: number): Promise<Hex[]> {
    const ids = Array.from({ length: n }, (_, k) => `0x${(k + 1).toString(16).padStart(64, '0')}` as Hex);
    for (const h of ids) await w.registry.queueApply(h, w.clock.ms - 100_000, w.clock.ms);
    const record = w.anchor.record.bind(w.anchor);
    w.anchor.record = async (h) => (ids.includes(h) ? { ...(await record(h)), owner: owner0.address, pendingKind: CHANGE_KIND.Release, pendingReadyAt: 1 } : record(h));
    return ids;
  }

  it.each([5, 11, 12, 13, 31])('tries each of %i jobs in turn while every send is unanswered', async (n) => {
    const w = world();
    const ids = await dueApplies(w, n);
    const tried: string[] = [];
    w.anchor.send = async (call) => {
      tried.push(String(call.args[0]));
      throw new RegistrarSendUncertain(new Error('timeout'));
    };
    for (let run = 0; run < 2 * n; run++) {
      await w.relay();
      w.advance(TRANSIENT_BACKOFF_MS);
    }
    expect(tried).toEqual([...ids, ...ids]);
  });

  it('sends the good jobs among several whose sends are always unanswered', async () => {
    const w = world();
    const ids = await dueApplies(w, 25);
    const bad = new Set<unknown>([ids[0], ids[1], ids[2], ids[10], ids[11], ids[20]]);
    const sent = new Set<unknown>();
    w.anchor.send = async (call) => {
      if (bad.has(call.args[0])) throw new RegistrarSendUncertain(new Error('timeout'));
      sent.add(call.args[0]);
      return `0x${'ee'.repeat(32)}`;
    };
    for (let run = 0; run < 12; run++) {
      await w.relay();
      w.advance(TRANSIENT_BACKOFF_MS);
    }
    expect(sent.size).toBe(19);
  });

  it('reads the receipt of a sent job behind more failing ones than a run takes', async () => {
    const w = world();
    await w.post('/claim', await claimBody(w, 'ana'));
    w.advance(121_000);
    await w.relay(); // ana's claim is sent
    await dueApplies(w, 31);
    w.anchor.send = async () => {
      throw new RegistrarSendUncertain(new Error('timeout'));
    };
    await w.relay();
    expect(await json(await w.get('/ana'))).toMatchObject({ onChain: true });
  });

  it('gives the old label back when a rename\'s claim fails for good', async () => {
    const w = world();
    await claimed(w);
    const n = nonce();
    const expiresAt = exp(w);
    const claim = await claimBody(w, 'ana-b', owner1, META1);
    const message = { handleId: handleIdOf('ana'), serial: 1n, newLabel: 'ana-b', newHandleId: handleIdOf('ana-b'), newOwner: owner1.address, newMetaAddress: META1, nonce: n, expiresAt: BigInt(expiresAt) };
    const res = await w.post(
      '/ana/rename',
      {
        newLabel: 'ana-b',
        newOwner: owner1.address,
        newMetaAddress: META1,
        nonce: n,
        expiresAt,
        signature: await signRegistry(owner0, 84532, 'RenameHandle', message),
        claim: { nonce: claim.nonce, expiresAt: claim.expiresAt, signature: claim.signature, serial: claim.serial, ownerClaimSignature: claim.ownerClaimSignature },
        ...(await releaseSig(w, 'ana')),
      },
      { slow: true },
    );
    expect(res.status).toBe(201);
    // The label's earlier life: released and quarantined before this claim of it. Its jobs do not stop the giving back.
    const life = w.db.sqlite.prepare("SELECT created_at FROM handles WHERE label = 'ana'").get() as { created_at: number };
    for (const kind of ['release', 'apply']) {
      w.db.sqlite
        .prepare("INSERT INTO anchor_jobs (kind, handle_id, args, not_before, state, created_at, updated_at) VALUES (?, ?, '{}', 0, 'done', ?, ?)")
        .run(kind, handleIdOf('ana'), life.created_at - 1, life.created_at - 1);
    }
    // Someone else's key owns the new label on chain before the relay sends.
    const id = handleIdOf('ana-b');
    w.anchor.records.set(id, { ...(await w.anchor.record(id)), owner: getAddress('0x' + '77'.repeat(20)), serial: 1 });
    w.advance(121_000);
    await w.relay();
    expect((await w.get('/ana-b')).status).toBe(404);
    expect(await json(await w.get('/ana'))).toMatchObject({ owner: owner0.address, onChain: true });
    // Cancelled while queued, or failed when its turn came after the claim's failure: never sent.
    const release = (await w.registry.jobsOf(handleIdOf('ana'))).find((j) => j.kind === 'release' && j.args.afterClaim);
    expect(['cancelled', 'failed']).toContain(release!.state);
    expect(w.anchor.sent.map((s) => s.functionName)).toEqual(['claim']);
    // A rename given back does not use up the one in 30 days; its claim still counts against the claims' limit.
    const kinds = () => w.db.sqlite.prepare('SELECT kind FROM handle_events ORDER BY id').all().map((r) => (r as { kind: string }).kind);
    expect(kinds()).toEqual(['claim', 'claim']);
    const m = { ...message, newLabel: 'ana-c', newHandleId: handleIdOf('ana-c'), nonce: nonce(), expiresAt: BigInt(exp(w)) };
    const again = await claimBody(w, 'ana-c', owner1, META1);
    const retry = await w.post(
      '/ana/rename',
      {
        newLabel: 'ana-c',
        newOwner: owner1.address,
        newMetaAddress: META1,
        nonce: m.nonce,
        expiresAt: Number(m.expiresAt),
        signature: await signRegistry(owner0, 84532, 'RenameHandle', m),
        claim: { nonce: again.nonce, expiresAt: again.expiresAt, signature: again.signature, serial: again.serial, ownerClaimSignature: again.ownerClaimSignature },
        ...(await releaseSig(w, 'ana')),
      },
      { slow: true },
    );
    expect(retry.status).toBe(201);
    // The one that stands counts.
    expect(kinds()).toEqual(['claim', 'claim', 'rename', 'claim']);
  });

  it('refuses unfreeze after a veto even once the record advanced to another key', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    queueChange(w.anchor, id, owner1.address);
    expect((await w.post('/ana/hold-record', { op: 'veto' }, { slow: true })).status).toBe(200);
    let rec = await w.anchor.record(id);
    const deadline = Math.floor(w.clock.ms / 1000) + 600;
    const fields = { handleId: id, newMetaAddress: META1, nonce: rec.nonce, deadline: BigInt(deadline) };
    expect(
      (
        await w.post(
          '/ana/advance',
          {
            newOwner: owner1.address,
            newMetaAddress: META1,
            deadline,
            ownerSignature: await signAnchor(owner0, 84532, TEST_ANCHOR, 'Advance', { ...fields, newOwner: owner1.address }),
            newOwnerSignature: await signAnchor(owner1, 84532, TEST_ANCHOR, 'AdvanceAccept', { ...fields, previousOwner: owner0.address }),
          },
          { slow: true },
        )
      ).status,
    ).toBe(200);
    rec = await w.anchor.record(id);
    const ownerSignature = await signAnchor(owner1, 84532, TEST_ANCHOR, 'Unfreeze', { handleId: id, frozenUntil: BigInt(rec.frozenUntil), nonce: rec.nonce, deadline: BigInt(deadline) });
    expect(await json(await w.post('/ana/unfreeze', { frozenUntil: rec.frozenUntil, deadline, ownerSignature }, { slow: true }))).toMatchObject({ error: 'vetoed' });
  });

  it('vetoes a change on a releasing label, and an advance to the release key queues its release again', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    const n = nonce();
    const expiresAt = exp(w);
    const signature = await signRegistry(owner0, 84532, 'ReleaseHandle', { handleId: id, serial: 1n, nonce: n, expiresAt: BigInt(expiresAt) });
    expect((await w.post('/ana/release', { nonce: n, expiresAt, signature, ...(await releaseSig(w, 'ana')) }, { slow: true })).status).toBe(200);
    // A removed phone with the old key cancels the queued release and queues a transfer (q13).
    queueChange(w.anchor, id, getAddress('0x' + '66'.repeat(20)));
    expect((await w.post('/ana/hold-record', { op: 'veto' }, { slow: true })).status).toBe(200);
    // The phrase phone moves the old record to the release key (here owner1) and signs its release at the nonce the advance leaves.
    const rec = await w.anchor.record(id);
    const deadline = Math.floor(w.clock.ms / 1000) + 600;
    const fields = { handleId: id, newMetaAddress: META1, nonce: rec.nonce, deadline: BigInt(deadline) };
    const anchorDeadline = Math.floor(w.clock.ms / 1000) + 9 * 86_400;
    const res = await w.post(
      '/ana/advance',
      {
        newOwner: owner1.address,
        newMetaAddress: META1,
        deadline,
        ownerSignature: await signAnchor(owner0, 84532, TEST_ANCHOR, 'Advance', { ...fields, newOwner: owner1.address }),
        newOwnerSignature: await signAnchor(owner1, 84532, TEST_ANCHOR, 'AdvanceAccept', { ...fields, previousOwner: owner0.address }),
        anchorDeadline,
        releaseSignature: await signAnchor(owner1, 84532, TEST_ANCHOR, 'Release', { handleId: id, nonce: rec.nonce + 1n, deadline: BigInt(anchorDeadline) }),
      },
      { slow: true },
    );
    expect(res.status).toBe(200);
    const releases = (await w.registry.jobsOf(id)).filter((j) => j.kind === 'release');
    expect(releases.at(-1)).toMatchObject({ state: 'queued', args: expect.objectContaining({ owner: owner1.address.toLowerCase() }) });
    // The freeze from the veto must lapse before the release can be queued on chain.
    w.anchor.records.set(id, { ...(await w.anchor.record(id)), frozenUntil: 0 });
    w.advance(121_000);
    await w.relay();
    expect((await w.anchor.record(id)).pendingKind).toBe(CHANGE_KIND.Release);
  });

  it('moves the row only once the advance is mined: a late receipt answers 202 and the relay settles it', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    const rec = await w.anchor.record(id);
    const deadline = Math.floor(w.clock.ms / 1000) + 600;
    const fields = { handleId: id, newMetaAddress: META1, nonce: rec.nonce, deadline: BigInt(deadline) };
    const wait = w.anchor.waitReceipt.bind(w.anchor);
    w.anchor.waitReceipt = async () => 'pending';
    const res = await w.post(
      '/ana/advance',
      {
        newOwner: owner1.address,
        newMetaAddress: META1,
        deadline,
        ownerSignature: await signAnchor(owner0, 84532, TEST_ANCHOR, 'Advance', { ...fields, newOwner: owner1.address }),
        newOwnerSignature: await signAnchor(owner1, 84532, TEST_ANCHOR, 'AdvanceAccept', { ...fields, previousOwner: owner0.address }),
      },
      { slow: true },
    );
    w.anchor.waitReceipt = wait;
    expect(res.status).toBe(202);
    expect((await w.registry.row('ana'))!.owner).toBe(owner0.address.toLowerCase());
    await w.relay();
    expect((await w.registry.row('ana'))!.owner).toBe(owner1.address.toLowerCase());
  });

  it('follows an owner change the chain applied without the plane, before checking a signature', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    w.anchor.records.set(id, { ...(await w.anchor.record(id)), owner: owner1.address, metaAddress: META1 });
    const n = nonce();
    const expiresAt = exp(w);
    const signature = await signRegistry(owner1, 84532, 'SetDiscoverable', { handleId: id, serial: 1n, discoverable: true, inboxId: INBOX, nonce: n, expiresAt: BigInt(expiresAt) });
    expect((await w.post('/ana/discoverable', { discoverable: true, inboxId: INBOX, nonce: n, expiresAt, signature })).status).toBe(200);
    expect(await json(await w.get('/ana'))).toMatchObject({ owner: owner1.address, metaAddress: META1 });
  });

  it('caps the registrar-paid sends on one record per day', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    expect((await w.post('/ana/hold-record', { op: 'hold' }, { slow: true })).status).toBe(200);
    for (let i = 1; i < REGISTRAR_SENDS_PER_DAY; i++) expect((await w.post('/ana/hold-record', { op: 'renew' }, { slow: true })).status).toBe(200);
    expect(await json(await w.post('/ana/hold-record', { op: 'renew' }, { slow: true }))).toMatchObject({ error: 'registrar_limit' });
    expect((await w.anchor.record(id)).frozenUntil).toBeGreaterThan(0);
  });

  it('lets an identity hold its own held label again', async () => {
    const w = world();
    const b = await claimBody(w, 'ana');
    const hold = { label: 'ana', owner: b.owner, metaAddress: b.metaAddress, nonce: b.nonce, expiresAt: b.expiresAt, signature: b.signature };
    expect((await w.post('/hold', hold)).status).toBe(201);
    const b2 = await claimBody(w, 'ana');
    expect((await w.post('/hold', { ...hold, nonce: b2.nonce, signature: b2.signature })).status).toBe(201);
  });

  it('bounds the watched addresses per identity and in all, in the insert itself', async () => {
    const w = world();
    const watch = (address: string, identity: string, perIdentity: number, ceiling: number, perIdentityPerDay = 100) =>
      w.registry.watch({ address: address as Address, identity, handleId: handleIdOf('ana'), source: 'own', sealed: new Uint8Array(40), now: 1, perIdentity, perIdentityPerDay, ceiling });
    expect(await watch('0x' + '01'.repeat(20), 'i1', 1, 10)).toBe('added');
    expect(await watch('0x' + '01'.repeat(20), 'i1', 1, 10)).toBe('ours');
    expect(await watch('0x' + '01'.repeat(20), 'i2', 1, 10)).toBe('theirs');
    expect(await watch('0x' + '02'.repeat(20), 'i1', 1, 10)).toBe('limit');
    expect(await watch('0x' + '03'.repeat(20), 'i3', 5, 1)).toBe('full');
    expect(await watch('0x' + '04'.repeat(20), 'i4', 5, 10, 0)).toBe('limit');
    expect(contractRevert(new AnchorRevert('X'))).toBeNull();
  });
});

// ── review round 2's findings ───────────────────────────────────────────────

async function renameAnaToB(w: World) {
  const n = nonce();
  const expiresAt = exp(w);
  const claim = await claimBody(w, 'ana-b', owner1, META1);
  const message = { handleId: handleIdOf('ana'), serial: 1n, newLabel: 'ana-b', newHandleId: handleIdOf('ana-b'), newOwner: owner1.address, newMetaAddress: META1, nonce: n, expiresAt: BigInt(expiresAt) };
  const res = await w.post(
    '/ana/rename',
    {
      newLabel: 'ana-b',
      newOwner: owner1.address,
      newMetaAddress: META1,
      nonce: n,
      expiresAt,
      signature: await signRegistry(owner0, 84532, 'RenameHandle', message),
      claim: { nonce: claim.nonce, expiresAt: claim.expiresAt, signature: claim.signature, serial: claim.serial, ownerClaimSignature: claim.ownerClaimSignature },
      ...(await releaseSig(w, 'ana')),
    },
    { slow: true },
  );
  expect(res.status).toBe(201);
}

describe('review round 2', () => {
  it("keeps a rename's release after the new claim when the old label is advanced to the release key", async () => {
    const w = world();
    await claimed(w);
    await renameAnaToB(w);
    const id = handleIdOf('ana');
    const before = (await w.registry.jobsOf(id)).find((j) => j.kind === 'release' && j.state === 'queued')!;
    const rec = await w.anchor.record(id);
    const deadline = Math.floor(w.clock.ms / 1000) + 600;
    const fields = { handleId: id, newMetaAddress: META0, nonce: rec.nonce, deadline: BigInt(deadline) };
    const releaseKey = privateKeyToAccount(('0x' + '42'.repeat(32)) as Hex);
    const anchorDeadline = Math.floor(w.clock.ms / 1000) + 9 * 86_400;
    const res = await w.post(
      '/ana/advance',
      {
        newOwner: releaseKey.address,
        newMetaAddress: META0,
        deadline,
        ownerSignature: await signAnchor(owner0, 84532, TEST_ANCHOR, 'Advance', { ...fields, newOwner: releaseKey.address }),
        newOwnerSignature: await signAnchor(releaseKey, 84532, TEST_ANCHOR, 'AdvanceAccept', { ...fields, previousOwner: owner0.address }),
        anchorDeadline,
        releaseSignature: await signAnchor(releaseKey, 84532, TEST_ANCHOR, 'Release', { handleId: id, nonce: rec.nonce + 1n, deadline: BigInt(anchorDeadline) }),
      },
      { slow: true },
    );
    expect(res.status).toBe(200);
    const after = (await w.registry.jobsOf(id)).filter((j) => j.kind === 'release' && j.state === 'queued');
    expect(after).toHaveLength(1);
    expect(after[0]!.args).toMatchObject({ owner: releaseKey.address.toLowerCase(), afterClaim: handleIdOf('ana-b') });
    expect(after[0]!.notBefore).toBe(before.notBefore);
    // The new claim fails for good: the old label stays, its release never sent.
    const idB = handleIdOf('ana-b');
    w.anchor.records.set(idB, { ...(await w.anchor.record(idB)), owner: getAddress('0x' + '77'.repeat(20)), serial: 1 });
    w.advance(301_000);
    await w.relay();
    await w.relay();
    expect(w.anchor.sent.filter((s) => s.functionName === 'release')).toEqual([]);
    expect((await w.registry.row('ana'))!.state).toBe('active');
  });

  it("sends a rename's release once the new claim landed, even if the new label was released since", async () => {
    const w = world();
    await claimed(w);
    await renameAnaToB(w);
    w.advance(121_000);
    await w.relay();
    await w.relay(); // ana-b on chain
    w.db.sqlite.prepare("UPDATE handles SET state = 'releasing' WHERE label = 'ana-b'").run();
    // Past the release's draw (60 to 300 s) and its 10-minute recheck if it ran before the claim landed.
    w.advance(601_000);
    await w.relay();
    expect(w.anchor.sent.map((s) => s.functionName)).toContain('release');
  });

  it('counts a veto against unfreeze only for the holding it was made in, and not when the simulation refused it', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    expect(await w.registry.vetoed(id, 1)).toBe(false);
    await w.registry.recordFreeze(id, 'veto', owner0.address, 1, w.clock.ms);
    expect(await w.registry.vetoed(id, 1)).toBe(true);
    expect(await w.registry.vetoed(id, 2)).toBe(false);
    // A veto whose call the simulation refuses (nothing pending any more) is not counted.
    const id2 = handleIdOf('ana');
    w.db.sqlite.prepare('DELETE FROM handle_freezes').run();
    queueChange(w.anchor, id2, owner1.address);
    const cancel = w.anchor.send.bind(w.anchor);
    w.anchor.send = async (call) => {
      if (call.functionName === 'veto') throw new AnchorRevert('NoPendingChange');
      return cancel(call);
    };
    expect(await json(await w.post('/ana/hold-record', { op: 'veto' }, { slow: true }))).toMatchObject({ error: 'anchor_refused', reason: 'NoPendingChange' });
    expect(await w.registry.vetoed(id2, 1)).toBe(false);
  });

  it('settles only the advance whose receipt the route read', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    await w.registry.queueAdvance(id, { owner: owner1.address, metaAddress: META1 }, ('0x' + 'aa'.repeat(32)) as Hex, w.clock.ms);
    await w.registry.queueAdvance(id, { owner: getAddress('0x' + '55'.repeat(20)), metaAddress: META0 }, ('0x' + 'bb'.repeat(32)) as Hex, w.clock.ms);
    await w.registry.settleAdvanceTx(id, ('0x' + 'aa'.repeat(32)) as Hex, w.clock.ms);
    expect((await w.registry.row('ana'))!.owner).toBe(owner1.address.toLowerCase());
    expect((await w.registry.jobsOf(id)).filter((j) => j.kind === 'advance').map((j) => j.state)).toEqual(['done', 'sent']);
  });

  it('registers addresses only for a handle on chain', async () => {
    const w = world();
    expect((await w.post('/claim', await claimBody(w, 'ana'))).status).toBe(201);
    const v = fixture.stealth.vectors[0]!;
    const n = nonce();
    const expiresAt = exp(w);
    const signature = await signRegistry(owner0, 84532, 'RegisterAddress', {
      handleId: handleIdOf('ana'),
      serial: 1n,
      account: getAddress(v.account),
      ephemeralPublicKey: v.ephemeralPublicKey as Hex,
      sharedSecretHash: v.sharedSecretHash as Hex,
      metaAddress: META0,
      nonce: n,
      expiresAt: BigInt(expiresAt),
    });
    const res = await w.post('/ana/addresses', { address: v.account, ephemeralPublicKey: v.ephemeralPublicKey, sharedSecretHash: v.sharedSecretHash, metaAddress: META0, nonce: n, expiresAt, signature });
    expect(await json(res)).toMatchObject({ error: 'not_on_chain' });
  });

  it('honours the skip list only in development and staging', () => {
    const skip = 'device-attestation,install-proof,locator-pin';
    expect(skipsGate({ ENVIRONMENT: 'staging', HANDLES_SKIP_UNBUILT_GATES: skip } as never, 'locator-pin')).toBe(true);
    expect(skipsGate({ ENVIRONMENT: 'development', HANDLES_SKIP_UNBUILT_GATES: skip } as never, 'locator-pin')).toBe(true);
    for (const e of ['production', 'prod', 'mainnet', '', undefined]) {
      expect(skipsGate({ ENVIRONMENT: e, HANDLES_SKIP_UNBUILT_GATES: skip } as never, 'locator-pin')).toBe(false);
    }
  });

  it('honours the skip list only on Base Sepolia, whatever ENVIRONMENT says (review 2026-11-19, M6)', () => {
    const env = { ENVIRONMENT: 'staging', HANDLES_SKIP_UNBUILT_GATES: 'device-attestation,install-proof,locator-pin' } as never;
    expect(skipsGate(env, 'locator-pin', 84532)).toBe(true);
    for (const chainId of [8453, 1, 0]) {
      for (const gate of ['device-attestation', 'install-proof', 'locator-pin'] as const) expect(skipsGate(env, gate, chainId)).toBe(false);
    }
  });

  it('refuses a rename whose old row a concurrent release already moved (the batch guard)', async () => {
    const w = world();
    await claimed(w);
    const row = (await w.registry.row('ana'))!;
    w.db.sqlite.prepare("UPDATE handles SET state = 'releasing' WHERE label = 'ana'").run();
    const b = await claimBody(w, 'ana-b', owner1, META1);
    await expect(
      w.registry.rename({
        oldHandleId: row.handleId as Hex,
        claim: {
          label: 'ana-b',
          handleId: handleIdOf('ana-b'),
          identity: row.identity,
          installTag: 'x',
          serial: 1,
          owner: owner1.address,
          metaAddress: META1,
          ownerClaimSignature: b.ownerClaimSignature,
          relayAt: w.clock.ms,
          now: w.clock.ms,
          quarantineMs: 1,
        },
        release: { owner: owner0.address, deadline: '1', ownerSig: '0x00', relayAt: w.clock.ms },
      }),
    ).rejects.toEqual(new RegistryConflict('changed'));
    expect(await w.registry.row('ana-b')).toBeNull();
    expect(w.db.sqlite.prepare('SELECT COUNT(*) AS n FROM batch_guard').get()).toEqual({ n: 0 });
  });
});

// ── review round 3's findings ───────────────────────────────────────────────

describe('review round 3', () => {
  it("re-signs a releasing label's queued release around a veto, and the release goes out once the freeze ends", async () => {
    const w = world();
    await claimed(w);
    await renameAnaToB(w);
    w.advance(121_000);
    await w.relay();
    await w.relay(); // ana-b on chain
    const id = handleIdOf('ana');
    // A removed phone queues a transfer of the releasing label; the user vetoes it and signs the release again.
    queueChange(w.anchor, id, getAddress('0x' + '66'.repeat(20)));
    const rec = await w.anchor.record(id);
    const anchorDeadline = Math.floor(w.clock.ms / 1000) + 30 * 86_400;
    const res = await w.post(
      '/ana/hold-record',
      {
        op: 'veto',
        anchorDeadline,
        releaseSignature: await signAnchor(owner0, 84532, TEST_ANCHOR, 'Release', { handleId: id, nonce: rec.nonce + 1n, deadline: BigInt(anchorDeadline) }),
      },
      { slow: true },
    );
    expect(await json(res)).toMatchObject({ ok: true, release: 'requeued' });
    const queued = (await w.registry.jobsOf(id)).filter((j) => j.kind === 'release' && j.state === 'queued');
    expect(queued).toHaveLength(1);
    expect(queued[0]!.args.afterClaim).toBe(handleIdOf('ana-b'));
    // The relay waits out the freeze, then sends the release.
    w.anchor.records.set(id, { ...(await w.anchor.record(id)), frozenUntil: w.anchor.clock.now + 60 });
    w.advance(601_000);
    await w.relay();
    expect(w.anchor.sent.filter((c) => c.functionName === 'release')).toHaveLength(1);
  });

  it('cancels the stale release when a veto carries no new signature, and /release works on the frozen releasing label', async () => {
    const w = world();
    await claimed(w);
    await renameAnaToB(w);
    const id = handleIdOf('ana');
    queueChange(w.anchor, id, getAddress('0x' + '66'.repeat(20)));
    expect(await json(await w.post('/ana/hold-record', { op: 'veto' }, { slow: true }))).toMatchObject({ ok: true, release: 'resign' });
    expect((await w.registry.jobsOf(id)).filter((j) => j.kind === 'release' && j.state === 'queued')).toEqual([]);
    const n = nonce();
    const expiresAt = exp(w);
    const signature = await signRegistry(owner0, 84532, 'ReleaseHandle', { handleId: id, serial: 1n, nonce: n, expiresAt: BigInt(expiresAt) });
    const rec = await w.anchor.record(id);
    const anchorDeadline = rec.frozenUntil + 9 * 86_400;
    const releaseSignature = await signAnchor(owner0, 84532, TEST_ANCHOR, 'Release', { handleId: id, nonce: rec.nonce, deadline: BigInt(anchorDeadline) });
    expect((await w.post('/ana/release', { nonce: n, expiresAt, signature, anchorDeadline, releaseSignature }, { slow: true })).status).toBe(200);
  });

  it('refuses a rename or a release while an advance is unmined', async () => {
    const w = world();
    await claimed(w);
    const id = handleIdOf('ana');
    await w.registry.queueAdvance(id, { owner: owner1.address, metaAddress: META1 }, ('0x' + 'cc'.repeat(32)) as Hex, w.clock.ms);
    const n = nonce();
    const expiresAt = exp(w);
    const signature = await signRegistry(owner0, 84532, 'ReleaseHandle', { handleId: id, serial: 1n, nonce: n, expiresAt: BigInt(expiresAt) });
    expect(await json(await w.post('/ana/release', { nonce: n, expiresAt, signature, ...(await releaseSig(w, 'ana')) }, { slow: true }))).toMatchObject({ error: 'advance_pending' });
  });
});
