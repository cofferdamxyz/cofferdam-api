// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /v1/jobs/escrow` (workspace decision 0087 question 23; `routes/jobsEscrow.ts`, `services/escrows/create.ts`)
 * with the SDK-made v2 fixture tokens and a fake factory: the off switch, the gate, the strict request, the consumer
 * policy, one address per job, the KYC checkpoint, the creator's refusals, and what is never logged.
 */

import { DatabaseSync } from 'node:sqlite';

import { p256 } from '@noble/curves/p256';
import { Hono } from 'hono';
import { BaseError, ContractFunctionRevertedError, decodeFunctionData, getAddress, hexToBytes, sha256, toFunctionSelector, type Address, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env.js';
import { createEscrowRoutes } from '../src/routes/jobsEscrow.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { TIER } from '../src/services/ceremony.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { EscrowBudgetStop, EscrowCreateRefused, EscrowSendUncertain, escrowTokenAddress, rpcEscrowChain, type EscrowChainResult, type EscrowNode } from '../src/services/escrows/chain.js';
import { ESCROW_DAILY_CREATES, takeCreate } from '../src/services/escrows/quota.js';
import { migrateQuotaTables, release, reserve, type QuotaSql } from '../src/services/attachments/quotaStore.js';
import type { PepperCounter } from '../src/services/pepper/quota.js';
import type { KeyBudget } from '../src/services/keyBudgetStore.js';
import { SendRefusedError } from '../src/services/relaySend.js';
import {
  createCalldata,
  createEscrow,
  ESCROW_FACTORY_ABI,
  escrowPolicy,
  NO_ARBITER,
  escrowSalt,
  readEscrowRequest,
  type EscrowChain,
  type SpotPolicy,
} from '../src/services/escrows/create.js';
import type { KycGate } from '../src/services/kyc/checkpoints.js';
import { claimOnce, migrateReplayTable, type ReplayStore } from '../src/services/popReplayStore.js';
import { popAth } from '../src/services/sessionAttestation.js';
import v2 from './fixtures/sdk-attestations-v2.json';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

const ACCOUNT = getAddress(v2.account);
const NOW = v2.issuedAt + 1_000;
const NOW_S = Math.floor(NOW / 1000);
const URL_ = 'https://api.cofferdam.xyz/v1/jobs/escrow';
const FAST = v2.tokens.p256.fast;
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: ACCOUNT, tier: TIER.High };
const TERMS: Hex = `0x${'ab'.repeat(32)}`;
const ARBITER = '0x1111111111111111111111111111111111111111';
const FACTORY = '0x431f869275bb0da7CF5050Ac8c87f7C7E495cB66';
const CREATOR = '0x2222222222222222222222222222222222222222';
const PREDICTED = '0x3333333333333333333333333333333333333333';

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const b64urlJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
function dpop(token: string, nowS = NOW_S): string {
  const priv = hexToBytes(v2.devicePrivateKey as Hex);
  const pub = p256.getPublicKey(priv, false);
  const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256', x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)) } };
  const payload = { htm: 'POST', htu: URL_, iat: nowS, jti: b64url(crypto.getRandomValues(new Uint8Array(16))), ath: popAth(token) };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  return `${input}.${b64url(p256.sign(hexToBytes(sha256(new TextEncoder().encode(input))), priv).toCompactRawBytes())}`;
}

