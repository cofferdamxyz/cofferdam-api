// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Randomized domestic arbiter panel selector & independent shortage verifier
// (decisions 0142 §5 & 0147 O4.1–O4.8, O4.10, O6; Slice 7.1 hardened).
// - Explicit positive qualifications (missing/inconsistent observations return retryable_outage, NEVER shortage).
// - Renewable availability <= 8h, max 1 active accepted case (`ActiveCaseCapacityTracker`), ignored invite disables availability.
// - Auditable uniform randomized draw via injected SimulationRng from >= 12 domestic eligible candidates
//   (3 primary seats + 3 distinct reserves + remaining eligible domestic pool).
// - Standalone deterministic `verifyShortageRecord(record, snapshot)` required before any Safe fallback transfer.
//
// Test-only; zero runtime imports, VERDICT: BLOCK DEPLOY.

import type { ArbiterConductLedger } from './conductLedger.ts';
import type {
  ArbiterCandidate,
  CandidateDirectory,
  FrozenEscrowPolicySnapshot,
  InvitePreview,
  LanguageCode,
  OutageReason,
  PanelSelectionResult,
  ShortageRecord,
  SimulationRng,
} from './types.ts';

export const REQUIRED_PANEL_SIZE = 3;
export const REQUIRED_RESERVE_SIZE = 3;
export const MIN_INITIAL_DRAW_CANDIDATES = 12;

export const PANEL_TIMING_MS = {
  MAX_AVAILABILITY_MS: 8 * 3_600_000,
  INVITE_EXPIRY_MS: 15 * 60_000,
  MAX_FORMATION_WINDOW_MS: 2 * 3_600_000,
  SEAT_VOTE_DEADLINE_MS: 24 * 3_600_000,
} as const;

export interface CapacityEffectEvent {
  readonly kind: 'seat_acquired' | 'seat_released' | 'availability_disabled' | 'availability_reenabled';
  readonly personId: string;
  readonly escrowId?: string;
  readonly inviteKey?: string;
}

/** O4.7 C: Tracks single active accepted case capacity per person & ignored-invite availability disablement. */
export class ActiveCaseCapacityTracker {
  private readonly activeCaseByPerson = new Map<string, string>();
  private readonly availabilityDisabledPersons = new Set<string>();
  private readonly appliedIgnoredInviteKeys = new Set<string>();
  private readonly effectHistory: CapacityEffectEvent[] = [];

  hasActiveCase(personId: string): boolean {
    return this.activeCaseByPerson.has(personId);
  }

  getActiveCase(personId: string): string | undefined {
    return this.activeCaseByPerson.get(personId);
  }

  acquireSeat(personId: string, escrowId: string): boolean {
    const existing = this.activeCaseByPerson.get(personId);
    if (existing !== undefined && existing !== escrowId) {
      return false;
    }
    if (existing === escrowId) {
      return true; // idempotent
    }
    this.activeCaseByPerson.set(personId, escrowId);
    this.effectHistory.push({ kind: 'seat_acquired', personId, escrowId });
    return true;
  }

  releaseSeat(personId: string, escrowId: string): void {
    if (this.activeCaseByPerson.get(personId) === escrowId) {
      this.activeCaseByPerson.delete(personId);
      this.effectHistory.push({ kind: 'seat_released', personId, escrowId });
    }
  }

  disableAvailabilityForIgnoredInvite(personId: string, inviteKey?: string): boolean {
    if (inviteKey !== undefined) {
      const dedupeKey = `${personId}:${inviteKey}`;
      if (this.appliedIgnoredInviteKeys.has(dedupeKey)) {
        return false; // idempotent per ignored invitation
      }
      this.appliedIgnoredInviteKeys.add(dedupeKey);
    }
    this.availabilityDisabledPersons.add(personId);
    this.effectHistory.push({
      kind: 'availability_disabled',
      personId,
      ...(inviteKey !== undefined ? { inviteKey } : {}),
    });
    return true;
  }

  isAvailabilityDisabled(personId: string): boolean {
    return this.availabilityDisabledPersons.has(personId);
  }

  reEnableAvailability(personId: string): void {
    if (this.availabilityDisabledPersons.delete(personId)) {
      this.effectHistory.push({ kind: 'availability_reenabled', personId });
    }
  }

  getEffectHistory(): readonly CapacityEffectEvent[] {
    return [...this.effectHistory];
  }
}

/** Reproducible seeded Mulberry32 simulation PRNG (replaces closest/ID-first selection). */
export function createSeededSimulationRng(seed = 0x51c7_0007): SimulationRng {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    },
  };
}

const VALID_LANGUAGE_CODES = new Set<string>(['en', 'pt', 'es']);

function isValidLanguageCode(lang: unknown): lang is LanguageCode {
  return typeof lang === 'string' && VALID_LANGUAGE_CODES.has(lang);
}

/** O4.7 C & O4.4 C: Builds pre-acceptance invite preview from explicit frozen caseLanguage (zero country guessing). */
export function buildInvitePreview(
  snapshot: FrozenEscrowPolicySnapshot,
  deadlineMs: number,
): InvitePreview {
  const language = snapshot.workPlace.caseLanguage;
  if (!isValidLanguageCode(language)) {
    throw new Error(`missing_or_invalid_case_language: ${String(language)}`);
  }
  return {
    category: snapshot.workPlace.kind === 'onsite' ? 'onsite_one_off_escrow' : 'remote_one_off_escrow',
    language,
    workload: 'standard_one_off_review',
    compensationPerSeat: snapshot.disputeDepositFunded / 3n,
    deadlineMs,
    expertiseRequirement: snapshot.technicalSpecialtyCode ?? null,
  };
}

export interface PanelSelectionOptions {
  readonly directory: CandidateDirectory;
  readonly snapshot: FrozenEscrowPolicySnapshot;
  /** Candidates already seated, recused, or removed from this case. */
  readonly excludedPersonIds?: ReadonlySet<string>;
  /** Current simulated clock time (ms) for O4.7 availability & O4.10 conduct checks. */
  readonly nowMs: number;
  /** Optional O4.10 C private conduct/reliability ledger. */
  readonly conductLedger?: ArbiterConductLedger;
  /** Optional O4.7 C single active case & ignored-invite availability tracker. */
  readonly capacityTracker?: ActiveCaseCapacityTracker;
  /** Optional O4.5 C reproducible simulation randomness. */
  readonly rng?: SimulationRng;
  /** O4.8 C: simulates unavailable randomness (must return retryable_outage, NEVER shortage). */
  readonly randomnessUnavailable?: boolean;
  /** Number of formation attempts recorded for O4.8 ShortageRecord. */
  readonly formationAttempts?: number;
}

