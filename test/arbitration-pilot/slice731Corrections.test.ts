// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Slice 7.3.1 bounded arbitration correction regressions (5 Important findings + extended event-order matrix):
//   1. Separate lawful evidence intake from reviewer visibility during uncertain settlement
//   2. Recheck finality at the delivery boundary (after external callbacks/lookups)
//   3. Make timely responses durable through outages & transactional queue drain
//   4. Independently verify expiry chronology & lawful invitation duration
//   5. Keep overlapping replacement retries independent via per-slot vacancy generations
//
// Self-contained, synthetic, offline. Zero private workspace imports. VERDICT: BLOCK DEPLOY.

import { describe, expect, it } from 'vitest';

import { FakeCaseThreadSink } from './caseThreadSink.ts';
import { ArbiterConductLedger } from './conductLedger.ts';
import { MutableMarketPolicyRegistry, freezeMarketQuote } from './marketQuote.ts';
import {
  ActiveCaseCapacityTracker,
  PANEL_TIMING_MS,
  createSeededSimulationRng,
  verifyShortageRecord,
} from './panelSelector.ts';
import { buildValidPhaseConfirmation } from './recurringLifecycle.ts';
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
  createFakeClock,
  type ArbiterCandidate,
  type CandidateDirectory,
  type FakeClock,
  type ShortageRecord,
  type WorkerShareBps,
} from './types.ts';

const SAFE_SIGNERS = ['safe-signer-1', 'safe-signer-2', 'safe-signer-3'] as const;
const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

function advanceClockMonotonic(clock: FakeClock, targetMs: number): void {
  expect(targetMs).toBeGreaterThanOrEqual(clock.nowMs());
  clock.advanceMs(targetMs - clock.nowMs());
}

function makeCandidate(id: string, overrides?: Partial<ArbiterCandidate>): ArbiterCandidate {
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
    availableUntilMs: T0 + PANEL_TIMING_MS.MAX_AVAILABILITY_MS,
    activeCaseCount: 0,
    country: 'US',
    countryVerified: true,
    verifiedLanguages: ['en'],
    coarseAreaRings: ['muni:austin', 'metro:austin', 'state:TX', 'country:US'],
    distanceKm: 10,
    priorCounterpartyIds: [],
    blockedPartyIds: [],
    privateHandle: `@h_${id}`,
    privateInboxId: `inbox_${id}`,
    privateAddress: `0x${id.replace(/[^a-f0-9]/gi, '').padEnd(40, 'e').slice(0, 40)}`,
    ...overrides,
  };
}

function make12UsDirectory(count = 12): CandidateDirectory {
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
              availableUntilMs: q.nowMs! + PANEL_TIMING_MS.MAX_AVAILABILITY_MS - 1_000,
            })),
    }),
  };
}

function makeFixture(
  escrowId: string,
  options?: {
    readonly resolverPhase?: 'launch_safe_only' | 'post_launch_panel_with_safe_fallback';
    readonly directory?: CandidateDirectory;
    readonly notificationFailure?: () => boolean;
    readonly randomnessUnavailable?: () => boolean;
    readonly rngSeed?: number;
  },
) {
  const registry = new MutableMarketPolicyRegistry();
  const snap = freezeMarketQuote(registry, {
    escrowId,
    marketCountry: 'US',
    payAmount: 500_000_000n,
    funderId: 'hirer_1',
    refundToId: 'refund_1',
    workerId: 'worker_1',
    jobStartTimeMs: T0,
    resolverPhase: options?.resolverPhase ?? 'post_launch_panel_with_safe_fallback',
    workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
  });
  expect(snap.expectedTotalFunded).toBe(535_000_000n);
  const clock = createFakeClock(T0);
  const chain = new FakeEscrowSettlementChain();
  const thread = new FakeCaseThreadSink(escrowId);
  const directory = options?.directory ?? make12UsDirectory(12);
  const capacityTracker = new ActiveCaseCapacityTracker();
  const conductLedger = new ArbiterConductLedger();
  const rngSeed = options?.rngSeed ?? 731;
  const machine = new ArbitrationPilotMachine(createPilotCase(snap), {
    clock,
    directory,
    thread,
    authorizedSafeSigners: SAFE_SIGNERS,
    chain,
    capacityTracker,
    conductLedger,
    rng: createSeededSimulationRng(rngSeed),
    ...(options?.notificationFailure ? { notificationFailure: options.notificationFailure } : {}),
    ...(options?.randomnessUnavailable ? { randomnessUnavailable: options.randomnessUnavailable } : {}),
  });
  return { snap, clock, chain, thread, directory, capacityTracker, conductLedger, machine, rngSeed };
}

function restartFixture(
  fx: ReturnType<typeof makeFixture>,
  overrides?: {
    readonly directory?: CandidateDirectory;
    readonly notificationFailure?: () => boolean;
    readonly randomnessUnavailable?: () => boolean;
  },
) {
  const restoredThread = FakeCaseThreadSink.restoreThreadState(fx.thread.serializeThreadState());
  const restoredMachine = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(fx.machine.state)), {
    clock: fx.clock,
    directory: overrides?.directory ?? fx.directory,
    thread: restoredThread,
    authorizedSafeSigners: SAFE_SIGNERS,
    chain: fx.chain,
    capacityTracker: fx.capacityTracker,
    conductLedger: fx.conductLedger,
    rng: createSeededSimulationRng(fx.rngSeed),
    ...(overrides?.notificationFailure ? { notificationFailure: overrides.notificationFailure } : {}),
    ...(overrides?.randomnessUnavailable ? { randomnessUnavailable: overrides.randomnessUnavailable } : {}),
  });
  return { restoredMachine, restoredThread };
}

