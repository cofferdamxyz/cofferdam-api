// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The job escrow's chain over JSON-RPC: the factory's prediction, the code at an address, and the create sent by the
 * `escrowCreator` hot signer (`services/hotSigner.ts`) under its daily budget (`keyBudgetStore.ts`, decision 0090
 * item 11), as the handle registrar sends (`services/handles/anchor.ts`): simulated first, so a refusal (the creator
 * not authorized, a token off the allowlist, a policy the contract refuses) costs no gas and names the contract's
 * reason; the transaction built from the call data, never from the simulation's request.
 */

import { BaseError, ContractFunctionRevertedError, createPublicClient, getAddress, http, type Address, type Chain, type Hex, type PublicClient } from 'viem';
import { base, baseSepolia } from 'viem/chains';

import { chainRpcUrl } from '../../chain/chains.js';
import { BASE_SEPOLIA_CHAIN_ID, DEPLOYMENTS_BY_CHAIN, type PlaneChainId } from '../../chain/deployments.js';
import type { Env } from '../../env.js';
import { hotSigner, signerSpecOf, type HotSigner } from '../hotSigner.js';
import { keyBudgetOf, receiptGasWei, type KeyBudget } from '../keyBudgetStore.js';
import { SendRefusedError } from '../relaySend.js';
import { createCalldata, ESCROW_FACTORY_ABI, type EscrowChain, type EscrowToken, type SpotPolicy } from './create.js';

/** The contract refused the create (its `require` reason, or the error's name). */
export class EscrowCreateRefused extends Error {
  constructor(readonly reason: string) {
    super(`escrow create refused: ${reason}`);
    this.name = 'EscrowCreateRefused';
  }
}

/** The creator's daily budget is at its hard stop. */
export class EscrowBudgetStop extends Error {
  constructor() {
    super('escrow creator budget exhausted');
    this.name = 'EscrowBudgetStop';
  }
}

/** A send that may have gone out: the route answers unavailable, and a retry finds the escrow by its address. */
export class EscrowSendUncertain extends Error {
  constructor(cause: unknown) {
    super('escrow create may have been sent', { cause });
    this.name = 'EscrowSendUncertain';
  }
}

function revertReason(err: unknown): string | null {
  if (!(err instanceof BaseError)) return null;
  const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(reverted instanceof ContractFunctionRevertedError)) return null;
  return reverted.reason ?? reverted.data?.errorName ?? 'reverted';
}

/** The token's address on a chain, from the plane's deployments; null when the chain has none. */
export function escrowTokenAddress(chainId: number, token: EscrowToken): Address | null {
  const d = DEPLOYMENTS_BY_CHAIN[chainId as PlaneChainId];
  if (!d) return null;
  // Base Sepolia's USDC is the factory's MockUSDC; mainnet's entries come with its generation.
  const entry = token === 'USDC' ? (chainId === BASE_SEPOLIA_CHAIN_ID ? d.MockUSDC : undefined) : d.BRS;
  return entry ? getAddress(entry.address) : null;
}

/** The chain's `EscrowFactory`, or null where the plane has none. */
export function escrowFactoryAddress(chainId: number): Address | null {
  const d = DEPLOYMENTS_BY_CHAIN[chainId as PlaneChainId];
  return d?.EscrowFactory ? getAddress(d.EscrowFactory.address) : null;
}

export type EscrowChainResult = { ok: true; chain: EscrowChain } | { ok: false; error: 'chain_unsupported' | 'escrow_creator_unconfigured' };

/** The node's calls the escrow chain makes; a viem public client, or the tests' fake. */
export type EscrowNode = Pick<PublicClient, 'getChainId' | 'readContract' | 'getCode' | 'simulateContract' | 'waitForTransactionReceipt'>;

/** What the tests replace: the node, the creator and its budget. */
export interface EscrowChainSeams {
  node?: EscrowNode;
  creator?: Pick<HotSigner, 'address' | 'sendTransaction'>;
  budget?: KeyBudget;
}

/** The escrow chain for `chainId`, or why not: the chain off or without a factory, or the creator not configured. */
export function rpcEscrowChain(env: Env, chainId: number, seams: EscrowChainSeams = {}): EscrowChainResult {
  const factory = escrowFactoryAddress(chainId);
  const rpcUrl = chainRpcUrl(env, chainId);
  if (!factory || !rpcUrl) return { ok: false, error: 'chain_unsupported' };
  const spec = signerSpecOf(env, 'escrowCreator');
  if (!spec && !seams.creator) return { ok: false, error: 'escrow_creator_unconfigured' };
  const viemChain: Chain = chainId === BASE_SEPOLIA_CHAIN_ID ? baseSepolia : base;
  const publicClient = seams.node ? null : (createPublicClient({ chain: viemChain, transport: http(rpcUrl) }) as PublicClient);
  const client: EscrowNode = seams.node ?? publicClient!;
  const creator =
    seams.creator ??
    hotSigner(spec!, { chain: viemChain, rpcUrl, sendRaw: (raw) => publicClient!.sendRawTransaction({ serializedTransaction: raw }) });
  const budget = seams.budget ?? keyBudgetOf(env, 'escrowCreator', chainId, creator.address);
  const node = async () => {
    if ((await client.getChainId()) !== chainId) throw new Error('escrow: the node serves another chain');
  };
  return {
    ok: true,
    chain: {
      chainId,
      factory,
      creator: creator.address,
      async predict(token, policy, salt) {
        await node();
        return getAddress(await client.readContract({ address: factory, abi: ESCROW_FACTORY_ABI, functionName: 'predictSpotEscrowAddress', args: [token, policy, salt] }));
      },
      async hasCode(address) {
        const code = await client.getCode({ address });
        return !!code && code !== '0x';
      },
      async send(token: Address, policy: SpotPolicy, salt: Hex) {
        try {
          await client.simulateContract({ address: factory, abi: ESCROW_FACTORY_ABI, functionName: 'createSpotEscrow', args: [token, policy, salt], account: creator.address });
        } catch (err) {
          const reason = revertReason(err);
          throw reason ? new EscrowCreateRefused(reason) : err;
        }
        const admission = await budget.admit();
        if (!admission) throw new EscrowBudgetStop();
        let attempted = false;
        try {
          return await creator.sendTransaction({ to: factory, data: createCalldata(token, policy, salt) }, { onAttemptError: () => (attempted = true) });
        } catch (err) {
          if (attempted && !(err instanceof SendRefusedError && err.nothingSent)) throw new EscrowSendUncertain(err);
          await admission.release();
          throw err;
        }
      },
      async waitReceipt(hash, timeoutMs) {
        // A receipt not read here (`pending`) is never read again: a retry finds the escrow by its code. Its call is
        // counted, its gas is not (as the CDP note on lost answers says, docs/runbooks/cdp-setup.md E5).
        try {
          const r = await client.waitForTransactionReceipt({ hash, timeout: timeoutMs, pollingInterval: 1_000 });
          await budget.spend(r.transactionHash, receiptGasWei(r as Parameters<typeof receiptGasWei>[0]));
          return r.status === 'success' ? 'success' : 'reverted';
        } catch {
          return 'pending';
        }
      },
    },
  };
}