type CandidateClassification =
  | 'ok'
  | 'incomplete_observation'
  | 'qualification'
  | 'conflict'
  | 'availability';

function classifyCandidateRejection(
  candidate: ArbiterCandidate,
  snapshot: FrozenEscrowPolicySnapshot,
  excludedPersonIds: ReadonlySet<string>,
  nowMs: number,
  conductLedger?: ArbiterConductLedger,
  capacityTracker?: ActiveCaseCapacityTracker,
): CandidateClassification {
  // Slice 7.1 Important 8: Distinguish missing/inconsistent observations from genuine ineligibility!
  if (
    typeof candidate.optedIn !== 'boolean' ||
    typeof candidate.countryVerified !== 'boolean' ||
    typeof candidate.passportBoundHuman !== 'boolean' ||
    typeof candidate.ageYears !== 'number' ||
    !Number.isFinite(candidate.ageYears) ||
    typeof candidate.hasActiveHighPasskey !== 'boolean' ||
    typeof candidate.goodStanding !== 'boolean' ||
    typeof candidate.acceptedConductAndConfidentiality !== 'boolean' ||
    typeof candidate.trainingAssessmentPassed !== 'boolean' ||
    typeof candidate.availableFromMs !== 'number' ||
    !Number.isFinite(candidate.availableFromMs) ||
    typeof candidate.availableUntilMs !== 'number' ||
    !Number.isFinite(candidate.availableUntilMs) ||
    typeof candidate.activeCaseCount !== 'number' ||
    !Number.isFinite(candidate.activeCaseCount) ||
    !Array.isArray(candidate.verifiedLanguages) ||
    !candidate.verifiedLanguages.every((l) => isValidLanguageCode(l)) ||
    candidate.availableUntilMs < candidate.availableFromMs ||
    candidate.availableUntilMs - candidate.availableFromMs > PANEL_TIMING_MS.MAX_AVAILABILITY_MS ||
    candidate.activeCaseCount < 0
  ) {
    return 'incomplete_observation';
  }

  // O4.1 B & O4.2 C & O4.3 C explicit positive qualification checks
  if (candidate.role !== 'user') return 'qualification';
  if (!candidate.optedIn || !candidate.countryVerified) return 'qualification';
  if (!candidate.passportBoundHuman) return 'qualification';
  if (candidate.ageYears < 18) return 'qualification';
  if (!candidate.hasActiveHighPasskey) return 'qualification';
  if (!candidate.goodStanding) return 'qualification';
  if (!candidate.acceptedConductAndConfidentiality) return 'qualification';
  if (!candidate.trainingAssessmentPassed) return 'qualification';

  // O4.10 C private conduct/reliability eligibility
  if (conductLedger) {
    if (!conductLedger.checkPanelEligibility(candidate.personId, nowMs).eligible) {
      return 'qualification';
    }
  }

  // O4.6 C1 blind conflict check: ONLY direct assignment participants & case exclusions
  // (No historical commercial sweep, no companyAnchor sweep, no social-graph/blocked sweep!)
  if (
    candidate.candidateId === snapshot.funderId ||
    candidate.candidateId === snapshot.workerId ||
    candidate.personId === snapshot.funderId ||
    candidate.personId === snapshot.workerId ||
    excludedPersonIds.has(candidate.personId)
  ) {
    return 'conflict';
  }

  // O4.7 C availability & single active case limit
  if (
    candidate.availabilityDisabledByIgnoredInvite === true ||
    capacityTracker?.isAvailabilityDisabled(candidate.personId) === true
  ) {
    return 'availability';
  }
  if (candidate.activeCaseCount >= 1 || capacityTracker?.hasActiveCase(candidate.personId) === true) {
    return 'availability';
  }
  if (nowMs < candidate.availableFromMs || nowMs > candidate.availableUntilMs) {
    return 'availability';
  }

  return 'ok';
}

function uniformShuffle<T>(items: readonly T[], rng: SimulationRng): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng.next() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

function drawThreeSeatsAndThreeReserves(
  eligiblePool: readonly ArbiterCandidate[],
  technicalSpecialtyCode: string | undefined,
  rng: SimulationRng,
): {
  readonly selected: readonly [ArbiterCandidate, ArbiterCandidate, ArbiterCandidate];
  readonly reserves: readonly [ArbiterCandidate, ArbiterCandidate, ArbiterCandidate];
  readonly remainingEligiblePool: readonly ArbiterCandidate[];
  readonly specialistSeated: boolean;
  readonly specialistUnavailableDisclosed: boolean;
} {
  // Canonicalize input order before uniform shuffle so identical pools + seed give identical unbiased draws.
  const canonical = [...eligiblePool].sort((a, b) => a.candidateId.localeCompare(b.candidateId));

  let specialistSeated = false;
  let specialistUnavailableDisclosed = false;
  const chosenPrimary: ArbiterCandidate[] = [];
  const chosenIds = new Set<string>();

  if (technicalSpecialtyCode !== undefined) {
    const specialists = canonical.filter((c) => c.verifiedSpecialties?.includes(technicalSpecialtyCode));
    if (specialists.length > 0) {
      const pickedSpec = uniformShuffle(specialists, rng)[0]!;
      chosenPrimary.push(pickedSpec);
      chosenIds.add(pickedSpec.personId);
      specialistSeated = true;
    } else {
      // O4.2 C & O4.8 C: missing domestic specialist is disclosed and falls back to 3 generalists (NEVER Safe fallback!)
      specialistUnavailableDisclosed = true;
    }
  }

  const remaining = uniformShuffle(
    canonical.filter((c) => !chosenIds.has(c.personId)),
    rng,
  );
  while (chosenPrimary.length < REQUIRED_PANEL_SIZE) {
    const next = remaining.shift()!;
    chosenPrimary.push(next);
  }
  const reserves = remaining.slice(0, REQUIRED_RESERVE_SIZE);
  const rest = remaining.slice(REQUIRED_RESERVE_SIZE);

  return {
    selected: [chosenPrimary[0]!, chosenPrimary[1]!, chosenPrimary[2]!],
    reserves: [reserves[0]!, reserves[1]!, reserves[2]!],
    remainingEligiblePool: rest,
    specialistSeated,
    specialistUnavailableDisclosed,
  };
}

