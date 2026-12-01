// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether an account was deployed by the chain's Cofferdam factory (the review
 * of 2026-12-01). A quota per account is worth only what an account costs, and
 * the authority check then took any contract that answered as one of ours
 * would. It has required our account code since (`accountCode.ts`); this proves
 * the factory itself, and on a local fork, whose code nothing pins, it is the
 * only proof.
 *
 * The factory's address for an account is CREATE2 over its first authority, that
 * authority's permission and a salt. The phone sends the salt; the account
 * itself says the rest. Both are only witnesses: a wrong one gives another
 * address, and no contract can choose what hashes to its own.
 */

import { getAddress, type Address, type Hex } from 'viem';

import { chainContext, type ChainEnv } from '../../chain/chains.js';
import { DEPLOYMENTS_BY_CHAIN, type ChainDeployments, type PlaneChainId } from '../../chain/deployments.js';

const PERMISSION = {
  type: 'tuple',
  components: [
    { name: 'targets', type: 'address[]' },
    { name: 'selectors', type: 'bytes4[]' },
    { name: 'codeHashes', type: 'bytes32[]' },
    { name: 'codeSelectors', type: 'bytes4[]' },
    { name: 'valueCap', type: 'uint256' },
    { name: 'expiry', type: 'uint48' },
  ],
} as const;

export const ACCOUNT_ORIGIN_ABI = [
  {
    type: 'function',
    name: 'getAuthority',
    stateMutability: 'view',
    inputs: [{ name: 'authorityId', type: 'uint256' }],
    outputs: [
      { name: 'module', type: 'address' },
      { name: 'tier', type: 'uint8' },
      { name: 'active', type: 'bool' },
      { name: 'config', type: 'bytes' },
    ],
  },
  { type: 'function', name: 'getPermission', stateMutability: 'view', inputs: [{ name: 'authorityId', type: 'uint256' }], outputs: [PERMISSION] },
] as const;

export const FACTORY_ABI = [
  {
    type: 'function',
    name: 'getAddress',
    stateMutability: 'view',
    inputs: [
      { name: 'initialModule', type: 'address' },
      { name: 'initialConfig', type: 'bytes' },
      { ...PERMISSION, name: 'initialPermission' },
      { name: 'salt', type: 'bytes32' },
    ],
    outputs: [{ type: 'address' }],
  },
] as const;

/** What a fake account may make this read: a config or a permission larger than any of ours is refused. */
const MAX_CONFIG_HEX = 2 + 2 * 1024;
const MAX_PERMISSION_ITEMS = 64;

export type Provenance = 'ours' | 'not_ours' | 'unavailable';

export const isSalt = (v: unknown): v is Hex => typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v);

export async function accountProvenance(
  env: ChainEnv,
  account: Address,
  chainId: number,
  salt: Hex,
  tables: Readonly<Record<PlaneChainId, ChainDeployments>> = DEPLOYMENTS_BY_CHAIN,
): Promise<Provenance> {
  const chain = chainContext(env, chainId, tables);
  const factory = chain?.deployments.CofferdamAccountFactory4337?.address;
  if (!chain || !factory) return 'not_ours';
  const { client } = chain;
  try {
    const code = await client.getCode({ address: account });
    if (!code || code === '0x') return 'not_ours';
  } catch {
    return 'unavailable';
  }
  let origin;
  try {
    const [authority, permission] = await Promise.all([
      client.readContract({ address: account, abi: ACCOUNT_ORIGIN_ABI, functionName: 'getAuthority', args: [0n] }),
      client.readContract({ address: account, abi: ACCOUNT_ORIGIN_ABI, functionName: 'getPermission', args: [0n] }),
    ]);
    origin = { module: authority[0], config: authority[3], permission };
  } catch (err) {
    return failed(err);
  }
  const { permission } = origin;
  const items = permission.targets.length + permission.selectors.length + permission.codeHashes.length + permission.codeSelectors.length;
  if (origin.config.length > MAX_CONFIG_HEX || items > MAX_PERMISSION_ITEMS) return 'not_ours';
  try {
    const expected = await client.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'getAddress', args: [origin.module, origin.config, permission, salt] });
    return getAddress(expected) === getAddress(account) ? 'ours' : 'not_ours';
  } catch {
    // The factory is ours and answers: only the node can have failed.
    return 'unavailable';
  }
}

/** An account that cannot answer is not ours; a node that did not answer is no verdict. */
function failed(err: unknown): Provenance {
  const names = new Set<string>();
  for (let e = err, i = 0; e instanceof Error && i < 10; e = e.cause, i += 1) names.add(e.name);
  const said = ['ContractFunctionRevertedError', 'ContractFunctionZeroDataError', 'AbiDecodingZeroDataError', 'AbiDecodingDataSizeTooSmallError', 'PositionOutOfBoundsError', 'ExecutionRevertedError'];
  return said.some((n) => names.has(n)) ? 'not_ours' : 'unavailable';
}
