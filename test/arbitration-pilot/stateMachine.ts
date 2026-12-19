// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Deterministic offline One-Off escrow + arbitration state machine (decisions 0110, 0130, 0142).
// Slice 6.2 hardened:
// 1. Two matching valid votes establish the ruling immediately (0142 §5); 2 different wait for 3rd;
//    3 different use middle vote; late votes cannot alter an established ruling.
// 2. Recusal immediately revokes case-view access & voting authority (`disputed_panel_replacement_pending`),
//    invalidates departing seat's unfinalized vote, preserves unaffected votes, and never restores on restart.
// 3. Authoritative persisted `evidenceDeadlineMs` (<= `disputeDeadlineMs`), inclusive for both parties,
//    preserved across restarts, replacements, and Safe fallback.
// 4. Settlement reconciliation before timeout: distinguishes submission, inclusion (`includedAtMs`),
//    observation (`observedAtMs`), verified revert, RPC outage (`disputed_settlement_uncertain`),
//    and ruling-vs-timeout settlement races.

import { keccak256, toBytes } from 'viem';

import type { FakeCaseThreadSink, SeatLabel } from './caseThreadSink.ts';
import type { ArbiterConductLedger } from './conductLedger.ts';
import { floorBps } from './marketQuote.ts';
import { PANEL_TIMING_MS, selectDomesticPanel, selectDomesticReplacement } from './panelSelector.ts';
import { FakeEscrowSettlementChain, type ChainRevertReason } from './settlementChain.ts';
import {
  ALLOWED_WORKER_SHARES_BPS,
  type CandidateDirectory,
  type EvidenceSubmissionInput,
  type ExceptionalReviewGround,
  type ExceptionalReviewRecord,
  type FakeClock,
  type FallbackReason,
  type FrozenEscrowPolicySnapshot,
  type MutualAgreementRegistrationInput,
  type PayoutLedger,
  type PilotCaseMetrics,
  type RegisteredMutualAgreement,
  type SafeApprovalInput,
  type SettlementReceipt,
  type SettlementTxKind,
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
      readonly voteBps: WorkerShareBps | null;
      /** O4.7 C: per-seat 24h vote deadline from later of seating & rebuttal closure, bounded by disputeDeadlineMs. */
      readonly voteDeadlineMs: number;
    }
  | {
      readonly seatLabel: SeatLabel;
      readonly seatStatus: 'replacement_pending';
      readonly candidateId: null;
      readonly personId: null;
      readonly caseViewToken: null;
      readonly voteBps: null;
      readonly voteDeadlineMs: null;
    };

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
 * after `CofferdamWorkEscrow` settles once.
 * - `perSeatAllocation = floor(totalDepositHeld / 3)`.
 * - Conservative `roundingDust = totalDepositHeld - 3 * perSeatAllocation` returned to `refundTo`.
 * - On an early 2-of-3 majority, `2 * perSeatAllocation` accrues immediately and `1 * perSeatAllocation`
 *   stays in `reservedPendingLiability` through the unvoted 3rd seat's original `voteDeadlineMs`.
 * - Unearned shares + dust return to `refundTo` (never redistributed).
 */
export interface ResolverSeatRewardLedger {
  readonly totalDepositHeld: bigint;
  readonly perSeatAllocation: bigint;
  readonly roundingDust: bigint;
  earnedSeatLabels: SeatLabel[];
  reservedSeat: {
    readonly seatLabel: SeatLabel;
    readonly caseViewToken: string;
    readonly voteDeadlineMs: number;
    compensationVoteBps: WorkerShareBps | null;
  } | null;
  reservedPendingLiability: bigint;
  paidToArbiters: bigint;
  unearnedReturnedToRefundTo: bigint;
  dustReturnedToRefundTo: bigint;
  finalized: boolean;
  finalizedAtMs: number | null;
}