/**
 * O4.8 C (Slice 7.1 Important 8): Standalone deterministic verifier over a synthetic `ShortageRecord`.
 * Must return `{ valid: true }` before ANY irreversible transfer to `safe_fallback_locked`.
 */
export function verifyShortageRecord(
  record: ShortageRecord | null | undefined,
  snapshot: FrozenEscrowPolicySnapshot,
): { readonly valid: boolean; readonly reason?: string } {
  if (!record) return { valid: false, reason: 'missing_shortage_record' };
  if (snapshot.resolverPhase !== 'post_launch_panel_with_safe_fallback') {
    return { valid: false, reason: 'safe_fallback_not_preauthorized_in_policy' };
  }
  if (
    record.policyVersion !== snapshot.policyVersion ||
    record.resolverPolicyCommit !== snapshot.resolverPolicyCommit
  ) {
    return { valid: false, reason: 'shortage_policy_commitment_mismatch' };
  }
  const expectedCountry =
    snapshot.workPlace.kind === 'onsite' ? snapshot.workPlace.jobCountry : snapshot.workPlace.hirerCountry;
  const expectedLang = snapshot.workPlace.caseLanguage;
  if (!isValidLanguageCode(expectedLang) || record.targetCountry !== expectedCountry || record.requiredLanguage !== expectedLang) {
    return { valid: false, reason: 'shortage_market_scope_mismatch' };
  }
  if (
    !record.infrastructureHealthy ||
    !record.serviceHealth.directoryHealthy ||
    !record.serviceHealth.randomnessHealthy ||
    !record.serviceHealth.notificationsHealthy ||
    !record.serviceHealth.observationsComplete
  ) {
    return { valid: false, reason: 'unhealthy_infrastructure_or_incomplete_observations' };
  }
  if (record.missingObservationCount > 0) {
    return { valid: false, reason: 'missing_candidate_observations_cannot_prove_shortage' };
  }
  if (record.specialistOnlyShortfall) {
    return { valid: false, reason: 'missing_specialist_alone_never_qualifies' };
  }
  if (record.formationAttempts < 1) {
    return { valid: false, reason: 'no_formation_attempts_recorded' };
  }
  if (record.stageAggregateCounts.length === 0) {
    return { valid: false, reason: 'missing_stage_aggregate_counts' };
  }
  for (let i = 1; i < record.stageAggregateCounts.length; i += 1) {
    if (record.stageAggregateCounts[i]!.eligibleCount < record.stageAggregateCounts[i - 1]!.eligibleCount) {
      return { valid: false, reason: 'non_monotonic_stage_counts' };
    }
  }
  // Slice 7.3.1 Finding 4: Independently validate finite timestamps and window bounds.
  if (typeof record.recordedAtMs !== 'number' || !Number.isFinite(record.recordedAtMs)) {
    return { valid: false, reason: 'invalid_or_nonfinite_timestamps' };
  }
  if (record.formationStartedAtMs !== null || record.formationDeadlineMs !== null) {
    if (
      typeof record.formationStartedAtMs !== 'number' ||
      !Number.isFinite(record.formationStartedAtMs) ||
      typeof record.formationDeadlineMs !== 'number' ||
      !Number.isFinite(record.formationDeadlineMs) ||
      record.formationStartedAtMs > record.formationDeadlineMs ||
      record.formationStartedAtMs > record.recordedAtMs
    ) {
      return { valid: false, reason: 'invalid_formation_window_chronology' };
    }
  }
  const hasDisputeBounds =
    record.disputeOpenedAtMs !== undefined ||
    record.disputeDeadlineMs !== undefined ||
    record.invitationAttempts.length > 0;
  if (hasDisputeBounds) {
    if (
      typeof record.disputeOpenedAtMs !== 'number' ||
      !Number.isFinite(record.disputeOpenedAtMs) ||
      typeof record.disputeDeadlineMs !== 'number' ||
      !Number.isFinite(record.disputeDeadlineMs)
    ) {
      return { valid: false, reason: 'missing_or_nonfinite_dispute_deadline_bounds' };
    }
    if (record.disputeDeadlineMs !== record.disputeOpenedAtMs + snapshot.disputeWindowMs) {
      return { valid: false, reason: 'inconsistent_dispute_deadline_bound' };
    }
    if (record.recordedAtMs > record.disputeDeadlineMs || record.recordedAtMs < record.disputeOpenedAtMs) {
      return { valid: false, reason: 'shortage_recorded_outside_dispute_window' };
    }
    if (record.formationStartedAtMs !== null && record.formationDeadlineMs !== null) {
      if (record.formationStartedAtMs <= record.disputeOpenedAtMs + snapshot.mutualSettlementWindowMs) {
        return { valid: false, reason: 'formation_started_before_settlement_window_closed' };
      }
      const expectedFormationDeadline = Math.min(
        record.disputeDeadlineMs,
        record.formationStartedAtMs + PANEL_TIMING_MS.MAX_FORMATION_WINDOW_MS,
      );
      if (record.formationDeadlineMs !== expectedFormationDeadline) {
        return { valid: false, reason: 'unlawful_formation_deadline_bound' };
      }
    }
  }

  // Slice 7.3 Invariant 3: Independently validate recorded infrastructure incidents (never trust health booleans alone).
  if (record.infrastructureIncidents !== undefined) {
    const seenIncidentIds = new Set<string>();
    for (const incident of record.infrastructureIncidents) {
      if (!incident.incidentId || seenIncidentIds.has(incident.incidentId)) {
        return { valid: false, reason: 'duplicate_or_missing_infrastructure_incident_id' };
      }
      seenIncidentIds.add(incident.incidentId);
      if (incident.escrowId !== snapshot.escrowId) {
        return { valid: false, reason: 'cross_case_infrastructure_incident' };
      }
      if (
        typeof incident.occurredAtMs !== 'number' ||
        !Number.isFinite(incident.occurredAtMs) ||
        incident.occurredAtMs > record.recordedAtMs
      ) {
        return { valid: false, reason: 'inconsistent_infrastructure_incident_chronology' };
      }
      if (
        incident.resolvedAtMs === null ||
        typeof incident.resolvedAtMs !== 'number' ||
        !Number.isFinite(incident.resolvedAtMs) ||
        incident.resolvedBy === null ||
        incident.resolvedBy.trim().length === 0 ||
        incident.resolvedAtMs < incident.occurredAtMs ||
        incident.resolvedAtMs > record.recordedAtMs
      ) {
        return { valid: false, reason: 'unresolved_infrastructure_outage_cannot_prove_shortage' };
      }
    }
  }

  // Slice 7.3 / 7.3.1 Invariant 3 & Findings 4–5: Strict per-attempt proof validation (escrow, slot, per-slot generation,
  // monotonic order, finite timestamps, lawful duration, trusted expiry chronology, and forward non-skipped remediation).
  const seenInviteIds = new Set<string>();
  const attemptById = new Map<string, (typeof record.invitationAttempts)[number]>();
  const attemptsBySlotGen = new Map<string, (typeof record.invitationAttempts)[number][]>();
  const slotMaxGen = new Map<number, number>();
  const slotAcceptedGens = new Map<number, Set<number>>();
  let prevAttemptOrder = 0;
  let prevInvitedAtMs = -Infinity;

  for (const inv of record.invitationAttempts) {
    if (!inv.inviteId || seenInviteIds.has(inv.inviteId)) {
      return { valid: false, reason: 'duplicate_invitation_attempt_id' };
    }
    seenInviteIds.add(inv.inviteId);
    if (inv.escrowId !== snapshot.escrowId) {
      return { valid: false, reason: 'missing_or_mismatched_attempt_escrow_id' };
    }
    if (
      typeof inv.seatSlotIndex !== 'number' ||
      !Number.isInteger(inv.seatSlotIndex) ||
      inv.seatSlotIndex < 0 ||
      inv.seatSlotIndex >= REQUIRED_PANEL_SIZE
    ) {
      return { valid: false, reason: 'missing_or_invalid_attempt_seat_slot' };
    }
    if (typeof inv.generation !== 'number' || !Number.isInteger(inv.generation) || inv.generation < 1) {
      return { valid: false, reason: 'missing_or_invalid_attempt_generation' };
    }
    if ((inv.role === 'primary' || inv.role === 'reserve') && inv.generation !== 1) {
      return { valid: false, reason: 'inconsistent_attempt_role_generation' };
    }
    if (inv.role === 'replacement' && inv.generation < 2) {
      return { valid: false, reason: 'inconsistent_attempt_role_generation' };
    }
    const prevGenForSlot = slotMaxGen.get(inv.seatSlotIndex) ?? 0;
    if (inv.generation < prevGenForSlot) {
      return { valid: false, reason: 'non_monotonic_slot_generation' };
    }
    if (inv.generation > 1 && prevGenForSlot > 0 && inv.generation > prevGenForSlot) {
      const acceptedSet = slotAcceptedGens.get(inv.seatSlotIndex);
      if (!acceptedSet || !acceptedSet.has(inv.generation - 1)) {
        return { valid: false, reason: 'slot_generation_advanced_without_prior_acceptance' };
      }
    }
    slotMaxGen.set(inv.seatSlotIndex, inv.generation);
    if (inv.deliveryStatus === 'delivered' && inv.response === 'accepted') {
      const acceptedSet = slotAcceptedGens.get(inv.seatSlotIndex) ?? new Set<number>();
      acceptedSet.add(inv.generation);
      slotAcceptedGens.set(inv.seatSlotIndex, acceptedSet);
    }

    if (typeof inv.attemptOrder !== 'number' || !Number.isInteger(inv.attemptOrder) || inv.attemptOrder < 1) {
      return { valid: false, reason: 'missing_or_invalid_attempt_order' };
    }
    if (inv.attemptOrder <= prevAttemptOrder) {
      return { valid: false, reason: 'non_monotonic_attempt_order' };
    }
    if (
      typeof inv.invitedAtMs !== 'number' ||
      !Number.isFinite(inv.invitedAtMs) ||
      typeof inv.expiresAtMs !== 'number' ||
      !Number.isFinite(inv.expiresAtMs)
    ) {
      return { valid: false, reason: 'invalid_or_nonfinite_timestamps' };
    }
    if (inv.invitedAtMs < prevInvitedAtMs || inv.invitedAtMs > record.recordedAtMs || inv.expiresAtMs < inv.invitedAtMs) {
      return { valid: false, reason: 'inconsistent_invitation_chronology' };
    }
    if (record.formationStartedAtMs !== null && inv.invitedAtMs < record.formationStartedAtMs) {
      return { valid: false, reason: 'inconsistent_invitation_chronology' };
    }
    if (
      record.disputeDeadlineMs !== null &&
      record.disputeDeadlineMs !== undefined &&
      (inv.invitedAtMs > record.disputeDeadlineMs || inv.expiresAtMs > record.disputeDeadlineMs)
    ) {
      return { valid: false, reason: 'invitation_exceeds_dispute_deadline' };
    }
    prevAttemptOrder = inv.attemptOrder;
    prevInvitedAtMs = inv.invitedAtMs;
    attemptById.set(inv.inviteId, inv);

    const slotGenKey = `${inv.seatSlotIndex}:${inv.generation}`;
    const list = attemptsBySlotGen.get(slotGenKey) ?? [];
    list.push(inv);
    attemptsBySlotGen.set(slotGenKey, list);
  }

  for (const inv of record.invitationAttempts) {
    if (inv.deliveryStatus === 'delivered') {
      if (inv.remediatedByInviteId !== undefined) {
        return { valid: false, reason: 'delivered_attempt_cannot_carry_remediation_link' };
      }
      if (inv.response === 'not_delivered') {
        return { valid: false, reason: 'delivered_attempt_cannot_be_not_delivered' };
      }
      if (inv.response === 'pending') {
        return { valid: false, reason: 'pending_delivered_invitation_retains_response_opportunity' };
      }
      if (inv.response === 'cancelled_case_closed') {
        return { valid: false, reason: 'cancelled_invitation_cannot_prove_shortage' };
      }

      // Slice 7.3.1 Finding 4: Verify lawful invitation duration & deadline bounds (rejects shortened or inflated expiry!).
      const slotGenAttempts = attemptsBySlotGen.get(`${inv.seatSlotIndex}:${inv.generation}`) ?? [];
      const hadPriorSlotFailure = slotGenAttempts.some(
        (prior) => prior.deliveryStatus === 'notification_failed' && prior.attemptOrder! < inv.attemptOrder!,
      );
      const hadPriorGen1Incident =
        inv.generation === 1 &&
        (record.infrastructureIncidents ?? []).some(
          (inc) => inc.generation === 1 && inc.occurredAtMs <= inv.invitedAtMs,
        );
      const isGen1OutageRecovery = inv.generation === 1 && (hadPriorSlotFailure || hadPriorGen1Incident);
      const disputeCap = record.disputeDeadlineMs ?? inv.invitedAtMs + PANEL_TIMING_MS.INVITE_EXPIRY_MS;
      const deadlineCap =
        inv.generation! >= 2
          ? disputeCap
          : isGen1OutageRecovery &&
              record.formationDeadlineMs !== null &&
              inv.invitedAtMs + PANEL_TIMING_MS.INVITE_EXPIRY_MS > record.formationDeadlineMs
            ? disputeCap
            : Math.min(record.formationDeadlineMs ?? Infinity, disputeCap);
      const expectedExpiresAtMs = Math.min(deadlineCap, inv.invitedAtMs + PANEL_TIMING_MS.INVITE_EXPIRY_MS);
      if (inv.expiresAtMs <= inv.invitedAtMs || inv.expiresAtMs !== expectedExpiresAtMs) {
        return { valid: false, reason: 'unlawful_or_shortened_invitation_expiry' };
      }

      // Slice 7.3.1 Finding 4: Trusted response & expiry chronology verification (never fabricate legacy timestamps).
      if (typeof inv.respondedAtMs !== 'number' || !Number.isFinite(inv.respondedAtMs)) {
        return { valid: false, reason: 'missing_or_nonfinite_response_timestamp' };
      }
      if (inv.recordedResponseAtMs !== undefined && inv.recordedResponseAtMs !== null) {
        if (
          typeof inv.recordedResponseAtMs !== 'number' ||
          !Number.isFinite(inv.recordedResponseAtMs) ||
          inv.recordedResponseAtMs < inv.invitedAtMs
        ) {
          return { valid: false, reason: 'invalid_recorded_response_timestamp' };
        }
        if (inv.recordedResponseAtMs <= inv.expiresAtMs && inv.response === 'expired_ignored') {
          return { valid: false, reason: 'timely_recorded_response_replaced_by_expiry' };
        }
      }
      if (inv.response === 'accepted' || inv.response === 'declined') {
        if (
          inv.respondedAtMs < inv.invitedAtMs ||
          inv.respondedAtMs > inv.expiresAtMs ||
          inv.respondedAtMs > record.recordedAtMs
        ) {
          return { valid: false, reason: 'inconsistent_timely_response_chronology' };
        }
        if (
          inv.recordedResponseAtMs !== undefined &&
          inv.recordedResponseAtMs !== null &&
          inv.respondedAtMs !== inv.recordedResponseAtMs
        ) {
          return { valid: false, reason: 'inconsistent_timely_response_chronology' };
        }
      } else if (inv.response === 'expired_ignored') {
        if (
          inv.respondedAtMs <= inv.expiresAtMs ||
          inv.respondedAtMs > record.recordedAtMs ||
          record.recordedAtMs <= inv.expiresAtMs
        ) {
          return { valid: false, reason: 'premature_invitation_expiry_chronology' };
        }
      }
    } else {
      if (inv.response !== 'not_delivered') {
        return { valid: false, reason: 'failed_delivery_must_be_not_delivered' };
      }
      if (inv.expiresAtMs !== inv.invitedAtMs || (inv.respondedAtMs !== null && inv.respondedAtMs !== undefined)) {
        return { valid: false, reason: 'inconsistent_failed_delivery_timestamps' };
      }
      if (!inv.remediatedByInviteId) {
        return { valid: false, reason: 'notification_failure_cannot_prove_shortage' };
      }
      if (inv.remediatedByInviteId === inv.inviteId) {
        return { valid: false, reason: 'cyclic_remediation_reference' };
      }
      const rem = attemptById.get(inv.remediatedByInviteId);
      if (!rem) {
        return { valid: false, reason: 'missing_remediation_target' };
      }
      if (rem.deliveryStatus !== 'delivered') {
        return { valid: false, reason: 'remediation_target_not_delivered' };
      }
      if (rem.escrowId !== inv.escrowId) {
        return { valid: false, reason: 'cross_case_remediation_reference' };
      }
      if (rem.seatSlotIndex !== inv.seatSlotIndex) {
        return { valid: false, reason: 'cross_slot_remediation_reference' };
      }
      if (rem.generation !== inv.generation) {
        return { valid: false, reason: 'cross_generation_remediation_reference' };
      }
      if (rem.attemptOrder! <= inv.attemptOrder! || rem.invitedAtMs < inv.invitedAtMs) {
        return { valid: false, reason: 'non_forward_remediation_reference' };
      }
      if (rem.response !== 'accepted' && rem.response !== 'declined' && rem.response !== 'expired_ignored') {
        return { valid: false, reason: 'remediation_target_not_resolved' };
      }
      // Reject skipped intermediate delivered attempt in the same (slot, generation)
      const slotGenAttempts = attemptsBySlotGen.get(`${inv.seatSlotIndex}:${inv.generation}`) ?? [];
      const hasIntermediateDelivery = slotGenAttempts.some(
        (mid) =>
          mid.deliveryStatus === 'delivered' &&
          mid.attemptOrder! > inv.attemptOrder! &&
          mid.attemptOrder! < rem.attemptOrder!,
      );
      if (hasIntermediateDelivery) {
        return { valid: false, reason: 'skipped_intermediate_delivery_in_remediation' };
      }
    }
  }

  if (
    record.reason === 'confirmed_nationwide_below_12' ||
    record.reason === 'confirmed_domestic_language_shortage'
  ) {
    if (record.invitationAttempts.length > 0) {
      return { valid: false, reason: 'initial_shortage_cannot_include_invitation_attempts' };
    }
    if (record.requiredMinimumCandidates !== MIN_INITIAL_DRAW_CANDIDATES) {
      return { valid: false, reason: 'invalid_initial_minimum_threshold' };
    }
    const finalStageCount = record.stageAggregateCounts[record.stageAggregateCounts.length - 1]!.eligibleCount;
    if (finalStageCount >= MIN_INITIAL_DRAW_CANDIDATES) {
      return { valid: false, reason: 'pool_meets_initial_draw_threshold' };
    }
    if (
      snapshot.workPlace.kind === 'onsite' &&
      record.stageAggregateCounts.length < Math.max(1, snapshot.workPlace.coarseAreaRings.length)
    ) {
      return { valid: false, reason: 'incomplete_domestic_ring_expansion' };
    }
    return { valid: true };
  }

  if (record.reason === 'documented_2h_formation_unsuccessful') {
    if (record.formationStartedAtMs === null || record.formationDeadlineMs === null) {
      return { valid: false, reason: 'missing_formation_window_timestamps' };
    }
    const finalStageCount = record.stageAggregateCounts[record.stageAggregateCounts.length - 1]!.eligibleCount;
    if (record.recordedAtMs <= record.formationDeadlineMs && finalStageCount > 0) {
      return { valid: false, reason: 'formation_window_not_elapsed' };
    }
    const gen1Delivered = record.invitationAttempts.filter(
      (a) => a.generation === 1 && a.deliveryStatus === 'delivered',
    );
    const coveredSlots = new Set(gen1Delivered.map((a) => a.seatSlotIndex!));
    if (coveredSlots.size < REQUIRED_PANEL_SIZE) {
      return { valid: false, reason: 'insufficient_invitation_attempts' };
    }
    const acceptedSlots = new Set(
      gen1Delivered.filter((a) => a.response === 'accepted').map((a) => a.seatSlotIndex!),
    );
    if (acceptedSlots.size >= REQUIRED_PANEL_SIZE) {
      return { valid: false, reason: 'panel_already_formed' };
    }
    return { valid: true };
  }

  if (record.reason === 'exhausted_eligible_replacements') {
    const finalCount = record.stageAggregateCounts[record.stageAggregateCounts.length - 1]!.eligibleCount;
    const hasPending = record.invitationAttempts.some((a) => a.response === 'pending');
    if (finalCount > 0 || hasPending) {
      return { valid: false, reason: 'replacement_candidates_not_exhausted' };
    }
    return { valid: true };
  }

  return { valid: false, reason: 'unknown_shortage_reason' };
}

