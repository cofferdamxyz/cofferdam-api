// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Deterministic offline simulators for Slice 7.1 founder rulings:
// - P1 C: Remote & on-site OneOff phase confirmation digests
// - P2 A: On-site OT2 worker QR grant phone-authority boundary
// - P3 B: Public OneOff scheduling field privacy check
// - P4 B1: Offer, replacement, inclusive acceptance & permissionless expiry reclaim
// - P6-A B / P6-B A: Recurring CLOSEOUT_WINDOW (0xffff) for-cause termination & per-component fees
//
// Test-only; zero runtime imports, zero live keys, VERDICT: BLOCK DEPLOY.

import { keccak256, toBytes, type Hex } from 'viem';

import { CLOSEOUT_WINDOW_SENTINEL } from './interfaceFixtures.ts';
import { floorBps } from './marketQuote.ts';
import type { FrozenEscrowPolicySnapshot } from './types.ts';

// ── P1 C: Phase-specific confirmation digest (remote single-tap & on-site QR) ──

export type ConfirmationPhase = 'check_in' | 'check_out';
export type ConfirmationMethod = 'remote_single_tap' | 'onsite_signed_qr';
export type ConfirmationActorKind = 'hirer' | 'witness' | 'ai_bot' | 'auto_timer';

export interface PhaseConfirmationInput {
  readonly escrowId: string;
  readonly phase: ConfirmationPhase;
  readonly termsHash: Hex;
  readonly method: ConfirmationMethod;
  readonly confirmationId: string;
  readonly actorKind: ConfirmationActorKind;
  readonly requiresScanCommit: boolean;
  readonly hasSignedWorkerQr?: boolean;
}

export interface PhaseConfirmationResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly digest?: Hex;
}

export const ZERO_BYTES32: Hex = `0x${'00'.repeat(32)}`;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

/** P1 C / P2 A: Structured phase confirmation record passed to active state-machine transitions. */
export interface PhaseConfirmationRecord {
  readonly escrowId: string;
  readonly phase: ConfirmationPhase;
  readonly termsHash: Hex;
  readonly method: ConfirmationMethod;
  readonly confirmationId: string;
  readonly actorKind: ConfirmationActorKind;
  readonly hasSignedWorkerQr?: boolean;
  readonly workerDeviceKind?: WorkerDeviceKind;
  readonly disclosedBeforeAcceptance?: boolean;
  readonly digest: Hex;
}

/** Builds a valid synthetic P1 C phase confirmation record for a frozen escrow snapshot. */
export function buildValidPhaseConfirmation(
  snapshot: FrozenEscrowPolicySnapshot,
  phase: ConfirmationPhase,
  confirmationId: string,
  overrides?: Partial<PhaseConfirmationRecord>,
): PhaseConfirmationRecord {
  const isOnsite = snapshot.workPlace.kind === 'onsite';
  const method: ConfirmationMethod = overrides?.method ?? (isOnsite ? 'onsite_signed_qr' : 'remote_single_tap');
  const actorKind: ConfirmationActorKind = overrides?.actorKind ?? (isOnsite ? 'witness' : 'hirer');
  const escrowId = overrides?.escrowId ?? snapshot.escrowId;
  const termsHash = (overrides?.termsHash ?? snapshot.termsHash) as Hex;
  const hasSignedWorkerQr = overrides?.hasSignedWorkerQr ?? isOnsite;
  const computed = computePhaseConfirmationDigest({
    escrowId,
    phase: overrides?.phase ?? phase,
    termsHash,
    method,
    confirmationId,
    actorKind,
    requiresScanCommit: isOnsite,
    hasSignedWorkerQr,
  });
  const digest = overrides?.digest ?? computed.digest ?? ZERO_BYTES32;
  return {
    escrowId,
    phase: overrides?.phase ?? phase,
    termsHash,
    method,
    confirmationId,
    actorKind,
    ...(hasSignedWorkerQr ? { hasSignedWorkerQr } : {}),
    ...(isOnsite ? { workerDeviceKind: overrides?.workerDeviceKind ?? 'phrase_authorized_phone', disclosedBeforeAcceptance: overrides?.disclosedBeforeAcceptance ?? true } : {}),
    digest,
  };
}

/**
 * Validates a P1 C / P2 A phase confirmation record inside active state-machine transitions.
 * Rejects missing, malformed, all-zero, duplicate, wrong-phase/terms/escrow, AI/auto,
 * and non-phrase-phone on-site QR confirmations.
 */
