// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Deterministic offline One-Off escrow + arbitration state machine (decisions 0110, 0130, 0142 & 0147).
// Slice 7.1 hardened:
// - Important 1 & 2 (O7, O5): Authoritative chain-derived agreement cutoffs (<= T+50h) & terms,
//   unified chat/direct registration with dual AgreementAuthorizationRecords, expired-agreement
//   pending cleanup resuming adjudication without resetting clocks, and evidence during grace.
// - Important 3 (O5): Votes, proofs, Safe approvals & early-completion waivers bound to
//   `(evidenceRecordRevision, evidenceRecordDigest)`; new evidence/rebuttal invalidates provisional
//   votes/approvals while O6 recusal preserves unaffected votes on an unchanged record.
// - Important 4 (O4.7, O4.9): Dynamic per-seat `voteDeadlineMs` enforced strictly on all votes
//   (including early completion & replacement without resetting unaffected seats), plus bounded
//   replacement / verified shortage on expired needed seats.
// - Important 5 (O4.9 amendment): Immediate pending-receipt 3rd-seat compensation-only window
//   opened on 2-of-3 establishment, surviving receipt latency & restarts; payout released ONLY
//   on confirmed `resolved_panel` settlement.
// - Important 7 (P1): Active `witnessCheckIn` / `witnessCheckOut` enforce `PhaseConfirmationRecord`.
// - Important 8 (O4.1, O4.7, O4.8, O4.12): Explicit 15m/2h primary & reserve invitation lifecycle,
//   single-case capacity, ignored-invite availability disablement, standalone `verifyShortageRecord`
//   gate before any Safe fallback, and mandatory `VoteEligibilityProof` in the normal voting path.

import { keccak256, toBytes } from 'viem';

import type { FakeCaseThreadSink, SeatLabel } from './caseThreadSink.ts';
import type { ArbiterConductLedger } from './conductLedger.ts';
import { floorBps } from './marketQuote.ts';
import {
  ActiveCaseCapacityTracker,
  MIN_INITIAL_DRAW_CANDIDATES,
  PANEL_TIMING_MS,
  REQUIRED_PANEL_SIZE,
  buildInvitePreview,
  selectDomesticPanel,
  selectDomesticReplacement,
  verifyShortageRecord,
} from './panelSelector.ts';
import {
  validatePhaseConfirmationRecord,
  type PhaseConfirmationRecord,
} from './recurringLifecycle.ts';
import {
  FakeEscrowSettlementChain,
  createSimulatedAgreementAuth,
  type ChainRevertReason,
} from './settlementChain.ts';
import {
  ALLOWED_WORKER_SHARES_BPS,
  type AgreementAuthorizationRecord,
  type ArbiterCandidate,
  type CandidateDirectory,
  type EvidenceSubmissionInput,
  type ExceptionalReviewGround,
  type ExceptionalReviewRecord,
  type FakeClock,
  type FallbackReason,
  type FrozenEscrowPolicySnapshot,
  type InvitePreview,
  type MutualAgreementRegistrationInput,
  type PayoutLedger,
  type PilotCaseMetrics,
  type RegisteredMutualAgreement,
  type SafeApprovalInput,
  type SettlementReceipt,
  type SettlementTxKind,
  type ShortageInfrastructureIncident,
  type ShortageInvitationAttempt,
  type ShortageRecord,
  type SimulationRng,
  type TerminalDisputeStatus,
  type VoteEligibilityProof,
  type WorkerShareBps,
} from './types.ts';

export type CaseStatus =
  | 'active_pre_checkin'
  | 'checked_in'
  | 'cancelled_by_hirer'
  | 'withdrawn_by_worker'
  | 'no_show_reclaimed'
  | 'completed_clean'
  | 'completed_checkout_timeout'
  | 'disputed_settlement_window'
  | 'disputed_seating_retry'
  | 'disputed_panel_inviting'
  | 'disputed_panel_voting'
  | 'disputed_panel_replacement_pending'
  | 'disputed_safe_review'
  | 'disputed_pending_receipt'
  | 'disputed_settlement_uncertain'
  | 'settled_by_agreement'
  | 'resolved_panel'
  | 'resolved_safe'
  | 'timed_out_worker_paid';

export type ResolverAuthorityMode = 'none' | 'panel_active' | 'safe_launch_locked' | 'safe_fallback_locked';

export type AdjudicationPhase =
  | 'pre_dispute'
  | 'mutual_settlement'
  | 'seating_retry'
  | 'panel_inviting'
  | 'panel_voting'
  | 'panel_replacement_pending'
  | 'safe_review'
  | 'ruling_established'
  | 'finalized';

export type SettlementObservationState =
  | 'idle'
  | 'pending_receipt'
  | 'uncertain_rpc'
  | 'verification_failed'
  | 'verified_reverted_unresolved'
  | 'verified_final';

type InternalReconcileOutcome =
  | { readonly kind: 'already_finalized'; readonly result: ActionResult }
  | { readonly kind: 'finalized_from_chain'; readonly result: ActionResult }
  | { readonly kind: 'verified_unresolved'; readonly result: ActionResult }
  | { readonly kind: 'rpc_uncertain'; readonly result: ActionResult }
  | { readonly kind: 'verification_failed'; readonly result: ActionResult };

export type PanelSeatRecord =
  | {
      readonly seatLabel: SeatLabel;
      readonly seatStatus: 'active';
      readonly candidateId: string;
      readonly personId: string;
      readonly caseViewToken: string;
      readonly seatGrantedAtMs: number;
      readonly voteBps: WorkerShareBps | null;
      readonly voteRevision: number | null;
      readonly voteRecordDigest: string | null;
      /** O4.7 C: per-seat 24h vote deadline from later of seating & final record closure, bounded by disputeDeadlineMs. */
      readonly voteDeadlineMs: number;
    }
  | {
      readonly seatLabel: SeatLabel;
      readonly seatStatus: 'replacement_pending';
      readonly candidateId: null;
      readonly personId: null;
      readonly caseViewToken: null;
      readonly seatGrantedAtMs: null;
      readonly voteBps: null;
      readonly voteRevision: null;
      readonly voteRecordDigest: null;
      readonly voteDeadlineMs: null;
    };

export interface SeatInvitationRecord {
  readonly inviteId: string;
  readonly seatSlotIndex: number;
  readonly generation: number;
  readonly attemptOrder: number;
  readonly candidateId: string;
  readonly personId: string;
  readonly role: 'primary' | 'reserve' | 'replacement';
  readonly invitedAtMs: number;
  readonly expiresAtMs: number;
  readonly preview: InvitePreview;
  readonly deliveryStatus: 'delivered' | 'notification_failed';
  response: 'pending' | 'accepted' | 'declined' | 'expired_ignored' | 'cancelled_case_closed';
  recordedResponseAtMs?: number | null;
  respondedAtMs: number | null;
  readonly candidate: ArbiterCandidate;
}

export interface RecordedInvitationResponse {
  readonly eventSeq: number;
  readonly escrowId: string;
  readonly generation: number;
  readonly inviteId: string;
  readonly candidateId: string;
  readonly kind: 'accept' | 'decline';
  readonly impartialityDeclared?: boolean;
  readonly receivedAtMs: number;
}

export interface WithheldPartySubmission {
  readonly intakeSeq: number;
  readonly receivedAtMs: number;
  readonly phase: 'evidence' | 'rebuttal';
  readonly input: EvidenceSubmissionInput;
}

export interface SubmittedSettlementTxRecord {
  readonly txId: string;
  readonly kind: SettlementTxKind;
  readonly targetStatus: TerminalDisputeStatus;
  readonly workerShareBps: WorkerShareBps;
  readonly expectedLedger: PayoutLedger;
  readonly submittedAtMs: number;
  reconcileStatus: 'pending' | 'unknown_rpc' | 'reverted' | 'verified';
  revertReason?: ChainRevertReason;
}

/**
 * O4.9 C [DESIGN PROPOSAL]: Two-ledger reward reconciliation held by `CofferdamDisputeResolver`
 * after `CofferdamWorkEscrow` settles once. Opened immediately on 2-of-3 panel establishment
 * (Slice 7.1 Important 5) so receipt latency never erases Seat 3's opportunity; payout released
 * ONLY after `settlementConfirmed === true` (`status === 'resolved_panel'`).
 */
export interface ResolverSeatRewardLedger {
  readonly totalDepositHeld: bigint;
  readonly perSeatAllocation: bigint;
  readonly roundingDust: bigint;
  settlementConfirmed: boolean;
  earnedSeatLabels: SeatLabel[];
  reservedSeat: {
    readonly seatLabel: SeatLabel;
    readonly personId: string;
    readonly caseViewToken: string;
    readonly voteDeadlineMs: number;
    readonly frozenRecordRevision: number;
    readonly frozenRecordDigest: string;
    compensationVoteBps: WorkerShareBps | null;
    votedAtMs: number | null;
  } | null;
  reservedPendingLiability: bigint;
  paidToArbiters: bigint;
  unearnedReturnedToRefundTo: bigint;
  dustReturnedToRefundTo: bigint;
  finalized: boolean;
  finalizedAtMs: number | null;
}

/** O4.12 C: Helper to build a valid simulated vote eligibility proof bound to exact case revision. */
export function createSimulatedVoteProof(
  escrowId: string,
  seatLabel: SeatLabel,
  caseViewToken: string,
  recordRevision = 0,
  recordDigest = '0x00',
): VoteEligibilityProof {
  return {
    escrowId,
    seatLabel,
    recordRevision,
    recordDigest,
    commitmentHash: keccak256(
      toBytes(`${escrowId}:${seatLabel}:${caseViewToken}:${recordRevision}:${recordDigest}`),
    ),
    simulatedProofValid: true,
  };
}

export interface WatchAlert {
  readonly kind: 'dispute_flagged' | 'deadline_escalation' | 'timeout_ready';
  readonly atMs: number;
}

export interface PilotCaseState {
  readonly snapshot: FrozenEscrowPolicySnapshot;
  status: CaseStatus;
  adjudicationPhase: AdjudicationPhase;
  /** Durable pre-agreement phase restored if a pending mutual agreement expires unresolved past T+50h. */
  underlyingAdjudicationPhase: AdjudicationPhase;
  settlementObservation: SettlementObservationState;
  checkedInAtMs: number | null;
  checkInScanCommit: string | null;
  checkOutScanCommit: string | null;
  usedConfirmationIds: string[];
  usedConfirmationDigests: string[];
  disputeChainId: number;
  disputeId: string | null;
  disputedAtMs: number | null;
  settlementDeadlineMs: number | null;
  agreementExecutionDeadlineMs: number | null;
  evidenceDeadlineMs: number | null;
  rebuttalDeadlineMs: number | null;
  disputeDeadlineMs: number | null;
  nextAgreementNonce: number;
  registeredAgreement: RegisteredMutualAgreement | null;
  evidenceRecordRevision: number;
  evidenceRecordDigest: string;
  earlyCompletionWaivers: {
    hirerRevision: number | null;
    hirerDigest: string | null;
    workerRevision: number | null;
    workerDigest: string | null;
  };
  earlyCompletionAuthorizedAtMs: number | null;
  responseOpportunityDenied: boolean;
  responseDenialReason: string | null;
  authorityMode: ResolverAuthorityMode;
  fallbackReason: FallbackReason;
  formationStartedAtMs: number | null;
  formationDeadlineMs: number | null;
  formationStageCounts: { readonly stageIndex: number; readonly eligibleCount: number }[];
  inviteCounter: number;
  /** Slice 7.3 Invariant 3: Monotonic causal order across all invitation delivery attempts. */
  causalAttemptCounter: number;
  /** Slice 7.3 Invariant 3: 1 = initial formation; >= 2 = post-seating replacement generations. */
  currentPanelGeneration: number;
  /** Slice 7.3.1 Finding 5: Independent per-slot vacancy generation (`[1, 1, 1]` at formation; increments ONLY for the vacated seat). */
  slotGenerationBySeat: [number, number, number];
  /** Slice 7.3 Invariant 4: Monotonic host sequence number for trusted-time recorded responses. */
  trustedEventSeq: number;
  /** Slice 7.3.1 Finding 1: Lawful party evidence received during uncertain settlement, withheld from reviewers until verified unresolved. */
  withheldPartySubmissions: WithheldPartySubmission[];
  activeInvitations: SeatInvitationRecord[];
  invitationHistory: ShortageInvitationAttempt[];
  reserveQueue: ArbiterCandidate[];
  /** Slots with an un-remediated notification delivery outage (persisted across restarts). */
  unremediatedOutageSlots: number[];
  /** Legacy singular pointer retained for compatibility; authoritative list is `unremediatedFailedInviteIdsBySlot`. */
  unremediatedFailedInviteBySlot: Record<string, string>;
  /** Slice 7.3 Invariant 3: Maps seatSlotIndex -> ALL consecutive failed inviteIds awaiting remediation. */
  unremediatedFailedInviteIdsBySlot: Record<string, string[]>;
  /** Slice 7.3 Invariant 3: Durable infrastructure outage audit trail for independent shortage verification. */
  infrastructureIncidents: ShortageInfrastructureIncident[];
  openInfrastructureIncidentIds: string[];
  /** Slice 7.3 Invariant 4: Host-recorded timely invitation responses awaiting deferred processing. */
  pendingRecordedResponses: RecordedInvitationResponse[];
  /** Slice 7.3 Invariant 4: Deduplication keys (`personId:inviteId`) for ignored-invite availability disablement. */
  appliedPenaltyKeys: string[];
  /** True if a directory/randomness/incomplete-observation outage occurred during the active cycle. */
  hadDirectoryOrRandomnessOutageInCycle: boolean;
  seatedAtMs: number | null;
  selectionRingExpandedTo: number | null;
  seatingRetryCount: number;
  replacementRetryCount: number;
  excludedPersonIds: string[];
  disabledAvailabilityPersonIds: string[];
  panelSeats: PanelSeatRecord[];
  panelReserveIds: string[];
  specialistSeated: boolean;
  specialistUnavailableDisclosed: boolean;
  shortageRecord: ShortageRecord | null;
  panelDecisionKind: 'none' | 'unanimous' | 'majority' | 'middle_vote';
  pendingSettlementProposal: {
    readonly proposer: 'hirer' | 'worker';
    readonly shareBps: WorkerShareBps;
    readonly agreementNonce: number;
    readonly validUntilMs: number;
    readonly proposerAuth: AgreementAuthorizationRecord;
  } | null;
  safeApprovals: {
    readonly signerId: string;
    readonly shareBps: WorkerShareBps;
    readonly recordRevision: number;
    readonly recordDigest: string;
  }[];
  pendingReceiptTarget:
    | {
        readonly targetStatus: 'settled_by_agreement' | 'resolved_panel' | 'resolved_safe';
        readonly kind: Exclude<SettlementTxKind, 'dispute_timeout_claim'>;
        readonly workerShareBps: WorkerShareBps;
        readonly expectedLedger: PayoutLedger;
        readonly establishedAtMs: number;
        readonly executionDeadlineMs: number;
        readonly agreementNonce?: number;
      }
    | null;
  submittedSettlementTxs: SubmittedSettlementTxRecord[];
  finalLedger: PayoutLedger | null;
  resolverRewardLedger: ResolverSeatRewardLedger | null;
  exceptionalReviews: ExceptionalReviewRecord[];
  verifiedReceiptTxId: string | null;
  verifiedWorkerShareBps: WorkerShareBps | null;
  verifiedIncludedAtMs: number | null;
  verifiedObservedAtMs: number | null;
  adverseRecordForHirer: boolean;
  adverseRecordForWorker: boolean;
  watchFlaggedDispute: boolean;
  watchEscalated: boolean;
  watchAlerts: WatchAlert[];
  resolvedAtMs: number | null;
}

export interface ActionResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly txId?: string;
  readonly replacementOutcome?: 'inviting' | 'replaced' | 'retryable_outage' | 'safe_fallback';
}

export interface PilotDeps {
  readonly clock: FakeClock;
  readonly directory: CandidateDirectory;
  readonly thread: FakeCaseThreadSink;
  readonly authorizedSafeSigners: readonly string[]; // 2-of-3 Safe signer IDs
  readonly chain?: FakeEscrowSettlementChain;
  readonly conductLedger?: ArbiterConductLedger;
  readonly capacityTracker?: ActiveCaseCapacityTracker;
  readonly rng?: SimulationRng;
  readonly randomnessUnavailable?: () => boolean;
  readonly notificationFailure?: () => boolean;
}

const VALID_SHARES = new Set<number>(ALLOWED_WORKER_SHARES_BPS);

export function createPilotCase(snapshot: FrozenEscrowPolicySnapshot): PilotCaseState {
  return {
    snapshot,
    status: 'active_pre_checkin',
    adjudicationPhase: 'pre_dispute',
    underlyingAdjudicationPhase: 'pre_dispute',
    settlementObservation: 'idle',
    checkedInAtMs: null,
    checkInScanCommit: null,
    checkOutScanCommit: null,
    usedConfirmationIds: [],
    usedConfirmationDigests: [],
    disputeChainId: 8453,
    disputeId: null,
    disputedAtMs: null,
    settlementDeadlineMs: null,
    agreementExecutionDeadlineMs: null,
    evidenceDeadlineMs: null,
    rebuttalDeadlineMs: null,
    disputeDeadlineMs: null,
    nextAgreementNonce: 1,
    registeredAgreement: null,
    evidenceRecordRevision: 0,
    evidenceRecordDigest: snapshot.canonicalTermsDigest,
    earlyCompletionWaivers: {
      hirerRevision: null,
      hirerDigest: null,
      workerRevision: null,
      workerDigest: null,
    },
    earlyCompletionAuthorizedAtMs: null,
    responseOpportunityDenied: false,
    responseDenialReason: null,
    authorityMode: 'none',
    fallbackReason: 'none',
    formationStartedAtMs: null,
    formationDeadlineMs: null,
    formationStageCounts: [],
    inviteCounter: 0,
    causalAttemptCounter: 0,
    currentPanelGeneration: 1,
    slotGenerationBySeat: [1, 1, 1],
    trustedEventSeq: 0,
    withheldPartySubmissions: [],
    activeInvitations: [],
    invitationHistory: [],
    reserveQueue: [],
    unremediatedOutageSlots: [],
    unremediatedFailedInviteBySlot: {},
    unremediatedFailedInviteIdsBySlot: {},
    infrastructureIncidents: [],
    openInfrastructureIncidentIds: [],
    pendingRecordedResponses: [],
    appliedPenaltyKeys: [],
    hadDirectoryOrRandomnessOutageInCycle: false,
    seatedAtMs: null,
    selectionRingExpandedTo: null,
    seatingRetryCount: 0,
    replacementRetryCount: 0,
    excludedPersonIds: [],
    disabledAvailabilityPersonIds: [],
    panelSeats: [],
    panelReserveIds: [],
    specialistSeated: false,
    specialistUnavailableDisclosed: false,
    shortageRecord: null,
    panelDecisionKind: 'none',
    pendingSettlementProposal: null,
    safeApprovals: [],
    pendingReceiptTarget: null,
    submittedSettlementTxs: [],
    finalLedger: null,
    resolverRewardLedger: null,
    exceptionalReviews: [],
    verifiedReceiptTxId: null,
    verifiedWorkerShareBps: null,
    verifiedIncludedAtMs: null,
    verifiedObservedAtMs: null,
    adverseRecordForHirer: false,
    adverseRecordForWorker: false,
    watchFlaggedDispute: false,
    watchEscalated: false,
    watchAlerts: [],
    resolvedAtMs: null,
  };
}

/** Deterministic JSON serialization for crash/restart recovery testing. */
export function serializePilotCase(state: PilotCaseState): string {
  return JSON.stringify(state, (_key, value: unknown) => (typeof value === 'bigint' ? `bigint:${value.toString()}` : value));
}

export function deserializePilotCase(raw: string): PilotCaseState {
  const parsed = JSON.parse(raw, (_key, value: unknown) => {
    if (typeof value === 'string' && value.startsWith('bigint:')) {
      return BigInt(value.slice('bigint:'.length));
    }
    return value;
  }) as PilotCaseState;
  // Slice 7.3: Initialize missing operational containers for older pilot snapshots WITHOUT
  // fabricating missing proof fields (`escrowId`, `generation`, `attemptOrder`) on legacy `invitationHistory` rows.
  if (typeof parsed.causalAttemptCounter !== 'number') {
    parsed.causalAttemptCounter = Array.isArray(parsed.invitationHistory) ? parsed.invitationHistory.length : 0;
  }
  if (typeof parsed.currentPanelGeneration !== 'number') {
    parsed.currentPanelGeneration = 1;
  }
  if (!Array.isArray(parsed.slotGenerationBySeat) || parsed.slotGenerationBySeat.length !== 3) {
    parsed.slotGenerationBySeat = [1, 1, 1];
  }
  if (typeof parsed.trustedEventSeq !== 'number') {
    parsed.trustedEventSeq = 0;
  }
  if (!Array.isArray(parsed.withheldPartySubmissions)) {
    parsed.withheldPartySubmissions = [];
  }
  if (!parsed.unremediatedFailedInviteIdsBySlot || typeof parsed.unremediatedFailedInviteIdsBySlot !== 'object') {
    const migrated: Record<string, string[]> = {};
    if (parsed.unremediatedFailedInviteBySlot && typeof parsed.unremediatedFailedInviteBySlot === 'object') {
      for (const [slot, id] of Object.entries(parsed.unremediatedFailedInviteBySlot)) {
        if (typeof id === 'string' && id.length > 0) migrated[slot] = [id];
      }
    }
    parsed.unremediatedFailedInviteIdsBySlot = migrated;
  }
  if (!Array.isArray(parsed.infrastructureIncidents)) parsed.infrastructureIncidents = [];
  if (!Array.isArray(parsed.openInfrastructureIncidentIds)) parsed.openInfrastructureIncidentIds = [];
  if (!Array.isArray(parsed.pendingRecordedResponses)) parsed.pendingRecordedResponses = [];
  if (!Array.isArray(parsed.appliedPenaltyKeys)) parsed.appliedPenaltyKeys = [];
  return parsed;
}

export type PanelVoteEvaluation =
  | { readonly status: 'incomplete' }
  | {
      readonly status: 'decided';
      readonly decidedShareBps: WorkerShareBps;
      readonly kind: 'unanimous' | 'majority' | 'middle_vote';
    };

