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

import { FakeCaseThreadSink } from './caseThreadSink.ts';
import { CLOSEOUT_WINDOW_SENTINEL } from './interfaceFixtures.ts';
import {
  HiringEntityWaiverTracker,
  MutableMarketPolicyRegistry,
  PILOT_DURATIONS_MS,
  SafePolicyApprovalRegistry,
  checkMinimumFeeCompatibility,
  freezeMarketQuote,
  isAllowedWorkerShareBps,
  validateQuoteLifetime,
  validateRecurringEscrowBounds,
} from './marketQuote.ts';
import {
  OfferLifecycleSimulator,
  RecurringEscrowSimulator,
  ZERO_BYTES32,
  computePhaseConfirmationDigest,
  verifyPublicOneOffSchedulingFields,
  verifyWorkerDeviceAction,
} from './recurringLifecycle.ts';
import { FakeEscrowSettlementChain } from './settlementChain.ts';
import {
  ArbitrationPilotMachine,
  assertConservation,
  createPilotCase,
  deserializePilotCase,
  serializePilotCase,
} from './stateMachine.ts';
import {
  CONSUMER_ONE_OFF_IMMUTABLE_BOUNDS,
  createFakeClock,
  type ArbiterCandidate,
  type CandidateDirectory,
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
  return { lookup: () => ({ ok: true, candidates }) };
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
      expectedTotal: 525_000_000n,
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
      expectedTotal: 525_000_000n,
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
    expect(simExp.reclaimedAmount).toBe(525_000_000n);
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
      closeout: 400_000_000n,
      releaseDelayMs: 5_000,
      contestWindowMs: 3_000, // Custom contest window (no invented 24h constant)
      disputeWindowMs: 7 * 24 * 3_600_000,
    });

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
  });

  it('O1 C, O3 B, O4.14-B C & O4.14-C C: enforces unified 2% fee, single 30-day entity waiver, own-job exclusion, immutable bounds, quote lifetime, and Safe policy approval/retirement', () => {
    const registry = new MutableMarketPolicyRegistry();
    const waivers = new HiringEntityWaiverTracker();

    // 1. Unified 2% fee on direct, matched, and repeat; single 30-day waiver per entity (never removes 3% deposit)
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

    // Same entity, different account, 30d + 1ms later -> waiver expired, pays 2%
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
    expect(afterWaiver.protocolFeeBps).toBe(200);
    expect(afterWaiver.protocolFeeFunded).toBe(10_000_000n);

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
    expect(ownMachine.witnessCheckIn('0xown_in').ok).toBe(true);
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
    expect(funded.protocolFeeBps).toBe(200);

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
    expect(machine.witnessCheckIn('0xin').ok).toBe(true);
    expect(machine.openDispute('hirer').ok).toBe(true);

    expect(machine.state.settlementDeadlineMs).toBe(T0 + 48 * 3_600_000);
    expect(machine.state.agreementExecutionDeadlineMs).toBe(T0 + 50 * 3_600_000);
    expect(machine.state.evidenceDeadlineMs).toBe(T0 + 96 * 3_600_000);
    expect(machine.state.rebuttalDeadlineMs).toBe(T0 + 120 * 3_600_000);
    expect(machine.state.disputeDeadlineMs).toBe(T0 + 168 * 3_600_000);

    clock.setMs(machine.state.settlementDeadlineMs! + 1);
    expect(machine.beginAdjudication().ok).toBe(true);
    const seat0 = machine.state.panelSeats[0]!;
    if (seat0.seatStatus !== 'active') throw new Error('expected active seat');

    // Voting blocked before rebuttal closure without dual waiver
    expect(machine.castPanelVote({ caseViewToken: seat0.caseViewToken, shareBps: 5000 })).toEqual({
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
    expect(machine.castPanelVote({ caseViewToken: seat0.caseViewToken, shareBps: 5000 })).toEqual({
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
      expect(machine.witnessCheckIn('0xin').ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);

      clock.setMs(machine.state.settlementDeadlineMs! - 1_000);
      expect(
        machine.registerMutualAgreement({
          escrowId: snap.escrowId,
          chainId: 8453,
          disputeId: 'disp_1',
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          funderSig: '0xsig_f_1',
          workerSig: '0xsig_w_1',
        }).ok,
      ).toBe(true);

      // Stale/equal nonce rejected; higher nonce at exact T+48h supersedes
      expect(
        machine.registerMutualAgreement({
          escrowId: snap.escrowId,
          chainId: 8453,
          disputeId: 'disp_1',
          workerShareBps: 2500,
          agreementNonce: 1,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          funderSig: '0xsig_f_dup',
          workerSig: '0xsig_w_dup',
        }),
      ).toEqual({ ok: false, reason: 'stale_agreement_nonce' });

      clock.setMs(machine.state.settlementDeadlineMs!); // exact T+48h inclusive
      expect(
        machine.registerMutualAgreement({
          escrowId: snap.escrowId,
          chainId: 8453,
          disputeId: 'disp_1',
          workerShareBps: 7500,
          agreementNonce: 2,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          funderSig: '0xsig_f_2',
          workerSig: '0xsig_w_2',
        }).ok,
      ).toBe(true);

      // T+48h + 1ms: late registration rejected; panel may seat, but pending agreement blocks voting even with dual waiver
      clock.setMs(machine.state.settlementDeadlineMs! + 1);
      expect(
        machine.registerMutualAgreement({
          escrowId: snap.escrowId,
          chainId: 8453,
          disputeId: 'disp_1',
          workerShareBps: 10000,
          agreementNonce: 3,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          funderSig: '0xsig_f_3',
          workerSig: '0xsig_w_3',
        }),
      ).toEqual({ ok: false, reason: 'agreement_registration_cutoff_passed' });

      expect(machine.beginAdjudication().ok).toBe(true);
      const rev = machine.state.evidenceRecordRevision;
      expect(machine.authorizeEarlyCompletion('hirer', rev).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', rev).ok).toBe(true);
      const seat0 = machine.state.panelSeats[0]!;
      if (seat0.seatStatus !== 'active') throw new Error('expected active seat');
      expect(machine.castPanelVote({ caseViewToken: seat0.caseViewToken, shareBps: 2500 })).toEqual({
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
        feePayeeCredit: 7_500_000n,
        refundToCredit: 142_500_000n,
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
      expect(machine.witnessCheckIn('0xin').ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(machine.state.settlementDeadlineMs!);
      expect(
        machine.registerMutualAgreement({
          escrowId: snap.escrowId,
          chainId: 8453,
          disputeId: 'disp_2',
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          funderSig: '0xf',
          workerSig: '0xw',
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
