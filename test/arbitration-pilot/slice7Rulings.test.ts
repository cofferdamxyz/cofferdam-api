// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Slice 7 executable regression suite for the 2026-12-19 founder rulings (decision 0147):
// - 7.1: P1–P6, O1–O3, O4.14-B, O4.14-C
// - 7.5: O5 (clocks, rebuttal, dual waiver, response denial), O7 B2 (registerAgreement + 50h grace)
// (Slices 7.2, 7.3, 7.4 and §7.6.4 500 USDC worked examples are added in subsequent commits.)
//
// Self-contained, synthetic, offline. Zero private workspace imports. VERDICT: BLOCK DEPLOY.

import { describe, expect, it } from 'vitest';

import { CASE_RETENTION_MS, FakeCaseThreadSink } from './caseThreadSink.ts';
import { ArbiterConductLedger, ROLLING_STRIKE_WINDOW_MS } from './conductLedger.ts';
import { CLOSEOUT_WINDOW_SENTINEL } from './interfaceFixtures.ts';
import {
  HiringEntityWaiverTracker,
  MutableMarketPolicyRegistry,
  PILOT_DURATIONS_MS,
  SafePolicyApprovalRegistry,
  checkMinimumFeeCompatibility,
  confirmEscrowFunded,
  freezeMarketQuote,
  isAllowedWorkerShareBps,
  validateQuoteLifetime,
  validateRecurringEscrowBounds,
} from './marketQuote.ts';
import {
  MIN_INITIAL_DRAW_CANDIDATES,
  PANEL_TIMING_MS,
  buildInvitePreview,
  buildPrivacyPreservingAggregateReport,
  createSeededSimulationRng,
  selectDomesticPanel,
} from './panelSelector.ts';
import {
  OfferLifecycleSimulator,
  RecurringEscrowSimulator,
  ZERO_BYTES32,
  buildValidPhaseConfirmation,
  computePhaseConfirmationDigest,
  verifyPublicOneOffSchedulingFields,
  verifyWorkerDeviceAction,
} from './recurringLifecycle.ts';
import {
  ProgressiveRolloutController,
  computeIndependentEscalationTier,
  evaluateStage3Readiness,
  projectReadOnlyOsQueueItem,
  verifyGtmSafeSigningCeremony,
} from './rolloutReadiness.ts';
import { FakeEscrowSettlementChain, createSimulatedAgreementAuth } from './settlementChain.ts';
import {
  ArbitrationPilotMachine,
  assertConservation,
  createPilotCase,
  createSimulatedVoteProof,
  deserializePilotCase,
  serializePilotCase,
} from './stateMachine.ts';
import {
  CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS,
  createFakeClock,
  type ArbiterCandidate,
  type CandidateDirectory,
  type WorkerShareBps,
} from './types.ts';

const SAFE_SIGNERS = ['safe-signer-1', 'safe-signer-2', 'safe-signer-3'] as const;
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const TERMS_HASH = `0x${'ab'.repeat(32)}` as const;

function makeCandidate(id: string): ArbiterCandidate {
  return {
    candidateId: id,
    personId: `person_${id}`,
    accountRootId: `root_${id}`,
    role: 'user',
    optedIn: true,
    passportBoundHuman: true,
    ageYears: 34,
    hasActiveHighPasskey: true,
    goodStanding: true,
    acceptedConductAndConfidentiality: true,
    trainingAssessmentPassed: true,
    availableFromMs: T0,
    availableUntilMs: T0 + 8 * 3_600_000,
    activeCaseCount: 0,
    country: 'US',
    countryVerified: true,
    verifiedLanguages: ['en'],
    coarseAreaRings: ['ring0:local', 'ring1:metro', 'country:US'],
    distanceKm: 10,
    priorCounterpartyIds: [],
    blockedPartyIds: [],
    privateHandle: `@h_${id}`,
    privateInboxId: `inbox_${id}`,
    privateAddress: `0x${id.replace(/[^a-f0-9]/gi, '').padEnd(40, 'b').slice(0, 40)}`,
  };
}

function makeSimpleDirectory(count = 12): CandidateDirectory {
  const candidates = Array.from({ length: count }, (_, i) => makeCandidate(`c${i + 1}`));
  return {
    lookup: (q) => ({
      ok: true,
      candidates:
        q.nowMs === undefined
          ? candidates
          : candidates.map((c) => ({
              ...c,
              availableFromMs: q.nowMs! - 1_000,
              availableUntilMs: q.nowMs! + 8 * 3_600_000 - 1_000,
            })),
    }),
  };
}

function acceptAllPendingInvitations(machine: ArbitrationPilotMachine): void {
  const pending = machine.state.activeInvitations.filter((inv) => inv.response === 'pending');
  for (const inv of pending) {
    expect(machine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true }).ok).toBe(true);
  }
}

function voteWithProof(machine: ArbitrationPilotMachine, caseViewToken: string, shareBps: WorkerShareBps) {
  const seat = machine.state.panelSeats.find((s) => s.seatStatus === 'active' && s.caseViewToken === caseViewToken);
  const proof = createSimulatedVoteProof(
    machine.state.snapshot.escrowId,
    seat ? seat.seatLabel : 'seat_1',
    caseViewToken,
    machine.state.evidenceRecordRevision,
    machine.state.evidenceRecordDigest,
  );
  return machine.castPanelVote({ caseViewToken, shareBps, proof });
}

function buildAgreementAuthPair(
  machine: ArbitrationPilotMachine,
  workerShareBps: WorkerShareBps,
  agreementNonce: number,
  validUntilMs: number,
  disputeId?: string,
) {
  const s = machine.state.snapshot;
  const resolvedDisputeId = disputeId ?? machine.state.disputeId!;
  const hirerAuth = createSimulatedAgreementAuth({
    party: 'hirer',
    signerId: s.funderId,
    escrowId: s.escrowId,
    chainId: machine.state.disputeChainId,
    disputeId: resolvedDisputeId,
    workerShareBps,
    agreementNonce,
    validUntilMs,
  });
  const workerAuth = createSimulatedAgreementAuth({
    party: 'worker',
    signerId: s.workerId,
    escrowId: s.escrowId,
    chainId: machine.state.disputeChainId,
    disputeId: resolvedDisputeId,
    workerShareBps,
    agreementNonce,
    validUntilMs,
  });
  return { disputeId: resolvedDisputeId, validUntilMs, hirerAuth, workerAuth };
}

