// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The authority check against a fork of Base Sepolia (opt-in): a real account
 * passes, and what answers as it would does not.
 *
 *   base-anvil --fork-url https://sepolia.base.org --port 8548 --hardfork prague
 *   SEPOLIA_FORK_URL=http://127.0.0.1:8548 yarn vitest run test/accountCode.live.test.ts
 *
 * It writes to the fork (contracts, code): never point it at a public node.
 */

import { readFileSync } from 'node:fs';

import { concat, createTestClient, decodeAbiParameters, http, publicActions, walletActions, type Address, type Hex } from 'viem';
import { baseSepolia } from 'viem/chains';
import { beforeAll, describe, expect, it } from 'vitest';

import { DEPLOYMENTS_BY_CHAIN, SEPOLIA_DEPLOYMENTS } from '../src/chain/deployments.js';
import { checkOnChainAuthority, COFFERDAM_ACCOUNT_AUTHORITY_ABI } from '../src/services/authorityCheck.js';
import type { PasskeySession } from '../src/services/sessionAttestation.js';

const FORK = process.env.SEPOLIA_FORK_URL ?? '';
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(FORK);
const real = JSON.parse(readFileSync(new URL('./fixtures/account/baseSepolia.json', import.meta.url), 'utf8')) as { account: Address; code: Hex };
/** Anvil's first account. */
const DEPLOYER: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const EOA: Address = '0x00000000000000000000000000000000000e0a01';

/** Every call forwarded to `target` as a staticcall, its answer returned: 38 bytes. */
const forwarder = (target: Address): Hex => concat(['0x365f5f375f5f365f73', target, '0x5afa3d5f5f3e3d5ff3']);
/** Creation code that returns `runtime` as it is. */
const creating = (runtime: Hex): Hex => concat([`0x61${((runtime.length - 2) / 2).toString(16).padStart(4, '0')}80600a5f395ff3`, runtime]);

describe.skipIf(!LOCAL)('the authority check on a Base Sepolia fork (live)', () => {
  const client = createTestClient({ chain: baseSepolia, mode: 'anvil', transport: http(FORK || 'http://127.0.0.1:1') }).extend(publicActions).extend(walletActions);
  /** The check before 2026-12-01: what the contract says of itself. */
  const OLD = { ...DEPLOYMENTS_BY_CHAIN, 84532: { ...SEPOLIA_DEPLOYMENTS, CofferdamAccountFactory4337: { ...SEPOLIA_DEPLOYMENTS.CofferdamAccountFactory4337, accountCodes: 'caller_checks' as const } } };
  let session: PasskeySession;

  const env = { BASE_SEPOLIA_RPC_URL: FORK };
  const as = (accountAddress: Address) => ({ ...session, accountAddress });
  const deploy = async (runtime: Hex) => {
    const hash = await client.sendTransaction({ account: DEPLOYER, data: creating(runtime) });
    const receipt = await client.waitForTransactionReceipt({ hash });
    return { address: receipt.contractAddress!, gas: receipt.gasUsed };
  };

  beforeAll(async () => {
    await client.impersonateAccount({ address: DEPLOYER });
    await client.setBalance({ address: DEPLOYER, value: 10n ** 20n });
    const read = { address: real.account, abi: COFFERDAM_ACCOUNT_AUTHORITY_ABI } as const;
    const count = await client.readContract({ ...read, functionName: 'authorityCount' });
    for (let id = 0n; id < count; id++) {
      const [module, , active, config] = await client.readContract({ ...read, functionName: 'getAuthority', args: [id] });
      if (!active || module !== SEPOLIA_DEPLOYMENTS.WebAuthnPasskeyAuthority.address) continue;
      const [qx, qy] = decodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], config);
      session = { accountAddress: real.account, chainId: 84532, alg: 'webauthn', publicKey: { qx, qy } } as unknown as PasskeySession;
    }
    expect(session).toBeDefined();
  }, 120_000);

  it('takes the real account', async () => {
    expect(await checkOnChainAuthority(session, env)).toMatchObject({ status: 'active', tier: 3 });
  }, 60_000);

  it('refuses a forwarder of it, which the old check took', async () => {
    const { address, gas } = await deploy(forwarder(real.account));
    expect(await checkOnChainAuthority(as(address), env, OLD)).toMatchObject({ status: 'active', tier: 3 });
    expect(await checkOnChainAuthority(as(address), env)).toEqual({ status: 'not_our_account' });
    console.log(JSON.stringify({ forwarderGas: Number(gas) }));
  }, 60_000);

  it('refuses an EOA delegating to a forwarder (EIP-7702), which the old check took', async () => {
    const { address } = await deploy(forwarder(real.account));
    await client.setCode({ address: EOA, bytecode: concat(['0xef0100', address]) });
    expect(await checkOnChainAuthority(as(EOA), env, OLD)).toMatchObject({ status: 'active', tier: 3 });
    expect(await checkOnChainAuthority(as(EOA), env)).toEqual({ status: 'not_our_account' });
  }, 60_000);

  it('finds no authority on a copy of its code, which costs what an account costs', async () => {
    const { address, gas } = await deploy(real.code);
    // The copy names the account it was read from: not ours as it is.
    expect(await checkOnChainAuthority(as(address), env)).toEqual({ status: 'not_our_account' });
    // A copy that names itself runs our code, and holds what its deployer stored: here, nothing.
    const own = address.slice(2).toLowerCase().padStart(64, '0');
    await client.setCode({ address, bytecode: `0x${real.code.slice(2, 2 + 19_446 * 2)}${own}${real.code.slice(2 + 19_478 * 2)}` });
    expect(await checkOnChainAuthority(as(address), env)).toEqual({ status: 'not_found' });
    expect(gas).toBeGreaterThan(4_000_000n);
    console.log(JSON.stringify({ copyGas: Number(gas) }));
  }, 60_000);
});