function buildAgreementAuth(
  machine: ArbitrationPilotMachine,
  workerShareBps: WorkerShareBps,
  agreementNonce: number,
  validUntilMs: number,
) {
  const s = machine.state.snapshot;
  const disputeId = machine.state.disputeId!;
  const hirerAuth = createSimulatedAgreementAuth({
    party: 'hirer',
    signerId: s.funderId,
    escrowId: s.escrowId,
    chainId: machine.state.disputeChainId,
    disputeId,
    workerShareBps,
    agreementNonce,
    validUntilMs,
  });
  const workerAuth = createSimulatedAgreementAuth({
    party: 'worker',
    signerId: s.workerId,
    escrowId: s.escrowId,
    chainId: machine.state.disputeChainId,
    disputeId,
    workerShareBps,
    agreementNonce,
    validUntilMs,
  });
  return { escrowId: s.escrowId, chainId: machine.state.disputeChainId, disputeId, validUntilMs, hirerAuth, workerAuth };
}

function startDisputeAt49h(
  escrowId: string,
  options?: {
    readonly registerAgreement?: boolean;
    readonly resolverPhase?: 'launch_safe_only' | 'post_launch_panel_with_safe_fallback';
    readonly directory?: CandidateDirectory;
    readonly notificationFailure?: () => boolean;
    readonly randomnessUnavailable?: () => boolean;
    readonly rngSeed?: number;
  },
) {
  const fx = makeFixture(escrowId, options);
  expect(fx.machine.witnessCheckIn(buildValidPhaseConfirmation(fx.snap, 'check_in', `in_${escrowId}`)).ok).toBe(true);
  expect(fx.machine.openDispute('hirer').ok).toBe(true);
  const T = fx.clock.nowMs();
  if (options?.registerAgreement) {
    advanceClockMonotonic(fx.clock, T + 47 * HOUR_MS);
    const auth = buildAgreementAuth(fx.machine, 7500, 1, fx.machine.state.agreementExecutionDeadlineMs!);
    expect(
      fx.machine.registerMutualAgreement({
        ...auth,
        workerShareBps: 7500,
        agreementNonce: 1,
        funderId: fx.snap.funderId,
        workerId: fx.snap.workerId,
      }).ok,
    ).toBe(true);
  }
  advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
  expect(fx.machine.beginAdjudication().ok).toBe(true);
  return { ...fx, T, invites: [...fx.machine.state.activeInvitations] };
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

function assertSlice731Invariants(
  machine: ArbitrationPilotMachine,
  thread: FakeCaseThreadSink,
  capacityTracker: ActiveCaseCapacityTracker,
): void {
  const st = machine.state;
  const isTerminal =
    st.status === 'settled_by_agreement' ||
    st.status === 'resolved_panel' ||
    st.status === 'resolved_safe' ||
    st.status === 'timed_out_worker_paid';

  if (isTerminal) {
    expect(st.activeInvitations).toHaveLength(0);
    expect(st.reserveQueue).toHaveLength(0);
    expect(st.withheldPartySubmissions).toHaveLength(0);
    expect(st.pendingRecordedResponses).toHaveLength(0);
    expect(st.finalLedger).not.toBeNull();
    assertConservation(st.snapshot, st.finalLedger!);
    expect(thread.getActiveSeatCount()).toBe(0);
    expect(thread.getEffectHistory().filter((e) => e.kind === 'case_closed').length).toBeLessThanOrEqual(1);
  }

  let prevOrder = 0;
  for (const h of st.invitationHistory) {
    expect(h.escrowId).toBe(st.snapshot.escrowId);
    expect(h.attemptOrder).toBeGreaterThan(prevOrder);
    prevOrder = h.attemptOrder!;
  }

  const disabledEvents = capacityTracker.getEffectHistory().filter((e) => e.kind === 'availability_disabled');
  const uniqueKeys = new Set(disabledEvents.map((e) => `${e.personId}:${e.inviteKey ?? ''}`));
  expect(uniqueKeys.size).toBe(disabledEvents.length);
}

describe('Slice 7.3.1 — Bounded arbitration corrections', () => {
  // ── Finding 1 ─────────────────────────────────────────────────────────────
  describe('Finding 1 — Separate lawful evidence intake from reviewer visibility', () => {
    it.each([true, false])(
      'withholds lawful party evidence from existing seat tokens & Safe review during RPC loss (priorWatchTick=%s) and never publishes on verified winner',
      (priorWatchTick) => {
        const fx = startDisputeAt49h(`esc_731_f1_winner_${String(priorWatchTick)}`, { registerAgreement: true });
        for (const inv of fx.invites) {
          expect(fx.machine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true }).ok).toBe(true);
        }
        const token = fx.machine.state.panelSeats[0]!.caseViewToken!;
        const exec = fx.machine.executeRegisteredMutualAgreement();
        expect(exec.ok).toBe(true);
        expect(fx.chain.includeTx(exec.txId!, fx.clock.nowMs()).status).toBe('included_success');

        // Drop RPC — test BOTH with a prior tickMinuteWatch() AND with submitEvidence as the FIRST op observing uncertainty!
        fx.chain.setRpcAvailable(false);
        if (priorWatchTick) {
          expect(fx.machine.tickMinuteWatch().ok).toBe(false);
        }
        const beforeSeatMsgs = fx.thread.readAsSeat(token, fx.clock.nowMs()).visibleCaseMessages;
        const beforeSafeMsgs = fx.thread.readAsSafeReviewer().visibleCaseMessages;

        const intake = fx.machine.submitEvidence({
          party: 'worker',
          evidenceRef: 'ev_731_f1_offline',
          summary: 'Lawful worker submission while RPC disconnected',
        });
        expect(intake.ok).toBe(true);
        expect(intake.reason).toBe('accepted_pending_settlement_reconciliation');

        // Zero disclosure to existing seat tokens, Safe reviewers, or thread caseMessages!
        expect(fx.thread.readAsSeat(token, fx.clock.nowMs()).visibleCaseMessages).toEqual(beforeSeatMsgs);
        expect(fx.thread.readAsSafeReviewer().visibleCaseMessages).toEqual(beforeSafeMsgs);
        expect(fx.thread.getAllCaseMessages().some((m) => m.evidenceRef === 'ev_731_f1_offline')).toBe(false);
        expect(fx.thread.isReviewerVisibilityFrozen()).toBe(true);
        expect(fx.machine.state.withheldPartySubmissions).toHaveLength(1);
        expect(fx.thread.getEffectHistory().some((e) => e.kind === 'evidence_intake_withheld')).toBe(true);

        // Restart during RPC outage preserves freeze and withheld queue
        const { restoredMachine, restoredThread } = restartFixture(fx);
        expect(restoredThread.readAsSeat(token, fx.clock.nowMs()).visibleCaseMessages).toEqual(beforeSeatMsgs);
        expect(restoredMachine.state.withheldPartySubmissions).toHaveLength(1);

        // Restore RPC -> verified agreement winner closes access and NEVER publishes withheld evidence!
        fx.chain.setRpcAvailable(true);
        advanceClockMonotonic(fx.clock, fx.T + 49 * HOUR_MS + 5 * MIN_MS);
        expect(restoredMachine.reconcileSettlement().ok).toBe(true);
        expect(restoredMachine.state.status).toBe('settled_by_agreement');
        expect(restoredMachine.state.withheldPartySubmissions).toHaveLength(0);
        expect(restoredThread.getAllCaseMessages().some((m) => m.evidenceRef === 'ev_731_f1_offline')).toBe(false);
        expect(restoredThread.readAsSeat(token, fx.clock.nowMs()).allowed).toBe(false);
        expect(restoredThread.getRetentionExpiresAtMs()).not.toBeNull();
        assertSlice731Invariants(restoredMachine, restoredThread, fx.capacityTracker);
      },
    );

    it('applies withheld evidence exactly once in trusted order on verified unresolved recovery, invalidating waivers & provisional votes before adjudication can race', () => {
      const fx = startDisputeAt49h('esc_731_f1_unresolved');
      for (const inv of fx.invites) {
        expect(fx.machine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true }).ok).toBe(true);
      }
      // Establish early waivers & a provisional vote on revision 0 at T+51h
      advanceClockMonotonic(fx.clock, fx.T + 51 * HOUR_MS);
      expect(fx.machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(true);
      expect(fx.machine.authorizeEarlyCompletion('worker', 0).ok).toBe(true);
      const seat0 = fx.machine.state.panelSeats[0]!;
      const seat1 = fx.machine.state.panelSeats[1]!;
      if (seat0.seatStatus !== 'active' || seat1.seatStatus !== 'active') throw new Error('expected active');
      expect(voteWithProof(fx.machine, seat0.caseViewToken, 10000).ok).toBe(true);
      expect(fx.machine.state.evidenceRecordRevision).toBe(0);

      // Lose RPC at T+52h; both parties submit lawful evidence while disconnected (zero disclosure!)
      fx.chain.setRpcAvailable(false);
      advanceClockMonotonic(fx.clock, fx.T + 52 * HOUR_MS);
      expect(
        fx.machine.submitEvidence({ party: 'worker', evidenceRef: 'ev_731_ord_1', summary: 'First withheld exhibit' }).ok,
      ).toBe(true);
      advanceClockMonotonic(fx.clock, fx.T + 52 * HOUR_MS + MIN_MS);
      expect(
        fx.machine.submitEvidence({ party: 'hirer', evidenceRef: 'ev_731_ord_2', summary: 'Second withheld exhibit' }).ok,
      ).toBe(true);
      // Malformed / identifying evidence is STILL rejected synchronously even while offline!
      expect(
        fx.machine.submitEvidence({ party: 'hirer', evidenceRef: 'bad_ref', summary: 'Invalid ref' }),
      ).toEqual({ ok: false, reason: 'invalid_mock_evidence_ref' });
      expect(fx.thread.readAsSeat(seat0.caseViewToken, fx.clock.nowMs()).visibleCaseMessages).toHaveLength(1);

      // Restart & restore RPC -> seat1 tries to vote on stale revision 0 BEFORE explicit reconcile!
      // Adjudication MUST flush withheld evidence FIRST, advancing to revision 2, voiding seat0's vote & waivers!
      const { restoredMachine, restoredThread } = restartFixture(fx);
      fx.chain.setRpcAvailable(true);
      advanceClockMonotonic(fx.clock, fx.T + 53 * HOUR_MS);
      const staleProofRev0 = createSimulatedVoteProof(
        fx.snap.escrowId,
        seat1.seatLabel,
        seat1.caseViewToken,
        0,
        fx.machine.state.evidenceRecordDigest,
      );
      const raceVote = restoredMachine.castPanelVote({
        caseViewToken: seat1.caseViewToken,
        shareBps: 10000,
        proof: staleProofRev0,
      });
      expect(raceVote.ok).toBe(false);
      expect(restoredMachine.state.evidenceRecordRevision).toBe(2);
      expect(restoredMachine.state.withheldPartySubmissions).toHaveLength(0);
      expect(restoredMachine.state.panelSeats[0]?.voteBps).toBeNull();
      expect(restoredMachine.hasValidDualEarlyCompletionWaiver()).toBe(false);

      // Visible messages contain both exhibits in exact trusted order, and repeated recovery is idempotent!
      const visible = restoredThread.readAsSeat(seat0.caseViewToken, fx.clock.nowMs()).visibleCaseMessages;
      const refs = visible.filter((m) => m.kind === 'evidence_entry').map((m) => m.evidenceRef);
      expect(refs).toEqual(['ev_731_ord_1', 'ev_731_ord_2']);
      expect(restoredMachine.reconcileSettlement().ok).toBe(true);
      expect(
        restoredThread.getAllCaseMessages().filter((m) => m.kind === 'evidence_entry').map((m) => m.evidenceRef),
      ).toEqual(['ev_731_ord_1', 'ev_731_ord_2']);
      assertSlice731Invariants(restoredMachine, restoredThread, fx.capacityTracker);
    });
  });

  // ── Finding 2 ─────────────────────────────────────────────────────────────
  describe('Finding 2 — Recheck finality at the delivery boundary', () => {
    it('aborts reserve delivery on settlement inside notificationFailure callback, preserves reserve order on RPC loss, and delivers on verified unresolved control', () => {
      // Subcase A: Winning tx included inside notificationFailure callback -> reconcile once, zero reserve delivered!
      let flip = false;
      let pendingTxId = '';
      let sharedChain: FakeEscrowSettlementChain | null = null;
      let sharedClock: FakeClock | null = null;
      const fxWin = startDisputeAt49h('esc_731_f2_win', {
        registerAgreement: true,
        notificationFailure: () => {
          if (flip && sharedChain && sharedClock && pendingTxId) {
            expect(sharedChain.includeTx(pendingTxId, sharedClock.nowMs()).status).toBe('included_success');
          }
          return false;
        },
      });
      sharedChain = fxWin.chain;
      sharedClock = fxWin.clock;
      const exec = fxWin.machine.executeRegisteredMutualAgreement();
      expect(exec.ok).toBe(true);
      pendingTxId = exec.txId!;
      flip = true;

      const winRes = fxWin.machine.declinePanelInvitation(fxWin.invites[0]!.candidateId);
      expect(winRes.ok).toBe(false);
      expect(winRes.reason).toBe('case_already_closed');
      expect(fxWin.machine.state.status).toBe('settled_by_agreement');
      expect(fxWin.machine.state.invitationHistory.some((h) => h.role === 'reserve')).toBe(false);
      expect(fxWin.thread.getEffectHistory().filter((e) => e.kind === 'case_closed')).toHaveLength(1);
      assertSlice731Invariants(fxWin.machine, fxWin.thread, fxWin.capacityTracker);

      // Subcase B: RPC drops inside notificationFailure callback -> zero reserve consumed, zero false delivery, zero blame!
      let dropRpc = false;
      let chainB: FakeEscrowSettlementChain | null = null;
      const fxRpc = startDisputeAt49h('esc_731_f2_rpc', {
        notificationFailure: () => {
          if (dropRpc && chainB) chainB.setRpcAvailable(false);
          return false;
        },
      });
      chainB = fxRpc.chain;
      const headReserveBefore = fxRpc.machine.state.reserveQueue[0]!.candidateId;
      dropRpc = true;
      const rpcRes = fxRpc.machine.declinePanelInvitation(fxRpc.invites[0]!.candidateId);
      expect(rpcRes.ok).toBe(false);
      expect(rpcRes.reason).toContain('settlement_outcome_uncertain');
      expect(fxRpc.machine.state.invitationHistory.some((h) => h.role === 'reserve')).toBe(false);
      expect(fxRpc.machine.state.reserveQueue[0]!.candidateId).toBe(headReserveBefore);
      expect(fxRpc.machine.state.unremediatedOutageSlots).toEqual([]);

      // Positive control: RPC recovers -> reconcile promotes the exact preserved head reserve!
      dropRpc = false;
      fxRpc.chain.setRpcAvailable(true);
      expect(fxRpc.machine.reconcilePanelInvitations().ok).toBe(true);
      const promoted = fxRpc.machine.state.activeInvitations.find((i) => i.role === 'reserve');
      expect(promoted?.candidateId).toBe(headReserveBefore);

      // Subcase C: Primary dispatch in beginAdjudication aborts cleanly if settlement lands during notificationFailure!
      let settleOnBegin = false;
      let txC = '';
      let chainC: FakeEscrowSettlementChain | null = null;
      let clockC: FakeClock | null = null;
      const fxBegin = makeFixture('esc_731_f2_begin', {
        notificationFailure: () => {
          if (settleOnBegin && chainC && clockC && txC) {
            chainC.includeTx(txC, clockC.nowMs());
          }
          return false;
        },
      });
      chainC = fxBegin.chain;
      clockC = fxBegin.clock;
      expect(fxBegin.machine.witnessCheckIn(buildValidPhaseConfirmation(fxBegin.snap, 'check_in', 'in_f2_c')).ok).toBe(true);
      expect(fxBegin.machine.openDispute('hirer').ok).toBe(true);
      const TC = fxBegin.clock.nowMs();
      advanceClockMonotonic(fxBegin.clock, TC + 47 * HOUR_MS);
      const authC = buildAgreementAuth(fxBegin.machine, 5000, 1, fxBegin.machine.state.agreementExecutionDeadlineMs!);
      expect(
        fxBegin.machine.registerMutualAgreement({
          ...authC,
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: fxBegin.snap.funderId,
          workerId: fxBegin.snap.workerId,
        }).ok,
      ).toBe(true);
      const execC = fxBegin.machine.executeRegisteredMutualAgreement();
      txC = execC.txId!;
      advanceClockMonotonic(fxBegin.clock, TC + 49 * HOUR_MS);
      settleOnBegin = true;
      const beginRes = fxBegin.machine.beginAdjudication();
      expect(beginRes.ok).toBe(false);
      expect(beginRes.reason).toBe('case_already_closed');
      expect(fxBegin.machine.state.status).toBe('settled_by_agreement');
      expect(fxBegin.machine.state.invitationHistory).toHaveLength(0);
      assertSlice731Invariants(fxBegin.machine, fxBegin.thread, fxBegin.capacityTracker);
    });
  });

  // ── Finding 3 ─────────────────────────────────────────────────────────────
  describe('Finding 3 — Make timely responses durable through outages & transactional queue drain', () => {
    it.each([
      { kind: 'accept' as const, deferred: false },
      { kind: 'accept' as const, deferred: true },
      { kind: 'decline' as const, deferred: false },
      { kind: 'decline' as const, deferred: true },
    ])(
      'preserves timely offline $kind identically across direct and deferred intake (deferred=$deferred)',
      ({ kind, deferred }) => {
        const fx = startDisputeAt49h(`esc_731_f3_${kind}_${String(deferred)}`, { rngSeed: 731 });
        const inv0 = fx.invites[0]!;
        fx.chain.setRpcAvailable(false);

        if (deferred) {
          expect(
            fx.machine.recordInvitationResponse({
              inviteId: inv0.inviteId,
              candidateId: inv0.candidateId,
              kind,
              ...(kind === 'accept' ? { impartialityDeclared: true } : {}),
            }).ok,
          ).toBe(true);
        } else if (kind === 'accept') {
          expect(
            fx.machine.acceptPanelInvitation({ candidateId: inv0.candidateId, impartialityDeclared: true }).ok,
          ).toBe(false);
        } else {
          expect(fx.machine.declinePanelInvitation(inv0.candidateId).ok).toBe(false);
        }

        // Receipt acknowledgement grants ZERO seats or capacity while offline!
        expect(fx.capacityTracker.hasActiveCase(inv0.personId)).toBe(false);
        expect(fx.machine.state.pendingRecordedResponses).toHaveLength(1);

        // Restart during outage, advance past expiry (T+49h15m36s), restore RPC, reconcile!
        const { restoredMachine, restoredThread } = restartFixture(fx);
        advanceClockMonotonic(fx.clock, fx.T + 49 * HOUR_MS + 15 * MIN_MS + 36_000);
        fx.chain.setRpcAvailable(true);
        expect(restoredMachine.reconcilePanelInvitations().ok).toBe(true);

        const row = restoredMachine.state.invitationHistory.find((h) => h.inviteId === inv0.inviteId)!;
        expect(row.response).toBe(kind === 'accept' ? 'accepted' : 'declined');
        expect(fx.capacityTracker.isAvailabilityDisabled(inv0.personId)).toBe(false);
        // Meanwhile genuinely ignored inv1 & inv2 ARE expired & disabled once!
        expect(fx.capacityTracker.isAvailabilityDisabled(fx.invites[1]!.personId)).toBe(true);
        assertSlice731Invariants(restoredMachine, restoredThread, fx.capacityTracker);
      },
    );

    it('stops transactional queue drain on mid-batch RPC failure after a committed prefix without penalizing or promoting, then completes cleanly on retry', () => {
      const fx = startDisputeAt49h('esc_731_f3_prefix');
      const [inv0, inv1] = fx.invites;
      expect(
        fx.machine.recordInvitationResponse({
          inviteId: inv0!.inviteId,
          candidateId: inv0!.candidateId,
          kind: 'accept',
          impartialityDeclared: true,
        }).ok,
      ).toBe(true);
      advanceClockMonotonic(fx.clock, fx.T + 49 * HOUR_MS + 1_000);
      expect(
        fx.machine.recordInvitationResponse({
          inviteId: inv1!.inviteId,
          candidateId: inv1!.candidateId,
          kind: 'accept',
          impartialityDeclared: true,
        }).ok,
      ).toBe(true);

      // Allow reads 1 & 2 (entry guard + inv0 commit), fail read 3 (inv1 commit)!
      const origRead = fx.chain.readEscrowSettlementState.bind(fx.chain);
      let readCount = 0;
      fx.chain.readEscrowSettlementState = (...args) => {
        readCount += 1;
        if (readCount === 3) fx.chain.setRpcAvailable(false);
        return origRead(...args);
      };

      advanceClockMonotonic(fx.clock, fx.T + 49 * HOUR_MS + 15 * MIN_MS + 36_000);
      const interrupted = fx.machine.reconcilePanelInvitations();
      expect(interrupted.ok).toBe(false);
      expect(interrupted.reason).toContain('settlement_outcome_uncertain');

      // Prefix inv0 committed ONCE; inv1 remains queued & pending; zero spurious penalties or reserve promotions!
      expect(fx.capacityTracker.hasActiveCase(inv0!.personId)).toBe(true);
      expect(fx.machine.state.pendingRecordedResponses).toHaveLength(1);
      expect(fx.machine.state.pendingRecordedResponses[0]!.inviteId).toBe(inv1!.inviteId);
      expect(fx.capacityTracker.isAvailabilityDisabled(inv1!.personId)).toBe(false);
      expect(fx.machine.state.activeInvitations).toHaveLength(3);

      // Restore RPC -> retry completes inv1 cleanly without duplicating inv0!
      fx.chain.readEscrowSettlementState = origRead;
      fx.chain.setRpcAvailable(true);
      expect(fx.machine.reconcilePanelInvitations().ok).toBe(true);
      expect(fx.machine.state.pendingRecordedResponses).toHaveLength(0);
      expect(fx.capacityTracker.hasActiveCase(inv1!.personId)).toBe(true);
      expect(fx.capacityTracker.isAvailabilityDisabled(inv1!.personId)).toBe(false);
      assertSlice731Invariants(fx.machine, fx.thread, fx.capacityTracker);
    });
  });

  // ── Finding 4 ─────────────────────────────────────────────────────────────
  describe('Finding 4 — Independently verify expiry chronology & lawful invitation duration', () => {
    it('rejects premature expiry at delivery (+0ms), -1ms, exact expiry (+15m), shortened expiry, malformed timestamps, and relabeled timely responses, while accepting +1ms healthy control', () => {
      let fail = false;
      const fx = startDisputeAt49h('esc_731_f4_full', { notificationFailure: () => fail });
      expect(fx.machine.acceptPanelInvitation({ candidateId: fx.invites[1]!.candidateId, impartialityDeclared: true }).ok).toBe(true);
      expect(fx.machine.acceptPanelInvitation({ candidateId: fx.invites[2]!.candidateId, impartialityDeclared: true }).ok).toBe(true);
      fail = true;
      expect(fx.machine.declinePanelInvitation(fx.invites[0]!.candidateId).ok).toBe(true);
      fail = false;
      advanceClockMonotonic(fx.clock, fx.T + 51 * HOUR_MS + 6 * MIN_MS);
      expect(fx.machine.reconcilePanelInvitations().ok).toBe(true);
      const retry = fx.machine.state.activeInvitations.find((x) => x.response === 'pending')!;

      // Genuine healthy control at exactly `retry.expiresAtMs + 1`!
      advanceClockMonotonic(fx.clock, retry.expiresAtMs + 1);
      expect(fx.machine.reconcilePanelInvitations().ok).toBe(true);
      expect(fx.machine.state.status).toBe('disputed_safe_review');
      const genuine = fx.machine.state.shortageRecord!;
      expect(verifyShortageRecord(genuine, fx.snap)).toEqual({ valid: true });

      const retryRow = genuine.invitationAttempts.find((a) => a.inviteId === retry.inviteId)!;
      const invalidCases: readonly { readonly name: string; readonly rec: ShortageRecord }[] = [
        { name: 'recordedAtMs_at_delivery_0ms', rec: { ...genuine, recordedAtMs: retry.invitedAtMs } },
        {
          name: 'recordedAtMs_and_respondedAtMs_at_expiry_minus_1ms',
          rec: {
            ...genuine,
            recordedAtMs: retry.expiresAtMs - 1,
            invitationAttempts: genuine.invitationAttempts.map((a) =>
              a.inviteId === retryRow.inviteId ? { ...a, respondedAtMs: retry.expiresAtMs - 1 } : a,
            ),
          },
        },
        {
          name: 'recordedAtMs_at_exact_expiry',
          rec: { ...genuine, recordedAtMs: retry.expiresAtMs },
        },
        {
          name: 'recordedAtMs_and_respondedAtMs_at_exact_expiry',
          rec: {
            ...genuine,
            recordedAtMs: retry.expiresAtMs,
            invitationAttempts: genuine.invitationAttempts.map((a) =>
              a.inviteId === retryRow.inviteId ? { ...a, respondedAtMs: retry.expiresAtMs } : a,
            ),
          },
        },
        {
          name: 'shortened_expiry_duration',
          rec: {
            ...genuine,
            invitationAttempts: genuine.invitationAttempts.map((a) =>
              a.inviteId === retryRow.inviteId ? { ...a, expiresAtMs: retry.invitedAtMs + 5 * MIN_MS } : a,
            ),
          },
        },
        {
          name: 'malformed_NaN_recordedAtMs',
          rec: { ...genuine, recordedAtMs: Number.NaN },
        },
        {
          name: 'missing_respondedAtMs_on_delivered',
          rec: {
            ...genuine,
            invitationAttempts: genuine.invitationAttempts.map((a) =>
              a.inviteId === retryRow.inviteId ? { ...a, respondedAtMs: null } : a,
            ),
          },
        },
        {
          name: 'timely_recordedResponseAtMs_relabeled_as_expired_ignored',
          rec: {
            ...genuine,
            invitationAttempts: genuine.invitationAttempts.map((a) =>
              a.inviteId === retryRow.inviteId ? { ...a, recordedResponseAtMs: retry.expiresAtMs } : a,
            ),
          },
        },
      ];

      for (const tc of invalidCases) {
        expect(verifyShortageRecord(tc.rec, fx.snap).valid, `expected "${tc.name}" to fail`).toBe(false);
      }
    });
  });

  // ── Finding 5 ─────────────────────────────────────────────────────────────
  describe('Finding 5 — Keep overlapping replacement retries independent', () => {
    it.each([
      ['seat_1', 'seat_2'],
      ['seat_2', 'seat_1'],
    ] as const)(
      'handles overlapping recusals (%s then %s), repeated failures, restart, renewed vacancy of the same seat, and later verified exhaustion',
      (firstSeat, secondSeat) => {
        let fail = false;
        let empty = false;
        const baseDir = make12UsDirectory(12);
        const directory: CandidateDirectory = {
          lookup: (q) => (empty ? { ok: true, candidates: [] } : baseDir.lookup(q)),
        };
        const fx = startDisputeAt49h(`esc_731_f5_${firstSeat}_${secondSeat}`, {
          directory,
          notificationFailure: () => fail,
        });
        for (const inv of fx.invites) {
          expect(fx.machine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true }).ok).toBe(true);
        }
        const originalDeadline = fx.machine.state.disputeDeadlineMs!;
        const oldTokenFirst = fx.machine.state.panelSeats.find((s) => s.seatLabel === firstSeat)!.caseViewToken!;

        // First seat recuses with TWO consecutive notification failures, separated by JSON restart!
        fail = true;
        expect(fx.machine.recusePanelSeat(firstSeat).replacementOutcome).toBe('retryable_outage');
        const r1 = restartFixture(fx, { directory, notificationFailure: () => fail });
        expect(r1.restoredMachine.retryPanelReplacement().ok).toBe(false);

        // Restore notifications; SECOND seat recuses BEFORE first seat is retried!
        fail = false;
        expect(r1.restoredMachine.recusePanelSeat(secondSeat).ok).toBe(true);

        // Both replacement invitations succeed and seat cleanly; old token remains revoked; zero obsolete outages!
        for (const inv of [...r1.restoredMachine.state.activeInvitations]) {
          expect(
            r1.restoredMachine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true }).ok,
          ).toBe(true);
        }
        expect(r1.restoredMachine.state.status).toBe('disputed_panel_voting');
        expect(r1.restoredMachine.state.unremediatedOutageSlots).toEqual([]);
        expect(r1.restoredThread.readAsSeat(oldTokenFirst, fx.clock.nowMs()).allowed).toBe(false);

        // Renewed vacancy of the SAME firstSeat (now gen 3!) succeeds cleanly!
        advanceClockMonotonic(fx.clock, fx.T + 49 * HOUR_MS + 10 * MIN_MS);
        expect(r1.restoredMachine.recusePanelSeat(firstSeat).ok).toBe(true);
        const gen3Inv = r1.restoredMachine.state.activeInvitations[0]!;
        expect(gen3Inv.generation).toBe(3);
        expect(
          r1.restoredMachine.acceptPanelInvitation({ candidateId: gen3Inv.candidateId, impartialityDeclared: true }).ok,
        ).toBe(true);
        expect(r1.restoredMachine.state.status).toBe('disputed_panel_voting');

        // At T+50h, verified empty pool on seat_3 recusal transfers ONCE to Safe with original deadline & zero panel capacity!
        empty = true;
        advanceClockMonotonic(fx.clock, fx.T + 50 * HOUR_MS);
        const exhaust = r1.restoredMachine.recusePanelSeat('seat_3');
        expect(exhaust.ok).toBe(true);
        expect(exhaust.replacementOutcome).toBe('safe_fallback');
        expect(r1.restoredMachine.state.status).toBe('disputed_safe_review');
        expect(r1.restoredMachine.state.authorityMode).toBe('safe_fallback_locked');
        expect(r1.restoredMachine.state.disputeDeadlineMs).toBe(originalDeadline);
        expect(verifyShortageRecord(r1.restoredMachine.state.shortageRecord, fx.snap)).toEqual({ valid: true });
        for (const c of Array.from({ length: 12 }, (_, idx) => `person_c${idx + 1}`)) {
          expect(fx.capacityTracker.hasActiveCase(c)).toBe(false);
        }
        assertSlice731Invariants(r1.restoredMachine, r1.restoredThread, fx.capacityTracker);
      },
    );

    it('control: genuinely unresolved replacement outage blocks Safe fallback even when directory later returns empty', () => {
      let fail = false;
      let empty = false;
      const baseDir = make12UsDirectory(12);
      const directory: CandidateDirectory = {
        lookup: (q) => (empty ? { ok: true, candidates: [] } : baseDir.lookup(q)),
      };
      const fx = startDisputeAt49h('esc_731_f5_unresolved_ctrl', { directory, notificationFailure: () => fail });
      for (const inv of fx.invites) {
        expect(fx.machine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true }).ok).toBe(true);
      }
      fail = true;
      expect(fx.machine.recusePanelSeat('seat_1').replacementOutcome).toBe('retryable_outage');
      // Directory goes empty while slot 0's notification failure is STILL unremediated -> MUST NOT lock Safe!
      fail = false;
      empty = true;
      advanceClockMonotonic(fx.clock, fx.T + 50 * HOUR_MS);
      const res = fx.machine.recusePanelSeat('seat_2');
      expect(res.ok).toBe(false);
      expect(fx.machine.state.status).toBe('disputed_panel_replacement_pending');
      expect(fx.machine.state.authorityMode).toBe('panel_active');
    });
  });

  // ── Extended Bounded Event-Order Matrix ──────────────────────────────────
  describe('Extended Bounded Event-Order Matrix (Slice 7.3.1 failures & recovery outcomes)', () => {
    it.each(['settled_winner', 'verified_unresolved'] as const)(
      'preserves invariants across callback-time outage, withheld evidence, offline responses, restart, and %s recovery',
      (recoveryOutcome) => {
        const fx = startDisputeAt49h(`esc_731_matrix_${recoveryOutcome}`, {
          registerAgreement: recoveryOutcome === 'settled_winner',
          rngSeed: 731,
        });
        const [inv0, inv1] = fx.invites;
        expect(fx.machine.acceptPanelInvitation({ candidateId: inv0!.candidateId, impartialityDeclared: true }).ok).toBe(true);

        if (recoveryOutcome === 'settled_winner') {
          const exec = fx.machine.executeRegisteredMutualAgreement();
          expect(fx.chain.includeTx(exec.txId!, fx.clock.nowMs()).status).toBe('included_success');
        }

        // Lose RPC: submit lawful evidence (withheld!) AND direct offline acceptance on inv1 (durably queued!)
        fx.chain.setRpcAvailable(false);
        expect(
          fx.machine.submitEvidence({ party: 'worker', evidenceRef: 'ev_matrix_731', summary: 'Withheld exhibit' }).ok,
        ).toBe(true);
        expect(
          fx.machine.acceptPanelInvitation({ candidateId: inv1!.candidateId, impartialityDeclared: true }).ok,
        ).toBe(false);
        expect(fx.thread.getAllCaseMessages().some((m) => m.evidenceRef === 'ev_matrix_731')).toBe(false);
        expect(fx.capacityTracker.hasActiveCase(inv1!.personId)).toBe(false);

        // Restart, advance past inv1 expiry, restore RPC, reconcile!
        const { restoredMachine, restoredThread } = restartFixture(fx);
        advanceClockMonotonic(fx.clock, fx.T + 49 * HOUR_MS + 20 * MIN_MS);
        fx.chain.setRpcAvailable(true);

        if (recoveryOutcome === 'settled_winner') {
          expect(restoredMachine.reconcileSettlement().ok).toBe(true);
          expect(restoredMachine.state.status).toBe('settled_by_agreement');
          expect(restoredThread.getAllCaseMessages().some((m) => m.evidenceRef === 'ev_matrix_731')).toBe(false);
          expect(fx.capacityTracker.hasActiveCase(inv0!.personId)).toBe(false);
          expect(fx.capacityTracker.isAvailabilityDisabled(inv1!.personId)).toBe(false);
        } else {
          expect(restoredMachine.reconcilePanelInvitations().ok).toBe(true);
          expect(restoredThread.getAllCaseMessages().some((m) => m.evidenceRef === 'ev_matrix_731')).toBe(true);
          expect(restoredMachine.state.evidenceRecordRevision).toBe(1);
          expect(fx.capacityTracker.hasActiveCase(inv1!.personId)).toBe(true);
          expect(fx.capacityTracker.isAvailabilityDisabled(inv1!.personId)).toBe(false);
        }
        assertSlice731Invariants(restoredMachine, restoredThread, fx.capacityTracker);
      },
    );
  });
});
