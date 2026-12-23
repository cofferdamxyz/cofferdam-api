// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Pure deterministic types for the isolated offline arbitration pilot (decisions 0130, 0142 & 0147).
// Test-only; zero runtime imports, bindings, real keys, or real user data.

export type CountryCode = 'US' | 'BR' | 'MX' | 'CA' | 'AR' | 'PY';
export type LanguageCode = 'en' | 'pt' | 'es';
export type TokenSymbol = 'USDC' | 'BRS';

export type ResolverPhase = 'launch_safe_only' | 'post_launch_panel_with_safe_fallback';

/** Allowed discrete worker-share votes/proposals (decision 0130 rule 4 & 0142 §5). */
export type WorkerShareBps = 0 | 2500 | 5000 | 7500 | 10000;

export const ALLOWED_WORKER_SHARES_BPS: readonly WorkerShareBps[] = [0, 2500, 5000, 7500, 10000];

/** O1 C hiring channel classification (all pay 4% hirer-side; direct keeps its classification & exclusions). */
export type HiringChannel = 'direct' | 'matched' | 'repeat';

/** O4.14-B C immutable consumer OneOff contract bounds (Solidity guardrails, never dollar minima). */
export const CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS = {
  maxProtocolFeeBps: 500,
  maxDisputeDepositBps: 500,
  maxCombinedBps: 1000,
  defaultProtocolFeeBps: 200,
  defaultDisputeDepositBps: 300,
  minDisputeWindowSec: 7 * 24 * 3600,
  maxDisputeWindowSec: 21 * 24 * 3600,
  defaultDisputeWindowSec: 7 * 24 * 3600,
  minMutualSettlementSec: 48 * 3600,
  agreementExecutionGraceSec: 2 * 3600,
  evidenceSubmissionDurationSec: 48 * 3600,
  rebuttalDurationSec: 24 * 3600,
  defaultQuoteLifetimeSec: 15 * 60,
  maxQuoteLifetimeSec: 60 * 60,
} as const;

export type WorkPlaceFrozen =
  | {
      readonly kind: 'onsite';
      readonly jobCountry: CountryCode;
      /** Explicit agreed case language fixed privately before funding (O4.4 C; never guessed from country). */
      readonly caseLanguage: LanguageCode;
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
  readonly hiringEntityId: string;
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
   * O5 C ruled evidence submission duration: `T + 48h` through `T + 96h` inclusive (48h).
   * Capped at `<= disputeDeadlineMs`; preserved across restarts, replacements, and Safe fallback.
   */
  readonly syntheticEvidenceWindowMs: number;
  /** O5 C ruled rebuttal duration: after evidence closure through `T + 120h` inclusive (24h). */
  readonly rebuttalWindowMs: number;
  /** O7 B2 ruled mutual agreement execution grace: through `T + 50h` inclusive (+2h after 48h cutoff). */
  readonly agreementExecutionGraceMs: number;
  readonly hiringChannel: HiringChannel;
  /** O1 C: direct hires excluded from organic adoption, liquidity, and Labor Index. */
  readonly excludedFromOrganicMetrics: boolean;
  /** O1 C: whether the entity's single 30-day first-escrow fee waiver applied to this quote. */
  readonly waiverApplied: boolean;
  /** O4.14-B C: authenticated quote issuance & expiry timestamps (lifetime <= 60m, default 15m). */
  readonly quoteIssuedAtMs: number;
  readonly quoteExpiryMs: number;
  readonly resolverPhase: ResolverPhase;
  readonly workPlace: WorkPlaceFrozen;
  /** O4.2 C: optional ESCO/COBRA occupational specialty code for technical cases. */
  readonly technicalSpecialtyCode?: string;
  /** Ruled O2 A: successful mutual agreement ALWAYS returns 100% of deposit to `refundTo` with zero resolver fee. */
  readonly mutualSettlementDepositPolicy: 'return_to_refund_to';
}

export type ArbiterCandidateRole =
  | 'user'
  | 'company'
  | 'managed_only'
  | 'cofferdam_dispute_ops'
  | 'relay'
  | 'quote_signer'
  | 'bot'
  | 'plane';