export function evaluatePanelVotes(votes: readonly WorkerShareBps[]): PanelVoteEvaluation {
  if (votes.length < 2) {
    return { status: 'incomplete' };
  }
  if (votes.length === 2) {
    if (votes[0] === votes[1]) {
      return { status: 'decided', decidedShareBps: votes[0]!, kind: 'majority' };
    }
    return { status: 'incomplete' };
  }
  if (votes.length === 3) {
    const sorted = [...votes].sort((a, b) => a - b) as [WorkerShareBps, WorkerShareBps, WorkerShareBps];
    if (sorted[0] === sorted[1] && sorted[1] === sorted[2]) {
      return { status: 'decided', decidedShareBps: sorted[0], kind: 'unanimous' };
    }
    if (sorted[0] === sorted[1] || sorted[1] === sorted[2]) {
      return { status: 'decided', decidedShareBps: sorted[1], kind: 'majority' };
    }
    return { status: 'decided', decidedShareBps: sorted[1], kind: 'middle_vote' };
  }
  throw new Error(`Invalid vote count: ${votes.length}`);
}

export function buildTimeoutLedger(snapshot: FrozenEscrowPolicySnapshot): PayoutLedger {
  return {
    workerCredit: snapshot.payAmount,
    refundToCredit: snapshot.disputeDepositFunded,
    feePayeeCredit: snapshot.protocolFeeFunded,
    panelFeeCredit: 0n,
    safeFeeCredit: 0n,
  };
}

export function computeExpectedDisputeLedger(
  snapshot: FrozenEscrowPolicySnapshot,
  targetStatus: TerminalDisputeStatus,
  workerShareBps: WorkerShareBps,
): PayoutLedger {
  if (targetStatus === 'timed_out_worker_paid') {
    if (workerShareBps !== 10000) {
      throw new Error(`TIMEOUT_WORKER_SHARE_INVALID: expected 10000, got ${workerShareBps}`);
    }
    const ledger = buildTimeoutLedger(snapshot);
    assertConservation(snapshot, ledger);
    return ledger;
  }

  const workerCredit = floorBps(snapshot.payAmount, workerShareBps);
  const feePayeeCredit = floorBps(workerCredit, snapshot.protocolFeeBps);
  let panelFeeCredit = 0n;
  let safeFeeCredit = 0n;

  if (targetStatus === 'resolved_panel') {
    panelFeeCredit = snapshot.disputeDepositFunded;
  } else if (targetStatus === 'resolved_safe') {
    safeFeeCredit = snapshot.disputeDepositFunded;
  } else if (targetStatus === 'settled_by_agreement') {
    // Ruled O2 A: successful mutual settlement returns full deposit to refundTo; zero resolver fee.
    panelFeeCredit = 0n;
    safeFeeCredit = 0n;
  }

  const refundToCredit =
    snapshot.expectedTotalFunded - workerCredit - feePayeeCredit - panelFeeCredit - safeFeeCredit;
  const ledger: PayoutLedger = {
    workerCredit,
    refundToCredit,
    feePayeeCredit,
    panelFeeCredit,
    safeFeeCredit,
  };
  assertConservation(snapshot, ledger);
  return ledger;
}

export function ledgersEqual(a: PayoutLedger, b: PayoutLedger): boolean {
  return (
    a.workerCredit === b.workerCredit &&
    a.refundToCredit === b.refundToCredit &&
    a.feePayeeCredit === b.feePayeeCredit &&
    a.panelFeeCredit === b.panelFeeCredit &&
    a.safeFeeCredit === b.safeFeeCredit
  );
}

export function assertConservation(snapshot: FrozenEscrowPolicySnapshot, ledger: PayoutLedger): void {
  const sum =
    ledger.workerCredit +
    ledger.refundToCredit +
    ledger.feePayeeCredit +
    ledger.panelFeeCredit +
    ledger.safeFeeCredit;
  if (sum !== snapshot.expectedTotalFunded) {
    throw new Error(`CONSERVATION_VIOLATION: sum=${sum} !== funded=${snapshot.expectedTotalFunded}`);
  }
  if (ledger.panelFeeCredit > 0n && ledger.safeFeeCredit > 0n) {
    throw new Error('DOUBLE_RESOLVER_FEE: both panel and Safe received resolver fee');
  }
}

function isTerminalDisputeStatus(status: CaseStatus): boolean {
  return (
    status === 'settled_by_agreement' ||
    status === 'resolved_panel' ||
    status === 'resolved_safe' ||
    status === 'timed_out_worker_paid'
  );
}

export class ArbitrationPilotMachine {
  private readonly deps: PilotDeps;
  public readonly chain: FakeEscrowSettlementChain;
  public readonly capacityTracker: ActiveCaseCapacityTracker;
  public state: PilotCaseState;

  constructor(state: PilotCaseState, deps: PilotDeps) {
    this.state = state;
    this.deps = deps;
    this.chain = deps.chain ?? new FakeEscrowSettlementChain();
    this.capacityTracker = deps.capacityTracker ?? new ActiveCaseCapacityTracker();
    // Hydrate capacity tracker from restored non-terminal state so single-case caps &
    // ignored-invite availability disablement survive JSON restarts even with a fresh tracker.
    if (!isTerminalDisputeStatus(state.status) && state.authorityMode !== 'safe_fallback_locked') {
      for (const seat of state.panelSeats) {
        if (seat.seatStatus === 'active') {
          this.capacityTracker.acquireSeat(seat.personId, state.snapshot.escrowId);
        }
      }
      for (const inv of state.activeInvitations) {
        if (inv.response === 'accepted') {
          this.capacityTracker.acquireSeat(inv.personId, state.snapshot.escrowId);
        }
      }
    }
    for (const key of state.appliedPenaltyKeys ?? []) {
      const sep = key.indexOf(':');
      if (sep > 0) {
        this.capacityTracker.disableAvailabilityForIgnoredInvite(key.slice(0, sep), key.slice(sep + 1));
      }
    }
    for (const personId of state.disabledAvailabilityPersonIds ?? []) {
      if (!this.capacityTracker.isAvailabilityDisabled(personId)) {
        this.capacityTracker.disableAvailabilityForIgnoredInvite(personId);
      }
    }
  }

  // ── Pre-dispute One-Off operational clocks (0130, 0142 §3 & 0147 P1 C) ────

  workerWithdrawBeforeStart(): ActionResult {
    const now = this.deps.clock.nowMs();
    if (this.state.status !== 'active_pre_checkin' || this.state.checkedInAtMs !== null) {
      return { ok: false, reason: 'not_pre_checkin' };
    }
    if (now >= this.state.snapshot.jobStartTimeMs) {
      return { ok: false, reason: 'start_already_reached' };
    }
    const ledger: PayoutLedger = {
      workerCredit: 0n,
      refundToCredit: this.state.snapshot.expectedTotalFunded,
      feePayeeCredit: 0n,
      panelFeeCredit: 0n,
      safeFeeCredit: 0n,
    };
    assertConservation(this.state.snapshot, ledger);
    this.state.status = 'withdrawn_by_worker';
    this.state.finalLedger = ledger;
    this.state.resolvedAtMs = now;
    return { ok: true };
  }