describe('Slice 7.1 — Assignment lifecycle, economics & immutable bounds (P1–P6, O1–O3, O4.14-B/C)', () => {
  it('P1 C: requires nonzero phase-specific confirmation digest for remote single-tap and on-site signed QR, blocking AI/auto and reuse', () => {
    const used = new Set<string>();
    const remoteIn = computePhaseConfirmationDigest(
      {
        escrowId: 'esc_p1_remote',
        phase: 'check_in',
        termsHash: TERMS_HASH,
        method: 'remote_single_tap',
        confirmationId: 'conf_in_1',
        actorKind: 'hirer',
        requiresScanCommit: false,
      },
      used,
    );
    expect(remoteIn.ok).toBe(true);
    expect(remoteIn.digest).toBeDefined();
    expect(remoteIn.digest).not.toBe(ZERO_BYTES32);

    const remoteOut = computePhaseConfirmationDigest(
      {
        escrowId: 'esc_p1_remote',
        phase: 'check_out',
        termsHash: TERMS_HASH,
        method: 'remote_single_tap',
        confirmationId: 'conf_out_1',
        actorKind: 'witness',
        requiresScanCommit: false,
      },
      used,
    );
    expect(remoteOut.ok).toBe(true);
    expect(remoteOut.digest).not.toBe(remoteIn.digest);

    // Duplicate confirmation ID rejected
    expect(
      computePhaseConfirmationDigest(
        {
          escrowId: 'esc_p1_remote',
          phase: 'check_in',
          termsHash: TERMS_HASH,
          method: 'remote_single_tap',
          confirmationId: 'conf_in_1',
          actorKind: 'hirer',
          requiresScanCommit: false,
        },
        used,
      ),
    ).toEqual({ ok: false, reason: 'duplicate_confirmation_id' });

    // AI / automatic confirmation forbidden
    expect(
      computePhaseConfirmationDigest({
        escrowId: 'esc_p1_remote',
        phase: 'check_in',
        termsHash: TERMS_HASH,
        method: 'remote_single_tap',
        confirmationId: 'conf_ai',
        actorKind: 'ai_bot',
        requiresScanCommit: false,
      }),
    ).toEqual({ ok: false, reason: 'ai_or_automatic_confirmation_forbidden' });

    // On-site requires signed worker QR
    expect(
      computePhaseConfirmationDigest({
        escrowId: 'esc_p1_onsite',
        phase: 'check_in',
        termsHash: TERMS_HASH,
        method: 'remote_single_tap',
        confirmationId: 'conf_os_1',
        actorKind: 'witness',
        requiresScanCommit: true,
      }),
    ).toEqual({ ok: false, reason: 'onsite_signed_qr_mandatory' });
    expect(
      computePhaseConfirmationDigest({
        escrowId: 'esc_p1_onsite',
        phase: 'check_in',
        termsHash: TERMS_HASH,
        method: 'onsite_signed_qr',
        confirmationId: 'conf_os_2',
        actorKind: 'witness',
        requiresScanCommit: true,
        hasSignedWorkerQr: true,
      }).ok,
    ).toBe(true);
  });

  it('P2 A & P3 B: enforces phrase-authorized phone for on-site QR grants and rejects private scheduling fields from public OneOff metadata', () => {
    expect(
      verifyWorkerDeviceAction({
        deviceKind: 'phrase_authorized_phone',
        action: 'onsite_qr_presence_grant',
        disclosedBeforeAcceptance: true,
        actorRole: 'worker',
      }).ok,
    ).toBe(true);
    expect(
      verifyWorkerDeviceAction({
        deviceKind: 'linked_phone',
        action: 'onsite_qr_presence_grant',
        disclosedBeforeAcceptance: true,
        actorRole: 'worker',
      }),
    ).toEqual({ ok: false, reason: 'linked_phone_cannot_sign_onsite_qr_grant' });
    expect(
      verifyWorkerDeviceAction({
        deviceKind: 'phrase_authorized_phone',
        action: 'onsite_qr_presence_grant',
        disclosedBeforeAcceptance: false,
        actorRole: 'worker',
      }),
    ).toEqual({ ok: false, reason: 'phrase_phone_requirement_not_disclosed_before_acceptance' });
    expect(
      verifyWorkerDeviceAction({
        deviceKind: 'phrase_authorized_phone',
        action: 'onsite_qr_presence_grant',
        disclosedBeforeAcceptance: true,
        actorRole: 'witness',
      }),
    ).toEqual({ ok: false, reason: 'witness_authority_distinct_from_worker_qr_grant' });
    expect(
      verifyWorkerDeviceAction({
        deviceKind: 'linked_phone',
        action: 'read_messages',
        disclosedBeforeAcceptance: false,
        actorRole: 'worker',
      }).ok,
    ).toBe(true);

    expect(
      verifyPublicOneOffSchedulingFields([
        'jobStartTime',
        'checkInTimeout',
        'checkOutTimeout',
        'offerDeadline',
        'disputeWindow',
        'checkedInAt',
      ]).ok,
    ).toBe(true);
    const leaked = verifyPublicOneOffSchedulingFields([
      'jobStartTime',
      'scheduledEnd',
      'timezone',
      'location',
    ]);
    expect(leaked.ok).toBe(false);
    expect(leaked.forbiddenFound).toEqual(['scheduledEnd', 'timezone', 'location']);
  });

  it('P4 B1: enforces inclusive offer/accept boundaries (-1ms, exact, +1ms), offer replacement, funder-only early reclaim, and permissionless post-expiry reclaim', () => {
    const deadline = T0 + 10_000;

    // 1. Replacement before acceptance notifies displaced worker without adverse record and never extends deadline
    const sim = new OfferLifecycleSimulator({
      workKind: 'OneOff',
      funderId: 'funder_1',
      refundToId: 'refund_1',
      expectedTotal: 535_000_000n,
      offerDeadlineMs: deadline,
      jobStartTimeMs: T0,
      checkInTimeoutMs: 24 * 3_600_000,
    });
    expect(sim.offer('funder_1', 'worker_a', deadline - 1000).ok).toBe(true);
    expect(sim.reclaim('funder_1', deadline - 500)).toEqual({
      ok: false,
      reason: 'cannot_early_reclaim_after_offer',
    });
    expect(sim.offer('funder_1', 'worker_b', deadline - 1).ok).toBe(true);
    expect(sim.displacedNotices).toEqual([
      {
        displacedWorkerId: 'worker_a',
        replacedAtMs: deadline - 1,
        reservationReleased: true,
        adverseRecord: false,
      },
    ]);
    // Inclusive acceptance at exact deadline succeeds
    expect(sim.accept('worker_b', deadline).ok).toBe(true);
    expect(sim.reclaim('anyone', deadline + 1)).toEqual({
      ok: false,
      reason: 'cannot_reclaim_accepted_or_reclaimed',
    });

    // 2. Strictly after deadline: acceptance rejected, permissionless reclaim returns full expectedTotal to refundTo with 0 fee/bounty
    const simExp = new OfferLifecycleSimulator({
      workKind: 'OneOff',
      funderId: 'funder_1',
      refundToId: 'refund_immutable',
      expectedTotal: 535_000_000n,
      offerDeadlineMs: deadline,
      jobStartTimeMs: T0,
      checkInTimeoutMs: 24 * 3_600_000,
    });
    expect(simExp.reclaim('stranger', deadline)).toEqual({
      ok: false,
      reason: 'early_reclaim_funder_only',
    });
    expect(simExp.reclaim('stranger', deadline + 1).ok).toBe(true);
    expect(simExp.reclaimedTo).toBe('refund_immutable');
    expect(simExp.reclaimedAmount).toBe(535_000_000n);
    expect(simExp.reclaimedFee).toBe(0n);
    expect(simExp.reclaimedBounty).toBe(0n);

    // 3. Recurring acceptance blocked at >= window0Start even if <= offerDeadline
    const rec = new OfferLifecycleSimulator({
      workKind: 'Recurring',
      funderId: 'funder_1',
      refundToId: 'refund_1',
      expectedTotal: 1_000_000_000n,
      offerDeadlineMs: deadline,
      window0StartMs: deadline - 500,
    });
    expect(rec.offer('funder_1', 'worker_r', deadline - 1000).ok).toBe(true);
    expect(rec.accept('worker_r', deadline - 500)).toEqual({
      ok: false,
      reason: 'recurring_window0_already_started',
    });
    expect(rec.accept('worker_r', deadline - 501).ok).toBe(true);
  });

  it('0150: protected recurring quotes fit the cap with zero deposit, including waiver and negotiation targets', () => {
    const bounds = (feeBps: number, disputeDeposit = 0n) => validateRecurringEscrowBounds({
      feeBps, disputeDeposit, windowEndsCount: 2, releaseDelaySec: 432_000,
      contestWindowSec: 172_800, disputeWindowSec: 7 * 24 * 3600,
    });
    // Bound checks only. Subscription, volume and payment-only quotes confer no escrow rate.
    for (const rate of [0, 100, 125, 150, 175, 200, 500]) {
      expect(bounds(rate).ok).toBe(true);
      expect(bounds(rate, 1n).ok).toBe(false);
    }
    expect(bounds(501).ok).toBe(false);
  });

  it('P6-A B & P6-B A: enforces CLOSEOUT_WINDOW (0xffff) for-cause only, caps deductions, guarantees full contestWindow, releases undisputed pay independently, and floors fees per component', () => {
    const rec = new RecurringEscrowSimulator({
      funderId: 'funder_1',
      witnessId: 'witness_1',
      workerId: 'worker_1',
      refundToId: 'refund_1',
      arbiterId: 'arbiter_1',
      feePayeeId: 'fee_safe',
      feeBps: 200,
      windowPay: 1_000_000_000n,
      windowEndsMs: [T0 + 10_000, T0 + 20_000],
      window0StartMs: T0,
      held: 500_000_000n,
      heldApproval: { hirer: true, worker: true },
      closeout: 400_000_000n,
      releaseDelayMs: 5_000,
      contestWindowMs: 3_000, // Custom contest window (no invented 24h constant)
      disputeWindowMs: 7 * 24 * 3_600_000,
    });

    expect(rec.totalFunded).toBe(3_468_000_000n);
    // Rejects CLOSEOUT_WINDOW before for-cause termination
    expect(rec.deduct('witness_1', CLOSEOUT_WINDOW_SENTINEL, 100_000_000n, T0 + 100)).toEqual({
      ok: false,
      reason: 'closeout_window_reserved_for_cause_termination',
    });

    // For-cause termination at T0 + 1_000 with 4_000ms deduction period -> contestDeadline = T0 + 1_000 + 4_000 + 3_000
    expect(rec.terminate('funder_1', true, T0 + 1_000, 4_000).ok).toBe(true);
    expect(rec.closeoutState.deductionDeadlineMs).toBe(T0 + 5_000);
    expect(rec.closeoutState.contestDeadlineMs).toBe(T0 + 8_000);

    // Deduction bounded by funded closeout
    expect(rec.deduct('witness_1', CLOSEOUT_WINDOW_SENTINEL, 400_000_001n, T0 + 5_000)).toEqual({
      ok: false,
      reason: 'closeout_deduction_exceeds_funded_closeout',
    });
    expect(rec.deduct('witness_1', CLOSEOUT_WINDOW_SENTINEL, 150_000_000n, T0 + 5_000).ok).toBe(true);
    expect(rec.deduct('witness_1', CLOSEOUT_WINDOW_SENTINEL, 10_000_000n, T0 + 5_001)).toEqual({
      ok: false,
      reason: 'closeout_deduction_period_closed',
    });

    // Worker gets full contestWindow AFTER deduction deadline (inclusive through T0 + 8_000)
    expect(rec.contest('worker_1', CLOSEOUT_WINDOW_SENTINEL, T0 + 8_000).ok).toBe(true);

    // Independent release of undisputed window 0 and held while CLOSEOUT_WINDOW is contested
    expect(rec.settleWindow(0, T0 + 15_001).ok).toBe(true);
    expect(rec.releaseUndisputedHeld().ok).toBe(true);
    expect(rec.totalWorkerCredited).toBe(1_500_000_000n);
    expect(rec.totalFeeCredited).toBe(30_000_000n); // 2% on 1000 + 2% on 500

    // Settle CLOSEOUT_WINDOW undisputed portion (250), then arbiter awards 50 of 150 contested
    expect(rec.settleWindow(CLOSEOUT_WINDOW_SENTINEL, T0 + 8_001).ok).toBe(true);
    expect(rec.resolve('arbiter_1', CLOSEOUT_WINDOW_SENTINEL, 50_000_000n, T0 + 9_000).ok).toBe(true);
    expect(rec.close().ok).toBe(true);

    // Exact conservation: totalWorkerCredited + totalFeeCredited + totalRefundToCredited == totalFunded
    expect(rec.totalWorkerCredited + rec.totalFeeCredited + rec.totalRefundToCredited).toBe(rec.totalFunded);
    // Worker got: 1000 (w0) + 500 (held) + 250 (undisputed closeout) + 50 (resolved closeout) = 1800
    expect(rec.totalWorkerCredited).toBe(1_800_000_000n);
    expect(rec.totalFeeCredited).toBe(36_000_000n);
    expect(rec.totalRefundToCredited).toBe(1_632_000_000n);
  });

  it('O1 C, O3 B, O4.14-B C & O4.14-C C: enforces unified 4% fee, single 30-day entity waiver, own-job exclusion, immutable bounds, quote lifetime, and Safe policy approval/retirement', () => {
    const registry = new MutableMarketPolicyRegistry();
    const waivers = new HiringEntityWaiverTracker();

    // 1. Unified 4% fee on direct, matched, and repeat; single 30-day waiver per entity (never removes 3% deposit)
    const firstDirect = freezeMarketQuote(registry, {
      escrowId: 'esc_o1_1',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'acct_a',
      hiringEntityId: 'entity_1',
      hiringChannel: 'direct',
      waiverTracker: waivers,
      workerId: 'w1',
      jobStartTimeMs: T0,
      quoteNowMs: T0,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    expect(firstDirect.waiverApplied).toBe(true);
    expect(firstDirect.protocolFeeBps).toBe(0);
    expect(firstDirect.protocolFeeFunded).toBe(0n);
    expect(firstDirect.disputeDepositFunded).toBe(15_000_000n); // Deposit NEVER waived
    expect(firstDirect.excludedFromOrganicMetrics).toBe(true); // Direct excluded from organic metrics
    // Slice 7.1 Important 6: Authoritative funding starts the 30-day entity waiver clock
    confirmEscrowFunded(waivers, { snapshot: firstDirect, fundedAtMs: T0 });

    // Same entity, different account, 30d + 1ms later -> waiver expired, pays 4%
    const afterWaiver = freezeMarketQuote(registry, {
      escrowId: 'esc_o1_2',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'acct_b_different',
      hiringEntityId: 'entity_1',
      hiringChannel: 'direct',
      waiverTracker: waivers,
      workerId: 'w2',
      jobStartTimeMs: T0 + 30 * 24 * 3_600_000 + 1,
      quoteNowMs: T0 + 30 * 24 * 3_600_000 + 1,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    expect(afterWaiver.waiverApplied).toBe(false);
    expect(afterWaiver.protocolFeeBps).toBe(400);
    expect(afterWaiver.protocolFeeFunded).toBe(20_000_000n);

    // Minimum-fee vs 5% hard cap compatibility check
    expect(checkMinimumFeeCompatibility({ payAmount: 50_000_000n, flatMinimumFee: 1_000_000n }).compatible).toBe(true);
    expect(checkMinimumFeeCompatibility({ payAmount: 10_000_000n, flatMinimumFee: 1_000_000n }).compatible).toBe(false);

    // 2. O3 B: Cofferdam-funded OneOff has 0% fee, 0 deposit, no dispute, guaranteed post-check-in payout
    const ownSnap = freezeMarketQuote(registry, {
      escrowId: 'esc_o3_own',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'cofferdam_inc',
      workerId: 'w_own',
      isCofferdamFunded: true,
      jobStartTimeMs: T0,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    expect(ownSnap.protocolFeeFunded).toBe(0n);
    expect(ownSnap.disputeDepositFunded).toBe(0n);
    expect(ownSnap.disputeEligible).toBe(false);
    expect(ownSnap.excludedFromOrganicMetrics).toBe(true);
    const ownClock = createFakeClock(T0);
    const ownMachine = new ArbitrationPilotMachine(createPilotCase(ownSnap), {
      clock: ownClock,
      directory: makeSimpleDirectory(),
      thread: new FakeCaseThreadSink(),
      authorizedSafeSigners: SAFE_SIGNERS,
    });
    expect(ownMachine.witnessCheckIn(buildValidPhaseConfirmation(ownSnap, 'check_in', 'conf_own_in')).ok).toBe(true);
    expect(ownMachine.openDispute('hirer')).toEqual({ ok: false, reason: 'own_job_excluded' });
    ownClock.advanceMs(PILOT_DURATIONS_MS.TWENTY_FOUR_HOURS + 1);
    expect(ownMachine.permissionlessClaimAfterCheckoutTimeout().ok).toBe(true);
    expect(ownMachine.state.finalLedger?.workerCredit).toBe(500_000_000n);
    expect(ownMachine.state.finalLedger?.feePayeeCredit).toBe(0n);

    // 3. O4.14-B C: Immutable bounds, quote lifetime (<= 60m), share steps, and recurring bounds
    expect(() =>
      freezeMarketQuote(registry, {
        escrowId: 'esc_bad_fee',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'f1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        protocolFeeBpsOverride: 501,
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      }),
    ).toThrow(/protocol_fee_exceeds_immutable_cap/);

    expect(() =>
      freezeMarketQuote(registry, {
        escrowId: 'esc_bad_window_low',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'f1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        disputeWindowSecOverride: CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.minDisputeWindowSec - 1,
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      }),
    ).toThrow(/dispute_window_out_of_bounds/);

    expect(() =>
      freezeMarketQuote(registry, {
        escrowId: 'esc_bad_window_high',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'f1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        disputeWindowSecOverride: CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS.maxDisputeWindowSec + 1,
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      }),
    ).toThrow(/dispute_window_out_of_bounds/);

    // Quote lifetime boundaries: 60m OK, 60m + 1ms rejected, now < issuedAt rejected, now > expiry rejected
    expect(() =>
      validateQuoteLifetime({ quoteIssuedAtMs: T0, quoteExpiryMs: T0 + 3_600_000, nowMs: T0 + 3_600_000 }),
    ).not.toThrow();
    expect(() =>
      validateQuoteLifetime({ quoteIssuedAtMs: T0, quoteExpiryMs: T0 + 3_600_001, nowMs: T0 }),
    ).toThrow(/quote_lifetime_exceeds_max_60m/);
    expect(() =>
      validateQuoteLifetime({ quoteIssuedAtMs: T0 + 1, quoteExpiryMs: T0 + 900_000, nowMs: T0 }),
    ).toThrow(/quote_not_yet_valid/);
    expect(() =>
      validateQuoteLifetime({ quoteIssuedAtMs: T0, quoteExpiryMs: T0 + 900_000, nowMs: T0 + 900_001 }),
    ).toThrow(/quote_expired/);

    expect(isAllowedWorkerShareBps(5000)).toBe(true);
    expect(isAllowedWorkerShareBps(3333)).toBe(false);
    expect(
      validateRecurringEscrowBounds({
        feeBps: 200,
        disputeDeposit: 0n,
        windowEndsCount: 3,
        releaseDelaySec: 432_000,
        contestWindowSec: 172_800,
        disputeWindowSec: 7 * 24 * 3600,
      }).ok,
    ).toBe(true);
    expect(
      validateRecurringEscrowBounds({
        feeBps: 200,
        disputeDeposit: 1n,
        windowEndsCount: 3,
        releaseDelaySec: 432_000,
        contestWindowSec: 172_800,
        disputeWindowSec: 7 * 24 * 3600,
      }).ok,
    ).toBe(false);

    // 4. O4.14-C C: Safe policy approval, retirement, and narrow plane funding pause without affecting funded escrows
    const safePolicies = new SafePolicyApprovalRegistry(SAFE_SIGNERS);
    const probe = freezeMarketQuote(registry, {
      escrowId: 'esc_probe',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'f1',
      workerId: 'w1',
      jobStartTimeMs: T0,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    expect(() =>
      freezeMarketQuote(registry, {
        escrowId: 'esc_unapproved',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'f1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
        policyApprovalRegistry: safePolicies,
      }),
    ).toThrow(/policy_not_approved_on_chain/);

    expect(
      safePolicies.approvePolicy({
        policyCommit: probe.policyCommit,
        resolverPolicyCommit: probe.resolverPolicyCommit,
        signerIds: ['safe-signer-1'],
      }),
    ).toEqual({ ok: false, reason: 'safe_2of3_quorum_required' });
    expect(
      safePolicies.approvePolicy({
        policyCommit: probe.policyCommit,
        resolverPolicyCommit: probe.resolverPolicyCommit,
        signerIds: ['safe-signer-1', 'safe-signer-2'],
      }).ok,
    ).toBe(true);

    const funded = freezeMarketQuote(registry, {
      escrowId: 'esc_approved',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'f1',
      workerId: 'w1',
      jobStartTimeMs: T0,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      policyApprovalRegistry: safePolicies,
    });
    expect(funded.protocolFeeBps).toBe(400);

    // Retiring policy blocks new escrows but leaves already-funded snapshot untouched
    expect(
      safePolicies.retirePolicy({
        policyCommit: probe.policyCommit,
        resolverPolicyCommit: probe.resolverPolicyCommit,
        signerIds: ['safe-signer-2', 'safe-signer-3'],
      }).ok,
    ).toBe(true);
    expect(() =>
      freezeMarketQuote(registry, {
        escrowId: 'esc_retired',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'f1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
        policyApprovalRegistry: safePolicies,
      }),
    ).toThrow(/policy_retired_on_chain/);
    expect(funded.policyCommit).toBe(probe.policyCommit);
  });
});

describe('Slice 7.5 — Authoritative clocks, rebuttal, dual waivers & O7 B2 registered mutual agreement', () => {
  it('O5 C: enforces 48h/96h/120h/168h milestones, rebuttal-only no-new-exhibits, dual early waiver voided on new submission, and response denial blocking adjudication', () => {
    const registry = new MutableMarketPolicyRegistry();
    const snap = freezeMarketQuote(registry, {
      escrowId: 'esc_o5_clocks',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'hirer_1',
      refundToId: 'refund_1',
      workerId: 'worker_1',
      jobStartTimeMs: T0,
      resolverPhase: 'post_launch_panel_with_safe_fallback',
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    const clock = createFakeClock(T0);
    const thread = new FakeCaseThreadSink();
    const machine = new ArbitrationPilotMachine(createPilotCase(snap), {
      clock,
      directory: makeSimpleDirectory(),
      thread,
      authorizedSafeSigners: SAFE_SIGNERS,
    });
    expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'conf_o5_in')).ok).toBe(true);
    expect(machine.openDispute('hirer').ok).toBe(true);

    expect(machine.state.settlementDeadlineMs).toBe(T0 + 48 * 3_600_000);
    expect(machine.state.agreementExecutionDeadlineMs).toBe(T0 + 50 * 3_600_000);
    expect(machine.state.evidenceDeadlineMs).toBe(T0 + 96 * 3_600_000);
    expect(machine.state.rebuttalDeadlineMs).toBe(T0 + 120 * 3_600_000);
    expect(machine.state.disputeDeadlineMs).toBe(T0 + 168 * 3_600_000);

    clock.setMs(machine.state.settlementDeadlineMs! + 1);
    expect(machine.beginAdjudication().ok).toBe(true);
    acceptAllPendingInvitations(machine);
    const seat0 = machine.state.panelSeats[0]!;
    if (seat0.seatStatus !== 'active') throw new Error('expected active seat');

    // Voting blocked before rebuttal closure without dual waiver
    expect(voteWithProof(machine, seat0.caseViewToken, 5000)).toEqual({
      ok: false,
      reason: 'rebuttal_window_still_open',
    });

    // Evidence submitted at T+96h; rebuttal at T+96h+1ms rejects new substantive exhibits
    clock.setMs(machine.state.evidenceDeadlineMs!);
    expect(machine.submitEvidence({ party: 'hirer', evidenceRef: 'ev_1', summary: 'Exhibit 1' }).ok).toBe(true);
    clock.setMs(machine.state.evidenceDeadlineMs! + 1);
    expect(
      machine.submitEvidence({
        party: 'worker',
        evidenceRef: 'ev_reb_bad',
        summary: 'Late exhibit',
        phase: 'rebuttal',
        isNewSubstantiveExhibit: true,
      }),
    ).toEqual({ ok: false, reason: 'rebuttal_no_new_substantive_exhibits' });
    expect(
      machine.submitEvidence({
        party: 'worker',
        evidenceRef: 'ev_reb_ok',
        summary: 'Clarifying context on Exhibit 1',
        phase: 'rebuttal',
        isNewSubstantiveExhibit: false,
      }).ok,
    ).toBe(true);

    // Dual waiver against current revision enables early voting, but a new accepted rebuttal voids it!
    const rev = machine.state.evidenceRecordRevision;
    expect(machine.authorizeEarlyCompletion('hirer', rev).ok).toBe(true);
    expect(machine.hasValidDualEarlyCompletionWaiver()).toBe(false); // Silence never waives
    expect(machine.authorizeEarlyCompletion('worker', rev).ok).toBe(true);
    expect(machine.hasValidDualEarlyCompletionWaiver()).toBe(true);

    expect(
      machine.submitEvidence({
        party: 'hirer',
        evidenceRef: 'ev_reb_2',
        summary: 'Follow-up response',
        phase: 'rebuttal',
      }).ok,
    ).toBe(true);
    expect(machine.hasValidDualEarlyCompletionWaiver()).toBe(false); // Voided!

    // Response denial blocks adjudication even after T+120h, while preserving worker-protective timeout after T+168h
    clock.setMs(machine.state.rebuttalDeadlineMs! + 1);
    expect(machine.flagResponseOpportunityDenied('party_blocked_from_rebuttal').ok).toBe(true);
    expect(voteWithProof(machine, seat0.caseViewToken, 5000)).toEqual({
      ok: false,
      reason: 'response_opportunity_denied_blocks_adjudication',
    });
    clock.setMs(machine.state.disputeDeadlineMs! + 1);
    expect(machine.permissionlessClaimAfterDisputeTimeout().ok).toBe(true);
    expect(machine.state.status).toBe('timed_out_worker_paid');
  });

  it('O7 B2 [DESIGN PROPOSAL]: enforces 48h registration cutoff, nonce supersession, 50h permissionless execution grace, blocks adjudication during grace even with waiver, and resumes schedule on expiry', () => {
    const registry = new MutableMarketPolicyRegistry();
    const snap = freezeMarketQuote(registry, {
      escrowId: 'esc_o7_grace',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'hirer_1',
      refundToId: 'refund_1',
      workerId: 'worker_1',
      jobStartTimeMs: T0,
      resolverPhase: 'post_launch_panel_with_safe_fallback',
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });

    // Scenario A: Nonce supersession at T+48h inclusive, blocks adjudication at T+49h even with waiver, executes at T+50h inclusive
    {
      const clock = createFakeClock(T0);
      const chain = new FakeEscrowSettlementChain();
      const thread = new FakeCaseThreadSink();
      const machine = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeSimpleDirectory(),
        thread,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'conf_o7_a')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);

      clock.setMs(machine.state.settlementDeadlineMs! - 1_000);
      expect(
        machine.registerMutualAgreement({
          escrowId: snap.escrowId,
          chainId: 8453,
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          ...buildAgreementAuthPair(machine, 5000, 1, machine.state.agreementExecutionDeadlineMs!),
        }).ok,
      ).toBe(true);

      // Stale/equal nonce rejected; higher nonce at exact T+48h supersedes
      expect(
        machine.registerMutualAgreement({
          escrowId: snap.escrowId,
          chainId: 8453,
          workerShareBps: 2500,
          agreementNonce: 1,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          ...buildAgreementAuthPair(machine, 2500, 1, machine.state.agreementExecutionDeadlineMs!),
        }),
      ).toEqual({ ok: false, reason: 'stale_agreement_nonce' });

      clock.setMs(machine.state.settlementDeadlineMs!); // exact T+48h inclusive
      expect(
        machine.registerMutualAgreement({
          escrowId: snap.escrowId,
          chainId: 8453,
          workerShareBps: 7500,
          agreementNonce: 2,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          ...buildAgreementAuthPair(machine, 7500, 2, machine.state.agreementExecutionDeadlineMs!),
        }).ok,
      ).toBe(true);

      // T+48h + 1ms: late registration rejected; panel may seat, but pending agreement blocks voting even with dual waiver
      clock.setMs(machine.state.settlementDeadlineMs! + 1);
      expect(
        machine.registerMutualAgreement({
          escrowId: snap.escrowId,
          chainId: 8453,
          workerShareBps: 10000,
          agreementNonce: 3,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          ...buildAgreementAuthPair(machine, 10000, 3, machine.state.agreementExecutionDeadlineMs!),
        }),
      ).toEqual({ ok: false, reason: 'agreement_registration_cutoff_passed' });

      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);
      const rev = machine.state.evidenceRecordRevision;
      expect(machine.authorizeEarlyCompletion('hirer', rev).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', rev).ok).toBe(true);
      const seat0 = machine.state.panelSeats[0]!;
      if (seat0.seatStatus !== 'active') throw new Error('expected active seat');
      expect(voteWithProof(machine, seat0.caseViewToken, 2500)).toEqual({
        ok: false,
        reason: 'pending_mutual_agreement_blocks_adjudication',
      });

      // Restart preserves registered agreement; permissionless execution at exact T+50h succeeds with 0 resolver fee
      const restoredChain = FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState());
      const restored = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
        clock,
        directory: makeSimpleDirectory(),
        thread: FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState()),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain: restoredChain,
      });
      clock.setMs(restored.state.agreementExecutionDeadlineMs!); // exact T+50h inclusive
      const exec = restored.executeRegisteredMutualAgreement();
      expect(exec.ok).toBe(true);
      restoredChain.includeTx(exec.txId!, clock.nowMs());
      expect(restored.reconcileSettlement().ok).toBe(true);
      expect(restored.state.status).toBe('settled_by_agreement');
      expect(restored.state.finalLedger).toEqual({
        workerCredit: 375_000_000n,
        feePayeeCredit: 15_000_000n,
        refundToCredit: 145_000_000n,
        panelFeeCredit: 0n,
        safeFeeCredit: 0n,
      });
      expect(restored.state.adverseRecordForHirer).toBe(false);
      expect(restored.state.adverseRecordForWorker).toBe(false);
      assertConservation(snap, restored.state.finalLedger!);
    }

    // Scenario B: Registered agreement unexecuted past T+50h expires permanently and continues on original schedule
    {
      const clock = createFakeClock(T0);
      const machine = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeSimpleDirectory(),
        thread: new FakeCaseThreadSink(),
        authorizedSafeSigners: SAFE_SIGNERS,
      });
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'conf_o7_b')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(machine.state.settlementDeadlineMs!);
      expect(
        machine.registerMutualAgreement({
          escrowId: snap.escrowId,
          chainId: 8453,
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          ...buildAgreementAuthPair(machine, 5000, 1, machine.state.agreementExecutionDeadlineMs!),
        }).ok,
      ).toBe(true);
      clock.setMs(machine.state.agreementExecutionDeadlineMs! + 1); // T+50h + 1ms
      expect(machine.executeRegisteredMutualAgreement()).toEqual({
        ok: false,
        reason: 'agreement_execution_grace_expired',
      });
      // Original 96h / 120h / 168h deadlines preserved; adjudication proceeds normally
      expect(machine.state.evidenceDeadlineMs).toBe(T0 + 96 * 3_600_000);
      expect(machine.state.rebuttalDeadlineMs).toBe(T0 + 120 * 3_600_000);
      expect(machine.beginAdjudication().ok).toBe(true);
    }
  });
});