export interface ArbiterCandidate {
  readonly candidateId: string;
  readonly personId: string;
  readonly accountRootId: string;
  readonly role: ArbiterCandidateRole;
  readonly optedIn: boolean;
  /** O4.1 B: explicit positive qualification facts (missing/undefined fails closed as incomplete observation). */
  readonly passportBoundHuman: boolean;
  readonly ageYears: number;
  readonly hasActiveHighPasskey: boolean;
  readonly goodStanding: boolean;
  readonly acceptedConductAndConfidentiality: boolean;
  /** O4.2 C: free multilingual training & practical assessment passed; optional verified ESCO/COBRA specialties. */
  readonly trainingAssessmentPassed: boolean;
  readonly verifiedSpecialties?: readonly string[];
  /** O4.3 C: one verified residence country per arbiter. */
  readonly country: CountryCode;
  readonly countryVerified: boolean;
  readonly verifiedLanguages: readonly LanguageCode[];
  /**
   * O4.5 C: Coarse domestic expansion stages inside `country`:
   * municipality -> metro -> state_province -> country.
   */
  readonly coarseAreaRings: readonly string[];
  /** Simulated geometric distance in km (used only to prove closer foreign candidates are excluded; NEVER a selection weight). */
  readonly distanceKm: number;
  /** O4.7 C: renewable availability session (<= 8h duration); max 1 active accepted case; ignored invite disables availability. */
  readonly availableFromMs: number;
  readonly availableUntilMs: number;
  readonly availabilityDisabledByIgnoredInvite?: boolean;
  readonly activeCaseCount: number;
  readonly companyAnchor?: string;
  /**
   * Historical Slice 6.1 fields retained ONLY to verify O4.6 C1 blind selection does NOT
   * run broad commercial/social-graph sweeps over them.
   */
  readonly priorCounterpartyIds: readonly string[];
  readonly blockedPartyIds: readonly string[];
  /** Sensitive fields that must NEVER appear in thread messages or party-visible records. */
  readonly privateHandle: string;
  readonly privateInboxId: string;
  readonly privateAddress: string;
}

/** O4.5 C: Injected reproducible simulation randomness (replaces closest/ID-first selection). */
export interface SimulationRng {
  /** Returns a deterministic float in `[0, 1)`. */
  next(): number;
}

/** O4.7 C: Pre-acceptance invitation preview (strictly zero party identities or case evidence). */
export interface InvitePreview {
  readonly category: string;
  readonly language: LanguageCode;
  readonly workload: string;
  readonly compensationPerSeat: bigint;
  readonly deadlineMs: number;
  readonly expertiseRequirement: string | null;
}

export interface ShortageInvitationAttempt {
  readonly inviteId: string;
  readonly escrowId?: string;
  readonly seatSlotIndex?: number;
  readonly generation?: number;
  readonly attemptOrder?: number;
  readonly role: 'primary' | 'reserve' | 'replacement';
  readonly invitedAtMs: number;
  readonly expiresAtMs: number;
  readonly deliveryStatus: 'delivered' | 'notification_failed';
  readonly remediatedByInviteId?: string;
  readonly recordedResponseAtMs?: number | null;
  readonly respondedAtMs?: number | null;
  readonly response:
    | 'pending'
    | 'accepted'
    | 'declined'
    | 'expired_ignored'
    | 'not_delivered'
    | 'cancelled_case_closed';
}

export interface ShortageInfrastructureIncident {
  readonly incidentId: string;
  readonly escrowId: string;
  readonly generation: number;
  readonly seatSlotIndex: number | null;
  readonly kind: OutageReason;
  readonly occurredAtMs: number;
  readonly resolvedAtMs: number | null;
  readonly resolvedBy: string | null;
}

export interface ShortageServiceHealth {
  readonly directoryHealthy: boolean;
  readonly randomnessHealthy: boolean;
  readonly notificationsHealthy: boolean;
  readonly observationsComplete: boolean;
}

/** O4.8 C: Privacy-preserving independently verifiable shortage record (zero arbiter identities or small-area leaks). */
export interface ShortageRecord {
  readonly policyVersion: string;
  readonly resolverPolicyCommit: string;
  readonly targetCountry: CountryCode;
  readonly requiredLanguage: LanguageCode;
  readonly requiredMinimumCandidates: number;
  readonly stageAggregateCounts: readonly { readonly stageIndex: number; readonly eligibleCount: number }[];
  readonly formationStartedAtMs: number | null;
  readonly formationDeadlineMs: number | null;
  readonly disputeOpenedAtMs?: number | null;
  readonly disputeDeadlineMs?: number | null;
  readonly formationAttempts: number;
  readonly currentGeneration?: number;
  readonly missingObservationCount: number;
  readonly specialistOnlyShortfall: boolean;
  readonly invitationAttempts: readonly ShortageInvitationAttempt[];
  readonly infrastructureIncidents?: readonly ShortageInfrastructureIncident[];
  readonly serviceHealth: ShortageServiceHealth;
  readonly recordedAtMs: number;
  readonly infrastructureHealthy: boolean;
  readonly reason:
    | 'confirmed_nationwide_below_12'
    | 'confirmed_domestic_language_shortage'
    | 'documented_2h_formation_unsuccessful'
    | 'exhausted_eligible_replacements';
}

export type OutageReason =
  | 'directory_unavailable'
  | 'timeout'
  | 'notification_failure'
  | 'randomness_unavailable'
  | 'incomplete_candidate_observations';

export type DirectoryLookupResult =
  | { readonly ok: true; readonly candidates: readonly ArbiterCandidate[] }
  | { readonly ok: false; readonly reason: OutageReason };

export interface CandidateDirectory {
  lookup(query: { readonly country: CountryCode; readonly nowMs?: number }): DirectoryLookupResult;
}

