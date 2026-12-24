// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Plane-owned versioned market policy, quote freeze & immutable bounds (decisions 0142, 0147 & 0149).
// Test-only; zero dollar constants or country tables live in Solidity.

import { keccak256, toBytes, type Hex } from 'viem';

import { computeCanonicalTermsDigest } from './interfaceFixtures.ts';
import {
  ALLOWED_WORKER_SHARES_BPS,
  CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS,
  type CountryCode,
  type FrozenEscrowPolicySnapshot,
  type HiringChannel,
  type MarketPolicyVersion,
  type ResolverPhase,
  type WorkPlaceFrozen,
} from './types.ts';

const HOUR_MS = 3_600_000;
export const WORK_WAIVER_DURATION_MS = 30 * 24 * HOUR_MS;

export const SYNTHETIC_MARKET_POLICIES: Readonly<Record<CountryCode, MarketPolicyVersion>> = {
  US: {
    policyVersion: 'us-v2-2026-12-20',
    marketCountry: 'US',
    allowedTokens: ['USDC'],
    token: 'USDC',
    marketMinimumBaseUnits: 50_000_000n, // 50 USDC (6 decimals); 6x line = 300 USDC
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 400,
    earlyCancelBps: 1000,
    lateCancelBps: 2500,
    checkInTimeoutSec: 24 * 3600,
    checkOutTimeoutSec: 24 * 3600,
    mutualSettlementWindowSec: 48 * 3600,
    disputeWindowSec: 7 * 24 * 3600, // O4.14-B C: GTM default 7d (bounded 7d..21d inclusive)
    quoteSignerId: 'quote-signer-v1',
    defaultResolverPhase: 'launch_safe_only',
  },
  MX: {
    policyVersion: 'mx-v2-2026-12-20',
    marketCountry: 'MX',
    allowedTokens: ['USDC'],
    token: 'USDC',
    marketMinimumBaseUnits: 30_000_000n, // 30 USDC; 6x line = 180 USDC
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 400,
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
    policyVersion: 'br-v2-2026-12-20',
    marketCountry: 'BR',
    allowedTokens: ['BRS'],
    token: 'BRS',
    marketMinimumBaseUnits: 100_000_000n, // 100 BRS (synthetic 6-dec test units); 6x line = 600 BRS
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 400,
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
    policyVersion: 'ca-v2-2026-12-20',
    marketCountry: 'CA',
    allowedTokens: ['USDC'],
    token: 'USDC',
    marketMinimumBaseUnits: 50_000_000n,
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 400,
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
    policyVersion: 'ar-v2-2026-12-20',
    marketCountry: 'AR',
    allowedTokens: ['USDC'],
    token: 'USDC',
    marketMinimumBaseUnits: 30_000_000n,
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 400,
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
    policyVersion: 'py-v2-2026-12-20',
    marketCountry: 'PY',
    allowedTokens: ['USDC'],
    token: 'USDC',
    marketMinimumBaseUnits: 30_000_000n,
    disputeThresholdMultiplier: 6n,
    disputeDepositBps: 300,
    protocolFeeBps: 400,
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
  /** O1 C: hiring entity root ID used for single 30-day first-escrow fee waiver tracking. */
  readonly hiringEntityId?: string;
  readonly hiringChannel?: HiringChannel;
  readonly waiverTracker?: HiringEntityWaiverTracker;
  readonly refundToId?: string;
  readonly workerId: string;
  readonly feePayeeId?: string;
  readonly safeResolverPayeeId?: string;
  readonly companyAnchor?: string;
  readonly isCofferdamFunded?: boolean;
  readonly jobStartTimeMs: number;
  readonly resolverPhase?: ResolverPhase;
  readonly workPlace: WorkPlaceFrozen;
  readonly technicalSpecialtyCode?: string;
  readonly protocolFeeBpsOverride?: number;
  readonly disputeDepositBpsOverride?: number;
  readonly mutualSettlementWindowSecOverride?: number;
  readonly disputeWindowSecOverride?: number;
  readonly syntheticEvidenceWindowSecOverride?: number;
  /** O4.14-B C: authenticated quote issuance & expiry (ms). Defaults to now=jobStartTimeMs, +15m lifetime. */
  readonly quoteNowMs?: number;
  readonly quoteIssuedAtMs?: number;
  readonly quoteExpiryMs?: number;
  /** O4.14-C C: optional Safe on-chain policy approval registry check at funding. */
  readonly policyApprovalRegistry?: SafePolicyApprovalRegistry;
}

/**
 * Legacy clock-only fixture. See introductoryAllowance.ts for the 0153 monetary model.
 * O1 C: Tracks the single 30-day protocol-fee waiver per eligible hiring entity, starting
 * ONCE on its first authoritative funded Work escrow of either kind (`OneOff` or `Recurring`).
 * Quote previews, rejected quotes, expired quotes, and abandoned quotes NEVER start this clock.
 * Never resets by account, repeat hire, or mode, and never removes a required dispute deposit.
 */
export class HiringEntityWaiverTracker {
  private readonly firstFundedAtMsByEntity = new Map<string, number>();
  private readonly fundedEscrowIds = new Set<string>();
  private readonly waiverDurationMs = WORK_WAIVER_DURATION_MS;

  /** Pure read-only check used during quote preview/issuance (NEVER mutates state). */
  isWaiverActive(entityId: string, atMs: number): boolean {
    const first = this.firstFundedAtMsByEntity.get(entityId);
    if (first === undefined) return true;
    return atMs >= first && atMs <= first + this.waiverDurationMs;
  }

  /**
   * Authoritatively records a confirmed funded Work escrow (`OneOff` or `Recurring`).
   * Starts the single 30-day entity clock ONCE on first genuine funding.
   */
  recordAuthoritativeFunding(input: {
    readonly entityId: string;
    readonly escrowId: string;
    readonly workKind: 'OneOff' | 'Recurring';
    readonly quoteIssuedAtMs: number;
    readonly quoteExpiryMs: number;
    readonly waiverQuoted: boolean;
    readonly fundedAtMs: number;
  }): { readonly ok: boolean; readonly waiverApplied: boolean; readonly reason?: string } {
    void input.workKind; // Both OneOff and Recurring share the single 30-day entity clock
    if (input.fundedAtMs < input.quoteIssuedAtMs || input.fundedAtMs > input.quoteExpiryMs) {
      return { ok: false, waiverApplied: false, reason: 'quote_expired_before_funding' };
    }
    if (this.fundedEscrowIds.has(input.escrowId)) {
      return { ok: false, waiverApplied: false, reason: 'escrow_already_recorded_funded' };
    }

    const existing = this.firstFundedAtMsByEntity.get(input.entityId);
    const activeAtFunding =
      existing === undefined ? true : input.fundedAtMs >= existing && input.fundedAtMs <= existing + this.waiverDurationMs;

    if (input.waiverQuoted && !activeAtFunding) {
      return { ok: false, waiverApplied: false, reason: 'waiver_expired_before_funding' };
    }

    if (existing === undefined) {
      this.firstFundedAtMsByEntity.set(input.entityId, input.fundedAtMs);
    }
    this.fundedEscrowIds.add(input.escrowId);
    return { ok: true, waiverApplied: input.waiverQuoted && activeAtFunding };
  }

  getFirstFundedAtMs(entityId: string): number | undefined {
    return this.firstFundedAtMsByEntity.get(entityId);
  }
}

/** Confirms authoritative funding of a previously frozen quote snapshot, starting the entity waiver clock once. */
export function confirmEscrowFunded(
  waiverTracker: HiringEntityWaiverTracker,
  input: {
    readonly snapshot: FrozenEscrowPolicySnapshot;
    readonly workKind?: 'OneOff' | 'Recurring';
    readonly fundedAtMs: number;
  },
): { readonly ok: boolean; readonly waiverApplied: boolean; readonly reason?: string } {
  return waiverTracker.recordAuthoritativeFunding({
    entityId: input.snapshot.hiringEntityId,
    escrowId: input.snapshot.escrowId,
    workKind: input.workKind ?? 'OneOff',
    quoteIssuedAtMs: input.snapshot.quoteIssuedAtMs,
    quoteExpiryMs: input.snapshot.quoteExpiryMs,
    waiverQuoted: input.snapshot.waiverApplied,
    fundedAtMs: input.fundedAtMs,
  });
}

/**
 * O4.14-C C: Existing 2-of-3 Safe approves/retires `(policyCommit, resolverPolicyCommit)` pairs
 * on chain; factory rejects unapproved, retired, or mismatched policies at funding without
 * ever mutating already-funded escrows. Plane may only suspend new funding narrowly.
 */
export class SafePolicyApprovalRegistry {
  private readonly activePolicies = new Set<string>();
  private readonly retiredPolicies = new Set<string>();
  private readonly authorizedSafeSigners: ReadonlySet<string>;
  private fundingPausedByPlane = false;

  constructor(authorizedSafeSigners: readonly string[]) {
    this.authorizedSafeSigners = new Set(authorizedSafeSigners);
  }

  private key(policyCommit: string, resolverPolicyCommit: string): string {
    return `${policyCommit}:${resolverPolicyCommit}`;
  }

  approvePolicy(input: {
    readonly policyCommit: string;
    readonly resolverPolicyCommit: string;
    readonly signerIds: readonly string[];
  }): { readonly ok: boolean; readonly reason?: string } {
    const distinctValid = new Set(input.signerIds.filter((id) => this.authorizedSafeSigners.has(id)));
    if (distinctValid.size < 2) {
      return { ok: false, reason: 'safe_2of3_quorum_required' };
    }
    const k = this.key(input.policyCommit, input.resolverPolicyCommit);
    this.retiredPolicies.delete(k);
    this.activePolicies.add(k);
    return { ok: true };
  }

  retirePolicy(input: {
    readonly policyCommit: string;
    readonly resolverPolicyCommit: string;
    readonly signerIds: readonly string[];
  }): { readonly ok: boolean; readonly reason?: string } {
    const distinctValid = new Set(input.signerIds.filter((id) => this.authorizedSafeSigners.has(id)));
    if (distinctValid.size < 2) {
      return { ok: false, reason: 'safe_2of3_quorum_required' };
    }
    const k = this.key(input.policyCommit, input.resolverPolicyCommit);
    this.activePolicies.delete(k);
    this.retiredPolicies.add(k);
    return { ok: true };
  }

  setPlaneFundingPaused(paused: boolean): void {
    this.fundingPausedByPlane = paused;
  }

  isFundingPausedByPlane(): boolean {
    return this.fundingPausedByPlane;
  }

  isPolicyActive(policyCommit: string, resolverPolicyCommit: string): boolean {
    const k = this.key(policyCommit, resolverPolicyCommit);
    return this.activePolicies.has(k) && !this.retiredPolicies.has(k);
  }

  assertCanFund(policyCommit: string, resolverPolicyCommit: string): void {
    if (this.fundingPausedByPlane) {
      throw new Error('plane_funding_temporarily_paused');
    }
    const k = this.key(policyCommit, resolverPolicyCommit);
    if (this.retiredPolicies.has(k)) {
      throw new Error('policy_retired_on_chain');
    }
    if (!this.activePolicies.has(k)) {
      throw new Error('policy_not_approved_on_chain');
    }
  }
}

/** O1 C & O4.14-B C: Checks whether a flat minimum fee exceeds the immutable 5% consumer OneOff cap. */
export function checkMinimumFeeCompatibility(input: {
  readonly payAmount: bigint;
  readonly flatMinimumFee: bigint;
  readonly maxCapBps?: number;
}): {
  readonly compatible: boolean;
  readonly effectiveBps: number;
  readonly maxAllowedFee: bigint;
} {
  const capBps = input.maxCapBps ?? CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.maxProtocolFeeBps;
  if (input.payAmount <= 0n) {
    throw new Error('payAmount must be positive');
  }
  const maxAllowedFee = floorBps(input.payAmount, capBps);
  const effectiveBps = Number((input.flatMinimumFee * 10_000n) / input.payAmount);
  return {
    compatible: input.flatMinimumFee <= maxAllowedFee,
    effectiveBps,
    maxAllowedFee,
  };
}

/** O4.14-B C: Validates discrete worker share steps (`{0, 2500, 5000, 7500, 10000}` bps). */
export function isAllowedWorkerShareBps(bps: number): boolean {
  return (ALLOWED_WORKER_SHARES_BPS as readonly number[]).includes(bps);
}

/** O4.14-B C: Validates authenticated quote lifetime (`quoteIssuedAt <= now <= quoteExpiry`, `0 < lifetime <= 60m`). */
export function validateQuoteLifetime(input: {
  readonly quoteIssuedAtMs: number;
  readonly quoteExpiryMs: number;
  readonly nowMs: number;
}): void {
  const lifetimeMs = input.quoteExpiryMs - input.quoteIssuedAtMs;
  if (lifetimeMs <= 0) {
    throw new Error(`invalid_quote_lifetime: expiry=${input.quoteExpiryMs} <= issuedAt=${input.quoteIssuedAtMs}`);
  }
  const maxLifetimeMs = CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.maxQuoteLifetimeSec * 1000;
  if (lifetimeMs > maxLifetimeMs) {
    throw new Error(`quote_lifetime_exceeds_max_60m: lifetimeMs=${lifetimeMs} > max=${maxLifetimeMs}`);
  }
  if (input.nowMs < input.quoteIssuedAtMs) {
    throw new Error(`quote_not_yet_valid: now=${input.nowMs} < issuedAt=${input.quoteIssuedAtMs}`);
  }
  if (input.nowMs > input.quoteExpiryMs) {
    throw new Error(`quote_expired: now=${input.nowMs} > expiry=${input.quoteExpiryMs}`);
  }
}

/** O4.14-B C: Separately validates Recurring Work escrow immutable limits (decision 0110 + 0147). */
export function validateRecurringEscrowBounds(input: {
  readonly feeBps: number;
  readonly disputeDeposit: bigint;
  readonly windowEndsCount: number;
  readonly releaseDelaySec: number;
  readonly contestWindowSec: number;
  readonly disputeWindowSec: number;
}): { readonly ok: boolean; readonly reason?: string } {
  if (input.feeBps < 0 || input.feeBps > CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.maxProtocolFeeBps) {
    return { ok: false, reason: 'recurring_fee_exceeds_cap' };
  }
  if (input.disputeDeposit !== 0n) {
    return { ok: false, reason: 'recurring_dispute_deposit_must_be_zero' };
  }
  if (input.windowEndsCount < 1) {
    return { ok: false, reason: 'recurring_requires_at_least_one_window' };
  }
  if (input.contestWindowSec <= 0 || input.releaseDelaySec < input.contestWindowSec) {
    return { ok: false, reason: 'recurring_invalid_contest_or_release_delay' };
  }
  if (
    input.disputeWindowSec < CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.minDisputeWindowSec ||
    input.disputeWindowSec > CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.maxDisputeWindowSec
  ) {
    return { ok: false, reason: 'recurring_dispute_window_out_of_bounds' };
  }
  return { ok: true };
}

/**
 * Computes and freezes a signed quote snapshot at funding (decisions 0142 §§1–2 & 0147 O1/O2/O3/O4.14-B/C).
 * - External consumer OneOff: 4% hirer-side (direct, matched, or repeat), single 30-day entity waiver
 *   (never waives dispute deposit).
 * - At or below `6 * marketMinimum`: `disputeEligible = false`, `disputeDepositFunded = 0n`.
 * - Strictly above `6 * marketMinimum`: `disputeEligible = true`, `disputeDepositFunded = floor(pay * 3%)`.
 * - Cofferdam Inc.-funded OneOff (O3 B): 0% internal fee, 0 deposit, no arbitration, excluded from organic metrics.
 * - Immutable bounds (O4.14-B C): fee <= 5%, deposit <= 5%, combined <= 10%, dispute window 7..21d,
 *   mutual settlement >= 48h, quote lifetime <= 60m (default 15m).
 */
export function freezeMarketQuote(
  registry: MutableMarketPolicyRegistry,
  request: QuoteFreezeRequest,
): FrozenEscrowPolicySnapshot {
  const policy = registry.get(request.marketCountry);
  const isCofferdamFunded = request.isCofferdamFunded ?? false;
  const hiringChannel: HiringChannel = request.hiringChannel ?? 'matched';

  if (request.payAmount < policy.marketMinimumBaseUnits) {
    throw new Error(
      `below_market_minimum: pay=${request.payAmount} < min=${policy.marketMinimumBaseUnits} (${policy.policyVersion})`,
    );
  }

  const quoteNowMs = request.quoteNowMs ?? request.jobStartTimeMs;
  const quoteIssuedAtMs = request.quoteIssuedAtMs ?? quoteNowMs;
  const quoteExpiryMs =
    request.quoteExpiryMs ??
    quoteIssuedAtMs + CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.defaultQuoteLifetimeSec * 1000;
  validateQuoteLifetime({ quoteIssuedAtMs, quoteExpiryMs, nowMs: quoteNowMs });

  const mutualSettlementWindowSec =
    request.mutualSettlementWindowSecOverride ?? policy.mutualSettlementWindowSec;
  if (mutualSettlementWindowSec < CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.minMutualSettlementSec) {
    throw new Error(
      `mutual_settlement_below_48h: ${mutualSettlementWindowSec}s < ${CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.minMutualSettlementSec}s`,
    );
  }

  const disputeWindowSec = request.disputeWindowSecOverride ?? policy.disputeWindowSec;
  if (
    disputeWindowSec < CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.minDisputeWindowSec ||
    disputeWindowSec > CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.maxDisputeWindowSec
  ) {
    throw new Error(
      `dispute_window_out_of_bounds: ${disputeWindowSec}s not in [${CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.minDisputeWindowSec}, ${CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.maxDisputeWindowSec}]`,
    );
  }

  const disputeLine = policy.marketMinimumBaseUnits * policy.disputeThresholdMultiplier;
  // O3 B: Cofferdam Inc.-funded OneOff jobs have no arbitration, no deposit, and no internal protocol fee.
  const disputeEligible = !isCofferdamFunded && request.payAmount > disputeLine;
  const effectiveDepositBps = disputeEligible
    ? (request.disputeDepositBpsOverride ?? policy.disputeDepositBps)
    : 0;

  // Validate deposit cap BEFORE evaluating waiver eligibility; waiver evaluation during quoting is strictly read-only!
  if (effectiveDepositBps < 0 || effectiveDepositBps > CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.maxDisputeDepositBps) {
    throw new Error(`dispute_deposit_exceeds_immutable_cap: ${effectiveDepositBps} > 500`);
  }

  const hiringEntityId = request.hiringEntityId ?? request.funderId;
  let waiverApplied = false;
  let protocolFeeBps = isCofferdamFunded ? 0 : (request.protocolFeeBpsOverride ?? policy.protocolFeeBps);
  if (!isCofferdamFunded && request.waiverTracker && request.protocolFeeBpsOverride === undefined) {
    // O1 C (Slice 7.1 Important 6): Read-only check on quote issuance; clock starts ONLY on confirmEscrowFunded()!
    waiverApplied = request.waiverTracker.isWaiverActive(hiringEntityId, quoteNowMs);
    if (waiverApplied) {
      protocolFeeBps = 0;
    }
  }

  // O4.14-B C immutable consumer OneOff caps
  if (protocolFeeBps < 0 || protocolFeeBps > CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.maxProtocolFeeBps) {
    throw new Error(`protocol_fee_exceeds_immutable_cap: ${protocolFeeBps} > 500`);
  }
  if (protocolFeeBps + effectiveDepositBps > CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.maxCombinedBps) {
    throw new Error(`combined_fee_and_deposit_exceeds_cap: ${protocolFeeBps + effectiveDepositBps} > 1000`);
  }

  const disputeDepositFunded = disputeEligible ? floorBps(request.payAmount, effectiveDepositBps) : 0n;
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
        disputeDepositBps: effectiveDepositBps,
      }),
    ),
  );

  const VALID_LANGUAGES = new Set(['en', 'pt', 'es']);
  if (!request.workPlace.caseLanguage || !VALID_LANGUAGES.has(request.workPlace.caseLanguage)) {
    throw new Error(`missing_or_invalid_case_language: ${String(request.workPlace.caseLanguage)}`);
  }

  const resolverPolicyCommit = keccak256(
    toBytes(
      JSON.stringify({
        resolverPhase,
        workPlace:
          request.workPlace.kind === 'onsite'
            ? {
                kind: 'onsite',
                jobCountry: request.workPlace.jobCountry,
                caseLanguage: request.workPlace.caseLanguage,
              }
            : {
                kind: 'remote',
                hirerCountry: request.workPlace.hirerCountry,
                caseLanguage: request.workPlace.caseLanguage,
              },
        safeFallbackAuthorized: resolverPhase === 'post_launch_panel_with_safe_fallback',
      }),
    ),
  );

  if (request.policyApprovalRegistry) {
    request.policyApprovalRegistry.assertCanFund(policyCommit, resolverPolicyCommit);
  }

  const frozenWorkPlace: WorkPlaceFrozen =
    request.workPlace.kind === 'onsite'
      ? Object.freeze({
          kind: 'onsite',
          jobCountry: request.workPlace.jobCountry,
          caseLanguage: request.workPlace.caseLanguage,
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
    disputeWindow: disputeWindowSec,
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
    hiringEntityId,
    refundToId,
    workerId: request.workerId,
    feePayeeId,
    safeResolverPayeeId,
    ...(request.companyAnchor !== undefined ? { companyAnchor: request.companyAnchor } : {}),
    isCofferdamFunded,
    payAmount: request.payAmount,
    protocolFeeBps,
    protocolFeeFunded,
    disputeEligible,
    disputeDepositBps: effectiveDepositBps,
    disputeDepositFunded,
    expectedTotalFunded,
    earlyCancelBps: policy.earlyCancelBps,
    lateCancelBps: policy.lateCancelBps,
    jobStartTimeMs: request.jobStartTimeMs,
    checkInTimeoutMs: policy.checkInTimeoutSec * 1000,
    checkOutTimeoutMs: policy.checkOutTimeoutSec * 1000,
    mutualSettlementWindowMs: mutualSettlementWindowSec * 1000,
    disputeWindowMs: disputeWindowSec * 1000,
    syntheticEvidenceWindowMs:
      (request.syntheticEvidenceWindowSecOverride ?? CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.evidenceSubmissionDurationSec) *
      1000,
    rebuttalWindowMs: CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.rebuttalDurationSec * 1000,
    agreementExecutionGraceMs: CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.agreementExecutionGraceSec * 1000,
    hiringChannel,
    excludedFromOrganicMetrics: isCofferdamFunded || hiringChannel === 'direct',
    waiverApplied,
    quoteIssuedAtMs,
    quoteExpiryMs,
    resolverPhase,
    workPlace: frozenWorkPlace,
    ...(request.technicalSpecialtyCode !== undefined ? { technicalSpecialtyCode: request.technicalSpecialtyCode } : {}),
    mutualSettlementDepositPolicy: 'return_to_refund_to',
  });
}

export const PILOT_DURATIONS_MS = {
  ONE_HOUR: HOUR_MS,
  TWENTY_FOUR_HOURS: 24 * HOUR_MS,
  FORTY_EIGHT_HOURS: 48 * HOUR_MS,
} as const;
