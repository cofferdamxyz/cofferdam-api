// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Fake blind-operator, visibly separate linked encrypted arbitration thread (decisions 0039, 0142 §6 & 0147 O4.11 C1).
// Enforces:
// - Original job thread remains private (link only); arbiters never receive prior job messages,
//   ordinary identifiable XMTP membership, DM paths, or deliberation channels.
// - Automatic seating of 3 anonymous case-only tokens (`seat_1..3`), immediate seat revocation on recusal.
// - Explicit party selection, preview, redaction & confirmation; 4 evidence authentication labels
//   (`forwardingProvesAuthenticity: false`); translation original availability & challenge (O4.4 C).
// - Narrow O4.9 C exception on early 2-of-3 panel settlement: frozen-record read-only access ONLY
//   for the unvoted 3rd seat through its original vote deadline (hiding outcome in voting UI while
//   acknowledging public settlement visibility).
// - 30-day post-settlement encrypted retention, active complaint/legal holds, and deletion without
//   promising erasure of third-party copies.
//
// Test-only; zero runtime imports, VERDICT: BLOCK DEPLOY.

import type { EvidenceAuthLabel, EvidenceSubmissionInput, LanguageCode } from './types.ts';

export const PANEL_SEATED_SYSTEM_MESSAGE =
  'Three arbiters have joined. Hirer and worker: please share your account of what happened and any relevant photos or other evidence here.';

export const CASE_RETENTION_MS = 30 * 24 * 3_600_000;

export type SeatLabel = 'seat_1' | 'seat_2' | 'seat_3';

export interface CaseSeatToken {
  readonly seatLabel: SeatLabel;
  readonly caseViewToken: string;
  readonly active: boolean;
  readonly grantedAtMs: number;
  readonly revokedAtMs: number | null;
}

export interface CaseThreadMessage {
  readonly kind: 'system_panel_seated' | 'system_safe_assigned' | 'evidence_entry' | 'translation_challenge' | 'system_closed';
  readonly text: string;
  readonly atMs: number;
  readonly deadlineMs?: number;
  readonly party?: 'hirer' | 'worker';
  readonly evidenceRef?: string;
  readonly authLabel?: EvidenceAuthLabel;
  readonly forwardingProvesAuthenticity?: false;
  readonly translatedFromLanguage?: LanguageCode;
  readonly originalRef?: string;
}

export interface PriorThreadMessage {
  readonly id: string;
  readonly sender: 'hirer' | 'worker';
  readonly body: string;
  readonly atMs: number;
}

export interface CompensationVoteThreadException {
  readonly seatLabel: SeatLabel;
  readonly caseViewToken: string;
  readonly expiresAtMs: number;
  readonly frozenMessageCount: number;
  readonly outcomeHiddenInUi: true;
  readonly publicSettlementMayRevealOutcome: true;
}

export interface ThreadEffectEvent {
  readonly kind:
    | 'panel_seated'
    | 'replacement_seat_granted'
    | 'safe_review_announced'
    | 'seat_revoked'
    | 'all_seats_revoked'
    | 'third_seat_window_opened'
    | 'compensation_exception_revoked'
    | 'case_closed'
    | 'evidence_accepted'
    | 'evidence_intake_withheld'
    | 'reviewer_visibility_frozen'
    | 'reviewer_visibility_unfrozen';
  readonly atMs: number;
  readonly detail?: string;
}

interface SerializedThreadSnapshot {
  readonly jobThreadId: string;
  readonly arbitrationThreadId: string;
  readonly priorMessages: readonly PriorThreadMessage[];
  readonly caseMessages: readonly CaseThreadMessage[];
  readonly seats: readonly [SeatLabel, CaseSeatToken][];
  readonly revokedTokens: readonly string[];
  readonly forbiddenIdentifiers: readonly string[];
  readonly accessClosed: boolean;
  readonly closedAtMs: number | null;
  readonly retentionExpiresAtMs: number | null;
  readonly retentionHolds: readonly [string, string][];
  readonly purged: boolean;
  readonly compensationException: CompensationVoteThreadException | null;
  readonly tokenCounter: number;
  readonly effectHistory?: readonly ThreadEffectEvent[];
  readonly reviewerVisibilityFrozenCount?: number | null;
}

const IDENTIFYING_PATTERNS: readonly RegExp[] = [
  /0x[0-9a-fA-F]{40}/,
  /@[a-z0-9_-]{3,}/i,
  /\binbox-[0-9a-f]{8,}\b/i,
  /exif|gps|latitude|longitude/i,
  /\+?\d[\d\s-]{8,}\d/,
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i,
];