export type PanelSelectionResult =
  | {
      readonly outcome: 'seated';
      readonly selected: readonly [ArbiterCandidate, ArbiterCandidate, ArbiterCandidate];
      readonly reserves: readonly [ArbiterCandidate, ArbiterCandidate, ArbiterCandidate];
      readonly remainingEligiblePool: readonly ArbiterCandidate[];
      readonly eligiblePoolCount: number;
      readonly specialistSeated: boolean;
      readonly specialistUnavailableDisclosed: boolean;
      readonly expandedToRingIndex: number;
      readonly expandedRingLabel: string;
      readonly stageAggregateCounts: readonly { readonly stageIndex: number; readonly eligibleCount: number }[];
      readonly excludedCrossBorderCount: number;
      readonly excludedConflictCount: number;
      readonly excludedDuplicatePersonCount: number;
      readonly excludedLanguageCount: number;
      readonly excludedQualificationCount: number;
      readonly excludedAvailabilityCount: number;
    }
  | {
      readonly outcome: 'retryable_outage';
      readonly reason: OutageReason;
    }
  | {
      readonly outcome: 'confirmed_shortage';
      readonly eligibleCount: number;
      readonly reason:
        | 'insufficient_domestic_pool'
        | 'insufficient_language_matches'
        | 'insufficient_after_conflicts_and_dedup';
      readonly expandedToRingIndex: number;
      readonly shortageRecord: ShortageRecord;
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

export type EvidenceAuthLabel =
  | 'verified_escrow_fact'
  | 'corroborated_excerpt'
  | 'disputed_excerpt'
  | 'unverified_submission';

export interface EvidenceSubmissionInput {
  readonly party: 'hirer' | 'worker';
  readonly evidenceRef: string;
  readonly summary: string;
  readonly mockMetadata?: Readonly<Record<string, string>>;
  /** O5 C: `'evidence'` (48h..96h) or `'rebuttal'` (96h..120h, no new substantive exhibits). */
  readonly phase?: 'evidence' | 'rebuttal';
  readonly isNewSubstantiveExhibit?: boolean;
  /** O4.11 C1: explicit party selection, preview, redaction & confirmation (false rejected). */
  readonly previewedAndConfirmed?: boolean;
  /** O4.11 C1: distinguishes verified facts, corroborated excerpts, disputed excerpts & unverified submissions. */
  readonly authLabel?: EvidenceAuthLabel;
  /** O4.4 C: optional translation metadata; originals must remain available and challengeable. */
  readonly translatedFromLanguage?: LanguageCode;
  readonly originalRef?: string;
}

/** O4.12 C: Simulated private vote eligibility proof bound to exact case revision (mandatory in normal path). */
export interface VoteEligibilityProof {
  readonly escrowId: string;
  readonly seatLabel: string;
  readonly recordRevision: number;
  readonly recordDigest: string;
  readonly commitmentHash: string;
  readonly simulatedProofValid: boolean;
}

/** O4.13 C: Qualifying grounds for free 30-day exceptional post-settlement review. */
export type ExceptionalReviewGround =
  | 'concealed_conflict'
  | 'collusion'
  | 'withheld_evidence'
  | 'execution_error'
  | 'denial_of_response'
  | 'unauthorized_participation'
  | 'ordinary_disagreement';

export interface ExceptionalReviewRecord {
  readonly complaintId: string;
  readonly filer: 'hirer' | 'worker' | 'third_party';
  readonly ground: Exclude<ExceptionalReviewGround, 'ordinary_disagreement'>;
  readonly summary: string;
  readonly independentReviewerId: string;
  readonly filedAtMs: number;
  readonly ackDeadlineMs: number;
  readonly targetResolutionMs: number;
  readonly autoReversed: false;
}

/** O7 B2 [DESIGN PROPOSAL]: Simulated party authorization record over exact agreement terms & validity. */
export interface AgreementAuthorizationRecord {
  readonly escrowId: string;
  readonly chainId: number;
  readonly disputeId: string;
  readonly workerShareBps: WorkerShareBps;
  readonly agreementNonce: number;
  readonly validUntilMs: number;
  readonly party: 'hirer' | 'worker';
  readonly signerId: string;
  readonly signature: string;
}

/** O7 B2 [DESIGN PROPOSAL]: Dual-signed, chain-registered mutual agreement commitment. */
export interface MutualAgreementRegistrationInput {
  readonly escrowId: string;
  readonly chainId: number;
  readonly disputeId: string;
  readonly workerShareBps: WorkerShareBps;
  readonly agreementNonce: number;
  readonly validUntilMs: number;
  readonly funderId: string;
  readonly workerId: string;
  readonly hirerAuth: AgreementAuthorizationRecord;
  readonly workerAuth: AgreementAuthorizationRecord;
}

export interface RegisteredMutualAgreement extends MutualAgreementRegistrationInput {
  readonly commitmentHash: string;
  readonly registeredAtMs: number;
  readonly executionDeadlineMs: number;
  readonly executed: boolean;
}

export interface SafeApprovalInput {
  readonly signerId: string;
  readonly role: 'safe_signer' | 'relay' | 'quote_signer' | 'bot' | 'plane';
  readonly workerShareBps: WorkerShareBps;
  /** O5 C: optional explicit evidence record revision bound to this approval. */
  readonly expectedRevision?: number;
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