export function validatePhaseConfirmationRecord(
  record: PhaseConfirmationRecord | string | null | undefined,
  expected: {
    readonly escrowId: string;
    readonly termsHash: string;
    readonly phase: ConfirmationPhase;
    readonly requiresScanCommit: boolean;
  },
  usedConfirmationIds: ReadonlySet<string>,
  usedConfirmationDigests: ReadonlySet<string>,
): { readonly ok: boolean; readonly reason?: string; readonly digest?: Hex; readonly confirmationId?: string } {
  if (!record || typeof record !== 'object') {
    return { ok: false, reason: 'invalid_or_missing_phase_confirmation' };
  }
  if (!BYTES32_RE.test(record.digest) || record.digest.toLowerCase() === ZERO_BYTES32) {
    return { ok: false, reason: 'zero_or_malformed_confirmation_digest' };
  }
  if (record.escrowId !== expected.escrowId) {
    return { ok: false, reason: 'confirmation_escrow_mismatch' };
  }
  if (record.termsHash.toLowerCase() !== expected.termsHash.toLowerCase()) {
    return { ok: false, reason: 'confirmation_terms_mismatch' };
  }
  if (record.phase !== expected.phase) {
    return { ok: false, reason: 'confirmation_phase_mismatch' };
  }
  if (usedConfirmationIds.has(record.confirmationId)) {
    return { ok: false, reason: 'duplicate_confirmation_id' };
  }
  if (usedConfirmationDigests.has(record.digest.toLowerCase())) {
    return { ok: false, reason: 'duplicate_confirmation_digest' };
  }
  if (expected.requiresScanCommit) {
    if (record.method !== 'onsite_signed_qr' || !record.hasSignedWorkerQr) {
      return { ok: false, reason: 'onsite_signed_qr_mandatory' };
    }
    const devCheck = verifyWorkerDeviceAction({
      deviceKind: record.workerDeviceKind ?? 'phrase_authorized_phone',
      action: 'onsite_qr_presence_grant',
      disclosedBeforeAcceptance: record.disclosedBeforeAcceptance ?? true,
      actorRole: 'worker',
    });
    if (!devCheck.ok) {
      return { ok: false, reason: devCheck.reason };
    }
  } else if (record.method !== 'remote_single_tap') {
    return { ok: false, reason: 'remote_confirmation_method_mismatch' };
  }

  const recomputed = computePhaseConfirmationDigest({
    escrowId: record.escrowId,
    phase: record.phase,
    termsHash: record.termsHash,
    method: record.method,
    confirmationId: record.confirmationId,
    actorKind: record.actorKind,
    requiresScanCommit: expected.requiresScanCommit,
    hasSignedWorkerQr: record.hasSignedWorkerQr,
  });
  if (!recomputed.ok || !recomputed.digest) {
    return { ok: false, reason: recomputed.reason ?? 'invalid_phase_confirmation' };
  }
  if (recomputed.digest.toLowerCase() !== record.digest.toLowerCase()) {
    return { ok: false, reason: 'confirmation_digest_mismatch' };
  }
  return { ok: true, digest: recomputed.digest, confirmationId: record.confirmationId };
}

export function computePhaseConfirmationDigest(
  input: PhaseConfirmationInput,
  usedConfirmationIds?: Set<string>,
): PhaseConfirmationResult {
  if (input.actorKind === 'ai_bot' || input.actorKind === 'auto_timer') {
    return { ok: false, reason: 'ai_or_automatic_confirmation_forbidden' };
  }
  if (!input.confirmationId || input.confirmationId.trim().length === 0) {
    return { ok: false, reason: 'missing_unique_confirmation_id' };
  }
  if (usedConfirmationIds?.has(input.confirmationId)) {
    return { ok: false, reason: 'duplicate_confirmation_id' };
  }
  if (input.requiresScanCommit) {
    if (input.method !== 'onsite_signed_qr' || !input.hasSignedWorkerQr) {
      return { ok: false, reason: 'onsite_signed_qr_mandatory' };
    }
  } else if (input.method !== 'remote_single_tap' && input.method !== 'onsite_signed_qr') {
    return { ok: false, reason: 'invalid_confirmation_method' };
  }

  const digest = keccak256(
    toBytes(
      JSON.stringify({
        domain: 'cofferdam.work.phase_confirm.v1',
        escrowId: input.escrowId,
        phase: input.phase,
        termsHash: input.termsHash,
        method: input.method,
        confirmationId: input.confirmationId,
      }),
    ),
  );
  if (digest === ZERO_BYTES32) {
    return { ok: false, reason: 'zero_confirmation_digest_forbidden' };
  }
  usedConfirmationIds?.add(input.confirmationId);
  return { ok: true, digest };
}