describe('Slice 7.2 — Panel qualification, randomized draw, blind conflict, shortage & conduct (O4.1–O4.8, O4.10, O6)', () => {
  it('O4.1 B, O4.2 C & O4.5 C: filters unqualified roles, enforces 11 vs 12 candidate boundary, draws 3 seats + 3 reserves uniformly, and prefers ESCO/COBRA specialist with disclosed generalist fallback', () => {
    const registry = new MutableMarketPolicyRegistry();
    const snap = freezeMarketQuote(registry, {
      escrowId: 'esc_o4_qual',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'hirer_1',
      workerId: 'worker_1',
      jobStartTimeMs: T0,
      resolverPhase: 'post_launch_panel_with_safe_fallback',
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      technicalSpecialtyCode: 'esco:2512',
    });

    const unqualified: ArbiterCandidate[] = [
      { ...makeCandidate('bad_co'), role: 'company' },
      { ...makeCandidate('bad_managed'), role: 'managed_only' },
      { ...makeCandidate('bad_ops'), role: 'cofferdam_dispute_ops' },
      { ...makeCandidate('bad_minor'), ageYears: 17 },
      { ...makeCandidate('bad_passkey'), hasActiveHighPasskey: false },
      { ...makeCandidate('bad_passport'), passportBoundHuman: false },
      { ...makeCandidate('bad_assess'), trainingAssessmentPassed: false },
      { ...makeCandidate('bad_conduct'), acceptedConductAndConfidentiality: false },
    ];

    // 11 eligible + 8 unqualified -> confirmed_shortage with verifiable ShortageRecord
    const pool11 = [...unqualified, ...Array.from({ length: 11 }, (_, i) => makeCandidate(`g_${i + 1}`))];
    const res11 = selectDomesticPanel({
      directory: { lookup: () => ({ ok: true, candidates: pool11 }) },
      snapshot: snap,
      nowMs: T0,
      rng: createSeededSimulationRng(101),
    });
    expect(res11.outcome).toBe('confirmed_shortage');
    if (res11.outcome !== 'confirmed_shortage') throw new Error('expected shortage');
    expect(res11.eligibleCount).toBe(11);
    expect(res11.shortageRecord.requiredMinimumCandidates).toBe(MIN_INITIAL_DRAW_CANDIDATES);
    expect(res11.shortageRecord.infrastructureHealthy).toBe(true);
    expect(res11.shortageRecord.reason).toBe('confirmed_nationwide_below_12');

    // 12 eligible generalists (0 domestic specialists) -> seated with 3 primary + 3 distinct reserves + specialistUnavailableDisclosed
    const pool12NoSpec = [...unqualified, ...Array.from({ length: 12 }, (_, i) => makeCandidate(`g_${i + 1}`))];
    const res12NoSpec = selectDomesticPanel({
      directory: { lookup: () => ({ ok: true, candidates: pool12NoSpec }) },
      snapshot: snap,
      nowMs: T0,
      rng: createSeededSimulationRng(202),
    });
    expect(res12NoSpec.outcome).toBe('seated');
    if (res12NoSpec.outcome !== 'seated') throw new Error('expected seated');
    expect(res12NoSpec.specialistSeated).toBe(false);
    expect(res12NoSpec.specialistUnavailableDisclosed).toBe(true);
    const allSix = [...res12NoSpec.selected, ...res12NoSpec.reserves].map((c) => c.personId);
    expect(new Set(allSix).size).toBe(6);

    // 12 eligible including 2 verified ESCO/COBRA specialists -> 1 specialist seated + 2 others + 3 distinct reserves; different seeds change draw
    const pool12WithSpec = pool12NoSpec.map((c, idx) =>
      idx === 10 || idx === 11 ? { ...c, verifiedSpecialties: ['esco:2512'] } : c,
    );
    const drawA = selectDomesticPanel({
      directory: { lookup: () => ({ ok: true, candidates: pool12WithSpec }) },
      snapshot: snap,
      nowMs: T0,
      rng: createSeededSimulationRng(303),
    });
    const drawB = selectDomesticPanel({
      directory: { lookup: () => ({ ok: true, candidates: pool12WithSpec }) },
      snapshot: snap,
      nowMs: T0,
      rng: createSeededSimulationRng(99991),
    });
    expect(drawA.outcome).toBe('seated');
    expect(drawB.outcome).toBe('seated');
    if (drawA.outcome !== 'seated' || drawB.outcome !== 'seated') throw new Error('expected seated');
    expect(drawA.specialistSeated).toBe(true);
    expect(drawA.specialistUnavailableDisclosed).toBe(false);
    expect(drawA.selected.some((c) => c.verifiedSpecialties?.includes('esco:2512'))).toBe(true);
    expect(drawA.selected.map((c) => c.candidateId)).not.toEqual(drawB.selected.map((c) => c.candidateId));
  });

  it('O4.5 C, O4.6 C1, O4.7 C & O4.8 C: enforces 4-stage on-site expansion, blind selection (no commercial sweep), availability expiry, invite preview privacy, outage vs shortage, and aggregate area suppression', () => {
    const registry = new MutableMarketPolicyRegistry();
    const onsiteSnap = freezeMarketQuote(registry, {
      escrowId: 'esc_o4_4stage',
      marketCountry: 'BR',
      payAmount: 1_000_000_000n,
      funderId: 'hirer_br',
      workerId: 'worker_br',
      companyAnchor: 'co_anchor_br',
      jobStartTimeMs: T0,
      resolverPhase: 'post_launch_panel_with_safe_fallback',
      workPlace: {
        kind: 'onsite',
        jobCountry: 'BR',
        caseLanguage: 'pt',
        coarseAreaRings: ['muni:curitiba', 'metro:curitiba', 'state:PR', 'country:BR'],
      },
    });

    // 3 per stage (municipality, metro, state, country) = 12 total -> expands to stage 3 (country:BR)
    // Include historical priorCounterpartyIds/companyAnchor to verify O4.6 C1 blind selection does NOT exclude them!
    const brCandidates: ArbiterCandidate[] = [
      ...Array.from({ length: 3 }, (_, i) => ({
        ...makeCandidate(`m_${i}`),
        country: 'BR' as const,
        verifiedLanguages: ['pt' as const],
        coarseAreaRings: ['muni:curitiba', 'metro:curitiba', 'state:PR', 'country:BR'],
        priorCounterpartyIds: ['hirer_br'], // O4.6 C1: blind selection must NOT sweep historical counterparties
        companyAnchor: 'co_anchor_br',
        availableUntilMs: T0 + PANEL_TIMING_MS.MAX_AVAILABILITY_MS,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        ...makeCandidate(`mt_${i}`),
        country: 'BR' as const,
        verifiedLanguages: ['pt' as const],
        coarseAreaRings: ['metro:curitiba', 'state:PR', 'country:BR'],
        availableUntilMs: T0 + PANEL_TIMING_MS.MAX_AVAILABILITY_MS,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        ...makeCandidate(`st_${i}`),
        country: 'BR' as const,
        verifiedLanguages: ['pt' as const],
        coarseAreaRings: ['state:PR', 'country:BR'],
        availableUntilMs: T0 + PANEL_TIMING_MS.MAX_AVAILABILITY_MS,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        ...makeCandidate(`co_${i}`),
        country: 'BR' as const,
        verifiedLanguages: ['pt' as const],
        coarseAreaRings: ['country:BR'],
        availableUntilMs: T0 + PANEL_TIMING_MS.MAX_AVAILABILITY_MS,
      })),
      // Direct participant must STILL be excluded
      {
        ...makeCandidate('hirer_br'),
        personId: 'hirer_br',
        country: 'BR' as const,
        verifiedLanguages: ['pt' as const],
        coarseAreaRings: ['muni:curitiba'],
      },
    ];

    // Exact 8h availability boundary: accepted at T0 + 8h, unavailable at T0 + 8h + 1ms
    const atLimit = selectDomesticPanel({
      directory: { lookup: () => ({ ok: true, candidates: brCandidates }) },
      snapshot: onsiteSnap,
      nowMs: T0 + PANEL_TIMING_MS.MAX_AVAILABILITY_MS,
      rng: createSeededSimulationRng(42),
    });
    expect(atLimit.outcome).toBe('seated');
    if (atLimit.outcome !== 'seated') throw new Error('expected seated');
    expect(atLimit.expandedToRingIndex).toBe(3);
    expect(atLimit.selected.some((c) => c.personId === 'hirer_br')).toBe(false);

    const pastLimit = selectDomesticPanel({
      directory: { lookup: () => ({ ok: true, candidates: brCandidates }) },
      snapshot: onsiteSnap,
      nowMs: T0 + PANEL_TIMING_MS.MAX_AVAILABILITY_MS + 1,
      rng: createSeededSimulationRng(42),
    });
    expect(pastLimit.outcome).toBe('confirmed_shortage');

    // Unavailable randomness -> retryable_outage, NEVER confirmed_shortage
    const noRng = selectDomesticPanel({
      directory: { lookup: () => ({ ok: true, candidates: brCandidates }) },
      snapshot: onsiteSnap,
      nowMs: T0,
      randomnessUnavailable: true,
    });
    expect(noRng).toEqual({ outcome: 'retryable_outage', reason: 'randomness_unavailable' });

    // InvitePreview contains zero party identities or evidence
    const preview = buildInvitePreview(onsiteSnap, T0 + 7 * 24 * 3_600_000);
    expect(preview.language).toBe('pt');
    expect(preview.compensationPerSeat).toBe(10_000_000n);
    const previewJson = JSON.stringify(preview, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    expect(previewJson).not.toContain('hirer_br');
    expect(previewJson).not.toContain('worker_br');

    // Privacy-preserving aggregate report suppresses small area buckets (< 12)
    const report = buildPrivacyPreservingAggregateReport([
      { areaBucket: 'muni:small', formedWithin2h: true, usedSafeFallback: false, timedOut: false },
      { areaBucket: 'muni:small', formedWithin2h: false, usedSafeFallback: true, timedOut: false, shortageReason: 'confirmed_nationwide_below_12' },
    ]);
    expect(report.totalCases).toBe(2);
    expect(report.areaBucketsSuppressed).toBe(1);
    expect(report.shortageReasons.confirmed_nationwide_below_12).toBe(1);
  });

  it('O4.10 C: enforces rolling 90d strike ladder, exemptions, serious misconduct permanent exclusion, and ordinary work independence', () => {
    const ledger = new ArbiterConductLedger();
    const p = 'person_arb_1';

    // Exempt events add zero strikes
    for (const exemptKind of [
      'verified_outage',
      'qualifying_emergency',
      'invite_decline',
      'good_faith_recusal',
      'denied_ability_to_vote',
    ] as const) {
      const r = ledger.recordReliabilityEvent({ personId: p, kind: exemptKind, atMs: T0 });
      expect(r.exempt).toBe(true);
      expect(r.action).toBe('none');
      expect(r.strikeCountIn90d).toBe(0);
    }

    // Strike 1 -> private warning (still eligible)
    expect(ledger.recordReliabilityEvent({ personId: p, kind: 'missed_vote_deadline', atMs: T0 }).action).toBe(
      'private_warning',
    );
    expect(ledger.checkPanelEligibility(p, T0).eligible).toBe(true);

    // Strike 2 -> 7-day suspension
    expect(ledger.recordReliabilityEvent({ personId: p, kind: 'unexcused_abandonment', atMs: T0 + 1000 }).action).toBe(
      'suspended_7d',
    );
    expect(ledger.checkPanelEligibility(p, T0 + 2000)).toEqual({
      eligible: false,
      reason: 'conduct_suspension_active',
      ordinaryWorkAccessUnaffected: true,
    });
    expect(ledger.checkPanelEligibility(p, T0 + 1000 + 7 * 24 * 3_600_000).eligible).toBe(true);

    // Strike 3 -> 30-day suspension + reassessment required
    const s3At = T0 + 10 * 24 * 3_600_000;
    expect(ledger.recordReliabilityEvent({ personId: p, kind: 'missed_vote_deadline', atMs: s3At }).action).toBe(
      'suspended_30d_reassessment_required',
    );
    expect(ledger.checkPanelEligibility(p, s3At + 31 * 24 * 3_600_000)).toEqual({
      eligible: false,
      reason: 'reassessment_required',
      ordinaryWorkAccessUnaffected: true,
    });
    ledger.completeReassessment(p);
    expect(ledger.checkPanelEligibility(p, s3At + 31 * 24 * 3_600_000).eligible).toBe(true);

    // Strike 4 within 90d -> removal + 90d requalification cooldown
    const s4At = s3At + 32 * 24 * 3_600_000;
    expect(ledger.recordReliabilityEvent({ personId: p, kind: 'unexcused_abandonment', atMs: s4At }).action).toBe(
      'removed_requalify_after_90d',
    );
    expect(ledger.checkPanelEligibility(p, s4At + 1000).eligible).toBe(false);
    ledger.completeReassessment(p);
    expect(ledger.checkPanelEligibility(p, s4At + ROLLING_STRIKE_WINDOW_MS).eligible).toBe(true);

    // Serious misconduct: temporary suspension -> response -> permanent exclusion + challenge
    const pBad = 'person_bribe';
    ledger.openInvestigation({
      investigationId: 'inv_1',
      personId: pBad,
      kind: 'bribery_or_collusion',
      openedAtMs: T0,
      temporarySuspend: true,
    });
    expect(ledger.checkPanelEligibility(pBad, T0 + 1).eligible).toBe(false);
    expect(ledger.submitInvestigationResponse('inv_1', 'Denied')).toBe(true);
    const concluded = ledger.concludeInvestigation({
      investigationId: 'inv_1',
      findingsSummary: 'Confirmed off-band collusion attempt',
      confirmed: true,
      atMs: T0 + 5_000,
    });
    expect(concluded.outcome).toBe('permanent_exclusion');
    expect(ledger.fileDisciplinaryChallenge('inv_1')).toBe(true);
    expect(ledger.checkPanelEligibility(pBad, T0 + 10 * ROLLING_STRIKE_WINDOW_MS)).toEqual({
      eligible: false,
      reason: 'permanently_excluded:bribery_or_collusion',
      ordinaryWorkAccessUnaffected: true,
    });
  });
});

describe('Slice 7.3, 7.4 & §7.6.4 — Reward reconciliation, thread privacy, vote proofs, review, rollout & 500 USDC worked examples', () => {
  it('§7.6.4 & O4.9 C [DESIGN PROPOSAL]: verifies all 500 USDC worked examples (mutual 75%, 3-vote 100%, 2-vote 100% + pending liability + restart, rounding dust, GTM Safe, own-funded, timeout)', () => {
    const registry = new MutableMarketPolicyRegistry();

    // Common 500 USDC external job above US 300 USDC (6x) dispute line: 500 pay + 20 fee + 15 deposit = 535 total
    const make500Snap = (
      escrowId: string,
      resolverPhase: 'launch_safe_only' | 'post_launch_panel_with_safe_fallback',
      isCofferdamFunded = false,
    ) =>
      freezeMarketQuote(registry, {
        escrowId,
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'hirer_500',
        refundToId: 'refund_500',
        workerId: 'worker_500',
        isCofferdamFunded,
        jobStartTimeMs: T0,
        resolverPhase,
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      });

    // 1. Mutual 75% -> worker 375, protocol 15, refundTo 145, resolver 0
    {
      const snap = make500Snap('esc_500_mutual_75', 'post_launch_panel_with_safe_fallback');
      expect(snap.expectedTotalFunded).toBe(535_000_000n);
      const clock = createFakeClock(T0);
      const chain = new FakeEscrowSettlementChain();
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeSimpleDirectory(),
        thread: new FakeCaseThreadSink(snap.escrowId),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'conf_500_m')).ok).toBe(true);
      expect(m.openDispute('hirer').ok).toBe(true);
      expect(m.proposeMutualSettlement('hirer', 7500).ok).toBe(true);
      const acc = m.acceptMutualSettlement('worker');
      expect(acc.ok).toBe(true);
      chain.includeTx(acc.txId!, clock.nowMs());
      expect(m.reconcileSettlement().ok).toBe(true);
      expect(m.state.finalLedger).toEqual({
        workerCredit: 375_000_000n,
        feePayeeCredit: 15_000_000n,
        refundToCredit: 145_000_000n,
        panelFeeCredit: 0n,
        safeFeeCredit: 0n,
      });
      assertConservation(snap, m.state.finalLedger!);
    }

    // 2. Full 100% worker ruling + 3 valid votes (2 early majority + 3rd seat compensation-only vote) -> 500 + 10 + 3x5
    {
      const snap = make500Snap('esc_500_panel_3votes', 'post_launch_panel_with_safe_fallback');
      const clock = createFakeClock(T0);
      const chain = new FakeEscrowSettlementChain();
      const thread = new FakeCaseThreadSink(snap.escrowId);
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeSimpleDirectory(),
        thread,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'conf_500_p3')).ok).toBe(true);
      expect(m.openDispute('worker').ok).toBe(true);
      clock.setMs(m.state.settlementDeadlineMs! + 1);
      expect(m.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(m);
      expect(m.submitEvidence({ party: 'worker', evidenceRef: 'ev_work', summary: 'Completed deliverable' }).ok).toBe(true);
      clock.setMs(m.state.rebuttalDeadlineMs! + 1);

      const s0 = m.state.panelSeats[0]!;
      const s1 = m.state.panelSeats[1]!;
      const s2 = m.state.panelSeats[2]!;
      if (s0.seatStatus !== 'active' || s1.seatStatus !== 'active' || s2.seatStatus !== 'active') {
        throw new Error('expected 3 active seats');
      }

      // O4.12 C: Fail closed on missing or invalid vote proof
      expect(m.castPanelVote({ caseViewToken: s0.caseViewToken, shareBps: 10000 })).toEqual({
        ok: false,
        reason: 'missing_or_invalid_vote_proof',
      });
      const p0 = createSimulatedVoteProof(
        snap.escrowId,
        s0.seatLabel,
        s0.caseViewToken,
        m.state.evidenceRecordRevision,
        m.state.evidenceRecordDigest,
      );
      const p1 = createSimulatedVoteProof(
        snap.escrowId,
        s1.seatLabel,
        s1.caseViewToken,
        m.state.evidenceRecordRevision,
        m.state.evidenceRecordDigest,
      );
      const p2 = createSimulatedVoteProof(
        snap.escrowId,
        s2.seatLabel,
        s2.caseViewToken,
        m.state.evidenceRecordRevision,
        m.state.evidenceRecordDigest,
      );

      expect(m.castPanelVote({ caseViewToken: s0.caseViewToken, shareBps: 10000, proof: p0 }).ok).toBe(true);
      const v2 = m.castPanelVote({ caseViewToken: s1.caseViewToken, shareBps: 10000, proof: p1 });
      expect(v2.ok).toBe(true);
      chain.includeTx(v2.txId!, clock.nowMs());
      expect(m.reconcileSettlement().ok).toBe(true);
      expect(m.state.status).toBe('resolved_panel');
      expect(m.state.resolverRewardLedger?.reservedPendingLiability).toBe(5_000_000n);

      // Narrow O4.9 C thread access: s0/s1 revoked, s2 still reads frozen pre-ruling record with outcome hidden in UI
      expect(thread.readAsSeat(s0.caseViewToken, clock.nowMs()).allowed).toBe(false);
      const s2View = thread.readAsSeat(s2.caseViewToken, clock.nowMs());
      expect(s2View.allowed).toBe(true);
      expect(s2View.outcomeHiddenInUi).toBe(true);
      expect(s2View.publicSettlementMayRevealOutcome).toBe(true);
      expect(s2View.visibleCaseMessages.some((msg) => msg.kind === 'system_closed')).toBe(false);

      // Cannot finalize rewards before 3rd seat votes or deadline expires
      expect(m.finalizePanelSeatRewards()).toEqual({ ok: false, reason: 'third_seat_vote_deadline_still_open' });

      // Seat 3 casts dissenting compensation-only vote (0%) before deadline: earns equal 5 USDC, NEVER alters 100% ruling!
      expect(m.castCompensationOnlyVote({ caseViewToken: s2.caseViewToken, shareBps: 0, proof: p2 }).ok).toBe(true);
      expect(m.state.verifiedWorkerShareBps).toBe(10000);
      expect(thread.readAsSeat(s2.caseViewToken, clock.nowMs()).allowed).toBe(false); // Immediately revoked!
      expect(m.finalizePanelSeatRewards().ok).toBe(true);
      expect(m.state.resolverRewardLedger?.paidToArbiters).toBe(15_000_000n); // 3 x 5 USDC
      expect(m.state.resolverRewardLedger?.unearnedReturnedToRefundTo).toBe(0n);
      expect(m.state.resolverRewardLedger?.dustReturnedToRefundTo).toBe(0n);
      // Idempotent repeat call
      expect(m.finalizePanelSeatRewards().ok).toBe(true);
      expect(m.state.resolverRewardLedger?.paidToArbiters).toBe(15_000_000n);
    }

    // 3. Full 100% worker ruling + only 2 valid votes (3rd seat misses deadline) -> 500 + 10 + 2x5 + 5 refund across restart
    {
      const snap = make500Snap('esc_500_panel_2votes', 'post_launch_panel_with_safe_fallback');
      const clock = createFakeClock(T0);
      const chain = new FakeEscrowSettlementChain();
      const thread = new FakeCaseThreadSink(snap.escrowId);
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeSimpleDirectory(),
        thread,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'conf_500_p2')).ok).toBe(true);
      expect(m.openDispute('worker').ok).toBe(true);
      clock.setMs(m.state.settlementDeadlineMs! + 1);
      expect(m.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(m);
      clock.setMs(m.state.rebuttalDeadlineMs! + 1);
      const s0 = m.state.panelSeats[0]!;
      const s1 = m.state.panelSeats[1]!;
      const s2 = m.state.panelSeats[2]!;
      if (s0.seatStatus !== 'active' || s1.seatStatus !== 'active' || s2.seatStatus !== 'active') {
        throw new Error('expected active seats');
      }
      expect(voteWithProof(m, s0.caseViewToken, 10000).ok).toBe(true);
      const v2 = voteWithProof(m, s1.caseViewToken, 10000);
      chain.includeTx(v2.txId!, clock.nowMs());
      expect(m.reconcileSettlement().ok).toBe(true);
      expect(m.state.resolverRewardLedger?.reservedPendingLiability).toBe(5_000_000n);

      // Restart before 3rd seat deadline expires, then advance strictly past deadline
      const restoredThread = FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState());
      const restored = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(m.state)), {
        clock,
        directory: makeSimpleDirectory(),
        thread: restoredThread,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain: FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState()),
      });
      clock.setMs(s2.voteDeadlineMs + 1);
      const lateProof = createSimulatedVoteProof(
        snap.escrowId,
        s2.seatLabel,
        s2.caseViewToken,
        restored.state.evidenceRecordRevision,
        restored.state.evidenceRecordDigest,
      );
      expect(
        restored.castCompensationOnlyVote({ caseViewToken: s2.caseViewToken, shareBps: 10000, proof: lateProof }),
      ).toEqual({
        ok: false,
        reason: 'third_seat_vote_deadline_expired',
      });
      expect(restored.finalizePanelSeatRewards().ok).toBe(true);
      expect(restored.state.resolverRewardLedger?.paidToArbiters).toBe(10_000_000n); // 2 x 5 USDC
      expect(restored.state.resolverRewardLedger?.unearnedReturnedToRefundTo).toBe(5_000_000n); // 5 USDC unearned -> refundTo
      expect(restored.state.resolverRewardLedger?.reservedPendingLiability).toBe(0n);
      // Conservative rounding dust check: 10_000_000n / 3 = 3_333_333n * 3 + 1n dust
      const dustTotal = 10_000_000n;
      const perSeat = dustTotal / 3n;
      expect(dustTotal - 3n * perSeat).toBe(1n);
    }

    // 4. GTM Safe 100% ruling -> 500 + 10 + 15 Safe (0 panel)
    {
      const snap = make500Snap('esc_500_gtm_safe', 'launch_safe_only');
      const clock = createFakeClock(T0);
      const chain = new FakeEscrowSettlementChain();
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeSimpleDirectory(),
        thread: new FakeCaseThreadSink(snap.escrowId),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'conf_500_safe')).ok).toBe(true);
      expect(m.openDispute('hirer').ok).toBe(true);
      clock.setMs(m.state.settlementDeadlineMs! + 1);
      expect(m.beginAdjudication().ok).toBe(true);
      clock.setMs(m.state.rebuttalDeadlineMs! + 1);
      expect(m.approveSafeRuling({ signerId: 'safe-signer-1', role: 'safe_signer', workerShareBps: 10000 }).ok).toBe(true);
      const s2 = m.approveSafeRuling({ signerId: 'safe-signer-2', role: 'safe_signer', workerShareBps: 10000 });
      chain.includeTx(s2.txId!, clock.nowMs());
      expect(m.reconcileSettlement().ok).toBe(true);
      expect(m.state.finalLedger).toEqual({
        workerCredit: 500_000_000n,
        feePayeeCredit: 20_000_000n,
        refundToCredit: 0n,
        panelFeeCredit: 0n,
        safeFeeCredit: 15_000_000n,
      });
      expect(m.state.resolverRewardLedger).toBeNull();
    }

    // 5. Own-funded 500 USDC Cofferdam Inc. job -> 500 total, 0 fee, 0 deposit, guaranteed payout
    {
      const snap = make500Snap('esc_500_own', 'launch_safe_only', true);
      expect(snap.expectedTotalFunded).toBe(500_000_000n);
      expect(snap.protocolFeeFunded).toBe(0n);
      expect(snap.disputeDepositFunded).toBe(0n);
    }

    // 6. Worker-protective timeout -> 500 worker, 20 fee, 15 deposit returned to refundTo, 0 resolver
    {
      const snap = make500Snap('esc_500_timeout', 'post_launch_panel_with_safe_fallback');
      const clock = createFakeClock(T0);
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeSimpleDirectory(),
        thread: new FakeCaseThreadSink(snap.escrowId),
        authorizedSafeSigners: SAFE_SIGNERS,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'conf_500_to')).ok).toBe(true);
      expect(m.openDispute('hirer').ok).toBe(true);
      clock.setMs(m.state.disputeDeadlineMs! + 1);
      expect(m.permissionlessClaimAfterDisputeTimeout().ok).toBe(true);
      expect(m.state.finalLedger).toEqual({
        workerCredit: 500_000_000n,
        feePayeeCredit: 20_000_000n,
        refundToCredit: 15_000_000n,
        panelFeeCredit: 0n,
        safeFeeCredit: 0n,
      });
    }
  });

  it('O4.11 C1, O4.4 C & O4.13 C: enforces separate encrypted thread, auth labels, translation challenge, 30d retention & exceptional review holds', () => {
    const registry = new MutableMarketPolicyRegistry();
    const snap = freezeMarketQuote(registry, {
      escrowId: 'esc_o411_review',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'hirer_1',
      workerId: 'worker_1',
      jobStartTimeMs: T0,
      resolverPhase: 'launch_safe_only',
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    const clock = createFakeClock(T0);
    const chain = new FakeEscrowSettlementChain();
    const thread = new FakeCaseThreadSink(snap.escrowId);
    expect(thread.arbitrationThreadId).not.toBe(thread.jobThreadId);
    thread.addPreDisputePrivateMessage({ id: 'priv_1', sender: 'hirer', body: 'Private chat', atMs: T0 - 10 });

    const m = new ArbitrationPilotMachine(createPilotCase(snap), {
      clock,
      directory: makeSimpleDirectory(),
      thread,
      authorizedSafeSigners: SAFE_SIGNERS,
      chain,
    });
    expect(m.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'conf_o411')).ok).toBe(true);
    expect(m.openDispute('hirer').ok).toBe(true);
    clock.setMs(m.state.settlementDeadlineMs! + 1);
    expect(m.beginAdjudication().ok).toBe(true);

    // Unconfirmed evidence rejected; translation without originalRef rejected
    expect(
      m.submitEvidence({
        party: 'hirer',
        evidenceRef: 'ev_unconfirmed',
        summary: 'Raw unpreviewed dump',
        previewedAndConfirmed: false,
      }),
    ).toEqual({ ok: false, reason: 'evidence_not_previewed_and_confirmed' });
    expect(
      m.submitEvidence({
        party: 'worker',
        evidenceRef: 'ev_tr_bad',
        summary: 'Translated invoice',
        translatedFromLanguage: 'pt',
      }),
    ).toEqual({ ok: false, reason: 'translation_requires_original_ref' });

    // Valid translated excerpt with authLabel + translation challenge
    expect(
      m.submitEvidence({
        party: 'worker',
        evidenceRef: 'ev_tr_ok',
        summary: 'Translated invoice excerpt',
        authLabel: 'corroborated_excerpt',
        translatedFromLanguage: 'pt',
        originalRef: 'orig_pt_1',
      }).ok,
    ).toBe(true);
    const evMsg = thread.getAllCaseMessages().find((msg) => msg.evidenceRef === 'ev_tr_ok')!;
    expect(evMsg.authLabel).toBe('corroborated_excerpt');
    expect(evMsg.forwardingProvesAuthenticity).toBe(false);
    expect(
      thread.challengeTranslation({
        evidenceRef: 'ev_tr_ok',
        party: 'hirer',
        reason: 'Material numeric mismatch',
        atMs: clock.nowMs(),
      }).ok,
    ).toBe(true);

    // Settle via Safe, then test O4.13 C exceptional review & 30d retention hold
    clock.setMs(m.state.rebuttalDeadlineMs! + 1);
    expect(m.approveSafeRuling({ signerId: 'safe-signer-1', role: 'safe_signer', workerShareBps: 5000 }).ok).toBe(true);
    const s2 = m.approveSafeRuling({ signerId: 'safe-signer-2', role: 'safe_signer', workerShareBps: 5000 });
    chain.includeTx(s2.txId!, clock.nowMs());
    expect(m.reconcileSettlement().ok).toBe(true);
    const settledAt = m.state.verifiedIncludedAtMs!;

    // Ordinary disagreement & founder self-review rejected
    expect(
      m.fileExceptionalReview({
        complaintId: 'cmp_bad_1',
        filer: 'hirer',
        ground: 'ordinary_disagreement',
        summary: 'I dislike the 50/50 split',
        independentReviewerId: 'indep_rev_1',
      }),
    ).toEqual({ ok: false, reason: 'ordinary_disagreement_not_qualifying' });
    expect(
      m.fileExceptionalReview({
        complaintId: 'cmp_bad_2',
        filer: 'hirer',
        ground: 'concealed_conflict',
        summary: 'Undisclosed conflict',
        independentReviewerId: 'founder',
      }),
    ).toEqual({ ok: false, reason: 'independent_reviewer_required' });

    // Valid complaint at exact 30d boundary places hold blocking purge; never auto-reverses settlement
    clock.setMs(settledAt + CASE_RETENTION_MS);
    expect(
      m.fileExceptionalReview({
        complaintId: 'cmp_valid',
        filer: 'worker',
        ground: 'concealed_conflict',
        summary: 'Material undisclosed relationship',
        independentReviewerId: 'indep_ombuds_1',
      }).ok,
    ).toBe(true);
    expect(m.state.exceptionalReviews[0]!.autoReversed).toBe(false);
    expect(m.state.exceptionalReviews[0]!.ackDeadlineMs).toBe(clock.nowMs() + 48 * 3_600_000);
    expect(m.state.exceptionalReviews[0]!.targetResolutionMs).toBe(clock.nowMs() + 14 * 24 * 3_600_000);

    // 30d + 1ms: late complaint rejected; hold blocks purge until released
    clock.setMs(settledAt + CASE_RETENTION_MS + 1);
    expect(
      m.fileExceptionalReview({
        complaintId: 'cmp_late',
        filer: 'hirer',
        ground: 'execution_error',
        summary: 'Late',
        independentReviewerId: 'indep_ombuds_1',
      }),
    ).toEqual({ ok: false, reason: 'exceptional_review_window_expired' });
    expect(thread.purgeIfRetentionExpired(clock.nowMs())).toEqual({
      purged: false,
      held: true,
      copiesNotGuaranteedErased: true,
    });
    thread.releaseRetentionHold('cmp_valid');
    expect(thread.purgeIfRetentionExpired(clock.nowMs())).toEqual({
      purged: true,
      held: false,
      copiesNotGuaranteedErased: true,
    });
  });

  it('O4.14-A C1 & GTM Cofferdam OS Blueprint: enforces all 11 Stage 3 gates, Stage 4/5 progressive rollout & suspension, read-only OS queue, independent escalations, and conflicted-founder abstention', () => {
    const passingInput = {
      country: 'US' as const,
      language: 'en' as const,
      qualifiedEnrolledArbiters: 100,
      minEligiblePerInitialDraw: 12,
      completedSyntheticCases: 100,
      formedWithin2hCount: 95,
      totalFormationAttempts: 100,
      timelyRulingsCount: 98,
      totalRulingAttempts: 100,
      accurateSettlementsCount: 100,
      totalSettledCases: 100,
      unresolvedCriticalDefects: 0,
      sustainedReadinessDays: 30,
      independentTechnicalReviewPassed: true,
      marketLegalPrivacyReviewPassed: true,
      explicitFounderActivation: true,
    };

    const okVerdict = evaluateStage3Readiness(passingInput);
    expect(okVerdict.ready).toBe(true);
    expect(okVerdict.failedGates).toEqual([]);

    // Failure-inclusive denominator check: 94/100 formation fails < 95%
    const failFormation = evaluateStage3Readiness({ ...passingInput, formedWithin2hCount: 94 });
    expect(failFormation.ready).toBe(false);
    expect(failFormation.failedGates).toContain('formation_within_2h_below_95pct');

    // Stage 4 progressive 10 -> 25 -> 50 -> 100% & Stage 5 suspension of new adoption only
    const ctrl = new ProgressiveRolloutController();
    expect(ctrl.activateStage4(failFormation).ok).toBe(false);
    expect(ctrl.activateStage4(okVerdict).ok).toBe(true);
    expect(ctrl.getCurrentExposurePercent()).toBe(10);
    expect(ctrl.assignNewEscrowPhase('esc_s4_1', 5, true)).toBe('post_launch_panel_with_safe_fallback');
    expect(ctrl.assignNewEscrowPhase('esc_s4_2', 5, false)).toBe('launch_safe_only'); // Requires prior disclosure
    expect(ctrl.advanceExposure().exposurePercent).toBe(25);
    expect(ctrl.advanceExposure().exposurePercent).toBe(50);
    expect(ctrl.advanceExposure().exposurePercent).toBe(100);
    ctrl.suspendNewAdoption();
    expect(ctrl.assignNewEscrowPhase('esc_s5_new', 0, true)).toBe('launch_safe_only');
    // Already-funded escrow retains its immutable panel phase!
    expect(ctrl.getFundedEscrowPhase('esc_s4_1')).toBe('post_launch_panel_with_safe_fallback');

    // GTM OS Blueprint read-only projection & independent 24h / 6h / 1h escalations
    const registry = new MutableMarketPolicyRegistry();
    const snap = freezeMarketQuote(registry, {
      escrowId: 'esc_gtm_ops',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'hirer_secret_id',
      workerId: 'worker_secret_id',
      jobStartTimeMs: T0,
      resolverPhase: 'launch_safe_only',
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    const state = createPilotCase(snap);
    state.disputeDeadlineMs = T0 + 168 * 3_600_000;
    const item = projectReadOnlyOsQueueItem(state, state.disputeDeadlineMs - 6 * 3_600_000);
    expect(item.readOnlyProjection).toBe(true);
    expect(item.containsEvidenceOrPii).toBe(false);
    expect(item.escalationTier).toBe('t_minus_6h');
    expect(JSON.stringify(item)).not.toContain('hirer_secret_id');
    expect(JSON.stringify(item)).not.toContain('worker_secret_id');
    expect(computeIndependentEscalationTier(state.disputeDeadlineMs - 24 * 3_600_000, state.disputeDeadlineMs)).toBe(
      't_minus_24h',
    );
    expect(computeIndependentEscalationTier(state.disputeDeadlineMs - 3_600_000, state.disputeDeadlineMs)).toBe(
      't_minus_1h',
    );

    // GTM Safe signing ceremony: two simulated signers OK even when OS is unavailable; plane/bot/blueprint & conflicted founder blocked
    expect(
      verifyGtmSafeSigningCeremony({
        devices: ['synthetic_signer_a', 'synthetic_signer_b'],
        founderConflicted: false,
        osAvailable: false,
      }).ok,
    ).toBe(true);
    expect(
      verifyGtmSafeSigningCeremony({
        devices: ['synthetic_signer_a', 'os_blueprint'],
        founderConflicted: false,
        osAvailable: true,
      }),
    ).toEqual({ ok: false, reason: 'forbidden_signer_device:os_blueprint', timeoutPreserved: true });
    expect(
      verifyGtmSafeSigningCeremony({
        devices: ['synthetic_signer_a', 'synthetic_signer_c'],
        founderConflicted: true,
        osAvailable: true,
      }),
    ).toEqual({
      ok: false,
      reason: 'conflicted_founder_must_abstain_preserve_timeout',
      timeoutPreserved: true,
    });
  });
});