export class FakeCaseThreadSink {
  public readonly jobThreadId: string;
  public readonly arbitrationThreadId: string;
  private readonly priorMessages: PriorThreadMessage[] = [];
  private readonly caseMessages: CaseThreadMessage[] = [];
  private readonly seats = new Map<SeatLabel, CaseSeatToken>();
  private readonly revokedTokens = new Set<string>();
  private readonly forbiddenIdentifiers = new Set<string>();
  private readonly retentionHolds = new Map<string, string>();
  private accessClosed = false;
  private closedAtMs: number | null = null;
  private retentionExpiresAtMs: number | null = null;
  private purged = false;
  private compensationException: CompensationVoteThreadException | null = null;
  private tokenCounter = 0;
  private readonly effectHistory: ThreadEffectEvent[] = [];
  /** Slice 7.3.1 Finding 1: Freezes reviewer visibility at the last authorized message count during uncertain settlement. */
  private reviewerVisibilityFrozenCount: number | null = null;

  constructor(escrowId = 'sim_escrow') {
    this.jobThreadId = `job_thread_${escrowId}`;
    this.arbitrationThreadId = `arb_thread_encrypted_${escrowId}`;
  }

  /** Seeds pre-dispute private chat messages between hirer and worker (never visible to arbiters). */
  addPreDisputePrivateMessage(msg: PriorThreadMessage): void {
    this.priorMessages.push(msg);
  }

  /** Registers sensitive arbiter strings (handles, inbox IDs, addresses) so leaks fail immediately. */
  registerForbiddenIdentifiers(identifiers: readonly string[]): void {
    for (const id of identifiers) {
      if (id.length > 0) this.forbiddenIdentifiers.add(id.toLowerCase());
    }
  }

  seatAnonymousPanel(atMs: number, evidenceDeadlineMs: number): readonly CaseSeatToken[] {
    this.revokeAllSeats(atMs);
    const labels: readonly SeatLabel[] = ['seat_1', 'seat_2', 'seat_3'];
    const seated: CaseSeatToken[] = [];
    for (const seatLabel of labels) {
      this.tokenCounter += 1;
      const token: CaseSeatToken = {
        seatLabel,
        caseViewToken: `case_view_${seatLabel}_${this.tokenCounter}`,
        active: true,
        grantedAtMs: atMs,
        revokedAtMs: null,
      };
      this.seats.set(seatLabel, token);
      seated.push(token);
    }
    this.pushCheckedMessage({
      kind: 'system_panel_seated',
      text: `${PANEL_SEATED_SYSTEM_MESSAGE} Evidence deadline: ${new Date(evidenceDeadlineMs).toISOString()}.`,
      atMs,
      deadlineMs: evidenceDeadlineMs,
    });
    this.effectHistory.push({ kind: 'panel_seated', atMs, detail: seated.map((s) => s.caseViewToken).join(',') });
    return seated;
  }

  /** Immediately revokes one departing seat's case-view token (before any replacement lookup). */
  revokeSeat(seatLabel: SeatLabel, atMs: number): void {
    const prev = this.seats.get(seatLabel);
    let revokedAny = false;
    if (prev) {
      this.revokedTokens.add(prev.caseViewToken);
      if (prev.active) {
        this.seats.set(seatLabel, { ...prev, active: false, revokedAtMs: atMs });
        revokedAny = true;
      }
    }
    if (this.compensationException?.seatLabel === seatLabel) {
      this.revokedTokens.add(this.compensationException.caseViewToken);
      this.compensationException = null;
      revokedAny = true;
    }
    if (revokedAny) {
      this.effectHistory.push({ kind: 'seat_revoked', atMs, detail: seatLabel });
    }
  }

  /** Revokes every active seat token (e.g. before locking Safe fallback or on closure). */
  revokeAllSeats(atMs: number): void {
    let revokedAny = false;
    for (const [label, seat] of this.seats.entries()) {
      this.revokedTokens.add(seat.caseViewToken);
      if (seat.active) {
        this.seats.set(label, { ...seat, active: false, revokedAtMs: atMs });
        revokedAny = true;
      }
    }
    if (this.compensationException) {
      this.revokedTokens.add(this.compensationException.caseViewToken);
      this.compensationException = null;
      revokedAny = true;
    }
    if (revokedAny) {
      this.effectHistory.push({ kind: 'all_seats_revoked', atMs });
    }
  }