// ── P2 A: On-site OT2 worker QR grant phone authority ───────────────────────

export type WorkerDeviceKind = 'phrase_authorized_phone' | 'linked_phone';
export type WorkerDeviceAction =
  | 'onsite_qr_presence_grant'
  | 'read_messages'
  | 'browse_jobs'
  | 'submit_evidence';

export function verifyWorkerDeviceAction(input: {
  readonly deviceKind: WorkerDeviceKind;
  readonly action: WorkerDeviceAction;
  readonly disclosedBeforeAcceptance: boolean;
  readonly actorRole: 'worker' | 'witness';
}): { readonly ok: boolean; readonly reason?: string } {
  if (input.action === 'onsite_qr_presence_grant') {
    if (input.actorRole !== 'worker') {
      return { ok: false, reason: 'witness_authority_distinct_from_worker_qr_grant' };
    }
    if (!input.disclosedBeforeAcceptance) {
      return { ok: false, reason: 'phrase_phone_requirement_not_disclosed_before_acceptance' };
    }
    if (input.deviceKind !== 'phrase_authorized_phone') {
      return { ok: false, reason: 'linked_phone_cannot_sign_onsite_qr_grant' };
    }
    return { ok: true };
  }
  // Linked phones retain non-spending functions.
  return { ok: true };
}

// ── P3 B: Public OneOff scheduling field privacy check ──────────────────────

export const ALLOWED_PUBLIC_ONE_OFF_SCHEDULING_FIELDS = new Set<string>([
  'jobStartTime',
  'checkInTimeout',
  'checkOutTimeout',
  'offerDeadline',
  'disputeWindow',
  'acceptedAt',
  'checkedInAt',
  'disputedAt',
]);

export const FORBIDDEN_PUBLIC_SCHEDULING_FIELDS = new Set<string>([
  'scheduledEnd',
  'duration',
  'durationSec',
  'prepBuffer',
  'restBuffer',
  'timezone',
  'location',
  'address',
  'gps',
  'availability',
]);

export function verifyPublicOneOffSchedulingFields(
  publicMetadataKeys: readonly string[],
): { readonly ok: boolean; readonly forbiddenFound: readonly string[] } {
  const forbiddenFound = publicMetadataKeys.filter(
    (k) => FORBIDDEN_PUBLIC_SCHEDULING_FIELDS.has(k) || !ALLOWED_PUBLIC_ONE_OFF_SCHEDULING_FIELDS.has(k),
  );
  return { ok: forbiddenFound.length === 0, forbiddenFound };
}

// ── P4 B1: Offer, replacement, inclusive acceptance & permissionless reclaim ─

export interface OfferLifecycleConfig {
  readonly workKind: 'OneOff' | 'Recurring';
  readonly funderId: string;
  readonly refundToId: string;
  readonly expectedTotal: bigint;
  readonly offerDeadlineMs: number;
  readonly jobStartTimeMs?: number;
  readonly checkInTimeoutMs?: number;
  readonly window0StartMs?: number;
}

export interface OfferDisplacedNotice {
  readonly displacedWorkerId: string;
  readonly replacedAtMs: number;
  readonly reservationReleased: boolean;
  readonly adverseRecord: false;
}

export class OfferLifecycleSimulator {
  public readonly config: OfferLifecycleConfig;
  public state: 'funded_unoffered' | 'offered' | 'accepted' | 'reclaimed' = 'funded_unoffered';
  public offeredWorkerId: string | null = null;
  public acceptedWorkerId: string | null = null;
  public acceptedAtMs: number | null = null;
  public reclaimedTo: string | null = null;
  public reclaimedAmount = 0n;
  public reclaimedFee = 0n;
  public reclaimedBounty = 0n;
  public displacedNotices: OfferDisplacedNotice[] = [];

