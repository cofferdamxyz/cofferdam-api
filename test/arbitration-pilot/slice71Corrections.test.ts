// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Slice 7.1 regression & hardening suite covering all 8 Important findings from independent review.
// Fixture baseline: 500 USDC US remote OneOff (525 USDC total funded, no waiver, 12 candidates, fake clock).
// Exercises normal API entry points, exact boundaries (-1ms / exact / +1ms), external winners, and JSON restarts.
// Self-contained, synthetic, offline. Zero private workspace imports. VERDICT: BLOCK DEPLOY.

import { describe, expect, it } from 'vitest';

import { FakeCaseThreadSink } from './caseThreadSink.ts';
import {
  HiringEntityWaiverTracker,
  MutableMarketPolicyRegistry,
  confirmEscrowFunded,
  freezeMarketQuote,
} from './marketQuote.ts';
import {
  ActiveCaseCapacityTracker,
  PANEL_TIMING_MS,
  createSeededSimulationRng,
  selectDomesticPanel,
  verifyShortageRecord,
} from './panelSelector.ts';
import { ZERO_BYTES32, buildValidPhaseConfirmation } from './recurringLifecycle.ts';
import { FakeEscrowSettlementChain, createSimulatedAgreementAuth } from './settlementChain.ts';
import {
  ArbitrationPilotMachine,
  assertConservation,
  buildTimeoutLedger,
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
const DAY_MS = 24 * HOUR_MS;
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

function makeCandidate(
  id: string,
  overrides?: Partial<ArbiterCandidate>,
): ArbiterCandidate {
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
    readonly workPlace?:
      | { readonly kind: 'remote'; readonly hirerCountry: 'US'; readonly caseLanguage: 'en' }
      | { readonly kind: 'onsite'; readonly jobCountry: 'US'; readonly caseLanguage: 'en'; readonly coarseAreaRings: readonly string[] };
    readonly capacityTracker?: ActiveCaseCapacityTracker;
    readonly notificationFailure?: () => boolean;
    readonly randomnessUnavailable?: () => boolean;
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
    workPlace: options?.workPlace ?? { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
  });
  expect(snap.expectedTotalFunded).toBe(525_000_000n);
  const clock = createFakeClock(T0);
  const chain = new FakeEscrowSettlementChain();
  const thread = new FakeCaseThreadSink(escrowId);
  const directory = options?.directory ?? make12UsDirectory(12);
  const capacityTracker = options?.capacityTracker ?? new ActiveCaseCapacityTracker();
  const machine = new ArbitrationPilotMachine(createPilotCase(snap), {
    clock,
    directory,
    thread,
    authorizedSafeSigners: SAFE_SIGNERS,
    chain,
    capacityTracker,
    rng: createSeededSimulationRng(71),
    ...(options?.notificationFailure ? { notificationFailure: options.notificationFailure } : {}),
    ...(options?.randomnessUnavailable ? { randomnessUnavailable: options.randomnessUnavailable } : {}),
  });
  return { snap, clock, chain, thread, directory, capacityTracker, machine };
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

function buildAgreementAuth(
  machine: ArbitrationPilotMachine,
  workerShareBps: WorkerShareBps,
  agreementNonce: number,
  validUntilMs: number,
  overrides?: { readonly chainId?: number; readonly disputeId?: string; readonly escrowId?: string },
) {
  const s = machine.state.snapshot;
  const escrowId = overrides?.escrowId ?? s.escrowId;
  const chainId = overrides?.chainId ?? machine.state.disputeChainId;
  const disputeId = overrides?.disputeId ?? machine.state.disputeId!;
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

function restartAll(
  machine: ArbitrationPilotMachine,
  clock: FakeClock,
  directory: CandidateDirectory,
  thread: FakeCaseThreadSink,
  chain: FakeEscrowSettlementChain,
  capacityTracker?: ActiveCaseCapacityTracker,
) {
  const restoredChain = FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState());
  const restoredThread = FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState());
  const restoredMachine = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
    clock,
    directory,
    thread: restoredThread,
    authorizedSafeSigners: SAFE_SIGNERS,
    chain: restoredChain,
    ...(capacityTracker ? { capacityTracker } : {}),
    rng: createSeededSimulationRng(71),
  });
  return { restoredMachine, restoredChain, restoredThread };
}