/**
 * Selects 3 primary seats + 3 distinct reserves via uniform randomized draw from >= 12 distinct
 * eligible available domestic candidates (O4.1–O4.8, O4.10).
 */
export function selectDomesticPanel(options: PanelSelectionOptions): PanelSelectionResult {
  const { directory, snapshot, nowMs } = options;
  const excludedPersonIds = options.excludedPersonIds ?? new Set<string>();
  const rng = options.rng ?? createSeededSimulationRng();
  const targetCountry =
    snapshot.workPlace.kind === 'onsite' ? snapshot.workPlace.jobCountry : snapshot.workPlace.hirerCountry;
  const requiredLanguage = snapshot.workPlace.caseLanguage;
  if (!isValidLanguageCode(requiredLanguage)) {
    return { outcome: 'retryable_outage', reason: 'incomplete_candidate_observations' };
  }

  if (options.randomnessUnavailable) {
    return { outcome: 'retryable_outage', reason: 'randomness_unavailable' };
  }

  const lookup = directory.lookup({ country: targetCountry, nowMs });
  if (!lookup.ok) {
    return { outcome: 'retryable_outage', reason: lookup.reason };
  }

  let excludedCrossBorderCount = 0;
  let excludedConflictCount = 0;
  let excludedDuplicatePersonCount = 0;
  let excludedLanguageCount = 0;
  let excludedQualificationCount = 0;
  let excludedAvailabilityCount = 0;
  let missingObservationCount = 0;

  const domesticPool: ArbiterCandidate[] = [];
  const seenPersons = new Set<string>();
  const seenRoots = new Set<string>();

  for (const candidate of lookup.candidates) {
    if (candidate.country !== targetCountry) {
      excludedCrossBorderCount += 1;
      continue;
    }
    const status = classifyCandidateRejection(
      candidate,
      snapshot,
      excludedPersonIds,
      nowMs,
      options.conductLedger,
      options.capacityTracker,
    );
    if (status === 'incomplete_observation') {
      missingObservationCount += 1;
      continue;
    }
    if (status === 'qualification') {
      excludedQualificationCount += 1;
      continue;
    }
    if (status === 'conflict') {
      excludedConflictCount += 1;
      continue;
    }
    if (status === 'availability') {
      excludedAvailabilityCount += 1;
      continue;
    }
    if (seenPersons.has(candidate.personId) || seenRoots.has(candidate.accountRootId)) {
      excludedDuplicatePersonCount += 1;
      continue;
    }
    if (requiredLanguage !== null && !candidate.verifiedLanguages.includes(requiredLanguage)) {
      excludedLanguageCount += 1;
      continue;
    }
    seenPersons.add(candidate.personId);
    seenRoots.add(candidate.accountRootId);
    domesticPool.push(candidate);
  }

  // Missing/inconsistent candidate observations fail closed as retryable outage, NEVER confirmed shortage!
  if (missingObservationCount > 0 && domesticPool.length < MIN_INITIAL_DRAW_CANDIDATES) {
    return { outcome: 'retryable_outage', reason: 'incomplete_candidate_observations' };
  }

  if (snapshot.workPlace.kind === 'remote') {
    const stageCounts = [{ stageIndex: 0, eligibleCount: domesticPool.length }];
    if (domesticPool.length < MIN_INITIAL_DRAW_CANDIDATES) {
      const shortageReason: ShortageRecord['reason'] =
        excludedLanguageCount > 0
          ? 'confirmed_domestic_language_shortage'
          : 'confirmed_nationwide_below_12';
      return {
        outcome: 'confirmed_shortage',
        eligibleCount: domesticPool.length,
        reason:
          excludedLanguageCount > 0
            ? 'insufficient_language_matches'
            : excludedConflictCount + excludedDuplicatePersonCount > 0
              ? 'insufficient_after_conflicts_and_dedup'
              : 'insufficient_domestic_pool',
        expandedToRingIndex: 0,
        shortageRecord: {
          policyVersion: snapshot.policyVersion,
          resolverPolicyCommit: snapshot.resolverPolicyCommit,
          targetCountry,
          requiredLanguage,
          requiredMinimumCandidates: MIN_INITIAL_DRAW_CANDIDATES,
          stageAggregateCounts: stageCounts,
          formationStartedAtMs: nowMs,
          formationDeadlineMs: nowMs + PANEL_TIMING_MS.MAX_FORMATION_WINDOW_MS,
          formationAttempts: options.formationAttempts ?? 1,
          missingObservationCount: 0,
          specialistOnlyShortfall: false,
          invitationAttempts: [],
          serviceHealth: {
            directoryHealthy: true,
            randomnessHealthy: true,
            notificationsHealthy: true,
            observationsComplete: true,
          },
          recordedAtMs: nowMs,
          infrastructureHealthy: true,
          reason: shortageReason,
        },
      };
    }
    const draw = drawThreeSeatsAndThreeReserves(domesticPool, snapshot.technicalSpecialtyCode, rng);
    return {
      outcome: 'seated',
      selected: draw.selected,
      reserves: draw.reserves,
      remainingEligiblePool: draw.remainingEligiblePool,
      eligiblePoolCount: domesticPool.length,
      specialistSeated: draw.specialistSeated,
      specialistUnavailableDisclosed: draw.specialistUnavailableDisclosed,
      expandedToRingIndex: 0,
      expandedRingLabel: `country:${targetCountry}:lang:${snapshot.workPlace.caseLanguage}`,
      stageAggregateCounts: stageCounts,
      excludedCrossBorderCount,
      excludedConflictCount,
      excludedDuplicatePersonCount,
      excludedLanguageCount,
      excludedQualificationCount,
      excludedAvailabilityCount,
    };
  }

  // On-site: 4-stage domestic expansion (municipality -> metro -> state_province -> country)
  const rings =
    snapshot.workPlace.coarseAreaRings.length > 0
      ? snapshot.workPlace.coarseAreaRings
      : [`country:${targetCountry}`];

  const stageCounts: { readonly stageIndex: number; readonly eligibleCount: number }[] = [];
  let lastRingIndex = 0;

  for (let ringIndex = 0; ringIndex < rings.length; ringIndex += 1) {
    const ring = rings[ringIndex]!;
    lastRingIndex = ringIndex;
    const allowedRings = new Set(rings.slice(0, ringIndex + 1));
    const stagePool = domesticPool.filter((c) => c.coarseAreaRings.some((r) => allowedRings.has(r)));
    stageCounts.push({ stageIndex: ringIndex, eligibleCount: stagePool.length });

    if (stagePool.length >= MIN_INITIAL_DRAW_CANDIDATES) {
      const draw = drawThreeSeatsAndThreeReserves(stagePool, snapshot.technicalSpecialtyCode, rng);
      return {
        outcome: 'seated',
        selected: draw.selected,
        reserves: draw.reserves,
        remainingEligiblePool: draw.remainingEligiblePool,
        eligiblePoolCount: stagePool.length,
        specialistSeated: draw.specialistSeated,
        specialistUnavailableDisclosed: draw.specialistUnavailableDisclosed,
        expandedToRingIndex: ringIndex,
        expandedRingLabel: ring,
        stageAggregateCounts: stageCounts,
        excludedCrossBorderCount,
        excludedConflictCount,
        excludedDuplicatePersonCount,
        excludedLanguageCount,
        excludedQualificationCount,
        excludedAvailabilityCount,
      };
    }
  }

  if (domesticPool.length >= MIN_INITIAL_DRAW_CANDIDATES) {
    lastRingIndex = rings.length;
    stageCounts.push({ stageIndex: lastRingIndex, eligibleCount: domesticPool.length });
    const draw = drawThreeSeatsAndThreeReserves(domesticPool, snapshot.technicalSpecialtyCode, rng);
    return {
      outcome: 'seated',
      selected: draw.selected,
      reserves: draw.reserves,
      remainingEligiblePool: draw.remainingEligiblePool,
      eligiblePoolCount: domesticPool.length,
      specialistSeated: draw.specialistSeated,
      specialistUnavailableDisclosed: draw.specialistUnavailableDisclosed,
      expandedToRingIndex: lastRingIndex,
      expandedRingLabel: `country:${targetCountry}`,
      stageAggregateCounts: stageCounts,
      excludedCrossBorderCount,
      excludedConflictCount,
      excludedDuplicatePersonCount,
      excludedLanguageCount,
      excludedQualificationCount,
      excludedAvailabilityCount,
    };
  }

  const onsiteShortageReason: ShortageRecord['reason'] =
    excludedLanguageCount > 0 ? 'confirmed_domestic_language_shortage' : 'confirmed_nationwide_below_12';
  return {
    outcome: 'confirmed_shortage',
    eligibleCount: domesticPool.length,
    reason:
      excludedLanguageCount > 0
        ? 'insufficient_language_matches'
        : excludedConflictCount + excludedDuplicatePersonCount > 0
          ? 'insufficient_after_conflicts_and_dedup'
          : 'insufficient_domestic_pool',
    expandedToRingIndex: lastRingIndex,
    shortageRecord: {
      policyVersion: snapshot.policyVersion,
      resolverPolicyCommit: snapshot.resolverPolicyCommit,
      targetCountry,
      requiredLanguage,
      requiredMinimumCandidates: MIN_INITIAL_DRAW_CANDIDATES,
      stageAggregateCounts: stageCounts,
      formationStartedAtMs: nowMs,
      formationDeadlineMs: nowMs + PANEL_TIMING_MS.MAX_FORMATION_WINDOW_MS,
      formationAttempts: options.formationAttempts ?? 1,
      missingObservationCount: 0,
      specialistOnlyShortfall: false,
      invitationAttempts: [],
      serviceHealth: {
        directoryHealthy: true,
        randomnessHealthy: true,
        notificationsHealthy: true,
        observationsComplete: true,
      },
      recordedAtMs: nowMs,
      infrastructureHealthy: true,
      reason: onsiteShortageReason,
    },
  };
}