  constructor(config: OfferLifecycleConfig) {
    if (config.workKind === 'OneOff') {
      if (config.jobStartTimeMs === undefined || config.checkInTimeoutMs === undefined) {
        throw new Error('OneOff requires jobStartTimeMs and checkInTimeoutMs');
      }
      if (config.offerDeadlineMs > config.jobStartTimeMs + config.checkInTimeoutMs) {
        throw new Error('offer_deadline_exceeds_checkin_deadline');
      }
    } else {
      if (config.window0StartMs === undefined) {
        throw new Error('Recurring requires window0StartMs');
      }
    }
    this.config = config;
  }

  offer(callerId: string, workerId: string, nowMs: number): { readonly ok: boolean; readonly reason?: string } {
    if (callerId !== this.config.funderId) {
      return { ok: false, reason: 'only_funder_can_offer' };
    }
    if (this.state === 'accepted' || this.state === 'reclaimed') {
      return { ok: false, reason: 'escrow_already_accepted_or_reclaimed' };
    }
    if (nowMs > this.config.offerDeadlineMs) {
      return { ok: false, reason: 'offer_deadline_passed' };
    }
    if (this.offeredWorkerId !== null && this.offeredWorkerId !== workerId) {
      this.displacedNotices.push({
        displacedWorkerId: this.offeredWorkerId,
        replacedAtMs: nowMs,
        reservationReleased: true,
        adverseRecord: false,
      });
    }
    this.offeredWorkerId = workerId;
    this.state = 'offered';
    return { ok: true };
  }

  accept(callerId: string, nowMs: number): { readonly ok: boolean; readonly reason?: string } {
    if (this.state !== 'offered' || this.offeredWorkerId === null) {
      return { ok: false, reason: 'no_active_offer' };
    }
    if (callerId !== this.offeredWorkerId) {
      return { ok: false, reason: 'only_offered_worker_can_accept' };
    }
    // P4 B1: inclusive through offerDeadlineMs
    if (nowMs > this.config.offerDeadlineMs) {
      return { ok: false, reason: 'offer_deadline_passed' };
    }
    // Recurring acceptance strictly before window0Start
    if (this.config.workKind === 'Recurring' && this.config.window0StartMs !== undefined) {
      if (nowMs >= this.config.window0StartMs) {
        return { ok: false, reason: 'recurring_window0_already_started' };
      }
    }
    this.acceptedWorkerId = callerId;
    this.acceptedAtMs = nowMs;
    this.state = 'accepted';
    return { ok: true };
  }

  reclaim(callerId: string, nowMs: number): { readonly ok: boolean; readonly reason?: string } {
    if (this.state === 'accepted' || this.state === 'reclaimed') {
      return { ok: false, reason: 'cannot_reclaim_accepted_or_reclaimed' };
    }
    if (nowMs <= this.config.offerDeadlineMs) {
      // Early reclaim: ONLY funder AND ONLY before any on-chain offer
      if (callerId !== this.config.funderId) {
        return { ok: false, reason: 'early_reclaim_funder_only' };
      }
      if (this.state !== 'funded_unoffered') {
        return { ok: false, reason: 'cannot_early_reclaim_after_offer' };
      }
    }
    // Strictly after offerDeadlineMs: permissionless reclaim of any unaccepted escrow (including never offered)
    this.state = 'reclaimed';
    this.reclaimedTo = this.config.refundToId;
    this.reclaimedAmount = this.config.expectedTotal;
    this.reclaimedFee = 0n;
    this.reclaimedBounty = 0n;
    return { ok: true };
  }
}

// ── P6-A B / P6-B A: Recurring CLOSEOUT_WINDOW (0xffff) & per-component fees ─

export interface RecurringEscrowConfig {
  readonly funderId: string;
  readonly witnessId: string;
  readonly workerId: string;
  readonly refundToId: string;
  readonly arbiterId: string;
  readonly feePayeeId: string;
  readonly feeBps: number;
  readonly windowPay: bigint;
  readonly windowEndsMs: readonly number[];
  readonly window0StartMs: number;
  readonly held: bigint;
  // Test-only representation of matching schedule approvals, never evidence of live assent.
  readonly heldApproval?: { readonly worker: boolean; readonly hirer: boolean };
  readonly employee?: boolean;
  readonly noticeWindows?: number;
  readonly workerNoticeWindows?: number;
  readonly closeout: bigint;
  readonly releaseDelayMs: number;
  readonly contestWindowMs: number;
  readonly disputeWindowMs: number;
}

