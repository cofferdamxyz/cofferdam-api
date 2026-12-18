// Copyright (c) 2026 Cofferdam Inc
// SPDX-License-Identifier: Apache-2.0

/** The UserOperation relay: parsing, policy and the route against a fake submitter. */

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { encodePacked, type Address, type Hex } from 'viem';

import type { Env } from '../src/env.js';
import { UserOpSubmitError, createAaRoutes, policyWithOneTimePaymaster } from '../src/routes/aa.js';
import {
  DEFAULT_USER_OP_POLICY,
  ENTRY_POINT_V07,
  ENTRY_POINT_V09,
  MAX_BUNDLE_OPS,
  checkUserOperationPolicy,
  checkUserOperationsPolicy,
  parseUserOperationBody,
  parseUserOperationsBody,
  unpackGasFees,
  unpackGasLimits,
  unpackPaymasterAndData,
} from '../src/services/userOp.js';

const PAYMASTER: Address = '0x5ffb8bA851DCf7A592B85fc2567e72449214204e';
const FACTORY: Address = '0x35CeBf87f5DAE7be7cf755067d30fC65Fa541F3D';
const SENDER: Address = '0x80967a159A00dcabe2DeAF86b68249acfc45C265';
// Two generations (workspace decision 0114): the v0.9 one current, the v0.7 one previous.
const PAYMASTER_09: Address = '0x00000000000000000000000000000000000009a0';
const FACTORY_09: Address = '0x00000000000000000000000000000000000009f0';
const G07 = { id: 'g07', entryPoint: ENTRY_POINT_V07, paymaster: PAYMASTER, factory: FACTORY };
const G09 = { id: 'g09', entryPoint: ENTRY_POINT_V09, paymaster: PAYMASTER_09, factory: FACTORY_09 };
const policy = { ...DEFAULT_USER_OP_POLICY, generations: [G09, G07] };

const pack = (a: bigint, b: bigint): Hex => encodePacked(['uint128', 'uint128'], [a, b]);
const pmData = (paymaster: Address = PAYMASTER): Hex =>
  encodePacked(['address', 'uint128', 'uint128'], [paymaster, 1_500_000n, 100_000n]);

function wireOp(overrides: Partial<Record<string, string>> = {}) {
  return {
    sender: SENDER,
    nonce: '0',
    initCode: '0x',
    callData: '0x1234',
    accountGasLimits: pack(1_500_000n, 1_500_000n),
    preVerificationGas: '0',
    gasFees: pack(1_000_000n, 11_000_000n),
    paymasterAndData: pmData(),
    signature: '0x' + 'ab'.repeat(96),
    ...overrides,
  };
}

describe('parseUserOperationBody', () => {
  it('parses decimal and hex bigints and checksums the sender', () => {
    const { entryPoint, userOp } = parseUserOperationBody({ userOp: wireOp({ nonce: '0x1a', preVerificationGas: '42' }) });
    expect(entryPoint).toBeNull(); // named by the paymaster's generation in the policy
    expect(parseUserOperationBody({ entryPoint: ENTRY_POINT_V09.toLowerCase(), userOp: wireOp() }).entryPoint).toBe(ENTRY_POINT_V09);
    expect(userOp.nonce).toBe(26n);
    expect(userOp.preVerificationGas).toBe(42n);
    expect(userOp.sender).toBe(SENDER);
  });
  it('rejects malformed fields', () => {
    expect(() => parseUserOperationBody({ entryPoint: 'nope', userOp: wireOp() })).toThrow(/address/);
    expect(() => parseUserOperationBody({ userOp: wireOp({ accountGasLimits: '0x00' }) })).toThrow(/32 bytes/);
    expect(() => parseUserOperationBody({ userOp: wireOp({ nonce: '-1' }) })).toThrow(/nonce/);
    expect(() => parseUserOperationBody({ userOp: wireOp({ sender: 'nope' }) })).toThrow(/address/);
  });
});