export type ReplacementSelectionResult =
  | { readonly outcome: 'replaced'; readonly replacement: ArbiterCandidate; readonly ringLabel: string }
  | { readonly outcome: 'retryable_outage'; readonly reason: OutageReason }
  | { readonly outcome: 'confirmed_shortage'; readonly shortageRecord: ShortageRecord };

/** Selects 1 domestic conflict-free replacement arbiter uniformly at random after a recusal/expiry (O4.5 / O4.8 / O6). */
export function selectDomesticReplacement(options: PanelSelectionOptions): ReplacementSelectionResult {
  const { directory, snapshot, nowMs } = options;
  const excludedPersonIds = options.excludedPersonIds ?? new Set<string>();
  const rng = options.rng ?? createSeededSimulationRng();
  const targetCountry =
    snapshot.workPlace.kind === 'onsite' ? snapshot.workPlace.jobCountry : snapshot.workPlace.hirerCountry;
  const requiredLanguage = snapshot.workPlace.caseLanguage;
  if (!isValidLanguageCode(requiredLanguage)) {
    return { outcome: 'retryable_outage', reason: 'incomplete_candidate_observations' };
  }

  if (options.randomnessUnavailable) {
    return { outcome: 'retryable_outage', reason: 'randomness_unavailable' };
  }

  const lookup = directory.lookup({ country: targetCountry, nowMs });
  if (!lookup.ok) return { outcome: 'retryable_outage', reason: lookup.reason };

  const eligible: ArbiterCandidate[] = [];
  const seenPersons = new Set<string>();
  const seenRoots = new Set<string>();
  let missingObservationCount = 0;

  for (const candidate of lookup.candidates) {
    if (candidate.country !== targetCountry) continue;
    const status = classifyCandidateRejection(
      candidate,
      snapshot,
      excludedPersonIds,
      nowMs,
      options.conductLedger,
      options.capacityTracker,
    );
    if (status === 'incomplete_observation') {
      missingObservationCount += 1;
      continue;
    }
    if (status !== 'ok') continue;
    if (seenPersons.has(candidate.personId) || seenRoots.has(candidate.accountRootId)) continue;
    if (requiredLanguage !== null && !candidate.verifiedLanguages.includes(requiredLanguage)) {
      continue;
    }
    seenPersons.add(candidate.personId);
    seenRoots.add(candidate.accountRootId);
    eligible.push(candidate);
  }

  if (eligible.length === 0) {
    if (missingObservationCount > 0) {
      return { outcome: 'retryable_outage', reason: 'incomplete_candidate_observations' };
    }
    return {
      outcome: 'confirmed_shortage',
      shortageRecord: {
        policyVersion: snapshot.policyVersion,
        resolverPolicyCommit: snapshot.resolverPolicyCommit,
        targetCountry,
        requiredLanguage,
        requiredMinimumCandidates: 1,
        stageAggregateCounts: [{ stageIndex: 0, eligibleCount: 0 }],
        formationStartedAtMs: null,
        formationDeadlineMs: null,
        formationAttempts: options.formationAttempts ?? 1,
        missingObservationCount: 0,
        specialistOnlyShortfall: false,
        invitationAttempts: [],
        serviceHealth: {
          directoryHealthy: true,
          randomnessHealthy: true,
          notificationsHealthy: true,
          observationsComplete: true,
        },
        recordedAtMs: nowMs,
        infrastructureHealthy: true,
        reason: 'exhausted_eligible_replacements',
      },
    };
  }

  const canonical = [...eligible].sort((a, b) => a.candidateId.localeCompare(b.candidateId));
  const picked = uniformShuffle(canonical, rng)[0]!;
  return {
    outcome: 'replaced',
    replacement: picked,
    ringLabel:
      snapshot.workPlace.kind === 'remote'
        ? `country:${targetCountry}:lang:${snapshot.workPlace.caseLanguage}`
        : `country:${targetCountry}`,
  };
}

