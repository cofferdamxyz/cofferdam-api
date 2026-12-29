// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// O4.14-A C1 (Stages 1–5 community arbitration rollout gates) & GTM Cofferdam OS
// Arbitration Blueprint design simulator (decision 0147).
//
// Test-only; zero runtime imports, zero live OS bindings, zero real keys. VERDICT: BLOCK DEPLOY.

import type { PilotCaseState } from './stateMachine.ts';
import type { CountryCode, LanguageCode } from './types.ts';

export type RolloutStage = 'stage_1_gtm_safe_only' | 'stage_2a_sepolia_internal' | 'stage_2b_paid_research' | 'stage_3_readiness_gate' | 'stage_4_progressive_live' | 'stage_5_steady_state';

export const STAGE_4_EXPOSURE_STEPS = [10, 25, 50, 100] as const;
export type Stage4ExposurePercent = (typeof STAGE_4_EXPOSURE_STEPS)[number];

export interface Stage3ReadinessInput {
  readonly country: CountryCode;
  readonly language: LanguageCode;
  readonly qualifiedEnrolledArbiters: number;
  readonly minEligiblePerInitialDraw: number;
  readonly completedSyntheticCases: number;
  /** Failure-inclusive denominators (O4.14-A C1: track failures as well as successes). */
  readonly formedWithin2hCount: number;
  readonly totalFormationAttempts: number;
  readonly timelyRulingsCount: number;
  readonly totalRulingAttempts: number;
  readonly accurateSettlementsCount: number;
  readonly totalSettledCases: number;
  readonly unresolvedCriticalDefects: number;
  readonly sustainedReadinessDays: number;
  readonly independentTechnicalReviewPassed: boolean;
  readonly marketLegalPrivacyReviewPassed: boolean;
  readonly explicitFounderActivation: boolean;
}

export interface Stage3ReadinessVerdict {
  readonly ready: boolean;
  readonly failedGates: readonly string[];
  readonly formationRate: number;
  readonly timelyRulingRate: number;
  readonly settlementAccuracyRate: number;
}

/**
 * O4.14-A C1: Evaluates all 11 mandatory Stage 3 readiness gates for a `(country, language)` pair
 * using failure-inclusive denominators.
 */
export function evaluateStage3Readiness(input: Stage3ReadinessInput): Stage3ReadinessVerdict {
  const failedGates: string[] = [];
  const formationRate =
    input.totalFormationAttempts > 0 ? input.formedWithin2hCount / input.totalFormationAttempts : 0;
  const timelyRulingRate =
    input.totalRulingAttempts > 0 ? input.timelyRulingsCount / input.totalRulingAttempts : 0;
  const settlementAccuracyRate =
    input.totalSettledCases > 0 ? input.accurateSettlementsCount / input.totalSettledCases : 0;

  if (input.qualifiedEnrolledArbiters < 100) failedGates.push('qualified_arbiters_below_100');
  if (input.minEligiblePerInitialDraw < 12) failedGates.push('eligible_per_draw_below_12');
  if (input.completedSyntheticCases < 100) failedGates.push('completed_synthetic_cases_below_100');
  if (input.totalFormationAttempts === 0 || formationRate < 0.95) failedGates.push('formation_within_2h_below_95pct');
  if (input.totalRulingAttempts === 0 || timelyRulingRate < 0.98) failedGates.push('timely_rulings_below_98pct');
  if (input.totalSettledCases === 0 || settlementAccuracyRate < 1.0) failedGates.push('settlement_accuracy_below_100pct');
  if (input.unresolvedCriticalDefects > 0) failedGates.push('unresolved_critical_defects');
  if (input.sustainedReadinessDays < 30) failedGates.push('sustained_readiness_below_30d');
  if (!input.independentTechnicalReviewPassed) failedGates.push('independent_technical_review_missing');
  if (!input.marketLegalPrivacyReviewPassed) failedGates.push('market_legal_privacy_review_missing');
  if (!input.explicitFounderActivation) failedGates.push('explicit_founder_activation_missing');

  return {
    ready: failedGates.length === 0,
    failedGates,
    formationRate,
    timelyRulingRate,
    settlementAccuracyRate,
  };
}

/** O4.14-A C1: Stage 4 progressive exposure (10 -> 25 -> 50 -> 100%) and Stage 5 suspension of new adoption only. */
export class ProgressiveRolloutController {
  private exposureStepIndex = -1;
  private suspended = false;
  private readonly fundedEscrowModes = new Map<string, 'launch_safe_only' | 'post_launch_panel_with_safe_fallback'>();

  activateStage4(readiness: Stage3ReadinessVerdict): { readonly ok: boolean; readonly reason?: string } {
    if (!readiness.ready) {
      return { ok: false, reason: `stage3_gates_failed:${readiness.failedGates.join(',')}` };
    }
    this.exposureStepIndex = 0; // 10%
    this.suspended = false;
    return { ok: true };
  }

