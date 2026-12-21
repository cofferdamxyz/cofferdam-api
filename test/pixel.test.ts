// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { concatHex, encodeFunctionData, toHex, zeroAddress, zeroHash, type Address, type Hex } from 'viem';
import { parseGenesis, generation, factoryAbi, executeAbi, moduleAddress, suffix } from '../src/pixel/policy.js';

function fixture(module: Address = moduleAddress, value = 0n) {
  const config = concatHex([zeroHash, zeroHash]);
  const deploy = encodeFunctionData({ abi: factoryAbi, functionName: 'deployAccount',
    args: [module, config, [[], [], [], [], 0n, 0], zeroHash] });
  const call = encodeFunctionData({ abi: executeAbi, functionName: 'execute', args: [moduleAddress, value, '0x'] });
  const gas = toHex(100000n, { size: 16 });
  return { chainId: 84532, entryPoint: generation.entryPoint, userOp: {
    sender: moduleAddress, initCode: concatHex([generation.factory, deploy]), callData: concatHex([call, suffix]),
    nonce: '0', preVerificationGas: '100000', accountGasLimits: concatHex([gas, gas]), gasFees: concatHex([gas, gas]),
    paymasterAndData: concatHex([generation.paymaster, gas, gas]), signature: concatHex([zeroHash, '0xab']),
  } };
}
describe('Pixel genesis relay admission', () => {
  it('forwards only a single canonical initialization to the attester', () => {
    expect(parseGenesis(fixture()).assertion).toBe('0xab');
    expect(() => parseGenesis(fixture(zeroAddress))).toThrow();
    expect(() => parseGenesis(fixture(moduleAddress, 1n))).toThrow();
    for (const extra of [{ chainId: 8453 }, { entryPoint: zeroAddress }, { userOps: [] }, { entryPoint: null }])
      expect(() => parseGenesis({ ...fixture(), ...extra })).toThrow();
  });
  it('refuses a different generation, authority, malformed op and excess fees', () => {
    const body = fixture();
    const op = body.userOp;
    const swap = (s: Hex) => zeroAddress + s.slice(42);
    for (const patch of [{ nonce: '1' }, { initCode: '0x' }, { initCode: swap(op.initCode) },
      { paymasterAndData: swap(op.paymasterAndData) }, { sender: zeroAddress }, { signature: zeroHash },
      { signature: concatHex([toHex(1n, { size: 32 }), '0xab']) },
      { callData: op.callData + '00' }, { initCode: op.initCode + '00' }, { gasFees: '0x' + 'ff'.repeat(32) }])
      expect(() => parseGenesis({ ...body, userOp: { ...op, ...patch } })).toThrow();
  });
});

it('reports an unconfigured relay when a binding or signer is missing', async () => {
  const { default: worker } = await import('../src/pixel/index.js');
  const env = { PIXEL_ATTESTER: { health: async () => generation.id } } as unknown as Parameters<typeof worker.fetch>[1];
  const health = await worker.fetch(new Request('https://local/health'), env);
  expect(health.status).toBe(503);
  expect(await health.json()).toEqual({ generation: generation.id, attester: true, configured: false });
  const post = (path: string) => worker.fetch(new Request('https://local' + path, {
    method: 'POST', headers: { 'content-length': '2' }, body: '{}',
  }), env);
  expect((await post('/v1/aa/user-operation')).status).toBe(503);
  expect((await post('/v1/ceremony')).status).toBe(404);
  expect((await post('/v1/pepper/evaluate')).status).toBe(404);
});
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
