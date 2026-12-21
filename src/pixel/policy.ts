// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
import { concatHex, decodeFunctionData, encodeFunctionData, parseAbi, size, slice, zeroHash, type Hex } from 'viem';
import { checkUserOperationPolicy, DEFAULT_USER_OP_POLICY, ENTRY_POINT_V09, parseUserOperationBody } from '../services/userOp.js';

export const generation = {
  id: 'pixel-84532-v1',
  entryPoint: ENTRY_POINT_V09,
  factory: '0x071216f9D388B8228863af478c5B59AAE06f88Ea',
  paymaster: '0xAfe0b0C71B075244D91aD44e7b94cE2B396FB0E6',
} as const;
export const moduleAddress = '0x574A8e6f46a836b7A547575C9D605A42F7D6419c';
export const relay = '0x7f15f41989B768e10dAf25A184F99189f6D4cEB5';
export const factoryAbi = parseAbi(['function deployAccount(address,bytes,(address[],bytes4[],bytes32[],bytes4[],uint256,uint48),bytes32) returns (address)']);
export const executeAbi = parseAbi(['function execute(address,uint256,bytes)']);
export const suffix = '0x62635f79696b62766873730b0080218021802180218021802180218021';
function reject(): never { throw new Error('Not an isolated Pixel genesis'); }

export function parseGenesis(body: unknown) {
  if (!body || typeof body !== 'object' || !('chainId' in body) || body.chainId !== 84532 || 'userOps' in body) reject();
  const { entryPoint, userOp: op } = parseUserOperationBody(body);
  if (!entryPoint || op.nonce !== 0n || size(op.paymasterAndData) !== 52 || op.signature.length > 8258) reject();
  checkUserOperationPolicy(op, { ...DEFAULT_USER_OP_POLICY, generations: [generation] }, entryPoint);
  if (slice(op.initCode, 0, 20).toLowerCase() !== generation.factory.toLowerCase()) reject();
  const { args: [, config,, salt] } = decodeFunctionData({ abi: factoryAbi, data: slice(op.initCode, 20) });
  const init = encodeFunctionData({ abi: factoryAbi, functionName: 'deployAccount',
    args: [moduleAddress, config, [[], [], [], [], 0n, 0], salt] });
  const call = encodeFunctionData({ abi: executeAbi, functionName: 'execute', args: [op.sender, 0n, '0x'] });
  if (size(config) !== 64 || op.initCode.toLowerCase() !== concatHex([generation.factory, init]).toLowerCase()
      || op.callData.toLowerCase() !== concatHex([call, suffix]).toLowerCase()
      || size(op.signature) <= 32 || slice(op.signature, 0, 32) !== zeroHash) reject();
  return { op, config, assertion: slice(op.signature, 32) as Hex };
}