  advanceExposure(): { readonly ok: boolean; readonly exposurePercent?: Stage4ExposurePercent; readonly reason?: string } {
    if (this.suspended) return { ok: false, reason: 'rollout_suspended' };
    if (this.exposureStepIndex < 0) return { ok: false, reason: 'stage4_not_activated' };
    if (this.exposureStepIndex >= STAGE_4_EXPOSURE_STEPS.length - 1) {
      return { ok: false, reason: 'already_at_100_percent' };
    }
    this.exposureStepIndex += 1;
    return { ok: true, exposurePercent: STAGE_4_EXPOSURE_STEPS[this.exposureStepIndex]! };
  }

  getCurrentExposurePercent(): number {
    if (this.suspended || this.exposureStepIndex < 0) return 0;
    return STAGE_4_EXPOSURE_STEPS[this.exposureStepIndex]!;
  }

  /** Assigns resolver phase for a NEW escrow at funding time (prior disclosure required). */
  assignNewEscrowPhase(
    escrowId: string,
    bucketPercentile0To99: number,
    disclosedPriorToFunding: boolean,
  ): 'launch_safe_only' | 'post_launch_panel_with_safe_fallback' {
    const exposure = this.getCurrentExposurePercent();
    const mode =
      !this.suspended && disclosedPriorToFunding && bucketPercentile0To99 < exposure
        ? 'post_launch_panel_with_safe_fallback'
        : 'launch_safe_only';
    this.fundedEscrowModes.set(escrowId, mode);
    return mode;
  }

  /** Stage 5: Suspends NEW community panel adoption without ever modifying already-funded escrows. */
  suspendNewAdoption(): void {
    this.suspended = true;
  }

  getFundedEscrowPhase(escrowId: string): 'launch_safe_only' | 'post_launch_panel_with_safe_fallback' | undefined {
    return this.fundedEscrowModes.get(escrowId);
  }
}

// ── GTM Cofferdam OS Arbitration Blueprint Design Simulator ──────────────────

export type EscalationTier = 'none' | 't_minus_24h' | 't_minus_6h' | 't_minus_1h' | 'timeout_matured';

/**
 * Authenticated read-only projection sent from plane -> Cofferdam OS Arbitration Blueprint queue.
 * Strictly opaque IDs, deadlines, and minimal metadata — ZERO evidence, party identities, keys, or raw wallets.
 */
export interface DisputeOpsQueueItem {
  readonly opaqueCaseId: string;
  readonly status: string;
  readonly settlementDeadlineMs: number | null;
  readonly disputeDeadlineMs: number | null;
  readonly escalationTier: EscalationTier;
  readonly readOnlyProjection: true;
  readonly containsEvidenceOrPii: false;
}

export function computeIndependentEscalationTier(
  nowMs: number,
  disputeDeadlineMs: number,
): EscalationTier {
  if (nowMs > disputeDeadlineMs) return 'timeout_matured';
  const remaining = disputeDeadlineMs - nowMs;
  if (remaining <= 1 * 3_600_000) return 't_minus_1h';
  if (remaining <= 6 * 3_600_000) return 't_minus_6h';
  if (remaining <= 24 * 3_600_000) return 't_minus_24h';
  return 'none';
}

export function projectReadOnlyOsQueueItem(
  state: PilotCaseState,
  nowMs: number,
): DisputeOpsQueueItem {
  const tier =
    state.disputeDeadlineMs !== null
      ? computeIndependentEscalationTier(nowMs, state.disputeDeadlineMs)
      : 'none';
  return {
    opaqueCaseId: `case_${state.snapshot.termsHash.slice(2, 14)}`,
    status: state.status,
    settlementDeadlineMs: state.settlementDeadlineMs,
    disputeDeadlineMs: state.disputeDeadlineMs,
    escalationTier: tier,
    readOnlyProjection: true,
    containsEvidenceOrPii: false,
  };
}

/**
 * GTM Safe signing guard:
 * - Requires two distinct simulated signer slots.
 * - Rejects signing by plane, bots, or Cofferdam OS Blueprint.
 * - A conflicted founder MUST abstain (no device substitution; worker-protective timeout preserved).
 */
export type GtmSignerDevice =
  | 'synthetic_signer_a'
  | 'synthetic_signer_b'
  | 'synthetic_signer_c'
  | 'plane_service'
  | 'bot'
  | 'os_blueprint';

export function verifyGtmSafeSigningCeremony(input: {
  readonly devices: readonly GtmSignerDevice[];
  readonly founderConflicted: boolean;
  readonly osAvailable: boolean;
}): { readonly ok: boolean; readonly reason?: string; readonly timeoutPreserved: true } {
  void input.osAvailable; // Signing & timeout escalation are independent of Cofferdam OS availability
  if (input.founderConflicted) {
    return {
      ok: false,
      reason: 'conflicted_founder_must_abstain_preserve_timeout',
      timeoutPreserved: true,
    };
  }
  const allowedDevices = new Set<GtmSignerDevice>([
    'synthetic_signer_a',
    'synthetic_signer_b',
    'synthetic_signer_c',
  ]);
  for (const d of input.devices) {
    if (!allowedDevices.has(d)) {
      return { ok: false, reason: `forbidden_signer_device:${d}`, timeoutPreserved: true };
    }
  }
  if (new Set(input.devices).size < 2) {
    return { ok: false, reason: 'safe_2of3_distinct_hardware_devices_required', timeoutPreserved: true };
  }
  return { ok: true, timeoutPreserved: true };
}