export interface RecurringWindowState {
  readonly windowIndex: number;
  deducted: bigint;
  contested: boolean;
  settled: boolean;
  settledAtMs: number | null;
  resolved: boolean;
  workerPaid: bigint;
  feePaid: bigint;
}

export interface CloseoutState {
  active: boolean;
  terminatedForCause: boolean;
  deductionDeadlineMs: number | null;
  contestDeadlineMs: number | null;
  deducted: bigint;
  contested: boolean;
  settled: boolean;
  settledAtMs: number | null;
  resolved: boolean;
  workerPaid: bigint;
  feePaid: bigint;
}

export class RecurringEscrowSimulator {
  public readonly config: RecurringEscrowConfig;
  public readonly totalFunded: bigint;
  public readonly windows: RecurringWindowState[];
  public closeoutState: CloseoutState;
  public terminated = false;
  public effectiveEndWindow: number;
  public closed = false;

  // Accounting buckets
  public totalWorkerCredited = 0n;
  public totalFeeCredited = 0n;
  public totalRefundToCredited = 0n;
  public heldBalance = 0n;
  public heldReleased = false;
  private endedByWorker = false;

  constructor(config: RecurringEscrowConfig) {
    if (config.windowEndsMs.length === 0) {
      throw new Error('Recurring escrow requires >= 1 window');
    }
    if (config.windowEndsMs.length >= CLOSEOUT_WINDOW_SENTINEL) {
      throw new Error('Ordinary window indices must stay below CLOSEOUT_WINDOW (0xffff)');
    }
    if (config.held < 0n || config.windowPay < 0n || config.closeout < 0n ||
        !Number.isInteger(config.feeBps) || config.feeBps < 0 || config.feeBps > 500) {
      throw new Error('invalid_recurring_amount_or_fee');
    }
    if (config.held > 0n && (config.employee || !config.heldApproval?.worker || !config.heldApproval.hirer)) {
      throw new Error('held_pay_not_authorized');
    }
    const notice = config.noticeWindows ?? 0;
    const workerNotice = config.workerNoticeWindows ?? 0;
    if (!Number.isInteger(notice) || !Number.isInteger(workerNotice) || workerNotice < 0 ||
        workerNotice > notice || notice >= config.windowEndsMs.length) throw new Error('invalid_notice');
    this.config = Object.freeze({ ...config, windowEndsMs: Object.freeze([...config.windowEndsMs]) });
    this.effectiveEndWindow = config.windowEndsMs.length - 1;
    this.windows = config.windowEndsMs.map((_, idx) => ({
      windowIndex: idx,
      deducted: 0n,
      contested: false,
      settled: false,
      settledAtMs: null,
      resolved: false,
      workerPaid: 0n,
      feePaid: 0n,
    }));
    this.closeoutState = {
      active: false,
      terminatedForCause: false,
      deductionDeadlineMs: null,
      contestDeadlineMs: null,
      deducted: 0n,
      contested: false,
      settled: false,
      settledAtMs: null,
      resolved: false,
      workerPaid: 0n,
      feePaid: 0n,
    };

    // Hirer funds fees on top per component (P6-B A: floor per component)
    const perWindowFee = floorBps(config.windowPay, config.feeBps);
    const heldFee = floorBps(config.held, config.feeBps);
    const closeoutFee = floorBps(config.closeout, config.feeBps);
    this.totalFunded =
      BigInt(config.windowEndsMs.length) * (config.windowPay + perWindowFee + config.held + heldFee) +
      (config.closeout + closeoutFee);
  }

  private effectiveEnd(nowMs: number, notice: number): number {
    const active = this.config.windowEndsMs.findIndex(end => nowMs < end);
    const current = nowMs < this.config.window0StartMs ? -1 : active;
    return Math.min(current + notice, this.windows.length - 1);
  }

  endByWorker(callerId: string, nowMs: number) {
    if (callerId !== this.config.workerId) return { ok: false, reason: 'only_worker_can_end' };
    if (this.closed || this.terminated || nowMs >= this.config.windowEndsMs.at(-1)!) {
      return { ok: false, reason: 'term_ended' };
    }
    this.effectiveEndWindow = this.effectiveEnd(nowMs, this.config.workerNoticeWindows ?? 0);
    this.endedByWorker = true;
    this.terminated = true;
    return { ok: true };
  }

