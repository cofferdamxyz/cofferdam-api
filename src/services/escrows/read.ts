// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Reading a job's escrow on Base, as the phone does (cofferdam-app `src/lib/work/jobThread.ts` `escrowReader`): the
 * escrow's own token and policy (with the constructor's witness, `witnessHistory(0)`, since `setWitness` rewrites the
 * policy's), its state and its awarded worker, and the factory's prediction from them and the job's salt, so a
 * contract the factory did not make is never taken for a job's escrow.
 */

import { getAddress, parseAbi, type Address, type Hex, type PublicClient } from 'viem';

import { ESCROW_FACTORY_ABI, escrowSalt, type SpotPolicy } from './create.js';

const SPOT_ESCROW_ABI = parseAbi([
  'function token() view returns (address)',
  'function policy() view returns (address funder, address recruiter, bytes32 workerNullifier, uint32 checkInTimeout, uint32 checkOutTimeout, address witness, address arbiter, uint16 killFeeBps, uint256 amount, bytes32 termsHash, uint64 jobStartTime, uint32 disputeWindow)',
  'function state() view returns (uint8)',
  'function awardedWorker() view returns (address)',
  'function witnessHistory(uint256 index) view returns (address witness, address assignedBy, uint64 timestamp)',
]);

const STATES = ['Created', 'Funded', 'Active', 'Pending', 'Released', 'Disputed', 'Cancelled', 'Refunded', 'Void'] as const;
export type EscrowState = (typeof STATES)[number];

export interface JobEscrow {
  state: EscrowState;
  funder: Address;
  termsHash: Hex;
  awardedWorker: Address;
  /** The policy's start, unix seconds (0: the escrow's creation), and its windows in seconds (`SPOT_ESCROW_RULES.md` Rule C). */
  jobStartTime: bigint;
  checkInTimeout: number;
  checkOutTimeout: number;
}

export type EscrowNodeReads = Pick<PublicClient, 'readContract'>;

/** The escrow as Base has it, or why it is not this job's: another factory's or another salt's (`factory`). */
export async function readJobEscrow(
  client: EscrowNodeReads,
  factory: Address,
  escrow: Address,
  _termsHash: Hex,
): Promise<{ ok: true; escrow: JobEscrow } | { ok: false; reason: 'factory' }> {
  const read = <T>(functionName: 'token' | 'policy' | 'state' | 'awardedWorker', args: readonly unknown[] = []) =>
    client.readContract({ address: escrow, abi: SPOT_ESCROW_ABI, functionName, args } as never) as Promise<T>;
  const [token, p, stateRaw, awardedWorker, first] = await Promise.all([
    read<Address>('token'),
    read<readonly [Address, Address, Hex, number, number, Address, Address, number, bigint, Hex, bigint, number]>('policy'),
    read<number>('state'),
    read<Address>('awardedWorker'),
    client.readContract({ address: escrow, abi: SPOT_ESCROW_ABI, functionName: 'witnessHistory', args: [0n] }) as Promise<readonly [Address, Address, bigint]>,
  ]);
  const state = STATES[Number(stateRaw)];
  if (!state) throw new Error('escrow_state');
  const policy: SpotPolicy = {
    funder: p[0],
    recruiter: p[1],
    workerNullifier: p[2],
    checkInTimeout: Number(p[3]),
    checkOutTimeout: Number(p[4]),
    witness: first[0],
    arbiter: p[6],
    killFeeBps: Number(p[7]),
    amount: p[8],
    termsHash: p[9],
    jobStartTime: p[10],
    disputeWindow: Number(p[11]),
  };
  const predicted = (await client.readContract({
    address: factory,
    abi: ESCROW_FACTORY_ABI,
    functionName: 'predictSpotEscrowAddress',
    // The escrow's own terms' hash makes its salt: a mismatch with the job's terms is then told apart (the caller compares).
    args: [token, policy, escrowSalt(p[9])],
  })) as Address;
  if (getAddress(predicted) !== getAddress(escrow)) return { ok: false, reason: 'factory' };
  return {
    ok: true,
    escrow: {
      state,
      funder: getAddress(p[0]),
      termsHash: p[9].toLowerCase() as Hex,
      awardedWorker: getAddress(awardedWorker),
      jobStartTime: policy.jobStartTime,
      checkInTimeout: policy.checkInTimeout,
      checkOutTimeout: policy.checkOutTimeout,
    },
  };
}
