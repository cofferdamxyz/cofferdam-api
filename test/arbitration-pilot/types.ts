// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Pure deterministic types for the isolated offline arbitration pilot (decisions 0130 & 0142).
// Test-only; zero runtime imports, bindings, real keys, or real user data.

export type CountryCode = 'US' | 'BR' | 'MX' | 'CA' | 'AR' | 'PY';
export type LanguageCode = 'en' | 'pt' | 'es';
export type TokenSymbol = 'USDC' | 'BRS';

export type ResolverPhase = 'launch_safe_only' | 'post_launch_panel_with_safe_fallback';

/** Allowed discrete worker-share votes/proposals (decision 0130 rule 4 & 0142 §5). */
export type WorkerShareBps = 0 | 2500 | 5000 | 7500 | 10000;

export const ALLOWED_WORKER_SHARES_BPS: readonly WorkerShareBps[] = [0, 2500, 5000, 7500, 10000];

export type WorkPlaceFrozen =
  | {
      readonly kind: 'onsite';
      readonly jobCountry: CountryCode;
      /** Coarse rings ordered local -> wider -> country (never published in thread). */
      readonly coarseAreaRings: readonly string[];
    }
  | {
      readonly kind: 'remote';
      readonly hirerCountry: CountryCode;
      /** Agreed case language from hirer market settings, frozen before funding. */
      readonly caseLanguage: LanguageCode;
      /** Worker's own country (recorded only to prove remote selection ignores it). */
      readonly workerCountryForTestOnly?: CountryCode;
    };

export interface MarketPolicyVersion {
  readonly policyVersion: string;
  readonly marketCountry: CountryCode;
  readonly allowedTokens: readonly TokenSymbol[];
  readonly token: TokenSymbol;
  readonly marketMinimumBaseUnits: bigint;
  readonly disputeThresholdMultiplier: 6n;
  readonly disputeDepositBps: 300;
  readonly protocolFeeBps: number;
  readonly earlyCancelBps: 1000;
  readonly lateCancelBps: 2500;
  readonly checkInTimeoutSec: number;
  readonly checkOutTimeoutSec: number;
  readonly mutualSettlementWindowSec: number;
  readonly disputeWindowSec: number;
  readonly quoteSignerId: string;
  readonly defaultResolverPhase: ResolverPhase;
}

/**
 * Immutable snapshot frozen at funding via signed quote.
 * Later policy edits, signer rotations, or pool launches never mutate this object.
 */
export interface FrozenEscrowPolicySnapshot {
  readonly escrowId: string;
  readonly policyVersion: string;
  readonly termsHash: string;
  readonly canonicalTermsDigest: string;
  readonly policyCommit: string;
  readonly resolverPolicyCommit: string;
  readonly quoteSignerId: string;
  readonly token: TokenSymbol;
  readonly funderId: string;
  readonly refundToId: string;
  readonly workerId: string;
  readonly feePayeeId: string;
  readonly safeResolverPayeeId: string;
  readonly companyAnchor?: string;
  readonly isCofferdamFunded: boolean;
  readonly payAmount: bigint;
  readonly protocolFeeBps: number;
  readonly protocolFeeFunded: bigint;
  readonly disputeEligible: boolean;
  readonly disputeDepositBps: number;
  readonly disputeDepositFunded: bigint;
  readonly expectedTotalFunded: bigint;
  readonly earlyCancelBps: number;
  readonly lateCancelBps: number;
  readonly jobStartTimeMs: number;
  readonly checkInTimeoutMs: number;
  readonly checkOutTimeoutMs: number;
  readonly mutualSettlementWindowMs: number;
  readonly disputeWindowMs: number;
  /**
   * [SIMULATION ASSUMPTION — O5]: Synthetic evidence intake duration used by the offline
   * pilot (always capped at `<= disputeDeadlineMs`). Not a ruled production duration.
   */
  readonly syntheticEvidenceWindowMs: number;
  readonly resolverPhase: ResolverPhase;
  readonly workPlace: WorkPlaceFrozen;
  /**
   * [SIMULATION ASSUMPTION — O2]: 0142 leaves negotiated-settlement deposit disposition open.
   * Preferred proposal for founder confirmation: `'return_to_refund_to'` (zero arbitration fee).
   */
  readonly openAssumptionSettlementDepositPolicy: 'return_to_refund_to' | 'resolver_fee';
}

