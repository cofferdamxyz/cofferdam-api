// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Slice 7.2 regression suite closing the 5 remaining arbitration simulation findings.
// Fixture baseline: 500 USDC US remote OneOff (525 USDC total, no waiver, 12 candidates, fake clock).
// Exercises direct calls, restored JSON snapshots, monotonic-clock & terminal-state invariants.
// Self-contained, synthetic, offline. Zero private workspace imports. VERDICT: BLOCK DEPLOY.

import { describe, expect, it } from 'vitest';

import { FakeCaseThreadSink } from './caseThreadSink.ts';
import { WORK_ESCROW_QUOTE_FIELDS, WORK_ESCROW_TERMS_FIELDS } from './interfaceFixtures.ts';
import { MutableMarketPolicyRegistry, freezeMarketQuote } from './marketQuote.ts';
import {
  ActiveCaseCapacityTracker,
  PANEL_TIMING_MS,
  buildInvitePreview,
  createSeededSimulationRng,
  selectDomesticPanel,
  verifyShortageRecord,
} from './panelSelector.ts';
import {
  ALLOWED_PUBLIC_ONE_OFF_SCHEDULING_FIELDS,
  buildValidPhaseConfirmation,
} from './recurringLifecycle.ts';
import { FakeEscrowSettlementChain, createSimulatedAgreementAuth } from './settlementChain.ts';
import {
  ArbitrationPilotMachine,
  assertConservation,
  computeExpectedDisputeLedger,
  createPilotCase,
  createSimulatedVoteProof,
  deserializePilotCase,
  serializePilotCase,
} from './stateMachine.ts';
import {
  createFakeClock,
  type ArbiterCandidate,
  type CandidateDirectory,
  type CountryCode,
  type FakeClock,
  type ResolverPhase,
  type WorkPlaceFrozen,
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
    privateAddress: `0x${id.replace(/[^a-f0-9]/gi, '').padEnd(40, 'd').slice(0, 40)}`,
    ...overrides,
  };
}

