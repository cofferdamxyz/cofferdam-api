// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Plane-owned versioned market policy & quote freeze (decision 0142 §§1–2).
// Test-only; zero dollar constants or country tables live in Solidity.

import { keccak256, toBytes, type Hex } from 'viem';

import { computeCanonicalTermsDigest } from './interfaceFixtures.ts';
import type {
  CountryCode,
  FrozenEscrowPolicySnapshot,
  MarketPolicyVersion,
  ResolverPhase,
  WorkPlaceFrozen,
} from './types.ts';

const HOUR_MS = 3_600_000;

export const SYNTHETIC_MARKET_POLICIES: Readonly<Record<CountryCode, MarketPolicyVersion>> = {
  US: {
    policyVersion: 'us-v1-2026-12-18',
    marketCountry: 'US',
    allowedTokens: ['USDC'],
    token: 'USDC',
    marketMinimumBaseUnits: 50_000_000n, // 50 USDC (6 decimals); 6x line = 300 USDC
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 200,
    earlyCancelBps: 1000,
    lateCancelBps: 2500,
    checkInTimeoutSec: 24 * 3600,
    checkOutTimeoutSec: 24 * 3600,
    mutualSettlementWindowSec: 48 * 3600,
    disputeWindowSec: 7 * 24 * 3600, // [SIMULATION ASSUMPTION: 7d bounded window; never hardcoded 30d]
    quoteSignerId: 'quote-signer-v1',
    defaultResolverPhase: 'launch_safe_only',
  },
  MX: {
    policyVersion: 'mx-v1-2026-12-18',
    marketCountry: 'MX',
    allowedTokens: ['USDC'],
    token: 'USDC',
    marketMinimumBaseUnits: 30_000_000n, // 30 USDC; 6x line = 180 USDC
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 200,
    earlyCancelBps: 1000,
    lateCancelBps: 2500,
    checkInTimeoutSec: 24 * 3600,
    checkOutTimeoutSec: 24 * 3600,
    mutualSettlementWindowSec: 48 * 3600,
    disputeWindowSec: 7 * 24 * 3600,
    quoteSignerId: 'quote-signer-v1',
    defaultResolverPhase: 'launch_safe_only',
  },
  BR: {
    policyVersion: 'br-v1-2026-12-18',
    marketCountry: 'BR',
    allowedTokens: ['BRS'],
    token: 'BRS',
    marketMinimumBaseUnits: 100_000_000n, // 100 BRS (synthetic 6-dec test units); 6x line = 600 BRS
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 200,
    earlyCancelBps: 1000,
    lateCancelBps: 2500,
    checkInTimeoutSec: 24 * 3600,
    checkOutTimeoutSec: 24 * 3600,
    mutualSettlementWindowSec: 48 * 3600,
    disputeWindowSec: 7 * 24 * 3600,
    quoteSignerId: 'quote-signer-v1',
    defaultResolverPhase: 'launch_safe_only',
  },
  CA: {
    policyVersion: 'ca-v1-2026-12-18',
    marketCountry: 'CA',
    allowedTokens: ['USDC'],
    token: 'USDC',
    marketMinimumBaseUnits: 50_000_000n,
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 200,
    earlyCancelBps: 1000,
    lateCancelBps: 2500,
    checkInTimeoutSec: 24 * 3600,
    checkOutTimeoutSec: 24 * 3600,
    mutualSettlementWindowSec: 48 * 3600,
    disputeWindowSec: 7 * 24 * 3600,
    quoteSignerId: 'quote-signer-v1',
    defaultResolverPhase: 'launch_safe_only',
  },
  AR: {
    policyVersion: 'ar-v1-2026-12-18',
    marketCountry: 'AR',
    allowedTokens: ['USDC'],
    token: 'USDC',
    marketMinimumBaseUnits: 30_000_000n,
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 200,
    earlyCancelBps: 1000,
    lateCancelBps: 2500,
    checkInTimeoutSec: 24 * 3600,
    checkOutTimeoutSec: 24 * 3600,
    mutualSettlementWindowSec: 48 * 3600,
    disputeWindowSec: 7 * 24 * 3600,
    quoteSignerId: 'quote-signer-v1',
    defaultResolverPhase: 'launch_safe_only',
  },
  PY: {
    policyVersion: 'py-v1-2026-12-18',
    marketCountry: 'PY',
    allowedTokens: ['USDC'],
    token: 'USDC',
    marketMinimumBaseUnits: 30_000_000n,
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 200,
    earlyCancelBps: 1000,
    lateCancelBps: 2500,
    checkInTimeoutSec: 24 * 3600,
    checkOutTimeoutSec: 24 * 3600,
    mutualSettlementWindowSec: 48 * 3600,
    disputeWindowSec: 7 * 24 * 3600,
    quoteSignerId: 'quote-signer-v1',
    defaultResolverPhase: 'launch_safe_only',
  },
};

