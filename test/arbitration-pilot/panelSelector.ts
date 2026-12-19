// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Randomized domestic arbiter panel selector (decisions 0142 §5 & 0147 O4.1–O4.8, O4.10, O6).
// - O4.1 B: Voluntary, unique passport-bound human, age 18+, active High passkey, good standing, conduct accepted.
// - O4.2 C: Free assessment passed; optional randomized ESCO/COBRA specialist preference with disclosed generalist fallback.
// - O4.3 C: One verified residence country; on-site uses jobCountry, remote uses hirerCountry.
// - O4.4 C: All 3 proficient in agreed case language.
// - O4.5 C: Auditable uniform randomized draw via injected SimulationRng; >= 12 distinct eligible available
//   candidates before initial draw (3 primary seats + 3 distinct reserves); on-site 4-stage domestic expansion
//   (municipality -> metro -> state_province -> country); no wealth/ranking/distance/vote-history weighting.
// - O4.6 C1: Blind selection excluding ONLY direct assignment participants, duplicate humans, and substantiated
//   conflict/recusal exclusions (no commercial history, company sweep, or social-graph surveillance).
// - O4.7 C: Renewable 8h availability, max 1 active case, 15m invite expiry, 2h formation cap, 24h seat vote deadline.
// - O4.8 C: Privacy-preserving independently verifiable ShortageRecord; outages/missing specialist never qualify.
//
// Test-only; zero runtime imports, VERDICT: BLOCK DEPLOY.