/** O4.12 C: Helper to build a valid simulated vote eligibility proof. */
export function createSimulatedVoteProof(
  escrowId: string,
  seatLabel: SeatLabel,
  caseViewToken: string,
): VoteEligibilityProof {
  return {
    escrowId,
    seatLabel,
    commitmentHash: keccak256(toBytes(`${escrowId}:${seatLabel}:${caseViewToken}`)),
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
  settlementObservation: SettlementObservationState;
  checkedInAtMs: number | null;
  checkInScanCommit: string | null;
  checkOutScanCommit: string | null;
  disputedAtMs: number | null;
  settlementDeadlineMs: number | null;
  agreementExecutionDeadlineMs: number | null;
  evidenceDeadlineMs: number | null;
  rebuttalDeadlineMs: number | null;
  disputeDeadlineMs: number | null;
  registeredAgreement: RegisteredMutualAgreement | null;
  evidenceRecordRevision: number;
  earlyCompletionWaivers: { hirerRevision: number | null; workerRevision: number | null };
  responseOpportunityDenied: boolean;
  responseDenialReason: string | null;
  authorityMode: ResolverAuthorityMode;
  fallbackReason: FallbackReason;
  seatedAtMs: number | null;
  selectionRingExpandedTo: number | null;
  seatingRetryCount: number;
  replacementRetryCount: number;
  excludedPersonIds: string[];
  panelSeats: PanelSeatRecord[];
  panelReserveIds: string[];
  specialistSeated: boolean;
  specialistUnavailableDisclosed: boolean;
  shortageRecord: ShortageRecord | null;
  panelDecisionKind: 'none' | 'unanimous' | 'majority' | 'middle_vote';
  pendingSettlementProposal: { readonly proposer: 'hirer' | 'worker'; readonly shareBps: WorkerShareBps } | null;
  safeApprovals: { readonly signerId: string; readonly shareBps: WorkerShareBps }[];
  pendingReceiptTarget:
    | {
        readonly targetStatus: 'settled_by_agreement' | 'resolved_panel' | 'resolved_safe';
        readonly kind: Exclude<SettlementTxKind, 'dispute_timeout_claim'>;
        readonly workerShareBps: WorkerShareBps;
        readonly expectedLedger: PayoutLedger;
        readonly establishedAtMs: number;
      }
    | null;
  submittedSettlementTxs: SubmittedSettlementTxRecord[];
  finalLedger: PayoutLedger | null;
  /** O4.9 C [DESIGN PROPOSAL]: separate resolver-side seat reward ledger (populated on `resolved_panel`). */
  resolverRewardLedger: ResolverSeatRewardLedger | null;
  /** O4.13 C: free 30-day exceptional post-settlement review records. */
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
  readonly replacementOutcome?: 'replaced' | 'retryable_outage' | 'safe_fallback';
}

export interface PilotDeps {
  readonly clock: FakeClock;
  readonly directory: CandidateDirectory;
  readonly thread: FakeCaseThreadSink;
  readonly authorizedSafeSigners: readonly string[]; // 2-of-3 Safe signer IDs
  readonly chain?: FakeEscrowSettlementChain;
  readonly conductLedger?: ArbiterConductLedger;
  readonly rng?: SimulationRng;
  readonly randomnessUnavailable?: () => boolean;
  /** O4.12 C: when true, every panel & compensation-only vote must supply a valid VoteEligibilityProof. */
  readonly requireVoteProof?: boolean;
}

const VALID_SHARES = new Set<number>(ALLOWED_WORKER_SHARES_BPS);

export function createPilotCase(snapshot: FrozenEscrowPolicySnapshot): PilotCaseState {
  return {
    snapshot,
    status: 'active_pre_checkin',
    adjudicationPhase: 'pre_dispute',
    settlementObservation: 'idle',
    checkedInAtMs: null,
    checkInScanCommit: null,
    checkOutScanCommit: null,
    disputedAtMs: null,
    settlementDeadlineMs: null,
    agreementExecutionDeadlineMs: null,
    evidenceDeadlineMs: null,
    rebuttalDeadlineMs: null,
    disputeDeadlineMs: null,
    registeredAgreement: null,
    evidenceRecordRevision: 0,
    earlyCompletionWaivers: { hirerRevision: null, workerRevision: null },
    responseOpportunityDenied: false,
    responseDenialReason: null,
    authorityMode: 'none',
    fallbackReason: 'none',
    seatedAtMs: null,
    selectionRingExpandedTo: null,
    seatingRetryCount: 0,
    replacementRetryCount: 0,
    excludedPersonIds: [],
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
  return JSON.parse(raw, (_key, value: unknown) => {
    if (typeof value === 'string' && value.startsWith('bigint:')) {
      return BigInt(value.slice('bigint:'.length));
    }
    return value;
  }) as PilotCaseState;
}

export type PanelVoteEvaluation =
  | { readonly status: 'incomplete' }
  | {
      readonly status: 'decided';
      readonly decidedShareBps: WorkerShareBps;
      readonly kind: 'unanimous' | 'majority' | 'middle_vote';
    };

/**
 * Evaluates independent panel votes per decision 0142 §5 & 0130 rule 4:
 * - 0 or 1 vote: incomplete (unresolved).
 * - 2 matching votes: immediately establishes the ruling (`majority`).
 * - 2 different votes: incomplete (requires 3rd vote).
 * - 3 votes: unanimous / 2-of-3 majority / middle vote when all 3 differ.
 */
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

/**
 * Recomputes the exact 5-component payout ledger from frozen funded terms.
 * Conservation alone is insufficient: every component must match the authoritative rule.
 */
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
  public state: PilotCaseState;

  constructor(state: PilotCaseState, deps: PilotDeps) {
    this.state = state;
    this.deps = deps;
    this.chain = deps.chain ?? new FakeEscrowSettlementChain();
  }

  // ── Pre-dispute One-Off operational clocks (0130 & 0142 §3) ───────────────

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

  witnessCheckIn(scanCommit: string): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.status !== 'active_pre_checkin' || this.state.checkedInAtMs !== null) {
      return { ok: false, reason: 'already_checked_in_or_closed' };
    }
    if (now > s.jobStartTimeMs + s.checkInTimeoutMs) {
      return { ok: false, reason: 'checkin_deadline_passed' };
    }
    if (!scanCommit || scanCommit === '0x00') {
      return { ok: false, reason: 'missing_scan_commit' };
    }
    this.state.checkedInAtMs = now;
    this.state.checkInScanCommit = scanCommit;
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

  witnessCheckOut(scanCommit: string): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.status !== 'checked_in' || this.state.checkedInAtMs === null) {
      return { ok: false, reason: 'not_checked_in' };
    }
    if (!scanCommit || scanCommit === '0x00') {
      return { ok: false, reason: 'missing_scan_commit' };
    }
    const ledger: PayoutLedger = {
      workerCredit: s.payAmount,
      refundToCredit: s.disputeDepositFunded,
      feePayeeCredit: s.protocolFeeFunded,
      panelFeeCredit: 0n,
      safeFeeCredit: 0n,
    };
    assertConservation(s, ledger);
    this.state.checkOutScanCommit = scanCommit;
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

  openDispute(party: 'hirer' | 'worker'): ActionResult {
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
    this.state.status = 'disputed_settlement_window';
    this.state.adjudicationPhase = 'mutual_settlement';
    this.state.settlementObservation = 'idle';
    this.state.disputedAtMs = now;
    this.state.settlementDeadlineMs = now + s.mutualSettlementWindowMs;
    this.state.agreementExecutionDeadlineMs =
      this.state.settlementDeadlineMs + s.agreementExecutionGraceMs;
    this.state.disputeDeadlineMs = now + s.disputeWindowMs; // Original deadline fixed, NEVER extended!
    // O5 C: Anchor evidence (T+96h) and rebuttal (T+120h) to confirmed dispute time T, bounded by disputeDeadlineMs
    this.state.evidenceDeadlineMs = Math.min(
      this.state.disputeDeadlineMs,
      this.state.settlementDeadlineMs + s.syntheticEvidenceWindowMs,
    );
    this.state.rebuttalDeadlineMs = Math.min(
      this.state.disputeDeadlineMs,
      this.state.evidenceDeadlineMs + s.rebuttalWindowMs,
    );
    return { ok: true };
  }

  proposeMutualSettlement(proposer: 'hirer' | 'worker', shareBps: WorkerShareBps): ActionResult {
    const now = this.deps.clock.nowMs();
    if (this.state.status !== 'disputed_settlement_window' || this.state.settlementDeadlineMs === null) {
      return { ok: false, reason: 'not_in_settlement_window' };
    }
    if (now > this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'settlement_window_elapsed' };
    }
    if (!VALID_SHARES.has(shareBps)) return { ok: false, reason: 'invalid_share_step' };
    this.state.pendingSettlementProposal = { proposer, shareBps };
    return { ok: true };
  }

  acceptMutualSettlement(acceptor: 'hirer' | 'worker'): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (this.state.status !== 'disputed_settlement_window' || this.state.settlementDeadlineMs === null) {
      return { ok: false, reason: 'not_in_settlement_window' };
    }
    if (now > this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'settlement_window_elapsed' };
    }
    const prop = this.state.pendingSettlementProposal;
    if (!prop) return { ok: false, reason: 'no_open_proposal' };
    if (prop.proposer === acceptor) return { ok: false, reason: 'cannot_self_accept' };

    const workerCredit = floorBps(s.payAmount, prop.shareBps);
    const feePayeeCredit = floorBps(workerCredit, s.protocolFeeBps);
    // Ruled O2 A: zero resolver fee on mutual settlement, full deposit returned to refundTo
    const refundToCredit = s.expectedTotalFunded - workerCredit - feePayeeCredit;
    const ledger: PayoutLedger = {
      workerCredit,
      refundToCredit,
      feePayeeCredit,
      panelFeeCredit: 0n,
      safeFeeCredit: 0n,
    };
    assertConservation(s, ledger);

    const txId = this.submitCandidateSettlementTx({
      kind: 'mutual_settlement',
      targetStatus: 'settled_by_agreement',
      workerShareBps: prop.shareBps,
      expectedLedger: ledger,
      executionDeadlineMs: this.state.agreementExecutionDeadlineMs ?? this.state.disputeDeadlineMs!,
      now,
    });
    return { ok: true, txId };
  }

  /**
   * O7 B2 [DESIGN PROPOSAL]: Registers a dual-signed mutual agreement commitment on chain
   * through `T + 48h` inclusive (`settlementDeadlineMs`), providing independently verifiable
   * block-time proof of timely mutual consent. Strictly higher `agreementNonce` supersedes
   * an unexecuted registration before `T + 48h`.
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
    if (!input.funderSig || !input.workerSig || input.funderSig === input.workerSig) {
      return { ok: false, reason: 'dual_distinct_party_signatures_required' };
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
    return { ok: true };
  }

  /**
   * O7 B2 [DESIGN PROPOSAL]: Permissionless `settleByAgreement()` execution of a timely
   * registered mutual agreement through `T + 50h` inclusive (`agreementExecutionDeadlineMs`).
   * Reconciles authoritative chain state first (preserving Slice 6.3.1 invariants).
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

    const reg =
      this.chain.readRegisteredAgreement(s.escrowId, now) ?? this.state.registeredAgreement;
    if (!reg) {
      return { ok: false, reason: 'no_registered_agreement' };
    }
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
      now,
    });
    return { ok: true, txId };
  }

  /**
   * O5 C: Explicit early completion waiver by hirer or worker against the identical frozen
   * evidence record after the 48h mandatory settlement period. Silence never waives; any new
   * accepted submission voids earlier waivers.
   */
  authorizeEarlyCompletion(party: 'hirer' | 'worker', expectedRevision: number): ActionResult {
    const now = this.deps.clock.nowMs();
    if (this.state.settlementDeadlineMs === null || this.state.disputeDeadlineMs === null) {
      return { ok: false, reason: 'not_disputed' };
    }
    if (now <= this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'settlement_window_open' };
    }
    if (now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }
    if (expectedRevision !== this.state.evidenceRecordRevision) {
      return { ok: false, reason: 'stale_evidence_record_revision' };
    }
    if (party === 'hirer') {
      this.state.earlyCompletionWaivers.hirerRevision = expectedRevision;
    } else {
      this.state.earlyCompletionWaivers.workerRevision = expectedRevision;
    }
    return { ok: true };
  }

  /** O5 C: Material denial of response opportunity blocks adjudication while preserving worker timeout. */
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
    return (
      this.state.earlyCompletionWaivers.hirerRevision === rev &&
      this.state.earlyCompletionWaivers.workerRevision === rev
    );
  }

  /** O7 B2: During `(T + 48h, T + 50h]` grace, a timely registered unexecuted agreement blocks adjudication. */
  hasBlockingPendingAgreement(nowMs: number): boolean {
    const reg = this.state.registeredAgreement;
    if (!reg || reg.executed) return false;
    return nowMs <= reg.executionDeadlineMs;
  }

  tickMinuteWatch(): ActionResult {
    const now = this.deps.clock.nowMs();
    if (this.state.disputedAtMs === null || this.state.disputeDeadlineMs === null) {
      return { ok: true };
    }
    if (isTerminalDisputeStatus(this.state.status)) {
      return { ok: true };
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
    return { ok: true };
  }

  /**
   * Opens adjudication after the 48h mutual settlement window and persists `evidenceDeadlineMs`
   * once (never exceeding `disputeDeadlineMs`, never silently reset or extended).
   */
  beginAdjudication(): ActionResult {
    const now = this.deps.clock.nowMs();
    const s = this.state.snapshot;
    if (s.isCofferdamFunded) return { ok: false, reason: 'own_job_excluded' };
    if (this.state.settlementDeadlineMs === null || this.state.disputeDeadlineMs === null) {
      return { ok: false, reason: 'not_disputed' };
    }
    if (now <= this.state.settlementDeadlineMs) {
      return { ok: false, reason: 'settlement_window_open' };
    }
    if (now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }
    if (
      this.state.status !== 'disputed_settlement_window' &&
      this.state.status !== 'disputed_seating_retry'
    ) {
      return { ok: false, reason: 'adjudication_already_started_or_closed' };
    }

    if (s.resolverPhase === 'launch_safe_only') {
      const evidenceDeadlineMs = this.ensureEvidenceDeadline(now);
      this.state.authorityMode = 'safe_launch_locked';
      this.state.fallbackReason = 'launch_safe_only';
      this.state.adjudicationPhase = 'safe_review';
      this.state.status = 'disputed_safe_review';
      this.deps.thread.announceSafeReview(now, evidenceDeadlineMs, 'launch');
      return { ok: true };
    }

    const selection = selectDomesticPanel({
      directory: this.deps.directory,
      snapshot: s,
      excludedPersonIds: new Set(this.state.excludedPersonIds),
      nowMs: now,
      conductLedger: this.deps.conductLedger,
      rng: this.deps.rng,
      randomnessUnavailable: this.deps.randomnessUnavailable?.() ?? false,
      formationAttempts: this.state.seatingRetryCount + 1,
    });

    if (selection.outcome === 'retryable_outage') {
      this.state.seatingRetryCount += 1;
      this.state.adjudicationPhase = 'seating_retry';
      this.state.status = 'disputed_seating_retry';
      return { ok: false, reason: `retryable_outage:${selection.reason}` };
    }

    const evidenceDeadlineMs = this.ensureEvidenceDeadline(now);

    if (selection.outcome === 'confirmed_shortage') {
      this.state.authorityMode = 'safe_fallback_locked';
      this.state.selectionRingExpandedTo = selection.expandedToRingIndex;
      this.state.shortageRecord = selection.shortageRecord;
      this.state.fallbackReason =
        selection.reason === 'insufficient_language_matches'
          ? 'confirmed_language_shortage'
          : 'confirmed_domestic_shortage';
      this.state.adjudicationPhase = 'safe_review';
      this.state.status = 'disputed_safe_review';
      this.deps.thread.announceSafeReview(now, evidenceDeadlineMs, 'shortage_fallback');
      return { ok: true };
    }

    this.deps.thread.registerForbiddenIdentifiers(
      selection.selected.flatMap((c) => [c.privateHandle, c.privateInboxId, c.privateAddress]),
    );
    const tokens = this.deps.thread.seatAnonymousPanel(now, evidenceDeadlineMs);
    const seatVoteDeadlineMs = Math.min(
      this.state.disputeDeadlineMs,
      Math.max(now, this.state.rebuttalDeadlineMs ?? evidenceDeadlineMs) + PANEL_TIMING_MS.SEAT_VOTE_DEADLINE_MS,
    );
    this.state.authorityMode = 'panel_active';
    this.state.seatedAtMs = now;
    this.state.selectionRingExpandedTo = selection.expandedToRingIndex;
    this.state.specialistSeated = selection.specialistSeated;
    this.state.specialistUnavailableDisclosed = selection.specialistUnavailableDisclosed;
    this.state.panelReserveIds = selection.reserves.map((r) => r.candidateId);
    this.state.panelSeats = selection.selected.map((candidate, idx) => ({
      seatLabel: tokens[idx]!.seatLabel,
      seatStatus: 'active',
      candidateId: candidate.candidateId,
      personId: candidate.personId,
      caseViewToken: tokens[idx]!.caseViewToken,
      voteBps: null,
      voteDeadlineMs: seatVoteDeadlineMs,
    }));
    this.state.adjudicationPhase = 'panel_voting';
    this.state.status = 'disputed_panel_voting';
    return { ok: true };
  }

  /**
   * O5 C: Enforces authoritative `evidenceDeadlineMs` (`T + 96h`) and `rebuttalDeadlineMs` (`T + 120h`)
   * identically for both parties. Rebuttal rejects new substantive exhibits. Any accepted submission
   * increments `evidenceRecordRevision` and voids prior early-completion waivers.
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
    if (
      this.state.status !== 'disputed_panel_voting' &&
      this.state.status !== 'disputed_panel_replacement_pending' &&
      this.state.status !== 'disputed_safe_review'
    ) {
      return { ok: false, reason: 'case_not_accepting_evidence' };
    }
    const res = this.deps.thread.submitEvidence(input, now);
    if (!res.accepted) {
      return { ok: false, reason: res.reason ?? 'evidence_rejected' };
    }
    // O5 C: Any new accepted submission voids earlier early-completion readiness
    this.state.evidenceRecordRevision += 1;
    this.state.earlyCompletionWaivers = { hirerRevision: null, workerRevision: null };
    return { ok: true };
  }

  /**
   * Finding 2: Immediately revokes the departing arbiter's case-view access & voting authority,
   * invalidates their unfinalized vote, preserves valid votes on unaffected seats, and enters
   * `disputed_panel_replacement_pending` before attempting domestic replacement.
   * Rejects recusal if a ruling is already established.
   */
  recusePanelSeat(seatLabel: SeatLabel): ActionResult {
    const now = this.deps.clock.nowMs();
    if (this.state.pendingReceiptTarget !== null || isTerminalDisputeStatus(this.state.status)) {
      return { ok: false, reason: 'ruling_already_established' };
    }
    if (
      (this.state.status !== 'disputed_panel_voting' &&
        this.state.status !== 'disputed_panel_replacement_pending') ||
      this.state.authorityMode !== 'panel_active'
    ) {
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

    // 1. Immediate, irreversible revocation BEFORE any directory lookup
    if (!this.state.excludedPersonIds.includes(leaving.personId)) {
      this.state.excludedPersonIds.push(leaving.personId);
    }
    this.deps.thread.revokeSeat(seatLabel, now);
    this.state.panelSeats[idx] = {
      seatLabel,
      seatStatus: 'replacement_pending',
      candidateId: null,
      personId: null,
      caseViewToken: null,
      voteBps: null,
      voteDeadlineMs: null,
    };
    this.state.adjudicationPhase = 'panel_replacement_pending';
    this.state.status = 'disputed_panel_replacement_pending';

    // 2. Attempt domestic replacement (outage stays replacement_pending, never restores revoked seat!)
    return this.attemptReplacementForVacantSeats(now);
  }

  /** Retries domestic replacement for any `replacement_pending` seat after a transient outage. */
  retryPanelReplacement(): ActionResult {
    const now = this.deps.clock.nowMs();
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
   * Finding 1: Three distinct eligible arbiters must be seated before voting (`disputed_panel_voting`).
   * Two matching valid votes establish the ruling immediately (`disputed_pending_receipt`);
   * two different votes require the 3rd vote; three different votes use the middle vote.
   * Subsequent late votes cannot alter an established ruling.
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
    if (this.hasBlockingPendingAgreement(now)) {
      return { ok: false, reason: 'pending_mutual_agreement_blocks_adjudication' };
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

    // O4.12 C: Fail closed on missing or invalid simulated private vote proof
    if (this.deps.requireVoteProof || input.proof !== undefined) {
      const expected = createSimulatedVoteProof(s.escrowId, seat.seatLabel, seat.caseViewToken);
      if (
        !input.proof ||
        !input.proof.simulatedProofValid ||
        input.proof.escrowId !== expected.escrowId ||
        input.proof.seatLabel !== expected.seatLabel ||
        input.proof.commitmentHash !== expected.commitmentHash
      ) {
        return { ok: false, reason: 'missing_or_invalid_vote_proof' };
      }
    }
    if (seat.voteBps !== null) {
      return seat.voteBps === input.shareBps ? { ok: true } : { ok: false, reason: 'vote_already_cast' };
    }

    this.state.panelSeats[idx] = { ...seat, voteBps: input.shareBps };

    const castVotes = this.state.panelSeats
      .filter((entry): entry is Extract<PanelSeatRecord, { seatStatus: 'active' }> => entry.seatStatus === 'active')
      .map((entry) => entry.voteBps)
      .filter((v): v is WorkerShareBps => v !== null);

    const evaluation = evaluatePanelVotes(castVotes);
    if (evaluation.status === 'incomplete') {
      return { ok: true };
    }

    this.state.panelDecisionKind = evaluation.kind;
    const workerCredit = floorBps(s.payAmount, evaluation.decidedShareBps);
    const feePayeeCredit = floorBps(workerCredit, s.protocolFeeBps);
    const panelFeeCredit = s.disputeDepositFunded;
    const refundToCredit = s.expectedTotalFunded - workerCredit - feePayeeCredit - panelFeeCredit;
    const ledger: PayoutLedger = {
      workerCredit,
      refundToCredit,
      feePayeeCredit,
      panelFeeCredit,
      safeFeeCredit: 0n,
    };
    assertConservation(s, ledger);

    const txId = this.submitCandidateSettlementTx({
      kind: 'panel_ruling',
      targetStatus: 'resolved_panel',
      workerShareBps: evaluation.decidedShareBps,
      expectedLedger: ledger,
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
    if (this.hasBlockingPendingAgreement(now)) {
      return { ok: false, reason: 'pending_mutual_agreement_blocks_adjudication' };
    }
    if (
      this.state.rebuttalDeadlineMs !== null &&
      now <= this.state.rebuttalDeadlineMs &&
      !this.hasValidDualEarlyCompletionWaiver()
    ) {
      return { ok: false, reason: 'rebuttal_window_still_open' };
    }
    if (!VALID_SHARES.has(input.workerShareBps)) return { ok: false, reason: 'invalid_share_step' };

    const existing = this.state.safeApprovals.find((a) => a.signerId === input.signerId);
    if (existing) {
      return { ok: false, reason: 'duplicate_safe_signer' };
    }
    this.state.safeApprovals.push({ signerId: input.signerId, shareBps: input.workerShareBps });

    const matchingCount = this.state.safeApprovals.filter((a) => a.shareBps === input.workerShareBps).length;
    if (matchingCount < 2) {
      return { ok: true };
    }

    const workerCredit = floorBps(s.payAmount, input.workerShareBps);
    const feePayeeCredit = floorBps(workerCredit, s.protocolFeeBps);
    const safeFeeCredit = s.disputeDepositFunded;
    const refundToCredit = s.expectedTotalFunded - workerCredit - feePayeeCredit - safeFeeCredit;
    const ledger: PayoutLedger = {
      workerCredit,
      refundToCredit,
      feePayeeCredit,
      panelFeeCredit: 0n,
      safeFeeCredit,
    };
    assertConservation(s, ledger);

    const txId = this.submitCandidateSettlementTx({
      kind: 'safe_ruling',
      targetStatus: 'resolved_safe',
      workerShareBps: input.workerShareBps,
      expectedLedger: ledger,
      now,
    });
    return { ok: true, txId };
  }

  /**
   * Slice 6.3.1 Finding 2: Immediately reconciles current authoritative chain state BEFORE retrying
   * an established ruling or mutual settlement agreement.
   * - If an external winner (or prior attempt) already settled on chain, finalizes & preserves it
   *   and submits zero retry transactions.
   * - If RPC is unavailable or authoritative verification failed, fails closed with zero retry.
   * - Only retries when the escrow is freshly verified `unresolved_on_chain`, `now <= disputeDeadlineMs`,
   *   and all prior attempts are confirmed reverted.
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

    if (now > this.state.disputeDeadlineMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }
    const target = this.state.pendingReceiptTarget;
    if (!target) {
      return { ok: false, reason: 'no_pending_ruling' };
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
      now,
    });
    return { ok: true, txId };
  }

  /**
   * Slice 6.3 / 6.3.1: Single authoritative chain reconciliation path.
   */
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
      // Unsuccessful authoritative verification: fail closed, never treat as unresolved!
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

    // All submitted txs confirmed reverted (or none submitted yet) and escrow is unresolved on chain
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
    return { kind: 'verified_unresolved', result: { ok: true } };
  }

  /**
   * Slice 6.3 Important 1: A callback NEVER establishes inclusion, authorizes retry, or records a revert
   * on its own. It validates chronology, triggers authoritative `reconcileSettlement()`, and verifies
   * every callback field against the authoritative chain-verified outcome (rejecting any single-field
   * conflict even after finalization; idempotent on exact redelivery).
   */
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

    // Every callback route goes through the single authoritative reconciliation path.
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

    // Escrow is authoritatively finalized: verify EVERY callback field against the verified winner.
    if (receipt.status !== 'verified') {
      return { ok: false, reason: 'conflicting_callback_status' };
    }
    if (receipt.txId !== this.state.verifiedReceiptTxId) {
      return { ok: false, reason: 'conflicting_callback_tx_id' };
    }
    if (receipt.targetStatus !== this.state.status) {
      return { ok: false, reason: 'conflicting_callback_target_status' };
    }
    if (receipt.workerShareBps !== this.state.verifiedWorkerShareBps) {
      return { ok: false, reason: 'conflicting_callback_worker_share' };
    }
    if (receipt.includedAtMs === undefined || receipt.includedAtMs !== this.state.verifiedIncludedAtMs) {
      return { ok: false, reason: 'conflicting_callback_included_at' };
    }
    const fl = this.state.finalLedger;
    if (receipt.workerCredit !== fl.workerCredit) {
      return { ok: false, reason: 'conflicting_callback_worker_credit' };
    }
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

  /**
   * Reconciles authoritative chain state BEFORE submitting/declaring timeout.
   * All finalization goes through `reconcileSettlement()`.
   */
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

    // Step 1: Authoritative chain reconciliation first — require explicitly verified unresolved escrow!
    const recon = this.reconcileSettlementInternal();
    if (recon.kind === 'finalized_from_chain' || isTerminalDisputeStatus(this.state.status)) {
      return recon.result;
    }
    if (recon.kind !== 'verified_unresolved') {
      // Reject timeout submission on RPC uncertainty OR any unsuccessful authoritative verification
      return recon.result;
    }
    const hasPendingTimeout = this.state.submittedSettlementTxs.some(
      (tx) => tx.kind === 'dispute_timeout_claim' && tx.reconcileStatus === 'pending',
    );
    if (hasPendingTimeout) {
      return { ok: false, reason: 'timeout_tx_already_pending' };
    }

    // Step 2: Explicitly verified unresolved on chain -> submit permissionless timeout claim tx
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
   * O4.9 C [DESIGN PROPOSAL]: Allows the unvoted eligible 3rd seat on an early 2-of-3 panel ruling
   * to cast a private compensation-only vote against the frozen pre-ruling record through its
   * original `voteDeadlineMs`. NEVER mutates settlement or reopens the case.
   */
  castCompensationOnlyVote(input: {
    readonly caseViewToken: string;
    readonly shareBps: WorkerShareBps;
    readonly proof?: VoteEligibilityProof;
  }): ActionResult {
    const now = this.deps.clock.nowMs();
    const reward = this.state.resolverRewardLedger;
    if (this.state.status !== 'resolved_panel' || !reward || !reward.reservedSeat) {
      return { ok: false, reason: 'no_reserved_third_seat' };
    }
    if (reward.finalized) {
      return { ok: false, reason: 'seat_rewards_already_finalized' };
    }
    if (reward.reservedSeat.caseViewToken !== input.caseViewToken) {
      return { ok: false, reason: 'invalid_or_revoked_seat_token' };
    }
    if (now > reward.reservedSeat.voteDeadlineMs) {
      return { ok: false, reason: 'third_seat_vote_deadline_expired' };
    }
    if (!VALID_SHARES.has(input.shareBps)) {
      return { ok: false, reason: 'invalid_share_step' };
    }
    if (this.deps.requireVoteProof || input.proof !== undefined) {
      const expected = createSimulatedVoteProof(
        this.state.snapshot.escrowId,
        reward.reservedSeat.seatLabel,
        reward.reservedSeat.caseViewToken,
      );
      if (
        !input.proof ||
        !input.proof.simulatedProofValid ||
        input.proof.escrowId !== expected.escrowId ||
        input.proof.seatLabel !== expected.seatLabel ||
        input.proof.commitmentHash !== expected.commitmentHash
      ) {
        return { ok: false, reason: 'missing_or_invalid_vote_proof' };
      }
    }
    if (reward.reservedSeat.compensationVoteBps !== null) {
      return reward.reservedSeat.compensationVoteBps === input.shareBps
        ? { ok: true }
        : { ok: false, reason: 'vote_already_cast' };
    }

    reward.reservedSeat.compensationVoteBps = input.shareBps;
    if (!reward.earnedSeatLabels.includes(reward.reservedSeat.seatLabel)) {
      reward.earnedSeatLabels.push(reward.reservedSeat.seatLabel);
    }
    reward.reservedPendingLiability = 0n;
    // Immediately revoke narrow O4.9 thread read access once compensation-only vote is cast
    this.deps.thread.revokeCompensationException(now);
    return { ok: true };
  }

  /**
   * O4.9 C [DESIGN PROPOSAL]: Permissionless, idempotent resolver-side reward finalization.
   * Pays `earnedSeatLabels.length * perSeatAllocation` to arbiters and returns unearned shares
   * plus conservative `roundingDust` to `refundTo`. Survives retries & restarts without double payout.
   */
  finalizePanelSeatRewards(): ActionResult {
    const now = this.deps.clock.nowMs();
    const reward = this.state.resolverRewardLedger;
    if (this.state.status !== 'resolved_panel' || !reward) {
      return { ok: false, reason: 'no_panel_reward_ledger' };
    }
    if (reward.finalized) {
      return { ok: true }; // Idempotent across retries & restarts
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

  /**
   * O4.13 C: Free exceptional post-settlement review within 30 days inclusive.
   * - Ordinary disagreement does NOT qualify.
   * - Requires independent reviewer (including for founder complaints).
   * - Places retention hold on encrypted case thread; NEVER auto-reverses executed settlement.
   */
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

  private statusForAdjudicationPhase(phase: AdjudicationPhase): CaseStatus {
    switch (phase) {
      case 'mutual_settlement':
        return 'disputed_settlement_window';
      case 'seating_retry':
        return 'disputed_seating_retry';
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
        if (receipt.includedAtMs < tx.submittedAtMs) {
          continue;
        }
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
    const vacantIndices: number[] = [];
    for (let i = 0; i < this.state.panelSeats.length; i += 1) {
      if (this.state.panelSeats[i]!.seatStatus === 'replacement_pending') {
        vacantIndices.push(i);
      }
    }
    if (vacantIndices.length === 0) {
      this.state.adjudicationPhase = 'panel_voting';
      this.state.status = 'disputed_panel_voting';
      return { ok: true, replacementOutcome: 'replaced' };
    }

    for (const idx of vacantIndices) {
      const seatLabel = this.state.panelSeats[idx]!.seatLabel;
      const excluded = new Set<string>(this.state.excludedPersonIds);
      for (const s of this.state.panelSeats) {
        if (s.seatStatus === 'active') excluded.add(s.personId);
      }

      const rep = selectDomesticReplacement({
        directory: this.deps.directory,
        snapshot: this.state.snapshot,
        excludedPersonIds: excluded,
        nowMs: now,
        conductLedger: this.deps.conductLedger,
        rng: this.deps.rng,
        randomnessUnavailable: this.deps.randomnessUnavailable?.() ?? false,
        formationAttempts: this.state.replacementRetryCount + 1,
      });

      if (rep.outcome === 'retryable_outage') {
        this.state.replacementRetryCount += 1;
        this.state.adjudicationPhase = 'panel_replacement_pending';
        this.state.status = 'disputed_panel_replacement_pending';
        return {
          ok: true,
          reason: `retryable_outage:${rep.reason}`,
          replacementOutcome: 'retryable_outage',
        };
      }

      if (rep.outcome === 'confirmed_shortage') {
        // O4.8 C / O6 B: Revoke ALL remaining panel authority before locking Safe fallback
        this.deps.thread.revokeAllSeats(now);
        this.state.panelSeats = [];
        this.state.shortageRecord = rep.shortageRecord;
        this.state.authorityMode = 'safe_fallback_locked';
        this.state.fallbackReason = 'post_seating_dropout_shortage';
        this.state.adjudicationPhase = 'safe_review';
        this.state.status = 'disputed_safe_review';
        // Preserve existing evidenceDeadlineMs — NEVER silently reset or extend!
        this.deps.thread.announceSafeReview(now, this.ensureEvidenceDeadline(now), 'shortage_fallback');
        return { ok: true, replacementOutcome: 'safe_fallback' };
      }

      this.deps.thread.registerForbiddenIdentifiers([
        rep.replacement.privateHandle,
        rep.replacement.privateInboxId,
        rep.replacement.privateAddress,
      ]);
      const newToken = this.deps.thread.grantReplacementSeat(seatLabel, now);
      // O4.7 C: Replacement gets 24h bounded by original disputeDeadlineMs; unaffected seats' deadlines stay untouched!
      const repVoteDeadlineMs = Math.min(
        this.state.disputeDeadlineMs!,
        Math.max(now, this.state.rebuttalDeadlineMs ?? this.ensureEvidenceDeadline(now)) +
          PANEL_TIMING_MS.SEAT_VOTE_DEADLINE_MS,
      );
      this.state.panelSeats[idx] = {
        seatLabel,
        seatStatus: 'active',
        candidateId: rep.replacement.candidateId,
        personId: rep.replacement.personId,
        caseViewToken: newToken.caseViewToken,
        voteBps: null,
        voteDeadlineMs: repVoteDeadlineMs,
      };
    }

    this.state.adjudicationPhase = 'panel_voting';
    this.state.status = 'disputed_panel_voting';
    return { ok: true, replacementOutcome: 'replaced' };
  }

  private submitCandidateSettlementTx(input: {
    readonly kind: Exclude<SettlementTxKind, 'dispute_timeout_claim'>;
    readonly targetStatus: 'settled_by_agreement' | 'resolved_panel' | 'resolved_safe';
    readonly workerShareBps: WorkerShareBps;
    readonly expectedLedger: PayoutLedger;
    readonly executionDeadlineMs?: number;
    readonly now: number;
  }): string {
    this.state.pendingReceiptTarget = {
      targetStatus: input.targetStatus,
      kind: input.kind,
      workerShareBps: input.workerShareBps,
      expectedLedger: input.expectedLedger,
      establishedAtMs: input.now,
    };
    const txId = this.chain.submitTx({
      escrowId: this.state.snapshot.escrowId,
      kind: input.kind,
      targetStatus: input.targetStatus,
      workerShareBps: input.workerShareBps,
      ledger: input.expectedLedger,
      disputeDeadlineMs: this.state.disputeDeadlineMs!,
      ...(input.executionDeadlineMs !== undefined ? { executionDeadlineMs: input.executionDeadlineMs } : {}),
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

  /**
   * Single finalization gate, invoked exclusively by `reconcileSettlement()` after observing
   * an authoritative `settled_on_chain` winner on `this.chain`.
   */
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

    // Cross-check winning transaction receipt directly against authoritative chain state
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

    // Enforce resolver isolation on the authoritative winner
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

    if (input.targetStatus === 'timed_out_worker_paid') {
      if (input.workerShareBps !== 10000) {
        return { ok: false, reason: 'timeout_worker_share_must_be_10000' };
      }
      if (input.includedAtMs <= deadline) {
        return { ok: false, reason: 'timeout_included_before_deadline' };
      }
    } else if (input.includedAtMs > deadline) {
      return { ok: false, reason: 'ruling_included_after_deadline' };
    }

    const expectedLedger = computeExpectedDisputeLedger(
      this.state.snapshot,
      input.targetStatus,
      input.workerShareBps,
    );
    if (!ledgersEqual(input.ledger, expectedLedger)) {
      return { ok: false, reason: 'authoritative_ledger_mismatch' };
    }

    if (input.targetStatus !== 'timed_out_worker_paid' && this.state.pendingReceiptTarget !== null) {
      const target = this.state.pendingReceiptTarget;
      if (
        input.targetStatus !== target.targetStatus ||
        input.workerShareBps !== target.workerShareBps ||
        !ledgersEqual(input.ledger, target.expectedLedger)
      ) {
        return { ok: false, reason: 'authoritative_outcome_conflicts_with_established_ruling' };
      }
    }

    this.state.verifiedReceiptTxId = input.txId;
    this.state.verifiedWorkerShareBps = input.workerShareBps;
    this.state.verifiedIncludedAtMs = input.includedAtMs;
    this.state.verifiedObservedAtMs = input.observedAtMs;
    this.state.status = input.targetStatus;
    this.state.adjudicationPhase = 'finalized';
    this.state.settlementObservation = 'verified_final';
    this.state.finalLedger = input.ledger;
    this.state.pendingReceiptTarget = null;
    this.state.resolvedAtMs = input.includedAtMs;

    // Nit: Only mark non-winning txs as 'reverted' when their receipt confirms revert;
    // unmined losing mempool txs remain 'pending'.
    this.refreshNonWinningTxReceipts(input.observedAtMs);

    // 0064 rule 8 & 0142 §3: only an adjudicated ruling creates an adverse record
    if (input.targetStatus === 'settled_by_agreement' || input.targetStatus === 'timed_out_worker_paid') {
      this.state.adverseRecordForHirer = false;
      this.state.adverseRecordForWorker = false;
    } else {
      this.state.adverseRecordForWorker = input.workerShareBps < 5000;
      this.state.adverseRecordForHirer = input.workerShareBps > 5000;
    }

    // O4.9 C [DESIGN PROPOSAL]: Initialize resolver-side two-ledger seat reward state on resolved_panel
    let compensationException:
      | { readonly seatLabel: SeatLabel; readonly caseViewToken: string; readonly expiresAtMs: number }
      | undefined;
    if (input.targetStatus === 'resolved_panel') {
      const totalDepositHeld = input.ledger.panelFeeCredit;
      const perSeatAllocation = totalDepositHeld / 3n;
      const roundingDust = totalDepositHeld - 3n * perSeatAllocation;
      const activeSeats = this.state.panelSeats.filter(
        (seat): seat is Extract<PanelSeatRecord, { seatStatus: 'active' }> => seat.seatStatus === 'active',
      );
      const earnedSeatLabels = activeSeats.filter((seat) => seat.voteBps !== null).map((seat) => seat.seatLabel);
      const unvotedSeats = activeSeats.filter((seat) => seat.voteBps === null);
      const unvotedThird = unvotedSeats.length === 1 ? unvotedSeats[0]! : null;

      if (unvotedThird && input.observedAtMs <= unvotedThird.voteDeadlineMs) {
        compensationException = {
          seatLabel: unvotedThird.seatLabel,
          caseViewToken: unvotedThird.caseViewToken,
          expiresAtMs: unvotedThird.voteDeadlineMs,
        };
      }

      this.state.resolverRewardLedger = {
        totalDepositHeld,
        perSeatAllocation,
        roundingDust,
        earnedSeatLabels,
        reservedSeat: unvotedThird
          ? {
              seatLabel: unvotedThird.seatLabel,
              caseViewToken: unvotedThird.caseViewToken,
              voteDeadlineMs: unvotedThird.voteDeadlineMs,
              compensationVoteBps: null,
            }
          : null,
        reservedPendingLiability: unvotedThird ? perSeatAllocation : 0n,
        paidToArbiters: 0n,
        unearnedReturnedToRefundTo: 0n,
        dustReturnedToRefundTo: 0n,
        finalized: false,
        finalizedAtMs: null,
      };
    }

    this.deps.thread.closeCaseAccess(input.observedAtMs, input.targetStatus, compensationException);
    return { ok: true, txId: input.txId };
  }
}
