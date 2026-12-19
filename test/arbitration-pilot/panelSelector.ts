// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Deterministic domestic arbiter panel selector (amended decision 0142 §5).
// - On-site: search locally first and expand coarse rings strictly inside `jobCountry`.
// - Remote: search strictly inside `hirerCountry` and prioritize agreed `caseLanguage`.
// - Transient directory outage is NEVER treated as proven shortage.
// - No duplicate persons, no conflicted/service seats, no foreign replacements, no < 3 panel.

import type {
  ArbiterCandidate,
  CandidateDirectory,
  FrozenEscrowPolicySnapshot,
  PanelSelectionResult,
} from './types.ts';

export const REQUIRED_PANEL_SIZE = 3;

export interface PanelSelectionOptions {
  readonly directory: CandidateDirectory;
  readonly snapshot: FrozenEscrowPolicySnapshot;
  /** Candidates already seated, recused, or removed from this case. */
  readonly excludedPersonIds?: ReadonlySet<string>;
}

function isConflictedOrDisallowed(
  candidate: ArbiterCandidate,
  snapshot: FrozenEscrowPolicySnapshot,
  excludedPersonIds: ReadonlySet<string>,
): boolean {
  if (candidate.role !== 'user') return true;
  if (!candidate.optedIn || !candidate.countryVerified) return true;
  if (candidate.candidateId === snapshot.funderId || candidate.candidateId === snapshot.workerId) return true;
  if (candidate.personId === snapshot.funderId || candidate.personId === snapshot.workerId) return true;
  if (excludedPersonIds.has(candidate.personId)) return true;
  if (snapshot.companyAnchor !== undefined && candidate.companyAnchor === snapshot.companyAnchor) return true;
  if (
    candidate.priorCounterpartyIds.includes(snapshot.funderId) ||
    candidate.priorCounterpartyIds.includes(snapshot.workerId)
  ) {
    return true;
  }
  if (
    candidate.blockedPartyIds.includes(snapshot.funderId) ||
    candidate.blockedPartyIds.includes(snapshot.workerId)
  ) {
    return true;
  }
  return false;
}

/**
 * Selects up to `needed` distinct domestic conflict-free arbiters (default 3).
 * For replacement after a recusal, pass `excludedPersonIds` containing current/recused
 * person IDs and `needed = 1` via `selectReplacementArbiter`.
 */