  /** Grants a fresh case-view token to a newly seated replacement arbiter (authorized evidence only). */
  grantReplacementSeat(seatLabel: SeatLabel, atMs: number): CaseSeatToken {
    this.revokeSeat(seatLabel, atMs);
    this.tokenCounter += 1;
    const next: CaseSeatToken = {
      seatLabel,
      caseViewToken: `case_view_${seatLabel}_${this.tokenCounter}`,
      active: true,
      grantedAtMs: atMs,
      revokedAtMs: null,
    };
    this.seats.set(seatLabel, next);
    this.effectHistory.push({ kind: 'replacement_seat_granted', atMs, detail: `${seatLabel}:${next.caseViewToken}` });
    return next;
  }

  announceSafeReview(atMs: number, evidenceDeadlineMs: number, reason: 'launch' | 'shortage_fallback'): void {
    if (this.caseMessages.some((m) => m.kind === 'system_safe_assigned')) {
      this.revokeAllSeats(atMs);
      return;
    }
    this.revokeAllSeats(atMs);
    const text =
      reason === 'launch'
        ? `Cofferdam Safe review is active for this dispute. Hirer and worker: please share your account and evidence before ${new Date(evidenceDeadlineMs).toISOString()}.`
        : `Insufficient domestic arbiters were available; Cofferdam Safe will resolve this dispute under the disclosed fallback policy. Evidence deadline: ${new Date(evidenceDeadlineMs).toISOString()}.`;
    this.pushCheckedMessage({
      kind: 'system_safe_assigned',
      text,
      atMs,
      deadlineMs: evidenceDeadlineMs,
    });
    this.effectHistory.push({ kind: 'safe_review_announced', atMs, detail: reason });
  }

  /** Slice 7.3.1 Finding 1: Freezes reviewer visibility (panel & Safe) at the last authorized record. */
  freezeReviewerVisibility(atMs: number): void {
    if (this.reviewerVisibilityFrozenCount === null) {
      this.reviewerVisibilityFrozenCount = this.caseMessages.length;
      this.effectHistory.push({ kind: 'reviewer_visibility_frozen', atMs });
    }
  }

  /** Slice 7.3.1 Finding 1: Unfreezes reviewer visibility once authoritative unresolved state is confirmed. */
  unfreezeReviewerVisibility(atMs: number): void {
    if (this.reviewerVisibilityFrozenCount !== null) {
      this.reviewerVisibilityFrozenCount = null;
      this.effectHistory.push({ kind: 'reviewer_visibility_unfrozen', atMs });
    }
  }

  isReviewerVisibilityFrozen(): boolean {
    return this.reviewerVisibilityFrozenCount !== null;
  }

  recordWithheldIntakeEffect(evidenceRef: string, atMs: number): void {
    this.effectHistory.push({ kind: 'evidence_intake_withheld', atMs, detail: evidenceRef });
  }

  validateEvidenceSubmission(input: EvidenceSubmissionInput): { readonly valid: boolean; readonly reason?: string } {
    if (this.accessClosed || this.purged) return { valid: false, reason: 'case_closed' };
    if (input.previewedAndConfirmed === false) {
      return { valid: false, reason: 'evidence_not_previewed_and_confirmed' };
    }
    if (!input.evidenceRef.startsWith('ev_')) {
      return { valid: false, reason: 'invalid_mock_evidence_ref' };
    }
    if (input.translatedFromLanguage !== undefined && !input.originalRef) {
      return { valid: false, reason: 'translation_requires_original_ref' };
    }
    if (input.mockMetadata) {
      for (const [k, v] of Object.entries(input.mockMetadata)) {
        const joined = `${k}:${v}`;
        if (IDENTIFYING_PATTERNS.some((re) => re.test(joined))) {
          return { valid: false, reason: 'identifying_metadata_rejected' };
        }
      }
    }
    if (IDENTIFYING_PATTERNS.some((re) => re.test(input.summary))) {
      return { valid: false, reason: 'identifying_text_rejected' };
    }
    const candidateText = `[${input.party}] ${input.evidenceRef}: ${input.summary}`.toLowerCase();
    for (const secret of this.forbiddenIdentifiers) {
      if (candidateText.includes(secret)) {
        return { valid: false, reason: 'identifying_text_rejected' };
      }
    }
    return { valid: true };
  }

