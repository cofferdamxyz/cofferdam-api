// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// O4.10 C: Private arbiter conduct & reliability ledger.
// - Independent of ordinary Cofferdam Work access and selection weights.
// - Rolling 90-day strike ladder for unexcused abandonment or missed deadlines:
//   1st: private warning
//   2nd: 7-day suspension
//   3rd: 30-day suspension + reassessment required
//   4th: removal (requalification possible after 90 days)
// - Exempts verified outages, qualifying emergencies, declines, good-faith recusals, and denied ability to vote.
// - Zero quality scoring by majority alignment, voting pattern, award size, speed, or satisfaction.
// - Serious misconduct investigations with temporary suspension, documented findings, response, and challenge.
// - Permanent exclusion tied privately to verified human `personId` for confirmed intentional confidentiality
//   breach, bribery/collusion, deliberate identity misuse, or manipulation.
//
// Test-only; zero runtime imports, VERDICT: BLOCK DEPLOY.

const DAY_MS = 24 * 3_600_000;
export const ROLLING_STRIKE_WINDOW_MS = 90 * DAY_MS;

export type ReliabilityEventKind =
  | 'unexcused_abandonment'
  | 'missed_vote_deadline'
  | 'verified_outage'
  | 'qualifying_emergency'
  | 'invite_decline'
  | 'good_faith_recusal'
  | 'denied_ability_to_vote';

export type DisciplineAction =
  | 'none'
  | 'private_warning'
  | 'suspended_7d'
  | 'suspended_30d_reassessment_required'
  | 'removed_requalify_after_90d';

export type SeriousMisconductKind =
  | 'concealed_material_conflict'
  | 'intentional_confidentiality_breach'
  | 'bribery_or_collusion'
  | 'deliberate_identity_misuse'
  | 'manipulation';

export interface MisconductInvestigation {
  readonly investigationId: string;
  readonly personId: string;
  readonly kind: SeriousMisconductKind;
  readonly openedAtMs: number;
  readonly temporarySuspensionActive: boolean;
  readonly findingsSummary: string | null;
  readonly subjectResponse: string | null;
  readonly challengeFiled: boolean;
  readonly outcome: 'open' | 'dismissed' | 'suspended' | 'permanent_exclusion';
}

interface PersonConductRecord {
  readonly strikeTimestampsMs: number[];
  suspendedUntilMs: number | null;
  reassessmentRequired: boolean;
  removedUntilMs: number | null;
  permanentlyExcluded: boolean;
  permanentExclusionReason: SeriousMisconductKind | null;
  temporarySuspensionInvestigationId: string | null;
}

const EXEMPT_EVENTS = new Set<ReliabilityEventKind>([
  'verified_outage',
  'qualifying_emergency',
  'invite_decline',
  'good_faith_recusal',
  'denied_ability_to_vote',
]);

export class ArbiterConductLedger {
  private readonly records = new Map<string, PersonConductRecord>();
  private readonly investigations = new Map<string, MisconductInvestigation>();

  private getOrCreate(personId: string): PersonConductRecord {
    let rec = this.records.get(personId);
    if (!rec) {
      rec = {
        strikeTimestampsMs: [],
        suspendedUntilMs: null,
        reassessmentRequired: false,
        removedUntilMs: null,
        permanentlyExcluded: false,
        permanentExclusionReason: null,
        temporarySuspensionInvestigationId: null,
      };
      this.records.set(personId, rec);
    }
    return rec;
  }

  /** Records a reliability event and returns the resulting O4.10 C discipline action. */
  recordReliabilityEvent(input: {
    readonly personId: string;
    readonly kind: ReliabilityEventKind;
    readonly atMs: number;
  }): { readonly strikeCountIn90d: number; readonly action: DisciplineAction; readonly exempt: boolean } {
    const rec = this.getOrCreate(input.personId);
    const activeStrikes = rec.strikeTimestampsMs.filter(
      (ts) => input.atMs - ts <= ROLLING_STRIKE_WINDOW_MS && ts <= input.atMs,
    );

    if (EXEMPT_EVENTS.has(input.kind)) {
      return { strikeCountIn90d: activeStrikes.length, action: 'none', exempt: true };
    }

    activeStrikes.push(input.atMs);
    rec.strikeTimestampsMs.length = 0;
    rec.strikeTimestampsMs.push(...activeStrikes);

    const count = activeStrikes.length;
    if (count === 1) {
      return { strikeCountIn90d: count, action: 'private_warning', exempt: false };
    }
    if (count === 2) {
      rec.suspendedUntilMs = input.atMs + 7 * DAY_MS;
      return { strikeCountIn90d: count, action: 'suspended_7d', exempt: false };
    }
    if (count === 3) {
      rec.suspendedUntilMs = input.atMs + 30 * DAY_MS;
      rec.reassessmentRequired = true;
      return { strikeCountIn90d: count, action: 'suspended_30d_reassessment_required', exempt: false };
    }
    rec.removedUntilMs = input.atMs + 90 * DAY_MS;
    rec.reassessmentRequired = true;
    return { strikeCountIn90d: count, action: 'removed_requalify_after_90d', exempt: false };
  }