/** O4.8 C: Privacy-preserving aggregate operations report (suppresses small areas < 12 cases). */
export interface AggregateOpsReport {
  readonly totalCases: number;
  readonly formedWithin2hCount: number;
  readonly fallbackCount: number;
  readonly timeoutCount: number;
  readonly shortageReasons: Readonly<Record<string, number>>;
  readonly areaBucketsSuppressed: number;
}

export function buildPrivacyPreservingAggregateReport(
  cases: readonly {
    readonly areaBucket: string;
    readonly formedWithin2h: boolean;
    readonly usedSafeFallback: boolean;
    readonly timedOut: boolean;
    readonly shortageReason?: ShortageRecord['reason'];
  }[],
): AggregateOpsReport {
  const areaCounts = new Map<string, number>();
  const shortageReasons: Record<string, number> = {};
  let formedWithin2hCount = 0;
  let fallbackCount = 0;
  let timeoutCount = 0;

  for (const c of cases) {
    areaCounts.set(c.areaBucket, (areaCounts.get(c.areaBucket) ?? 0) + 1);
    if (c.formedWithin2h) formedWithin2hCount += 1;
    if (c.usedSafeFallback) fallbackCount += 1;
    if (c.timedOut) timeoutCount += 1;
    if (c.shortageReason) {
      shortageReasons[c.shortageReason] = (shortageReasons[c.shortageReason] ?? 0) + 1;
    }
  }

  let areaBucketsSuppressed = 0;
  for (const count of areaCounts.values()) {
    if (count < MIN_INITIAL_DRAW_CANDIDATES) areaBucketsSuppressed += 1;
  }

  return {
    totalCases: cases.length,
    formedWithin2hCount,
    fallbackCount,
    timeoutCount,
    shortageReasons,
    areaBucketsSuppressed,
  };
}
