// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** Whether an account is our factory's (`services/pepper/provenance.ts`), and the cap on an account's authorities. */

import { readFileSync } from 'node:fs';

import { ContractFunctionExecutionError, ContractFunctionRevertedError, HttpRequestError, encodeAbiParameters, keccak256, type Address, type Hex } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const node = vi.hoisted(() => ({ client: null as unknown, off: false }));
vi.mock('../src/chain/chains.js', async (original) => ({
  ...(await original<typeof Chains>()),
  chainContext: (_env: unknown, chainId: number, tables: Record<number, unknown>) => (node.off ? null : { chainId, client: node.client, deployments: tables[chainId] }),
}));

import { checkOnChainAuthority, MAX_AUTHORITIES_READ } from '../src/services/authorityCheck.js';
import type * as Chains from '../src/chain/chains.js';
import { DEPLOYMENTS_BY_CHAIN } from '../src/chain/deployments.js';
import { accountProvenance, isSalt } from '../src/services/pepper/provenance.js';

const real = JSON.parse(readFileSync(new URL('./fixtures/account/baseSepolia.json', import.meta.url), 'utf8')) as { account: Address; code: Hex };
const FACTORY = DEPLOYMENTS_BY_CHAIN[84532].CofferdamAccountFactory4337!.address;
const MODULE: Address = '0x1111111111111111111111111111111111111111';
const FAKE: Address = '0x2222222222222222222222222222222222222222';
const SALT: Hex = `0x${'5a'.repeat(32)}`;
const NONE = { targets: [], selectors: [], codeHashes: [], codeSelectors: [], valueCap: 0n, expiry: 0 };

/** The factory's address for a configuration: any function of all of it, as CREATE2 is. */
const derive = (module: Address, config: Hex, permission: typeof NONE, salt: Hex): Address =>
  `0x${keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'bytes' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }],
      [module, config, permission.valueCap, BigInt(permission.targets.length), salt],
    ),
  ).slice(-40)}`;

const reverted = () => new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: [], functionName: 'x' }), { abi: [], functionName: 'x' });
const down = () => new ContractFunctionExecutionError(new HttpRequestError({ url: 'http://node' }), { abi: [], functionName: 'x' });

interface World {
  config: Hex;
  permission: typeof NONE;
  code: Hex | undefined;
  fail: Partial<Record<'getCode' | 'getAuthority' | 'getPermission' | 'getAddress', () => Error>>;
  factoryAsked: Address[];
}
let w: World;
beforeEach(() => {
  w = { config: '0xabcd', permission: NONE, code: '0x60', fail: {}, factoryAsked: [] };
  node.off = false;
  node.client = {
    getCode: () => (w.fail.getCode ? Promise.reject(w.fail.getCode()) : Promise.resolve(w.code)),
    readContract: ({ address, functionName, args }: { address: Address; functionName: 'getAuthority' | 'getPermission' | 'getAddress'; args: never[] }) => {
      const fail = w.fail[functionName];
      if (fail) return Promise.reject(fail());
      if (functionName === 'getAuthority') return Promise.resolve([MODULE, 1, false, w.config]);
      if (functionName === 'getPermission') return Promise.resolve(w.permission);
      w.factoryAsked.push(address);
      return Promise.resolve(derive(args[0]!, args[1]!, args[2]!, args[3]!));
    },
  };
});
const ours = () => derive(MODULE, w.config, w.permission, SALT);
const ask = (account: Address, salt = SALT, chainId = 84532) => accountProvenance({}, account, chainId, salt);

describe("an account's origin", () => {
  it('is ours when the factory gives its address for what it says of itself', async () => {
    expect(await ask(ours())).toBe('ours');
    // Its first authority revoked since, and the address in any case.
    expect(await ask(ours().toUpperCase().replace('0X', '0x') as Address)).toBe('ours');
    expect(w.factoryAsked).toEqual([FACTORY, FACTORY]);
  });

  it('is not ours for a contract that answers the same, or a salt of another account', async () => {
    expect(await ask(FAKE)).toBe('not_ours');
    expect(await ask(ours(), `0x${'5b'.repeat(32)}`)).toBe('not_ours');
    const real = ours();
    w.config = '0xabce';
    expect(await ask(real)).toBe('not_ours');
    w.config = '0xabcd';
    w.permission = { ...NONE, valueCap: 1n };
    expect(await ask(real)).toBe('not_ours');
  });

  it('is not ours without code, on a chain without our factory, or on one not read', async () => {
    for (const code of [undefined, '0x'] as const) {
      w.code = code;
      expect(await ask(ours())).toBe('not_ours');
    }
    w.code = '0x60';
    expect(await ask(ours(), SALT, 8453)).toBe('not_ours');
    node.off = true;
    expect(await ask(ours())).toBe('not_ours');
  });

  it('tells an account that cannot answer from a node that did not', async () => {
    for (const f of ['getAuthority', 'getPermission'] as const) {
      w.fail = { [f]: reverted };
      expect(await ask(ours())).toBe('not_ours');
      w.fail = { [f]: down };
      expect(await ask(ours())).toBe('unavailable');
    }
    w.fail = { getCode: down };
    expect(await ask(ours())).toBe('unavailable');
    for (const error of [down, reverted]) {
      w.fail = { getAddress: error };
      expect(await ask(ours())).toBe('unavailable');
    }
  });

  it('never asks the factory about more than an account of ours could say', async () => {
    w.config = `0x${'ab'.repeat(1025)}`;
    expect(await ask(ours())).toBe('not_ours');
    w.config = '0xabcd';
    w.permission = { ...NONE, targets: Array.from({ length: 65 }, () => MODULE) as never };
    expect(await ask(ours())).toBe('not_ours');
    expect(w.factoryAsked).toEqual([]);
  });

  it('takes a salt of 32 bytes alone', () => {
    expect(isSalt(SALT)).toBe(true);
    for (const bad of ['0x', SALT.slice(0, -1), `${SALT}0`, SALT.slice(2), 1, null, undefined, {}]) expect(isSalt(bad)).toBe(false);
  });
});

describe('the authority check', () => {
  it('reads so many authorities and no more, whatever a contract claims', async () => {
    let reads = 0;
    node.client = {
      getCode: () => Promise.resolve(real.code),
      readContract: ({ functionName }: { functionName: string }) => {
        if (functionName === 'authorityCount') return Promise.resolve(2n ** 255n);
        reads += 1;
        return Promise.resolve([MODULE, 1, true, '0x']);
      },
    };
    const att = { accountAddress: real.account, chainId: 84532, alg: 'p256', publicKey: { qx: `0x${'1'.repeat(64)}`, qy: `0x${'2'.repeat(64)}` } };
    expect(await checkOnChainAuthority(att as never, {})).toEqual({ status: 'not_found' });
    expect(BigInt(reads)).toBe(MAX_AUTHORITIES_READ);
  });
});