function make12Directory(candidates?: readonly ArbiterCandidate[]): CandidateDirectory {
  const pool = candidates ?? Array.from({ length: 12 }, (_, i) => makeCandidate(`c${i + 1}`));
  return {
    lookup: (q) => ({
      ok: true,
      candidates:
        q.nowMs === undefined
          ? pool
          : pool.map((c) => ({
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
    readonly marketCountry?: CountryCode;
    readonly payAmount?: bigint;
    readonly resolverPhase?: ResolverPhase;
    readonly workPlace?: WorkPlaceFrozen;
    readonly directory?: CandidateDirectory;
    readonly capacityTracker?: ActiveCaseCapacityTracker;
    readonly notificationFailure?: () => boolean;
    readonly randomnessUnavailable?: () => boolean;
  },
) {
  const registry = new MutableMarketPolicyRegistry();
  const snap = freezeMarketQuote(registry, {
    escrowId,
    marketCountry: options?.marketCountry ?? 'US',
    payAmount: options?.payAmount ?? 500_000_000n,
    funderId: 'hirer_1',
    refundToId: 'refund_1',
    workerId: 'worker_1',
    jobStartTimeMs: T0,
    resolverPhase: options?.resolverPhase ?? 'post_launch_panel_with_safe_fallback',
    workPlace: options?.workPlace ?? { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
  });
  const clock = createFakeClock(T0);
  const chain = new FakeEscrowSettlementChain();
  const thread = new FakeCaseThreadSink(escrowId);
  const directory = options?.directory ?? make12Directory();
  const capacityTracker = options?.capacityTracker ?? new ActiveCaseCapacityTracker();
  const machine = new ArbitrationPilotMachine(createPilotCase(snap), {
    clock,
    directory,
    thread,
    authorizedSafeSigners: SAFE_SIGNERS,
    chain,
    capacityTracker,
    rng: createSeededSimulationRng(72),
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

function restartAll(
  machine: ArbitrationPilotMachine,
  clock: FakeClock,
  directory: CandidateDirectory,
  thread: FakeCaseThreadSink,
  chain: FakeEscrowSettlementChain,
  options?: {
    readonly capacityTracker?: ActiveCaseCapacityTracker;
    readonly notificationFailure?: () => boolean;
    readonly randomnessUnavailable?: () => boolean;
  },
) {
  const restoredChain = FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState());
  const restoredThread = FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState());
  const restoredMachine = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
    clock,
    directory,
    thread: restoredThread,
    authorizedSafeSigners: SAFE_SIGNERS,
    chain: restoredChain,
    ...(options?.capacityTracker ? { capacityTracker: options.capacityTracker } : {}),
    ...(options?.notificationFailure ? { notificationFailure: options.notificationFailure } : {}),
    ...(options?.randomnessUnavailable ? { randomnessUnavailable: options.randomnessUnavailable } : {}),
    rng: createSeededSimulationRng(72),
  });
  return { restoredMachine, restoredChain, restoredThread };
}

describe('Slice 7.2 — Five remaining arbitration simulation findings', () => {
  it('Finding 1 (O7, O5): external agreement has priority over panel & Safe rulings (cold cache, stale nonce, RPC ambiguity, exact 50h vs +1ms, chain inclusion revert, evidence still open)', () => {
    // 1a. Cold cache external registration on Panel path + evidence collection + RPC ambiguity + direct chain ruling revert at <=50h + external agreement win
    {
      const { snap, clock, chain, thread, directory, machine } = makeFixture('esc_72_f1_panel_cold');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f1a_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);

      // Register timely 75% bilateral agreement directly on chain without populating machine cache
      advanceClockMonotonic(clock, T0 + 47 * HOUR_MS);
      const auth1 = buildAgreementAuth(machine, 7500, 1, machine.state.agreementExecutionDeadlineMs!);
      expect(
        chain.registerAgreementOnChain({
          agreement: { ...auth1, workerShareBps: 7500, agreementNonce: 1, funderId: snap.funderId, workerId: snap.workerId },
          includedAtMs: T0 + 47 * HOUR_MS,
          settlementDeadlineMs: machine.state.settlementDeadlineMs!,
          executionDeadlineMs: machine.state.agreementExecutionDeadlineMs!,
        }).ok,
      ).toBe(true);
      expect(machine.state.registeredAgreement).toBeNull();

      // Supersede directly on chain with nonce 2 (25%) at 47.5h (tests stale nonce + cold cache!)
      advanceClockMonotonic(clock, T0 + 47 * HOUR_MS + 30 * MIN_MS);
      const auth2 = buildAgreementAuth(machine, 2500, 2, machine.state.agreementExecutionDeadlineMs!);
      expect(
        chain.registerAgreementOnChain({
          agreement: { ...auth2, workerShareBps: 2500, agreementNonce: 2, funderId: snap.funderId, workerId: snap.workerId },
          includedAtMs: clock.nowMs(),
          settlementDeadlineMs: machine.state.settlementDeadlineMs!,
          executionDeadlineMs: machine.state.agreementExecutionDeadlineMs!,
        }).ok,
      ).toBe(true);

      advanceClockMonotonic(clock, T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);
      expect(machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', 0).ok).toBe(true);

      // Evidence collection continues during grace even with external agreement active
      expect(
        machine.submitEvidence({ party: 'worker', evidenceRef: 'ev_f1_grace', summary: 'Evidence during grace' }).ok,
      ).toBe(true);
      expect(machine.authorizeEarlyCompletion('hirer', 1).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', 1).ok).toBe(true);

      const s0 = machine.state.panelSeats[0]!;
      if (s0.seatStatus !== 'active') throw new Error('expected active');
      // Authoritative chain check blocks panel vote (even with cold cache!) and syncs latest nonce 2
      expect(machine.hasBlockingPendingAgreement(clock.nowMs())).toBe(true);
      expect(voteWithProof(machine, s0.caseViewToken, 10000)).toEqual({
        ok: false,
        reason: 'pending_mutual_agreement_blocks_adjudication',
      });
      expect(machine.state.registeredAgreement?.agreementNonce).toBe(2);

      // Independent on-chain priority: a competing panel_ruling tx submitted directly to chain reverts at <= T+50h!
      const competingTx = chain.submitTx({
        escrowId: snap.escrowId,
        kind: 'panel_ruling',
        targetStatus: 'resolved_panel',
        workerShareBps: 10000,
        ledger: computeExpectedDisputeLedger(snap, 'resolved_panel', 10000),
        disputeDeadlineMs: machine.state.disputeDeadlineMs!,
        submittedAtMs: T0 + 49 * HOUR_MS,
      });
      expect(chain.includeTx(competingTx, T0 + 50 * HOUR_MS)).toEqual({
        status: 'included_reverted',
        includedAtMs: T0 + 50 * HOUR_MS,
        revertReason: 'pending_agreement_has_priority',
      });

      // RPC ambiguity fails closed on restored snapshot
      const { restoredMachine: r, restoredChain: rc } = restartAll(machine, clock, directory, thread, chain);
      advanceClockMonotonic(clock, T0 + 50 * HOUR_MS); // exact T+50h inclusive
      rc.setAmbiguousAgreementRead(snap.escrowId, true);
      expect(voteWithProof(r, s0.caseViewToken, 10000)).toEqual({
        ok: false,
        reason: 'ambiguous_agreement_state_read',
      });
      expect(r.state.status).toBe('disputed_settlement_uncertain');

      // Recover RPC -> external agreement execution at exact T+50h wins and pays latest nonce 2 (25% = 125 USDC)!
      rc.setAmbiguousAgreementRead(snap.escrowId, false);
      const extWin = rc.submitAndIncludeExternalAgreementExecution({
        escrowId: snap.escrowId,
        submittedAtMs: T0 + 50 * HOUR_MS,
        includedAtMs: T0 + 50 * HOUR_MS,
      });
      expect(extWin.inclusion.status).toBe('included_success');
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('settled_by_agreement');
      expect(r.state.verifiedWorkerShareBps).toBe(2500);
      expect(r.state.finalLedger?.workerCredit).toBe(125_000_000n);
      assertConservation(snap, r.state.finalLedger!);
    }

    // 1b. Safe path: cold cache external registration blocks Safe at exact T+50h; at T+50h+1ms unexecuted agreement expires and Safe ruling settles!
    {
      const { snap, clock, chain, machine } = makeFixture('esc_72_f1_safe_cold', {
        resolverPhase: 'launch_safe_only',
      });
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f1b_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);

      advanceClockMonotonic(clock, T0 + 47 * HOUR_MS);
      const auth = buildAgreementAuth(machine, 5000, 1, machine.state.agreementExecutionDeadlineMs!);
      expect(
        chain.registerAgreementOnChain({
          agreement: { ...auth, workerShareBps: 5000, agreementNonce: 1, funderId: snap.funderId, workerId: snap.workerId },
          includedAtMs: T0 + 47 * HOUR_MS,
          settlementDeadlineMs: machine.state.settlementDeadlineMs!,
          executionDeadlineMs: machine.state.agreementExecutionDeadlineMs!,
        }).ok,
      ).toBe(true);

      advanceClockMonotonic(clock, T0 + 50 * HOUR_MS); // exact 50h inclusive
      expect(machine.beginAdjudication().ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', 0).ok).toBe(true);

      expect(
        machine.approveSafeRuling({ signerId: 'safe-signer-1', role: 'safe_signer', workerShareBps: 10000 }),
      ).toEqual({
        ok: false,
        reason: 'pending_mutual_agreement_blocks_adjudication',
      });

      // Strictly after 50h (50h + 1ms): unexecuted agreement expired -> Safe ruling now allowed and succeeds on chain!
      advanceClockMonotonic(clock, T0 + 50 * HOUR_MS + 1);
      expect(
        machine.approveSafeRuling({ signerId: 'safe-signer-1', role: 'safe_signer', workerShareBps: 10000 }).ok,
      ).toBe(true);
      const s2 = machine.approveSafeRuling({ signerId: 'safe-signer-2', role: 'safe_signer', workerShareBps: 10000 });
      expect(s2.ok).toBe(true);
      expect(chain.includeTx(s2.txId!, clock.nowMs()).status).toBe('included_success');
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('resolved_safe');
      expect(machine.state.finalLedger?.workerCredit).toBe(500_000_000n);
      assertConservation(snap, machine.state.finalLedger!);
    }
  });

  it('Finding 2 (O7, O4.11): terminal settlement cancels pending invitations & reserves for 0, 1, and 2 prior acceptances, releases capacity, rejects stale callbacks across restart, and preserves O4.9 panel exception', () => {
    for (const priorAcceptCount of [0, 1, 2] as const) {
      const sharedCapacity = new ActiveCaseCapacityTracker();
      const { snap, clock, chain, thread, directory, machine } = makeFixture(`esc_72_f2_prior_${priorAcceptCount}`, {
        capacityTracker: sharedCapacity,
      });
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', `f2_in_${priorAcceptCount}`)).ok).toBe(
        true,
      );
      expect(machine.openDispute('hirer').ok).toBe(true);

      advanceClockMonotonic(clock, T0 + 47 * HOUR_MS);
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

      advanceClockMonotonic(clock, T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      const invites = [...machine.state.activeInvitations];
      expect(invites).toHaveLength(3);

      for (let i = 0; i < priorAcceptCount; i += 1) {
        expect(
          machine.acceptPanelInvitation({ candidateId: invites[i]!.candidateId, impartialityDeclared: true }).ok,
        ).toBe(true);
        expect(sharedCapacity.hasActiveCase(invites[i]!.personId)).toBe(true);
      }

      // Execute & include registered mutual agreement -> terminal settled_by_agreement
      const exec = machine.executeRegisteredMutualAgreement();
      expect(exec.ok).toBe(true);
      expect(chain.includeTx(exec.txId!, T0 + 49 * HOUR_MS).status).toBe('included_success');
      expect(machine.reconcileSettlement().ok).toBe(true);
      const winningTxId = machine.state.verifiedReceiptTxId!;
      const finalLedger = machine.state.finalLedger!;

      expect(machine.state.status).toBe('settled_by_agreement');
      expect(machine.state.activeInvitations).toHaveLength(0);
      expect(machine.state.reserveQueue).toHaveLength(0);
      expect(machine.state.panelReserveIds).toHaveLength(0);
      expect(thread.getActiveSeatCount()).toBe(0);
      for (const inv of invites) {
        expect(sharedCapacity.hasActiveCase(inv.personId)).toBe(false);
        expect(sharedCapacity.isAvailabilityDisabled(inv.personId)).toBe(false);
      }

      // Late callbacks rejected both directly and after JSON restart, preserving terminal receipt & zero case access
      const { restoredMachine: r, restoredThread: rt } = restartAll(machine, clock, directory, thread, chain, {
        capacityTracker: sharedCapacity,
      });
      advanceClockMonotonic(clock, T0 + 49 * HOUR_MS + 60_000);
      for (const inv of invites) {
        expect(r.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true })).toEqual({
          ok: false,
          reason: 'case_already_closed',
        });
        expect(r.declinePanelInvitation(inv.candidateId)).toEqual({
          ok: false,
          reason: 'case_already_closed',
        });
      }
      expect(r.reconcilePanelInvitations()).toEqual({ ok: false, reason: 'case_already_closed' });
      expect(r.retryPanelReplacement()).toEqual({ ok: false, reason: 'case_already_closed', txId: winningTxId });
      expect(r.state.status).toBe('settled_by_agreement');
      expect(r.state.verifiedReceiptTxId).toBe(winningTxId);
      expect(r.state.finalLedger).toEqual(finalLedger);
      expect(rt.getActiveSeatCount()).toBe(0);
    }

    // Control: resolved_panel still preserves ONLY the approved O4.9 3rd-seat compensation-only exception
    {
      const { snap, clock, chain, thread, machine } = makeFixture('esc_72_f2_o49_control');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f2_ctrl')).ok).toBe(true);
      expect(machine.openDispute('worker').ok).toBe(true);
      advanceClockMonotonic(clock, T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);
      advanceClockMonotonic(clock, T0 + 121 * HOUR_MS);
      const s0 = machine.state.panelSeats[0]!;
      const s1 = machine.state.panelSeats[1]!;
      const s2 = machine.state.panelSeats[2]!;
      if (s0.seatStatus !== 'active' || s1.seatStatus !== 'active' || s2.seatStatus !== 'active') {
        throw new Error('expected active');
      }
      expect(voteWithProof(machine, s0.caseViewToken, 10000).ok).toBe(true);
      const v2 = voteWithProof(machine, s1.caseViewToken, 10000);
      expect(chain.includeTx(v2.txId!, clock.nowMs()).status).toBe('included_success');
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('resolved_panel');
      expect(thread.readAsSeat(s0.caseViewToken, clock.nowMs()).allowed).toBe(false);
      expect(thread.readAsSeat(s2.caseViewToken, clock.nowMs()).allowed).toBe(true);
      const p2 = createSimulatedVoteProof(
        snap.escrowId,
        s2.seatLabel,
        s2.caseViewToken,
        machine.state.evidenceRecordRevision,
        machine.state.evidenceRecordDigest,
      );
      expect(machine.castCompensationOnlyVote({ caseViewToken: s2.caseViewToken, shareBps: 0, proof: p2 }).ok).toBe(true);
      expect(thread.readAsSeat(s2.caseViewToken, clock.nowMs()).allowed).toBe(false);
    }
  });

  it('Finding 3 (O5, O4.7): restricts authorizeEarlyCompletion to (48h, 120h), shortens only, rejects closed/denied/pending-ruling/terminal records & duplicates, and invalidates on new evidence', () => {
    // 3a. Exact reproduction at 145h + endpoints (48h, 48h+1ms, 120h-1ms, 120h, 120h+1ms) + restart
    {
      const { snap, clock, chain, thread, directory, machine } = makeFixture('esc_72_f3_endpoints');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f3a_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);

      // Exact T+48h rejected (settlement still open / record not open)
      advanceClockMonotonic(clock, T0 + 48 * HOUR_MS);
      expect(machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(false);

      // T+48h+1ms: open panel -> early completion allowed
      advanceClockMonotonic(clock, T0 + 48 * HOUR_MS + 1);
      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);
      expect(machine.state.panelSeats[0]!.voteDeadlineMs).toBe(T0 + 144 * HOUR_MS);

      // Exact T+120h and T+120h+1ms and T+145h MUST all be rejected as record_already_closed!
      advanceClockMonotonic(clock, T0 + 120 * HOUR_MS);
      expect(machine.authorizeEarlyCompletion('hirer', 0)).toEqual({ ok: false, reason: 'record_already_closed' });

      advanceClockMonotonic(clock, T0 + 120 * HOUR_MS + 1);
      expect(machine.authorizeEarlyCompletion('worker', 0)).toEqual({ ok: false, reason: 'record_already_closed' });

      const { restoredMachine: r } = restartAll(machine, clock, directory, thread, chain);
      advanceClockMonotonic(clock, T0 + 145 * HOUR_MS);
      const s0 = r.state.panelSeats[0]!;
      if (s0.seatStatus !== 'active') throw new Error('expected active');
      expect(voteWithProof(r, s0.caseViewToken, 10000)).toEqual({ ok: false, reason: 'seat_vote_deadline_expired' });
      expect(r.authorizeEarlyCompletion('hirer', 0)).toEqual({ ok: false, reason: 'record_already_closed' });
      expect(r.authorizeEarlyCompletion('worker', 0)).toEqual({ ok: false, reason: 'record_already_closed' });
      expect(r.state.panelSeats[0]!.voteDeadlineMs).toBe(T0 + 144 * HOUR_MS);
    }

    // 3b. Shorten-only at 60h (deadline -> 84h), duplicate at 70h does NOT extend, new evidence at 75h invalidates readiness,
    //     exact 120h-1ms accepted, pending ruling & terminal & denied records all reject authorizeEarlyCompletion!
    {
      const { snap, clock, chain, machine } = makeFixture('esc_72_f3_shorten_and_guards');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f3b_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      advanceClockMonotonic(clock, T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(machine);

      advanceClockMonotonic(clock, T0 + 60 * HOUR_MS);
      expect(machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', 0).ok).toBe(true);
      expect(machine.state.panelSeats[0]!.voteDeadlineMs).toBe(T0 + 84 * HOUR_MS);

      // Duplicate readiness at 70h MUST NOT extend earlyCompletionAuthorizedAtMs or voteDeadlineMs!
      advanceClockMonotonic(clock, T0 + 70 * HOUR_MS);
      expect(machine.authorizeEarlyCompletion('hirer', 0).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', 0).ok).toBe(true);
      expect(machine.state.earlyCompletionAuthorizedAtMs).toBe(T0 + 60 * HOUR_MS);
      expect(machine.state.panelSeats[0]!.voteDeadlineMs).toBe(T0 + 84 * HOUR_MS);

      // New evidence during allowed intake at 75h invalidates earlier readiness -> restores ordinary 144h deadline
      advanceClockMonotonic(clock, T0 + 75 * HOUR_MS);
      expect(machine.submitEvidence({ party: 'worker', evidenceRef: 'ev_f3_new', summary: 'Fresh receipt' }).ok).toBe(
        true,
      );
      expect(machine.hasValidDualEarlyCompletionWaiver()).toBe(false);
      expect(machine.state.panelSeats[0]!.voteDeadlineMs).toBe(T0 + 144 * HOUR_MS);

      // Exact T+120h - 1ms accepted and shortens voteDeadlineMs by 1ms (144h - 1ms)
      advanceClockMonotonic(clock, T0 + 120 * HOUR_MS - 1);
      expect(machine.authorizeEarlyCompletion('hirer', 1).ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('worker', 1).ok).toBe(true);
      expect(machine.state.panelSeats[0]!.voteDeadlineMs).toBe(T0 + 144 * HOUR_MS - 1);

      // Establish ruling -> pending ruling & terminal record reject authorizeEarlyCompletion and late compensation vote
      const s0 = machine.state.panelSeats[0]!;
      const s1 = machine.state.panelSeats[1]!;
      const s2 = machine.state.panelSeats[2]!;
      if (s0.seatStatus !== 'active' || s1.seatStatus !== 'active' || s2.seatStatus !== 'active') {
        throw new Error('expected active');
      }
      expect(voteWithProof(machine, s0.caseViewToken, 7500).ok).toBe(true);
      const v2 = voteWithProof(machine, s1.caseViewToken, 7500);
      expect(v2.ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('hirer', 1)).toEqual({ ok: false, reason: 'ruling_already_established' });

      expect(chain.includeTx(v2.txId!, clock.nowMs()).status).toBe('included_success');
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('hirer', 1)).toEqual({ ok: false, reason: 'case_already_closed' });

      // Late compensation-only vote past 144h - 1ms rejected!
      advanceClockMonotonic(clock, T0 + 144 * HOUR_MS);
      const lateCompProof = createSimulatedVoteProof(
        snap.escrowId,
        s2.seatLabel,
        s2.caseViewToken,
        machine.state.evidenceRecordRevision,
        machine.state.evidenceRecordDigest,
      );
      expect(
        machine.castCompensationOnlyVote({ caseViewToken: s2.caseViewToken, shareBps: 7500, proof: lateCompProof }),
      ).toEqual({ ok: false, reason: 'third_seat_vote_deadline_expired' });
    }

    // 3c. Denied response opportunity rejects authorizeEarlyCompletion
    {
      const { snap, clock, machine } = makeFixture('esc_72_f3_denied');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f3c_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      advanceClockMonotonic(clock, T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      expect(machine.flagResponseOpportunityDenied('blocked_rebuttal').ok).toBe(true);
      expect(machine.authorizeEarlyCompletion('hirer', 0)).toEqual({
        ok: false,
        reason: 'response_opportunity_denied_blocks_early_completion',
      });
    }
  });

  it('Finding 4 (O4.7, O4.8): persists failed delivery, retains vacant slot & candidate without blame, retries on recovery across restart (decline, expiry, replacement), and transfers on genuinely exhausted healthy control', () => {
    // 4a. Exact reproduction: notification outage during primary decline -> restored -> 2 accept -> restart -> at 51h retries reserve (NO Safe transfer!), keeps original disputeDeadlineMs, panel seats & resolves!
    {
      let notifyFail = false;
      const { snap, clock, chain, thread, directory, capacityTracker, machine } = makeFixture('esc_72_f4_decline', {
        notificationFailure: () => notifyFail,
      });
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f4a_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      const originalDisputeDeadline = machine.state.disputeDeadlineMs!;

      advanceClockMonotonic(clock, T0 + 48 * HOUR_MS + 1);
      expect(machine.beginAdjudication().ok).toBe(true);
      const [inv0, inv1, inv2] = machine.state.activeInvitations;
      const topReserveBeforeOutage = machine.state.reserveQueue[0]!;

      // Outage ONLY during inv0 decline: reserve candidate MUST stay at head of reserveQueue and NOT be penalized!
      notifyFail = true;
      const decRes = machine.declinePanelInvitation(inv0!.candidateId);
      expect(decRes.ok).toBe(true);
      expect(decRes.replacementOutcome).toBe('retryable_outage');
      expect(machine.state.reserveQueue[0]!.candidateId).toBe(topReserveBeforeOutage.candidateId);
      expect(capacityTracker.isAvailabilityDisabled(topReserveBeforeOutage.personId)).toBe(false);
      expect(machine.state.unremediatedOutageSlots).toContain(inv0!.seatSlotIndex);
      expect(machine.state.invitationHistory.some((h) => h.deliveryStatus === 'notification_failed')).toBe(true);

      // Restore notifications & accept the other 2 primary invitations
      notifyFail = false;
      expect(machine.acceptPanelInvitation({ candidateId: inv1!.candidateId, impartialityDeclared: true }).ok).toBe(true);
      expect(machine.acceptPanelInvitation({ candidateId: inv2!.candidateId, impartialityDeclared: true }).ok).toBe(true);

      // Restart before 51h -> unremediatedOutageSlots & reserveQueue preserved!
      const { restoredMachine: r, restoredChain: rc } = restartAll(machine, clock, directory, thread, chain, {
        capacityTracker,
        notificationFailure: () => notifyFail,
      });
      advanceClockMonotonic(clock, T0 + 51 * HOUR_MS);
      expect(r.reconcilePanelInvitations().ok).toBe(true);
      // Must NOT have transferred to Safe! Instead promoted the retained reserve candidate!
      expect(r.state.status).toBe('disputed_panel_inviting');
      expect(r.state.authorityMode).toBe('panel_active');
      expect(r.state.disputeDeadlineMs).toBe(originalDisputeDeadline);
      const promotedReserve = r.state.activeInvitations.find((i) => i.response === 'pending');
      expect(promotedReserve?.candidateId).toBe(topReserveBeforeOutage.candidateId);

      // Reserve accepts -> panel seats cleanly and resolves!
      expect(
        r.acceptPanelInvitation({ candidateId: promotedReserve!.candidateId, impartialityDeclared: true }).ok,
      ).toBe(true);
      expect(r.state.status).toBe('disputed_panel_voting');
      expect(r.state.disputeDeadlineMs).toBe(originalDisputeDeadline);
      advanceClockMonotonic(clock, T0 + 121 * HOUR_MS);
      const s0 = r.state.panelSeats[0]!;
      const s1 = r.state.panelSeats[1]!;
      if (s0.seatStatus !== 'active' || s1.seatStatus !== 'active') throw new Error('expected active');
      expect(voteWithProof(r, s0.caseViewToken, 5000).ok).toBe(true);
      const v2 = voteWithProof(r, s1.caseViewToken, 5000);
      expect(rc.includeTx(v2.txId!, clock.nowMs()).status).toBe('included_success');
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('resolved_panel');
    }

    // 4b. Outage during invite expiry AND during post-seating replacement -> stays retryable, recovers when healthy!
    {
      let notifyFail = false;
      const { snap, clock, machine } = makeFixture('esc_72_f4_expiry_and_replace', {
        notificationFailure: () => notifyFail,
      });
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f4b_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      advanceClockMonotonic(clock, T0 + 48 * HOUR_MS + 1);
      expect(machine.beginAdjudication().ok).toBe(true);
      const [inv0, inv1, inv2] = machine.state.activeInvitations;
      expect(machine.acceptPanelInvitation({ candidateId: inv1!.candidateId, impartialityDeclared: true }).ok).toBe(true);
      expect(machine.acceptPanelInvitation({ candidateId: inv2!.candidateId, impartialityDeclared: true }).ok).toBe(true);

      // inv0 expires while notifications are down -> retryable_outage, NOT Safe fallback
      notifyFail = true;
      advanceClockMonotonic(clock, inv0!.expiresAtMs + 1);
      expect(machine.reconcilePanelInvitations().replacementOutcome).toBe('retryable_outage');
      expect(machine.state.authorityMode).toBe('panel_active');

      // Recover -> promotes reserve, panel seats
      notifyFail = false;
      expect(machine.reconcilePanelInvitations().ok).toBe(true);
      acceptAllPendingInvitations(machine);
      expect(machine.state.status).toBe('disputed_panel_voting');

      // Post-seating recusal while notifications down -> retryable_outage, NOT Safe fallback; recovers on retryPanelReplacement!
      notifyFail = true;
      expect(machine.recusePanelSeat('seat_1').replacementOutcome).toBe('retryable_outage');
      expect(machine.state.status).toBe('disputed_panel_replacement_pending');
      expect(machine.state.authorityMode).toBe('panel_active');

      notifyFail = false;
      expect(machine.retryPanelReplacement().replacementOutcome).toBe('inviting');
      acceptAllPendingInvitations(machine);
      expect(machine.state.status).toBe('disputed_panel_voting');
    }

    // 4c. Genuinely exhausted healthy control: all 12 domestic candidates receive delivered invites & decline -> verified Safe fallback!
    {
      const { snap, clock, machine } = makeFixture('esc_72_f4_healthy_exhausted');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f4c_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      advanceClockMonotonic(clock, T0 + 48 * HOUR_MS + 1);
      expect(machine.beginAdjudication().ok).toBe(true);

      // Every candidate declines their delivered invitation with healthy infrastructure
      let guard = 0;
      while (machine.state.status === 'disputed_panel_inviting' && guard < 20) {
        guard += 1;
        const pending = machine.state.activeInvitations.find((i) => i.response === 'pending');
        if (!pending) break;
        machine.declinePanelInvitation(pending.candidateId);
      }
      expect(machine.state.status).toBe('disputed_safe_review');
      expect(machine.state.authorityMode).toBe('safe_fallback_locked');
      expect(machine.state.shortageRecord).not.toBeNull();
      expect(machine.state.shortageRecord!.serviceHealth.notificationsHealthy).toBe(true);
      expect(verifyShortageRecord(machine.state.shortageRecord!, snap)).toEqual({ valid: true });
    }
  });

  it('Finding 5 (O4.4): binds explicit private caseLanguage for on-site & remote before funding, enforces on draw/replacement/preview/shortage (incl. EN job in BR & multilingual pool), and keeps private terms out of public fixtures', () => {
    // 5a. Runtime guard: missing caseLanguage throws at quote freeze (no country-guessed default!)
    {
      const registry = new MutableMarketPolicyRegistry();
      expect(() =>
        freezeMarketQuote(registry, {
          escrowId: 'esc_72_f5_nolang',
          marketCountry: 'US',
          payAmount: 500_000_000n,
          funderId: 'hirer_1',
          workerId: 'worker_1',
          jobStartTimeMs: T0,
          workPlace: {
            kind: 'onsite',
            jobCountry: 'US',
            coarseAreaRings: ['country:US'],
          } as unknown as WorkPlaceFrozen,
        }),
      ).toThrow(/missing_or_invalid_case_language/);
    }

    // 5b. Exact reproduction: US on-site English job with 12 Portuguese-only candidates -> verified confirmed_domestic_language_shortage!
    {
      const ptOnly = Array.from({ length: 12 }, (_, i) =>
        makeCandidate(`us_pt_${i}`, { country: 'US', verifiedLanguages: ['pt'], coarseAreaRings: ['country:US'] }),
      );
      const { snap, clock, machine } = makeFixture('esc_72_f5_us_pt_shortage', {
        workPlace: { kind: 'onsite', jobCountry: 'US', caseLanguage: 'en', coarseAreaRings: ['country:US'] },
        directory: make12Directory(ptOnly),
      });
      expect(buildInvitePreview(snap, T0 + 168 * HOUR_MS).language).toBe('en');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f5b_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      advanceClockMonotonic(clock, T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      expect(machine.state.status).toBe('disputed_safe_review');
      expect(machine.state.fallbackReason).toBe('confirmed_language_shortage');
      expect(machine.state.shortageRecord?.requiredLanguage).toBe('en');
      expect(machine.state.shortageRecord?.reason).toBe('confirmed_domestic_language_shortage');
      expect(verifyShortageRecord(machine.state.shortageRecord!, snap)).toEqual({ valid: true });
    }

    // 5c. English-language on-site job in Brazil: preview is 'en' (never guessed 'pt'!), seats ONLY multilingual ['pt','en'] BR candidates on initial draw AND post-recusal replacement!
    {
      const ptOnlyBr = Array.from({ length: 10 }, (_, i) =>
        makeCandidate(`br_pt_${i}`, {
          country: 'BR',
          verifiedLanguages: ['pt'],
          coarseAreaRings: ['muni:sp', 'country:BR'],
        }),
      );
      const bilingualBr = Array.from({ length: 13 }, (_, i) =>
        makeCandidate(`br_bi_${i}`, {
          country: 'BR',
          verifiedLanguages: ['pt', 'en'],
          coarseAreaRings: ['muni:sp', 'country:BR'],
        }),
      );
      const bilingualIds = new Set(bilingualBr.map((c) => c.candidateId));
      const { snap, clock, chain, thread, directory, machine } = makeFixture('esc_72_f5_br_en_onsite', {
        marketCountry: 'BR',
        payAmount: 1_000_000_000n,
        workPlace: {
          kind: 'onsite',
          jobCountry: 'BR',
          caseLanguage: 'en',
          coarseAreaRings: ['muni:sp', 'country:BR'],
        },
        directory: make12Directory([...ptOnlyBr, ...bilingualBr]),
      });

      expect(buildInvitePreview(snap, T0 + 168 * HOUR_MS).language).toBe('en');
      expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', 'f5c_in')).ok).toBe(true);
      expect(machine.openDispute('hirer').ok).toBe(true);
      advanceClockMonotonic(clock, T0 + 49 * HOUR_MS);
      expect(machine.beginAdjudication().ok).toBe(true);
      expect(machine.state.status).toBe('disputed_panel_inviting');
      for (const inv of machine.state.activeInvitations) {
        expect(inv.preview.language).toBe('en');
        expect(bilingualIds.has(inv.candidateId)).toBe(true);
      }
      acceptAllPendingInvitations(machine);
      for (const seat of machine.state.panelSeats) {
        expect(bilingualIds.has(seat.candidateId!)).toBe(true);
      }

      // Post-recusal replacement across restart ALSO enforces caseLanguage: 'en' (never selects br_pt_*)!
      const { restoredMachine: r } = restartAll(machine, clock, directory, thread, chain);
      expect(r.recusePanelSeat('seat_1').replacementOutcome).toBe('inviting');
      const repInvite = r.state.activeInvitations[0]!;
      expect(repInvite.preview.language).toBe('en');
      expect(bilingualIds.has(repInvite.candidateId)).toBe(true);
      acceptAllPendingInvitations(r);
      expect(bilingualIds.has(r.state.panelSeats[0]!.candidateId!)).toBe(true);
    }

    // 5d. Missing candidate language observations stay retryable_outage (NEVER verified shortage)
    {
      const missingLangPool = Array.from({ length: 12 }, (_, i) =>
        makeCandidate(`ml_${i}`, {
          country: 'US',
          coarseAreaRings: ['country:US'],
          verifiedLanguages: (i === 0 ? undefined : ['en']) as unknown as ArbiterCandidate['verifiedLanguages'],
        }),
      );
      const { snap } = makeFixture('esc_72_f5_missing_obs', {
        workPlace: { kind: 'onsite', jobCountry: 'US', caseLanguage: 'en', coarseAreaRings: ['country:US'] },
      });
      const sel = selectDomesticPanel({
        directory: make12Directory(missingLangPool),
        snapshot: snap,
        nowMs: T0 + 1_000,
        rng: createSeededSimulationRng(72),
      });
      expect(sel).toEqual({ outcome: 'retryable_outage', reason: 'incomplete_candidate_observations' });
    }

    // 5e. Private terms stay out of public Solidity fixtures and public OneOff scheduling metadata
    expect(WORK_ESCROW_TERMS_FIELDS.some((f) => f.name.toLowerCase().includes('lang'))).toBe(false);
    expect(WORK_ESCROW_QUOTE_FIELDS.some((f) => f.name.toLowerCase().includes('lang'))).toBe(false);
    expect(ALLOWED_PUBLIC_ONE_OFF_SCHEDULING_FIELDS.has('caseLanguage')).toBe(false);
  });
});