describe('packing helpers', () => {
  it('unpack the v0.7 bytes32 pairs and paymasterAndData', () => {
    expect(unpackGasLimits(pack(7n, 9n))).toEqual({ verificationGasLimit: 7n, callGasLimit: 9n });
    expect(unpackGasFees(pack(1n, 2n))).toEqual({ maxPriorityFeePerGas: 1n, maxFeePerGas: 2n });
    expect(unpackPaymasterAndData(pmData())).toEqual({ paymaster: PAYMASTER, verificationGasLimit: 1_500_000n, postOpGasLimit: 100_000n });
    expect(unpackPaymasterAndData('0x')).toBeNull();
  });
});

describe('checkUserOperationPolicy', () => {
  const parse = (o: Partial<Record<string, string>>) => parseUserOperationBody({ userOp: wireOp(o) }).userOp;
  it("accepts a sponsored op from a generation's factory and answers its generation", () => {
    expect(checkUserOperationPolicy(parse({ initCode: FACTORY + 'ab'.repeat(40) }), policy, null)).toBe(G07);
    expect(checkUserOperationPolicy(parse({ initCode: FACTORY + 'ab'.repeat(40) }), policy, ENTRY_POINT_V07)).toBe(G07);
    const v09 = parse({ paymasterAndData: pmData(PAYMASTER_09), initCode: FACTORY_09 + 'ab'.repeat(40) });
    expect(checkUserOperationPolicy(v09, policy, ENTRY_POINT_V09)).toBe(G09);
    expect(checkUserOperationPolicy(v09, policy, null)).toBe(G09);
  });
  it('refuses an unsponsored op, a foreign paymaster and a foreign factory', () => {
    expect(() => checkUserOperationPolicy(parse({ paymasterAndData: '0x' }), policy, null)).toThrow(/sponsored/);
    expect(() => checkUserOperationPolicy(parse({ paymasterAndData: pmData(SENDER) }), policy, null)).toThrow(/not the Cofferdam paymaster/);
    expect(() => checkUserOperationPolicy(parse({ initCode: SENDER + 'ab'.repeat(40) }), policy, null)).toThrow(/factory/);
  });
  it("refuses an EntryPoint no generation pins, and mixes of two generations' parts", () => {
    expect(() => checkUserOperationPolicy(parse({}), policy, SENDER)).toThrow(/no Cofferdam generation/);
    // The v0.7 paymaster through v0.9, and the v0.9 paymaster through v0.7.
    expect(() => checkUserOperationPolicy(parse({}), policy, ENTRY_POINT_V09)).toThrow(/paymaster .* for this EntryPoint/);
    expect(() => checkUserOperationPolicy(parse({ paymasterAndData: pmData(PAYMASTER_09) }), policy, ENTRY_POINT_V07)).toThrow(/for this EntryPoint/);
    // One generation's paymaster with the other's factory.
    expect(() => checkUserOperationPolicy(parse({ paymasterAndData: pmData(PAYMASTER_09), initCode: FACTORY + 'ab'.repeat(40) }), policy, null)).toThrow(
      /factory_not_ours|not the Cofferdam factory of this generation/,
    );
  });
  it('caps gas, fees and the prefund', () => {
    expect(() => checkUserOperationPolicy(parse({ accountGasLimits: pack(6_000_000n, 1n) }), policy, null)).toThrow(/verificationGasLimit/);
    expect(() => checkUserOperationPolicy(parse({ gasFees: pack(1n, 20_000_000_000n) }), policy, null)).toThrow(/maxFeePerGas/);
    expect(() => checkUserOperationPolicy(parse({ accountGasLimits: pack(4_000_000n, 4_000_000n), gasFees: pack(1n, 10_000_000_000n) }), policy, null)).toThrow(/prefund/);
  });
});