describe('Slice 7.1 — Independent review corrections (Important 1–8)', () => {
  it('Important 1 (O7, O5): enforces 50h agreement cutoff across submit/retry/external/restart/inclusion, permits evidence during grace, clears expired pending state, and preserves external winners', () => {
    // 1a. Exact reproduction: register 75% at 47h, submit at 49h, evidence permitted at 49.5h during grace,
    //     first tx mines at 51h (reverts agreement_grace_expired) -> reconcile clears obsolete pending state,
    //     retry rejected past 50h, beginAdjudication resumes without resetting dates!
    {
      const { snap, clock, chain, thread, directory, machine } = make500UsRemoteFixture('esc_71_imp1_repro');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp1_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      const origEvidenceDeadline = machine.state.evidenceDeadlineMs!;
      const origRebuttalDeadline = machine.state.rebuttalDeadlineMs!;
      const origDisputeDeadline = machine.state.disputeDeadlineMs!;

      clock.setMs(T0 + 47 * HOUR_MS);
      const auth = buildAgreementAuth(machine, 7500, 1, machine.state.agreementExecutionDeadlineMs!);
      expect(
        machine.registerMutualAgreement({
          ...auth,
          workerShareBps: 7500,
          agreementNonce: 1,
          funderId: snap.funderId,
          workerId: snap.workerId,
        }).ok,
      ).toBe(true);

      // Submit at 49h; evidence collection is STILL permitted during (48h, 50h] grace while tx is pending!
      clock.setMs(T0 + 49 * HOUR_MS);
      const exec = machine.executeRegisteredMutualAgreement();
      expect(exec.ok).toBe(true);
      expect(machine.state.status).toBe('disputed_pending_receipt');

      clock.setMs(T0 + 49 * HOUR_MS + 1_800_000);
      expect(
        machine.submitEvidence({ party: 'worker', evidenceRef: 'ev_during_grace', summary: 'Submitted during grace' })
          .ok,
      ).toBe(true);

      // Restart while tx is still pending at 49.5h -> pending & executionDeadlineMs preserved
      const { restoredMachine: r1, restoredChain: rc1, restoredThread: rt1 } = restartAll(
        machine,
        clock,
        directory,
        thread,
        chain,
      );
      expect(r1.state.status).toBe('disputed_pending_receipt');
      expect(r1.state.pendingReceiptTarget?.executionDeadlineMs).toBe(T0 + 50 * HOUR_MS);

      // RPC outage keeps state explicitly uncertain (never clears pending state on uncertainty!)
      rc1.setRpcAvailable(false, 'rpc_503');
      clock.setMs(T0 + 51 * HOUR_MS);
      expect(r1.reconcileSettlement().ok).toBe(false);
      expect(r1.state.status).toBe('disputed_settlement_uncertain');
      expect(r1.state.pendingReceiptTarget).not.toBeNull();
      expect(r1.beginAdjudication()).toEqual({ ok: false, reason: 'adjudication_already_started_or_closed' });

      // First tx mines at 51h -> authoritative chain reverts agreement_grace_expired (deriving its own T+50h cutoff!)
      const inc = rc1.includeTx(exec.txId!, T0 + 51 * HOUR_MS);
      expect(inc).toEqual({
        status: 'included_reverted',
        includedAtMs: T0 + 51 * HOUR_MS,
        revertReason: 'agreement_grace_expired',
      });

      // RPC recovers -> reconcile verifies expiry & unresolved chain, clears obsolete pending state!
      rc1.setRpcAvailable(true);
      expect(r1.reconcileSettlement().ok).toBe(true);
      expect(r1.state.pendingReceiptTarget).toBeNull();
      expect(r1.state.status).toBe('disputed_settlement_window');
      expect(r1.state.evidenceDeadlineMs).toBe(origEvidenceDeadline);
      expect(r1.state.rebuttalDeadlineMs).toBe(origRebuttalDeadline);
      expect(r1.state.disputeDeadlineMs).toBe(origDisputeDeadline);

      // Retry rejected past 50h; adjudication resumes cleanly without resetting dates
      expect(r1.resubmitPendingRulingTx()).toEqual({ ok: false, reason: 'no_pending_ruling' });
      expect(r1.executeRegisteredMutualAgreement()).toEqual({ ok: false, reason: 'agreement_execution_grace_expired' });

      const { restoredMachine: r2 } = restartAll(r1, clock, directory, rt1, rc1);
      expect(r2.beginAdjudication().ok).toBe(true);
      expect(r2.state.status).toBe('disputed_panel_inviting');
      acceptAllPendingInvitations(r2);
      expect(r2.state.status).toBe('disputed_panel_voting');
      expect(r2.state.evidenceDeadlineMs).toBe(origEvidenceDeadline);
      expect(r2.state.rebuttalDeadlineMs).toBe(origRebuttalDeadline);
      expect(r2.state.disputeDeadlineMs).toBe(origDisputeDeadline);
    }

    // 1b. Exact boundary: T+50h accepted vs T+50h+1ms rejected on external execution & direct submit;
    //     external winner included at T+50h preserved even when observed at T+51h!
    {
      const { snap, clock, chain, machine } = make500UsRemoteFixture('esc_71_imp1_boundary');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp1_b')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(T0 + 48 * HOUR_MS);
      const auth = buildAgreementAuth(machine, 5000, 1, machine.state.agreementExecutionDeadlineMs!);
      expect(
        machine.registerMutualAgreement({
          ...auth,
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: snap.funderId,
          workerId: snap.workerId,
        }).ok,
      ).toBe(true);

      // External execution at exact T+50h succeeds on chain
      const extWin = chain.submitAndIncludeExternalAgreementExecution({
        escrowId: snap.escrowId,
        submittedAtMs: T0 + 49 * HOUR_MS,
        includedAtMs: T0 + 50 * HOUR_MS,
      });
      expect(extWin.inclusion.status).toBe('included_success');

      // Observed late at T+51h -> reconciles & preserves external mutual winner!
      clock.setMs(T0 + 51 * HOUR_MS);
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('settled_by_agreement');
      expect(machine.state.verifiedReceiptTxId).toBe(extWin.txId);
      expect(machine.state.finalLedger?.workerCredit).toBe(250_000_000n);
      assertConservation(snap, machine.state.finalLedger!);
    }

    // 1c. External execution at T+50h + 1ms reverts on chain (chain derives T+50h itself)
    {
      const { snap, clock, chain, machine } = make500UsRemoteFixture('esc_71_imp1_ext_late');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp1_c')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(T0 + 48 * HOUR_MS);
      const auth = buildAgreementAuth(machine, 5000, 1, machine.state.agreementExecutionDeadlineMs!);
      expect(
        machine.registerMutualAgreement({
          ...auth,
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: snap.funderId,
          workerId: snap.workerId,
        }).ok,
      ).toBe(true);
      const extLate = chain.submitAndIncludeExternalAgreementExecution({
        escrowId: snap.escrowId,
        submittedAtMs: T0 + 50 * HOUR_MS,
        includedAtMs: T0 + 50 * HOUR_MS + 1,
      });
      expect(extLate.inclusion).toEqual({
        status: 'included_reverted',
        includedAtMs: T0 + 50 * HOUR_MS + 1,
        revertReason: 'agreement_grace_expired',
      });
    }
  });

  it('Important 2 (O7): derives latest authoritative registration at execution, rejects unregistered/mismatched/ambiguous agreements, and unifies chat acceptance', () => {
    // 2a. Exact reproduction: register nonce 1 (75%) at 45h, submit without mining, register nonce 2 (25%) at 46h,
    //     mine earlier tx -> executes latest authorized 25% (125 USDC), NEVER superseded 75% (375 USDC)!
    {
      const { snap, clock, chain, machine } = make500UsRemoteFixture('esc_71_imp2_supersede');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp2_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);

      clock.setMs(T0 + 45 * HOUR_MS);
      const auth1 = buildAgreementAuth(machine, 7500, 1, machine.state.agreementExecutionDeadlineMs!);
      expect(
        machine.registerMutualAgreement({
          ...auth1,
          workerShareBps: 7500,
          agreementNonce: 1,
          funderId: snap.funderId,
          workerId: snap.workerId,
        }).ok,
      ).toBe(true);
      const tx1 = machine.executeRegisteredMutualAgreement();
      expect(tx1.ok).toBe(true);

      // Register nonce 2 (25%) at 46h while tx1 is still unmined
      clock.setMs(T0 + 46 * HOUR_MS);
      const auth2 = buildAgreementAuth(machine, 2500, 2, machine.state.agreementExecutionDeadlineMs!);
      expect(
        machine.registerMutualAgreement({
          ...auth2,
          workerShareBps: 2500,
          agreementNonce: 2,
          funderId: snap.funderId,
          workerId: snap.workerId,
        }).ok,
      ).toBe(true);

      // Mine tx1 at 47h -> no-arg settleByAgreement() resolves authoritative latest registration (nonce 2 = 25% = 125 USDC)!
      const inc = chain.includeTx(tx1.txId!, T0 + 47 * HOUR_MS);
      expect(inc.status).toBe('included_success');
      clock.setMs(T0 + 47 * HOUR_MS);
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('settled_by_agreement');
      expect(machine.state.verifiedWorkerShareBps).toBe(2500);
      expect(machine.state.finalLedger?.workerCredit).toBe(125_000_000n);
      expect(machine.state.finalLedger?.feePayeeCredit).toBe(2_500_000n);
      expect(machine.state.finalLedger?.panelFeeCredit).toBe(0n);
      assertConservation(snap, machine.state.finalLedger!);
    }

    // 2b. Unregistered mutual_settlement tx reverts on chain; wrong chain/dispute/same-nonce/expired-validUntil/mismatched-auth rejected;
    //     external registration overrides stale local cache; ambiguous chain read fails closed.
    {
      const { snap, clock, chain, machine } = make500UsRemoteFixture('esc_71_imp2_negatives');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp2_b')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(T0 + 10 * HOUR_MS);

      // Unregistered execution reverts on chain
      const unreg = chain.submitAndIncludeExternalAgreementExecution({
        escrowId: snap.escrowId,
        submittedAtMs: T0 + 10 * HOUR_MS,
        includedAtMs: T0 + 10 * HOUR_MS,
      });
      expect(unreg.inclusion).toEqual({
        status: 'included_reverted',
        includedAtMs: T0 + 10 * HOUR_MS,
        revertReason: 'execution_reverted',
      });

      const validUntil = machine.state.agreementExecutionDeadlineMs!;
      const goodAuth = buildAgreementAuth(machine, 5000, 1, validUntil);

      // Wrong chainId rejected
      expect(
        machine.registerMutualAgreement({
          ...buildAgreementAuth(machine, 5000, 1, validUntil, { chainId: 1 }),
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: snap.funderId,
          workerId: snap.workerId,
        }),
      ).toEqual({ ok: false, reason: 'wrong_chain_id' });

      // Wrong disputeId rejected
      expect(
        machine.registerMutualAgreement({
          ...buildAgreementAuth(machine, 5000, 1, validUntil, { disputeId: 'wrong_dispute' }),
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: snap.funderId,
          workerId: snap.workerId,
        }),
      ).toEqual({ ok: false, reason: 'wrong_dispute_id' });

      // Expired validUntilMs rejected
      expect(
        machine.registerMutualAgreement({
          ...buildAgreementAuth(machine, 5000, 1, T0 + 9 * HOUR_MS),
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: snap.funderId,
          workerId: snap.workerId,
        }),
      ).toEqual({ ok: false, reason: 'agreement_authorization_expired' });

      // Mismatched worker auth (worker signed 7500 while hirer signed 5000) rejected
      const mismatchedWorkerAuth = createSimulatedAgreementAuth({
        party: 'worker',
        signerId: snap.workerId,
        escrowId: snap.escrowId,
        chainId: machine.state.disputeChainId,
        disputeId: machine.state.disputeId!,
        workerShareBps: 7500,
        agreementNonce: 1,
        validUntilMs: validUntil,
      });
      expect(
        machine.registerMutualAgreement({
          ...goodAuth,
          workerAuth: mismatchedWorkerAuth,
          workerShareBps: 5000,
          agreementNonce: 1,
          funderId: snap.funderId,
          workerId: snap.workerId,
        }),
      ).toEqual({ ok: false, reason: 'authorization_terms_mismatch' });

      // Valid registration via chat proposeMutualSettlement + acceptMutualSettlement uses the same on-chain registration!
      expect(machine.proposeMutualSettlement('hirer', 5000).ok).toBe(true);
      const chatAcc = machine.acceptMutualSettlement('worker');
      expect(chatAcc.ok).toBe(true);
      expect(machine.state.registeredAgreement?.agreementNonce).toBe(1);
      expect(machine.state.registeredAgreement?.workerShareBps).toBe(5000);

      // External registration of nonce 2 (10000 bps) directly on chain overrides stale local cache
      const extAuth2 = buildAgreementAuth(machine, 10000, 2, validUntil);
      expect(
        chain.registerAgreementOnChain({
          agreement: {
            ...extAuth2,
            workerShareBps: 10000,
            agreementNonce: 2,
            funderId: snap.funderId,
            workerId: snap.workerId,
          },
          includedAtMs: T0 + 11 * HOUR_MS,
          settlementDeadlineMs: machine.state.settlementDeadlineMs!,
        }).ok,
      ).toBe(true);

      // Ambiguous chain read fails closed on executeRegisteredMutualAgreement
      chain.setAmbiguousAgreementRead(snap.escrowId, true);
      expect(machine.executeRegisteredMutualAgreement()).toEqual({
        ok: false,
        reason: 'ambiguous_agreement_state_read',
      });
      chain.setAmbiguousAgreementRead(snap.escrowId, false);

      // Including chatAcc.txId now executes external nonce 2 (100% = 500 USDC) rather than stale local cache (50%)!
      clock.setMs(T0 + 12 * HOUR_MS);
      expect(chain.includeTx(chatAcc.txId!, T0 + 12 * HOUR_MS).status).toBe('included_success');
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.verifiedWorkerShareBps).toBe(10000);
      expect(machine.state.finalLedger?.workerCredit).toBe(500_000_000n);
      assertConservation(snap, machine.state.finalLedger!);
    }
  });

  it('Important 3 (O5): binds panel votes, proofs, Safe approvals, and waivers to exact evidenceRecordRevision/digest, invalidates on evidence & rebuttal, survives restart, and preserves O6 recusal votes', () => {
    // 3a. Exact reproduction on Panel (evidence + rebuttal + restart)
    {
      const { snap, clock, chain, thread, directory, machine } = make500UsRemoteFixture('esc_71_imp3_panel');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp3_p')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);

      // Both waive rev 0 at 51h -> seat A votes 100% on rev 0
      clock.setMs(T0 + 51 * HOUR_MS);
      expect(machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', 0).ok).toBe(true);
      const seatA = machine.state.panelSeats[0]!;
      const seatB = machine.state.panelSeats[1]!;
      if (seatA.seatStatus !== 'active' || seatB.seatStatus !== 'active') throw new Error('expected active seats');
      const rev0Digest = machine.state.evidenceRecordDigest;
      expect(voteWithProof(machine, seatA.caseViewToken, 10000).ok).toBe(true);
      expect(machine.state.panelSeats[0]!.voteBps).toBe(10000);

      // Worker submits ev_work at 52h -> rev 1! Waivers & Seat A's rev 0 provisional vote are invalidated!
      clock.setMs(T0 + 52 * HOUR_MS);
      expect(machine.submitEvidence({ party: 'worker', evidenceRef: 'ev_work', summary: 'Deliverable proof' }).ok).toBe(
        true,
      );
      expect(machine.state.evidenceRecordRevision).toBe(1);
      expect(machine.state.evidenceRecordDigest).not.toBe(rev0Digest);
      expect(machine.hasValidDualEarlyCompletionWaiver()).toBe(false);
      expect(machine.state.panelSeats[0]!.voteBps).toBeNull();

      // Rebuttal at 97h advances to rev 2; restart preserves rev 2 and zero stale votes
      clock.setMs(T0 + 97 * HOUR_MS);
      expect(
        machine.submitEvidence({
          party: 'hirer',
          evidenceRef: 'ev_reb_1',
          summary: 'Response to deliverable',
          phase: 'rebuttal',
        }).ok,
      ).toBe(true);
      expect(machine.state.evidenceRecordRevision).toBe(2);

      const { restoredMachine: r, restoredChain: rc } = restartAll(machine, clock, directory, thread, chain);
      clock.setMs(T0 + 121 * HOUR_MS);

      // Stale rev 0 proof rejected!
      const staleProof = createSimulatedVoteProof(snap.escrowId, seatB.seatLabel, seatB.caseViewToken, 0, rev0Digest);
      expect(r.castPanelVote({ caseViewToken: seatB.caseViewToken, shareBps: 10000, proof: staleProof })).toEqual({
        ok: false,
        reason: 'stale_evidence_record_revision',
      });

      // Seat B alone voting 100% on rev 2 does NOT establish a ruling (Seat A's rev 0 vote was invalidated)!
      const vB = voteWithProof(r, seatB.caseViewToken, 10000);
      expect(vB.ok).toBe(true);
      expect(vB.txId).toBeUndefined();
      expect(r.state.status).toBe('disputed_panel_voting');

      // Seat A may now cast a fresh vote on rev 2 -> establishes 100% ruling cleanly!
      const vA2 = voteWithProof(r, seatA.caseViewToken, 10000);
      expect(vA2.ok).toBe(true);
      expect(vA2.txId).toBeDefined();
      rc.includeTx(vA2.txId!, clock.nowMs());
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('resolved_panel');
    }

    // 3b. Safe approval invalidation on accepted evidence + stale expectedRevision rejection
    {
      const { snap, clock, chain, machine } = make500UsRemoteFixture('esc_71_imp3_safe', {
        resolverPhase: 'launch_safe_only',
      });
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp3_s')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', 0).ok).toBe(true);

      expect(
        machine.approveSafeRuling({
          signerId: 'safe-signer-1',
          role: 'safe_signer',
          workerShareBps: 7500,
          expectedRevision: 0,
        }).ok,
      ).toBe(true);

      // Accepted evidence invalidates Safe signer 1's rev 0 approval
      clock.setMs(T0 + 52 * HOUR_MS);
      expect(machine.submitEvidence({ party: 'worker', evidenceRef: 'ev_s1', summary: 'New proof' }).ok).toBe(true);
      expect(machine.state.safeApprovals).toHaveLength(0);

      clock.setMs(T0 + 121 * HOUR_MS);
      expect(
        machine.approveSafeRuling({
          signerId: 'safe-signer-2',
          role: 'safe_signer',
          workerShareBps: 7500,
          expectedRevision: 0,
        }),
      ).toEqual({ ok: false, reason: 'stale_evidence_record_revision' });

      // Signer 2 alone on rev 1 cannot reach 2-of-3; Signer 1 re-approves on rev 1 -> settles!
      const s2 = machine.approveSafeRuling({
        signerId: 'safe-signer-2',
        role: 'safe_signer',
        workerShareBps: 7500,
        expectedRevision: 1,
      });
      expect(s2.ok).toBe(true);
      expect(s2.txId).toBeUndefined();
      const s1 = machine.approveSafeRuling({
        signerId: 'safe-signer-1',
        role: 'safe_signer',
        workerShareBps: 7500,
        expectedRevision: 1,
      });
      expect(s1.ok).toBe(true);
      expect(s1.txId).toBeDefined();
      chain.includeTx(s1.txId!, clock.nowMs());
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('resolved_safe');
    }

    // 3c. O6 recusal preserves unaffected seats' votes when evidence record has NOT changed
    {
      const { snap, clock, machine } = make500UsRemoteFixture('esc_71_imp3_o6_preserve');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp3_o6')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);
      clock.setMs(T0 + 121 * HOUR_MS);
      const s0 = machine.state.panelSeats[0]!;
      if (s0.seatStatus !== 'active') throw new Error('expected active');
      expect(voteWithProof(machine, s0.caseViewToken, 5000).ok).toBe(true);
      expect(machine.recusePanelSeat('seat_2').replacementOutcome).toBe('inviting');
      acceptAllPendingInvitations(machine);
      expect(machine.state.panelSeats[0]!.voteBps).toBe(5000);
    }
  });

  it('Important 4 (O4.7, O4.9): computes dynamic per-seat voteDeadlineMs, enforces exact millisecond boundary, preserves unaffected seats on replacement, and handles missed votes via bounded replacement', () => {
    // 4a. Exact 144h boundary (144h accepted, 144h + 1ms & 145h rejected) + reconcileExpiredPanelVotes triggers replacement
    {
      const { snap, clock, machine } = make500UsRemoteFixture('esc_71_imp4_exact');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp4_a')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);

      const s0 = machine.state.panelSeats[0]!;
      const s1 = machine.state.panelSeats[1]!;
      const s2 = machine.state.panelSeats[2]!;
      if (s0.seatStatus !== 'active' || s1.seatStatus !== 'active' || s2.seatStatus !== 'active') {
        throw new Error('expected active');
      }
      expect(s0.voteDeadlineMs).toBe(T0 + 144 * HOUR_MS);

      // Exact T+144h accepted for seat 0
      clock.setMs(T0 + 144 * HOUR_MS);
      expect(voteWithProof(machine, s0.caseViewToken, 5000).ok).toBe(true);

      // T+144h + 1ms rejected for seat 1 (and T+145h rejected)
      clock.setMs(T0 + 144 * HOUR_MS + 1);
      expect(voteWithProof(machine, s1.caseViewToken, 5000)).toEqual({
        ok: false,
        reason: 'seat_vote_deadline_expired',
      });
      clock.setMs(T0 + 145 * HOUR_MS);
      expect(voteWithProof(machine, s1.caseViewToken, 5000)).toEqual({
        ok: false,
        reason: 'seat_vote_deadline_expired',
      });

      // Reconcile expired votes vacates only unvoted expired seats (seat 1 & 2) and invites replacements!
      const rec = machine.reconcileExpiredPanelVotes();
      expect(rec.ok).toBe(true);
      expect(rec.replacementOutcome).toBe('inviting');
      expect(machine.state.panelSeats[0]!.seatStatus).toBe('active');
      expect(machine.state.panelSeats[0]!.voteBps).toBe(5000);
      expect(machine.state.panelSeats[0]!.voteDeadlineMs).toBe(T0 + 144 * HOUR_MS); // unaffected seat unchanged!
      acceptAllPendingInvitations(machine);

      // Replacement seats seated at T+145h get min(145h+24h, 168h) = T+168h (capped by disputeDeadlineMs!)
      const newS1 = machine.state.panelSeats[1]!;
      if (newS1.seatStatus !== 'active') throw new Error('expected replaced active');
      expect(newS1.voteDeadlineMs).toBe(T0 + 168 * HOUR_MS);
      expect(voteWithProof(machine, newS1.caseViewToken, 5000).ok).toBe(true);
      expect(machine.state.status).toBe('disputed_pending_receipt');
    }

    // 4b. Early completion at T+60h sets voteDeadlineMs = T+84h; new evidence at T+65h restores T+144h;
    //     replacement seated at T+130h gets T+154h without resetting unaffected seats (T+144h)
    {
      const { snap, clock, machine } = make500UsRemoteFixture('esc_71_imp4_dynamic');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp4_b')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);

      clock.setMs(T0 + 60 * HOUR_MS);
      expect(machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', 0).ok).toBe(true);
      expect(machine.state.panelSeats[0]!.voteDeadlineMs).toBe(T0 + 84 * HOUR_MS);

      clock.setMs(T0 + 65 * HOUR_MS);
      expect(machine.submitEvidence({ party: 'hirer', evidenceRef: 'ev_late_dyn', summary: 'Voids waiver' }).ok).toBe(
        true,
      );
      expect(machine.state.panelSeats[0]!.voteDeadlineMs).toBe(T0 + 144 * HOUR_MS);

      clock.setMs(T0 + 130 * HOUR_MS);
      expect(machine.recusePanelSeat('seat_3').replacementOutcome).toBe('inviting');
      acceptAllPendingInvitations(machine);
      expect(machine.state.panelSeats[0]!.voteDeadlineMs).toBe(T0 + 144 * HOUR_MS);
      expect(machine.state.panelSeats[2]!.voteDeadlineMs).toBe(T0 + 154 * HOUR_MS);
    }
  });

  it('Important 5 (O4.9 amendment): opens 3rd-seat compensation-only window immediately on 2-of-3 establishment while receipt is pending, survives restart & delayed receipt, and pays 0 on timeout win', () => {
    // 5a. 2 matching votes at 121h -> 3rd seat votes at 122h while receipt pending -> restart -> receipt observed at 145h -> 500 + 10 + 3x5!
    {
      const { snap, clock, chain, thread, directory, machine } = make500UsRemoteFixture('esc_71_imp5_pending');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp5_a')).ok).toBe(true);
      expect(machine.openDispute('worker').ok).toBe(true);
      clock.setMs(T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);
      clock.setMs(T0 + 121 * HOUR_MS);

      const s0 = machine.state.panelSeats[0]!;
      const s1 = machine.state.panelSeats[1]!;
      const s2 = machine.state.panelSeats[2]!;
      if (s0.seatStatus !== 'active' || s1.seatStatus !== 'active' || s2.seatStatus !== 'active') {
        throw new Error('expected active');
      }

      expect(voteWithProof(machine, s0.caseViewToken, 10000).ok).toBe(true);
      const v2 = voteWithProof(machine, s1.caseViewToken, 10000);
      expect(v2.ok).toBe(true);
      expect(machine.state.status).toBe('disputed_pending_receipt');
      // Seats 0 & 1 revoked immediately; Seat 2 retains narrow frozen-record access while receipt is pending!
      expect(thread.readAsSeat(s0.caseViewToken, clock.nowMs()).allowed).toBe(false);
      expect(thread.readAsSeat(s2.caseViewToken, clock.nowMs()).allowed).toBe(true);

      // Seat 2 casts dissenting compensation-only vote at 122h while receipt is STILL pending!
      clock.setMs(T0 + 122 * HOUR_MS);
      const p2 = createSimulatedVoteProof(
        snap.escrowId,
        s2.seatLabel,
        s2.caseViewToken,
        machine.state.evidenceRecordRevision,
        machine.state.evidenceRecordDigest,
      );
      expect(machine.castCompensationOnlyVote({ caseViewToken: s2.caseViewToken, shareBps: 0, proof: p2 }).ok).toBe(
        true,
      );
      // Access revoked immediately after voting; identical repeat is idempotent, conflicting repeat rejected; cannot release payout before confirmed settlement!
      expect(thread.readAsSeat(s2.caseViewToken, clock.nowMs()).allowed).toBe(false);
      expect(machine.castCompensationOnlyVote({ caseViewToken: s2.caseViewToken, shareBps: 0, proof: p2 })).toEqual({
        ok: true,
      });
      expect(machine.castCompensationOnlyVote({ caseViewToken: s2.caseViewToken, shareBps: 5000, proof: p2 })).toEqual({
        ok: false,
        reason: 'vote_already_cast',
      });
      expect(machine.finalizePanelSeatRewards()).toEqual({ ok: false, reason: 'panel_settlement_not_confirmed' });

      // Restart while receipt is still unobserved; ruling mined at 123h, observed late at 145h (past 144h!)
      const { restoredMachine: r, restoredChain: rc } = restartAll(machine, clock, directory, thread, chain);
      rc.includeTx(v2.txId!, T0 + 123 * HOUR_MS);
      clock.setMs(T0 + 145 * HOUR_MS);
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('resolved_panel');
      expect(r.state.verifiedWorkerShareBps).toBe(10000); // Dissenting 3rd vote never altered decision!
      expect(r.state.finalLedger?.workerCredit).toBe(500_000_000n);
      expect(r.state.finalLedger?.feePayeeCredit).toBe(10_000_000n);
      expect(r.finalizePanelSeatRewards().ok).toBe(true);
      expect(r.state.resolverRewardLedger?.paidToArbiters).toBe(15_000_000n); // 3 x 5 USDC
      expect(r.state.resolverRewardLedger?.unearnedReturnedToRefundTo).toBe(0n);
      // Idempotent repeat cannot double-pay
      expect(r.finalizePanelSeatRewards().ok).toBe(true);
      expect(r.state.resolverRewardLedger?.paidToArbiters).toBe(15_000_000n);
    }

    // 5b. Pending ruling never mines; worker-protective timeout wins on chain -> 0 panel fee released!
    {
      const { snap, clock, chain, machine } = make500UsRemoteFixture('esc_71_imp5_timeout_wins');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp5_b')).ok).toBe(true);
      expect(machine.openDispute('worker').ok).toBe(true);
      clock.setMs(T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);
      clock.setMs(T0 + 121 * HOUR_MS);
      const s0 = machine.state.panelSeats[0]!;
      const s1 = machine.state.panelSeats[1]!;
      const s2 = machine.state.panelSeats[2]!;
      if (s0.seatStatus !== 'active' || s1.seatStatus !== 'active' || s2.seatStatus !== 'active') {
        throw new Error('expected active');
      }
      expect(voteWithProof(machine, s0.caseViewToken, 0).ok).toBe(true);
      expect(voteWithProof(machine, s1.caseViewToken, 0).ok).toBe(true);
      const p2 = createSimulatedVoteProof(
        snap.escrowId,
        s2.seatLabel,
        s2.caseViewToken,
        machine.state.evidenceRecordRevision,
        machine.state.evidenceRecordDigest,
      );
      expect(machine.castCompensationOnlyVote({ caseViewToken: s2.caseViewToken, shareBps: 0, proof: p2 }).ok).toBe(
        true,
      );

      // Worker timeout wins after T+168h
      const deadline = machine.state.disputeDeadlineMs!;
      chain.submitAndIncludeDirectTimeoutClaim({
        escrowId: snap.escrowId,
        disputeDeadlineMs: deadline,
        includedAtMs: deadline + 1_000,
        timeoutLedger: buildTimeoutLedger(snap),
      });
      clock.setMs(deadline + 2_000);
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('timed_out_worker_paid');
      expect(machine.state.finalLedger?.panelFeeCredit).toBe(0n);
      expect(machine.state.resolverRewardLedger).toBeNull();
      expect(machine.finalizePanelSeatRewards()).toEqual({ ok: false, reason: 'panel_settlement_not_confirmed' });
    }
  });

  it('Important 6 (O1): keeps quote preview read-only on entity waiver clock across rejected, expired, abandoned, repeated & concurrent quotes until first authoritative funding', () => {
    const registry = new MutableMarketPolicyRegistry();
    const waivers = new HiringEntityWaiverTracker();

    // 1. Rejected quote (501 bps deposit override) throws and NEVER starts the clock
    expect(() =>
      freezeMarketQuote(registry, {
        escrowId: 'esc_q_bad',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'h1',
        hiringEntityId: 'entity_71',
        waiverTracker: waivers,
        workerId: 'w1',
        jobStartTimeMs: T0,
        quoteNowMs: T0,
        disputeDepositBpsOverride: 501,
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      }),
    ).toThrow(/dispute_deposit_exceeds_immutable_cap/);
    expect(waivers.getFirstFundedAtMs('entity_71')).toBeUndefined();

    // 2. Abandoned, expired, repeated, and concurrent quotes do NOT start the clock
    const q1 = freezeMarketQuote(registry, {
      escrowId: 'esc_q_abandoned',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'h1',
      hiringEntityId: 'entity_71',
      waiverTracker: waivers,
      workerId: 'w1',
      jobStartTimeMs: T0 + HOUR_MS,
      quoteNowMs: T0 + HOUR_MS,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    const q2 = freezeMarketQuote(registry, {
      escrowId: 'esc_q_concurrent',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'h2_other_acct',
      hiringEntityId: 'entity_71',
      waiverTracker: waivers,
      workerId: 'w2',
      jobStartTimeMs: T0 + HOUR_MS,
      quoteNowMs: T0 + HOUR_MS,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    expect(q1.waiverApplied).toBe(true);
    expect(q2.waiverApplied).toBe(true);
    expect(waivers.getFirstFundedAtMs('entity_71')).toBeUndefined();

    // 3. Genuine quote 31 days later STILL gets the 30-day waiver (deposit still 3% = 15 USDC)!
    const day31 = T0 + 31 * DAY_MS;
    const genuine = freezeMarketQuote(registry, {
      escrowId: 'esc_q_genuine',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'h1',
      hiringEntityId: 'entity_71',
      waiverTracker: waivers,
      workerId: 'w1',
      jobStartTimeMs: day31,
      quoteNowMs: day31,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    expect(genuine.waiverApplied).toBe(true);
    expect(genuine.protocolFeeBps).toBe(0);
    expect(genuine.disputeDepositFunded).toBe(15_000_000n);

    // 4. Authoritative funding (works for OneOff or Recurring) starts the single 30-day entity clock ONCE
    const funded = confirmEscrowFunded(waivers, { snapshot: genuine, fundedAtMs: day31 });
    expect(funded).toEqual({ ok: true, waiverApplied: true });
    expect(waivers.getFirstFundedAtMs('entity_71')).toBe(day31);

    // Exact day31 + 30d still waived; day31 + 30d + 1ms pays 2% (across accounts & kinds)
    const atEnd = freezeMarketQuote(registry, {
      escrowId: 'esc_q_at_30d',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'h2_other_acct',
      hiringEntityId: 'entity_71',
      waiverTracker: waivers,
      workerId: 'w2',
      jobStartTimeMs: day31 + 30 * DAY_MS,
      quoteNowMs: day31 + 30 * DAY_MS,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    expect(atEnd.waiverApplied).toBe(true);

    const pastEnd = freezeMarketQuote(registry, {
      escrowId: 'esc_q_past_30d',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'h2_other_acct',
      hiringEntityId: 'entity_71',
      waiverTracker: waivers,
      workerId: 'w2',
      jobStartTimeMs: day31 + 30 * DAY_MS + 1,
      quoteNowMs: day31 + 30 * DAY_MS + 1,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    expect(pastEnd.waiverApplied).toBe(false);
    expect(pastEnd.protocolFeeBps).toBe(200);
    expect(pastEnd.protocolFeeFunded).toBe(10_000_000n);
  });

  it('Important 7 (P1): enforces full PhaseConfirmationRecord validation in active witnessCheckIn & witnessCheckOut for remote and on-site lifecycles, rejecting zero/raw/reused/wrong-phase/AI/linked-phone records', () => {
    // 7a. Remote lifecycle: rejects invalid/zero/reused/wrong-phase/wrong-terms/AI records, succeeds on valid single-tap
    {
      const { snap, clock, chain, thread, directory, machine } = make500UsRemoteFixture('esc_71_imp7_remote');
      expect(machine.witnessCheckIn(ZERO_BYTES32)).toEqual({
        ok: false,
        reason: 'invalid_or_missing_phase_confirmation',
      });
      expect(machine.witnessCheckIn('0xin')).toEqual({
        ok: false,
        reason: 'invalid_or_missing_phase_confirmation',
      });

      const validIn = buildValidPhaseConfirmation(snap, 'check_in', 'conf_rem_in_1');
      // All-zero digest rejected
      expect(machine.witnessCheckIn({ ...validIn, digest: ZERO_BYTES32 })).toEqual({
        ok: false,
        reason: 'zero_or_malformed_confirmation_digest',
      });
      // Wrong phase rejected
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_out', 'conf_wrong_phase'))).toEqual({
        ok: false,
        reason: 'confirmation_phase_mismatch',
      });
      // Wrong escrowId rejected
      expect(machine.witnessCheckIn({ ...validIn, escrowId: 'other_escrow' })).toEqual({
        ok: false,
        reason: 'confirmation_escrow_mismatch',
      });
      // Wrong termsHash rejected
      expect(machine.witnessCheckIn({ ...validIn, termsHash: `0x${'11'.repeat(32)}` })).toEqual({
        ok: false,
        reason: 'confirmation_terms_mismatch',
      });
      // AI/auto actor rejected
      expect(machine.witnessCheckIn({ ...validIn, actorKind: 'ai_bot' })).toEqual({
        ok: false,
        reason: 'ai_or_automatic_confirmation_forbidden',
      });

      // Valid remote check-in succeeds
      expect(machine.witnessCheckIn(validIn).ok).toBe(true);

      // Restart preserves usedConfirmationIds & usedConfirmationDigests!
      const { restoredMachine: r } = restartAll(machine, clock, directory, thread, chain);
      // Reusing check-in confirmationId or digest on check-out is rejected
      expect(r.witnessCheckOut({ ...validIn, phase: 'check_out' })).toEqual({
        ok: false,
        reason: 'duplicate_confirmation_id',
      });
      // Valid remote check-out completes cleanly
      const validOut = buildValidPhaseConfirmation(snap, 'check_out', 'conf_rem_out_1', { actorKind: 'witness' });
      expect(r.witnessCheckOut(validOut).ok).toBe(true);
      expect(r.state.status).toBe('completed_clean');
      expect(r.state.finalLedger?.workerCredit).toBe(500_000_000n);
      assertConservation(snap, r.state.finalLedger!);
    }

    // 7b. On-site lifecycle: requires signed worker QR from phrase-authorized phone (linked phone & remote tap rejected)
    {
      const { snap, machine } = make500UsRemoteFixture('esc_71_imp7_onsite', {
        workPlace: { kind: 'onsite', jobCountry: 'US', caseLanguage: 'en', coarseAreaRings: ['muni:austin', 'country:US'] },
      });
      const validQrIn = buildValidPhaseConfirmation(snap, 'check_in', 'conf_qr_in_1');
      // Remote tap on on-site rejected
      expect(machine.witnessCheckIn({ ...validQrIn, method: 'remote_single_tap' })).toEqual({
        ok: false,
        reason: 'onsite_signed_qr_mandatory',
      });
      // Linked phone rejected (P2 A)
      expect(
        machine.witnessCheckIn(
          buildValidPhaseConfirmation(snap, 'check_in', 'conf_qr_linked', { workerDeviceKind: 'linked_phone' }),
        ),
      ).toEqual({
        ok: false,
        reason: 'linked_phone_cannot_sign_onsite_qr_grant',
      });
      expect(machine.witnessCheckIn(validQrIn).ok).toBe(true);
      expect(machine.witnessCheckOut(buildValidPhaseConfirmation(snap, 'check_out', 'conf_qr_out_1')).ok).toBe(true);
      expect(machine.state.status).toBe('completed_clean');
    }
  });

  it('Important 8 (O4.1, O4.7, O4.8, O4.12): separates incomplete observations from shortage, runs 15m/2h invitation lifecycle & single-case capacity across restart, requires verifyShortageRecord before fallback, and enforces mandatory vote proofs', () => {
    // 8a. Missing/inconsistent candidate qualification observations -> retryable_outage (NEVER shortage!)
    {
      const { snap } = make500UsRemoteFixture('esc_71_imp8_incomplete');
      const malformed = Array.from({ length: 12 }, (_, i) =>
        makeCandidate(`m${i}`, i === 0 ? { ageYears: Number.NaN } : undefined),
      );
      const res = selectDomesticPanel({
        directory: { lookup: () => ({ ok: true, candidates: malformed }) },
        snapshot: snap,
        nowMs: T0 + 1_000,
        rng: createSeededSimulationRng(1),
      });
      expect(res).toEqual({
        outcome: 'retryable_outage',
        reason: 'incomplete_candidate_observations',
      });
    }

    // 8b. Invitation lifecycle: 15m expiry (ignored disables availability), unpenalized decline promotes reserve,
    //     single-case ActiveCaseCapacityTracker blocks 2nd concurrent case across restart, notification outage stays retryable
    {
      let notifyFail = false;
      const sharedCapacity = new ActiveCaseCapacityTracker();
      const { snap, clock, chain, thread, directory, machine } = make500UsRemoteFixture('esc_71_imp8_invites', {
        capacityTracker: sharedCapacity,
        notificationFailure: () => notifyFail,
      });
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'c_imp8_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      clock.setMs(T0 + 48 * HOUR_MS + 1);

      // Notification outage stays retryable (never shortage)
      notifyFail = true;
      expect(machine.beginAdjudication()).toEqual({ ok: false, reason: 'retryable_outage:notification_failure' });
      expect(machine.state.status).toBe('disputed_seating_retry');
      expect(machine.state.authorityMode).toBe('none');

      // Recover -> enters disputed_panel_inviting with 3 primary invitations (15m expiry each) + 3 reserves
      notifyFail = false;
      expect(machine.beginAdjudication().ok).toBe(true);
      expect(machine.state.status).toBe('disputed_panel_inviting');
      expect(machine.state.activeInvitations).toHaveLength(3);
      expect(machine.state.panelReserveIds).toHaveLength(3);

      const inv0 = machine.state.activeInvitations[0]!;
      const inv1 = machine.state.activeInvitations[1]!;
      const inv2 = machine.state.activeInvitations[2]!;

      // Impartiality declaration mandatory
      expect(machine.acceptPanelInvitation({ candidateId: inv0.candidateId, impartialityDeclared: false })).toEqual({
        ok: false,
        reason: 'impartiality_declaration_required',
      });
      // Slot 0 accepts -> acquires single-case capacity
      expect(machine.acceptPanelInvitation({ candidateId: inv0.candidateId, impartialityDeclared: true }).ok).toBe(
        true,
      );
      expect(sharedCapacity.hasActiveCase(inv0.personId)).toBe(true);
      expect(sharedCapacity.acquireSeat(inv0.personId, 'other_concurrent_escrow')).toBe(false);

      // Slot 1 declines without penalty -> promotes Reserve #1!
      expect(machine.declinePanelInvitation(inv1.candidateId).ok).toBe(true);
      expect(sharedCapacity.isAvailabilityDisabled(inv1.personId)).toBe(false);
      const promoted1 = machine.state.activeInvitations.find(
        (i) => i.seatSlotIndex === 1 && i.response === 'pending',
      )!;
      expect(promoted1.role).toBe('reserve');

      // Restart during disputed_panel_inviting preserves active invitations, accepted capacity & reserve queue!
      const { restoredMachine: r } = restartAll(machine, clock, directory, thread, chain);
      expect(r.state.status).toBe('disputed_panel_inviting');
      expect(r.capacityTracker.hasActiveCase(inv0.personId)).toBe(true);

      // Slot 2 ignores invite past 15m -> availability disabled & Reserve #2 promoted!
      clock.setMs(inv2.expiresAtMs + 1);
      expect(r.reconcilePanelInvitations().ok).toBe(true);
      expect(r.capacityTracker.isAvailabilityDisabled(inv2.personId)).toBe(true);

      // Accept remaining 2 reserves -> panel seats!
      acceptAllPendingInvitations(r);
      expect(r.state.status).toBe('disputed_panel_voting');
      expect(r.state.panelSeats).toHaveLength(3);

      // Mandatory VoteEligibilityProof in normal path: missing proof fails closed
      clock.setMs(r.state.rebuttalDeadlineMs! + 1);
      const active0 = r.state.panelSeats[0]!;
      if (active0.seatStatus !== 'active') throw new Error('expected active');
      expect(r.castPanelVote({ caseViewToken: active0.caseViewToken, shareBps: 5000 })).toEqual({
        ok: false,
        reason: 'missing_or_invalid_vote_proof',
      });
    }

    // 8c. Standalone verifyShortageRecord rejects forged/unhealthy/specialist-only/incomplete records
    //     and accepts authentic nationwide (<12) shortage; missing specialist alone NEVER triggers fallback!
    {
      const { snap } = make500UsRemoteFixture('esc_71_imp8_verifier');
      const baseValid: ShortageRecord = {
        policyVersion: snap.policyVersion,
        resolverPolicyCommit: snap.resolverPolicyCommit,
        targetCountry: 'US',
        requiredLanguage: 'en',
        requiredMinimumCandidates: 12,
        stageAggregateCounts: [{ stageIndex: 0, eligibleCount: 11 }],
        formationStartedAtMs: T0 + 48 * HOUR_MS,
        formationDeadlineMs: T0 + 50 * HOUR_MS,
        formationAttempts: 1,
        missingObservationCount: 0,
        specialistOnlyShortfall: false,
        invitationAttempts: [],
        serviceHealth: {
          directoryHealthy: true,
          randomnessHealthy: true,
          notificationsHealthy: true,
          observationsComplete: true,
        },
        recordedAtMs: T0 + 48 * HOUR_MS,
        infrastructureHealthy: true,
        reason: 'confirmed_nationwide_below_12',
      };
      expect(verifyShortageRecord(baseValid, snap)).toEqual({ valid: true });
      expect(verifyShortageRecord({ ...baseValid, specialistOnlyShortfall: true }, snap).valid).toBe(false);
      expect(verifyShortageRecord({ ...baseValid, missingObservationCount: 1 }, snap).valid).toBe(false);
      expect(
        verifyShortageRecord(
          { ...baseValid, serviceHealth: { ...baseValid.serviceHealth, notificationsHealthy: false } },
          snap,
        ).valid,
      ).toBe(false);
      expect(
        verifyShortageRecord({ ...baseValid, stageAggregateCounts: [{ stageIndex: 0, eligibleCount: 12 }] }, snap)
          .valid,
      ).toBe(false);

      // Authentic nationwide shortage (11 candidates) -> verified Safe fallback
      const { snap: s11, clock: c11, machine: m11 } = make500UsRemoteFixture('esc_71_imp8_short11', {
        directory: make12UsDirectory(11),
      });
      expect(m11.witnessCheckIn(buildValidPhaseConfirmation(s11, 'check_in', 'c_imp8_11')).ok).toBe(true);
      expect(m11.openDispute('hirer').ok).toBe(true);
      c11.setMs(T0 + 48 * HOUR_MS + 1);
      expect(m11.beginAdjudication().ok).toBe(true);
      expect(m11.state.status).toBe('disputed_safe_review');
      expect(m11.state.authorityMode).toBe('safe_fallback_locked');
      expect(m11.state.shortageRecord).not.toBeNull();
      expect(verifyShortageRecord(m11.state.shortageRecord!, s11)).toEqual({ valid: true });

      // Missing specialist alone (12 generalists) NEVER triggers Safe fallback -> invites 3 generalists with disclosure!
      const generalists = Array.from({ length: 12 }, (_, i) => makeCandidate(`g${i}`, { verifiedSpecialties: [] }));
      const { snap: sGen, clock: cGen, machine: mGen } = make500UsRemoteFixture('esc_71_imp8_gen_only', {
        directory: make12UsDirectory(12, generalists),
      });
      expect(mGen.witnessCheckIn(buildValidPhaseConfirmation(sGen, 'check_in', 'c_imp8_gen')).ok).toBe(true);
      expect(mGen.openDispute('hirer').ok).toBe(true);
      cGen.setMs(T0 + 48 * HOUR_MS + 1);
      expect(mGen.beginAdjudication().ok).toBe(true);
      expect(mGen.state.status).toBe('disputed_panel_inviting');
      expect(mGen.state.authorityMode).toBe('panel_active');
    }
  });
});