  submitEvidence(input: EvidenceSubmissionInput, atMs: number): { readonly accepted: boolean; readonly reason?: string } {
    const check = this.validateEvidenceSubmission(input);
    if (!check.valid) return { accepted: false, reason: check.reason };
    this.pushCheckedMessage({
      kind: 'evidence_entry',
      party: input.party,
      evidenceRef: input.evidenceRef,
      authLabel: input.authLabel ?? 'unverified_submission',
      forwardingProvesAuthenticity: false,
      ...(input.translatedFromLanguage !== undefined ? { translatedFromLanguage: input.translatedFromLanguage } : {}),
      ...(input.originalRef !== undefined ? { originalRef: input.originalRef } : {}),
      text: `[${input.party}] ${input.evidenceRef}: ${input.summary}`,
      atMs,
    });
    this.effectHistory.push({ kind: 'evidence_accepted', atMs, detail: input.evidenceRef });
    return { accepted: true };
  }

  /** O4.4 C: Allows either party to challenge a material translation error against the original. */
  challengeTranslation(input: {
    readonly evidenceRef: string;
    readonly party: 'hirer' | 'worker';
    readonly reason: string;
    readonly atMs: number;
  }): { readonly ok: boolean; readonly reason?: string } {
    if (this.accessClosed || this.purged) return { ok: false, reason: 'case_closed' };
    if (this.reviewerVisibilityFrozenCount !== null) {
      return { ok: false, reason: 'settlement_outcome_uncertain' };
    }
    const found = this.caseMessages.find(
      (m) => m.kind === 'evidence_entry' && m.evidenceRef === input.evidenceRef && m.translatedFromLanguage !== undefined,
    );
    if (!found) return { ok: false, reason: 'translated_evidence_not_found' };
    this.pushCheckedMessage({
      kind: 'translation_challenge',
      party: input.party,
      evidenceRef: input.evidenceRef,
      text: `[${input.party}] translation challenge on ${input.evidenceRef}: ${input.reason}`,
      atMs: input.atMs,
    });
    return { ok: true };
  }

  /**
   * Slice 7.1 Important 5 (O4.9 amendment): Opens the narrow frozen-record read-only window
   * for the unvoted 3rd seat IMMEDIATELY when 2 matching votes establish a panel ruling
   * (while settlement receipt is still pending), revoking all other seats at once.
   */
  openPendingRulingThirdSeatWindow(
    atMs: number,
    exception: {
      readonly seatLabel: SeatLabel;
      readonly caseViewToken: string;
      readonly expiresAtMs: number;
    },
  ): void {
    const frozenMessageCount = this.caseMessages.length;
    this.accessClosed = true;
    this.revokeAllSeats(atMs);
    this.revokedTokens.delete(exception.caseViewToken);
    this.compensationException = {
      seatLabel: exception.seatLabel,
      caseViewToken: exception.caseViewToken,
      expiresAtMs: exception.expiresAtMs,
      frozenMessageCount,
      outcomeHiddenInUi: true,
      publicSettlementMayRevealOutcome: true,
    };
    this.effectHistory.push({ kind: 'third_seat_window_opened', atMs, detail: exception.seatLabel });
  }

  /**
   * Closes case access on settlement, starts the 30-day encrypted retention clock, and
   * optionally preserves the narrow O4.9 C frozen-record read-only exception for an unvoted 3rd seat.
   */
  closeCaseAccess(
    atMs: number,
    outcomeLabel: string,
    compensationVoteException?: {
      readonly seatLabel: SeatLabel;
      readonly caseViewToken: string;
      readonly expiresAtMs: number;
    },
  ): void {
    const alreadyClosed = this.closedAtMs !== null;
    const preservedFrozenCount =
      this.compensationException?.frozenMessageCount ??
      this.reviewerVisibilityFrozenCount ??
      this.caseMessages.length;
    this.reviewerVisibilityFrozenCount = null;
    this.accessClosed = true;
    if (!alreadyClosed) {
      this.closedAtMs = atMs;
      this.retentionExpiresAtMs = atMs + CASE_RETENTION_MS;
    }
    this.revokeAllSeats(atMs);

    if (compensationVoteException) {
      this.revokedTokens.delete(compensationVoteException.caseViewToken);
      this.compensationException = {
        seatLabel: compensationVoteException.seatLabel,
        caseViewToken: compensationVoteException.caseViewToken,
        expiresAtMs: compensationVoteException.expiresAtMs,
        frozenMessageCount: preservedFrozenCount,
        outcomeHiddenInUi: true,
        publicSettlementMayRevealOutcome: true,
      };
    }

    if (!alreadyClosed) {
      this.pushCheckedMessage({
        kind: 'system_closed',
        text: `Case closed (${outcomeLabel}). Case-scoped access has ended.`,
        atMs,
      });
      this.effectHistory.push({ kind: 'case_closed', atMs, detail: outcomeLabel });
    }
  }