  /**
   * Terminates recurring escrow. For-cause termination activates `CLOSEOUT_WINDOW = 0xffff`
   * with a deduction period ending at `deductionDeadlineMs` and a guaranteed full
   * `contestWindowMs` after the deduction period ends (no invented 24h constant).
   */
  terminate(
    callerId: string,
    forCause: boolean,
    nowMs: number,
    deductionPeriodMs: number,
  ): { readonly ok: boolean; readonly reason?: string } {
    if (callerId !== this.config.funderId) {
      return { ok: false, reason: 'only_funder_can_terminate' };
    }
    if (this.terminated || this.closed) {
      return { ok: false, reason: 'already_terminated_or_closed' };
    }
    if (deductionPeriodMs < 0) {
      return { ok: false, reason: 'invalid_deduction_period' };
    }
    if (nowMs >= this.config.windowEndsMs.at(-1)!) return { ok: false, reason: 'term_ended' };
    this.terminated = true;
    this.effectiveEndWindow = this.effectiveEnd(nowMs, this.config.noticeWindows ?? 0);

    if (forCause) {
      const deductionDeadlineMs = nowMs + deductionPeriodMs;
      // P6-A B: full contestWindow guaranteed AFTER the deduction period ends
      const contestDeadlineMs = deductionDeadlineMs + this.config.contestWindowMs;
      this.closeoutState = {
        active: true,
        terminatedForCause: true,
        deductionDeadlineMs,
        contestDeadlineMs,
        deducted: 0n,
        contested: false,
        settled: false,
        settledAtMs: null,
        resolved: false,
        workerPaid: 0n,
        feePaid: 0n,
      };
    }
    return { ok: true };
  }

  deduct(
    callerId: string,
    window: number,
    amount: bigint,
    nowMs: number,
  ): { readonly ok: boolean; readonly reason?: string } {
    if (callerId !== this.config.witnessId) {
      return { ok: false, reason: 'only_witness_can_deduct' };
    }
    if (amount <= 0n) {
      return { ok: false, reason: 'deduction_must_be_positive' };
    }

    if (window === CLOSEOUT_WINDOW_SENTINEL) {
      if (!this.closeoutState.active || !this.closeoutState.terminatedForCause) {
        return { ok: false, reason: 'closeout_window_reserved_for_cause_termination' };
      }
      if (this.closeoutState.deductionDeadlineMs === null || nowMs > this.closeoutState.deductionDeadlineMs) {
        return { ok: false, reason: 'closeout_deduction_period_closed' };
      }
      if (this.closeoutState.deducted + amount > this.config.closeout) {
        return { ok: false, reason: 'closeout_deduction_exceeds_funded_closeout' };
      }
      this.closeoutState.deducted += amount;
      return { ok: true };
    }

    const w = this.windows[window];
    if (!w || window > this.effectiveEndWindow) {
      return { ok: false, reason: 'invalid_window_index' };
    }
    if (w.settled) return { ok: false, reason: 'window_already_settled' };
    const start = window === 0 ? this.config.window0StartMs : this.config.windowEndsMs[window - 1]!;
    const cutoff = this.config.windowEndsMs[window]! + this.config.releaseDelayMs - this.config.contestWindowMs;
    if (nowMs < start || nowMs >= cutoff) return { ok: false, reason: 'outside_deduction_period' };
    if (w.deducted + amount > this.config.windowPay + this.config.held) {
      return { ok: false, reason: 'deduction_exceeds_pay_and_held' };
    }
    w.deducted += amount;
    return { ok: true };
  }

  contest(callerId: string, window: number, nowMs: number): { readonly ok: boolean; readonly reason?: string } {
    if (callerId !== this.config.workerId) {
      return { ok: false, reason: 'only_worker_can_contest' };
    }
    if (window === CLOSEOUT_WINDOW_SENTINEL) {
      if (!this.closeoutState.active || this.closeoutState.deducted === 0n) {
        return { ok: false, reason: 'no_closeout_deduction_to_contest' };
      }
      if (this.closeoutState.contestDeadlineMs === null || nowMs > this.closeoutState.contestDeadlineMs) {
        return { ok: false, reason: 'closeout_contest_window_expired' };
      }
      this.closeoutState.contested = true;
      return { ok: true };
    }
    const w = this.windows[window];
    if (!w || w.deducted === 0n) return { ok: false, reason: 'no_deduction_to_contest' };
    const releaseAt = this.config.windowEndsMs[window]! + this.config.releaseDelayMs;
    if (nowMs > releaseAt) return { ok: false, reason: 'window_contest_deadline_passed' };
    w.contested = true;
    return { ok: true };
  }

