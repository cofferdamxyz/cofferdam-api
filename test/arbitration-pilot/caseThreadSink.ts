// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Fake blind-operator, case-scoped conversation view (decisions 0039 & 0142 §6).
// Enforces:
// - Automatic seating of 3 anonymous case-only tokens (`seat_1..3`), never XMTP handles/inboxes/keys.
// - Immediate seat revocation on recusal (persisted across outages and JSON restarts).
// - Exact party-visible prompt when panel joins; truthful Cofferdam Safe notice on launch/fallback.
// - Zero access to pre-dispute conversation history.
// - Sanitized mock evidence references only (rejects EXIF/GPS/contact/handle/0x leaks).
// - Immediate access expiry on case closure.

import type { EvidenceSubmissionInput } from './types.ts';

export const PANEL_SEATED_SYSTEM_MESSAGE =
  'Three arbiters have joined. Hirer and worker: please share your account of what happened and any relevant photos or other evidence here.';

export type SeatLabel = 'seat_1' | 'seat_2' | 'seat_3';

export interface CaseSeatToken {
  readonly seatLabel: SeatLabel;
  readonly caseViewToken: string;
  readonly active: boolean;
  readonly grantedAtMs: number;
  readonly revokedAtMs: number | null;
}

export interface CaseThreadMessage {
  readonly kind: 'system_panel_seated' | 'system_safe_assigned' | 'evidence_entry' | 'system_closed';
  readonly text: string;
  readonly atMs: number;
  readonly deadlineMs?: number;
  readonly party?: 'hirer' | 'worker';
  readonly evidenceRef?: string;
}

export interface PriorThreadMessage {
  readonly id: string;
  readonly sender: 'hirer' | 'worker';
  readonly body: string;
  readonly atMs: number;
}

interface SerializedThreadSnapshot {
  readonly priorMessages: readonly PriorThreadMessage[];
  readonly caseMessages: readonly CaseThreadMessage[];
  readonly seats: readonly [SeatLabel, CaseSeatToken][];
  readonly revokedTokens: readonly string[];
  readonly forbiddenIdentifiers: readonly string[];
  readonly accessClosed: boolean;
  readonly tokenCounter: number;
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
  private readonly priorMessages: PriorThreadMessage[] = [];
  private readonly caseMessages: CaseThreadMessage[] = [];
  private readonly seats = new Map<SeatLabel, CaseSeatToken>();
  private readonly revokedTokens = new Set<string>();
  private readonly forbiddenIdentifiers = new Set<string>();
  private accessClosed = false;
  private tokenCounter = 0;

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
    return seated;
  }

  /** Immediately revokes one departing seat's case-view token (before any replacement lookup). */
  revokeSeat(seatLabel: SeatLabel, atMs: number): void {
    const prev = this.seats.get(seatLabel);
    if (prev) {
      this.revokedTokens.add(prev.caseViewToken);
      if (prev.active) {
        this.seats.set(seatLabel, { ...prev, active: false, revokedAtMs: atMs });
      }
    }
  }

  /** Revokes every active seat token (e.g. before locking Safe fallback or on closure). */
  revokeAllSeats(atMs: number): void {
    for (const [label, seat] of this.seats.entries()) {
      this.revokedTokens.add(seat.caseViewToken);
      if (seat.active) {
        this.seats.set(label, { ...seat, active: false, revokedAtMs: atMs });
      }
    }
  }

  /** Grants a fresh case-view token to a newly seated replacement arbiter. */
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
    return next;
  }

  announceSafeReview(atMs: number, evidenceDeadlineMs: number, reason: 'launch' | 'shortage_fallback'): void {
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
  }

  submitEvidence(input: EvidenceSubmissionInput, atMs: number): { readonly accepted: boolean; readonly reason?: string } {
    if (this.accessClosed) return { accepted: false, reason: 'case_closed' };
    if (!input.evidenceRef.startsWith('ev_')) {
      return { accepted: false, reason: 'invalid_mock_evidence_ref' };
    }
    if (input.mockMetadata) {
      for (const [k, v] of Object.entries(input.mockMetadata)) {
        const joined = `${k}:${v}`;
        if (IDENTIFYING_PATTERNS.some((re) => re.test(joined))) {
          return { accepted: false, reason: 'identifying_metadata_rejected' };
        }
      }
    }
    if (IDENTIFYING_PATTERNS.some((re) => re.test(input.summary))) {
      return { accepted: false, reason: 'identifying_text_rejected' };
    }
    this.pushCheckedMessage({
      kind: 'evidence_entry',
      party: input.party,
      evidenceRef: input.evidenceRef,
      text: `[${input.party}] ${input.evidenceRef}: ${input.summary}`,
      atMs,
    });
    return { accepted: true };
  }

  closeCaseAccess(atMs: number, outcomeLabel: string): void {
    this.accessClosed = true;
    this.revokeAllSeats(atMs);
    this.pushCheckedMessage({
      kind: 'system_closed',
      text: `Case closed (${outcomeLabel}). Case-scoped access has ended.`,
      atMs,
    });
  }

  /** Returns what an arbiter seat token is permitted to read (NEVER pre-dispute history). */
  readAsSeat(caseViewToken: string): {
    readonly allowed: boolean;
    readonly visiblePriorMessages: readonly PriorThreadMessage[];
    readonly visibleCaseMessages: readonly CaseThreadMessage[];
  } {
    if (this.accessClosed || this.revokedTokens.has(caseViewToken)) {
      return { allowed: false, visiblePriorMessages: [], visibleCaseMessages: [] };
    }
    const matching = [...this.seats.values()].find((s) => s.caseViewToken === caseViewToken && s.active);
    if (!matching) {
      return { allowed: false, visiblePriorMessages: [], visibleCaseMessages: [] };
    }
    return {
      allowed: true,
      visiblePriorMessages: [], // Hard blind-operator boundary: zero prior history
      visibleCaseMessages: [...this.caseMessages],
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

  serializeThreadState(): string {
    const snap: SerializedThreadSnapshot = {
      priorMessages: this.priorMessages,
      caseMessages: this.caseMessages,
      seats: [...this.seats.entries()],
      revokedTokens: [...this.revokedTokens],
      forbiddenIdentifiers: [...this.forbiddenIdentifiers],
      accessClosed: this.accessClosed,
      tokenCounter: this.tokenCounter,
    };
    return JSON.stringify(snap);
  }

  static restoreThreadState(raw: string): FakeCaseThreadSink {
    const parsed = JSON.parse(raw) as SerializedThreadSnapshot;
    const sink = new FakeCaseThreadSink();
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
    sink.accessClosed = parsed.accessClosed;
    sink.tokenCounter = parsed.tokenCounter;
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