export function floorBps(amount: bigint, bps: number): bigint {
  if (amount < 0n || bps < 0 || bps > 10_000) {
    throw new Error(`Invalid floorBps arguments: amount=${amount} bps=${bps}`);
  }
  return (amount * BigInt(bps)) / 10_000n;
}

export class MutableMarketPolicyRegistry {
  private readonly policies = new Map<CountryCode, MarketPolicyVersion>();

  constructor(initial: Readonly<Record<CountryCode, MarketPolicyVersion>> = SYNTHETIC_MARKET_POLICIES) {
    for (const [country, policy] of Object.entries(initial) as [CountryCode, MarketPolicyVersion][]) {
      this.policies.set(country, { ...policy });
    }
  }

  get(country: CountryCode): MarketPolicyVersion {
    const policy = this.policies.get(country);
    if (!policy) throw new Error(`Unknown market policy for country: ${country}`);
    return policy;
  }

  /** Simulates a later commercial policy update, signer rotation, or pool launch. */
  update(country: CountryCode, patch: Partial<MarketPolicyVersion>): MarketPolicyVersion {
    const next: MarketPolicyVersion = { ...this.get(country), ...patch };
    this.policies.set(country, next);
    return next;
  }
}

export interface QuoteFreezeRequest {
  readonly escrowId: string;
  readonly marketCountry: CountryCode;
  readonly payAmount: bigint;
  readonly funderId: string;
  readonly refundToId?: string;
  readonly workerId: string;
  readonly feePayeeId?: string;
  readonly safeResolverPayeeId?: string;
  readonly companyAnchor?: string;
  readonly isCofferdamFunded?: boolean;
  readonly jobStartTimeMs: number;
  readonly resolverPhase?: ResolverPhase;
  readonly workPlace: WorkPlaceFrozen;
  readonly protocolFeeBpsOverride?: number;
  readonly disputeWindowSecOverride?: number;
  readonly syntheticEvidenceWindowSecOverride?: number;
  readonly openAssumptionSettlementDepositPolicy?: 'return_to_refund_to' | 'resolver_fee';
}

/**
 * Computes and freezes a signed quote snapshot at funding (decision 0142 §§1–2).
 * At or below `6 * marketMinimum`: `disputeEligible = false`, `disputeDepositFunded = 0n`.
 * Strictly above `6 * marketMinimum`: `disputeEligible = true`, `disputeDepositFunded = floor(pay * 3%)`.
 */