  /** Releases an undisputed ordinary window independently of any contested CLOSEOUT_WINDOW. */
  settleWindow(window: number, nowMs: number): { readonly ok: boolean; readonly reason?: string } {
    if (window === CLOSEOUT_WINDOW_SENTINEL) {
      if (!this.closeoutState.active || this.closeoutState.settled) {
        return { ok: false, reason: 'closeout_not_settleable' };
      }
      if (this.closeoutState.contestDeadlineMs === null || nowMs <= this.closeoutState.contestDeadlineMs) {
        return { ok: false, reason: 'closeout_contest_window_still_open' };
      }
      const undisputedCloseout = this.config.closeout - this.closeoutState.deducted;
      const workerCredit = undisputedCloseout;
      const feeCredit = floorBps(workerCredit, this.config.feeBps);
      this.closeoutState.workerPaid += workerCredit;
      this.closeoutState.feePaid += feeCredit;
      this.totalWorkerCredited += workerCredit;
      this.totalFeeCredited += feeCredit;
      this.closeoutState.settled = true;
      this.closeoutState.settledAtMs = nowMs;
      if (!this.closeoutState.contested) {
        this.closeoutState.resolved = true;
      }
      return { ok: true };
    }

    const w = this.windows[window];
    if (!w || window > this.effectiveEndWindow) return { ok: false, reason: 'invalid_window_index' };
    if (w.settled) return { ok: false, reason: 'window_already_settled' };
    const releaseAt = this.config.windowEndsMs[window]! + this.config.releaseDelayMs;
    if (nowMs <= releaseAt) return { ok: false, reason: 'window_release_delay_not_elapsed' };

    if (window > 0 && !this.windows[window - 1]!.settled) return { ok: false, reason: 'out_of_order' };
    const payDeducted = w.deducted > this.config.windowPay ? this.config.windowPay : w.deducted;
    const workerCredit = this.config.windowPay - payDeducted;
    const heldCredit = this.config.held - (w.deducted - payDeducted);
    this.heldBalance += heldCredit;
    const feeCredit = floorBps(workerCredit, this.config.feeBps) + floorBps(heldCredit, this.config.feeBps);
    w.workerPaid += workerCredit;
    w.feePaid += feeCredit;
    this.totalWorkerCredited += workerCredit;
    this.totalFeeCredited += feeCredit;
    w.settled = true;
    w.settledAtMs = nowMs;
    if (!w.contested) w.resolved = true;
    return { ok: true };
  }

  /** Releases undisputed held earnings independently even while CLOSEOUT_WINDOW is contested. */
  releaseUndisputedHeld(): { readonly ok: boolean; readonly reason?: string } {
    if (this.heldReleased) return { ok: false, reason: 'held_already_released' };
    if (this.effectiveEndWindow < 0 || !this.windows[this.effectiveEndWindow]!.settled) {
      return { ok: false, reason: 'eligible_windows_not_settled' };
    }
    this.totalWorkerCredited += this.heldBalance;
    this.heldBalance = 0n;
    this.heldReleased = true;
    return { ok: true };
  }

  // Restore held first so the remaining deduction still consumes ordinary pay first.
  private restoreAward(w: RecurringWindowState, amount: bigint) {
    const heldCut = w.deducted > this.config.windowPay ? w.deducted - this.config.windowPay : 0n;
    const held = amount < heldCut ? amount : heldCut;
    const ordinary = amount - held;
    const fee = floorBps(ordinary, this.config.feeBps) + floorBps(held, this.config.feeBps);
    const available = this.heldReleased ? amount : ordinary;
    if (!this.heldReleased) this.heldBalance += held;
    w.workerPaid += available;
    w.feePaid += fee;
    this.totalWorkerCredited += available;
    this.totalFeeCredited += fee;
    w.resolved = true;
  }