describe('POST /v1/aa/user-operation', () => {
  const env = (overrides: Partial<Env> = {}) => ({ RELAYER_PRIVATE_KEY: '0x' + '11'.repeat(32), ...overrides }) as unknown as Env;
  type Submit = (env: Env, op: unknown, admit: () => Promise<void>) => Promise<{ txHash: Hex; receipt: 'success' | 'pending' }>;
  const sentOk = { txHash: '0xbeef' as Hex, receipt: 'success' as const };
  const app = (submit: Submit) => {
    const h = new Hono();
    h.route('/v1/aa', createAaRoutes({ policy, submit: submit as never }));
    return h;
  };
  const post = (h: ReturnType<typeof app>, body: unknown, e = env(), headers: Record<string, string> = {}) =>
    h.request('/v1/aa/user-operation', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }, e);
  /** The recording limiter from the chat tests: every key, in order, across both bindings. */
  function limiters(deny: (key: string) => boolean = () => false) {
    const keys: string[] = [];
    const rl = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: !deny(key) }) };
    return { keys, env: env({ AA_RELAY_RL: rl, AA_RELAY_IP_RL: rl } as unknown as Partial<Env>) };
  }
  const IP = { 'cf-connecting-ip': '203.0.113.7' };
  /** A submitter shaped like `submitUserOperation`: simulate, admit, send. */
  const simulated = (simulation: 'pass' | 'fail', sent: unknown[] = []): Submit => async (_e, op, admit) => {
    if (simulation === 'fail') throw new UserOpSubmitError('simulation_failed', 'FailedOp: AA24 signature error');
    await admit();
    sent.push(op);
    return sentOk;
  };

  it('relays a good op and answers 202 with the tx hash', async () => {
    const seen: unknown[] = [];
    const res = await post(app(async (_e, op) => { seen.push(op); return sentOk; }), { userOp: wireOp() });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ ok: true, txHash: '0xbeef', entryPoint: ENTRY_POINT_V07, receipt: 'success' });
    expect((seen[0] as { sender: string }).sender).toBe(SENDER);
  });
  it('counts the per-sender bucket only after policy and the simulation pass', async () => {
    const policyFail = limiters();
    expect((await post(app(simulated('pass')), { userOp: wireOp({ paymasterAndData: '0x' }) }, policyFail.env, IP)).status).toBe(400);
    expect(policyFail.keys).toEqual(['aa:global', 'aa-ip:203.0.113.7']);

    const simFail = limiters();
    expect((await post(app(simulated('fail')), { userOp: wireOp() }, simFail.env, IP)).status).toBe(400);
    expect(simFail.keys).toEqual(['aa:global', 'aa-ip:203.0.113.7']);

    const ok = limiters();
    expect((await post(app(simulated('pass')), { userOp: wireOp() }, ok.env, IP)).status).toBe(202);
    expect(ok.keys).toEqual(['aa:global', 'aa-ip:203.0.113.7', `aa:${SENDER.toLowerCase()}`]);

    // A spent sender bucket refuses after the simulation and before the send.
    const sent: unknown[] = [];
    const busy = limiters((key) => key === `aa:${SENDER.toLowerCase()}`);
    const limited = await post(app(simulated('pass', sent)), { userOp: wireOp() }, busy.env, IP);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
    expect(sent).toHaveLength(0);
  });

  it('turns a busy network away before policy and the simulation', async () => {
    let called = false;
    const rl = limiters((key) => key.startsWith('aa-ip:'));
    const res = await post(app(async () => ((called = true), sentOk)), { userOp: wireOp() }, rl.env, IP);
    expect(res.status).toBe(429);
    expect(rl.keys).toEqual(['aa:global', 'aa-ip:203.0.113.7']);
    expect(called).toBe(false);
  });

  it('maps policy, simulation, relay and configuration failures', async () => {
    const h = app(async () => { throw new UserOpSubmitError('simulation_failed', 'FailedOp: AA14 initCode must return sender'); });
    expect((await post(h, { userOp: wireOp({ paymasterAndData: '0x' }) })).status).toBe(400);
    const sim = await post(h, { userOp: wireOp() });
    expect(sim.status).toBe(400);
    expect(await sim.json()).toMatchObject({ error: 'simulation_failed', message: expect.stringContaining('AA14') });
    const relay = app(async () => { throw new UserOpSubmitError('relay_failed', 'nonce too low'); });
    expect((await post(relay, { userOp: wireOp() })).status).toBe(502);
    expect((await post(h, { userOp: wireOp() }, env({ RELAYER_PRIVATE_KEY: undefined }))).status).toBe(503);
    expect((await post(h, 'not json' as unknown)).status).toBe(400);
  });

  it('answers the execution pre-flight and the op\'s own outcome honestly (decision 0080)', async () => {
    const reverted = await post(app(async () => { throw new UserOpSubmitError('execution_reverted', 'WrongBoundDigest'); }), { userOp: wireOp() });
    expect(reverted.status).toBe(400);
    expect(await reverted.json()).toEqual({ ok: false, error: 'execution_reverted', message: 'WrongBoundDigest' });

    const mined = await post(
      app(async () => { throw new UserOpSubmitError('user_op_reverted', 'IdentifierAlreadyBound', '0xfeed'); }),
      { userOp: wireOp() },
    );
    expect(mined.status).toBe(422);
    expect(await mined.json()).toEqual({ ok: false, error: 'user_op_reverted', message: 'IdentifierAlreadyBound', txHash: '0xfeed' });

    const unavailable = await post(app(async () => { throw new UserOpSubmitError('preflight_unavailable', 'eth_simulateV1 unsupported'); }), { userOp: wireOp() });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ ok: false, error: 'preflight_unavailable' });

    const pending = await post(app(async () => ({ txHash: '0xbeef' as Hex, receipt: 'pending' as const })), { userOp: wireOp() });
    expect(pending.status).toBe(202);
    expect(await pending.json()).toMatchObject({ ok: true, txHash: '0xbeef', receipt: 'pending' });
  });

  it('appends the one-time account generation only when ONE_TIME_PAYMASTER_ADDRESS is configured', () => {
    expect(policyWithOneTimePaymaster(policy, {})).toBe(policy);
    const otFactory: Address = '0x19d57AF6Dc6CBc833EBBc58a06Cc4DCBBF84F945';
    const otPaymaster: Address = '0x00000000000000000000000000000000000009b1';
    const extended = policyWithOneTimePaymaster(policy, {
      ONE_TIME_FACTORY: otFactory,
      ONE_TIME_PAYMASTER_ADDRESS: otPaymaster,
    });
    const op = parseUserOperationBody({
      userOp: wireOp({ paymasterAndData: pmData(otPaymaster), initCode: otFactory + 'ab'.repeat(36) }),
    }).userOp;
    expect(checkUserOperationPolicy(op, extended, ENTRY_POINT_V09).id).toBe('base-sepolia-one-time');
    expect(() => checkUserOperationPolicy(op, policy, ENTRY_POINT_V09)).toThrow(/paymaster/);

    // Optional OT2 generation requires both factory + paymaster and refuses the fixture placeholder.
    const ot2Factory: Address = '0x00000000000000000000000000000000000009f2';
    const ot2Paymaster: Address = '0x00000000000000000000000000000000000009b2';
    expect(policyWithOneTimePaymaster(policy, { ONE_TIME_OT2_FACTORY: ot2Factory })).toBe(policy);
    expect(
      policyWithOneTimePaymaster(policy, {
        ONE_TIME_OT2_FACTORY: '0x59DAe9808abd873C1c736C063A29e96C53bebb22',
        ONE_TIME_OT2_PAYMASTER_ADDRESS: ot2Paymaster,
      }),
    ).toBe(policy);
    const withOt2 = policyWithOneTimePaymaster(policy, {
      ONE_TIME_FACTORY: otFactory,
      ONE_TIME_PAYMASTER_ADDRESS: otPaymaster,
      ONE_TIME_OT2_FACTORY: ot2Factory,
      ONE_TIME_OT2_PAYMASTER_ADDRESS: ot2Paymaster,
    });
    const ot2Op = parseUserOperationBody({
      userOp: wireOp({ paymasterAndData: pmData(ot2Paymaster), initCode: ot2Factory + 'cd'.repeat(36) }),
    }).userOp;
    expect(checkUserOperationPolicy(ot2Op, withOt2, ENTRY_POINT_V09).id).toBe('base-sepolia-one-time-ot2');
  });

  it('rejects multi-op bundles carrying more than 4 ERC-5564 announcing ops (matches MAX_KEPT_PER_TX)', () => {
    const announcingCallData = (`0x12345678${'00'.repeat(12)}55649e01b5df198d18d95b5cc5051630cfd45564`) as Hex;
    const opWithAnn = (n: number) =>
      wireOp({
        paymasterAndData: pmData(PAYMASTER_09),
        sender: `0x00000000000000000000000000000000000000a${n}` as Address,
        callData: announcingCallData,
      });
    const four = parseUserOperationsBody({ entryPoint: ENTRY_POINT_V09, userOps: [1, 2, 3, 4].map(opWithAnn) });
    expect(checkUserOperationsPolicy(four.userOps, policy, ENTRY_POINT_V09)).toHaveLength(4);
    const five = parseUserOperationsBody({ entryPoint: ENTRY_POINT_V09, userOps: [1, 2, 3, 4, 5].map(opWithAnn) });
    expect(() => checkUserOperationsPolicy(five.userOps, policy, ENTRY_POINT_V09)).toThrow(/at most 4 handle-announcing/);
  });

  it('parses and relays atomic multi-op userOps[] bundles (A -> F, B -> F, F -> target)', async () => {
    const opA = wireOp({ paymasterAndData: pmData(PAYMASTER_09), nonce: '0' });
    const opB = wireOp({ paymasterAndData: pmData(PAYMASTER_09), sender: '0x00000000000000000000000000000000000000b2', nonce: '0' });
    const opF = wireOp({ paymasterAndData: pmData(PAYMASTER_09), sender: '0x00000000000000000000000000000000000000f3', nonce: '0' });

    const parsed = parseUserOperationsBody({ entryPoint: ENTRY_POINT_V09, userOps: [opA, opB, opF] });
    expect(parsed.userOps).toHaveLength(3);
    expect(checkUserOperationsPolicy(parsed.userOps, policy, parsed.entryPoint).every((g) => g.entryPoint === ENTRY_POINT_V09)).toBe(true);

    // Refuses empty, over-cap, mixed userOp+userOps, and mixed EntryPoints.
    expect(() => parseUserOperationsBody({ userOps: [] })).toThrow(/non-empty/);
    expect(() => parseUserOperationsBody({ userOps: Array.from({ length: MAX_BUNDLE_OPS + 1 }, () => opA) })).toThrow(/at most/);
    expect(() => parseUserOperationsBody({ userOp: opA, userOps: [opA] })).toThrow(/not both/);
    const mixed = parseUserOperationsBody({ userOps: [opA, wireOp({ paymasterAndData: pmData(PAYMASTER) })] });
    expect(() => checkUserOperationsPolicy(mixed.userOps, policy, null)).toThrow(/same EntryPoint/);

    let receivedCount = 0;
    const h = new Hono();
    h.route(
      '/v1/aa',
      createAaRoutes({
        policy,
        submit: (async () => sentOk) as never,
        submitBatch: (async (_e: unknown, ops: readonly unknown[], admit: () => Promise<void>) => {
          await admit();
          receivedCount = ops.length;
          return sentOk;
        }) as never,
      }),
    );
    const res = await post(h, { entryPoint: ENTRY_POINT_V09, userOps: [opA, opB, opF] });
    expect(res.status).toBe(202);
    expect(receivedCount).toBe(3);
    expect(await res.json()).toMatchObject({ ok: true, txHash: '0xbeef', entryPoint: ENTRY_POINT_V09, receipt: 'success' });
  });
});