  hirerCancelBeforeCheckIn(): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.status !== 'active_pre_checkin' || this.state.checkedInAtMs !== null) {
      return { ok: false, reason: 'not_pre_checkin' };
    }
    if (now > s.jobStartTimeMs + s.checkInTimeoutMs) {
      return { ok: false, reason: 'checkin_window_expired_use_noshow' };
    }
    const cancelBps = now + 24 * 3_600_000 < s.jobStartTimeMs ? s.earlyCancelBps : s.lateCancelBps;
    const workerCredit = floorBps(s.payAmount, cancelBps);
    const feePayeeCredit = floorBps(workerCredit, s.protocolFeeBps);
    const refundToCredit = s.expectedTotalFunded - workerCredit - feePayeeCredit;
    const ledger: PayoutLedger = {
      workerCredit,
      refundToCredit,
      feePayeeCredit,
      panelFeeCredit: 0n,
      safeFeeCredit: 0n,
    };
    assertConservation(s, ledger);
    this.state.status = 'cancelled_by_hirer';
    this.state.finalLedger = ledger;
    this.state.resolvedAtMs = now;
    return { ok: true };
  }

  /** Slice 7.1 Important 7 (P1 C): Enforces full validated PhaseConfirmationRecord on check-in. */
  witnessCheckIn(confirmation: PhaseConfirmationRecord | string): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.status !== 'active_pre_checkin' || this.state.checkedInAtMs !== null) {
      return { ok: false, reason: 'already_checked_in_or_closed' };
    }
    if (now > s.jobStartTimeMs + s.checkInTimeoutMs) {
      return { ok: false, reason: 'checkin_deadline_passed' };
    }
    const checked = validatePhaseConfirmationRecord(
      confirmation,
      {
        escrowId: s.escrowId,
        termsHash: s.termsHash,
        phase: 'check_in',
        requiresScanCommit: s.workPlace.kind === 'onsite',
      },
      new Set(this.state.usedConfirmationIds),
      new Set(this.state.usedConfirmationDigests),
    );
    if (!checked.ok || !checked.digest || !checked.confirmationId) {
      return { ok: false, reason: checked.reason ?? 'invalid_phase_confirmation' };
    }
    this.state.usedConfirmationIds.push(checked.confirmationId);
    this.state.usedConfirmationDigests.push(checked.digest.toLowerCase());
    this.state.checkedInAtMs = now;
    this.state.checkInScanCommit = checked.digest;
    this.state.status = 'checked_in';
    return { ok: true };
  }

  permissionlessReclaimNoShow(): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.status !== 'active_pre_checkin' || this.state.checkedInAtMs !== null) {
      return { ok: false, reason: 'not_eligible_for_noshow' };
    }
    if (now <= s.jobStartTimeMs + s.checkInTimeoutMs) {
      return { ok: false, reason: 'checkin_window_still_open' };
    }
    const ledger: PayoutLedger = {
      workerCredit: 0n,
      refundToCredit: s.expectedTotalFunded,
      feePayeeCredit: 0n,
      panelFeeCredit: 0n,
      safeFeeCredit: 0n,
    };
    assertConservation(s, ledger);
    this.state.status = 'no_show_reclaimed';
    this.state.finalLedger = ledger;
    this.state.adverseRecordForWorker = true;
    this.state.resolvedAtMs = now;
    return { ok: true };
  }

  /** Slice 7.1 Important 7 (P1 C): Enforces full validated PhaseConfirmationRecord on check-out. */
  witnessCheckOut(confirmation: PhaseConfirmationRecord | string): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.status !== 'checked_in' || this.state.checkedInAtMs === null) {
      return { ok: false, reason: 'not_checked_in' };
    }
    const checked = validatePhaseConfirmationRecord(
      confirmation,
      {
        escrowId: s.escrowId,
        termsHash: s.termsHash,
        phase: 'check_out',
        requiresScanCommit: s.workPlace.kind === 'onsite',
      },
      new Set(this.state.usedConfirmationIds),
      new Set(this.state.usedConfirmationDigests),
    );
    if (!checked.ok || !checked.digest || !checked.confirmationId) {
      return { ok: false, reason: checked.reason ?? 'invalid_phase_confirmation' };
    }
    const ledger: PayoutLedger = {
      workerCredit: s.payAmount,
      refundToCredit: s.disputeDepositFunded,
      feePayeeCredit: s.protocolFeeFunded,
      panelFeeCredit: 0n,
      safeFeeCredit: 0n,
    };
    assertConservation(s, ledger);
    this.state.usedConfirmationIds.push(checked.confirmationId);
    this.state.usedConfirmationDigests.push(checked.digest.toLowerCase());
    this.state.checkOutScanCommit = checked.digest;
    this.state.status = 'completed_clean';
    this.state.finalLedger = ledger;
    this.state.resolvedAtMs = now;
    return { ok: true };
  }

  permissionlessClaimAfterCheckoutTimeout(): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.status !== 'checked_in' || this.state.checkedInAtMs === null) {
      return { ok: false, reason: 'not_checked_in' };
    }
    if (now <= this.state.checkedInAtMs + s.checkOutTimeoutMs) {
      return { ok: false, reason: 'checkout_window_still_open' };
    }
    const ledger: PayoutLedger = {
      workerCredit: s.payAmount,
      refundToCredit: s.disputeDepositFunded,
      feePayeeCredit: s.protocolFeeFunded,
      panelFeeCredit: 0n,
      safeFeeCredit: 0n,
    };
    assertConservation(s, ledger);
    this.state.status = 'completed_checkout_timeout';
    this.state.finalLedger = ledger;
    this.state.resolvedAtMs = now;
    return { ok: true };
  }

  // ── Dispute open, 48h mutual settlement, minute watch, Safe & Panel ───────

  openDispute(
    party: 'hirer' | 'worker',
    options?: { readonly chainId?: number; readonly disputeId?: string },
  ): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (party !== 'hirer' && party !== 'worker') return { ok: false, reason: 'unauthorized_party' };
    if (s.isCofferdamFunded) return { ok: false, reason: 'own_job_excluded' };
    if (!s.disputeEligible || s.disputeDepositFunded === 0n) {
      return { ok: false, reason: 'ineligible_below_or_at_threshold' };
    }
    if (this.state.status !== 'checked_in' || this.state.checkedInAtMs === null) {
      return { ok: false, reason: 'dispute_requires_checkin_before_completion' };
    }
    if (now > this.state.checkedInAtMs + s.checkOutTimeoutMs) {
      return { ok: false, reason: 'checkout_timeout_already_matured' };
    }

    const chainId = options?.chainId ?? 8453;
    const disputeId = options?.disputeId ?? `disp_${s.escrowId}`;
    const settlementDeadlineMs = now + s.mutualSettlementWindowMs;
    const agreementExecutionDeadlineMs = settlementDeadlineMs + s.agreementExecutionGraceMs;
    const disputeDeadlineMs = now + s.disputeWindowMs;
    const evidenceDeadlineMs = Math.min(disputeDeadlineMs, settlementDeadlineMs + s.syntheticEvidenceWindowMs);
    const rebuttalDeadlineMs = Math.min(disputeDeadlineMs, evidenceDeadlineMs + s.rebuttalWindowMs);

    this.state.status = 'disputed_settlement_window';
    this.state.adjudicationPhase = 'mutual_settlement';
    this.state.underlyingAdjudicationPhase = 'mutual_settlement';
    this.state.settlementObservation = 'idle';
    this.state.disputeChainId = chainId;
    this.state.disputeId = disputeId;
    this.state.disputedAtMs = now;
    this.state.settlementDeadlineMs = settlementDeadlineMs;
    this.state.agreementExecutionDeadlineMs = agreementExecutionDeadlineMs;
    this.state.disputeDeadlineMs = disputeDeadlineMs;
    this.state.evidenceDeadlineMs = evidenceDeadlineMs;
    this.state.rebuttalDeadlineMs = rebuttalDeadlineMs;

    // Anchor dispute clocks & terms authoritatively on the simulated chain (Slice 7.1 Important 1 & 2)
    this.chain.registerDisputeOnChain({
      escrowId: s.escrowId,
      chainId,
      disputeId,
      funderId: s.funderId,
      workerId: s.workerId,
      payAmount: s.payAmount,
      protocolFeeBps: s.protocolFeeBps,
      expectedTotalFunded: s.expectedTotalFunded,
      disputedAtMs: now,
      settlementDeadlineMs,
      agreementExecutionDeadlineMs,
      disputeDeadlineMs,
    });
    return { ok: true };
  }

  /**
   * Slice 7.1 Important 2: Chat proposal creates a simulated party authorization record
   * bound to exact `(escrowId, chainId, disputeId, shareBps, agreementNonce, validUntilMs)`.
   */
  proposeMutualSettlement(proposer: 'hirer' | 'worker', shareBps: WorkerShareBps): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (
      this.state.status !== 'disputed_settlement_window' ||
      this.state.settlementDeadlineMs === null ||
      this.state.disputeId === null
    ) {
      return { ok: false, reason: 'not_in_settlement_window' };
    }
    if (now > this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'settlement_window_elapsed' };
    }
    if (!VALID_SHARES.has(shareBps)) return { ok: false, reason: 'invalid_share_step' };

    const agreementNonce = this.state.nextAgreementNonce;
    const validUntilMs = this.state.settlementDeadlineMs;
    const signerId = proposer === 'hirer' ? s.funderId : s.workerId;
    const proposerAuth = createSimulatedAgreementAuth({
      escrowId: s.escrowId,
      chainId: this.state.disputeChainId,
      disputeId: this.state.disputeId,
      workerShareBps: shareBps,
      agreementNonce,
      validUntilMs,
      party: proposer,
      signerId,
    });
    this.state.pendingSettlementProposal = {
      proposer,
      shareBps,
      agreementNonce,
      validUntilMs,
      proposerAuth,
    };
    return { ok: true };
  }

  /**
   * Slice 7.1 Important 2: Chat acceptance uses the EXACT same on-chain registration &
   * permissionless execution semantics as `registerMutualAgreement` + `executeRegisteredMutualAgreement`.
   */
  acceptMutualSettlement(acceptor: 'hirer' | 'worker'): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (
      this.state.status !== 'disputed_settlement_window' ||
      this.state.settlementDeadlineMs === null ||
      this.state.disputeId === null
    ) {
      return { ok: false, reason: 'not_in_settlement_window' };
    }
    if (now > this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'settlement_window_elapsed' };
    }
    const prop = this.state.pendingSettlementProposal;
    if (!prop) return { ok: false, reason: 'no_open_proposal' };
    if (prop.proposer === acceptor) return { ok: false, reason: 'cannot_self_accept' };

    const acceptorSignerId = acceptor === 'hirer' ? s.funderId : s.workerId;
    const acceptorAuth = createSimulatedAgreementAuth({
      escrowId: s.escrowId,
      chainId: this.state.disputeChainId,
      disputeId: this.state.disputeId,
      workerShareBps: prop.shareBps,
      agreementNonce: prop.agreementNonce,
      validUntilMs: prop.validUntilMs,
      party: acceptor,
      signerId: acceptorSignerId,
    });

    const regRes = this.registerMutualAgreement({
      escrowId: s.escrowId,
      chainId: this.state.disputeChainId,
      disputeId: this.state.disputeId,
      workerShareBps: prop.shareBps,
      agreementNonce: prop.agreementNonce,
      validUntilMs: prop.validUntilMs,
      funderId: s.funderId,
      workerId: s.workerId,
      hirerAuth: prop.proposer === 'hirer' ? prop.proposerAuth : acceptorAuth,
      workerAuth: prop.proposer === 'worker' ? prop.proposerAuth : acceptorAuth,
    });
    if (!regRes.ok) return regRes;
    return this.executeRegisteredMutualAgreement();
  }

  /**
   * O7 B2 [DESIGN PROPOSAL]: Registers a dual-authorized mutual agreement commitment on chain
   * through `T + 48h` inclusive (`settlementDeadlineMs`). Strictly higher `agreementNonce`
   * supersedes an unexecuted registration before `T + 48h` and updates local pending target cache.
   */
  registerMutualAgreement(input: MutualAgreementRegistrationInput): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.settlementDeadlineMs === null || this.state.agreementExecutionDeadlineMs === null) {
      return { ok: false, reason: 'not_disputed' };
    }
    if (isTerminalDisputeStatus(this.state.status)) {
      return { ok: false, reason: 'already_finalized' };
    }
    if (input.escrowId !== s.escrowId) {
      return { ok: false, reason: 'escrow_mismatch' };
    }
    if (input.funderId !== s.funderId || input.workerId !== s.workerId) {
      return { ok: false, reason: 'party_mismatch' };
    }
    if (!VALID_SHARES.has(input.workerShareBps)) {
      return { ok: false, reason: 'invalid_share_step' };
    }
    if (now > this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'agreement_registration_cutoff_passed' };
    }

    const reg = this.chain.registerAgreementOnChain({
      agreement: input,
      includedAtMs: now,
      settlementDeadlineMs: this.state.settlementDeadlineMs,
      executionDeadlineMs: this.state.agreementExecutionDeadlineMs,
    });
    if (!reg.ok || !reg.record) {
      return { ok: false, reason: reg.reason ?? 'agreement_registration_rejected' };
    }
    this.state.registeredAgreement = reg.record;
    this.state.nextAgreementNonce = Math.max(this.state.nextAgreementNonce, reg.record.agreementNonce + 1);
    // Keep pendingReceiptTarget consistent if a prior mutual_settlement tx is still in mempool!
    if (this.state.pendingReceiptTarget?.kind === 'mutual_settlement') {
      const updatedLedger = computeExpectedDisputeLedger(s, 'settled_by_agreement', reg.record.workerShareBps);
      this.state.pendingReceiptTarget = {
        ...this.state.pendingReceiptTarget,
        workerShareBps: reg.record.workerShareBps,
        expectedLedger: updatedLedger,
        agreementNonce: reg.record.agreementNonce,
      };
    }
    return { ok: true };
  }

  /**
   * O7 B2 [DESIGN PROPOSAL]: Permissionless `settleByAgreement()` execution of a timely
   * registered mutual agreement through `T + 50h` inclusive (`agreementExecutionDeadlineMs`).
   */
  executeRegisteredMutualAgreement(): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.agreementExecutionDeadlineMs === null || this.state.disputeDeadlineMs === null) {
      return { ok: false, reason: 'not_disputed' };
    }
    if (isTerminalDisputeStatus(this.state.status)) {
      return { ok: false, reason: 'already_finalized' };
    }
    const recon = this.reconcileSettlementInternal();
    if (recon.kind === 'finalized_from_chain' || isTerminalDisputeStatus(this.state.status)) {
      return { ok: false, reason: 'already_settled_on_chain', txId: this.state.verifiedReceiptTxId ?? undefined };
    }
    if (recon.kind !== 'verified_unresolved') {
      return recon.result;
    }

    const regRead = this.chain.readRegisteredAgreement(s.escrowId, now);
    if (regRead.readStatus === 'rpc_unavailable') {
      this.state.settlementObservation = 'uncertain_rpc';
      this.state.status = 'disputed_settlement_uncertain';
      return { ok: false, reason: `settlement_outcome_uncertain:${regRead.error}` };
    }
    if (regRead.readStatus === 'ambiguous') {
      this.state.settlementObservation = 'verification_failed';
      this.state.status = 'disputed_settlement_uncertain';
      return { ok: false, reason: regRead.reason };
    }
    if (regRead.readStatus !== 'found') {
      return { ok: false, reason: 'no_registered_agreement' };
    }
    const reg = regRead.record;
    this.state.registeredAgreement = reg;

    if (now > reg.executionDeadlineMs) {
      return { ok: false, reason: 'agreement_execution_grace_expired' };
    }
    const hasPendingAgreementTx = this.state.submittedSettlementTxs.some(
      (tx) => tx.kind === 'mutual_settlement' && (tx.reconcileStatus === 'pending' || tx.reconcileStatus === 'unknown_rpc'),
    );
    if (hasPendingAgreementTx) {
      return { ok: false, reason: 'agreement_tx_already_in_flight' };
    }

    const ledger = computeExpectedDisputeLedger(s, 'settled_by_agreement', reg.workerShareBps);
    const txId = this.submitCandidateSettlementTx({
      kind: 'mutual_settlement',
      targetStatus: 'settled_by_agreement',
      workerShareBps: reg.workerShareBps,
      expectedLedger: ledger,
      executionDeadlineMs: reg.executionDeadlineMs,
      agreementNonce: reg.agreementNonce,
      now,
    });
    return { ok: true, txId };
  }

  /**
   * O5 C (Slice 7.2 Finding 3): Explicit early completion waiver by hirer or worker against the
   * identical frozen `(evidenceRecordRevision, evidenceRecordDigest)` strictly inside the open,
   * reviewable intake period `(settlementDeadlineMs, ordinaryClosureMs)`.
   * A waiver may shorten time ONLY — never reopen closed, denied, pending-ruling, or terminal records,
   * and never extend existing deadlines via late or duplicate readiness.
   */
  authorizeEarlyCompletion(
    party: 'hirer' | 'worker',
    expectedRevision: number,
    expectedDigest?: string,
  ): ActionResult {
    const now = this.deps.clock.nowMs();
    if (this.state.settlementDeadlineMs === null || this.state.disputeDeadlineMs === null) {
      return { ok: false, reason: 'not_disputed' };
    }
    if (
      isTerminalDisputeStatus(this.state.status) ||
      this.state.adjudicationPhase === 'finalized' ||
      this.state.verifiedReceiptTxId !== null
    ) {
      return { ok: false, reason: 'case_already_closed' };
    }
    if (
      this.state.pendingReceiptTarget !== null &&
      this.state.pendingReceiptTarget.kind !== 'mutual_settlement'
    ) {
      return { ok: false, reason: 'ruling_already_established' };
    }
    const boundary = this.observeAuthoritativeBoundary(now);
    if (boundary.outcome === 'settled') {
      return { ok: false, reason: 'case_already_closed', txId: boundary.txId };
    }
    if (boundary.outcome === 'unknown') {
      return { ok: false, reason: 'settlement_outcome_uncertain' };
    }
    if (this.state.responseOpportunityDenied) {
      return { ok: false, reason: 'response_opportunity_denied_blocks_early_completion' };
    }
    const pendingAgreementDuringGrace =
      this.state.status === 'disputed_pending_receipt' &&
      this.state.pendingReceiptTarget?.kind === 'mutual_settlement' &&
      this.state.underlyingAdjudicationPhase !== 'mutual_settlement' &&
      this.state.underlyingAdjudicationPhase !== 'pre_dispute';
    const openReviewableState =
      this.state.status === 'disputed_panel_inviting' ||
      this.state.status === 'disputed_panel_voting' ||
      this.state.status === 'disputed_panel_replacement_pending' ||
      this.state.status === 'disputed_safe_review' ||
      pendingAgreementDuringGrace;
    if (!openReviewableState) {
      return { ok: false, reason: 'record_not_open_for_review' };
    }
    if (now <= this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'settlement_window_open' };
    }
    const ordinaryClosureMs =
      this.state.rebuttalDeadlineMs ?? this.state.evidenceDeadlineMs ?? this.state.disputeDeadlineMs;
    if (now >= ordinaryClosureMs) {
      return { ok: false, reason: 'record_already_closed' };
    }
    if (expectedRevision !== this.state.evidenceRecordRevision) {
      return { ok: false, reason: 'stale_evidence_record_revision' };
    }
    if (expectedDigest !== undefined && expectedDigest !== this.state.evidenceRecordDigest) {
      return { ok: false, reason: 'stale_evidence_record_digest' };
    }

    // Duplicate readiness on an already-authorized dual waiver is idempotent and NEVER extends closure!
    if (this.hasValidDualEarlyCompletionWaiver() && this.state.earlyCompletionAuthorizedAtMs !== null) {
      return { ok: true };
    }

    if (party === 'hirer') {
      this.state.earlyCompletionWaivers.hirerRevision = expectedRevision;
      this.state.earlyCompletionWaivers.hirerDigest = this.state.evidenceRecordDigest;
    } else {
      this.state.earlyCompletionWaivers.workerRevision = expectedRevision;
      this.state.earlyCompletionWaivers.workerDigest = this.state.evidenceRecordDigest;
    }

    // Slice 7.1 Important 4 & Slice 7.2 Finding 3: Early completion shortens deadlines ONLY!
    if (this.hasValidDualEarlyCompletionWaiver() && this.state.earlyCompletionAuthorizedAtMs === null) {
      this.state.earlyCompletionAuthorizedAtMs = now;
      this.recomputeActiveSeatDeadlinesFromClosure(true);
    }
    return { ok: true };
  }

  flagResponseOpportunityDenied(reason: string): ActionResult {
    if (this.state.disputedAtMs === null || isTerminalDisputeStatus(this.state.status)) {
      return { ok: false, reason: 'not_open_dispute' };
    }
    this.state.responseOpportunityDenied = true;
    this.state.responseDenialReason = reason;
    return { ok: true };
  }

  hasValidDualEarlyCompletionWaiver(): boolean {
    const rev = this.state.evidenceRecordRevision;
    const dig = this.state.evidenceRecordDigest;
    return (
      this.state.earlyCompletionWaivers.hirerRevision === rev &&
      this.state.earlyCompletionWaivers.hirerDigest === dig &&
      this.state.earlyCompletionWaivers.workerRevision === rev &&
      this.state.earlyCompletionWaivers.workerDigest === dig
    );
  }

  /**
   * Slice 7.2 Finding 1 (O7 & O5): Authoritatively queries the simulated chain for active mutual
   * agreement registration (never relying solely on local cache). Fails closed on RPC outage/ambiguity.
   */
  hasBlockingPendingAgreement(nowMs: number): boolean {
    const regRead = this.chain.readRegisteredAgreement(this.state.snapshot.escrowId, nowMs);
    if (regRead.readStatus === 'rpc_unavailable' || regRead.readStatus === 'ambiguous') {
      return true;
    }
    if (regRead.readStatus === 'none') {
      if (this.state.registeredAgreement && !this.state.registeredAgreement.executed) {
        this.state.registeredAgreement = null;
      }
      return false;
    }
    const reg = regRead.record;
    this.state.registeredAgreement = reg;
    this.state.nextAgreementNonce = Math.max(this.state.nextAgreementNonce, reg.agreementNonce + 1);
    if (reg.executed) return false;
    const graceCutoff = Math.min(
      this.state.disputeDeadlineMs ?? reg.executionDeadlineMs,
      this.state.agreementExecutionDeadlineMs ?? reg.executionDeadlineMs,
      reg.executionDeadlineMs,
    );
    return nowMs <= graceCutoff;
  }

  /**
   * Slice 7.3 Invariants 1 & 2: Single authoritative settlement observation boundary consulted
   * before any adjudication start, invitation, acceptance, seating, replacement, Safe review,
   * shortage transfer, or voting action.
   * - Reconciles a verified on-chain winner exactly once before any conflicting effect.
   * - Fails closed on RPC outage, ambiguity, or contradictory chain observations with ZERO new grants.
   * - Restores durable `adjudicationPhase` when RPC returns verified `unresolved_on_chain`.
   */
  private observeAuthoritativeBoundary(
    now: number,
  ):
    | { readonly outcome: 'verified_unresolved' }
    | { readonly outcome: 'settled'; readonly reason: 'case_already_closed'; readonly txId?: string }
    | { readonly outcome: 'unknown'; readonly reason: string } {
    if (
      isTerminalDisputeStatus(this.state.status) ||
      this.state.adjudicationPhase === 'finalized' ||
      this.state.verifiedReceiptTxId !== null
    ) {
      return {
        outcome: 'settled',
        reason: 'case_already_closed',
        txId: this.state.verifiedReceiptTxId ?? undefined,
      };
    }

    const chainSettlement = this.chain.readEscrowSettlementState(this.state.snapshot.escrowId, now);
    if (chainSettlement.readStatus === 'rpc_unavailable') {
      this.state.settlementObservation = 'uncertain_rpc';
      this.state.status = 'disputed_settlement_uncertain';
      this.deps.thread.freezeReviewerVisibility(now);
      return { outcome: 'unknown', reason: `settlement_outcome_uncertain:${chainSettlement.error}` };
    }
    if (chainSettlement.readStatus === 'settled_on_chain') {
      const recon = this.reconcileSettlementInternal();
      if (
        recon.kind === 'finalized_from_chain' ||
        recon.kind === 'already_finalized' ||
        isTerminalDisputeStatus(this.state.status)
      ) {
        return {
          outcome: 'settled',
          reason: 'case_already_closed',
          txId: this.state.verifiedReceiptTxId ?? undefined,
        };
      }
      this.deps.thread.freezeReviewerVisibility(now);
      return { outcome: 'unknown', reason: recon.result.reason ?? 'settlement_outcome_uncertain' };
    }

    // Chain reports `unresolved_on_chain`: verify registered agreement read is also unambiguous & unexecuted.
    const regRead = this.chain.readRegisteredAgreement(this.state.snapshot.escrowId, now);
    if (regRead.readStatus === 'rpc_unavailable') {
      this.state.settlementObservation = 'uncertain_rpc';
      this.state.status = 'disputed_settlement_uncertain';
      this.deps.thread.freezeReviewerVisibility(now);
      return { outcome: 'unknown', reason: `settlement_outcome_uncertain:${regRead.error}` };
    }
    if (regRead.readStatus === 'ambiguous') {
      this.state.settlementObservation = 'verification_failed';
      this.state.status = 'disputed_settlement_uncertain';
      this.deps.thread.freezeReviewerVisibility(now);
      return { outcome: 'unknown', reason: regRead.reason };
    }
    if (regRead.readStatus === 'found') {
      this.state.registeredAgreement = regRead.record;
      this.state.nextAgreementNonce = Math.max(this.state.nextAgreementNonce, regRead.record.agreementNonce + 1);
      if (regRead.record.executed) {
        const recon = this.reconcileSettlementInternal();
        if (isTerminalDisputeStatus(this.state.status)) {
          return {
            outcome: 'settled',
            reason: 'case_already_closed',
            txId: this.state.verifiedReceiptTxId ?? undefined,
          };
        }
        this.deps.thread.freezeReviewerVisibility(now);
        return { outcome: 'unknown', reason: recon.result.reason ?? 'settlement_outcome_uncertain' };
      }
    } else if (this.state.registeredAgreement && !this.state.registeredAgreement.executed) {
      this.state.registeredAgreement = null;
    }

    // If previously uncertain due to an earlier RPC outage, reconcile and restore durable phase cleanly.
    if (this.state.status === 'disputed_settlement_uncertain') {
      const recon = this.reconcileSettlementInternal();
      if (
        recon.kind === 'finalized_from_chain' ||
        recon.kind === 'already_finalized' ||
        isTerminalDisputeStatus(this.state.status)
      ) {
        return {
          outcome: 'settled',
          reason: 'case_already_closed',
          txId: this.state.verifiedReceiptTxId ?? undefined,
        };
      }
      if (recon.kind === 'rpc_uncertain' || recon.kind === 'verification_failed') {
        this.deps.thread.freezeReviewerVisibility(now);
        return { outcome: 'unknown', reason: recon.result.reason ?? 'settlement_outcome_uncertain' };
      }
    }

    // Slice 7.3.1 Finding 1: On fresh verified unresolved state, unfreeze reviewer visibility and
    // apply any withheld party evidence in trusted order BEFORE any adjudication step can proceed!
    this.flushWithheldEvidenceIfUnresolved(now);
    return { outcome: 'verified_unresolved' };
  }

  /**
   * Slice 7.3.1 Finding 2: Shared pre-commit finality gate invoked immediately AFTER external
   * lookups/callbacks (`directory.lookup`, `randomnessUnavailable`, `notificationFailure`) and
   * immediately BEFORE committing delivery, reserve consumption, seating, Safe review, or fallback.
   */
  private commitBoundaryOrAbort(
    now: number,
  ):
    | { readonly canCommit: true }
    | { readonly canCommit: false; readonly outcome: 'settled' | 'unknown'; readonly result: ActionResult } {
    const boundary = this.observeAuthoritativeBoundary(now);
    if (boundary.outcome === 'verified_unresolved') {
      return { canCommit: true };
    }
    return {
      canCommit: false,
      outcome: boundary.outcome,
      result: {
        ok: false,
        reason: boundary.reason,
        ...(boundary.outcome === 'settled' && boundary.txId ? { txId: boundary.txId } : {}),
      },
    };
  }

  private flushWithheldEvidenceIfUnresolved(now: number): void {
    if (isTerminalDisputeStatus(this.state.status) || this.state.verifiedReceiptTxId !== null) {
      return;
    }
    this.deps.thread.unfreezeReviewerVisibility(now);
    if (this.state.withheldPartySubmissions.length === 0) {
      return;
    }
    const ordered = [...this.state.withheldPartySubmissions].sort(
      (a, b) => a.receivedAtMs - b.receivedAtMs || a.intakeSeq - b.intakeSeq,
    );
    this.state.withheldPartySubmissions = [];
    for (const item of ordered) {
      this.publishVerifiedEvidence(item.input, item.phase, item.receivedAtMs);
    }
  }

  private publishVerifiedEvidence(
    input: EvidenceSubmissionInput,
    phase: 'evidence' | 'rebuttal',
    atMs: number,
  ): ActionResult {
    const res = this.deps.thread.submitEvidence(input, atMs);
    if (!res.accepted) {
      return { ok: false, reason: res.reason ?? 'evidence_rejected' };
    }

    // Slice 7.1 Important 3: Advance immutable case record revision & digest, void waivers AND provisional decisions!
    this.state.evidenceRecordRevision += 1;
    this.state.evidenceRecordDigest = keccak256(
      toBytes(
        JSON.stringify({
          prev: this.state.evidenceRecordDigest,
          rev: this.state.evidenceRecordRevision,
          party: input.party,
          ref: input.evidenceRef,
          summary: input.summary,
          phase,
        }),
      ),
    );
    this.state.earlyCompletionWaivers = {
      hirerRevision: null,
      hirerDigest: null,
      workerRevision: null,
      workerDigest: null,
    };
    this.state.earlyCompletionAuthorizedAtMs = null;

    // Invalidate prior provisional panel votes & Safe approvals on the old revision
    this.state.panelSeats = this.state.panelSeats.map((seat) =>
      seat.seatStatus === 'active'
        ? {
            ...seat,
            voteBps: null,
            voteRevision: null,
            voteRecordDigest: null,
            voteDeadlineMs: this.computeSeatVoteDeadlineMs(seat.seatGrantedAtMs),
          }
        : seat,
    );
    this.state.safeApprovals = [];
    return { ok: true };
  }

  private checkAuthoritativeAgreementBeforeAdjudication(
    now: number,
  ): { readonly blocked: boolean; readonly reason?: string } {
    const boundary = this.observeAuthoritativeBoundary(now);
    if (boundary.outcome === 'settled') {
      return { blocked: true, reason: 'case_already_closed' };
    }
    if (boundary.outcome === 'unknown') {
      return { blocked: true, reason: boundary.reason };
    }

    const reg = this.state.registeredAgreement;
    if (!reg || reg.executed) {
      return { blocked: false };
    }
    const graceCutoff = Math.min(
      this.state.disputeDeadlineMs!,
      this.state.agreementExecutionDeadlineMs ?? reg.executionDeadlineMs,
      reg.executionDeadlineMs,
    );
    if (now <= graceCutoff) {
      return { blocked: true, reason: 'pending_mutual_agreement_blocks_adjudication' };
    }
    return { blocked: false };
  }

  tickMinuteWatch(): ActionResult {
    const now = this.deps.clock.nowMs();
    if (this.state.disputedAtMs === null || this.state.disputeDeadlineMs === null) {
      return { ok: true };
    }
    if (isTerminalDisputeStatus(this.state.status)) {
      return { ok: true };
    }
    const boundary = this.observeAuthoritativeBoundary(now);
    if (boundary.outcome === 'settled') {
      return { ok: true, txId: boundary.txId };
    }
    if (boundary.outcome === 'unknown') {
      return { ok: false, reason: boundary.reason };
    }
    if (!this.state.watchFlaggedDispute) {
      this.state.watchFlaggedDispute = true;
      this.state.watchAlerts.push({ kind: 'dispute_flagged', atMs: now });
    }
    const escalationLeadMs = 24 * 3_600_000;
    if (!this.state.watchEscalated && now >= this.state.disputeDeadlineMs - escalationLeadMs && now <= this.state.disputeDeadlineMs) {
      this.state.watchEscalated = true;
      this.state.watchAlerts.push({ kind: 'deadline_escalation', atMs: now });
    }
    if (now > this.state.disputeDeadlineMs) {
      this.state.watchAlerts.push({ kind: 'timeout_ready', atMs: now });
    }
    if (
      this.state.status === 'disputed_panel_inviting' ||
      this.state.status === 'disputed_panel_replacement_pending'
    ) {
      this.reconcilePanelInvitations();
    } else if (this.state.status === 'disputed_panel_voting' && this.state.pendingReceiptTarget === null) {
      this.reconcileExpiredPanelVotes();
    }
    return { ok: true };
  }

  /**
   * Opens adjudication after the 48h mutual settlement window (including during the `(48h, 50h]`
   * agreement execution grace period!). Consults `observeAuthoritativeBoundary` BEFORE any Safe
   * announcement, panel draw, invitation, capacity hold, or fallback (Slice 7.3 Invariants 1 & 2).
   */
  beginAdjudication(): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (s.isCofferdamFunded) return { ok: false, reason: 'own_job_excluded' };
    if (this.state.settlementDeadlineMs === null || this.state.disputeDeadlineMs === null) {
      return { ok: false, reason: 'not_disputed' };
    }
    // Slice 7.3 Invariants 1 & 2: Settlement takes precedence over access; uncertainty grants no access!
    const boundary = this.observeAuthoritativeBoundary(now);
    if (boundary.outcome === 'settled') {
      return { ok: false, reason: boundary.reason, txId: boundary.txId };
    }
    if (boundary.outcome === 'unknown') {
      return { ok: false, reason: boundary.reason };
    }
    if (now <= this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'settlement_window_open' };
    }
    if (now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }

    const hasPendingAgreementTx =
      this.state.pendingReceiptTarget?.kind === 'mutual_settlement' &&
      this.state.status === 'disputed_pending_receipt';
    const canStartFromCurrent =
      this.state.status === 'disputed_settlement_window' ||
      this.state.status === 'disputed_seating_retry' ||
      (hasPendingAgreementTx &&
        (this.state.underlyingAdjudicationPhase === 'mutual_settlement' ||
          this.state.underlyingAdjudicationPhase === 'seating_retry'));
    if (!canStartFromCurrent) {
      return { ok: false, reason: 'adjudication_already_started_or_closed' };
    }

    const evidenceDeadlineMs = this.ensureEvidenceDeadline(now);

    if (s.resolverPhase === 'launch_safe_only') {
      const preCommit = this.observeAuthoritativeBoundary(now);
      if (preCommit.outcome !== 'verified_unresolved') {
        return { ok: false, reason: preCommit.reason, ...(preCommit.outcome === 'settled' ? { txId: preCommit.txId } : {}) };
      }
      this.state.authorityMode = 'safe_launch_locked';
      this.state.fallbackReason = 'launch_safe_only';
      this.state.underlyingAdjudicationPhase = 'safe_review';
      if (!hasPendingAgreementTx) {
        this.state.adjudicationPhase = 'safe_review';
        this.state.status = 'disputed_safe_review';
      }
      this.deps.thread.announceSafeReview(now, evidenceDeadlineMs, 'launch');
      return { ok: true };
    }

    const selection = selectDomesticPanel({
      directory: this.deps.directory,
      snapshot: s,
      excludedPersonIds: new Set(this.state.excludedPersonIds),
      nowMs: now,
      conductLedger: this.deps.conductLedger,
      capacityTracker: this.capacityTracker,
      rng: this.deps.rng,
      randomnessUnavailable: this.deps.randomnessUnavailable?.() ?? false,
      formationAttempts: this.state.seatingRetryCount + 1,
    });

    // Slice 7.3.1 Finding 2: Recheck finality after directory/randomness lookup before committing any effect!
    const postLookupGate = this.commitBoundaryOrAbort(this.deps.clock.nowMs());
    if (!postLookupGate.canCommit) {
      return postLookupGate.result;
    }

    if (selection.outcome === 'retryable_outage') {
      this.recordInfrastructureIncident(selection.reason, null, 1, now);
      this.state.seatingRetryCount += 1;
      this.state.underlyingAdjudicationPhase = 'seating_retry';
      if (!hasPendingAgreementTx) {
        this.state.adjudicationPhase = 'seating_retry';
        this.state.status = 'disputed_seating_retry';
      }
      return { ok: false, reason: `retryable_outage:${selection.reason}` };
    }

    this.resolveInfrastructureIncidentsForScope(
      { seatSlotIndex: null, generation: 1, excludeNotification: true },
      'panel_selection_lookup_succeeded',
      now,
    );

    if (selection.outcome === 'confirmed_shortage') {
      const shortageWithIncidents: ShortageRecord = {
        ...selection.shortageRecord,
        disputeOpenedAtMs: this.state.disputedAtMs,
        disputeDeadlineMs: this.state.disputeDeadlineMs,
        currentGeneration: this.state.currentPanelGeneration,
        infrastructureIncidents: [...this.state.infrastructureIncidents],
      };
      // Slice 7.1 Important 8 & Slice 7.3 Invariant 3: Independently verify ShortageRecord before any Safe fallback!
      const verified = verifyShortageRecord(shortageWithIncidents, s);
      if (!verified.valid) {
        this.state.seatingRetryCount += 1;
        this.state.underlyingAdjudicationPhase = 'seating_retry';
        if (!hasPendingAgreementTx) {
          this.state.adjudicationPhase = 'seating_retry';
          this.state.status = 'disputed_seating_retry';
        }
        return { ok: false, reason: `shortage_verification_failed:${verified.reason}` };
      }
      this.state.authorityMode = 'safe_fallback_locked';
      this.state.selectionRingExpandedTo = selection.expandedToRingIndex;
      this.state.shortageRecord = shortageWithIncidents;
      this.state.fallbackReason =
        selection.reason === 'insufficient_language_matches'
          ? 'confirmed_language_shortage'
          : 'confirmed_domestic_shortage';
      this.state.underlyingAdjudicationPhase = 'safe_review';
      if (!hasPendingAgreementTx) {
        this.state.adjudicationPhase = 'safe_review';
        this.state.status = 'disputed_safe_review';
      }
      this.deps.thread.announceSafeReview(now, evidenceDeadlineMs, 'shortage_fallback');
      return { ok: true };
    }

    // Check notification delivery health, then immediately recheck finality BEFORE recording outage or delivering!
    const notifFailed = this.deps.notificationFailure?.() === true;
    const postNotifGate = this.commitBoundaryOrAbort(this.deps.clock.nowMs());
    if (!postNotifGate.canCommit) {
      return postNotifGate.result;
    }
    if (notifFailed) {
      this.recordInfrastructureIncident('notification_failure', null, 1, now);
      this.state.seatingRetryCount += 1;
      this.state.underlyingAdjudicationPhase = 'seating_retry';
      if (!hasPendingAgreementTx) {
        this.state.adjudicationPhase = 'seating_retry';
        this.state.status = 'disputed_seating_retry';
      }
      return { ok: false, reason: 'retryable_outage:notification_failure' };
    }

    const formationStartedAtMs = this.state.formationStartedAtMs ?? now;
    const formationDeadlineMs =
      this.state.formationDeadlineMs ??
      Math.min(this.state.disputeDeadlineMs, formationStartedAtMs + PANEL_TIMING_MS.MAX_FORMATION_WINDOW_MS);
    const preview = buildInvitePreview(s, this.state.disputeDeadlineMs);

    this.state.currentPanelGeneration = 1;
    this.state.slotGenerationBySeat = [1, 1, 1];
    this.state.formationStartedAtMs = formationStartedAtMs;
    this.state.formationDeadlineMs = formationDeadlineMs;
    this.state.formationStageCounts = [...selection.stageAggregateCounts];
    this.state.selectionRingExpandedTo = selection.expandedToRingIndex;
    this.state.specialistSeated = selection.specialistSeated;
    this.state.specialistUnavailableDisclosed = selection.specialistUnavailableDisclosed;
    this.state.panelReserveIds = selection.reserves.map((r) => r.candidateId);
    this.state.reserveQueue = [...selection.reserves, ...selection.remainingEligiblePool];
    this.state.activeInvitations = [];

    let firstPrimaryInviteId = '';
    for (let slot = 0; slot < REQUIRED_PANEL_SIZE; slot += 1) {
      const candidate = selection.selected[slot]!;
      const issued = this.issueInvitation({
        seatSlotIndex: slot,
        candidate,
        role: 'primary',
        preview,
        now,
        formationDeadlineMs,
      });
      if (!firstPrimaryInviteId) firstPrimaryInviteId = issued.inviteId;
    }
    this.resolveInfrastructureIncidentsForScope(
      { seatSlotIndex: null, generation: 1, notificationOnly: true },
      `primary_invitations_delivered:${firstPrimaryInviteId}`,
      now,
    );

    this.state.authorityMode = 'panel_active';
    this.state.underlyingAdjudicationPhase = 'panel_inviting';
    if (!hasPendingAgreementTx) {
      this.state.adjudicationPhase = 'panel_inviting';
      this.state.status = 'disputed_panel_inviting';
    }
    return { ok: true };
  }

  /**
   * Slice 7.3.1 Finding 3: Unified pre-boundary trusted intake for both `recordInvitationResponse`
   * and direct `acceptPanelInvitation`/`declinePanelInvitation`. Binds response to invitation,
   * candidate, case, and generation; persists timely receipt BEFORE RPC adjudication checks
   * without granting any seat or capacity.
   */
  private captureTrustedInvitationResponse(
    now: number,
    input: {
      readonly inviteId?: string;
      readonly candidateId: string;
      readonly kind: 'accept' | 'decline';
      readonly impartialityDeclared?: boolean;
    },
    mode: 'explicit_record' | 'direct_call',
  ): {
    readonly ok: boolean;
    readonly reason?: string;
    readonly queuedInviteId?: string;
    readonly deferToEngine?: boolean;
  } {
    if (
      isTerminalDisputeStatus(this.state.status) ||
      this.state.adjudicationPhase === 'finalized' ||
      this.state.verifiedReceiptTxId !== null
    ) {
      return { ok: false, reason: 'case_already_closed' };
    }
    if (this.state.disputeDeadlineMs !== null && now > this.state.disputeDeadlineMs) {
      return mode === 'explicit_record'
        ? { ok: false, reason: 'dispute_window_expired' }
        : { ok: true, deferToEngine: true };
    }

    const invite =
      input.inviteId !== undefined
        ? this.state.activeInvitations.find((i) => i.inviteId === input.inviteId)
        : this.state.activeInvitations.find(
            (i) => i.candidateId === input.candidateId && i.response === 'pending',
          );

    if (!invite) {
      return mode === 'explicit_record'
        ? { ok: false, reason: 'no_pending_invitation_for_candidate' }
        : { ok: true, deferToEngine: true };
    }
    if (invite.candidateId !== input.candidateId) {
      return { ok: false, reason: 'invitation_candidate_mismatch' };
    }
    if (invite.deliveryStatus !== 'delivered') {
      return { ok: false, reason: 'invitation_not_delivered' };
    }
    if (invite.response !== 'pending') {
      return mode === 'explicit_record'
        ? { ok: false, reason: 'invitation_already_resolved' }
        : { ok: true, deferToEngine: true };
    }
    if (invite.role === 'replacement') {
      if (this.state.underlyingAdjudicationPhase !== 'panel_replacement_pending') {
        return { ok: false, reason: 'not_in_replacement_phase' };
      }
      const expectedGen = Math.max(2, this.state.slotGenerationBySeat[invite.seatSlotIndex] ?? 2);
      if (invite.generation !== expectedGen) {
        return { ok: false, reason: 'stale_invitation_generation' };
      }
    } else {
      if (this.state.underlyingAdjudicationPhase !== 'panel_inviting') {
        return { ok: false, reason: 'not_in_panel_inviting_phase' };
      }
      if (invite.generation !== 1) {
        return { ok: false, reason: 'stale_invitation_generation' };
      }
    }
    if (input.kind === 'accept' && input.impartialityDeclared !== true) {
      return { ok: false, reason: 'impartiality_declaration_required' };
    }

    const existing = this.state.pendingRecordedResponses.find((r) => r.inviteId === invite.inviteId);
    if (existing) {
      if (mode === 'explicit_record') {
        return { ok: false, reason: 'duplicate_invitation_response' };
      }
      if (existing.kind !== input.kind || existing.candidateId !== input.candidateId) {
        return { ok: false, reason: 'duplicate_invitation_response' };
      }
      return { ok: true, queuedInviteId: invite.inviteId };
    }

    // For direct calls strictly past expiry, do NOT enqueue as timely — let `stepInvitationEngine`
    // verify chain finality first and then expire canonically (preserving Invariant 2 & 4!).
    if (mode === 'direct_call' && now > invite.expiresAtMs) {
      return { ok: true, deferToEngine: true };
    }

    // For direct non-outage accept past formationDeadlineMs, let engine verify boundary & expire.
    const hasOutageRecovery =
      this.state.unremediatedOutageSlots.length > 0 ||
      this.state.openInfrastructureIncidentIds.length > 0 ||
      this.state.hadDirectoryOrRandomnessOutageInCycle ||
      this.state.invitationHistory.some((h) => h.deliveryStatus !== 'delivered');
    if (
      mode === 'direct_call' &&
      input.kind === 'accept' &&
      invite.role !== 'replacement' &&
      !hasOutageRecovery &&
      this.state.formationDeadlineMs !== null &&
      now > this.state.formationDeadlineMs
    ) {
      return { ok: true, deferToEngine: true };
    }

    this.state.trustedEventSeq += 1;
    this.state.pendingRecordedResponses.push({
      eventSeq: this.state.trustedEventSeq,
      escrowId: this.state.snapshot.escrowId,
      generation: invite.generation,
      inviteId: invite.inviteId,
      candidateId: invite.candidateId,
      kind: input.kind,
      ...(input.impartialityDeclared !== undefined ? { impartialityDeclared: input.impartialityDeclared } : {}),
      receivedAtMs: now,
    });
    if (invite.recordedResponseAtMs === undefined || invite.recordedResponseAtMs === null) {
      invite.recordedResponseAtMs = now;
      this.syncInviteHistory(invite);
    }
    return { ok: true, queuedInviteId: invite.inviteId };
  }

  /**
   * Slice 7.3 / 7.3.1 Invariant 4 & Finding 3: Host intake recording a candidate's response at
   * trusted `clock.nowMs()` with monotonic `trustedEventSeq` (never caller-supplied backdating).
   * Acknowledgement of receipt grants NO seat or capacity.
   */
  recordInvitationResponse(input: {
    readonly inviteId: string;
    readonly candidateId: string;
    readonly kind: 'accept' | 'decline';
    readonly impartialityDeclared?: boolean;
  }): ActionResult {
    const now = this.deps.clock.nowMs();
    const captured = this.captureTrustedInvitationResponse(now, input, 'explicit_record');
    return captured.ok ? { ok: true } : { ok: false, reason: captured.reason };
  }

  /**
   * Slice 7.1 Important 8 & Slice 7.3.1 Finding 3: Explicit invitation acceptance routed through
   * unified durable trusted intake + transactional invitation engine.
   */
  acceptPanelInvitation(input: {
    readonly candidateId: string;
    readonly impartialityDeclared: boolean;
    readonly inviteId?: string;
  }): ActionResult {
    const now = this.deps.clock.nowMs();
    const captured = this.captureTrustedInvitationResponse(
      now,
      {
        inviteId: input.inviteId,
        candidateId: input.candidateId,
        kind: 'accept',
        impartialityDeclared: input.impartialityDeclared,
      },
      'direct_call',
    );
    if (!captured.ok) {
      return { ok: false, reason: captured.reason };
    }
    return this.stepInvitationEngine(
      now,
      captured.queuedInviteId !== undefined
        ? { kind: 'drain_target', inviteId: captured.queuedInviteId }
        : {
            kind: 'accept',
            candidateId: input.candidateId,
            impartialityDeclared: input.impartialityDeclared,
            inviteId: input.inviteId,
          },
    );
  }

  /**
   * Slice 7.1 Important 8 & Slice 7.3.1 Finding 3: Unpenalized timely decline routed through
   * unified durable trusted intake + transactional invitation engine.
   */
  declinePanelInvitation(candidateId: string, inviteId?: string): ActionResult {
    const now = this.deps.clock.nowMs();
    const captured = this.captureTrustedInvitationResponse(
      now,
      {
        inviteId,
        candidateId,
        kind: 'decline',
      },
      'direct_call',
    );
    if (!captured.ok) {
      return { ok: false, reason: captured.reason };
    }
    return this.stepInvitationEngine(
      now,
      captured.queuedInviteId !== undefined
        ? { kind: 'drain_target', inviteId: captured.queuedInviteId }
        : {
            kind: 'decline',
            candidateId,
            inviteId,
          },
    );
  }

  /**
   * Slice 7.1 Important 8, Slice 7.2 Finding 2/4 & Slice 7.3.1 Findings 2–3:
   * Transactionally drains recorded timely responses, expires overdue invitations in canonical
   * order, retries promotion with delivery-boundary finality checks, and verifies shortage proof.
   */
  reconcilePanelInvitations(): ActionResult {
    const now = this.deps.clock.nowMs();
    return this.stepInvitationEngine(now);
  }

  /**
   * Slice 7.3 / 7.3.1 Unified Transactional Invitation Transition Engine.
   * - Peeks head of `pendingRecordedResponses` and acknowledges ONLY after committed outcome.
   * - Stops the entire sweep immediately on `'unknown'` or `'settled'` boundary recheck without
   *   expiring invites, penalizing responders, or promoting reserves while uncertain.
   */
  private stepInvitationEngine(
    now: number,
    directEvent?:
      | { readonly kind: 'drain_target'; readonly inviteId: string }
      | { readonly kind: 'accept'; readonly candidateId: string; readonly impartialityDeclared: boolean; readonly inviteId?: string }
      | { readonly kind: 'decline'; readonly candidateId: string; readonly inviteId?: string },
  ): ActionResult {
    if (
      this.state.disputeDeadlineMs === null ||
      isTerminalDisputeStatus(this.state.status) ||
      this.state.adjudicationPhase === 'finalized' ||
      this.state.verifiedReceiptTxId !== null
    ) {
      return { ok: false, reason: 'case_already_closed' };
    }
    const liveGuard = this.guardLivePanelInvitationPhase(now);
    if (!liveGuard.ok) return liveGuard;
    if (now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }

    let drainTargetResult: ActionResult | undefined;

    // Step 0: Transactionally drain host-recorded responses in `(receivedAtMs, eventSeq)` trusted order.
    if (this.state.pendingRecordedResponses.length > 0) {
      this.state.pendingRecordedResponses.sort(
        (a, b) => a.receivedAtMs - b.receivedAtMs || a.eventSeq - b.eventSeq,
      );
      while (this.state.pendingRecordedResponses.length > 0) {
        const ev = this.state.pendingRecordedResponses[0]!;
        if (
          this.state.underlyingAdjudicationPhase !== 'panel_inviting' &&
          this.state.underlyingAdjudicationPhase !== 'panel_replacement_pending'
        ) {
          this.state.pendingRecordedResponses.shift();
          continue;
        }
        const evInvite = this.state.activeInvitations.find((i) => i.inviteId === ev.inviteId);
        if (!evInvite || evInvite.response !== 'pending' || evInvite.candidateId !== ev.candidateId) {
          this.state.pendingRecordedResponses.shift();
          continue;
        }

        // Apply `ev` — `applyTimelyAcceptance` / `applyTimelyDecline` re-verify `commitBoundaryOrAbort`
        // BEFORE mutating state; if uncertain/settled, STOP immediately keeping `ev` in queue!
        const evRes =
          ev.kind === 'accept'
            ? this.applyTimelyAcceptance(evInvite, ev.impartialityDeclared === true, ev.receivedAtMs)
            : this.applyTimelyDecline(evInvite, ev.receivedAtMs);

        if (evRes.abortedByBoundary === 'unknown') {
          // If pre-mutation abort (`evInvite.response` still `'pending'`), keep `ev` at head of queue!
          // If post-decline promotion abort (`evInvite.response` already `'declined'`), acknowledge `ev`.
          if (evInvite.response !== 'pending') {
            this.state.pendingRecordedResponses.shift();
          }
          return evRes.result;
        }
        if (evRes.abortedByBoundary === 'settled') {
          return evRes.result;
        }

        // Committed outcome -> acknowledge `ev` by shifting it from the queue!
        this.state.pendingRecordedResponses.shift();
        // Expire any invites strictly overdue BEFORE `ev.receivedAtMs` (only after boundary verified!).
        this.expireOverdueInvitationsCanonical(ev.receivedAtMs);

        if (directEvent?.kind === 'drain_target' && directEvent.inviteId === ev.inviteId) {
          drainTargetResult = evRes.result;
        }
      }
    }

    if (directEvent?.kind === 'drain_target') {
      return drainTargetResult ?? { ok: true };
    }

    // If draining queued responses already completed panel seating or replacement, stop cleanly.
    if (
      this.state.underlyingAdjudicationPhase !== 'panel_inviting' &&
      this.state.underlyingAdjudicationPhase !== 'panel_replacement_pending'
    ) {
      return directEvent ? { ok: false, reason: 'not_in_invitation_phase' } : { ok: true };
    }

    // Step A: Canonical overdue expiry sweep (`now > expiresAtMs`, inclusive through `expiresAtMs`)
    // AFTER confirming authoritative boundary (never penalize during uncertainty!).
    const preExpireGate = this.commitBoundaryOrAbort(now);
    if (!preExpireGate.canCommit) {
      return preExpireGate.result;
    }
    const expiredIdsNow = this.expireOverdueInvitationsCanonical(now);

    // Step B: If this is a direct accept or decline that was deferred (e.g. overdue or already resolved),
    // evaluate it against current live invites.
    if (directEvent) {
      const matchingInvite =
        directEvent.inviteId !== undefined
          ? this.state.activeInvitations.find((i) => i.inviteId === directEvent.inviteId)
          : this.state.activeInvitations.find(
              (i) => i.candidateId === directEvent.candidateId && i.response === 'pending',
            ) ??
            this.state.activeInvitations.find(
              (i) => i.candidateId === directEvent.candidateId && expiredIdsNow.has(i.inviteId),
            );

      if (matchingInvite && matchingInvite.candidateId !== directEvent.candidateId) {
        return { ok: false, reason: 'invitation_candidate_mismatch' };
      }

      if (!matchingInvite || matchingInvite.response !== 'pending') {
        const wasJustExpired =
          matchingInvite !== undefined &&
          matchingInvite.response === 'expired_ignored' &&
          expiredIdsNow.has(matchingInvite.inviteId);
        if (wasJustExpired) {
          // Run identical vacant-slot promotion & shortage check as `reconcilePanelInvitations()`!
          const promoRes = this.reconcileVacantSlotsAndFallback(now);
          if (promoRes.abortedByBoundary) {
            return promoRes.result;
          }
          return { ok: false, reason: 'invitation_expired' };
        }
        return { ok: false, reason: 'no_pending_invitation_for_candidate' };
      }

      if (matchingInvite.role === 'replacement') {
        if (this.state.underlyingAdjudicationPhase !== 'panel_replacement_pending') {
          return { ok: false, reason: 'not_in_replacement_phase' };
        }
      } else if (this.state.underlyingAdjudicationPhase !== 'panel_inviting') {
        return { ok: false, reason: 'not_in_panel_inviting_phase' };
      }

      if (directEvent.kind === 'accept') {
        if (!directEvent.impartialityDeclared) {
          return { ok: false, reason: 'impartiality_declaration_required' };
        }
        const hasOutageRecovery =
          this.state.unremediatedOutageSlots.length > 0 ||
          this.state.openInfrastructureIncidentIds.length > 0 ||
          this.state.hadDirectoryOrRandomnessOutageInCycle ||
          this.state.invitationHistory.some((h) => h.deliveryStatus !== 'delivered');
        if (
          matchingInvite.role !== 'replacement' &&
          !hasOutageRecovery &&
          this.state.formationDeadlineMs !== null &&
          now > this.state.formationDeadlineMs
        ) {
          const promoRes = this.reconcileVacantSlotsAndFallback(now);
          if (promoRes.abortedByBoundary) {
            return promoRes.result;
          }
          return { ok: false, reason: 'formation_window_expired' };
        }
        return this.applyTimelyAcceptance(matchingInvite, true, now).result;
      }

      return this.applyTimelyDecline(matchingInvite, now).result;
    }

    // Step C (reconcilePanelInvitations): Promote vacant slots and evaluate verified shortage fallback.
    return this.reconcileVacantSlotsAndFallback(now).result;
  }

  private expireOverdueInvitationsCanonical(now: number): Set<string> {
    const expiredIds = new Set<string>();
    const overdue = this.state.activeInvitations
      .filter((inv) => inv.response === 'pending' && inv.deliveryStatus === 'delivered' && now > inv.expiresAtMs)
      .sort(
        (a, b) =>
          a.expiresAtMs - b.expiresAtMs ||
          a.seatSlotIndex - b.seatSlotIndex ||
          a.attemptOrder - b.attemptOrder,
      );
    for (const invite of overdue) {
      // Slice 7.3.1 Finding 3/4: Never expire an invitation that has an unprocessed timely recorded response!
      const hasTimelyQueued = this.state.pendingRecordedResponses.some(
        (r) => r.inviteId === invite.inviteId && r.receivedAtMs <= invite.expiresAtMs,
      );
      if (hasTimelyQueued) continue;

      invite.response = 'expired_ignored';
      invite.respondedAtMs = now;
      this.syncInviteHistory(invite);
      expiredIds.add(invite.inviteId);

      const penaltyKey = `${invite.personId}:${invite.inviteId}`;
      if (!this.state.appliedPenaltyKeys.includes(penaltyKey)) {
        this.state.appliedPenaltyKeys.push(penaltyKey);
        this.capacityTracker.disableAvailabilityForIgnoredInvite(invite.personId, invite.inviteId);
        if (!this.state.disabledAvailabilityPersonIds.includes(invite.personId)) {
          this.state.disabledAvailabilityPersonIds.push(invite.personId);
        }
      }
      if (!this.state.excludedPersonIds.includes(invite.personId)) {
        this.state.excludedPersonIds.push(invite.personId);
      }
    }
    return expiredIds;
  }

  private applyTimelyAcceptance(
    invite: SeatInvitationRecord,
    impartialityDeclared: boolean,
    atMs: number,
  ): { readonly result: ActionResult; readonly abortedByBoundary?: 'settled' | 'unknown' } {
    if (!impartialityDeclared) {
      return { result: { ok: false, reason: 'impartiality_declaration_required' } };
    }
    if (atMs > invite.expiresAtMs) {
      return { result: { ok: false, reason: 'invitation_expired' } };
    }
    // Re-check authoritative boundary right before capacity acquisition & seat grants (Finding 2 & 3).
    const preCommit = this.commitBoundaryOrAbort(this.deps.clock.nowMs());
    if (!preCommit.canCommit) {
      return { result: preCommit.result, abortedByBoundary: preCommit.outcome };
    }

    // O4.7 C: Max 1 active accepted case per human
    if (!this.capacityTracker.acquireSeat(invite.personId, this.state.snapshot.escrowId)) {
      invite.response = 'declined';
      invite.respondedAtMs = atMs;
      this.syncInviteHistory(invite);
      const promo = this.promoteNextCandidateForSlot(
        invite.seatSlotIndex,
        invite.role === 'replacement' ? 'replacement' : 'reserve',
        this.deps.clock.nowMs(),
      );
      if (promo.abortedByBoundary) {
        return {
          result: { ok: false, reason: promo.reason, ...(promo.txId ? { txId: promo.txId } : {}) },
          abortedByBoundary: promo.abortedByBoundary,
        };
      }
      return { result: { ok: false, reason: 'candidate_already_on_active_case' } };
    }

    invite.response = 'accepted';
    invite.respondedAtMs = atMs;
    this.syncInviteHistory(invite);

    const now = this.deps.clock.nowMs();
    if (invite.role === 'replacement') {
      const idx = invite.seatSlotIndex;
      const seat = this.state.panelSeats[idx];
      if (!seat || seat.seatStatus !== 'replacement_pending') {
        this.capacityTracker.releaseSeat(invite.personId, this.state.snapshot.escrowId);
        return { result: { ok: false, reason: 'seat_not_pending_replacement' } };
      }
      this.deps.thread.registerForbiddenIdentifiers([
        invite.candidate.privateHandle,
        invite.candidate.privateInboxId,
        invite.candidate.privateAddress,
      ]);
      const newToken = this.deps.thread.grantReplacementSeat(seat.seatLabel, now);
      const repVoteDeadlineMs = this.computeSeatVoteDeadlineMs(now);
      this.state.panelSeats[idx] = {
        seatLabel: seat.seatLabel,
        seatStatus: 'active',
        candidateId: invite.candidateId,
        personId: invite.personId,
        caseViewToken: newToken.caseViewToken,
        seatGrantedAtMs: now,
        voteBps: null,
        voteRevision: null,
        voteRecordDigest: null,
        voteDeadlineMs: repVoteDeadlineMs,
      };
      this.state.activeInvitations = this.state.activeInvitations.filter((i) => i.inviteId !== invite.inviteId);
      const stillVacant = this.state.panelSeats.some((s) => s.seatStatus !== 'active');
      if (!stillVacant) {
        this.state.underlyingAdjudicationPhase = 'panel_voting';
        if (this.state.pendingReceiptTarget === null) {
          this.state.adjudicationPhase = 'panel_voting';
          this.state.status = 'disputed_panel_voting';
        }
      }
      return { result: { ok: true, replacementOutcome: 'replaced' } };
    }

    // Initial panel formation: once 3 distinct acceptances exist, seat the anonymous panel!
    const accepted = this.state.activeInvitations.filter((i) => i.response === 'accepted');
    if (accepted.length < REQUIRED_PANEL_SIZE) {
      return { result: { ok: true } };
    }

    const orderedAccepted = [...accepted].sort((a, b) => a.seatSlotIndex - b.seatSlotIndex).slice(0, 3);
    const evidenceDeadlineMs = this.ensureEvidenceDeadline(now);
    this.deps.thread.registerForbiddenIdentifiers(
      orderedAccepted.flatMap((a) => [
        a.candidate.privateHandle,
        a.candidate.privateInboxId,
        a.candidate.privateAddress,
      ]),
    );
    const tokens = this.deps.thread.seatAnonymousPanel(now, evidenceDeadlineMs);
    const seatVoteDeadlineMs = this.computeSeatVoteDeadlineMs(now);
    this.state.seatedAtMs = now;
    this.state.panelSeats = orderedAccepted.map((acc, idx) => ({
      seatLabel: tokens[idx]!.seatLabel,
      seatStatus: 'active',
      candidateId: acc.candidateId,
      personId: acc.personId,
      caseViewToken: tokens[idx]!.caseViewToken,
      seatGrantedAtMs: now,
      voteBps: null,
      voteRevision: null,
      voteRecordDigest: null,
      voteDeadlineMs: seatVoteDeadlineMs,
    }));
    this.state.activeInvitations = [];
    this.state.underlyingAdjudicationPhase = 'panel_voting';
    if (this.state.pendingReceiptTarget === null) {
      this.state.adjudicationPhase = 'panel_voting';
      this.state.status = 'disputed_panel_voting';
    }
    return { result: { ok: true } };
  }

  private applyTimelyDecline(
    invite: SeatInvitationRecord,
    atMs: number,
  ): { readonly result: ActionResult; readonly abortedByBoundary?: 'settled' | 'unknown' } {
    if (atMs > invite.expiresAtMs) {
      return { result: { ok: false, reason: 'invitation_expired' } };
    }
    const preCommit = this.commitBoundaryOrAbort(this.deps.clock.nowMs());
    if (!preCommit.canCommit) {
      return { result: preCommit.result, abortedByBoundary: preCommit.outcome };
    }

    invite.response = 'declined';
    invite.respondedAtMs = atMs;
    this.syncInviteHistory(invite);
    if (!this.state.excludedPersonIds.includes(invite.personId)) {
      this.state.excludedPersonIds.push(invite.personId);
    }
    this.deps.conductLedger?.recordReliabilityEvent({
      personId: invite.personId,
      kind: 'invite_decline',
      atMs,
    });
    const now = this.deps.clock.nowMs();
    const promoted = this.promoteNextCandidateForSlot(
      invite.seatSlotIndex,
      invite.role === 'replacement' ? 'replacement' : 'reserve',
      now,
    );
    if (promoted.abortedByBoundary) {
      return {
        result: { ok: false, reason: promoted.reason, ...(promoted.txId ? { txId: promoted.txId } : {}) },
        abortedByBoundary: promoted.abortedByBoundary,
      };
    }
    if (!promoted.ok && promoted.reason?.startsWith('retryable_outage:')) {
      return { result: { ok: true, reason: promoted.reason, replacementOutcome: 'retryable_outage' } };
    }
    if (!promoted.ok && promoted.reason === 'pool_exhausted') {
      const anyStillPending = this.state.activeInvitations.some((i) => i.response === 'pending');
      if (
        !anyStillPending &&
        this.state.unremediatedOutageSlots.length === 0 &&
        this.state.openInfrastructureIncidentIds.length === 0
      ) {
        return {
          result: this.tryShortageFallbackFromInvitations(
            invite.role === 'replacement' ? 'exhausted_eligible_replacements' : 'documented_2h_formation_unsuccessful',
            now,
            promoted.shortageRecord,
          ),
        };
      }
    }
    return { result: { ok: true } };
  }

  private reconcileVacantSlotsAndFallback(
    now: number,
  ): { readonly result: ActionResult; readonly abortedByBoundary?: 'settled' | 'unknown' } {
    const isReplacementFlow = this.state.underlyingAdjudicationPhase === 'panel_replacement_pending';
    let poolExhausted = false;
    let lastExhaustedShortage: ShortageRecord | undefined;

    // Collect ALL currently vacant slots in canonical slot order (0, 1, 2)
    const vacantSlots: number[] = [];
    if (isReplacementFlow) {
      for (let i = 0; i < this.state.panelSeats.length; i += 1) {
        if (this.state.panelSeats[i]!.seatStatus === 'replacement_pending') {
          const hasPending = this.state.activeInvitations.some(
            (inv) => inv.seatSlotIndex === i && inv.response === 'pending',
          );
          if (!hasPending) vacantSlots.push(i);
        }
      }
    } else {
      for (let slot = 0; slot < REQUIRED_PANEL_SIZE; slot += 1) {
        const hasAcceptedOrPending = this.state.activeInvitations.some(
          (inv) => inv.seatSlotIndex === slot && (inv.response === 'accepted' || inv.response === 'pending'),
        );
        if (!hasAcceptedOrPending) vacantSlots.push(slot);
      }
    }

    const healthyFormationPast2h =
      !isReplacementFlow &&
      this.state.formationDeadlineMs !== null &&
      now > this.state.formationDeadlineMs &&
      this.state.unremediatedOutageSlots.length === 0 &&
      this.state.openInfrastructureIncidentIds.length === 0 &&
      !this.state.hadDirectoryOrRandomnessOutageInCycle;

    // Retry promotion for vacant slots when healthy (or recovering from an outage!)
    if (!healthyFormationPast2h) {
      for (const slot of vacantSlots) {
        const promoted = this.promoteNextCandidateForSlot(slot, isReplacementFlow ? 'replacement' : 'reserve', now);
        if (promoted.abortedByBoundary) {
          return {
            result: { ok: false, reason: promoted.reason, ...(promoted.txId ? { txId: promoted.txId } : {}) },
            abortedByBoundary: promoted.abortedByBoundary,
          };
        }
        if (!promoted.ok) {
          if (promoted.reason?.startsWith('retryable_outage:')) {
            return { result: { ok: false, reason: promoted.reason, replacementOutcome: 'retryable_outage' } };
          }
          if (promoted.reason === 'pool_exhausted') {
            poolExhausted = true;
            lastExhaustedShortage = promoted.shortageRecord;
          }
        }
      }
    }

    const hasUnremediatedOutage =
      this.state.unremediatedOutageSlots.length > 0 ||
      this.state.openInfrastructureIncidentIds.length > 0 ||
      this.state.hadDirectoryOrRandomnessOutageInCycle;
    const anyActivePending = this.state.activeInvitations.some((i) => i.response === 'pending' && now <= i.expiresAtMs);

    // Healthy 2h formation expiry (never fires while an outage is unremediated or a delivered invite is pending!)
    if (
      !isReplacementFlow &&
      this.state.formationDeadlineMs !== null &&
      now > this.state.formationDeadlineMs &&
      !hasUnremediatedOutage &&
      !anyActivePending
    ) {
      return {
        result: this.tryShortageFallbackFromInvitations('documented_2h_formation_unsuccessful', now, lastExhaustedShortage),
      };
    }

    // Verified pool exhaustion with zero pending invites and zero unremediated outages
    if (poolExhausted && !anyActivePending && !hasUnremediatedOutage) {
      return {
        result: this.tryShortageFallbackFromInvitations(
          isReplacementFlow ? 'exhausted_eligible_replacements' : 'documented_2h_formation_unsuccessful',
          now,
          lastExhaustedShortage,
        ),
      };
    }

    return { result: { ok: true } };
  }

  /**
   * O5 C (Slice 7.1 Important 1 & 3):
   * - Permits evidence submission during `(T + 48h, T + 50h]` grace even if an agreement tx is pending.
   * - Any accepted evidence or rebuttal increments `evidenceRecordRevision`, updates `evidenceRecordDigest`,
   *   clears early-completion waivers, AND invalidates prior provisional panel votes & Safe approvals
   *   so two different evidence records can NEVER combine into one decision!
   */
  submitEvidence(input: EvidenceSubmissionInput): ActionResult {
    const now = this.deps.clock.nowMs();
    if (this.state.disputeDeadlineMs === null || now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }
    if (this.state.evidenceDeadlineMs === null) {
      return { ok: false, reason: 'evidence_intake_not_open' };
    }
    const phase = input.phase ?? 'evidence';
    if (phase === 'evidence') {
      if (this.state.settlementDeadlineMs !== null && now <= this.state.settlementDeadlineMs) {
        return { ok: false, reason: 'settlement_window_open' };
      }
      if (now > this.state.evidenceDeadlineMs) {
        return { ok: false, reason: 'evidence_deadline_passed' };
      }
    } else {
      if (now <= this.state.evidenceDeadlineMs) {
        return { ok: false, reason: 'rebuttal_window_not_open_yet' };
      }
      if (this.state.rebuttalDeadlineMs === null || now > this.state.rebuttalDeadlineMs) {
        return { ok: false, reason: 'rebuttal_deadline_passed' };
      }
      if (input.isNewSubstantiveExhibit) {
        return { ok: false, reason: 'rebuttal_no_new_substantive_exhibits' };
      }
    }

    // Slice 7.3.1 Finding 1: Always consult authoritative settlement boundary directly (never relying on a prior watch tick).
    const boundary = this.observeAuthoritativeBoundary(now);
    if (boundary.outcome === 'settled') {
      return { ok: false, reason: 'case_already_closed', txId: boundary.txId };
    }

    const pendingAgreementDuringGrace =
      this.state.status === 'disputed_pending_receipt' &&
      this.state.pendingReceiptTarget?.kind === 'mutual_settlement';
    const uncertainDuringEvidencePhase =
      this.state.status === 'disputed_settlement_uncertain' &&
      (this.state.pendingReceiptTarget === null || this.state.pendingReceiptTarget.kind === 'mutual_settlement') &&
      (this.state.underlyingAdjudicationPhase === 'panel_inviting' ||
        this.state.underlyingAdjudicationPhase === 'panel_voting' ||
        this.state.underlyingAdjudicationPhase === 'panel_replacement_pending' ||
        this.state.underlyingAdjudicationPhase === 'safe_review');
    const acceptingState =
      this.state.status === 'disputed_panel_inviting' ||
      this.state.status === 'disputed_panel_voting' ||
      this.state.status === 'disputed_panel_replacement_pending' ||
      this.state.status === 'disputed_safe_review' ||
      pendingAgreementDuringGrace ||
      uncertainDuringEvidencePhase;
    if (!acceptingState) {
      return { ok: false, reason: 'case_not_accepting_evidence' };
    }

    // Validate evidence format/sanitization synchronously even when settlement is unknown!
    const validCheck = this.deps.thread.validateEvidenceSubmission(input);
    if (!validCheck.valid) {
      return { ok: false, reason: validCheck.reason ?? 'evidence_rejected' };
    }

    if (boundary.outcome === 'unknown') {
      // Slice 7.3.1 Finding 1: Preserve timely party intake & trusted receipt WITHOUT disclosing to any reviewer!
      this.deps.thread.freezeReviewerVisibility(now);
      this.state.trustedEventSeq += 1;
      this.state.withheldPartySubmissions.push({
        intakeSeq: this.state.trustedEventSeq,
        receivedAtMs: now,
        phase,
        input,
      });
      this.deps.thread.recordWithheldIntakeEffect(input.evidenceRef, now);
      return { ok: true, reason: 'accepted_pending_settlement_reconciliation' };
    }

    return this.publishVerifiedEvidence(input, phase, now);
  }

  /**
   * O6 B: Immediately revokes departing seat access & voting authority, invalidates only that
   * seat's unfinalized vote, preserves unaffected seats' valid votes (on unchanged revision),
   * and initiates a 15m domestic replacement invitation (or verified shortage fallback).
   */
  recusePanelSeat(seatLabel: SeatLabel): ActionResult {
    const now = this.deps.clock.nowMs();
    if (this.state.pendingReceiptTarget !== null || isTerminalDisputeStatus(this.state.status)) {
      return { ok: false, reason: 'ruling_already_established' };
    }
    const inLivePanelStatus =
      this.state.status === 'disputed_panel_voting' ||
      this.state.status === 'disputed_panel_replacement_pending' ||
      (this.state.status === 'disputed_settlement_uncertain' &&
        (this.state.underlyingAdjudicationPhase === 'panel_voting' ||
          this.state.underlyingAdjudicationPhase === 'panel_replacement_pending'));
    if (!inLivePanelStatus || this.state.authorityMode !== 'panel_active') {
      return { ok: false, reason: 'panel_not_active' };
    }
    if (this.state.disputeDeadlineMs === null || now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }

    const idx = this.state.panelSeats.findIndex((s) => s.seatLabel === seatLabel);
    if (idx < 0) return { ok: false, reason: 'unknown_seat' };
    const leaving = this.state.panelSeats[idx]!;
    if (leaving.seatStatus !== 'active') {
      return { ok: false, reason: 'seat_already_vacant' };
    }

    if (!this.state.excludedPersonIds.includes(leaving.personId)) {
      this.state.excludedPersonIds.push(leaving.personId);
    }
    this.capacityTracker.releaseSeat(leaving.personId, this.state.snapshot.escrowId);
    this.deps.conductLedger?.recordReliabilityEvent({
      personId: leaving.personId,
      kind: 'good_faith_recusal',
      atMs: now,
    });
    this.deps.thread.revokeSeat(seatLabel, now);
    this.state.panelSeats[idx] = {
      seatLabel,
      seatStatus: 'replacement_pending',
      candidateId: null,
      personId: null,
      caseViewToken: null,
      seatGrantedAtMs: null,
      voteBps: null,
      voteRevision: null,
      voteRecordDigest: null,
      voteDeadlineMs: null,
    };
    // Slice 7.3.1 Finding 5: Increment ONLY the vacated seat's generation so unrelated recusals never orphan another slot!
    const nextSlotGen = Math.max(2, (this.state.slotGenerationBySeat[idx] ?? 1) + 1);
    this.state.slotGenerationBySeat[idx] = nextSlotGen;
    this.state.currentPanelGeneration = Math.max(this.state.currentPanelGeneration, nextSlotGen);
    this.state.adjudicationPhase = 'panel_replacement_pending';
    this.state.underlyingAdjudicationPhase = 'panel_replacement_pending';
    if (this.state.status !== 'disputed_settlement_uncertain') {
      this.state.status = 'disputed_panel_replacement_pending';
    }

    return this.attemptReplacementForVacantSeats(now);
  }

  /** Slice 7.1 Important 4 & Slice 7.3 Invariants 1–2: Detects expired seat deadlines and triggers bounded replacement. */
  reconcileExpiredPanelVotes(): ActionResult {
    const now = this.deps.clock.nowMs();
    const boundary = this.observeAuthoritativeBoundary(now);
    if (boundary.outcome === 'settled') {
      return { ok: true, txId: boundary.txId };
    }
    if (boundary.outcome === 'unknown') {
      return { ok: false, reason: boundary.reason };
    }
    if (
      this.state.pendingReceiptTarget !== null ||
      isTerminalDisputeStatus(this.state.status) ||
      this.state.authorityMode !== 'panel_active'
    ) {
      return { ok: true };
    }
    if (this.state.disputeDeadlineMs === null || now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }
    let anyVacated = false;
    for (let i = 0; i < this.state.panelSeats.length; i += 1) {
      const seat = this.state.panelSeats[i]!;
      if (seat.seatStatus === 'active' && seat.voteBps === null && now > seat.voteDeadlineMs) {
        if (!this.state.excludedPersonIds.includes(seat.personId)) {
          this.state.excludedPersonIds.push(seat.personId);
        }
        this.capacityTracker.releaseSeat(seat.personId, this.state.snapshot.escrowId);
        this.deps.conductLedger?.recordReliabilityEvent({
          personId: seat.personId,
          kind: 'missed_vote_deadline',
          atMs: now,
        });
        this.deps.thread.revokeSeat(seat.seatLabel, now);
        this.state.panelSeats[i] = {
          seatLabel: seat.seatLabel,
          seatStatus: 'replacement_pending',
          candidateId: null,
          personId: null,
          caseViewToken: null,
          seatGrantedAtMs: null,
          voteBps: null,
          voteRevision: null,
          voteRecordDigest: null,
          voteDeadlineMs: null,
        };
        const nextSlotGen = Math.max(2, (this.state.slotGenerationBySeat[i] ?? 1) + 1);
        this.state.slotGenerationBySeat[i] = nextSlotGen;
        this.state.currentPanelGeneration = Math.max(this.state.currentPanelGeneration, nextSlotGen);
        anyVacated = true;
      }
    }
    if (!anyVacated) return { ok: true };
    this.state.adjudicationPhase = 'panel_replacement_pending';
    this.state.underlyingAdjudicationPhase = 'panel_replacement_pending';
    this.state.status = 'disputed_panel_replacement_pending';
    return this.attemptReplacementForVacantSeats(now);
  }

  retryPanelReplacement(): ActionResult {
    const now = this.deps.clock.nowMs();
    const boundary = this.observeAuthoritativeBoundary(now);
    if (boundary.outcome === 'settled') {
      return { ok: false, reason: boundary.reason, txId: boundary.txId };
    }
    if (boundary.outcome === 'unknown') {
      return { ok: false, reason: boundary.reason };
    }
    if (
      this.state.status !== 'disputed_panel_replacement_pending' ||
      this.state.authorityMode !== 'panel_active'
    ) {
      return { ok: false, reason: 'no_replacement_pending' };
    }
    if (this.state.disputeDeadlineMs === null || now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }
    const res = this.attemptReplacementForVacantSeats(now);
    if (res.replacementOutcome === 'retryable_outage') {
      return { ok: false, reason: res.reason ?? 'retryable_outage', replacementOutcome: 'retryable_outage' };
    }
    return res;
  }

  /**
   * Slice 7.1 Important 3, 4, 5 & 8:
   * - Requires mandatory `VoteEligibilityProof` bound to exact `(evidenceRecordRevision, evidenceRecordDigest)`.
   * - Enforces `now <= seat.voteDeadlineMs` strictly (`<=` inclusive, `+1ms` rejected).
   * - Counts ONLY votes matching the current `(evidenceRecordRevision, evidenceRecordDigest)`.
   * - On immediate 2-of-3 establishment, opens the narrow O4.9 3rd-seat frozen-record compensation
   *   window right away (while receipt is pending!) so receipt latency never erases Seat 3's vote.
   */
  castPanelVote(input: {
    readonly caseViewToken: string;
    readonly shareBps: WorkerShareBps;
    readonly proof?: VoteEligibilityProof;
  }): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.pendingReceiptTarget !== null || isTerminalDisputeStatus(this.state.status)) {
      return { ok: false, reason: 'ruling_already_established' };
    }
    const agreementCheck = this.checkAuthoritativeAgreementBeforeAdjudication(now);
    if (agreementCheck.blocked) {
      return { ok: false, reason: agreementCheck.reason ?? 'pending_mutual_agreement_blocks_adjudication' };
    }
    if (this.state.status === 'disputed_panel_replacement_pending') {
      return { ok: false, reason: 'panel_replacement_pending' };
    }
    if (this.state.status !== 'disputed_panel_voting' || this.state.authorityMode !== 'panel_active') {
      return { ok: false, reason: 'panel_not_active' };
    }
    if (this.state.panelSeats.length !== 3 || this.state.panelSeats.some((seat) => seat.seatStatus !== 'active')) {
      return { ok: false, reason: 'panel_not_fully_seated' };
    }
    if (this.state.settlementDeadlineMs !== null && now <= this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'settlement_window_open' };
    }
    if (this.state.disputeDeadlineMs === null || now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }
    if (this.state.responseOpportunityDenied) {
      return { ok: false, reason: 'response_opportunity_denied_blocks_adjudication' };
    }
    if (
      this.state.rebuttalDeadlineMs !== null &&
      now <= this.state.rebuttalDeadlineMs &&
      !this.hasValidDualEarlyCompletionWaiver()
    ) {
      return { ok: false, reason: 'rebuttal_window_still_open' };
    }
    if (!VALID_SHARES.has(input.shareBps)) return { ok: false, reason: 'invalid_share_step' };

    const idx = this.state.panelSeats.findIndex(
      (seat) => seat.seatStatus === 'active' && seat.caseViewToken === input.caseViewToken,
    );
    if (idx < 0) return { ok: false, reason: 'invalid_or_revoked_seat_token' };
    const seat = this.state.panelSeats[idx]!;
    if (seat.seatStatus !== 'active') return { ok: false, reason: 'invalid_or_revoked_seat_token' };

    // Slice 7.1 Important 4: Strictly enforce per-seat voteDeadlineMs!
    if (now > seat.voteDeadlineMs) {
      return { ok: false, reason: 'seat_vote_deadline_expired' };
    }

    // Slice 7.1 Important 3 & 8: Mandatory simulated VoteEligibilityProof bound to current revision & digest
    const expectedProof = createSimulatedVoteProof(
      s.escrowId,
      seat.seatLabel,
      seat.caseViewToken,
      this.state.evidenceRecordRevision,
      this.state.evidenceRecordDigest,
    );
    if (!input.proof || !input.proof.simulatedProofValid) {
      return { ok: false, reason: 'missing_or_invalid_vote_proof' };
    }
    if (
      input.proof.recordRevision !== this.state.evidenceRecordRevision ||
      input.proof.recordDigest !== this.state.evidenceRecordDigest
    ) {
      return { ok: false, reason: 'stale_evidence_record_revision' };
    }
    if (
      input.proof.escrowId !== expectedProof.escrowId ||
      input.proof.seatLabel !== expectedProof.seatLabel ||
      input.proof.commitmentHash !== expectedProof.commitmentHash
    ) {
      return { ok: false, reason: 'missing_or_invalid_vote_proof' };
    }

    if (
      seat.voteBps !== null &&
      seat.voteRevision === this.state.evidenceRecordRevision &&
      seat.voteRecordDigest === this.state.evidenceRecordDigest
    ) {
      return seat.voteBps === input.shareBps ? { ok: true } : { ok: false, reason: 'vote_already_cast' };
    }

    this.state.panelSeats[idx] = {
      ...seat,
      voteBps: input.shareBps,
      voteRevision: this.state.evidenceRecordRevision,
      voteRecordDigest: this.state.evidenceRecordDigest,
    };

    // Defense-in-depth (Important 3): Count ONLY votes bound to the current immutable record revision & digest
    const castVotes = this.state.panelSeats
      .filter(
        (entry): entry is Extract<PanelSeatRecord, { seatStatus: 'active' }> =>
          entry.seatStatus === 'active' &&
          entry.voteBps !== null &&
          entry.voteRevision === this.state.evidenceRecordRevision &&
          entry.voteRecordDigest === this.state.evidenceRecordDigest,
      )
      .map((entry) => entry.voteBps!);

    const evaluation = evaluatePanelVotes(castVotes);
    if (evaluation.status === 'incomplete') {
      return { ok: true };
    }

    this.state.panelDecisionKind = evaluation.kind;
    const ledger = computeExpectedDisputeLedger(s, 'resolved_panel', evaluation.decidedShareBps);

    // Slice 7.1 Important 5: Open O4.9 3rd-seat frozen-record compensation-only window IMMEDIATELY on establishment!
    const totalDepositHeld = ledger.panelFeeCredit;
    const perSeatAllocation = totalDepositHeld / 3n;
    const roundingDust = totalDepositHeld - 3n * perSeatAllocation;
    const activeSeats = this.state.panelSeats.filter(
      (entry): entry is Extract<PanelSeatRecord, { seatStatus: 'active' }> => entry.seatStatus === 'active',
    );
    const earnedSeatLabels = activeSeats
      .filter(
        (entry) =>
          entry.voteBps !== null &&
          entry.voteRevision === this.state.evidenceRecordRevision &&
          entry.voteRecordDigest === this.state.evidenceRecordDigest,
      )
      .map((entry) => entry.seatLabel);
    const unvotedSeats = activeSeats.filter((entry) => !earnedSeatLabels.includes(entry.seatLabel));
    const unvotedThird = unvotedSeats.length === 1 ? unvotedSeats[0]! : null;

    this.state.resolverRewardLedger = {
      totalDepositHeld,
      perSeatAllocation,
      roundingDust,
      settlementConfirmed: false,
      earnedSeatLabels,
      reservedSeat: unvotedThird
        ? {
            seatLabel: unvotedThird.seatLabel,
            personId: unvotedThird.personId,
            caseViewToken: unvotedThird.caseViewToken,
            voteDeadlineMs: unvotedThird.voteDeadlineMs,
            frozenRecordRevision: this.state.evidenceRecordRevision,
            frozenRecordDigest: this.state.evidenceRecordDigest,
            compensationVoteBps: null,
            votedAtMs: null,
          }
        : null,
      reservedPendingLiability: unvotedThird ? perSeatAllocation : 0n,
      paidToArbiters: 0n,
      unearnedReturnedToRefundTo: 0n,
      dustReturnedToRefundTo: 0n,
      finalized: false,
      finalizedAtMs: null,
    };

    if (unvotedThird && now <= unvotedThird.voteDeadlineMs) {
      this.deps.thread.openPendingRulingThirdSeatWindow(now, {
        seatLabel: unvotedThird.seatLabel,
        caseViewToken: unvotedThird.caseViewToken,
        expiresAtMs: unvotedThird.voteDeadlineMs,
      });
    } else {
      this.deps.thread.revokeAllSeats(now);
    }

    const txId = this.submitCandidateSettlementTx({
      kind: 'panel_ruling',
      targetStatus: 'resolved_panel',
      workerShareBps: evaluation.decidedShareBps,
      expectedLedger: ledger,
      executionDeadlineMs: this.state.disputeDeadlineMs,
      now,
    });
    return { ok: true, txId };
  }

  approveSafeRuling(input: SafeApprovalInput): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (s.isCofferdamFunded) return { ok: false, reason: 'own_job_excluded' };
    if (input.role !== 'safe_signer' || !this.deps.authorizedSafeSigners.includes(input.signerId)) {
      return { ok: false, reason: 'unauthorized_safe_signer' };
    }
    if (this.state.pendingReceiptTarget !== null || isTerminalDisputeStatus(this.state.status)) {
      return { ok: false, reason: 'ruling_already_established' };
    }
    if (
      this.state.authorityMode !== 'safe_launch_locked' &&
      this.state.authorityMode !== 'safe_fallback_locked'
    ) {
      return { ok: false, reason: 'safe_not_active_authority' };
    }
    const agreementCheck = this.checkAuthoritativeAgreementBeforeAdjudication(now);
    if (agreementCheck.blocked) {
      return { ok: false, reason: agreementCheck.reason ?? 'pending_mutual_agreement_blocks_adjudication' };
    }
    if (this.state.status !== 'disputed_safe_review') {
      return { ok: false, reason: 'not_in_safe_review' };
    }
    if (this.state.settlementDeadlineMs !== null && now <= this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'settlement_window_open' };
    }
    if (this.state.disputeDeadlineMs === null || now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }
    if (this.state.responseOpportunityDenied) {
      return { ok: false, reason: 'response_opportunity_denied_blocks_adjudication' };
    }
    if (
      this.state.rebuttalDeadlineMs !== null &&
      now <= this.state.rebuttalDeadlineMs &&
      !this.hasValidDualEarlyCompletionWaiver()
    ) {
      return { ok: false, reason: 'rebuttal_window_still_open' };
    }
    if (!VALID_SHARES.has(input.workerShareBps)) return { ok: false, reason: 'invalid_share_step' };
    if (input.expectedRevision !== undefined && input.expectedRevision !== this.state.evidenceRecordRevision) {
      return { ok: false, reason: 'stale_evidence_record_revision' };
    }

    const currentRevApprovals = this.state.safeApprovals.filter(
      (a) =>
        a.recordRevision === this.state.evidenceRecordRevision &&
        a.recordDigest === this.state.evidenceRecordDigest,
    );
    if (currentRevApprovals.some((a) => a.signerId === input.signerId)) {
      return { ok: false, reason: 'duplicate_safe_signer' };
    }
    this.state.safeApprovals = [
      ...currentRevApprovals,
      {
        signerId: input.signerId,
        shareBps: input.workerShareBps,
        recordRevision: this.state.evidenceRecordRevision,
        recordDigest: this.state.evidenceRecordDigest,
      },
    ];

    const matchingCount = this.state.safeApprovals.filter(
      (a) =>
        a.shareBps === input.workerShareBps &&
        a.recordRevision === this.state.evidenceRecordRevision &&
        a.recordDigest === this.state.evidenceRecordDigest,
    ).length;
    if (matchingCount < 2) {
      return { ok: true };
    }

    const ledger = computeExpectedDisputeLedger(s, 'resolved_safe', input.workerShareBps);
    const txId = this.submitCandidateSettlementTx({
      kind: 'safe_ruling',
      targetStatus: 'resolved_safe',
      workerShareBps: input.workerShareBps,
      expectedLedger: ledger,
      executionDeadlineMs: this.state.disputeDeadlineMs,
      now,
    });
    return { ok: true, txId };
  }

  /**
   * Slice 7.1 Important 1: Enforces `target.executionDeadlineMs` (T+50h for mutual_settlement,
   * disputeDeadlineMs for rulings) on retry, after authoritative reconciliation.
   */
  resubmitPendingRulingTx(): ActionResult {
    const now = this.deps.clock.nowMs();
    if (isTerminalDisputeStatus(this.state.status)) {
      return { ok: false, reason: 'already_finalized' };
    }
    if (!this.state.pendingReceiptTarget || this.state.disputeDeadlineMs === null) {
      return { ok: false, reason: 'no_pending_ruling' };
    }

    const recon = this.reconcileSettlementInternal();
    if (recon.kind === 'finalized_from_chain' || isTerminalDisputeStatus(this.state.status)) {
      return {
        ok: false,
        reason: 'already_settled_on_chain',
        txId: this.state.verifiedReceiptTxId ?? undefined,
      };
    }
    if (recon.kind !== 'verified_unresolved') {
      return recon.result;
    }

    const target = this.state.pendingReceiptTarget;
    if (!target) {
      return { ok: false, reason: 'no_pending_ruling' };
    }
    if (target.kind === 'mutual_settlement' && now > target.executionDeadlineMs) {
      return { ok: false, reason: 'agreement_execution_grace_expired' };
    }
    if (now > this.state.disputeDeadlineMs || now > target.executionDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }
    const hasLivePending = this.state.submittedSettlementTxs.some(
      (tx) => tx.reconcileStatus === 'pending' || tx.reconcileStatus === 'unknown_rpc',
    );
    if (hasLivePending || this.state.settlementObservation !== 'verified_reverted_unresolved') {
      return { ok: false, reason: 'unresolved_tx_already_in_flight' };
    }
    const txId = this.submitCandidateSettlementTx({
      kind: target.kind,
      targetStatus: target.targetStatus,
      workerShareBps: target.workerShareBps,
      expectedLedger: target.expectedLedger,
      executionDeadlineMs: target.executionDeadlineMs,
      agreementNonce: target.agreementNonce,
      now,
    });
    return { ok: true, txId };
  }

  reconcileSettlement(): ActionResult {
    return this.reconcileSettlementInternal().result;
  }

  private reconcileSettlementInternal(): InternalReconcileOutcome {
    const now = this.deps.clock.nowMs();
    if (this.state.disputeDeadlineMs === null) {
      return { kind: 'verification_failed', result: { ok: false, reason: 'not_disputed' } };
    }

    if (isTerminalDisputeStatus(this.state.status)) {
      this.refreshNonWinningTxReceipts(now);
      return {
        kind: 'already_finalized',
        result: { ok: true, txId: this.state.verifiedReceiptTxId ?? undefined },
      };
    }

    const chainState = this.chain.readEscrowSettlementState(this.state.snapshot.escrowId, now);
    if (chainState.readStatus === 'rpc_unavailable') {
      for (const tx of this.state.submittedSettlementTxs) {
        if (tx.reconcileStatus === 'pending') tx.reconcileStatus = 'unknown_rpc';
      }
      this.state.settlementObservation = 'uncertain_rpc';
      this.state.status = 'disputed_settlement_uncertain';
      this.deps.thread.freezeReviewerVisibility(now);
      return {
        kind: 'rpc_uncertain',
        result: { ok: false, reason: `settlement_outcome_uncertain:${chainState.error}` },
      };
    }

    if (chainState.readStatus === 'settled_on_chain') {
      const finalized = this.finalizeFromAuthoritativeChainWinner({
        escrowId: this.state.snapshot.escrowId,
        txId: chainState.winningTxId,
        targetStatus: chainState.targetStatus,
        workerShareBps: chainState.workerShareBps,
        ledger: chainState.ledger,
        includedAtMs: chainState.includedAtMs,
        observedAtMs: now,
      });
      if (finalized.ok) {
        return { kind: 'finalized_from_chain', result: finalized };
      }
      this.state.settlementObservation = 'verification_failed';
      this.state.status = 'disputed_settlement_uncertain';
      return { kind: 'verification_failed', result: finalized };
    }

    // Authoritatively unresolved on chain: inspect submitted tx receipts
    let anyPending = false;
    for (const tx of this.state.submittedSettlementTxs) {
      const receipt = this.chain.readReceipt(tx.txId, now);
      if (receipt.readStatus === 'rpc_unavailable') {
        tx.reconcileStatus = 'unknown_rpc';
        this.state.settlementObservation = 'uncertain_rpc';
        this.state.status = 'disputed_settlement_uncertain';
        return {
          kind: 'rpc_uncertain',
          result: { ok: false, reason: `settlement_outcome_uncertain:${receipt.error}` },
        };
      }
      if (receipt.readStatus === 'included_reverted') {
        if (receipt.includedAtMs < tx.submittedAtMs) {
          this.state.settlementObservation = 'verification_failed';
          this.state.status = 'disputed_settlement_uncertain';
          return {
            kind: 'verification_failed',
            result: { ok: false, reason: 'invalid_chronology_included_before_submitted' },
          };
        }
        tx.reconcileStatus = 'reverted';
        tx.revertReason = receipt.revertReason;
      } else if (receipt.readStatus === 'not_found_or_mempool') {
        tx.reconcileStatus = 'pending';
        anyPending = true;
      }
    }

    if (anyPending) {
      this.state.settlementObservation = 'pending_receipt';
      this.state.status = 'disputed_pending_receipt';
      return {
        kind: 'verified_unresolved',
        result: { ok: false, reason: 'settlement_tx_still_pending' },
      };
    }

    // Slice 7.1 Important 1: If a mutual_settlement target expired past T+50h and is authoritatively
    // unresolved with zero pending txs, clear ONLY that obsolete target and resume underlying phase!
    if (
      this.state.pendingReceiptTarget !== null &&
      this.state.pendingReceiptTarget.kind === 'mutual_settlement' &&
      now > this.state.pendingReceiptTarget.executionDeadlineMs
    ) {
      this.state.pendingReceiptTarget = null;
      this.state.adjudicationPhase = this.state.underlyingAdjudicationPhase;
      this.state.status = this.statusForAdjudicationPhase(this.state.adjudicationPhase);
      this.state.settlementObservation = 'verified_reverted_unresolved';
      return { kind: 'verified_unresolved', result: { ok: true } };
    }

    if (this.state.pendingReceiptTarget !== null) {
      this.state.settlementObservation = 'verified_reverted_unresolved';
      this.state.status = 'disputed_pending_receipt';
      return {
        kind: 'verified_unresolved',
        result: { ok: false, reason: 'submitted_tx_reverted_unresolved_on_chain' },
      };
    }

    // Restore durable adjudication phase cleanly when RPC recovers with no established ruling.
    this.state.status = this.statusForAdjudicationPhase(this.state.adjudicationPhase);
    this.state.settlementObservation =
      this.state.submittedSettlementTxs.length > 0 ? 'verified_reverted_unresolved' : 'idle';
    this.flushWithheldEvidenceIfUnresolved(now);
    return { kind: 'verified_unresolved', result: { ok: true } };
  }

  applySettlementReceipt(receipt: SettlementReceipt): ActionResult {
    const now = this.deps.clock.nowMs();
    if (receipt.escrowId !== this.state.snapshot.escrowId) {
      return { ok: false, reason: 'escrow_mismatch' };
    }

    const effectiveObservedAtMs = receipt.observedAtMs ?? now;
    if (effectiveObservedAtMs > now) {
      return { ok: false, reason: 'callback_observed_in_future' };
    }
    if (receipt.includedAtMs !== undefined) {
      if (receipt.includedAtMs > effectiveObservedAtMs) {
        return { ok: false, reason: 'callback_included_after_observed' };
      }
      if (receipt.includedAtMs > now) {
        return { ok: false, reason: 'callback_included_in_future' };
      }
      const tracked = this.state.submittedSettlementTxs.find((tx) => tx.txId === receipt.txId);
      if (tracked && receipt.includedAtMs < tracked.submittedAtMs) {
        return { ok: false, reason: 'callback_included_before_submitted' };
      }
    }

    const reconciled = this.reconcileSettlement();

    if (this.state.verifiedReceiptTxId === null || this.state.finalLedger === null) {
      if (!reconciled.ok && reconciled.reason?.startsWith('settlement_outcome_uncertain')) {
        return reconciled;
      }
      if (receipt.status === 'pending') {
        return { ok: false, reason: 'receipt_not_verified:pending' };
      }
      if (receipt.status === 'reverted') {
        const tracked = this.state.submittedSettlementTxs.find((tx) => tx.txId === receipt.txId);
        if (tracked?.reconcileStatus === 'reverted') {
          return { ok: false, reason: 'receipt_not_verified:confirmed_reverted_on_chain' };
        }
        return { ok: false, reason: 'unverified_revert_callback_rejected' };
      }
      if (receipt.includedAtMs === undefined) {
        return { ok: false, reason: 'missing_included_at_timestamp' };
      }
      return { ok: false, reason: 'unverified_callback_chain_not_settled' };
    }

    if (receipt.status !== 'verified') return { ok: false, reason: 'conflicting_callback_status' };
    if (receipt.txId !== this.state.verifiedReceiptTxId) return { ok: false, reason: 'conflicting_callback_tx_id' };
    if (receipt.targetStatus !== this.state.status) return { ok: false, reason: 'conflicting_callback_target_status' };
    if (receipt.workerShareBps !== this.state.verifiedWorkerShareBps) {
      return { ok: false, reason: 'conflicting_callback_worker_share' };
    }
    if (receipt.includedAtMs === undefined || receipt.includedAtMs !== this.state.verifiedIncludedAtMs) {
      return { ok: false, reason: 'conflicting_callback_included_at' };
    }
    const fl = this.state.finalLedger;
    if (receipt.workerCredit !== fl.workerCredit) return { ok: false, reason: 'conflicting_callback_worker_credit' };
    if (receipt.refundToCredit !== fl.refundToCredit) {
      return { ok: false, reason: 'conflicting_callback_refund_to_credit' };
    }
    if (receipt.feePayeeCredit !== fl.feePayeeCredit) {
      return { ok: false, reason: 'conflicting_callback_fee_payee_credit' };
    }
    if (receipt.panelFeeCredit !== fl.panelFeeCredit) {
      return { ok: false, reason: 'conflicting_callback_panel_fee_credit' };
    }
    if (receipt.safeFeeCredit !== fl.safeFeeCredit) {
      return { ok: false, reason: 'conflicting_callback_safe_fee_credit' };
    }

    return { ok: true, txId: this.state.verifiedReceiptTxId };
  }

  permissionlessClaimAfterDisputeTimeout(options?: { readonly submitOnly?: boolean }): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.disputeDeadlineMs === null) return { ok: false, reason: 'not_disputed' };
    if (isTerminalDisputeStatus(this.state.status)) {
      return { ok: false, reason: 'already_finalized' };
    }
    if (now <= this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_still_open' };
    }

    const recon = this.reconcileSettlementInternal();
    if (recon.kind === 'finalized_from_chain' || isTerminalDisputeStatus(this.state.status)) {
      return recon.result;
    }
    if (recon.kind !== 'verified_unresolved') {
      return recon.result;
    }
    const hasPendingTimeout = this.state.submittedSettlementTxs.some(
      (tx) => tx.kind === 'dispute_timeout_claim' && tx.reconcileStatus === 'pending',
    );
    if (hasPendingTimeout) {
      return { ok: false, reason: 'timeout_tx_already_pending' };
    }

    const timeoutLedger = computeExpectedDisputeLedger(s, 'timed_out_worker_paid', 10000);
    const txId = this.chain.submitTx({
      escrowId: s.escrowId,
      kind: 'dispute_timeout_claim',
      targetStatus: 'timed_out_worker_paid',
      workerShareBps: 10000,
      ledger: timeoutLedger,
      disputeDeadlineMs: this.state.disputeDeadlineMs,
      submittedAtMs: now,
    });
    this.state.submittedSettlementTxs.push({
      txId,
      kind: 'dispute_timeout_claim',
      targetStatus: 'timed_out_worker_paid',
      workerShareBps: 10000,
      expectedLedger: timeoutLedger,
      submittedAtMs: now,
      reconcileStatus: 'pending',
    });
    this.state.settlementObservation = 'pending_receipt';

    if (options?.submitOnly) {
      this.state.status = 'disputed_pending_receipt';
      return { ok: true, txId };
    }

    this.chain.includeTx(txId, now);
    const post = this.reconcileSettlementInternal();
    return post.result.ok ? { ok: true, txId } : post.result;
  }

  /**
   * Slice 7.1 Important 5 & 8 (O4.9 amendment, O4.12):
   * - Allowed immediately after 2-of-3 panel establishment (even while receipt is pending/uncertain!)
   *   as well as after confirmed `resolved_panel`, strictly through `now <= reservedSeat.voteDeadlineMs`.
   * - Requires mandatory `VoteEligibilityProof` bound to the frozen pre-ruling revision & digest.
   * - NEVER alters settlement outcome or delays worker payout; revokes Seat 3 access immediately.
   */
  castCompensationOnlyVote(input: {
    readonly caseViewToken: string;
    readonly shareBps: WorkerShareBps;
    readonly proof?: VoteEligibilityProof;
  }): ActionResult {
    const now = this.deps.clock.nowMs();
    // Slice 7.3 Invariant 1: If a competing non-panel winner already settled on chain, reconcile first
    // so mutual settlement or timeout never preserves an O4.9 third-voter entitlement.
    const chainRead = this.chain.readEscrowSettlementState(this.state.snapshot.escrowId, now);
    if (chainRead.readStatus === 'settled_on_chain' && this.state.status !== 'resolved_panel') {
      this.reconcileSettlementInternal();
    }
    const reward = this.state.resolverRewardLedger;
    const panelPendingOrConfirmed =
      this.state.status === 'resolved_panel' ||
      this.state.pendingReceiptTarget?.targetStatus === 'resolved_panel';
    if (!panelPendingOrConfirmed || !reward || !reward.reservedSeat) {
      return { ok: false, reason: 'no_reserved_third_seat' };
    }
    if (reward.finalized) {
      return { ok: false, reason: 'seat_rewards_already_finalized' };
    }
    if (reward.reservedSeat.caseViewToken !== input.caseViewToken) {
      return { ok: false, reason: 'invalid_or_revoked_seat_token' };
    }
    if (now > reward.reservedSeat.voteDeadlineMs) {
      this.deps.thread.revokeCompensationException(now);
      return { ok: false, reason: 'third_seat_vote_deadline_expired' };
    }
    if (!VALID_SHARES.has(input.shareBps)) {
      return { ok: false, reason: 'invalid_share_step' };
    }

    // Mandatory simulated vote proof bound to frozen ruling revision & digest
    const expected = createSimulatedVoteProof(
      this.state.snapshot.escrowId,
      reward.reservedSeat.seatLabel,
      reward.reservedSeat.caseViewToken,
      reward.reservedSeat.frozenRecordRevision,
      reward.reservedSeat.frozenRecordDigest,
    );
    if (
      !input.proof ||
      !input.proof.simulatedProofValid ||
      input.proof.escrowId !== expected.escrowId ||
      input.proof.seatLabel !== expected.seatLabel ||
      input.proof.recordRevision !== expected.recordRevision ||
      input.proof.recordDigest !== expected.recordDigest ||
      input.proof.commitmentHash !== expected.commitmentHash
    ) {
      return { ok: false, reason: 'missing_or_invalid_vote_proof' };
    }
    if (reward.reservedSeat.compensationVoteBps !== null) {
      return reward.reservedSeat.compensationVoteBps === input.shareBps
        ? { ok: true }
        : { ok: false, reason: 'vote_already_cast' };
    }

    reward.reservedSeat.compensationVoteBps = input.shareBps;
    reward.reservedSeat.votedAtMs = now;
    if (!reward.earnedSeatLabels.includes(reward.reservedSeat.seatLabel)) {
      reward.earnedSeatLabels.push(reward.reservedSeat.seatLabel);
    }
    reward.reservedPendingLiability = 0n;
    this.deps.thread.revokeCompensationException(now);
    return { ok: true };
  }

  /**
   * O4.9 C [DESIGN PROPOSAL]: Releases arbiter rewards ONLY after confirmed `resolved_panel`
   * on-chain settlement (`settlementConfirmed === true`). Idempotent across retries & restarts.
   */
  finalizePanelSeatRewards(): ActionResult {
    const now = this.deps.clock.nowMs();
    const reward = this.state.resolverRewardLedger;
    if (this.state.status !== 'resolved_panel' || !reward || !reward.settlementConfirmed) {
      return { ok: false, reason: 'panel_settlement_not_confirmed' };
    }
    if (reward.finalized) {
      return { ok: true };
    }
    if (
      reward.reservedPendingLiability > 0n &&
      reward.reservedSeat !== null &&
      now <= reward.reservedSeat.voteDeadlineMs
    ) {
      return { ok: false, reason: 'third_seat_vote_deadline_still_open' };
    }

    const earnedCount = BigInt(reward.earnedSeatLabels.length);
    const unearnedCount = 3n - earnedCount;
    reward.paidToArbiters = earnedCount * reward.perSeatAllocation;
    reward.unearnedReturnedToRefundTo = unearnedCount * reward.perSeatAllocation;
    reward.dustReturnedToRefundTo = reward.roundingDust;
    reward.reservedPendingLiability = 0n;
    reward.finalized = true;
    reward.finalizedAtMs = now;
    this.deps.thread.revokeCompensationException(now);

    const sum = reward.paidToArbiters + reward.unearnedReturnedToRefundTo + reward.dustReturnedToRefundTo;
    if (sum !== reward.totalDepositHeld) {
      throw new Error(`REWARD_LEDGER_CONSERVATION_VIOLATION: sum=${sum} !== deposit=${reward.totalDepositHeld}`);
    }
    return { ok: true };
  }

  fileExceptionalReview(input: {
    readonly complaintId: string;
    readonly filer: 'hirer' | 'worker' | 'third_party';
    readonly ground: ExceptionalReviewGround;
    readonly summary: string;
    readonly independentReviewerId: string;
  }): ActionResult {
    const now = this.deps.clock.nowMs();
    if (!isTerminalDisputeStatus(this.state.status) || this.state.verifiedIncludedAtMs === null) {
      return { ok: false, reason: 'settlement_not_executed' };
    }
    const reviewDeadlineMs = this.state.verifiedIncludedAtMs + 30 * 24 * 3_600_000;
    if (now > reviewDeadlineMs) {
      return { ok: false, reason: 'exceptional_review_window_expired' };
    }
    if (input.ground === 'ordinary_disagreement') {
      return { ok: false, reason: 'ordinary_disagreement_not_qualifying' };
    }
    if (
      !input.independentReviewerId ||
      input.independentReviewerId === 'founder' ||
      input.independentReviewerId === this.state.snapshot.funderId ||
      input.independentReviewerId === this.state.snapshot.workerId
    ) {
      return { ok: false, reason: 'independent_reviewer_required' };
    }

    const record: ExceptionalReviewRecord = {
      complaintId: input.complaintId,
      filer: input.filer,
      ground: input.ground,
      summary: input.summary,
      independentReviewerId: input.independentReviewerId,
      filedAtMs: now,
      ackDeadlineMs: now + 48 * 3_600_000,
      targetResolutionMs: now + 14 * 24 * 3_600_000,
      autoReversed: false,
    };
    this.state.exceptionalReviews.push(record);
    this.deps.thread.placeRetentionHold(input.complaintId, `O4.13:${input.ground}`);
    return { ok: true };
  }

  getMetrics(): PilotCaseMetrics {
    return {
      escrowId: this.state.snapshot.escrowId,
      resolverPhase: this.state.snapshot.resolverPhase,
      finalStatus: this.state.status,
      selectionRingExpandedTo: this.state.selectionRingExpandedTo,
      fallbackReason: this.state.fallbackReason,
      simulatedTimeToSeatMs:
        this.state.seatedAtMs !== null && this.state.disputedAtMs !== null
          ? this.state.seatedAtMs - this.state.disputedAtMs
          : null,
      simulatedTimeToResolveMs:
        this.state.resolvedAtMs !== null && this.state.disputedAtMs !== null
          ? this.state.resolvedAtMs - this.state.disputedAtMs
          : null,
      settledByAgreement: this.state.status === 'settled_by_agreement',
      timedOutWorkerPaid: this.state.status === 'timed_out_worker_paid',
      panelDecisionKind: this.state.panelDecisionKind,
    };
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private computeFinalRecordClosureMs(): number {
    const ordinaryClosureMs =
      this.state.rebuttalDeadlineMs ?? this.state.evidenceDeadlineMs ?? this.state.disputeDeadlineMs!;
    if (
      this.hasValidDualEarlyCompletionWaiver() &&
      this.state.earlyCompletionAuthorizedAtMs !== null &&
      this.state.earlyCompletionAuthorizedAtMs < ordinaryClosureMs
    ) {
      return this.state.earlyCompletionAuthorizedAtMs;
    }
    return ordinaryClosureMs;
  }

  private computeSeatVoteDeadlineMs(seatGrantedAtMs: number): number {
    const closureMs = this.computeFinalRecordClosureMs();
    return Math.min(
      this.state.disputeDeadlineMs!,
      Math.max(seatGrantedAtMs, closureMs) + PANEL_TIMING_MS.SEAT_VOTE_DEADLINE_MS,
    );
  }

  private recomputeActiveSeatDeadlinesFromClosure(shortenOnly = false): void {
    if (this.state.pendingReceiptTarget !== null) return;
    this.state.panelSeats = this.state.panelSeats.map((seat) => {
      if (seat.seatStatus !== 'active') return seat;
      const computed = this.computeSeatVoteDeadlineMs(seat.seatGrantedAtMs);
      return {
        ...seat,
        voteDeadlineMs: shortenOnly ? Math.min(seat.voteDeadlineMs, computed) : computed,
      };
    });
  }

  private guardLivePanelInvitationPhase(now: number): ActionResult {
    const boundary = this.observeAuthoritativeBoundary(now);
    if (boundary.outcome === 'settled') {
      return { ok: false, reason: boundary.reason, txId: boundary.txId };
    }
    if (boundary.outcome === 'unknown') {
      return { ok: false, reason: boundary.reason };
    }
    if (this.state.authorityMode !== 'panel_active') {
      return { ok: false, reason: 'panel_not_active' };
    }
    if (
      this.state.pendingReceiptTarget !== null &&
      this.state.pendingReceiptTarget.kind !== 'mutual_settlement'
    ) {
      return { ok: false, reason: 'ruling_already_established' };
    }
    const validStatus =
      this.state.status === 'disputed_panel_inviting' ||
      this.state.status === 'disputed_panel_replacement_pending' ||
      (this.state.status === 'disputed_pending_receipt' &&
        this.state.pendingReceiptTarget?.kind === 'mutual_settlement' &&
        (this.state.underlyingAdjudicationPhase === 'panel_inviting' ||
          this.state.underlyingAdjudicationPhase === 'panel_replacement_pending'));
    if (!validStatus) {
      return { ok: false, reason: 'not_in_invitation_phase' };
    }
    return { ok: true };
  }

  private cancelPendingFormationAndReserves(
    atMs: number,
    options?: { readonly releaseAcceptedAndSeated?: boolean; readonly clearPanelSeats?: boolean },
  ): void {
    if (options?.releaseAcceptedAndSeated) {
      for (const seat of this.state.panelSeats) {
        if (seat.seatStatus === 'active') {
          this.capacityTracker.releaseSeat(seat.personId, this.state.snapshot.escrowId);
        }
      }
      for (const inv of this.state.activeInvitations) {
        if (inv.response === 'accepted') {
          this.capacityTracker.releaseSeat(inv.personId, this.state.snapshot.escrowId);
        }
      }
    }
    for (const inv of this.state.activeInvitations) {
      if (inv.response === 'pending') {
        inv.response = 'cancelled_case_closed';
        inv.respondedAtMs = atMs;
        this.syncInviteHistory(inv);
      }
    }
    this.state.activeInvitations = [];
    this.state.reserveQueue = [];
    this.state.panelReserveIds = [];
    this.state.unremediatedOutageSlots = [];
    this.state.unremediatedFailedInviteBySlot = {};
    this.state.unremediatedFailedInviteIdsBySlot = {};
    this.state.pendingRecordedResponses = [];
    this.state.hadDirectoryOrRandomnessOutageInCycle = false;
    if (options?.clearPanelSeats) {
      this.state.panelSeats = [];
    }
  }

  private recomputeUnremediatedOutageSlots(): void {
    const slots = new Set<number>();
    for (const [key, list] of Object.entries(this.state.unremediatedFailedInviteIdsBySlot)) {
      if (list.length > 0) {
        const slotNum = Number(key.split(':')[0]);
        if (Number.isInteger(slotNum) && slotNum >= 0) {
          slots.add(slotNum);
        }
      }
    }
    this.state.unremediatedOutageSlots = [...slots].sort((a, b) => a - b);
  }

  private recordInfrastructureIncident(
    kind: ShortageInfrastructureIncident['kind'],
    seatSlotIndex: number | null,
    generation: number,
    now: number,
  ): void {
    const incidentId = `inc_${this.state.snapshot.escrowId}_${this.state.infrastructureIncidents.length + 1}`;
    this.state.infrastructureIncidents.push({
      incidentId,
      escrowId: this.state.snapshot.escrowId,
      generation,
      seatSlotIndex,
      kind,
      occurredAtMs: now,
      resolvedAtMs: null,
      resolvedBy: null,
    });
    this.state.openInfrastructureIncidentIds.push(incidentId);
    this.state.hadDirectoryOrRandomnessOutageInCycle = this.state.openInfrastructureIncidentIds.length > 0;
  }

  /**
   * Slice 7.3.1 Finding 5: Resolves ONLY open infrastructure incidents matching the specific
   * `(seatSlotIndex, generation, kindCategory)` scope that actually succeeded — never globally
   * clearing unrelated slots' or kinds' outages.
   */
  private resolveInfrastructureIncidentsForScope(
    scope: {
      readonly seatSlotIndex: number | null;
      readonly generation: number;
      readonly notificationOnly?: boolean;
      readonly excludeNotification?: boolean;
    },
    resolvedBy: string,
    now: number,
  ): void {
    if (this.state.openInfrastructureIncidentIds.length === 0) {
      this.state.hadDirectoryOrRandomnessOutageInCycle = false;
      return;
    }
    const openSet = new Set(this.state.openInfrastructureIncidentIds);
    const resolvedIds = new Set<string>();
    this.state.infrastructureIncidents = this.state.infrastructureIncidents.map((inc) => {
      if (!openSet.has(inc.incidentId) || inc.resolvedAtMs !== null) return inc;
      const matchesSlot =
        inc.seatSlotIndex === scope.seatSlotIndex ||
        (scope.generation === 1 && inc.seatSlotIndex === null && inc.generation === 1);
      const matchesGen = inc.generation === scope.generation;
      const matchesKind = scope.notificationOnly
        ? inc.kind === 'notification_failure'
        : scope.excludeNotification
          ? inc.kind !== 'notification_failure'
          : true;
      if (matchesSlot && matchesGen && matchesKind) {
        resolvedIds.add(inc.incidentId);
        return { ...inc, resolvedAtMs: now, resolvedBy };
      }
      return inc;
    });
    this.state.openInfrastructureIncidentIds = this.state.openInfrastructureIncidentIds.filter(
      (id) => !resolvedIds.has(id),
    );
    this.state.hadDirectoryOrRandomnessOutageInCycle = this.state.openInfrastructureIncidentIds.length > 0;
  }

  private recordFailedInvitationDelivery(
    seatSlotIndex: number,
    role: 'primary' | 'reserve' | 'replacement',
    now: number,
  ): void {
    this.state.inviteCounter += 1;
    this.state.causalAttemptCounter += 1;
    const generation = role === 'replacement' ? Math.max(2, this.state.slotGenerationBySeat[seatSlotIndex] ?? 2) : 1;
    const inviteId = `inv_${this.state.snapshot.escrowId}_${this.state.inviteCounter}`;
    this.state.invitationHistory.push({
      inviteId,
      escrowId: this.state.snapshot.escrowId,
      seatSlotIndex,
      generation,
      attemptOrder: this.state.causalAttemptCounter,
      role,
      invitedAtMs: now,
      expiresAtMs: now,
      deliveryStatus: 'notification_failed',
      respondedAtMs: null,
      response: 'not_delivered',
    });
    const slotGenKey = `${seatSlotIndex}:${generation}`;
    const list = this.state.unremediatedFailedInviteIdsBySlot[slotGenKey] ?? [];
    list.push(inviteId);
    this.state.unremediatedFailedInviteIdsBySlot[slotGenKey] = list;
    this.state.unremediatedFailedInviteBySlot[String(seatSlotIndex)] = inviteId;
    this.recomputeUnremediatedOutageSlots();
  }

  private issueInvitation(input: {
    readonly seatSlotIndex: number;
    readonly candidate: ArbiterCandidate;
    readonly role: 'primary' | 'reserve' | 'replacement';
    readonly preview: InvitePreview;
    readonly now: number;
    readonly formationDeadlineMs: number;
  }): SeatInvitationRecord {
    this.state.inviteCounter += 1;
    this.state.causalAttemptCounter += 1;
    const generation =
      input.role === 'replacement' ? Math.max(2, this.state.slotGenerationBySeat[input.seatSlotIndex] ?? 2) : 1;
    const inviteId = `inv_${this.state.snapshot.escrowId}_${this.state.inviteCounter}`;
    const expiresAtMs = Math.min(
      input.formationDeadlineMs,
      this.state.disputeDeadlineMs!,
      input.now + PANEL_TIMING_MS.INVITE_EXPIRY_MS,
    );
    const rec: SeatInvitationRecord = {
      inviteId,
      seatSlotIndex: input.seatSlotIndex,
      generation,
      attemptOrder: this.state.causalAttemptCounter,
      candidateId: input.candidate.candidateId,
      personId: input.candidate.personId,
      role: input.role,
      invitedAtMs: input.now,
      expiresAtMs,
      preview: input.preview,
      deliveryStatus: 'delivered',
      response: 'pending',
      recordedResponseAtMs: null,
      respondedAtMs: null,
      candidate: input.candidate,
    };
    this.state.activeInvitations.push(rec);
    this.state.invitationHistory.push({
      inviteId: rec.inviteId,
      escrowId: this.state.snapshot.escrowId,
      seatSlotIndex: rec.seatSlotIndex,
      generation: rec.generation,
      attemptOrder: rec.attemptOrder,
      role: rec.role,
      invitedAtMs: rec.invitedAtMs,
      expiresAtMs: rec.expiresAtMs,
      deliveryStatus: rec.deliveryStatus,
      recordedResponseAtMs: null,
      respondedAtMs: rec.respondedAtMs,
      response: rec.response,
    });
    // Slice 7.3 / 7.3.1 Finding 5: Close ALL consecutive prior failed deliveries in this exact `(slot, generation)` sequence!
    const slotGenKey = `${input.seatSlotIndex}:${generation}`;
    const legacySlotKey = String(input.seatSlotIndex);
    for (const key of [slotGenKey, legacySlotKey]) {
      const pendingFailedIds = this.state.unremediatedFailedInviteIdsBySlot[key];
      if (!pendingFailedIds || pendingFailedIds.length === 0) continue;
      const remainingOtherGen: string[] = [];
      for (const failedId of pendingFailedIds) {
        const fIdx = this.state.invitationHistory.findIndex((h) => h.inviteId === failedId);
        if (fIdx >= 0) {
          const row = this.state.invitationHistory[fIdx]!;
          if (row.seatSlotIndex === input.seatSlotIndex && row.generation === generation) {
            this.state.invitationHistory[fIdx] = {
              ...row,
              remediatedByInviteId: rec.inviteId,
            };
          } else {
            remainingOtherGen.push(failedId);
          }
        }
      }
      if (remainingOtherGen.length === 0) {
        delete this.state.unremediatedFailedInviteIdsBySlot[key];
      } else {
        this.state.unremediatedFailedInviteIdsBySlot[key] = remainingOtherGen;
      }
    }
    this.recomputeUnremediatedOutageSlots();
    if (!this.state.unremediatedOutageSlots.includes(input.seatSlotIndex)) {
      delete this.state.unremediatedFailedInviteBySlot[legacySlotKey];
    }
    return rec;
  }

  private syncInviteHistory(invite: SeatInvitationRecord): void {
    const idx = this.state.invitationHistory.findIndex((h) => h.inviteId === invite.inviteId);
    if (idx >= 0) {
      this.state.invitationHistory[idx] = {
        ...this.state.invitationHistory[idx]!,
        inviteId: invite.inviteId,
        escrowId: this.state.snapshot.escrowId,
        seatSlotIndex: invite.seatSlotIndex,
        generation: invite.generation,
        attemptOrder: invite.attemptOrder,
        role: invite.role,
        invitedAtMs: invite.invitedAtMs,
        expiresAtMs: invite.expiresAtMs,
        deliveryStatus: invite.deliveryStatus,
        ...(invite.recordedResponseAtMs !== undefined ? { recordedResponseAtMs: invite.recordedResponseAtMs } : {}),
        respondedAtMs: invite.respondedAtMs,
        response: invite.response,
      };
    }
  }

  private promoteNextCandidateForSlot(
    seatSlotIndex: number,
    role: 'reserve' | 'replacement',
    now: number,
  ): {
    readonly ok: boolean;
    readonly reason?: string;
    readonly shortageRecord?: ShortageRecord;
    readonly abortedByBoundary?: 'settled' | 'unknown';
    readonly txId?: string;
  } {
    const alreadyInvitedOrSeated = new Set<string>(this.state.excludedPersonIds);
    for (const i of this.state.activeInvitations) alreadyInvitedOrSeated.add(i.personId);
    for (const s of this.state.panelSeats) {
      if (s.seatStatus === 'active') alreadyInvitedOrSeated.add(s.personId);
    }

    if (role === 'reserve') {
      const generation = 1;
      const recoveringFromOutage =
        this.state.unremediatedOutageSlots.includes(seatSlotIndex) ||
        this.state.hadDirectoryOrRandomnessOutageInCycle;
      if (!recoveringFromOutage && this.state.formationDeadlineMs !== null && now > this.state.formationDeadlineMs) {
        return { ok: false, reason: 'formation_window_expired' };
      }
      // Peek first eligible candidate WITHOUT mutating `reserveQueue` until after finality gate passes!
      let eligibleIdx = 0;
      while (eligibleIdx < this.state.reserveQueue.length) {
        const next = this.state.reserveQueue[eligibleIdx]!;
        if (
          alreadyInvitedOrSeated.has(next.personId) ||
          this.capacityTracker.hasActiveCase(next.personId) ||
          this.capacityTracker.isAvailabilityDisabled(next.personId) ||
          now < next.availableFromMs ||
          now > next.availableUntilMs
        ) {
          eligibleIdx += 1;
          continue;
        }
        const notifFailed = this.deps.notificationFailure?.() === true;
        // Slice 7.3.1 Finding 2: Recheck finality IMMEDIATELY after callback before consuming reserve or recording delivery!
        const gate = this.commitBoundaryOrAbort(this.deps.clock.nowMs());
        if (!gate.canCommit) {
          return {
            ok: false,
            reason: gate.result.reason,
            abortedByBoundary: gate.outcome,
            txId: gate.result.txId,
          };
        }
        if (eligibleIdx > 0) {
          this.state.reserveQueue.splice(0, eligibleIdx);
        }
        if (notifFailed) {
          this.recordFailedInvitationDelivery(seatSlotIndex, 'reserve', now);
          return { ok: false, reason: 'retryable_outage:notification_failure' };
        }
        this.state.reserveQueue.shift();
        const effectiveFormationDeadlineMs = recoveringFromOutage
          ? Math.max(
              this.state.formationDeadlineMs ?? now,
              Math.min(this.state.disputeDeadlineMs!, now + PANEL_TIMING_MS.INVITE_EXPIRY_MS),
            )
          : (this.state.formationDeadlineMs ?? this.state.disputeDeadlineMs!);
        this.issueInvitation({
          seatSlotIndex,
          candidate: next,
          role: 'reserve',
          preview: buildInvitePreview(this.state.snapshot, this.state.disputeDeadlineMs!),
          now,
          formationDeadlineMs: effectiveFormationDeadlineMs,
        });
        return { ok: true };
      }

      // Reserve queue depleted: check directory for further domestic eligible candidates before declaring exhaustion
      const extra = selectDomesticReplacement({
        directory: this.deps.directory,
        snapshot: this.state.snapshot,
        excludedPersonIds: alreadyInvitedOrSeated,
        nowMs: now,
        conductLedger: this.deps.conductLedger,
        capacityTracker: this.capacityTracker,
        rng: this.deps.rng,
        randomnessUnavailable: this.deps.randomnessUnavailable?.() ?? false,
        formationAttempts: this.state.seatingRetryCount + 1,
      });
      const postDirGate = this.commitBoundaryOrAbort(this.deps.clock.nowMs());
      if (!postDirGate.canCommit) {
        return {
          ok: false,
          reason: postDirGate.result.reason,
          abortedByBoundary: postDirGate.outcome,
          txId: postDirGate.result.txId,
        };
      }
      if (extra.outcome === 'retryable_outage') {
        this.recordInfrastructureIncident(extra.reason, seatSlotIndex, generation, now);
        return { ok: false, reason: `retryable_outage:${extra.reason}` };
      }
      if (extra.outcome === 'confirmed_shortage') {
        this.resolveInfrastructureIncidentsForScope(
          { seatSlotIndex, generation, excludeNotification: true },
          `slot_${seatSlotIndex}_gen_${generation}_lookup_empty`,
          now,
        );
        return { ok: false, reason: 'pool_exhausted', shortageRecord: extra.shortageRecord };
      }
      const notifFailed = this.deps.notificationFailure?.() === true;
      const postNotifGate = this.commitBoundaryOrAbort(this.deps.clock.nowMs());
      if (!postNotifGate.canCommit) {
        return {
          ok: false,
          reason: postNotifGate.result.reason,
          abortedByBoundary: postNotifGate.outcome,
          txId: postNotifGate.result.txId,
        };
      }
      if (notifFailed) {
        this.recordFailedInvitationDelivery(seatSlotIndex, 'reserve', now);
        return { ok: false, reason: 'retryable_outage:notification_failure' };
      }
      const effectiveFormationDeadlineMs = recoveringFromOutage
        ? Math.max(
            this.state.formationDeadlineMs ?? now,
            Math.min(this.state.disputeDeadlineMs!, now + PANEL_TIMING_MS.INVITE_EXPIRY_MS),
          )
        : (this.state.formationDeadlineMs ?? this.state.disputeDeadlineMs!);
      const issued = this.issueInvitation({
        seatSlotIndex,
        candidate: extra.replacement,
        role: 'reserve',
        preview: buildInvitePreview(this.state.snapshot, this.state.disputeDeadlineMs!),
        now,
        formationDeadlineMs: effectiveFormationDeadlineMs,
      });
      this.resolveInfrastructureIncidentsForScope(
        { seatSlotIndex, generation, excludeNotification: true },
        `slot_${seatSlotIndex}_gen_${generation}_delivered:${issued.inviteId}`,
        now,
      );
      return { ok: true };
    }

    // Replacement flow: query directory for fresh domestic replacement using this slot's own generation!
    const generation = Math.max(2, this.state.slotGenerationBySeat[seatSlotIndex] ?? 2);
    const rep = selectDomesticReplacement({
      directory: this.deps.directory,
      snapshot: this.state.snapshot,
      excludedPersonIds: alreadyInvitedOrSeated,
      nowMs: now,
      conductLedger: this.deps.conductLedger,
      capacityTracker: this.capacityTracker,
      rng: this.deps.rng,
      randomnessUnavailable: this.deps.randomnessUnavailable?.() ?? false,
      formationAttempts: this.state.replacementRetryCount + 1,
    });
    const postDirGate = this.commitBoundaryOrAbort(this.deps.clock.nowMs());
    if (!postDirGate.canCommit) {
      return {
        ok: false,
        reason: postDirGate.result.reason,
        abortedByBoundary: postDirGate.outcome,
        txId: postDirGate.result.txId,
      };
    }
    if (rep.outcome === 'retryable_outage') {
      this.recordInfrastructureIncident(rep.reason, seatSlotIndex, generation, now);
      return { ok: false, reason: `retryable_outage:${rep.reason}` };
    }
    if (rep.outcome === 'confirmed_shortage') {
      this.resolveInfrastructureIncidentsForScope(
        { seatSlotIndex, generation, excludeNotification: true },
        `slot_${seatSlotIndex}_gen_${generation}_lookup_empty`,
        now,
      );
      return { ok: false, reason: 'pool_exhausted', shortageRecord: rep.shortageRecord };
    }
    const notifFailed = this.deps.notificationFailure?.() === true;
    const postNotifGate = this.commitBoundaryOrAbort(this.deps.clock.nowMs());
    if (!postNotifGate.canCommit) {
      return {
        ok: false,
        reason: postNotifGate.result.reason,
        abortedByBoundary: postNotifGate.outcome,
        txId: postNotifGate.result.txId,
      };
    }
    if (notifFailed) {
      this.recordFailedInvitationDelivery(seatSlotIndex, 'replacement', now);
      return { ok: false, reason: 'retryable_outage:notification_failure' };
    }
    const issued = this.issueInvitation({
      seatSlotIndex,
      candidate: rep.replacement,
      role: 'replacement',
      preview: buildInvitePreview(this.state.snapshot, this.state.disputeDeadlineMs!),
      now,
      formationDeadlineMs: this.state.disputeDeadlineMs!,
    });
    this.resolveInfrastructureIncidentsForScope(
      { seatSlotIndex, generation, excludeNotification: true },
      `slot_${seatSlotIndex}_gen_${generation}_delivered:${issued.inviteId}`,
      now,
    );
    return { ok: true };
  }

  private tryShortageFallbackFromInvitations(
    reason: 'documented_2h_formation_unsuccessful' | 'exhausted_eligible_replacements',
    now: number,
    exhaustedShortageRecord?: ShortageRecord,
  ): ActionResult {
    const s = this.state.snapshot;
    const targetCountry = s.workPlace.kind === 'onsite' ? s.workPlace.jobCountry : s.workPlace.hirerCountry;
    const requiredLanguage = s.workPlace.caseLanguage;

    // Evaluate external health callbacks FIRST, then recheck finality gate right before locking Safe fallback!
    const currentNotificationsHealthy = !(this.deps.notificationFailure?.() ?? false);
    const currentRandomnessHealthy = !(this.deps.randomnessUnavailable?.() ?? false);
    const preCommit = this.commitBoundaryOrAbort(this.deps.clock.nowMs());
    if (!preCommit.canCommit) {
      return preCommit.result;
    }

    const hasUnremediatedDeliveryFailure =
      this.state.unremediatedOutageSlots.length > 0 ||
      this.state.invitationHistory.some((h) => h.deliveryStatus !== 'delivered' && !h.remediatedByInviteId);
    const hasOpenIncident = this.state.openInfrastructureIncidentIds.length > 0;
    const notificationsHealthy = currentNotificationsHealthy && !hasUnremediatedDeliveryFailure;
    const directoryHealthy = !this.state.hadDirectoryOrRandomnessOutageInCycle && !hasOpenIncident;
    const randomnessHealthy =
      currentRandomnessHealthy && !this.state.hadDirectoryOrRandomnessOutageInCycle && !hasOpenIncident;
    const observationsComplete = !this.state.hadDirectoryOrRandomnessOutageInCycle && !hasOpenIncident;

    const record: ShortageRecord = {
      policyVersion: s.policyVersion,
      resolverPolicyCommit: s.resolverPolicyCommit,
      targetCountry,
      requiredLanguage,
      requiredMinimumCandidates:
        reason === 'exhausted_eligible_replacements' ? 1 : MIN_INITIAL_DRAW_CANDIDATES,
      stageAggregateCounts:
        exhaustedShortageRecord?.stageAggregateCounts ??
        (reason === 'exhausted_eligible_replacements'
          ? [{ stageIndex: 0, eligibleCount: 0 }]
          : this.state.formationStageCounts.length > 0
            ? this.state.formationStageCounts
            : [{ stageIndex: 0, eligibleCount: 0 }]),
      formationStartedAtMs: this.state.formationStartedAtMs,
      formationDeadlineMs: this.state.formationDeadlineMs,
      disputeOpenedAtMs: this.state.disputedAtMs,
      disputeDeadlineMs: this.state.disputeDeadlineMs,
      formationAttempts: Math.max(1, this.state.seatingRetryCount + this.state.replacementRetryCount + 1),
      currentGeneration: this.state.currentPanelGeneration,
      missingObservationCount: 0,
      specialistOnlyShortfall: false,
      invitationAttempts: [...this.state.invitationHistory],
      infrastructureIncidents: [...this.state.infrastructureIncidents],
      serviceHealth: {
        directoryHealthy,
        randomnessHealthy,
        notificationsHealthy,
        observationsComplete,
      },
      recordedAtMs: now,
      infrastructureHealthy: directoryHealthy && randomnessHealthy && notificationsHealthy && observationsComplete,
      reason,
    };

    const verified = verifyShortageRecord(record, s);
    if (!verified.valid) {
      return { ok: false, reason: `shortage_verification_failed:${verified.reason}` };
    }

    this.cancelPendingFormationAndReserves(now, { releaseAcceptedAndSeated: true, clearPanelSeats: true });
    this.deps.thread.revokeAllSeats(now);
    this.state.shortageRecord = record;
    this.state.authorityMode = 'safe_fallback_locked';
    this.state.fallbackReason =
      reason === 'exhausted_eligible_replacements'
        ? 'post_seating_dropout_shortage'
        : 'confirmed_domestic_shortage';
    this.state.underlyingAdjudicationPhase = 'safe_review';
    if (this.state.pendingReceiptTarget === null) {
      this.state.adjudicationPhase = 'safe_review';
      this.state.status = 'disputed_safe_review';
    }
    this.deps.thread.announceSafeReview(now, this.ensureEvidenceDeadline(now), 'shortage_fallback');
    return { ok: true, replacementOutcome: 'safe_fallback' };
  }

  private statusForAdjudicationPhase(phase: AdjudicationPhase): CaseStatus {
    switch (phase) {
      case 'mutual_settlement':
        return 'disputed_settlement_window';
      case 'seating_retry':
        return 'disputed_seating_retry';
      case 'panel_inviting':
        return 'disputed_panel_inviting';
      case 'panel_voting':
        return 'disputed_panel_voting';
      case 'panel_replacement_pending':
        return 'disputed_panel_replacement_pending';
      case 'safe_review':
        return 'disputed_safe_review';
      case 'ruling_established':
        return 'disputed_pending_receipt';
      case 'finalized':
        return this.state.status;
      case 'pre_dispute':
        return this.state.status;
    }
  }

  private refreshNonWinningTxReceipts(now: number): void {
    for (const tx of this.state.submittedSettlementTxs) {
      if (tx.txId === this.state.verifiedReceiptTxId) {
        tx.reconcileStatus = 'verified';
        continue;
      }
      if (tx.reconcileStatus === 'reverted') continue;
      const receipt = this.chain.readReceipt(tx.txId, now);
      if (receipt.readStatus === 'included_reverted') {
        if (receipt.includedAtMs < tx.submittedAtMs) continue;
        if (
          receipt.revertReason === 'already_settled' &&
          this.state.verifiedIncludedAtMs !== null &&
          receipt.includedAtMs < this.state.verifiedIncludedAtMs
        ) {
          continue;
        }
        tx.reconcileStatus = 'reverted';
        tx.revertReason = receipt.revertReason;
      } else if (receipt.readStatus === 'rpc_unavailable') {
        tx.reconcileStatus = 'unknown_rpc';
      } else if (receipt.readStatus === 'not_found_or_mempool') {
        tx.reconcileStatus = 'pending';
      }
    }
  }

  private ensureEvidenceDeadline(now: number): number {
    if (this.state.evidenceDeadlineMs !== null) {
      return this.state.evidenceDeadlineMs;
    }
    const deadline = Math.min(
      this.state.disputeDeadlineMs!,
      now + this.state.snapshot.syntheticEvidenceWindowMs,
    );
    this.state.evidenceDeadlineMs = deadline;
    return deadline;
  }

  private attemptReplacementForVacantSeats(now: number): ActionResult {
    // Slice 7.3 Invariants 1 & 2: Never issue replacement invitations or lock Safe fallback while settled/uncertain!
    const boundary = this.observeAuthoritativeBoundary(now);
    if (boundary.outcome === 'settled') {
      return { ok: false, reason: boundary.reason, txId: boundary.txId };
    }
    if (boundary.outcome === 'unknown') {
      return { ok: false, reason: boundary.reason, replacementOutcome: 'retryable_outage' };
    }

    const vacantIndices: number[] = [];
    for (let i = 0; i < this.state.panelSeats.length; i += 1) {
      if (this.state.panelSeats[i]!.seatStatus === 'replacement_pending') {
        const alreadyHasPendingInvite = this.state.activeInvitations.some(
          (inv) => inv.seatSlotIndex === i && inv.response === 'pending',
        );
        if (!alreadyHasPendingInvite) {
          vacantIndices.push(i);
        }
      }
    }
    if (vacantIndices.length === 0) {
      const stillVacant = this.state.panelSeats.some((s) => s.seatStatus !== 'active');
      if (!stillVacant) {
        this.state.adjudicationPhase = 'panel_voting';
        this.state.underlyingAdjudicationPhase = 'panel_voting';
        this.state.status = 'disputed_panel_voting';
        return { ok: true, replacementOutcome: 'replaced' };
      }
      return { ok: true, replacementOutcome: 'inviting' };
    }

    for (const idx of vacantIndices) {
      const promoted = this.promoteNextCandidateForSlot(idx, 'replacement', now);
      if (promoted.abortedByBoundary) {
        return {
          ok: false,
          reason: promoted.reason,
          ...(promoted.txId ? { txId: promoted.txId } : {}),
          ...(promoted.abortedByBoundary === 'unknown' ? { replacementOutcome: 'retryable_outage' as const } : {}),
        };
      }
      if (!promoted.ok) {
        if (promoted.reason?.startsWith('retryable_outage:')) {
          this.state.replacementRetryCount += 1;
          this.state.adjudicationPhase = 'panel_replacement_pending';
          this.state.underlyingAdjudicationPhase = 'panel_replacement_pending';
          this.state.status = 'disputed_panel_replacement_pending';
          return {
            ok: true,
            reason: promoted.reason,
            replacementOutcome: 'retryable_outage',
          };
        }
        if (promoted.reason === 'pool_exhausted') {
          return this.tryShortageFallbackFromInvitations('exhausted_eligible_replacements', now, promoted.shortageRecord);
        }
      }
    }

    this.state.adjudicationPhase = 'panel_replacement_pending';
    this.state.underlyingAdjudicationPhase = 'panel_replacement_pending';
    this.state.status = 'disputed_panel_replacement_pending';
    return { ok: true, replacementOutcome: 'inviting' };
  }

  private submitCandidateSettlementTx(input: {
    readonly kind: Exclude<SettlementTxKind, 'dispute_timeout_claim'>;
    readonly targetStatus: 'settled_by_agreement' | 'resolved_panel' | 'resolved_safe';
    readonly workerShareBps: WorkerShareBps;
    readonly expectedLedger: PayoutLedger;
    readonly executionDeadlineMs: number;
    readonly agreementNonce?: number;
    readonly now: number;
  }): string {
    this.state.pendingReceiptTarget = {
      targetStatus: input.targetStatus,
      kind: input.kind,
      workerShareBps: input.workerShareBps,
      expectedLedger: input.expectedLedger,
      establishedAtMs: input.now,
      executionDeadlineMs: input.executionDeadlineMs,
      ...(input.agreementNonce !== undefined ? { agreementNonce: input.agreementNonce } : {}),
    };
    const txId = this.chain.submitTx({
      escrowId: this.state.snapshot.escrowId,
      kind: input.kind,
      targetStatus: input.targetStatus,
      workerShareBps: input.workerShareBps,
      ledger: input.expectedLedger,
      disputeDeadlineMs: this.state.disputeDeadlineMs!,
      executionDeadlineMs: input.executionDeadlineMs,
      submittedAtMs: input.now,
    });
    this.state.submittedSettlementTxs.push({
      txId,
      kind: input.kind,
      targetStatus: input.targetStatus,
      workerShareBps: input.workerShareBps,
      expectedLedger: input.expectedLedger,
      submittedAtMs: input.now,
      reconcileStatus: 'pending',
    });
    this.state.adjudicationPhase = 'ruling_established';
    this.state.settlementObservation = 'pending_receipt';
    this.state.status = 'disputed_pending_receipt';
    return txId;
  }

  private finalizeFromAuthoritativeChainWinner(input: {
    readonly escrowId: string;
    readonly txId: string;
    readonly targetStatus: TerminalDisputeStatus;
    readonly workerShareBps: WorkerShareBps;
    readonly ledger: PayoutLedger;
    readonly includedAtMs: number;
    readonly observedAtMs: number;
  }): ActionResult {
    if (input.escrowId !== this.state.snapshot.escrowId) {
      return { ok: false, reason: 'escrow_mismatch' };
    }
    if (this.state.snapshot.isCofferdamFunded) {
      return { ok: false, reason: 'own_job_excluded' };
    }
    const deadline = this.state.disputeDeadlineMs;
    if (deadline === null) return { ok: false, reason: 'not_disputed' };
    if (input.includedAtMs > input.observedAtMs) {
      return { ok: false, reason: 'invalid_chronology_included_after_observed' };
    }
    const trackedWinner = this.state.submittedSettlementTxs.find((tx) => tx.txId === input.txId);
    if (trackedWinner && input.includedAtMs < trackedWinner.submittedAtMs) {
      return { ok: false, reason: 'invalid_chronology_included_before_submitted' };
    }
    if (!VALID_SHARES.has(input.workerShareBps)) {
      return { ok: false, reason: 'invalid_worker_share' };
    }

    const winningReceipt = this.chain.readReceipt(input.txId, input.observedAtMs);
    if (
      winningReceipt.readStatus !== 'included_success' ||
      winningReceipt.txId !== input.txId ||
      winningReceipt.escrowId !== input.escrowId ||
      winningReceipt.targetStatus !== input.targetStatus ||
      winningReceipt.workerShareBps !== input.workerShareBps ||
      winningReceipt.includedAtMs !== input.includedAtMs ||
      !ledgersEqual(winningReceipt.ledger, input.ledger)
    ) {
      return { ok: false, reason: 'authoritative_receipt_verification_failed' };
    }

    if (
      input.targetStatus === 'resolved_panel' &&
      (this.state.snapshot.resolverPhase === 'launch_safe_only' ||
        this.state.authorityMode === 'safe_launch_locked' ||
        this.state.authorityMode === 'safe_fallback_locked')
    ) {
      return { ok: false, reason: 'resolver_authority_mismatch' };
    }
    if (input.targetStatus === 'resolved_safe' && this.state.authorityMode === 'panel_active') {
      return { ok: false, reason: 'resolver_authority_mismatch' };
    }

    // Slice 7.1 Important 1 & 2: Verify settled_by_agreement against authoritative chain registration & T+50h cutoff
    if (input.targetStatus === 'settled_by_agreement') {
      const regRead = this.chain.readRegisteredAgreement(input.escrowId, input.observedAtMs);
      if (regRead.readStatus !== 'found') {
        return {
          ok: false,
          reason:
            regRead.readStatus === 'ambiguous'
              ? regRead.reason
              : 'authoritative_agreement_registration_missing_or_unavailable',
        };
      }
      const authReg = regRead.record;
      const graceCutoff = this.state.agreementExecutionDeadlineMs ?? authReg.executionDeadlineMs;
      if (input.includedAtMs > graceCutoff || input.includedAtMs > authReg.executionDeadlineMs) {
        return { ok: false, reason: 'agreement_included_after_grace_cutoff' };
      }
      if (input.workerShareBps !== authReg.workerShareBps) {
        return { ok: false, reason: 'agreement_share_mismatch_with_authoritative_registration' };
      }
      this.state.registeredAgreement = authReg;
    } else if (input.targetStatus === 'timed_out_worker_paid') {
      if (input.workerShareBps !== 10000) {
        return { ok: false, reason: 'timeout_worker_share_must_be_10000' };
      }
      if (input.includedAtMs <= deadline) {
        return { ok: false, reason: 'timeout_included_before_deadline' };
      }
    } else if (input.includedAtMs > deadline) {
      return { ok: false, reason: 'ruling_included_after_deadline' };
    } else {
      // Slice 7.2 Finding 1: Defense-in-depth — a ruling can never win during an active registered agreement's grace
      const regRead = this.chain.readRegisteredAgreement(input.escrowId, input.observedAtMs);
      if (regRead.readStatus === 'rpc_unavailable' || regRead.readStatus === 'ambiguous') {
        return { ok: false, reason: 'authoritative_agreement_check_unavailable' };
      }
      if (regRead.readStatus === 'found' && !regRead.record.executed) {
        const graceCutoff = Math.min(
          deadline,
          this.state.agreementExecutionDeadlineMs ?? regRead.record.executionDeadlineMs,
          regRead.record.executionDeadlineMs,
        );
        if (regRead.record.registeredAtMs <= input.includedAtMs && input.includedAtMs <= graceCutoff) {
          return { ok: false, reason: 'ruling_violated_agreement_priority' };
        }
      }
    }

    const expectedLedger = computeExpectedDisputeLedger(
      this.state.snapshot,
      input.targetStatus,
      input.workerShareBps,
    );
    if (!ledgersEqual(input.ledger, expectedLedger)) {
      return { ok: false, reason: 'authoritative_ledger_mismatch' };
    }

    // For panel/Safe rulings, verify against established ruling target; for settled_by_agreement,
    // authoritative on-chain registration above already supersedes any stale local cache!
    if (
      input.targetStatus !== 'timed_out_worker_paid' &&
      input.targetStatus !== 'settled_by_agreement' &&
      this.state.pendingReceiptTarget !== null
    ) {
      const target = this.state.pendingReceiptTarget;
      if (
        input.targetStatus !== target.targetStatus ||
        input.workerShareBps !== target.workerShareBps ||
        !ledgersEqual(input.ledger, target.expectedLedger)
      ) {
        return { ok: false, reason: 'authoritative_outcome_conflicts_with_established_ruling' };
      }
    }

    // Slice 7.3.1 Finding 1: Discard withheld party submissions on verified terminal settlement WITHOUT publishing to reviewers!
    this.state.withheldPartySubmissions = [];

    // Slice 7.2 Finding 2: Cancel all outstanding invitations & clear reserve work on terminal settlement,
    // release all seated/accepted capacity, revoke case access, and lock underlyingAdjudicationPhase!
    this.cancelPendingFormationAndReserves(input.observedAtMs, {
      releaseAcceptedAndSeated: true,
      clearPanelSeats: input.targetStatus !== 'resolved_panel',
    });

    this.state.verifiedReceiptTxId = input.txId;
    this.state.verifiedWorkerShareBps = input.workerShareBps;
    this.state.verifiedIncludedAtMs = input.includedAtMs;
    this.state.verifiedObservedAtMs = input.observedAtMs;
    this.state.status = input.targetStatus;
    this.state.adjudicationPhase = 'finalized';
    this.state.underlyingAdjudicationPhase = 'finalized';
    if (input.targetStatus !== 'resolved_panel' && input.targetStatus !== 'resolved_safe') {
      this.state.authorityMode = 'none';
    }
    this.state.settlementObservation = 'verified_final';
    this.state.finalLedger = input.ledger;
    this.state.pendingReceiptTarget = null;
    this.state.resolvedAtMs = input.includedAtMs;

    this.refreshNonWinningTxReceipts(input.observedAtMs);

    if (input.targetStatus === 'settled_by_agreement' || input.targetStatus === 'timed_out_worker_paid') {
      this.state.adverseRecordForHirer = false;
      this.state.adverseRecordForWorker = false;
    } else {
      this.state.adverseRecordForWorker = input.workerShareBps < 5000;
      this.state.adverseRecordForHirer = input.workerShareBps > 5000;
    }

    // Slice 7.1 Important 5: Confirm existing provisional reward ledger on resolved_panel,
    // preserving any timely 3rd-seat compensation vote cast while receipt was pending;
    // void reward ledger completely on any non-panel winning path (e.g. timeout)!
    let compensationException:
      | { readonly seatLabel: SeatLabel; readonly caseViewToken: string; readonly expiresAtMs: number }
      | undefined;

    if (input.targetStatus === 'resolved_panel') {
      if (this.state.resolverRewardLedger) {
        this.state.resolverRewardLedger.settlementConfirmed = true;
        const rs = this.state.resolverRewardLedger.reservedSeat;
        if (rs && rs.compensationVoteBps === null && input.observedAtMs <= rs.voteDeadlineMs) {
          compensationException = {
            seatLabel: rs.seatLabel,
            caseViewToken: rs.caseViewToken,
            expiresAtMs: rs.voteDeadlineMs,
          };
        }
      }
    } else {
      // Timeout, mutual agreement, or Safe ruling won -> ZERO panel fee!
      this.state.resolverRewardLedger = null;
    }

    this.deps.thread.closeCaseAccess(input.observedAtMs, input.targetStatus, compensationException);
    return { ok: true, txId: input.txId };
  }
}
