// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Slice 7.3 unified transition redesign regression suite.
// Enforces the four invariants across all five defect groups plus a bounded deterministic event-order matrix:
//   1. Settlement takes precedence over access
//   2. Uncertainty grants no access
//   3. Recovery must be provable per delivery attempt and seat
//   4. Invitation outcomes follow trusted time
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
  type ShortageInvitationAttempt,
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
    privateAddress: `0x${id.replace(/[^a-f0-9]/gi, '').padEnd(40, 'c').slice(0, 40)}`,
    ...overrides,
  };
}

function make12UsDirectory(count = 12, customCandidates?: readonly ArbiterCandidate[]): CandidateDirectory {
  const candidates = customCandidates ?? Array.from({ length: count }, (_, i) => makeCandidate(`c${i + 1}`));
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

function make500UsRemoteFixture(
  escrowId: string,
  options?: {
    readonly resolverPhase?: 'launch_safe_only' | 'post_launch_panel_with_safe_fallback';
    readonly directory?: CandidateDirectory;
    readonly capacityTracker?: ActiveCaseCapacityTracker;
    readonly conductLedger?: ArbiterConductLedger;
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
  const capacityTracker = options?.capacityTracker ?? new ActiveCaseCapacityTracker();
  const conductLedger = options?.conductLedger ?? new ArbiterConductLedger();
  const rngSeed = options?.rngSeed ?? 73;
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
  fx: ReturnType<typeof make500UsRemoteFixture>,
  overrides?: {
    readonly notificationFailure?: () => boolean;
    readonly randomnessUnavailable?: () => boolean;
  },
) {
  const rawState = serializePilotCase(fx.machine.state);
  const rawThread = fx.thread.serializeThreadState();
  const restoredThread = FakeCaseThreadSink.restoreThreadState(rawThread);
  const restoredMachine = new ArbitrationPilotMachine(deserializePilotCase(rawState), {
    clock: fx.clock,
    directory: fx.directory,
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

function openDisputeAtT(machine: ArbitrationPilotMachine, clock: FakeClock) {
  const checkInConf = buildValidPhaseConfirmation(
    machine.state.snapshot,
    'check_in',
    `conf_in_${machine.state.snapshot.escrowId}`,
  );
  expect(machine.witnessCheckIn(checkInConf).ok).toBe(true);
  advanceClockMonotonic(clock, T0 + HOUR_MS);
  const disputeAtMs = clock.nowMs();
  expect(machine.openDispute('hirer').ok).toBe(true);
  return { T: disputeAtMs };
}

function buildAgreementAuth(
  machine: ArbitrationPilotMachine,
  workerShareBps: WorkerShareBps,
  agreementNonce: number,
  validUntilMs: number,
) {
  const s = machine.state.snapshot;
  const escrowId = s.escrowId;
  const chainId = machine.state.disputeChainId;
  const disputeId = machine.state.disputeId!;
  const hirerAuth = createSimulatedAgreementAuth({
    party: 'hirer',
    signerId: s.funderId,
    escrowId,
    chainId,
    disputeId,
    workerShareBps,
    agreementNonce,
    validUntilMs,
  });
  const workerAuth = createSimulatedAgreementAuth({
    party: 'worker',
    signerId: s.workerId,
    escrowId,
    chainId,
    disputeId,
    workerShareBps,
    agreementNonce,
    validUntilMs,
  });
  return { escrowId, chainId, disputeId, validUntilMs, hirerAuth, workerAuth };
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

/** Asserts all four Slice 7.3 invariants hold at any point in a simulation history. */
function assertFourInvariants(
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

  // Invariant 1: Terminal settlement clears invitations, reserves, ordinary access, and preserves conservation.
  if (isTerminal) {
    expect(st.activeInvitations).toHaveLength(0);
    expect(st.reserveQueue).toHaveLength(0);
    expect(st.finalLedger).not.toBeNull();
    assertConservation(st.snapshot, st.finalLedger!);
    expect(thread.getActiveSeatCount()).toBe(0);
    if (st.status !== 'resolved_panel') {
      expect(st.resolverRewardLedger).toBeNull();
    }
    const closedEvents = thread.getEffectHistory().filter((e) => e.kind === 'case_closed');
    expect(closedEvents.length).toBeLessThanOrEqual(1);
  }

  // Invariant 3: Strictly monotonic attemptOrder and escrowId binding on every recorded attempt.
  let prevOrder = 0;
  for (const h of st.invitationHistory) {
    expect(h.escrowId).toBe(st.snapshot.escrowId);
    expect(h.attemptOrder).toBeGreaterThan(prevOrder);
    prevOrder = h.attemptOrder!;
  }

  // Invariant 4: Each ignored invitation disables availability at most once.
  const disabledEvents = capacityTracker.getEffectHistory().filter((e) => e.kind === 'availability_disabled');
  const uniquePenaltyKeys = new Set(disabledEvents.map((e) => `${e.personId}:${e.inviteKey ?? ''}`));
  expect(uniquePenaltyKeys.size).toBe(disabledEvents.length);
}

describe('Slice 7.3 — Unified transition redesign (Groups 1–5 + Event-Order Matrix)', () => {
  // ── Group 1 ───────────────────────────────────────────────────────────────
  describe('Group 1 — Settlement before adjudication starts (Invariant 1)', () => {
    it('reconciles included 75% mutual settlement on beginAdjudication in both launch and panel modes with zero new grants', () => {
      for (const resolverPhase of ['launch_safe_only', 'post_launch_panel_with_safe_fallback'] as const) {
        const fx = make500UsRemoteFixture(`esc_73_g1_${resolverPhase}`, { resolverPhase });
        const { T } = openDisputeAtT(fx.machine, fx.clock);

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

        const execRes = fx.machine.executeRegisteredMutualAgreement();
        expect(execRes.ok).toBe(true);
        expect(fx.chain.includeTx(execRes.txId!, T + 47 * HOUR_MS + 2 * MIN_MS).status).toBe('included_success');

        // Local receipt unreconciled -> call beginAdjudication() directly at T+49h
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
        const beginRes = fx.machine.beginAdjudication();
        expect(beginRes.ok).toBe(false);
        expect(beginRes.reason).toBe('case_already_closed');

        expect(fx.machine.state.status).toBe('settled_by_agreement');
        expect(fx.machine.state.verifiedReceiptTxId).toBe(execRes.txId);
        expect(fx.machine.state.activeInvitations).toHaveLength(0);
        expect(fx.machine.state.authorityMode).toBe('none');
        expect(fx.machine.state.resolverRewardLedger).toBeNull();
        expect(fx.thread.getActiveSeatCount()).toBe(0);
        expect(fx.thread.getAllCaseMessages().filter((e) => e.kind === 'system_safe_assigned')).toHaveLength(0);
        expect(fx.thread.getEffectHistory().filter((e) => e.kind === 'safe_review_announced' || e.kind === 'panel_seated')).toHaveLength(0);
        expect(fx.capacityTracker.getEffectHistory()).toHaveLength(0);
        assertFourInvariants(fx.machine, fx.thread, fx.capacityTracker);
      }
    });

    it('reconciles external winner with cold local cache, across restart and scheduled/retry entry points', () => {
      const fx = make500UsRemoteFixture('esc_73_g1_external_cold');
      const { T } = openDisputeAtT(fx.machine, fx.clock);

      // Register & include directly on chain without populating machine cache
      advanceClockMonotonic(fx.clock, T + 47 * HOUR_MS);
      const auth = buildAgreementAuth(fx.machine, 7500, 1, fx.machine.state.agreementExecutionDeadlineMs!);
      expect(
        fx.chain.registerAgreementOnChain({
          agreement: { ...auth, workerShareBps: 7500, agreementNonce: 1, funderId: fx.snap.funderId, workerId: fx.snap.workerId },
          includedAtMs: T + 47 * HOUR_MS,
          settlementDeadlineMs: fx.machine.state.settlementDeadlineMs!,
          executionDeadlineMs: fx.machine.state.agreementExecutionDeadlineMs!,
        }).ok,
      ).toBe(true);
      const extTxId = fx.chain.submitTx({
        escrowId: fx.snap.escrowId,
        kind: 'mutual_settlement',
        targetStatus: 'settled_by_agreement',
        workerShareBps: 7500,
        ledger: {
          workerCredit: 375_000_000n,
          refundToCredit: 145_000_000n,
          feePayeeCredit: 15_000_000n,
          panelFeeCredit: 0n,
          safeFeeCredit: 0n,
        },
        disputeDeadlineMs: fx.machine.state.disputeDeadlineMs!,
        executionDeadlineMs: fx.machine.state.agreementExecutionDeadlineMs!,
        submittedAtMs: T + 47 * HOUR_MS + MIN_MS,
      });
      expect(fx.chain.includeTx(extTxId, T + 47 * HOUR_MS + 2 * MIN_MS).status).toBe('included_success');
      expect(fx.machine.state.registeredAgreement).toBeNull();

      // JSON restart before calling scheduled tickMinuteWatch + beginAdjudication
      const { restoredMachine, restoredThread } = restartFixture(fx);
      advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
      expect(restoredMachine.tickMinuteWatch().ok).toBe(true);
      expect(restoredMachine.state.status).toBe('settled_by_agreement');
      expect(restoredMachine.state.verifiedReceiptTxId).toBe(extTxId);

      // Subsequent direct/retry calls remain idempotent with zero new effects
      expect(restoredMachine.beginAdjudication()).toEqual({ ok: false, reason: 'case_already_closed', txId: extTxId });
      expect(restoredMachine.reconcilePanelInvitations().ok).toBe(false);
      expect(restoredMachine.retryPanelReplacement()).toEqual({ ok: false, reason: 'case_already_closed', txId: extTxId });
      expect(restoredThread.getEffectHistory().filter((e) => e.kind === 'case_closed')).toHaveLength(1);
      expect(fx.capacityTracker.getEffectHistory()).toHaveLength(0);
      assertFourInvariants(restoredMachine, restoredThread, fx.capacityTracker);
    });

    it('control: merely registered unexecuted agreement still allows adjudication start and evidence during grace', () => {
      const fx = make500UsRemoteFixture('esc_73_g1_control_unexecuted');
      const { T } = openDisputeAtT(fx.machine, fx.clock);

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

      advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
      expect(fx.machine.beginAdjudication().ok).toBe(true);
      expect(fx.machine.state.status).toBe('disputed_panel_inviting');
      expect(fx.machine.state.activeInvitations).toHaveLength(3);
      expect(
        fx.machine.submitEvidence({ party: 'worker', evidenceRef: 'ev_g1_grace', summary: 'Lawful grace evidence' }).ok,
      ).toBe(true);
      assertFourInvariants(fx.machine, fx.thread, fx.capacityTracker);
    });
  });

  // ── Group 2 ───────────────────────────────────────────────────────────────
  describe('Group 2 — Settlement hidden by RPC failure (Invariants 1 & 2)', () => {
    it.each([0, 1, 2])(
      'grants zero new access (even transiently) during RPC outage with %i prior acceptances, cleans up once on restore',
      (priorAccepts) => {
        const fx = make500UsRemoteFixture(`esc_73_g2_prior_${priorAccepts}`);
        const { T } = openDisputeAtT(fx.machine, fx.clock);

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

        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
        expect(fx.machine.beginAdjudication().ok).toBe(true);
        const invites = [...fx.machine.state.activeInvitations];
        for (let i = 0; i < priorAccepts; i += 1) {
          expect(
            fx.machine.acceptPanelInvitation({ candidateId: invites[i]!.candidateId, impartialityDeclared: true }).ok,
          ).toBe(true);
        }
        const grantsBeforeOutage = fx.thread
          .getEffectHistory()
          .filter((e) => e.kind === 'panel_seated' || e.kind === 'replacement_seat_granted').length;
        const capacityAcquiresBeforeOutage = fx.capacityTracker
          .getEffectHistory()
          .filter((e) => e.kind === 'seat_acquired').length;

        const execRes = fx.machine.executeRegisteredMutualAgreement();
        expect(execRes.ok).toBe(true);
        expect(fx.chain.includeTx(execRes.txId!, T + 49 * HOUR_MS + 2 * MIN_MS).status).toBe('included_success');

        // RPC drops before local reconciliation
        fx.chain.setRpcAvailable(false);
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 5 * MIN_MS);

        // Try all remaining acceptances, scheduled watch, and restart — ZERO new grants!
        for (const inv of invites) {
          const res = fx.machine.acceptPanelInvitation({
            candidateId: inv.candidateId,
            impartialityDeclared: true,
          });
          expect(res.ok).toBe(false);
          expect(res.reason).toContain('settlement_outcome_uncertain');
        }
        expect(fx.machine.tickMinuteWatch().ok).toBe(false);
        expect(fx.machine.reconcilePanelInvitations().ok).toBe(false);

        // Lawful party evidence intake remains permitted during RPC uncertainty without disclosing to new reviewers
        expect(
          fx.machine.submitEvidence({ party: 'hirer', evidenceRef: 'ev_g2_outage', summary: 'Party submission during outage' })
            .ok,
        ).toBe(true);

        // Restart during outage & retry acceptances — still ZERO transient grants!
        const { restoredMachine, restoredThread } = restartFixture(fx);
        for (const inv of invites) {
          expect(
            restoredMachine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true }).ok,
          ).toBe(false);
        }
        expect(
          restoredThread
            .getEffectHistory()
            .filter((e) => e.kind === 'panel_seated' || e.kind === 'replacement_seat_granted').length,
        ).toBe(grantsBeforeOutage);
        expect(
          fx.capacityTracker.getEffectHistory().filter((e) => e.kind === 'seat_acquired').length,
        ).toBe(capacityAcquiresBeforeOutage);
        expect(restoredThread.getActiveSeatCount()).toBe(0);

        // Restore RPC -> reconciles winner ONCE and releases all prior capacity
        fx.chain.setRpcAvailable(true);
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 8 * MIN_MS);
        expect(restoredMachine.reconcileSettlement().ok).toBe(true);
        expect(restoredMachine.state.status).toBe('settled_by_agreement');
        expect(restoredThread.getEffectHistory().filter((e) => e.kind === 'case_closed')).toHaveLength(1);
        for (const inv of invites) {
          expect(fx.capacityTracker.hasActiveCase(inv.personId)).toBe(false);
        }
        assertFourInvariants(restoredMachine, restoredThread, fx.capacityTracker);
      },
    );

    it('supports protective recusal during RPC outage without granting replacement, handles ambiguity & timeout no-veto, and safely resumes on verified unresolved RPC', () => {
      // Subcase A: Restore RPC with verified unresolved state -> safe resumption
      const fxA = make500UsRemoteFixture('esc_73_g2_resume_unresolved');
      const { T: TA } = openDisputeAtT(fxA.machine, fxA.clock);
      advanceClockMonotonic(fxA.clock, TA + 49 * HOUR_MS);
      expect(fxA.machine.beginAdjudication().ok).toBe(true);
      const invitesA = [...fxA.machine.state.activeInvitations];

      fxA.chain.setRpcAvailable(false);
      expect(
        fxA.machine.acceptPanelInvitation({ candidateId: invitesA[0]!.candidateId, impartialityDeclared: true }).ok,
      ).toBe(false);
      expect(fxA.machine.state.status).toBe('disputed_settlement_uncertain');

      // Ambiguous agreement read also fails closed with zero grants
      fxA.chain.setRpcAvailable(true);
      fxA.chain.setAmbiguousAgreementRead(fxA.snap.escrowId, true);
      expect(
        fxA.machine.acceptPanelInvitation({ candidateId: invitesA[0]!.candidateId, impartialityDeclared: true }).ok,
      ).toBe(false);
      expect(fxA.capacityTracker.getEffectHistory()).toHaveLength(0);

      // Clear ambiguity -> verified unresolved resumes panel formation cleanly!
      fxA.chain.setAmbiguousAgreementRead(fxA.snap.escrowId, false);
      for (const inv of invitesA) {
        expect(fxA.machine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true }).ok).toBe(
          true,
        );
      }
      expect(fxA.machine.state.status).toBe('disputed_panel_voting');
      expect(fxA.thread.getActiveSeatCount()).toBe(3);

      // Protective recusal during RPC outage revokes departing seat immediately WITHOUT issuing replacement invites!
      fxA.chain.setRpcAvailable(false);
      const recuseRes = fxA.machine.recusePanelSeat('seat_1');
      expect(recuseRes.ok).toBe(false);
      expect(fxA.thread.getActiveSeatCount()).toBe(2);
      expect(fxA.machine.state.activeInvitations).toHaveLength(0);
      expect(fxA.machine.retryPanelReplacement().ok).toBe(false);

      // Off-chain uncertainty never vetoes permissionless on-chain timeout after disputeDeadlineMs!
      const timeoutAtMs = fxA.machine.state.disputeDeadlineMs! + 1_000;
      advanceClockMonotonic(fxA.clock, timeoutAtMs);
      const timeoutTxId = fxA.chain.submitTx({
        escrowId: fxA.snap.escrowId,
        kind: 'dispute_timeout_claim',
        targetStatus: 'timed_out_worker_paid',
        workerShareBps: 10000,
        ledger: {
          workerCredit: fxA.snap.payAmount,
          refundToCredit: fxA.snap.disputeDepositFunded,
          feePayeeCredit: fxA.snap.protocolFeeFunded,
          panelFeeCredit: 0n,
          safeFeeCredit: 0n,
        },
        disputeDeadlineMs: fxA.machine.state.disputeDeadlineMs!,
        executionDeadlineMs: timeoutAtMs,
        submittedAtMs: timeoutAtMs,
      });
      expect(fxA.chain.includeTx(timeoutTxId, timeoutAtMs).status).toBe('included_success');

      fxA.chain.setRpcAvailable(true);
      expect(fxA.machine.reconcileSettlement().ok).toBe(true);
      expect(fxA.machine.state.status).toBe('timed_out_worker_paid');
      assertFourInvariants(fxA.machine, fxA.thread, fxA.capacityTracker);
    });
  });

  // ── Group 3 ───────────────────────────────────────────────────────────────
  describe('Group 3 — Recovered reserve accepts while another slot fails (Invariant 3)', () => {
    it('transfers once to verified Safe fallback matching healthy control, preserving original deadline & zero panel capacity', () => {
      let failDelivery = false;
      const fx = make500UsRemoteFixture('esc_73_g3_rem', {
        notificationFailure: () => failDelivery,
        rngSeed: 73,
      });
      const { T } = openDisputeAtT(fx.machine, fx.clock);
      const originalDeadline = fx.machine.state.disputeDeadlineMs!;

      advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
      expect(fx.machine.beginAdjudication().ok).toBe(true);
      const [invA, invB] = fx.machine.state.activeInvitations;

      // Primary A declines while delivery fails; B accepts.
      failDelivery = true;
      expect(fx.machine.declinePanelInvitation(invA!.candidateId).ok).toBe(true);
      expect(
        fx.machine.acceptPanelInvitation({ candidateId: invB!.candidateId, impartialityDeclared: true }).ok,
      ).toBe(true);

      // Restore delivery at T+49h03m and accept A's recovered reserve.
      failDelivery = false;
      advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 3 * MIN_MS);
      expect(fx.machine.reconcilePanelInvitations().ok).toBe(true);
      const recoveredA = fx.machine.state.activeInvitations.find(
        (i) => i.seatSlotIndex === invA!.seatSlotIndex && i.response === 'pending',
      );
      expect(recoveredA).toBeDefined();
      expect(
        fx.machine.acceptPanelInvitation({ candidateId: recoveredA!.candidateId, impartialityDeclared: true }).ok,
      ).toBe(true);

      // C ignores delivered invite. Reconcile at T+51h06m, T+52h, T+100h -> ONE verified Safe transfer!
      advanceClockMonotonic(fx.clock, T + 51 * HOUR_MS + 6 * MIN_MS);
      const rec1 = fx.machine.reconcilePanelInvitations();
      expect(rec1.ok).toBe(true);
      expect(fx.machine.state.status).toBe('disputed_safe_review');
      expect(fx.machine.state.authorityMode).toBe('safe_fallback_locked');
      expect(fx.machine.state.disputeDeadlineMs).toBe(originalDeadline);
      expect(fx.machine.state.shortageRecord).not.toBeNull();
      expect(verifyShortageRecord(fx.machine.state.shortageRecord, fx.snap)).toEqual({ valid: true });

      // Subsequent reconciliations at T+52h and T+100h do not re-announce Safe or retain panel capacity
      advanceClockMonotonic(fx.clock, T + 52 * HOUR_MS);
      expect(fx.machine.reconcilePanelInvitations().ok).toBe(false);
      advanceClockMonotonic(fx.clock, T + 100 * HOUR_MS);
      expect(fx.machine.reconcilePanelInvitations().ok).toBe(false);
      expect(fx.thread.getEffectHistory().filter((e) => e.kind === 'safe_review_announced')).toHaveLength(1);
      expect(fx.capacityTracker.hasActiveCase(invB!.personId)).toBe(false);
      expect(fx.capacityTracker.hasActiveCase(recoveredA!.personId)).toBe(false);

      // Compare against identical healthy control (no notification failure)
      const ctrl = make500UsRemoteFixture('esc_73_g3_ctrl', { rngSeed: 73 });
      const { T: TC } = openDisputeAtT(ctrl.machine, ctrl.clock);
      advanceClockMonotonic(ctrl.clock, TC + 49 * HOUR_MS);
      expect(ctrl.machine.beginAdjudication().ok).toBe(true);
      const [cA, cB] = ctrl.machine.state.activeInvitations;
      expect(ctrl.machine.declinePanelInvitation(cA!.candidateId).ok).toBe(true);
      expect(
        ctrl.machine.acceptPanelInvitation({ candidateId: cB!.candidateId, impartialityDeclared: true }).ok,
      ).toBe(true);
      const reserveA = ctrl.machine.state.activeInvitations.find(
        (i) => i.seatSlotIndex === cA!.seatSlotIndex && i.response === 'pending',
      )!;
      expect(
        ctrl.machine.acceptPanelInvitation({ candidateId: reserveA.candidateId, impartialityDeclared: true }).ok,
      ).toBe(true);
      advanceClockMonotonic(ctrl.clock, TC + 51 * HOUR_MS + 6 * MIN_MS);
      expect(ctrl.machine.reconcilePanelInvitations().ok).toBe(true);
      expect(ctrl.machine.state.status).toBe(fx.machine.state.status);
      expect(ctrl.machine.state.authorityMode).toBe(fx.machine.state.authorityMode);
      expect(ctrl.machine.state.disputeDeadlineMs).toBe(fx.machine.state.disputeDeadlineMs);
    });

    it('controls: 3-seat success and still-pending recovered invitation never permit Safe fallback', () => {
      // Control 1: Recovered reserve accepts + C accepts -> 3-seat panel voting (NO fallback)
      let failDelivery = false;
      const fxOk = make500UsRemoteFixture('esc_73_g3_ctrl_3seats', { notificationFailure: () => failDelivery });
      const { T: T1 } = openDisputeAtT(fxOk.machine, fxOk.clock);
      advanceClockMonotonic(fxOk.clock, T1 + 49 * HOUR_MS);
      expect(fxOk.machine.beginAdjudication().ok).toBe(true);
      const [a1, b1, c1] = fxOk.machine.state.activeInvitations;
      failDelivery = true;
      expect(fxOk.machine.declinePanelInvitation(a1!.candidateId).ok).toBe(true);
      expect(fxOk.machine.acceptPanelInvitation({ candidateId: b1!.candidateId, impartialityDeclared: true }).ok).toBe(true);
      failDelivery = false;
      advanceClockMonotonic(fxOk.clock, T1 + 49 * HOUR_MS + 3 * MIN_MS);
      expect(fxOk.machine.reconcilePanelInvitations().ok).toBe(true);
      const recA1 = fxOk.machine.state.activeInvitations.find(
        (i) => i.seatSlotIndex === a1!.seatSlotIndex && i.response === 'pending',
      )!;
      expect(fxOk.machine.acceptPanelInvitation({ candidateId: recA1.candidateId, impartialityDeclared: true }).ok).toBe(true);
      expect(fxOk.machine.acceptPanelInvitation({ candidateId: c1!.candidateId, impartialityDeclared: true }).ok).toBe(true);
      expect(fxOk.machine.state.status).toBe('disputed_panel_voting');
      expect(fxOk.machine.state.authorityMode).toBe('panel_active');
      expect(fxOk.thread.getActiveSeatCount()).toBe(3);

      // Control 2: Still-pending recovered invitation retains its response opportunity -> NO fallback!
      let failDelivery2 = false;
      const fxPend = make500UsRemoteFixture('esc_73_g3_ctrl_pending', { notificationFailure: () => failDelivery2 });
      const { T: T2 } = openDisputeAtT(fxPend.machine, fxPend.clock);
      advanceClockMonotonic(fxPend.clock, T2 + 49 * HOUR_MS);
      expect(fxPend.machine.beginAdjudication().ok).toBe(true);
      const [a2, b2] = fxPend.machine.state.activeInvitations;
      failDelivery2 = true;
      expect(fxPend.machine.declinePanelInvitation(a2!.candidateId).ok).toBe(true);
      expect(fxPend.machine.acceptPanelInvitation({ candidateId: b2!.candidateId, impartialityDeclared: true }).ok).toBe(true);
      // Restore delivery late at T+50h55m -> recovered invite expires at T+51h10m!
      failDelivery2 = false;
      advanceClockMonotonic(fxPend.clock, T2 + 50 * HOUR_MS + 55 * MIN_MS);
      expect(fxPend.machine.reconcilePanelInvitations().ok).toBe(true);
      // Reconcile at T+51h06m while recovered invite is STILL PENDING -> must NOT fall back!
      advanceClockMonotonic(fxPend.clock, T2 + 51 * HOUR_MS + 6 * MIN_MS);
      expect(fxPend.machine.reconcilePanelInvitations().ok).toBe(true);
      expect(fxPend.machine.state.status).toBe('disputed_panel_inviting');
      expect(fxPend.machine.state.authorityMode).toBe('panel_active');
    });
  });

  // ── Group 4 ───────────────────────────────────────────────────────────────
  describe('Group 4 — Consecutive failures and false recovery proof (Invariant 3)', () => {
    it.each([1, 2, 3])(
      'links all %i consecutive notification failures (including restart between failures) to the recovery delivery and reaches lawful fallback',
      (failureCount) => {
        let failDelivery = false;
        const fx = make500UsRemoteFixture(`esc_73_g4_consec_${failureCount}`, {
          notificationFailure: () => failDelivery,
        });
        const { T } = openDisputeAtT(fx.machine, fx.clock);

        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
        expect(fx.machine.beginAdjudication().ok).toBe(true);
        const [invA, invB, invC] = fx.machine.state.activeInvitations;
        expect(fx.machine.acceptPanelInvitation({ candidateId: invB!.candidateId, impartialityDeclared: true }).ok).toBe(true);
        expect(fx.machine.acceptPanelInvitation({ candidateId: invC!.candidateId, impartialityDeclared: true }).ok).toBe(true);

        // Trigger 1..3 consecutive delivery failures on slot 0, with a JSON restart between failures!
        failDelivery = true;
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 2 * MIN_MS);
        expect(fx.machine.declinePanelInvitation(invA!.candidateId).ok).toBe(true);

        let activeMachine = fx.machine;
        for (let k = 1; k < failureCount; k += 1) {
          const restarted = restartFixture(
            { ...fx, machine: activeMachine },
            { notificationFailure: () => failDelivery },
          );
          activeMachine = restarted.restoredMachine;
          advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + (2 + k * 2) * MIN_MS);
          expect(activeMachine.reconcilePanelInvitations().ok).toBe(false);
        }

        // Restore delivery -> single recovery attempt closes ALL `failureCount` consecutive failures!
        failDelivery = false;
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 10 * MIN_MS);
        expect(activeMachine.reconcilePanelInvitations().ok).toBe(true);

        const failedRows = activeMachine.state.invitationHistory.filter(
          (h) => h.deliveryStatus === 'notification_failed',
        );
        expect(failedRows).toHaveLength(failureCount);
        const recoveryId = failedRows[0]!.remediatedByInviteId;
        expect(recoveryId).toBeDefined();
        for (const row of failedRows) {
          expect(row.remediatedByInviteId).toBe(recoveryId);
        }

        // Let recovery invite expire past 2h formation -> lawful verified Safe fallback!
        advanceClockMonotonic(fx.clock, T + 51 * HOUR_MS + 6 * MIN_MS);
        expect(activeMachine.reconcilePanelInvitations().ok).toBe(true);
        expect(activeMachine.state.status).toBe('disputed_safe_review');
        expect(activeMachine.state.authorityMode).toBe('safe_fallback_locked');
        expect(verifyShortageRecord(activeMachine.state.shortageRecord, fx.snap)).toEqual({ valid: true });
      },
    );

    it('rejects every adversarial ShortageRecord mutation and legacy snapshot missing proof metadata', () => {
      let failDelivery = false;
      const fx = make500UsRemoteFixture('esc_73_g4_adv', { notificationFailure: () => failDelivery });
      const { T } = openDisputeAtT(fx.machine, fx.clock);
      advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
      expect(fx.machine.beginAdjudication().ok).toBe(true);
      const [invA, invB, invC] = fx.machine.state.activeInvitations;
      expect(fx.machine.acceptPanelInvitation({ candidateId: invB!.candidateId, impartialityDeclared: true }).ok).toBe(true);
      expect(fx.machine.acceptPanelInvitation({ candidateId: invC!.candidateId, impartialityDeclared: true }).ok).toBe(true);
      failDelivery = true;
      advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 2 * MIN_MS);
      expect(fx.machine.declinePanelInvitation(invA!.candidateId).ok).toBe(true);
      failDelivery = false;
      advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 5 * MIN_MS);
      expect(fx.machine.reconcilePanelInvitations().ok).toBe(true);
      advanceClockMonotonic(fx.clock, T + 51 * HOUR_MS + 6 * MIN_MS);
      expect(fx.machine.reconcilePanelInvitations().ok).toBe(true);

      const valid = fx.machine.state.shortageRecord!;
      expect(verifyShortageRecord(valid, fx.snap)).toEqual({ valid: true });

      const baseAttempts = valid.invitationAttempts;
      const primarySlot0 = baseAttempts.find((a) => a.seatSlotIndex === 0 && a.role === 'primary')!;
      const primarySlot1 = baseAttempts.find((a) => a.seatSlotIndex === 1 && a.role === 'primary')!;
      const failedSlot0 = baseAttempts.find((a) => a.deliveryStatus === 'notification_failed')!;
      const recoverySlot0 = baseAttempts.find((a) => a.inviteId === failedSlot0.remediatedByInviteId)!;

      const mutations: readonly { readonly name: string; readonly record: ShortageRecord }[] = [
        {
          name: 'backward_pointer_to_earlier_declined_primary',
          record: {
            ...valid,
            invitationAttempts: baseAttempts
              .filter((a) => a.inviteId !== recoverySlot0.inviteId)
              .map((a) =>
                a.inviteId === failedSlot0.inviteId ? { ...a, remediatedByInviteId: primarySlot0.inviteId } : a,
              ),
          },
        },
        {
          name: 'equal_attempt_order_non_monotonic',
          record: {
            ...valid,
            invitationAttempts: baseAttempts.map((a) =>
              a.inviteId === recoverySlot0.inviteId ? { ...a, attemptOrder: failedSlot0.attemptOrder } : a,
            ),
          },
        },
        {
          name: 'cross_slot_remediation',
          record: {
            ...valid,
            invitationAttempts: baseAttempts.map((a) =>
              a.inviteId === failedSlot0.inviteId ? { ...a, remediatedByInviteId: primarySlot1.inviteId } : a,
            ),
          },
        },
        {
          name: 'cross_case_escrow_id',
          record: {
            ...valid,
            invitationAttempts: baseAttempts.map((a) =>
              a.inviteId === failedSlot0.inviteId ? { ...a, escrowId: 'esc_other_case' } : a,
            ),
          },
        },
        {
          name: 'wrong_generation_for_primary',
          record: {
            ...valid,
            invitationAttempts: baseAttempts.map((a) =>
              a.inviteId === primarySlot0.inviteId ? { ...a, generation: 2 } : a,
            ),
          },
        },
        {
          name: 'duplicate_invite_id',
          record: {
            ...valid,
            invitationAttempts: [...baseAttempts, { ...recoverySlot0, attemptOrder: recoverySlot0.attemptOrder! + 1 }],
          },
        },
        {
          name: 'missing_remediation_target',
          record: {
            ...valid,
            invitationAttempts: baseAttempts.map((a) =>
              a.inviteId === failedSlot0.inviteId ? { ...a, remediatedByInviteId: 'inv_nonexistent' } : a,
            ),
          },
        },
        {
          name: 'self_loop_cyclic_remediation',
          record: {
            ...valid,
            invitationAttempts: baseAttempts.map((a) =>
              a.inviteId === failedSlot0.inviteId ? { ...a, remediatedByInviteId: failedSlot0.inviteId } : a,
            ),
          },
        },
        {
          name: 'skipped_intermediate_delivery',
          record: {
            ...valid,
            invitationAttempts: [
              ...baseAttempts.map((a) =>
                a.inviteId === failedSlot0.inviteId ? { ...a, remediatedByInviteId: 'inv_later_slot0' } : a,
              ),
              {
                ...recoverySlot0,
                inviteId: 'inv_later_slot0',
                attemptOrder: baseAttempts[baseAttempts.length - 1]!.attemptOrder! + 1,
                invitedAtMs: recoverySlot0.invitedAtMs + 60_000,
                expiresAtMs: recoverySlot0.expiresAtMs + 60_000,
              },
            ],
          },
        },
        {
          name: 'later_new_unresolved_outage',
          record: {
            ...valid,
            invitationAttempts: [
              ...baseAttempts,
              {
                inviteId: 'inv_new_outage',
                escrowId: fx.snap.escrowId,
                seatSlotIndex: 0,
                generation: 1,
                attemptOrder: baseAttempts[baseAttempts.length - 1]!.attemptOrder! + 1,
                role: 'reserve',
                invitedAtMs: valid.recordedAtMs - 1_000,
                expiresAtMs: valid.recordedAtMs - 1_000,
                deliveryStatus: 'notification_failed',
                response: 'not_delivered',
              },
            ],
          },
        },
        {
          name: 'unresolved_infrastructure_incident',
          record: {
            ...valid,
            infrastructureIncidents: [
              {
                incidentId: 'inc_open_1',
                escrowId: fx.snap.escrowId,
                generation: 1,
                seatSlotIndex: 0,
                kind: 'directory_unavailable',
                occurredAtMs: T + 49 * HOUR_MS,
                resolvedAtMs: null,
                resolvedBy: null,
              },
            ],
          },
        },
        {
          name: 'invalid_future_timestamp',
          record: {
            ...valid,
            invitationAttempts: baseAttempts.map((a) =>
              a.inviteId === recoverySlot0.inviteId ? { ...a, invitedAtMs: valid.recordedAtMs + 1 } : a,
            ),
          },
        },
        {
          name: 'pending_retry_still_live',
          record: {
            ...valid,
            invitationAttempts: baseAttempts.map((a) =>
              a.inviteId === recoverySlot0.inviteId ? { ...a, response: 'pending' } : a,
            ),
          },
        },
        {
          name: 'legacy_snapshot_missing_proof_metadata',
          record: {
            ...valid,
            invitationAttempts: baseAttempts.map(
              ({ escrowId: _e, generation: _g, attemptOrder: _o, ...legacy }): ShortageInvitationAttempt => legacy,
            ),
          },
        },
      ];

      for (const m of mutations) {
        const res = verifyShortageRecord(m.record, fx.snap);
        expect(res.valid, `expected mutation "${m.name}" to be rejected`).toBe(false);
      }

      // Verify deserializePilotCase NEVER fabricates proof fields onto legacy invitationHistory rows
      const rawLegacy = JSON.parse(serializePilotCase(fx.machine.state)) as Record<string, unknown>;
      delete rawLegacy['causalAttemptCounter'];
      delete rawLegacy['currentPanelGeneration'];
      delete rawLegacy['unremediatedFailedInviteIdsBySlot'];
      rawLegacy['invitationHistory'] = baseAttempts.map(
        ({ escrowId: _e, generation: _g, attemptOrder: _o, ...legacy }) => legacy,
      );
      const restoredLegacy = deserializePilotCase(JSON.stringify(rawLegacy));
      expect(restoredLegacy.invitationHistory[0]?.escrowId).toBeUndefined();
      expect(restoredLegacy.invitationHistory[0]?.generation).toBeUndefined();
      expect(restoredLegacy.invitationHistory[0]?.attemptOrder).toBeUndefined();
    });
  });

  // ── Group 5 ───────────────────────────────────────────────────────────────
  describe('Group 5 — Expiry versus late decline (Invariant 4)', () => {
    it('produces identical state, history, eligibility, conduct, and reserve consumption for decline->reconcile vs reconcile->decline at T+49h15m36s', () => {
      const runOrder = (order: 'decline_then_reconcile' | 'reconcile_then_decline') => {
        const fx = make500UsRemoteFixture('esc_73_g5_order', { rngSeed: 73 });
        const { T } = openDisputeAtT(fx.machine, fx.clock);
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
        expect(fx.machine.beginAdjudication().ok).toBe(true);
        const target = fx.machine.state.activeInvitations[0]!;

        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 15 * MIN_MS + 36_000);
        if (order === 'decline_then_reconcile') {
          expect(fx.machine.declinePanelInvitation(target.candidateId).ok).toBe(false);
          expect(fx.machine.reconcilePanelInvitations().ok).toBe(true);
        } else {
          expect(fx.machine.reconcilePanelInvitations().ok).toBe(true);
          expect(fx.machine.declinePanelInvitation(target.candidateId).ok).toBe(false);
        }

        // Duplicate late decline / reconcile must not double-penalize or consume another reserve
        expect(fx.machine.declinePanelInvitation(target.candidateId).ok).toBe(false);
        expect(fx.machine.reconcilePanelInvitations().ok).toBe(true);

        assertFourInvariants(fx.machine, fx.thread, fx.capacityTracker);
        return {
          stateJson: serializePilotCase(fx.machine.state),
          capacityHistory: fx.capacityTracker.getEffectHistory(),
          disabled: fx.capacityTracker.isAvailabilityDisabled(target.personId),
          row: fx.machine.state.invitationHistory.find((h) => h.inviteId === target.inviteId),
        };
      };

      const a = runOrder('decline_then_reconcile');
      const b = runOrder('reconcile_then_decline');
      expect(a.row?.response).toBe('expired_ignored');
      expect(a.disabled).toBe(true);
      expect(a.stateJson).toBe(b.stateJson);
      expect(a.capacityHistory).toEqual(b.capacityHistory);
    });

    it('enforces exact -1ms / exact / +1ms boundaries for accept & decline, honors timely recorded responses after timer & restart, and penalizes zero undelivered/cancelled invites', () => {
      // 1. Exact boundary for accept (`expiresAtMs`) vs `+1ms`
      const fxExact = make500UsRemoteFixture('esc_73_g5_boundaries', { rngSeed: 73 });
      const { T } = openDisputeAtT(fxExact.machine, fxExact.clock);
      advanceClockMonotonic(fxExact.clock, T + 49 * HOUR_MS);
      expect(fxExact.machine.beginAdjudication().ok).toBe(true);
      const [inv0, inv1, inv2] = fxExact.machine.state.activeInvitations;

      // Wrong candidate for inviteId rejected
      expect(
        fxExact.machine.acceptPanelInvitation({
          inviteId: inv0!.inviteId,
          candidateId: inv1!.candidateId,
          impartialityDeclared: true,
        }),
      ).toEqual({ ok: false, reason: 'invitation_candidate_mismatch' });

      // `expiresAtMs - 1ms` timely decline (zero penalty!)
      advanceClockMonotonic(fxExact.clock, inv0!.expiresAtMs - 1);
      expect(fxExact.machine.declinePanelInvitation(inv0!.candidateId, inv0!.inviteId).ok).toBe(true);
      expect(fxExact.capacityTracker.isAvailabilityDisabled(inv0!.personId)).toBe(false);

      // `expiresAtMs` inclusive timely accept (succeeds!)
      advanceClockMonotonic(fxExact.clock, inv1!.expiresAtMs);
      expect(
        fxExact.machine.acceptPanelInvitation({
          inviteId: inv1!.inviteId,
          candidateId: inv1!.candidateId,
          impartialityDeclared: true,
        }).ok,
      ).toBe(true);

      // `expiresAtMs + 1ms` late accept on inv2 -> expired_ignored & disabled ONCE
      advanceClockMonotonic(fxExact.clock, inv2!.expiresAtMs + 1);
      expect(
        fxExact.machine.acceptPanelInvitation({
          inviteId: inv2!.inviteId,
          candidateId: inv2!.candidateId,
          impartialityDeclared: true,
        }),
      ).toEqual({ ok: false, reason: 'invitation_expired' });
      expect(fxExact.capacityTracker.isAvailabilityDisabled(inv2!.personId)).toBe(true);

      // 2. Host-recorded timely response processed AFTER timer (and after JSON restart) is honored!
      const fxDeferred = make500UsRemoteFixture('esc_73_g5_deferred', { rngSeed: 73 });
      const { T: TD } = openDisputeAtT(fxDeferred.machine, fxDeferred.clock);
      advanceClockMonotonic(fxDeferred.clock, TD + 49 * HOUR_MS);
      expect(fxDeferred.machine.beginAdjudication().ok).toBe(true);
      const [d0, d1, d2] = fxDeferred.machine.state.activeInvitations;

      // Host records d0 timely accept at `expiresAtMs` and d1 timely decline at `expiresAtMs - 1ms`
      advanceClockMonotonic(fxDeferred.clock, d1!.expiresAtMs - 1);
      expect(
        fxDeferred.machine.recordInvitationResponse({
          inviteId: d1!.inviteId,
          candidateId: d1!.candidateId,
          kind: 'decline',
        }).ok,
      ).toBe(true);
      // Duplicate recorded response rejected
      expect(
        fxDeferred.machine.recordInvitationResponse({
          inviteId: d1!.inviteId,
          candidateId: d1!.candidateId,
          kind: 'decline',
        }),
      ).toEqual({ ok: false, reason: 'duplicate_invitation_response' });

      advanceClockMonotonic(fxDeferred.clock, d0!.expiresAtMs);
      expect(
        fxDeferred.machine.recordInvitationResponse({
          inviteId: d0!.inviteId,
          candidateId: d0!.candidateId,
          kind: 'accept',
          impartialityDeclared: true,
        }).ok,
      ).toBe(true);

      // Restart and process AFTER `expiresAtMs` (`+ 5m`)!
      const { restoredMachine: rd } = restartFixture(fxDeferred);
      advanceClockMonotonic(fxDeferred.clock, d0!.expiresAtMs + 5 * MIN_MS);
      expect(rd.reconcilePanelInvitations().ok).toBe(true);

      // d0 timely accept honored, d1 timely decline unpenalized, d2 genuinely ignored -> penalized once!
      expect(rd.state.invitationHistory.find((h) => h.inviteId === d0!.inviteId)?.response).toBe('accepted');
      expect(rd.state.invitationHistory.find((h) => h.inviteId === d1!.inviteId)?.response).toBe('declined');
      expect(fxDeferred.capacityTracker.isAvailabilityDisabled(d1!.personId)).toBe(false);
      expect(rd.state.invitationHistory.find((h) => h.inviteId === d2!.inviteId)?.response).toBe('expired_ignored');
      expect(fxDeferred.capacityTracker.isAvailabilityDisabled(d2!.personId)).toBe(true);
    });
  });

  // ── Bounded Deterministic Event-Order Matrix ──────────────────────────────
  describe('Bounded Deterministic Event-Order Matrix (All 4 Invariants)', () => {
    it('maintains all four invariants at every step and converges to identical normalized state across equivalent processing orders', () => {
      type ProcessingOrder = 'direct_then_watch' | 'watch_then_direct' | 'restart_between_steps';
      const orders: readonly ProcessingOrder[] = ['direct_then_watch', 'watch_then_direct', 'restart_between_steps'];

      const runMatrixCase = (order: ProcessingOrder) => {
        let failDelivery = false;
        const fx = make500UsRemoteFixture('esc_73_matrix_1', {
          notificationFailure: () => failDelivery,
          rngSeed: 73,
        });
        const { T } = openDisputeAtT(fx.machine, fx.clock);
        let machine = fx.machine;
        let thread = fx.thread;

        const maybeRestart = () => {
          if (order === 'restart_between_steps') {
            const r = restartFixture({ ...fx, machine, thread }, { notificationFailure: () => failDelivery });
            machine = r.restoredMachine;
            thread = r.restoredThread;
          }
          assertFourInvariants(machine, thread, fx.capacityTracker);
        };

        // Step 1: Begin adjudication at T+49h
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
        expect(machine.beginAdjudication().ok).toBe(true);
        const [inv0, inv1, inv2] = machine.state.activeInvitations;
        maybeRestart();

        // Step 2: Brief RPC loss & recovery at T+49h02m (zero grants during outage; scheduled/reconcile fail closed)
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 2 * MIN_MS);
        fx.chain.setRpcAvailable(false);
        expect(machine.reconcilePanelInvitations().ok).toBe(false);
        expect(machine.tickMinuteWatch().ok).toBe(false);
        expect(fx.capacityTracker.getEffectHistory()).toHaveLength(0);
        fx.chain.setRpcAvailable(true);
        maybeRestart();

        // Step 3: inv0 declines on delivery failure; inv1 accepts at T+49h04m
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 4 * MIN_MS);
        failDelivery = true;
        expect(machine.declinePanelInvitation(inv0!.candidateId).ok).toBe(true);
        expect(machine.acceptPanelInvitation({ candidateId: inv1!.candidateId, impartialityDeclared: true }).ok).toBe(
          true,
        );
        maybeRestart();

        // Step 4: Delivery recovers at T+49h07m -> recovered reserve accepts
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 7 * MIN_MS);
        failDelivery = false;
        expect(machine.reconcilePanelInvitations().ok).toBe(true);
        const rec0 = machine.state.activeInvitations.find(
          (i) => i.seatSlotIndex === inv0!.seatSlotIndex && i.response === 'pending',
        )!;
        expect(machine.acceptPanelInvitation({ candidateId: rec0.candidateId, impartialityDeclared: true }).ok).toBe(
          true,
        );
        maybeRestart();

        // Step 5: At T+49h16m (past inv2 expiry), vary processing order of late decline vs watch/reconcile!
        advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS + 16 * MIN_MS);
        if (order === 'watch_then_direct') {
          expect(machine.tickMinuteWatch().ok).toBe(true);
          expect(machine.declinePanelInvitation(inv2!.candidateId).ok).toBe(false);
        } else {
          expect(machine.declinePanelInvitation(inv2!.candidateId).ok).toBe(false);
          expect(machine.tickMinuteWatch().ok).toBe(true);
        }
        maybeRestart();

        // Step 6: Advance past 2h formation window (T+51h05m) -> verified Safe fallback!
        advanceClockMonotonic(fx.clock, T + 51 * HOUR_MS + 5 * MIN_MS);
        if (order === 'watch_then_direct') {
          expect(machine.tickMinuteWatch().ok).toBe(true);
        } else {
          expect(machine.reconcilePanelInvitations().ok).toBe(true);
        }
        assertFourInvariants(machine, thread, fx.capacityTracker);

        // Normalize state & effect counts for exact equivalence comparison
        return {
          status: machine.state.status,
          authorityMode: machine.state.authorityMode,
          disputeDeadlineMs: machine.state.disputeDeadlineMs,
          invitationHistory: machine.state.invitationHistory,
          disabledPersons: [...machine.state.disabledAvailabilityPersonIds].sort(),
          safeAnnouncements: thread.getEffectHistory().filter((e) => e.kind === 'safe_review_announced').length,
          disabledEffects: fx.capacityTracker.getEffectHistory().filter((e) => e.kind === 'availability_disabled').length,
          shortageValid: verifyShortageRecord(machine.state.shortageRecord, fx.snap).valid,
        };
      };

      const results = orders.map(runMatrixCase);
      for (const r of results) {
        expect(r.status).toBe('disputed_safe_review');
        expect(r.authorityMode).toBe('safe_fallback_locked');
        expect(r.safeAnnouncements).toBe(1);
        expect(r.shortageValid).toBe(true);
      }
      expect(results[1]).toEqual(results[0]);
      expect(results[2]).toEqual(results[0]);
    });

    it('preserves O4.9 third-voter frozen-record exception on panel ruling while never creating it on mutual settlement', () => {
      const fx = make500UsRemoteFixture('esc_73_matrix_o49', { rngSeed: 73 });
      const { T } = openDisputeAtT(fx.machine, fx.clock);
      advanceClockMonotonic(fx.clock, T + 49 * HOUR_MS);
      expect(fx.machine.beginAdjudication().ok).toBe(true);
      for (const inv of [...fx.machine.state.activeInvitations]) {
        expect(fx.machine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true }).ok).toBe(
          true,
        );
      }
      advanceClockMonotonic(fx.clock, T + 51 * HOUR_MS);
      expect(fx.machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(true);
      expect(fx.machine.authorizeEarlyCompletion('worker', 0).ok).toBe(true);

      const [s1, s2, s3] = fx.machine.state.panelSeats;
      if (s1?.seatStatus !== 'active' || s2?.seatStatus !== 'active' || s3?.seatStatus !== 'active') {
        throw new Error('expected 3 active seats');
      }
      expect(voteWithProof(fx.machine, s1.caseViewToken, 7500).ok).toBe(true);
      const r2 = voteWithProof(fx.machine, s2.caseViewToken, 7500);
      expect(r2.ok).toBe(true);
      expect(fx.chain.includeTx(r2.txId!, T + 51 * HOUR_MS + MIN_MS).status).toBe('included_success');
      advanceClockMonotonic(fx.clock, T + 51 * HOUR_MS + 2 * MIN_MS);
      expect(fx.machine.reconcileSettlement().ok).toBe(true);
      expect(fx.machine.state.status).toBe('resolved_panel');
      expect(fx.machine.state.resolverRewardLedger?.reservedSeat?.seatLabel).toBe(s3.seatLabel);
      assertFourInvariants(fx.machine, fx.thread, fx.capacityTracker);

      // Competing timeout winning on-chain before reconciliation voids O4.9 third-voter entitlement immediately
      const fxLose = make500UsRemoteFixture('esc_73_matrix_o49_timeout', { rngSeed: 73 });
      const { T: TL } = openDisputeAtT(fxLose.machine, fxLose.clock);
      advanceClockMonotonic(fxLose.clock, TL + 49 * HOUR_MS);
      expect(fxLose.machine.beginAdjudication().ok).toBe(true);
      for (const inv of [...fxLose.machine.state.activeInvitations]) {
        expect(fxLose.machine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true }).ok).toBe(
          true,
        );
      }
      advanceClockMonotonic(fxLose.clock, TL + 51 * HOUR_MS);
      expect(fxLose.machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(true);
      expect(fxLose.machine.authorizeEarlyCompletion('worker', 0).ok).toBe(true);
      const [ls1, ls2, ls3] = fxLose.machine.state.panelSeats;
      if (ls1?.seatStatus !== 'active' || ls2?.seatStatus !== 'active' || ls3?.seatStatus !== 'active') {
        throw new Error('expected 3 active seats');
      }
      expect(voteWithProof(fxLose.machine, ls1.caseViewToken, 7500).ok).toBe(true);
      expect(voteWithProof(fxLose.machine, ls2.caseViewToken, 7500).ok).toBe(true);
      // Timeout wins on-chain after disputeDeadlineMs without local reconciliation
      const tOut = fxLose.machine.state.disputeDeadlineMs! + 1_000;
      advanceClockMonotonic(fxLose.clock, tOut);
      const tOutTx = fxLose.chain.submitTx({
        escrowId: fxLose.snap.escrowId,
        kind: 'dispute_timeout_claim',
        targetStatus: 'timed_out_worker_paid',
        workerShareBps: 10000,
        ledger: {
          workerCredit: fxLose.snap.payAmount,
          refundToCredit: fxLose.snap.disputeDepositFunded,
          feePayeeCredit: fxLose.snap.protocolFeeFunded,
          panelFeeCredit: 0n,
          safeFeeCredit: 0n,
        },
        disputeDeadlineMs: fxLose.machine.state.disputeDeadlineMs!,
        executionDeadlineMs: tOut,
        submittedAtMs: tOut,
      });
      expect(fxLose.chain.includeTx(tOutTx, tOut).status).toBe('included_success');
      const compRes = fxLose.machine.castCompensationOnlyVote({
        caseViewToken: ls3.caseViewToken,
        shareBps: 7500,
        proof: createSimulatedVoteProof(
          fxLose.snap.escrowId,
          ls3.seatLabel,
          ls3.caseViewToken,
          fxLose.machine.state.evidenceRecordRevision,
          fxLose.machine.state.evidenceRecordDigest,
        ),
      });
      expect(compRes).toEqual({ ok: false, reason: 'no_reserved_third_seat' });
      expect(fxLose.machine.state.status).toBe('timed_out_worker_paid');
      expect(fxLose.machine.state.resolverRewardLedger).toBeNull();
      assertFourInvariants(fxLose.machine, fxLose.thread, fxLose.capacityTracker);
    });
  });
});