function memoryReplay(): ReplayStore {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec: (q: string, ...b: unknown[]) => {
      const rows = db.prepare(q).all(...(b as (string | number)[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  migrateReplayTable(sql);
  return { claim: (jkt, key, expiresAt, now) => Promise.resolve(claimOnce(sql, `${jkt}|${key}`, expiresAt, now)) };
}

const lines: string[] = [];
beforeEach(() => {
  lines.length = 0;
  for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((a) => (a instanceof Error ? `${a.name} ${a.message}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});
afterEach(() => vi.restoreAllMocks());

/** A factory in memory: the address it predicts, the code it holds, and what was sent. */
function fakeChain(o: { receipt?: 'success' | 'reverted' | 'pending'; refuse?: string; budgetStop?: boolean; landsAnyway?: boolean } = {}) {
  const code = new Set<string>();
  const sent: { token: Address; policy: SpotPolicy; salt: Hex }[] = [];
  const predicted: { token: Address; policy: SpotPolicy; salt: Hex }[] = [];
  const chain: EscrowChain = {
    chainId: 84532,
    factory: FACTORY,
    creator: CREATOR,
    predict: (token, policy, salt) => {
      predicted.push({ token, policy, salt });
      return Promise.resolve(PREDICTED);
    },
    hasCode: (a) => Promise.resolve(code.has(a.toLowerCase())),
    send: (token, policy, salt) => {
      if (o.refuse) return Promise.reject(new EscrowCreateRefused(o.refuse));
      if (o.budgetStop) return Promise.reject(new EscrowBudgetStop());
      sent.push({ token, policy, salt });
      if ((o.receipt ?? 'success') === 'success' || o.landsAnyway) code.add(PREDICTED.toLowerCase());
      return Promise.resolve(`0x${'cd'.repeat(32)}` as Hex);
    },
    waitReceipt: () => Promise.resolve(o.receipt ?? 'success'),
  };
  return { chain, sent, predicted, code };
}

/** The quota objects' own SQL, one database per name, as the pepper route's tests run it. */
function memoryCounter(): PepperCounter {
  const dbs = new Map<string, DatabaseSync>();
  const of = (name: string): QuotaSql => {
    let db = dbs.get(name);
    if (!db) {
      db = new DatabaseSync(':memory:');
      dbs.set(name, db);
    }
    const sql: QuotaSql = {
      exec: (q, ...b) => {
        const rows = db!.prepare(q).all(...(b as (string | number)[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      },
    };
    migrateQuotaTables(sql);
    return sql;
  };
  return {
    reserve: (name, day, limit, windowDays) => Promise.resolve(reserve(of(name), day, 1, limit, windowDays)),
    release: (name, day) => Promise.resolve(release(of(name), day, 1)),
  };
}

interface Opts {
  counter?: PepperCounter | null;
  now?: number;
  env?: Partial<Env>;
  authority?: AuthorityCheck;
  chain?: EscrowChainResult;
  kyc?: KycGate;
  moved?: { status: 409 | 503; body: { ok: false; error: string } } | null;
}

function harness(o: Opts = {}) {
  const fake = fakeChain();
  const counter = o.counter === undefined ? memoryCounter() : o.counter;
  const kycAsked: string[] = [];
  const replay = memoryReplay();
  const app = new Hono<{ Bindings: Env }>().route(
    '/v1/jobs',
    createEscrowRoutes({
      now: () => o.now ?? NOW,
      authorityCheck: () => Promise.resolve(o.authority ?? HIGH),
      authorityMemo: createAuthorityMemo(),
      replayStore: () => replay,
      chain: () => o.chain ?? { ok: true, chain: fake.chain },
      kyc: (_env, account) => {
        kycAsked.push(account);
        return Promise.resolve(o.kyc ?? { allowed: true, enforced: false });
      },
      moved: () => Promise.resolve(o.moved ?? null),
      counter: () => counter,
    }),
  );
  const env = { ENVIRONMENT: 'staging', ESCROW_CREATE_ENABLED: 'true', ESCROW_ARBITERS: JSON.stringify({ 84532: ARBITER }), ...o.env } as unknown as Env;
  const send = async (body: unknown = { account: ACCOUNT, termsHash: TERMS, token: 'USDC', amount: '120000000' }) => {
    const res = await app.request(
      URL_,
      {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9', authorization: `DPoP ${FAST}`, dpop: dpop(FAST, Math.floor((o.now ?? NOW) / 1000)) },
      },
      env,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { send, fake, kycAsked };
}

describe('the factory ABI', () => {
  it('names the deployed factory functions (selectors read from Base Sepolia, 2026-12-11)', () => {
    const sel = (name: 'createSpotEscrow' | 'predictSpotEscrowAddress') => {
      const fn = ESCROW_FACTORY_ABI.find((f) => f.type === 'function' && f.name === name)!;
      return toFunctionSelector(fn as Parameters<typeof toFunctionSelector>[0]);
    };
    expect(sel('createSpotEscrow')).toBe('0xaa476387');
    expect(sel('predictSpotEscrowAddress')).toBe('0x0af7fd22');
  });

  it('encodes the policy in the struct order the contract takes', () => {
    const req = readEscrowRequest({ termsHash: TERMS, token: 'USDC', amount: '5000000' }, NOW_S);
    if ('field' in req) throw new Error(req.field);
    const policy = escrowPolicy(req, ACCOUNT, ARBITER);
    const data = createCalldata(escrowTokenAddress(84532, 'USDC')!, policy, escrowSalt(TERMS));
    const decoded = decodeFunctionData({ abi: ESCROW_FACTORY_ABI, data });
    expect(decoded.functionName).toBe('createSpotEscrow');
    expect(decoded.args[1]).toEqual(policy);
  });
});

describe('the request and the policy', () => {
  it('reads the request strictly, with the defaults', () => {
    expect(readEscrowRequest({ termsHash: TERMS.toUpperCase().replace('0X', '0x'), token: 'USDC', amount: '1000000' }, NOW_S)).toEqual({
      termsHash: TERMS,
      token: 'USDC',
      amount: 1_000_000n,
      start: 0n,
      checkIn: '24h',
      checkOut: '24h',
      dispute: '7d',
      killFeeBps: 1000,
    });
    const ok = { termsHash: TERMS, token: 'USDC', amount: '1000000' };
    expect(readEscrowRequest({ ...ok, termsHash: `0x${'00'.repeat(32)}` }, NOW_S)).toEqual({ field: 'termsHash' });
    expect(readEscrowRequest({ ...ok, token: 'ETH' }, NOW_S)).toEqual({ field: 'token' });
    expect(readEscrowRequest({ ...ok, amount: '999999' }, NOW_S)).toEqual({ field: 'amount' });
    expect(readEscrowRequest({ ...ok, amount: 1000000 }, NOW_S)).toEqual({ field: 'amount' });
    expect(readEscrowRequest({ ...ok, amount: '1000000000001' }, NOW_S)).toEqual({ field: 'amount' });
    expect(readEscrowRequest({ ...ok, token: 'BRS', amount: '1000000000000000000' }, NOW_S)).toMatchObject({ token: 'BRS' });
    expect(readEscrowRequest({ ...ok, start: NOW_S - 1 }, NOW_S)).toEqual({ field: 'start' });
    expect(readEscrowRequest({ ...ok, start: NOW_S + 400 * 86_400 }, NOW_S)).toEqual({ field: 'start' });
    expect(readEscrowRequest({ ...ok, start: NOW_S + 3600 }, NOW_S)).toMatchObject({ start: BigInt(NOW_S + 3600) });
    expect(readEscrowRequest({ ...ok, checkIn: '2h' }, NOW_S)).toEqual({ field: 'checkIn' });
    expect(readEscrowRequest({ ...ok, checkOut: '2m' }, NOW_S)).toEqual({ field: 'checkOut' });
    expect(readEscrowRequest({ ...ok, dispute: 'off' }, NOW_S)).toEqual({ field: 'dispute' });
    expect(readEscrowRequest({ ...ok, killFeeBps: 400 }, NOW_S)).toEqual({ field: 'killFeeBps' });
    expect(readEscrowRequest({ ...ok, checkIn: 'toString' }, NOW_S)).toEqual({ field: 'checkIn' });
  });

  it('makes the hirer funder, recruiter and witness, with no nullifier and the configured arbiter', () => {
    const req = readEscrowRequest({ termsHash: TERMS, token: 'USDC', amount: '1000000', killFeeBps: 2500, checkIn: '3d' }, NOW_S);
    if ('field' in req) throw new Error(req.field);
    expect(escrowPolicy(req, ACCOUNT, ARBITER)).toEqual({
      funder: ACCOUNT,
      recruiter: ACCOUNT,
      workerNullifier: `0x${'00'.repeat(32)}`,
      checkInTimeout: 259_200,
      checkOutTimeout: 86_400,
      witness: ACCOUNT,
      arbiter: ARBITER,
      killFeeBps: 2500,
      amount: 1_000_000n,
      termsHash: TERMS,
      jobStartTime: 0n,
      disputeWindow: 604_800,
    });
  });

  it("pins the salt's derivation, which cofferdam-app's escrow.test.ts pins to the same value", () => {
    expect(escrowSalt(`0x${'ab'.repeat(32)}`)).toBe('0x1d51a682fff87018fd2c318bd0589a3c8017428555faa613f89506c191b4921c');
  });

  it('gives one job one salt, whatever the hash case', () => {
    expect(escrowSalt(TERMS)).toBe(escrowSalt(TERMS.toUpperCase().replace('0X', '0x') as Hex));
    expect(escrowSalt(TERMS)).not.toBe(escrowSalt(`0x${'ac'.repeat(32)}`));
  });
});

describe('createEscrow', () => {
  const req = readEscrowRequest({ termsHash: TERMS, token: 'USDC', amount: '1000000' }, NOW_S) as Exclude<ReturnType<typeof readEscrowRequest>, { field: string }>;
  const policy = escrowPolicy(req, ACCOUNT, ARBITER);
  const token = escrowTokenAddress(84532, 'USDC')!;

  it('sends nothing when the escrow is already at its address', async () => {
    const f = fakeChain();
    f.code.add(PREDICTED.toLowerCase());
    expect(await createEscrow(f.chain, token, policy, escrowSalt(TERMS), 1)).toEqual({ state: 'exists', escrow: PREDICTED, salt: escrowSalt(TERMS) });
    expect(f.sent).toHaveLength(0);
  });

  it('answers pending without a receipt, and exists after a revert that another request beat', async () => {
    expect(await createEscrow(fakeChain({ receipt: 'pending' }).chain, token, policy, escrowSalt(TERMS), 1)).toMatchObject({ state: 'pending' });
    expect(await createEscrow(fakeChain({ receipt: 'reverted', landsAnyway: true }).chain, token, policy, escrowSalt(TERMS), 1)).toMatchObject({ state: 'exists' });
    expect(await createEscrow(fakeChain({ receipt: 'reverted' }).chain, token, policy, escrowSalt(TERMS), 1)).toMatchObject({ state: 'reverted' });
  });
});

describe('POST /v1/jobs/escrow', () => {
  it('creates the escrow for the session account, and logs neither the account nor the terms', async () => {
    const h = harness();
    const r = await h.send();
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ ok: true, state: 'created', escrow: PREDICTED, chainId: 84532, factory: FACTORY, salt: escrowSalt(TERMS) });
    expect(r.body.policy).toMatchObject({ funder: ACCOUNT, witness: ACCOUNT, arbiter: ARBITER, amount: '120000000', termsHash: TERMS });
    expect(h.fake.sent).toHaveLength(1);
    expect(h.fake.sent[0]!.token).toBe(escrowTokenAddress(84532, 'USDC'));
    expect(h.kycAsked).toEqual([ACCOUNT]);
    const all = lines.join('\n').toLowerCase();
    for (const secret of [ACCOUNT.toLowerCase(), ACCOUNT.slice(2).toLowerCase(), TERMS.slice(2), PREDICTED.slice(2).toLowerCase()]) expect(all).not.toContain(secret);
    // Asked again (the answer lost): the same address, nothing sent twice.
    const again = await h.send();
    expect(again).toMatchObject({ status: 200, body: { state: 'exists', escrow: PREDICTED } });
    expect(h.fake.sent).toHaveLength(1);
  });

  it('is a 404 while off', async () => {
    expect((await harness({ env: { ESCROW_CREATE_ENABLED: 'false' } }).send()).status).toBe(404);
    expect((await harness({ env: { ESCROW_CREATE_ENABLED: undefined } }).send()).status).toBe(404);
  });

  it('refuses another account in the body, an unknown key, and a bad field by name', async () => {
    const other = await harness().send({ account: '0x4444444444444444444444444444444444444444', termsHash: TERMS, token: 'USDC', amount: '1000000' });
    expect(other.status).toBe(401);
    expect((await harness().send({ account: ACCOUNT, termsHash: TERMS, token: 'USDC', amount: '1000000', funder: ACCOUNT })).status).toBe(400);
    expect(await harness().send({ account: ACCOUNT, termsHash: TERMS, token: 'USDC', amount: '1' })).toEqual({ status: 400, body: { ok: false, error: 'bad_request', field: 'amount' } });
  });

  it('refuses without a High, for a moved account, and before KYC passes', async () => {
    expect((await harness({ authority: { ...HIGH, tier: TIER.Partner } }).send()).status).toBe(401);
    expect(await harness({ moved: { status: 409, body: { ok: false, error: 'account_moved' } } }).send()).toMatchObject({ status: 409 });
    const blocked = harness({ kyc: { allowed: false, reason: 'blocked' } });
    expect(await blocked.send()).toEqual({ status: 403, body: { ok: false, error: 'kyc_required' } });
    expect(blocked.fake.sent).toHaveLength(0);
    expect(await harness({ kyc: { allowed: false, reason: 'unavailable' } }).send()).toEqual({ status: 503, body: { ok: false, error: 'kyc_unavailable' } });
  });

  it('answers 503 without a creator, and never names the hirer as arbiter', async () => {
    expect(await harness({ chain: { ok: false, error: 'escrow_creator_unconfigured' } }).send()).toEqual({ status: 503, body: { ok: false, error: 'escrow_creator_unconfigured' } });
    expect(await harness({ env: { ESCROW_ARBITERS: JSON.stringify({ 84532: ACCOUNT }) } }).send()).toEqual({ status: 503, body: { ok: false, error: 'escrow_arbiter_invalid' } });
  });

  it('names no arbiter while none is configured: the dead address, with a dispute window that pays the worker', async () => {
    for (const ESCROW_ARBITERS of [undefined, JSON.stringify({ 8453: ARBITER })]) {
      const h = harness({ env: { ESCROW_ARBITERS } });
      const r = await h.send();
      expect(r.status).toBe(201);
      expect(r.body.policy).toMatchObject({ arbiter: NO_ARBITER, disputeWindow: 604_800 });
      expect(h.fake.sent[0]!.policy.arbiter).toBe(NO_ARBITER);
    }
  });

  it("caps one account's creates in a day, counting only escrows it made, and gives back what was never sent", async () => {
    const counter = memoryCounter();
    let n = 0;
    const terms = () => `0x${(++n).toString(16).padStart(64, '0')}`;
    const refused = fakeChain({ refuse: 'Token not allowed' });
    // A refusal sends nothing, so it takes none of the day's creates.
    for (let i = 0; i < 3; i++) {
      await harness({ counter, chain: { ok: true, chain: refused.chain } }).send({ account: ACCOUNT, termsHash: terms(), token: 'USDC', amount: '1000000' });
    }
    for (let i = 0; i < ESCROW_DAILY_CREATES; i++) {
      const h = harness({ counter });
      expect((await h.send({ account: ACCOUNT, termsHash: terms(), token: 'USDC', amount: '1000000' })).status).toBe(201);
    }
    const over = harness({ counter });
    expect(await over.send({ account: ACCOUNT, termsHash: terms(), token: 'USDC', amount: '1000000' })).toEqual({
      status: 429,
      body: { ok: false, error: 'escrow_daily_limit' },
    });
    expect(over.fake.sent).toHaveLength(0);
    // An escrow already made is still answered at the limit.
    over.fake.code.add(PREDICTED.toLowerCase());
    expect((await over.send()).status).toBe(200);
    // Another day has its own creates; another account its own.
    expect(await takeCreate(counter, 84532, ACCOUNT, NOW)).toEqual({ ok: false });
    expect((await takeCreate(counter, 84532, ACCOUNT, NOW + 86_400_000)).ok).toBe(true);
    expect((await takeCreate(counter, 84532, '0x4444444444444444444444444444444444444444', NOW)).ok).toBe(true);
  });

  it('answers an escrow made earlier though its start has passed, and refuses a new one', async () => {
    const h = harness();
    const start = NOW_S + 60;
    const body = { account: ACCOUNT, termsHash: TERMS, token: 'USDC', amount: '1000000', start };
    expect((await h.send(body)).status).toBe(201);
    const later = harness({ now: NOW + 120_000 });
    later.fake.code.add(PREDICTED.toLowerCase());
    expect(await later.send(body)).toMatchObject({ status: 200, body: { state: 'exists' } });
    expect(await harness({ now: NOW + 120_000 }).send(body)).toEqual({ status: 400, body: { ok: false, error: 'bad_request', field: 'start' } });
  });

  it('admits only the chain the environment serves, and needs the quota object outside development', async () => {
    expect((await harness({ env: { ENVIRONMENT: 'production' } }).send()).status).toBe(401);
    expect(await harness({ counter: null }).send()).toEqual({ status: 503, body: { ok: false, error: 'escrow_quota_unprovisioned' } });
    expect((await harness({ counter: null, env: { ENVIRONMENT: 'development' } }).send()).status).toBe(201);
  });

  it("names the contract's refusal and the budget's stop, sending nothing", async () => {
    const refused = fakeChain({ refuse: 'Not authorized' });
    expect(await harness({ chain: { ok: true, chain: refused.chain } }).send()).toEqual({
      status: 422,
      body: { ok: false, error: 'escrow_create_refused', reason: 'Not authorized' },
    });
    const stopped = fakeChain({ budgetStop: true });
    expect(await harness({ chain: { ok: true, chain: stopped.chain } }).send()).toEqual({ status: 503, body: { ok: false, error: 'escrow_budget_exhausted' } });
  });
});

describe('rpcEscrowChain, the budgeted send', () => {
  const env = { ENVIRONMENT: 'staging' } as unknown as Env;
  const token = escrowTokenAddress(84532, 'USDC')!;
  const req = readEscrowRequest({ termsHash: TERMS, token: 'USDC', amount: '1000000' }, NOW_S) as Exclude<ReturnType<typeof readEscrowRequest>, { field: string }>;
  const policy = escrowPolicy(req, ACCOUNT, ARBITER);
  const salt = escrowSalt(TERMS);

  function world(o: { simulate?: 'ok' | 'revert' | 'node'; send?: 'ok' | 'refused' | 'uncertain'; chainId?: number; stop?: boolean } = {}) {
    const calls: string[] = [];
    const node = {
      getChainId: () => Promise.resolve(o.chainId ?? 84532),
      readContract: () => Promise.resolve(PREDICTED),
      getCode: () => Promise.resolve('0x'),
      simulateContract: () => {
        calls.push('simulate');
        if (o.simulate === 'revert') {
          return Promise.reject(new BaseError('reverted', { cause: new ContractFunctionRevertedError({ abi: ESCROW_FACTORY_ABI, functionName: 'createSpotEscrow', message: 'Token not allowed' }) }));
        }
        if (o.simulate === 'node') return Promise.reject(new Error('fetch failed'));
        return Promise.resolve({});
      },
      waitForTransactionReceipt: () => Promise.resolve({ status: 'success', transactionHash: `0x${'cd'.repeat(32)}`, gasUsed: 2_000_000n, effectiveGasPrice: 10n, l1Fee: 5n }),
    } as unknown as EscrowNode;
    const creator = {
      address: CREATOR as Address,
      sendTransaction: (tx: { to: Address; data: Hex }, opts?: { onAttemptError?: (a: number, c: 'transient', m: string) => void }) => {
        calls.push(`send:${tx.to}:${decodeFunctionData({ abi: ESCROW_FACTORY_ABI, data: tx.data }).functionName}`);
        if (o.send === 'refused') return Promise.reject(new SendRefusedError('insufficient funds', false, { nothingSent: true }));
        if (o.send === 'uncertain') {
          opts?.onAttemptError?.(1, 'transient', 'timeout');
          return Promise.reject(new Error('timeout'));
        }
        return Promise.resolve(`0x${'cd'.repeat(32)}` as Hex);
      },
    };
    const budget: KeyBudget = {
      admit: () => {
        calls.push('admit');
        return Promise.resolve(o.stop ? null : { release: () => Promise.resolve(void calls.push('release')) });
      },
      spend: (tx, gas) => Promise.resolve(void calls.push(`spend:${gas}`)),
    };
    const r = rpcEscrowChain(env, 84532, { node, creator, budget });
    if (!r.ok) throw new Error(r.error);
    return { chain: r.chain, calls };
  }

  it('simulates, admits, sends the create to the factory, and counts the receipt gas', async () => {
    const w = world();
    expect(await createEscrow(w.chain, token, policy, salt, 1)).toMatchObject({ state: 'created', escrow: PREDICTED });
    expect(w.calls).toEqual(['simulate', 'admit', `send:${FACTORY}:createSpotEscrow`, 'spend:20000005']);
  });

  it("names the contract's revert without counting a call", async () => {
    const w = world({ simulate: 'revert' });
    await expect(w.chain.send(token, policy, salt)).rejects.toMatchObject({ name: 'EscrowCreateRefused', reason: 'Token not allowed' });
    expect(w.calls).toEqual(['simulate']);
    await expect(world({ simulate: 'node' }).chain.send(token, policy, salt)).rejects.toThrow('fetch failed');
  });

  it('gives the call back when nothing went out, and keeps it when a send may have', async () => {
    const refused = world({ send: 'refused' });
    await expect(refused.chain.send(token, policy, salt)).rejects.toBeInstanceOf(SendRefusedError);
    expect(refused.calls.at(-1)).toBe('release');
    const uncertain = world({ send: 'uncertain' });
    await expect(uncertain.chain.send(token, policy, salt)).rejects.toBeInstanceOf(EscrowSendUncertain);
    expect(uncertain.calls).not.toContain('release');
    const stopped = world({ stop: true });
    await expect(stopped.chain.send(token, policy, salt)).rejects.toBeInstanceOf(EscrowBudgetStop);
    expect(stopped.calls).toEqual(['simulate', 'admit']);
  });

  it('refuses a node that serves another chain, and a chain without a factory', async () => {
    await expect(world({ chainId: 8453 }).chain.predict(token, policy, salt)).rejects.toThrow('another chain');
    expect(rpcEscrowChain(env, 8453)).toEqual({ ok: false, error: 'chain_unsupported' });
    expect(rpcEscrowChain(env, 84532)).toEqual({ ok: false, error: 'escrow_creator_unconfigured' });
  });
});