  resolve(
    callerId: string,
    window: number,
    workerShare: bigint,
    nowMs: number,
  ): { readonly ok: boolean; readonly reason?: string } {
    if (callerId !== this.config.arbiterId) {
      return { ok: false, reason: 'only_arbiter_can_resolve' };
    }
    if (window === CLOSEOUT_WINDOW_SENTINEL) {
      if (!this.closeoutState.settled || !this.closeoutState.contested || this.closeoutState.resolved) {
        return { ok: false, reason: 'closeout_not_open_for_resolution' };
      }
      if (nowMs > this.closeoutState.settledAtMs! + this.config.disputeWindowMs) {
        return { ok: false, reason: 'dispute_window_expired' };
      }
      if (workerShare < 0n || workerShare > this.closeoutState.deducted) {
        return { ok: false, reason: 'worker_share_exceeds_contested_closeout' };
      }
      const feeCredit = floorBps(workerShare, this.config.feeBps);
      this.closeoutState.workerPaid += workerShare;
      this.closeoutState.feePaid += feeCredit;
      this.totalWorkerCredited += workerShare;
      this.totalFeeCredited += feeCredit;
      this.closeoutState.resolved = true;
      return { ok: true };
    }

    const w = this.windows[window];
    if (!w || !w.settled || !w.contested || w.resolved) {
      return { ok: false, reason: 'window_not_open_for_resolution' };
    }
    if (nowMs > w.settledAtMs! + this.config.disputeWindowMs) {
      return { ok: false, reason: 'dispute_window_expired' };
    }
    if (workerShare < 0n || workerShare > w.deducted) {
      return { ok: false, reason: 'worker_share_exceeds_contested_deduction' };
    }
    this.restoreAward(w, workerShare);
    return { ok: true };
  }

  claimAfterDisputeTimeout(window: number, nowMs: number): { readonly ok: boolean; readonly reason?: string } {
    if (window === CLOSEOUT_WINDOW_SENTINEL) {
      if (!this.closeoutState.settled || !this.closeoutState.contested || this.closeoutState.resolved) {
        return { ok: false, reason: 'closeout_not_open_for_timeout' };
      }
      if (nowMs <= this.closeoutState.settledAtMs! + this.config.disputeWindowMs) {
        return { ok: false, reason: 'dispute_window_still_open' };
      }
      const workerShare = this.closeoutState.deducted;
      const feeCredit = floorBps(workerShare, this.config.feeBps);
      this.closeoutState.workerPaid += workerShare;
      this.closeoutState.feePaid += feeCredit;
      this.totalWorkerCredited += workerShare;
      this.totalFeeCredited += feeCredit;
      this.closeoutState.resolved = true;
      return { ok: true };
    }

    const w = this.windows[window];
    if (!w || !w.settled || !w.contested || w.resolved) {
      return { ok: false, reason: 'window_not_open_for_timeout' };
    }
    if (nowMs <= w.settledAtMs! + this.config.disputeWindowMs) {
      return { ok: false, reason: 'dispute_window_still_open' };
    }
    const workerShare = w.deducted;
    this.restoreAward(w, workerShare);
    return { ok: true };
  }

  /** Closes the escrow after all started windows and any for-cause closeout are resolved; returns remainder to refundTo. */
  close(): { readonly ok: boolean; readonly reason?: string } {
    if (this.closed) return { ok: false, reason: 'already_closed' };
    for (let i = 0; i <= this.effectiveEndWindow; i += 1) {
      const w = this.windows[i]!;
      if (!w.settled || !w.resolved) {
        return { ok: false, reason: `window_${i}_unresolved` };
      }
    }
    if (this.closeoutState.active && (!this.closeoutState.settled || !this.closeoutState.resolved)) {
      return { ok: false, reason: 'closeout_unresolved' };
    }
    if (!this.heldReleased && this.effectiveEndWindow >= 0) {
      this.releaseUndisputedHeld();
    }
    // Only funder termination makes the reserved closeout due.
    if (this.terminated && !this.endedByWorker && !this.closeoutState.active && this.config.closeout > 0n) {
      const fee = floorBps(this.config.closeout, this.config.feeBps);
      this.totalWorkerCredited += this.config.closeout;
      this.totalFeeCredited += fee;
    }
    // Zero fee on refunds; exact conservation back to immutable refundTo
    this.totalRefundToCredited = this.totalFunded - this.totalWorkerCredited - this.totalFeeCredited;
    if (this.totalRefundToCredited < 0n) {
      throw new Error('RECURRING_CONSERVATION_UNDERFLOW');
    }
    this.closed = true;
    return { ok: true };
  }
}