  revokeCompensationException(atMs: number): void {
    if (this.compensationException) {
      const seatLabel = this.compensationException.seatLabel;
      this.revokedTokens.add(this.compensationException.caseViewToken);
      const seat = this.seats.get(seatLabel);
      if (seat) {
        this.seats.set(seatLabel, { ...seat, active: false, revokedAtMs: atMs });
      }
      this.compensationException = null;
      this.effectHistory.push({ kind: 'compensation_exception_revoked', atMs, detail: seatLabel });
    }
  }

  placeRetentionHold(holdId: string, reason: string): void {
    this.retentionHolds.set(holdId, reason);
  }

  releaseRetentionHold(holdId: string): void {
    this.retentionHolds.delete(holdId);
  }

  /** O4.11 C1: Deletes encrypted case thread after 30d unless an active complaint/legal hold applies. */
  purgeIfRetentionExpired(nowMs: number): {
    readonly purged: boolean;
    readonly held: boolean;
    readonly copiesNotGuaranteedErased: true;
  } {
    if (this.retentionExpiresAtMs === null || nowMs <= this.retentionExpiresAtMs) {
      return { purged: false, held: this.retentionHolds.size > 0, copiesNotGuaranteedErased: true };
    }
    if (this.retentionHolds.size > 0) {
      return { purged: false, held: true, copiesNotGuaranteedErased: true };
    }
    this.caseMessages.length = 0;
    this.purged = true;
    return { purged: true, held: false, copiesNotGuaranteedErased: true };
  }

  /** Returns what an arbiter seat token is permitted to read (NEVER pre-dispute history or DM paths). */
  readAsSeat(
    caseViewToken: string,
    nowMs?: number,
  ): {
    readonly allowed: boolean;
    readonly visiblePriorMessages: readonly PriorThreadMessage[];
    readonly visibleCaseMessages: readonly CaseThreadMessage[];
    readonly outcomeHiddenInUi?: boolean;
    readonly publicSettlementMayRevealOutcome?: boolean;
  } {
    if (this.purged || this.revokedTokens.has(caseViewToken)) {
      return { allowed: false, visiblePriorMessages: [], visibleCaseMessages: [] };
    }
    if (this.accessClosed) {
      const exc = this.compensationException;
      if (exc && exc.caseViewToken === caseViewToken) {
        if (nowMs !== undefined && nowMs > exc.expiresAtMs) {
          return { allowed: false, visiblePriorMessages: [], visibleCaseMessages: [] };
        }
        return {
          allowed: true,
          visiblePriorMessages: [],
          // Frozen pre-ruling record only (hides system_closed outcome in voting UI!)
          visibleCaseMessages: this.caseMessages.slice(0, exc.frozenMessageCount),
          outcomeHiddenInUi: true,
          publicSettlementMayRevealOutcome: true,
        };
      }
      return { allowed: false, visiblePriorMessages: [], visibleCaseMessages: [] };
    }
    const matching = [...this.seats.values()].find((s) => s.caseViewToken === caseViewToken && s.active);
    if (!matching) {
      return { allowed: false, visiblePriorMessages: [], visibleCaseMessages: [] };
    }
    return {
      allowed: true,
      visiblePriorMessages: [], // Hard blind-operator boundary: zero prior history
      visibleCaseMessages:
        this.reviewerVisibilityFrozenCount !== null
          ? this.caseMessages.slice(0, this.reviewerVisibilityFrozenCount)
          : [...this.caseMessages],
    };
  }

  /** Slice 7.3.1 Finding 1: Returns what a Safe reviewer can see (also frozen during uncertain settlement). */
  readAsSafeReviewer(): {
    readonly allowed: boolean;
    readonly visibleCaseMessages: readonly CaseThreadMessage[];
  } {
    if (this.purged || this.accessClosed) {
      return { allowed: false, visibleCaseMessages: [] };
    }
    return {
      allowed: true,
      visibleCaseMessages:
        this.reviewerVisibilityFrozenCount !== null
          ? this.caseMessages.slice(0, this.reviewerVisibilityFrozenCount)
          : [...this.caseMessages],
    };
  }