export interface ArbiterCandidate {
  readonly candidateId: string;
  readonly personId: string;
  readonly accountRootId: string;
  readonly role: 'user' | 'relay' | 'quote_signer' | 'bot' | 'plane';
  readonly optedIn: boolean;
  readonly country: CountryCode;
  readonly countryVerified: boolean;
  readonly verifiedLanguages: readonly LanguageCode[];
  /** Coarse area ring membership inside `country`, e.g. ['ring0:sp-centro', 'ring1:sp-metro', 'country:BR']. */
  readonly coarseAreaRings: readonly string[];
  /** Simulated geometric distance in km (used to prove closer foreign candidates are excluded). */
  readonly distanceKm: number;
  readonly companyAnchor?: string;
  readonly priorCounterpartyIds: readonly string[];
  readonly blockedPartyIds: readonly string[];
  /** Sensitive fields that must NEVER appear in thread messages or party-visible records. */
  readonly privateHandle: string;
  readonly privateInboxId: string;
  readonly privateAddress: string;
}

export type DirectoryLookupResult =
  | { readonly ok: true; readonly candidates: readonly ArbiterCandidate[] }
  | { readonly ok: false; readonly reason: 'directory_unavailable' | 'timeout' };

export interface CandidateDirectory {
  lookup(query: { readonly country: CountryCode }): DirectoryLookupResult;
}

export type PanelSelectionResult =
  | {
      readonly outcome: 'seated';
      readonly selected: readonly [ArbiterCandidate, ArbiterCandidate, ArbiterCandidate];
      readonly expandedToRingIndex: number;
      readonly expandedRingLabel: string;
      readonly excludedCrossBorderCount: number;
      readonly excludedConflictCount: number;
      readonly excludedDuplicatePersonCount: number;
      readonly excludedLanguageCount: number;
    }
  | {
      readonly outcome: 'retryable_outage';
      readonly reason: 'directory_unavailable' | 'timeout';
    }
  | {
      readonly outcome: 'confirmed_shortage';
      readonly eligibleCount: number;
      readonly reason:
        | 'insufficient_domestic_pool'
        | 'insufficient_language_matches'
        | 'insufficient_after_conflicts_and_dedup';
      readonly expandedToRingIndex: number;
    };

export interface FakeClock {
  nowMs(): number;
  advanceMs(deltaMs: number): void;
  setMs(timestampMs: number): void;
}

export function createFakeClock(initialMs: number): FakeClock {
  let current = initialMs;
  return {
    nowMs: () => current,
    advanceMs: (deltaMs: number) => {
      if (deltaMs < 0) throw new Error('FakeClock cannot move backward');
      current += deltaMs;
    },
    setMs: (timestampMs: number) => {
      current = timestampMs;
    },
  };
}

export interface EvidenceSubmissionInput {
  readonly party: 'hirer' | 'worker';
  readonly evidenceRef: string;
  readonly summary: string;
  readonly mockMetadata?: Readonly<Record<string, string>>;
}

export interface SafeApprovalInput {
  readonly signerId: string;
  readonly role: 'safe_signer' | 'relay' | 'quote_signer' | 'bot' | 'plane';
  readonly workerShareBps: WorkerShareBps;
}

export interface PayoutLedger {
  readonly workerCredit: bigint;
  readonly refundToCredit: bigint;
  readonly feePayeeCredit: bigint;
  readonly panelFeeCredit: bigint;
  readonly safeFeeCredit: bigint;
}

export type SettlementTxKind =
  | 'mutual_settlement'
  | 'panel_ruling'
  | 'safe_ruling'
  | 'dispute_timeout_claim';

export type TerminalDisputeStatus =
  | 'settled_by_agreement'
  | 'resolved_panel'
  | 'resolved_safe'
  | 'timed_out_worker_paid';

export interface SettlementReceipt {
  readonly txId: string;
  readonly escrowId: string;
  readonly status: 'verified' | 'pending' | 'reverted';
  readonly targetStatus: TerminalDisputeStatus;
  readonly workerShareBps: WorkerShareBps;
  /** Authoritative block inclusion timestamp (present when `status !== 'pending'`). */
  readonly includedAtMs?: number;
  /** Plane observation timestamp when the receipt was read/delivered. */
  readonly observedAtMs?: number;
  readonly revertReason?: 'dispute_window_expired' | 'already_settled' | 'execution_reverted';
  readonly workerCredit: bigint;
  readonly refundToCredit: bigint;
  readonly feePayeeCredit: bigint;
  readonly panelFeeCredit: bigint;
  readonly safeFeeCredit: bigint;
}

export type FallbackReason =
  | 'none'
  | 'launch_safe_only'
  | 'confirmed_domestic_shortage'
  | 'confirmed_language_shortage'
  | 'post_seating_dropout_shortage';

export interface PilotCaseMetrics {
  readonly escrowId: string;
  readonly resolverPhase: ResolverPhase;
  readonly finalStatus: string;
  readonly selectionRingExpandedTo: number | null;
  readonly fallbackReason: FallbackReason;
  readonly simulatedTimeToSeatMs: number | null;
  readonly simulatedTimeToResolveMs: number | null;
  readonly settledByAgreement: boolean;
  readonly timedOutWorkerPaid: boolean;
  readonly panelDecisionKind: 'none' | 'unanimous' | 'majority' | 'middle_vote';
}