import type { ArbiterConductLedger } from './conductLedger.ts';
import type {
  ArbiterCandidate,
  CandidateDirectory,
  FrozenEscrowPolicySnapshot,
  InvitePreview,
  LanguageCode,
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

/** O4.7 C: Builds pre-acceptance invite preview with zero party identities or case evidence. */
export function buildInvitePreview(
  snapshot: FrozenEscrowPolicySnapshot,
  deadlineMs: number,
): InvitePreview {
  const language: LanguageCode =
    snapshot.workPlace.kind === 'remote'
      ? snapshot.workPlace.caseLanguage
      : snapshot.workPlace.jobCountry === 'BR'
        ? 'pt'
        : snapshot.workPlace.jobCountry === 'MX' || snapshot.workPlace.jobCountry === 'AR'
          ? 'es'
          : 'en';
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
  readonly nowMs?: number;
  /** Optional O4.10 C private conduct/reliability ledger. */
  readonly conductLedger?: ArbiterConductLedger;
  /** Optional O4.5 C reproducible simulation randomness. */
  readonly rng?: SimulationRng;
  /** O4.8 C: simulates unavailable randomness (must return retryable_outage, NEVER shortage). */
  readonly randomnessUnavailable?: boolean;
  /** Number of formation attempts recorded for O4.8 ShortageRecord. */
  readonly formationAttempts?: number;
}

function classifyCandidateRejection(
  candidate: ArbiterCandidate,
  snapshot: FrozenEscrowPolicySnapshot,
  excludedPersonIds: ReadonlySet<string>,
  nowMs?: number,
  conductLedger?: ArbiterConductLedger,
): 'ok' | 'qualification' | 'conflict' | 'availability' {
  // O4.1 B & O4.2 C & O4.3 C qualification checks
  if (candidate.role !== 'user') return 'qualification';
  if (!candidate.optedIn || !candidate.countryVerified) return 'qualification';
  if (candidate.passportBoundHuman === false) return 'qualification';
  if ((candidate.ageYears ?? 25) < 18) return 'qualification';
  if (candidate.hasActiveHighPasskey === false) return 'qualification';
  if (candidate.goodStanding === false) return 'qualification';
  if (candidate.acceptedConductAndConfidentiality === false) return 'qualification';
  if (candidate.trainingAssessmentPassed === false) return 'qualification';

  // O4.10 C private conduct/reliability eligibility
  if (conductLedger && nowMs !== undefined) {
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
  if (candidate.availabilityDisabledByIgnoredInvite) return 'availability';
  if ((candidate.activeCaseCount ?? 0) >= 1) return 'availability';
  if (candidate.availableUntilMs !== undefined && nowMs !== undefined && nowMs > candidate.availableUntilMs) {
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
  readonly specialistSeated: boolean;
  readonly specialistUnavailableDisclosed: boolean;
} {
  // Sort deterministically by candidateId ONLY to canonicalize input order before uniform shuffle
  // (so identical pools + identical seed always yield identical unbiased draws regardless of directory order).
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

  return {
    selected: [chosenPrimary[0]!, chosenPrimary[1]!, chosenPrimary[2]!],
    reserves: [reserves[0]!, reserves[1]!, reserves[2]!],
    specialistSeated,
    specialistUnavailableDisclosed,
  };
}

/**
 * Selects 3 primary seats + 3 distinct reserves via uniform randomized draw from >= 12 distinct
 * eligible available domestic candidates (O4.1–O4.8, O4.10).
 */
export function selectDomesticPanel(options: PanelSelectionOptions): PanelSelectionResult {
  const { directory, snapshot } = options;
  const excludedPersonIds = options.excludedPersonIds ?? new Set<string>();
  const rng = options.rng ?? createSeededSimulationRng();
  const targetCountry =
    snapshot.workPlace.kind === 'onsite' ? snapshot.workPlace.jobCountry : snapshot.workPlace.hirerCountry;
  const requiredLanguage: LanguageCode | null =
    snapshot.workPlace.kind === 'remote' ? snapshot.workPlace.caseLanguage : null;

  if (options.randomnessUnavailable) {
    return { outcome: 'retryable_outage', reason: 'randomness_unavailable' };
  }

  const lookup = directory.lookup({ country: targetCountry });
  if (!lookup.ok) {
    return { outcome: 'retryable_outage', reason: lookup.reason };
  }

  let excludedCrossBorderCount = 0;
  let excludedConflictCount = 0;
  let excludedDuplicatePersonCount = 0;
  let excludedLanguageCount = 0;
  let excludedQualificationCount = 0;
  let excludedAvailabilityCount = 0;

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
      options.nowMs,
      options.conductLedger,
    );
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
          formationAttempts: options.formationAttempts ?? 1,
          recordedAtMs: options.nowMs ?? 0,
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
      eligiblePoolCount: domesticPool.length,
      specialistSeated: draw.specialistSeated,
      specialistUnavailableDisclosed: draw.specialistUnavailableDisclosed,
      expandedToRingIndex: 0,
      expandedRingLabel: `country:${targetCountry}:lang:${snapshot.workPlace.caseLanguage}`,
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
    // Cumulative domestic pool up through `ringIndex`
    const allowedRings = new Set(rings.slice(0, ringIndex + 1));
    const stagePool = domesticPool.filter((c) => c.coarseAreaRings.some((r) => allowedRings.has(r)));
    stageCounts.push({ stageIndex: ringIndex, eligibleCount: stagePool.length });

    if (stagePool.length >= MIN_INITIAL_DRAW_CANDIDATES) {
      const draw = drawThreeSeatsAndThreeReserves(stagePool, snapshot.technicalSpecialtyCode, rng);
      return {
        outcome: 'seated',
        selected: draw.selected,
        reserves: draw.reserves,
        eligiblePoolCount: stagePool.length,
        specialistSeated: draw.specialistSeated,
        specialistUnavailableDisclosed: draw.specialistUnavailableDisclosed,
        expandedToRingIndex: ringIndex,
        expandedRingLabel: ring,
        excludedCrossBorderCount,
        excludedConflictCount,
        excludedDuplicatePersonCount,
        excludedLanguageCount,
        excludedQualificationCount,
        excludedAvailabilityCount,
      };
    }
  }

  // Full country fallback inside jobCountry if final ring didn't tag every domestic candidate
  if (domesticPool.length >= MIN_INITIAL_DRAW_CANDIDATES) {
    lastRingIndex = rings.length;
    stageCounts.push({ stageIndex: lastRingIndex, eligibleCount: domesticPool.length });
    const draw = drawThreeSeatsAndThreeReserves(domesticPool, snapshot.technicalSpecialtyCode, rng);
    return {
      outcome: 'seated',
      selected: draw.selected,
      reserves: draw.reserves,
      eligiblePoolCount: domesticPool.length,
      specialistSeated: draw.specialistSeated,
      specialistUnavailableDisclosed: draw.specialistUnavailableDisclosed,
      expandedToRingIndex: lastRingIndex,
      expandedRingLabel: `country:${targetCountry}`,
      excludedCrossBorderCount,
      excludedConflictCount,
      excludedDuplicatePersonCount,
      excludedLanguageCount,
      excludedQualificationCount,
      excludedAvailabilityCount,
    };
  }

  return {
    outcome: 'confirmed_shortage',
    eligibleCount: domesticPool.length,
    reason:
      excludedConflictCount + excludedDuplicatePersonCount > 0
        ? 'insufficient_after_conflicts_and_dedup'
        : 'insufficient_domestic_pool',
    expandedToRingIndex: lastRingIndex,
    shortageRecord: {
      policyVersion: snapshot.policyVersion,
      resolverPolicyCommit: snapshot.resolverPolicyCommit,
      targetCountry,
      requiredLanguage: null,
      requiredMinimumCandidates: MIN_INITIAL_DRAW_CANDIDATES,
      stageAggregateCounts: stageCounts,
      formationAttempts: options.formationAttempts ?? 1,
      recordedAtMs: options.nowMs ?? 0,
      infrastructureHealthy: true,
      reason: 'confirmed_nationwide_below_12',
    },
  };
}

export type ReplacementSelectionResult =
  | { readonly outcome: 'replaced'; readonly replacement: ArbiterCandidate; readonly ringLabel: string }
  | {
      readonly outcome: 'retryable_outage';
      readonly reason: 'directory_unavailable' | 'timeout' | 'notification_failure' | 'randomness_unavailable';
    }
  | { readonly outcome: 'confirmed_shortage'; readonly shortageRecord: ShortageRecord };

/** Selects 1 domestic conflict-free replacement arbiter uniformly at random after a recusal (O4.5 / O4.8 / O6). */
export function selectDomesticReplacement(options: PanelSelectionOptions): ReplacementSelectionResult {
  const { directory, snapshot } = options;
  const excludedPersonIds = options.excludedPersonIds ?? new Set<string>();
  const rng = options.rng ?? createSeededSimulationRng();
  const targetCountry =
    snapshot.workPlace.kind === 'onsite' ? snapshot.workPlace.jobCountry : snapshot.workPlace.hirerCountry;
  const requiredLanguage: LanguageCode | null =
    snapshot.workPlace.kind === 'remote' ? snapshot.workPlace.caseLanguage : null;

  if (options.randomnessUnavailable) {
    return { outcome: 'retryable_outage', reason: 'randomness_unavailable' };
  }

  const lookup = directory.lookup({ country: targetCountry });
  if (!lookup.ok) return { outcome: 'retryable_outage', reason: lookup.reason };

  const eligible: ArbiterCandidate[] = [];
  const seenPersons = new Set<string>();
  const seenRoots = new Set<string>();

  for (const candidate of lookup.candidates) {
    if (candidate.country !== targetCountry) continue;
    if (
      classifyCandidateRejection(
        candidate,
        snapshot,
        excludedPersonIds,
        options.nowMs,
        options.conductLedger,
      ) !== 'ok'
    ) {
      continue;
    }
    if (seenPersons.has(candidate.personId) || seenRoots.has(candidate.accountRootId)) continue;
    if (requiredLanguage !== null && !candidate.verifiedLanguages.includes(requiredLanguage)) {
      continue;
    }
    seenPersons.add(candidate.personId);
    seenRoots.add(candidate.accountRootId);
    eligible.push(candidate);
  }

  if (eligible.length === 0) {
    return {
      outcome: 'confirmed_shortage',
      shortageRecord: {
        policyVersion: snapshot.policyVersion,
        resolverPolicyCommit: snapshot.resolverPolicyCommit,
        targetCountry,
        requiredLanguage,
        requiredMinimumCandidates: 1,
        stageAggregateCounts: [{ stageIndex: 0, eligibleCount: 0 }],
        formationAttempts: options.formationAttempts ?? 1,
        recordedAtMs: options.nowMs ?? 0,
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