  completeReassessment(personId: string): void {
    const rec = this.getOrCreate(personId);
    rec.reassessmentRequired = false;
  }

  openInvestigation(input: {
    readonly investigationId: string;
    readonly personId: string;
    readonly kind: SeriousMisconductKind;
    readonly openedAtMs: number;
    readonly temporarySuspend: boolean;
  }): MisconductInvestigation {
    const rec = this.getOrCreate(input.personId);
    if (input.temporarySuspend) {
      rec.temporarySuspensionInvestigationId = input.investigationId;
    }
    const inv: MisconductInvestigation = {
      investigationId: input.investigationId,
      personId: input.personId,
      kind: input.kind,
      openedAtMs: input.openedAtMs,
      temporarySuspensionActive: input.temporarySuspend,
      findingsSummary: null,
      subjectResponse: null,
      challengeFiled: false,
      outcome: 'open',
    };
    this.investigations.set(input.investigationId, inv);
    return inv;
  }

  submitInvestigationResponse(investigationId: string, response: string): boolean {
    const inv = this.investigations.get(investigationId);
    if (!inv || inv.outcome !== 'open') return false;
    this.investigations.set(investigationId, { ...inv, subjectResponse: response });
    return true;
  }

  concludeInvestigation(input: {
    readonly investigationId: string;
    readonly findingsSummary: string;
    readonly confirmed: boolean;
    readonly suspensionDaysIfConflict?: number;
    readonly atMs: number;
  }): MisconductInvestigation {
    const inv = this.investigations.get(input.investigationId);
    if (!inv) throw new Error(`Unknown investigation: ${input.investigationId}`);
    const rec = this.getOrCreate(inv.personId);
    if (rec.temporarySuspensionInvestigationId === inv.investigationId) {
      rec.temporarySuspensionInvestigationId = null;
    }

    let outcome: MisconductInvestigation['outcome'] = 'dismissed';
    if (input.confirmed) {
      if (inv.kind === 'concealed_material_conflict' && input.suspensionDaysIfConflict !== undefined) {
        outcome = 'suspended';
        rec.suspendedUntilMs = Math.max(rec.suspendedUntilMs ?? 0, input.atMs + input.suspensionDaysIfConflict * DAY_MS);
      } else {
        // Confirmed intentional confidentiality breach, bribery/collusion, identity misuse, manipulation, or severe conflict
        outcome = 'permanent_exclusion';
        rec.permanentlyExcluded = true;
        rec.permanentExclusionReason = inv.kind;
      }
    }

    const updated: MisconductInvestigation = {
      ...inv,
      temporarySuspensionActive: false,
      findingsSummary: input.findingsSummary,
      outcome,
    };
    this.investigations.set(inv.investigationId, updated);
    return updated;
  }

  fileDisciplinaryChallenge(investigationId: string): boolean {
    const inv = this.investigations.get(investigationId);
    if (!inv || inv.outcome === 'open') return false;
    this.investigations.set(investigationId, { ...inv, challengeFiled: true });
    return true;
  }

  getInvestigation(investigationId: string): MisconductInvestigation | undefined {
    return this.investigations.get(investigationId);
  }

  /**
   * Checks panel eligibility for `personId` at `nowMs`.
   * Note: Ordinary Cofferdam Work access is NEVER restricted by this ledger (O4.10 C).
   */
  checkPanelEligibility(
    personId: string,
    nowMs: number,
  ): { readonly eligible: boolean; readonly reason?: string; readonly ordinaryWorkAccessUnaffected: true } {
    const rec = this.records.get(personId);
    if (!rec) return { eligible: true, ordinaryWorkAccessUnaffected: true };
    if (rec.permanentlyExcluded) {
      return {
        eligible: false,
        reason: `permanently_excluded:${rec.permanentExclusionReason}`,
        ordinaryWorkAccessUnaffected: true,
      };
    }
    if (rec.temporarySuspensionInvestigationId !== null) {
      return {
        eligible: false,
        reason: 'temporary_suspension_pending_investigation',
        ordinaryWorkAccessUnaffected: true,
      };
    }
    if (rec.removedUntilMs !== null && nowMs < rec.removedUntilMs) {
      return { eligible: false, reason: 'removed_requalification_cooldown', ordinaryWorkAccessUnaffected: true };
    }
    if (rec.suspendedUntilMs !== null && nowMs < rec.suspendedUntilMs) {
      return { eligible: false, reason: 'conduct_suspension_active', ordinaryWorkAccessUnaffected: true };
    }
    if (rec.reassessmentRequired) {
      return { eligible: false, reason: 'reassessment_required', ordinaryWorkAccessUnaffected: true };
    }
    return { eligible: true, ordinaryWorkAccessUnaffected: true };
  }
}