  getAllCaseMessages(): readonly CaseThreadMessage[] {
    return [...this.caseMessages];
  }

  getPreDisputeMessagesCount(): number {
    return this.priorMessages.length;
  }

  getActiveSeatCount(): number {
    return [...this.seats.values()].filter((s) => s.active).length;
  }

  getRetentionExpiresAtMs(): number | null {
    return this.retentionExpiresAtMs;
  }

  isPurged(): boolean {
    return this.purged;
  }

  /** Slice 7.3 Invariant 2: Append-only effect history for proving zero transient grants or duplicate closures. */
  getEffectHistory(): readonly ThreadEffectEvent[] {
    return [...this.effectHistory];
  }

  serializeThreadState(): string {
    const snap: SerializedThreadSnapshot = {
      jobThreadId: this.jobThreadId,
      arbitrationThreadId: this.arbitrationThreadId,
      priorMessages: this.priorMessages,
      caseMessages: this.caseMessages,
      seats: [...this.seats.entries()],
      revokedTokens: [...this.revokedTokens],
      forbiddenIdentifiers: [...this.forbiddenIdentifiers],
      accessClosed: this.accessClosed,
      closedAtMs: this.closedAtMs,
      retentionExpiresAtMs: this.retentionExpiresAtMs,
      retentionHolds: [...this.retentionHolds.entries()],
      purged: this.purged,
      compensationException: this.compensationException,
      tokenCounter: this.tokenCounter,
      effectHistory: this.effectHistory,
      reviewerVisibilityFrozenCount: this.reviewerVisibilityFrozenCount,
    };
    return JSON.stringify(snap);
  }

  static restoreThreadState(raw: string): FakeCaseThreadSink {
    const parsed = JSON.parse(raw) as SerializedThreadSnapshot;
    const sink = new FakeCaseThreadSink();
    (sink as { jobThreadId: string }).jobThreadId = parsed.jobThreadId;
    (sink as { arbitrationThreadId: string }).arbitrationThreadId = parsed.arbitrationThreadId;
    sink.priorMessages.push(...parsed.priorMessages);
    sink.caseMessages.push(...parsed.caseMessages);
    for (const [label, seat] of parsed.seats) {
      sink.seats.set(label, seat);
    }
    for (const token of parsed.revokedTokens) {
      sink.revokedTokens.add(token);
    }
    for (const id of parsed.forbiddenIdentifiers) {
      sink.forbiddenIdentifiers.add(id);
    }
    for (const [holdId, reason] of parsed.retentionHolds ?? []) {
      sink.retentionHolds.set(holdId, reason);
    }
    sink.accessClosed = parsed.accessClosed;
    sink.closedAtMs = parsed.closedAtMs ?? null;
    sink.retentionExpiresAtMs = parsed.retentionExpiresAtMs ?? null;
    sink.purged = parsed.purged ?? false;
    sink.compensationException = parsed.compensationException ?? null;
    sink.tokenCounter = parsed.tokenCounter;
    if (Array.isArray(parsed.effectHistory)) {
      sink.effectHistory.push(...parsed.effectHistory);
    }
    sink.reviewerVisibilityFrozenCount = parsed.reviewerVisibilityFrozenCount ?? null;
    return sink;
  }

  /** Verifies no registered arbiter handle/inbox/address or search-ring string leaked into any party-visible message. */
  assertNoIdentityOrAreaLeak(forbiddenExtraStrings: readonly string[] = []): void {
    const allForbidden = [
      ...this.forbiddenIdentifiers,
      ...forbiddenExtraStrings.map((s) => s.toLowerCase()),
    ];
    for (const msg of this.caseMessages) {
      const lower = msg.text.toLowerCase();
      for (const secret of allForbidden) {
        if (secret.length > 0 && lower.includes(secret)) {
          throw new Error(`PRIVACY_LEAK: forbidden string "${secret}" appeared in case message "${msg.text}"`);
        }
      }
    }
  }

  private pushCheckedMessage(msg: CaseThreadMessage): void {
    const lower = msg.text.toLowerCase();
    for (const secret of this.forbiddenIdentifiers) {
      if (lower.includes(secret)) {
        throw new Error(`PRIVACY_LEAK: attempted to write arbiter identifier "${secret}" to case thread`);
      }
    }
    this.caseMessages.push(msg);
  }
}