export function selectDomesticPanel(options: PanelSelectionOptions): PanelSelectionResult {
  const { directory, snapshot } = options;
  const excludedPersonIds = options.excludedPersonIds ?? new Set<string>();
  const targetCountry =
    snapshot.workPlace.kind === 'onsite' ? snapshot.workPlace.jobCountry : snapshot.workPlace.hirerCountry;

  const lookup = directory.lookup({ country: targetCountry });
  if (!lookup.ok) {
    return { outcome: 'retryable_outage', reason: lookup.reason };
  }

  let excludedCrossBorderCount = 0;
  let excludedConflictCount = 0;
  let excludedDuplicatePersonCount = 0;
  let excludedLanguageCount = 0;

  const domesticPool: ArbiterCandidate[] = [];
  const seenPersons = new Set<string>();
  const seenRoots = new Set<string>();

  // Deterministic ordering before filtering: closest first, then candidateId tie-break.
  const ordered = [...lookup.candidates].sort((a, b) => {
    if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
    return a.candidateId.localeCompare(b.candidateId);
  });

  for (const candidate of ordered) {
    if (candidate.country !== targetCountry) {
      excludedCrossBorderCount += 1;
      continue;
    }
    if (isConflictedOrDisallowed(candidate, snapshot, excludedPersonIds)) {
      excludedConflictCount += 1;
      continue;
    }
    if (seenPersons.has(candidate.personId) || seenRoots.has(candidate.accountRootId)) {
      excludedDuplicatePersonCount += 1;
      continue;
    }
    if (snapshot.workPlace.kind === 'remote') {
      if (!candidate.verifiedLanguages.includes(snapshot.workPlace.caseLanguage)) {
        excludedLanguageCount += 1;
        continue;
      }
    }
    seenPersons.add(candidate.personId);
    seenRoots.add(candidate.accountRootId);
    domesticPool.push(candidate);
  }

  if (snapshot.workPlace.kind === 'remote') {
    if (domesticPool.length < REQUIRED_PANEL_SIZE) {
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
      };
    }
    return {
      outcome: 'seated',
      selected: [domesticPool[0]!, domesticPool[1]!, domesticPool[2]!],
      expandedToRingIndex: 0,
      expandedRingLabel: `country:${targetCountry}:lang:${snapshot.workPlace.caseLanguage}`,
      excludedCrossBorderCount,
      excludedConflictCount,
      excludedDuplicatePersonCount,
      excludedLanguageCount,
    };
  }

  // On-site: expand coarse area rings locally -> wider -> full jobCountry.
  const rings =
    snapshot.workPlace.coarseAreaRings.length > 0
      ? snapshot.workPlace.coarseAreaRings
      : [`country:${targetCountry}`];

  const chosen: ArbiterCandidate[] = [];
  const chosenPersons = new Set<string>();
  let lastRingIndex = 0;

  for (let ringIndex = 0; ringIndex < rings.length; ringIndex += 1) {
    const ring = rings[ringIndex]!;
    lastRingIndex = ringIndex;

    for (const candidate of domesticPool) {
      if (chosenPersons.has(candidate.personId)) continue;
      if (!candidate.coarseAreaRings.includes(ring)) continue;
      chosen.push(candidate);
      chosenPersons.add(candidate.personId);
      if (chosen.length === REQUIRED_PANEL_SIZE) {
        return {
          outcome: 'seated',
          selected: [chosen[0]!, chosen[1]!, chosen[2]!],
          expandedToRingIndex: ringIndex,
          expandedRingLabel: ring,
          excludedCrossBorderCount,
          excludedConflictCount,
          excludedDuplicatePersonCount,
          excludedLanguageCount,
        };
      }
    }
  }

  // Country-wide fallback inside jobCountry if final ring didn't list every domestic candidate.
  for (const candidate of domesticPool) {
    if (chosenPersons.has(candidate.personId)) continue;
    chosen.push(candidate);
    chosenPersons.add(candidate.personId);
    lastRingIndex = rings.length;
    if (chosen.length === REQUIRED_PANEL_SIZE) {
      return {
        outcome: 'seated',
        selected: [chosen[0]!, chosen[1]!, chosen[2]!],
        expandedToRingIndex: lastRingIndex,
        expandedRingLabel: `country:${targetCountry}`,
        excludedCrossBorderCount,
        excludedConflictCount,
        excludedDuplicatePersonCount,
        excludedLanguageCount,
      };
    }
  }

  return {
    outcome: 'confirmed_shortage',
    eligibleCount: chosen.length,
    reason:
      excludedConflictCount + excludedDuplicatePersonCount > 0
        ? 'insufficient_after_conflicts_and_dedup'
        : 'insufficient_domestic_pool',
    expandedToRingIndex: lastRingIndex,
  };
}

export type ReplacementSelectionResult =
  | { readonly outcome: 'replaced'; readonly replacement: ArbiterCandidate; readonly ringLabel: string }
  | { readonly outcome: 'retryable_outage'; readonly reason: 'directory_unavailable' | 'timeout' }
  | { readonly outcome: 'confirmed_shortage' };

/** Selects 1 domestic conflict-free replacement arbiter after a recusal (0142 §5). */
export function selectDomesticReplacement(options: PanelSelectionOptions): ReplacementSelectionResult {
  const { directory, snapshot } = options;
  const excludedPersonIds = options.excludedPersonIds ?? new Set<string>();
  const targetCountry =
    snapshot.workPlace.kind === 'onsite' ? snapshot.workPlace.jobCountry : snapshot.workPlace.hirerCountry;

  const lookup = directory.lookup({ country: targetCountry });
  if (!lookup.ok) return { outcome: 'retryable_outage', reason: lookup.reason };

  const ordered = [...lookup.candidates].sort((a, b) => {
    if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
    return a.candidateId.localeCompare(b.candidateId);
  });

  for (const candidate of ordered) {
    if (candidate.country !== targetCountry) continue;
    if (isConflictedOrDisallowed(candidate, snapshot, excludedPersonIds)) continue;
    if (snapshot.workPlace.kind === 'remote' && !candidate.verifiedLanguages.includes(snapshot.workPlace.caseLanguage)) {
      continue;
    }
    return {
      outcome: 'replaced',
      replacement: candidate,
      ringLabel:
        snapshot.workPlace.kind === 'remote'
          ? `country:${targetCountry}:lang:${snapshot.workPlace.caseLanguage}`
          : `country:${targetCountry}`,
    };
  }
  return { outcome: 'confirmed_shortage' };
}