export function freezeMarketQuote(
  registry: MutableMarketPolicyRegistry,
  request: QuoteFreezeRequest,
): FrozenEscrowPolicySnapshot {
  const policy = registry.get(request.marketCountry);
  if (request.payAmount < policy.marketMinimumBaseUnits) {
    throw new Error(
      `below_market_minimum: pay=${request.payAmount} < min=${policy.marketMinimumBaseUnits} (${policy.policyVersion})`,
    );
  }

  const disputeLine = policy.marketMinimumBaseUnits * policy.disputeThresholdMultiplier;
  const disputeEligible = request.payAmount > disputeLine;
  const disputeDepositFunded = disputeEligible ? floorBps(request.payAmount, policy.disputeDepositBps) : 0n;
  const protocolFeeBps = request.protocolFeeBpsOverride ?? policy.protocolFeeBps;
  const protocolFeeFunded = floorBps(request.payAmount, protocolFeeBps);
  const expectedTotalFunded = request.payAmount + protocolFeeFunded + disputeDepositFunded;
  const resolverPhase = request.resolverPhase ?? policy.defaultResolverPhase;

  const policyCommit = keccak256(
    toBytes(
      JSON.stringify({
        policyVersion: policy.policyVersion,
        marketCountry: policy.marketCountry,
        token: policy.token,
        min: policy.marketMinimumBaseUnits.toString(),
        disputeLine: disputeLine.toString(),
        protocolFeeBps,
        disputeDepositBps: disputeEligible ? policy.disputeDepositBps : 0,
      }),
    ),
  );

  const resolverPolicyCommit = keccak256(
    toBytes(
      JSON.stringify({
        resolverPhase,
        workPlace:
          request.workPlace.kind === 'onsite'
            ? { kind: 'onsite', jobCountry: request.workPlace.jobCountry }
            : { kind: 'remote', hirerCountry: request.workPlace.hirerCountry, caseLanguage: request.workPlace.caseLanguage },
        safeFallbackAuthorized: resolverPhase === 'post_launch_panel_with_safe_fallback',
      }),
    ),
  );

  const frozenWorkPlace: WorkPlaceFrozen =
    request.workPlace.kind === 'onsite'
      ? Object.freeze({
          kind: 'onsite',
          jobCountry: request.workPlace.jobCountry,
          coarseAreaRings: Object.freeze([...request.workPlace.coarseAreaRings]),
        })
      : Object.freeze({
          kind: 'remote',
          hirerCountry: request.workPlace.hirerCountry,
          caseLanguage: request.workPlace.caseLanguage,
          ...(request.workPlace.workerCountryForTestOnly !== undefined
            ? { workerCountryForTestOnly: request.workPlace.workerCountryForTestOnly }
            : {}),
        });

  const termsHash = keccak256(
    toBytes(
      JSON.stringify({
        escrowId: request.escrowId,
        workPlace: request.workPlace,
        jobStartTimeMs: request.jobStartTimeMs,
        payAmount: request.payAmount.toString(),
      }),
    ),
  );

  const syntheticAddr = (label: string): Hex => `0x${keccak256(toBytes(label)).slice(26)}` as Hex;
  const refundToId = request.refundToId ?? request.funderId;
  const feePayeeId = request.feePayeeId ?? 'cofferdam-fee-safe';
  const safeResolverPayeeId = request.safeResolverPayeeId ?? 'cofferdam-resolver-safe';

  const canonicalTermsDigest = computeCanonicalTermsDigest({
    token: syntheticAddr(`token:${policy.token}`),
    funder: syntheticAddr(`funder:${request.funderId}`),
    refundTo: syntheticAddr(`refundTo:${refundToId}`),
    witness: syntheticAddr(`witness:${request.funderId}`),
    arbiter: syntheticAddr(`arbiter:${resolverPhase}:${safeResolverPayeeId}`),
    feePayee: syntheticAddr(`feePayee:${feePayeeId}`),
    feeBps: protocolFeeBps,
    originRef: `0x${'00'.repeat(32)}`,
    termsHash,
    policyCommit,
    resolverPolicyCommit,
    workKind: 0,
    assignmentMode: 0,
    offerDeadline: BigInt(Math.floor(request.jobStartTimeMs / 1000)),
    jobStartTime: BigInt(Math.floor(request.jobStartTimeMs / 1000)),
    checkInTimeout: policy.checkInTimeoutSec,
    checkOutTimeout: policy.checkOutTimeoutSec,
    disputeWindow: request.disputeWindowSecOverride ?? policy.disputeWindowSec,
    pay: request.payAmount,
    disputeDeposit: disputeDepositFunded,
    earlyCancelBps: policy.earlyCancelBps,
    lateCancelBps: policy.lateCancelBps,
    requiresScanCommit: request.workPlace.kind === 'onsite',
    window0Start: 0,
    windowEnds: [],
    held: 0n,
    closeout: 0n,
    noticeWindows: 0,
    workerNoticeWindows: 0,
    releaseDelay: 0,
    contestWindow: 0,
  });

  return Object.freeze({
    escrowId: request.escrowId,
    policyVersion: policy.policyVersion,
    termsHash,
    canonicalTermsDigest,
    policyCommit,
    resolverPolicyCommit,
    quoteSignerId: policy.quoteSignerId,
    token: policy.token,
    funderId: request.funderId,
    refundToId,
    workerId: request.workerId,
    feePayeeId,
    safeResolverPayeeId,
    ...(request.companyAnchor !== undefined ? { companyAnchor: request.companyAnchor } : {}),
    isCofferdamFunded: request.isCofferdamFunded ?? false,
    payAmount: request.payAmount,
    protocolFeeBps,
    protocolFeeFunded,
    disputeEligible,
    disputeDepositBps: disputeEligible ? policy.disputeDepositBps : 0,
    disputeDepositFunded,
    expectedTotalFunded,
    earlyCancelBps: policy.earlyCancelBps,
    lateCancelBps: policy.lateCancelBps,
    jobStartTimeMs: request.jobStartTimeMs,
    checkInTimeoutMs: policy.checkInTimeoutSec * 1000,
    checkOutTimeoutMs: policy.checkOutTimeoutSec * 1000,
    mutualSettlementWindowMs: policy.mutualSettlementWindowSec * 1000,
    disputeWindowMs: (request.disputeWindowSecOverride ?? policy.disputeWindowSec) * 1000,
    syntheticEvidenceWindowMs: (request.syntheticEvidenceWindowSecOverride ?? 48 * 3600) * 1000,
    resolverPhase,
    workPlace: frozenWorkPlace,
    openAssumptionSettlementDepositPolicy: request.openAssumptionSettlementDepositPolicy ?? 'return_to_refund_to',
  });
}

export const PILOT_DURATIONS_MS = {
  ONE_HOUR: HOUR_MS,
  TWENTY_FOUR_HOURS: 24 * HOUR_MS,
  FORTY_EIGHT_HOURS: 48 * HOUR_MS,
} as const;
