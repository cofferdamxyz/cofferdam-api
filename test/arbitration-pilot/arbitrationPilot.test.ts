// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Isolated offline arbitration pilot & Slice 6.2 regression suite (decisions 0027, 0064, 0110, 0130, 0142).
// Run: `./node_modules/.bin/vitest run test/arbitration-pilot/arbitrationPilot.test.ts`

import { keccak256, toBytes, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { FakeCaseThreadSink, PANEL_SEATED_SYSTEM_MESSAGE } from './caseThreadSink.ts';
import {
  ASSIGNMENT_MODE_ENUM,
  CLOSEOUT_WINDOW_SENTINEL,
  IESCROW_V2_STATES,
  ONE_OFF_TERMS_VECTOR,
  OT2_TECHNICAL_CAPACITY,
  PERMITTED_SCOPED_AUTHORITY_POLICY,
  PINNED_DIAGNOSTIC_SELECTORS,
  RECURRING_TERMS_VECTOR,
  SELECTOR_BY_SIGNATURE,
  STRUCTURED_EVENT_DECLARATIONS,
  STRUCTURED_FUNCTION_DECLARATIONS,
  WORK_ESCROW_EVENT_FIXTURES,
  WORK_ESCROW_QUOTE_EIP712_DOMAIN,
  WORK_ESCROW_QUOTE_EIP712_TYPES,
  WORK_ESCROW_QUOTE_FIELDS,
  WORK_ESCROW_SELECTOR_FIXTURES,
  WORK_ESCROW_TERMS_FIELDS,
  WORK_KIND_ENUM,
  computeCanonicalTermsDigest,
  deriveCanonicalFunctionSignature,
  deriveSelectorFromSignature,
  encodeWorkEscrowTerms,
  type WorkEscrowTermsStruct,
} from './interfaceFixtures.ts';
import { MutableMarketPolicyRegistry, PILOT_DURATIONS_MS, freezeMarketQuote } from './marketQuote.ts';
import { buildValidPhaseConfirmation } from './recurringLifecycle.ts';
import { FakeEscrowSettlementChain } from './settlementChain.ts';
import {
  ArbitrationPilotMachine,
  assertConservation,
  buildTimeoutLedger,
  computeExpectedDisputeLedger,
  createPilotCase,
  createSimulatedVoteProof,
  deserializePilotCase,
  evaluatePanelVotes,
  ledgersEqual,
  serializePilotCase,
} from './stateMachine.ts';
import {
  createFakeClock,
  type ArbiterCandidate,
  type CandidateDirectory,
  type CountryCode,
  type PilotCaseMetrics,
  type SettlementReceipt,
  type WorkerShareBps,
} from './types.ts';

const SAFE_SIGNERS = ['safe-signer-1', 'safe-signer-2', 'safe-signer-3'] as const;
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0); // 2026-12-20T12:00:00Z

function makeCandidate(overrides: Partial<ArbiterCandidate> & { readonly candidateId: string }): ArbiterCandidate {
  return {
    personId: `person_${overrides.candidateId}`,
    accountRootId: `root_${overrides.candidateId}`,
    role: 'user',
    optedIn: true,
    passportBoundHuman: true,
    ageYears: 34,
    hasActiveHighPasskey: true,
    goodStanding: true,
    acceptedConductAndConfidentiality: true,
    trainingAssessmentPassed: true,
    availableFromMs: T0 - 1_000,
    availableUntilMs: T0 + 8 * 3_600_000 - 1_000,
    activeCaseCount: 0,
    country: 'US',
    countryVerified: true,
    verifiedLanguages: ['en'],
    coarseAreaRings: ['ring0:local', 'ring1:metro', 'country:US'],
    distanceKm: 10,
    priorCounterpartyIds: [],
    blockedPartyIds: [],
    privateHandle: `@handle_${overrides.candidateId}`,
    privateInboxId: `inbox-deadbeef${overrides.candidateId}`,
    privateAddress: `0x${overrides.candidateId.replace(/[^a-f0-9]/gi, '').padEnd(40, 'a').slice(0, 40)}`,
    ...overrides,
  };
}

function refreshAvailability(candidates: readonly ArbiterCandidate[], nowMs?: number): ArbiterCandidate[] {
  if (nowMs === undefined) return [...candidates];
  return candidates.map((c) => ({
    ...c,
    availableFromMs: nowMs - 1_000,
    availableUntilMs: nowMs + 8 * 3_600_000 - 1_000,
  }));
}

function makeStaticDirectory(candidates: readonly ArbiterCandidate[]): CandidateDirectory {
  return {
    lookup: (query) => ({ ok: true, candidates: refreshAvailability(candidates, query.nowMs) }),
  };
}

function makeUsPanelPool(extraCount = 9): ArbiterCandidate[] {
  const pool: ArbiterCandidate[] = [
    makeCandidate({ candidateId: 'u1', country: 'US', verifiedLanguages: ['en'], distanceKm: 10 }),
    makeCandidate({ candidateId: 'u2', country: 'US', verifiedLanguages: ['en'], distanceKm: 20 }),
    makeCandidate({ candidateId: 'u3', country: 'US', verifiedLanguages: ['en'], distanceKm: 30 }),
  ];
  for (let i = 1; i <= extraCount; i += 1) {
    pool.push(makeCandidate({ candidateId: `u_extra_${i}`, country: 'US', verifiedLanguages: ['en'], distanceKm: 30 + i * 10 }));
  }
  return pool;
}

/** Returns 12 US candidates on initial draw, then marks pool exhausted on subsequent replacement lookups. */
function makeExhaustingAfterSeatingDirectory(): CandidateDirectory {
  const fullPool = makeUsPanelPool(9);
  let calls = 0;
  return {
    lookup: (query) => {
      calls += 1;
      return { ok: true, candidates: calls === 1 ? refreshAvailability(fullPool, query.nowMs) : [] };
    },
  };
}

function acceptAllPendingInvitations(machine: ArbitrationPilotMachine): void {
  const pending = machine.state.activeInvitations.filter((inv) => inv.response === 'pending');
  for (const inv of pending) {
    const res = machine.acceptPanelInvitation({ candidateId: inv.candidateId, impartialityDeclared: true });
    expect(res.ok).toBe(true);
  }
}

function voteWithProof(
  machine: ArbitrationPilotMachine,
  caseViewToken: string,
  shareBps: WorkerShareBps,
) {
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

function activeSeatToken(machine: ArbitrationPilotMachine, index: 0 | 1 | 2): string {
  const seat = machine.state.panelSeats[index];
  if (!seat || seat.seatStatus !== 'active') throw new Error(`Seat ${index} is not active`);
  return seat.caseViewToken;
}

function setupSeatedUsPanel(
  escrowId: string,
  options?: {
    readonly directory?: CandidateDirectory;
    readonly disputeWindowSecOverride?: number;
    readonly syntheticEvidenceWindowSecOverride?: number;
    readonly chain?: FakeEscrowSettlementChain;
    readonly skipAdvanceToVotingWindow?: boolean;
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
    resolverPhase: 'post_launch_panel_with_safe_fallback',
    workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    ...(options?.disputeWindowSecOverride !== undefined
      ? { disputeWindowSecOverride: options.disputeWindowSecOverride }
      : {}),
    ...(options?.syntheticEvidenceWindowSecOverride !== undefined
      ? { syntheticEvidenceWindowSecOverride: options.syntheticEvidenceWindowSecOverride }
      : {}),
  });
  const clock = createFakeClock(T0);
  const thread = new FakeCaseThreadSink();
  const chain = options?.chain ?? new FakeEscrowSettlementChain();
  const directory = options?.directory ?? makeStaticDirectory(makeUsPanelPool());
  const machine = new ArbitrationPilotMachine(createPilotCase(snap), {
    clock,
    directory,
    thread,
    authorizedSafeSigners: SAFE_SIGNERS,
    chain,
  });
  expect(machine.witnessCheckIn(buildValidPhaseConfirmation(snap, 'check_in', `conf_in_${escrowId}`)).ok).toBe(true);
  expect(machine.openDispute('hirer').ok).toBe(true);
  clock.advanceMs(PILOT_DURATIONS_MS.FORTY_EIGHT_HOURS + 1);
  expect(machine.beginAdjudication().ok).toBe(true);
  if (machine.state.status === 'disputed_panel_inviting') {
    acceptAllPendingInvitations(machine);
  }
  if (!options?.skipAdvanceToVotingWindow && machine.state.rebuttalDeadlineMs !== null) {
    clock.setMs(machine.state.rebuttalDeadlineMs + 1);
  }
  return { machine, clock, thread, chain, directory, snap };
}

function includeAndReconcileLatest(machine: ArbitrationPilotMachine, includedAtMs: number): void {
  const latest = machine.state.submittedSettlementTxs[machine.state.submittedSettlementTxs.length - 1];
  if (!latest) throw new Error('Expected at least one submitted settlement tx');
  machine.chain.includeTx(latest.txId, includedAtMs);
  expect(machine.reconcileSettlement().ok).toBe(true);
}

function padWordHex(hexWithoutPrefix: string): string {
  return hexWithoutPrefix.toLowerCase().padStart(64, '0');
}

function uintWord(value: bigint | number): string {
  return padWordHex(BigInt(value).toString(16));
}

function addressWord(addr: Hex): string {
  return padWordHex(addr.slice(2));
}

function bytes32Word(b32: Hex): string {
  return b32.slice(2).toLowerCase();
}

/**
 * Independent word-by-word manual ABI encoder for Solidity `abi.encode(WorkEscrowTerms)`.
 * Does NOT call viem's `encodeAbiParameters`; independently verifies outer dynamic tuple
 * offset (`0x20`), all 31 struct head words, relative `windowEnds` offset (`0x3e0` = 992),
 * and the dynamic `uint32[]` tail.
 */
function manualEncodeWorkEscrowTermsSingleTuple(t: WorkEscrowTermsStruct): Hex {
  const words: string[] = [
    uintWord(32), // Word 0: outer dynamic tuple offset (0x20)
    // 31 head words of WorkEscrowTerms
    addressWord(t.token),
    addressWord(t.funder),
    addressWord(t.refundTo),
    addressWord(t.witness),
    addressWord(t.arbiter),
    addressWord(t.feePayee),
    uintWord(t.feeBps),
    bytes32Word(t.originRef),
    bytes32Word(t.termsHash),
    bytes32Word(t.policyCommit),
    bytes32Word(t.resolverPolicyCommit),
    uintWord(t.workKind),
    uintWord(t.assignmentMode),
    uintWord(t.offerDeadline),
    uintWord(t.jobStartTime),
    uintWord(t.checkInTimeout),
    uintWord(t.checkOutTimeout),
    uintWord(t.disputeWindow),
    uintWord(t.pay),
    uintWord(t.disputeDeposit),
    uintWord(t.earlyCancelBps),
    uintWord(t.lateCancelBps),
    uintWord(t.requiresScanCommit ? 1 : 0),
    uintWord(t.window0Start),
    uintWord(31 * 32), // Head slot 24: relative offset to windowEnds tail (992 = 0x3e0)
    uintWord(t.held),
    uintWord(t.closeout),
    uintWord(t.noticeWindows),
    uintWord(t.workerNoticeWindows),
    uintWord(t.releaseDelay),
    uintWord(t.contestWindow),
    // Dynamic tail: uint32[] windowEnds
    uintWord(t.windowEnds.length),
    ...t.windowEnds.map((w) => uintWord(w)),
  ];
  return `0x${words.join('')}` as Hex;
}

describe('Slice 6.3 Important 4 & 5 (updated Slice 7) — Factory signature derivation & complete 31-field terms commitment', () => {
  it('independently derives all 49 canonical signatures & diagnostic selectors (including 18-field createAndFund = 0xf1c4a660) and all 31 events with indexed positions <= 3', () => {
    expect(IESCROW_V2_STATES).toEqual({
      Created: 0,
      Funded: 1,
      Active: 2,
      Pending: 3,
      Released: 4,
      Disputed: 5,
      Cancelled: 6,
      Refunded: 7,
      Void: 8,
    });
    expect(WORK_KIND_ENUM).toEqual({ OneOff: 0, Recurring: 1 });
    expect(ASSIGNMENT_MODE_ENUM).toEqual({ Contractor: 0, Employment: 1 });
    expect(CLOSEOUT_WINDOW_SENTINEL).toBe(0xffff);

    // Declared struct field counts: 31 WorkEscrowTerms, 18 WorkEscrowQuote (5 consecutive bytes32s before workKind; O4.14-B adds quoteIssuedAt)
    expect(WORK_ESCROW_TERMS_FIELDS).toHaveLength(31);
    expect(WORK_ESCROW_QUOTE_FIELDS).toHaveLength(18);
    expect(WORK_ESCROW_QUOTE_FIELDS.slice(5, 10).map((f) => f.type)).toEqual([
      'bytes32',
      'bytes32',
      'bytes32',
      'bytes32',
      'bytes32',
    ]);
    expect(WORK_ESCROW_QUOTE_FIELDS.slice(5, 10).map((f) => f.name)).toEqual([
      'termsHash',
      'canonicalTermsDigest',
      'policyCommit',
      'resolverPolicyCommit',
      'originRef',
    ]);
    expect(WORK_ESCROW_QUOTE_FIELDS.slice(16, 18).map((f) => f.name)).toEqual([
      'quoteIssuedAt',
      'quoteExpiry',
    ]);

    // Derive all 49 function signatures & selectors independently of pinned literals
    expect(STRUCTURED_FUNCTION_DECLARATIONS).toHaveLength(49);
    expect(WORK_ESCROW_SELECTOR_FIXTURES).toHaveLength(49);
    expect(Object.keys(PINNED_DIAGNOSTIC_SELECTORS)).toHaveLength(49);

    const seenSelectors = new Set<string>();
    for (const decl of STRUCTURED_FUNCTION_DECLARATIONS) {
      const derivedSig = deriveCanonicalFunctionSignature(decl);
      const derivedSel = deriveSelectorFromSignature(derivedSig);
      expect(PINNED_DIAGNOSTIC_SELECTORS[derivedSig]).toBe(derivedSel);
      expect(SELECTOR_BY_SIGNATURE[derivedSig]).toBe(derivedSel);
      seenSelectors.add(derivedSel);
    }
    expect(seenSelectors.size).toBe(49);

    // Reconciled createAndFund diagnostic selector for 18-field quote (delta from 6.3.1 17-field 0x73775157)
    const createAndFundDecl = STRUCTURED_FUNCTION_DECLARATIONS.find((d) => d.name === 'createAndFund')!;
    const createAndFundSig = deriveCanonicalFunctionSignature(createAndFundDecl);
    expect(deriveSelectorFromSignature(createAndFundSig)).toBe('0xf1c4a660');
    expect(SELECTOR_BY_SIGNATURE[createAndFundSig]).toBe('0xf1c4a660');

    // Derive all 31 event signatures, topic0 hashes, indexed positions, and <= 3 indexed param limit
    expect(STRUCTURED_EVENT_DECLARATIONS).toHaveLength(31);
    expect(WORK_ESCROW_EVENT_FIXTURES).toHaveLength(31);
    for (let i = 0; i < STRUCTURED_EVENT_DECLARATIONS.length; i += 1) {
      const decl = STRUCTURED_EVENT_DECLARATIONS[i]!;
      const fixture = WORK_ESCROW_EVENT_FIXTURES[i]!;
      const expectedSig = `${decl.name}(${decl.params.map((p) => p.type).join(',')})`;
      const expectedTopic0 = keccak256(toBytes(expectedSig));
      const expectedIndexedPositions = decl.params
        .map((p, idx) => (p.indexed ? idx : -1))
        .filter((idx) => idx >= 0);

      expect(fixture.canonicalSignature).toBe(expectedSig);
      expect(fixture.topic0).toBe(expectedTopic0);
      expect(fixture.indexedPositions).toEqual(expectedIndexedPositions);
      expect(fixture.indexedCount).toBe(expectedIndexedPositions.length);
      expect(fixture.indexedCount).toBeLessThanOrEqual(3);
    }
    expect(WORK_ESCROW_EVENT_FIXTURES.find((e) => e.name === 'EscrowStateChanged')?.indexedPositions).toEqual([0, 3]);
    expect(WORK_ESCROW_EVENT_FIXTURES.find((e) => e.name === 'WorkEscrowCreated')?.indexedPositions).toEqual([0, 1, 2]);
  });

  it('encodes complete 31-field WorkEscrowTerms single dynamic tuple (OneOff & Recurring with nonempty windows) and changes digest on every field mutation', () => {
    // 1. Fixed OneOff vector (empty windowEnds -> 32 + 31*32 + 32 = 1056 bytes)
    const oneOffEncoded = encodeWorkEscrowTerms(ONE_OFF_TERMS_VECTOR);
    const oneOffManual = manualEncodeWorkEscrowTermsSingleTuple(ONE_OFF_TERMS_VECTOR);
    expect(oneOffEncoded).toBe(oneOffManual);
    expect((oneOffEncoded.length - 2) / 2).toBe(1056);
    expect(oneOffEncoded.slice(2, 66)).toBe(uintWord(32)); // outer dynamic tuple offset 0x20
    expect(oneOffEncoded.slice(2 + 25 * 64, 2 + 26 * 64)).toBe(uintWord(992)); // windowEnds rel offset 0x3e0
    const oneOffDigest = computeCanonicalTermsDigest(ONE_OFF_TERMS_VECTOR);
    expect(oneOffDigest).toBe(keccak256(oneOffManual));
    expect(oneOffDigest).toBe('0xff7e05162fa9dfca190d2e50bc24ab5b7bed724a5e08f42f3d16cf683ad3f54f');

    // 2. Fixed Recurring vector with 3 nonempty windows (32 + 31*32 + 32 + 3*32 = 1152 bytes)
    const recurringEncoded = encodeWorkEscrowTerms(RECURRING_TERMS_VECTOR);
    const recurringManual = manualEncodeWorkEscrowTermsSingleTuple(RECURRING_TERMS_VECTOR);
    expect(recurringEncoded).toBe(recurringManual);
    expect((recurringEncoded.length - 2) / 2).toBe(1152);
    expect(recurringEncoded.slice(2, 66)).toBe(uintWord(32));
    expect(recurringEncoded.slice(2 + 25 * 64, 2 + 26 * 64)).toBe(uintWord(992));
    const recurringDigest = computeCanonicalTermsDigest(RECURRING_TERMS_VECTOR);
    expect(recurringDigest).toBe(keccak256(recurringManual));
    expect(recurringDigest).toBe('0x43fdf25aa076989e107757365f4123e088551687a1731352f5c9193d1a7de264');

    // Distinctness: off-chain termsHash != canonicalTermsDigest
    expect(oneOffDigest).not.toBe(ONE_OFF_TERMS_VECTOR.termsHash);
    expect(recurringDigest).not.toBe(RECURRING_TERMS_VECTOR.termsHash);

    // 3. Field-by-field sensitivity across ALL 31 fields of WorkEscrowTermsStruct
    const mutations: readonly (readonly [keyof WorkEscrowTermsStruct, Partial<WorkEscrowTermsStruct>])[] = [
      ['token', { token: '0x2000000000000000000000000000000000000001' }],
      ['funder', { funder: '0x2000000000000000000000000000000000000002' }],
      ['refundTo', { refundTo: '0x2000000000000000000000000000000000000003' }],
      ['witness', { witness: '0x2000000000000000000000000000000000000004' }],
      ['arbiter', { arbiter: '0x2000000000000000000000000000000000000005' }],
      ['feePayee', { feePayee: '0x2000000000000000000000000000000000000006' }],
      ['feeBps', { feeBps: 100 }],
      ['originRef', { originRef: `0x${'99'.repeat(32)}` }],
      ['termsHash', { termsHash: `0x${'88'.repeat(32)}` }],
      ['policyCommit', { policyCommit: `0x${'77'.repeat(32)}` }],
      ['resolverPolicyCommit', { resolverPolicyCommit: `0x${'66'.repeat(32)}` }],
      ['workKind', { workKind: 0 }],
      ['assignmentMode', { assignmentMode: 1 }],
      ['offerDeadline', { offerDeadline: 1_798_000_001n }],
      ['jobStartTime', { jobStartTime: 1_798_086_401n }],
      ['checkInTimeout', { checkInTimeout: 43_200 }],
      ['checkOutTimeout', { checkOutTimeout: 43_200 }],
      ['disputeWindow', { disputeWindow: 864_000 }],
      ['pay', { pay: 5_500_000_001n }],
      ['disputeDeposit', { disputeDeposit: 15_000_000n }],
      ['earlyCancelBps', { earlyCancelBps: 500 }],
      ['lateCancelBps', { lateCancelBps: 2_000 }],
      ['requiresScanCommit', { requiresScanCommit: true }],
      ['window0Start', { window0Start: 1_798_156_800 }],
      ['windowEnds', { windowEnds: [1_800_748_800, 1_803_168_000, 1_805_932_800] }],
      ['held', { held: 500_000_001n }],
      ['closeout', { closeout: 6_000_000_001n }],
      ['noticeWindows', { noticeWindows: 2 }],
      ['workerNoticeWindows', { workerNoticeWindows: 0 }],
      ['releaseDelay', { releaseDelay: 345_600 }],
      ['contestWindow', { contestWindow: 86_400 }],
    ];
    expect(mutations).toHaveLength(31);
    const mutatedFields = new Set(mutations.map(([field]) => field));
    expect(mutatedFields.size).toBe(31);

    for (const [_field, patch] of mutations) {
      const next: WorkEscrowTermsStruct = { ...RECURRING_TERMS_VECTOR, ...patch };
      const nextDigest = computeCanonicalTermsDigest(next);
      expect(nextDigest).not.toBe(recurringDigest);
      expect(encodeWorkEscrowTerms(next)).toBe(manualEncodeWorkEscrowTermsSingleTuple(next));
    }
  });

  it('separates OT2 8-selector technical capacity from 0028 / Assignments §5.5 permitted authority', () => {
    expect(OT2_TECHNICAL_CAPACITY.maxDelegateSelectors).toBe(8);
    expect(OT2_TECHNICAL_CAPACITY.singleTargetOnly).toBe(true);
    for (const policy of PERMITTED_SCOPED_AUTHORITY_POLICY) {
      expect(policy.permittedSignatures.length).toBeLessThanOrEqual(OT2_TECHNICAL_CAPACITY.maxDelegateSelectors);
      for (const sig of policy.permittedSignatures) {
        expect(SELECTOR_BY_SIGNATURE[sig]).toBeDefined();
        expect(policy.forbiddenSignatures).not.toContain(sig);
      }
    }
    const recurringWitness = PERMITTED_SCOPED_AUTHORITY_POLICY.find((p) => p.roleId === 'recurring_managed_witness');
    expect(recurringWitness?.permittedSignatures).toEqual(['deduct(uint16,uint256,bytes32)', 'confirm(uint16)']);
    expect(recurringWitness?.forbiddenSignatures).toEqual(
      expect.arrayContaining(['offer(address)', 'setWitness(address)', 'terminate(bool,bytes32)', 'addPay(uint16,uint256)']),
    );
    expect(WORK_ESCROW_QUOTE_EIP712_DOMAIN).toEqual({ name: 'CofferdamWorkEscrowFactory', version: '1' });
    expect(WORK_ESCROW_QUOTE_EIP712_TYPES.WorkEscrowQuote).toEqual(WORK_ESCROW_QUOTE_FIELDS);
  });
});

describe('Slice 6.2 Finding 1 — Panel voting rule (0142 §5 & 0130 rule 4)', () => {
  it('establishes rulings immediately on 2 matching votes, waits on 2 different, takes middle on 3 different, rejects late 3rd vote', () => {
    // Pure evaluator checks
    expect(evaluatePanelVotes([])).toEqual({ status: 'incomplete' });
    expect(evaluatePanelVotes([5000])).toEqual({ status: 'incomplete' });
    expect(evaluatePanelVotes([0, 0])).toEqual({ status: 'decided', decidedShareBps: 0, kind: 'majority' });
    expect(evaluatePanelVotes([7500, 7500])).toEqual({ status: 'decided', decidedShareBps: 7500, kind: 'majority' });
    expect(evaluatePanelVotes([2500, 7500])).toEqual({ status: 'incomplete' });
    expect(evaluatePanelVotes([0, 2500, 10000])).toEqual({ status: 'decided', decidedShareBps: 2500, kind: 'middle_vote' });
    expect(evaluatePanelVotes([10000, 10000, 10000])).toEqual({ status: 'decided', decidedShareBps: 10000, kind: 'unanimous' });

    // 1. 0 / 0 / missing -> immediate 0% worker ruling
    {
      const { machine, clock } = setupSeatedUsPanel('esc_vote_0_0_missing');
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 0).ok).toBe(true);
      expect(machine.state.status).toBe('disputed_panel_voting');
      const v2 = voteWithProof(machine, activeSeatToken(machine, 1), 0);
      expect(v2.ok).toBe(true);
      expect(machine.state.status).toBe('disputed_pending_receipt');
      expect(machine.state.pendingReceiptTarget?.workerShareBps).toBe(0);
      includeAndReconcileLatest(machine, clock.nowMs());
      expect(machine.state.status).toBe('resolved_panel');
      expect(machine.state.finalLedger?.workerCredit).toBe(0n);
      expect(machine.state.finalLedger?.panelFeeCredit).toBe(15_000_000n);
      expect(machine.state.finalLedger?.refundToCredit).toBe(520_000_000n); // 500 pay + 20 unused fee
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 2. 75 / 75 / missing -> immediate 75% worker ruling
    {
      const { machine, clock } = setupSeatedUsPanel('esc_vote_75_75_missing');
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 7500).ok).toBe(true);
      expect(voteWithProof(machine, activeSeatToken(machine, 1), 7500).ok).toBe(true);
      expect(machine.state.status).toBe('disputed_pending_receipt');
      includeAndReconcileLatest(machine, clock.nowMs());
      expect(machine.state.status).toBe('resolved_panel');
      expect(machine.state.finalLedger?.workerCredit).toBe(375_000_000n);
      expect(machine.state.finalLedger?.panelFeeCredit).toBe(15_000_000n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 3. 25 / 75 / missing -> unresolved, triggers worker-protective 100% timeout if deadline passes
    {
      const { machine, clock } = setupSeatedUsPanel('esc_vote_25_75_missing');
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 2500).ok).toBe(true);
      expect(voteWithProof(machine, activeSeatToken(machine, 1), 7500).ok).toBe(true);
      expect(machine.state.status).toBe('disputed_panel_voting');
      expect(machine.state.pendingReceiptTarget).toBeNull();
      clock.setMs(machine.state.disputeDeadlineMs! + 1);
      expect(machine.permissionlessClaimAfterDisputeTimeout().ok).toBe(true);
      expect(machine.state.status).toBe('timed_out_worker_paid');
      expect(machine.state.finalLedger?.workerCredit).toBe(500_000_000n);
      expect(machine.state.finalLedger?.refundToCredit).toBe(15_000_000n);
      expect(machine.state.finalLedger?.panelFeeCredit).toBe(0n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 4. 0 / 25 / 100 -> 25% middle-vote worker ruling
    {
      const { machine, clock } = setupSeatedUsPanel('esc_vote_0_25_100');
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 0).ok).toBe(true);
      expect(voteWithProof(machine, activeSeatToken(machine, 1), 2500).ok).toBe(true);
      expect(machine.state.status).toBe('disputed_panel_voting');
      expect(voteWithProof(machine, activeSeatToken(machine, 2), 10000).ok).toBe(true);
      expect(machine.state.panelDecisionKind).toBe('middle_vote');
      includeAndReconcileLatest(machine, clock.nowMs());
      expect(machine.state.status).toBe('resolved_panel');
      expect(machine.state.finalLedger?.workerCredit).toBe(125_000_000n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 5. 100 / 100 / late 0 -> 100% ruling established immediately; late 0 rejected and cannot alter ruling
    {
      const { machine, clock } = setupSeatedUsPanel('esc_vote_100_100_late_0');
      const seat3Token = activeSeatToken(machine, 2);
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 10000).ok).toBe(true);
      expect(voteWithProof(machine, activeSeatToken(machine, 1), 10000).ok).toBe(true);
      expect(machine.state.status).toBe('disputed_pending_receipt');
      expect(voteWithProof(machine, seat3Token, 0)).toEqual({
        ok: false,
        reason: 'ruling_already_established',
      });
      includeAndReconcileLatest(machine, clock.nowMs());
      expect(machine.state.status).toBe('resolved_panel');
      expect(machine.state.finalLedger?.workerCredit).toBe(500_000_000n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 6. One vote only -> unresolved, worker-protective 100% timeout
    {
      const { machine, clock } = setupSeatedUsPanel('esc_vote_one_only');
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 5000).ok).toBe(true);
      expect(machine.state.status).toBe('disputed_panel_voting');
      clock.setMs(machine.state.disputeDeadlineMs! + 1);
      expect(machine.permissionlessClaimAfterDisputeTimeout().ok).toBe(true);
      expect(machine.state.status).toBe('timed_out_worker_paid');
      expect(machine.state.finalLedger?.workerCredit).toBe(500_000_000n);
      expect(machine.state.finalLedger?.panelFeeCredit).toBe(0n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }
  });
});

describe('Slice 6.2 Finding 2 — Immediate recusal revocation & replacement_pending', () => {
  it('immediately revokes access & invalidates departing vote during outage, survives restart, preserves unaffected votes, and completes replacement', () => {
    let failReplacement = true;
    const pool = makeUsPanelPool(10); // 13 US candidates (>= 12 for O4.5 C initial draw + replacement)
    const directory: CandidateDirectory = {
      lookup: (q) =>
        failReplacement
          ? { ok: false, reason: 'directory_unavailable' }
          : { ok: true, candidates: refreshAvailability(pool, q.nowMs) },
    };

    // Initially succeed for seating, then trigger outage for recusal
    failReplacement = false;
    const { machine, clock, thread, chain } = setupSeatedUsPanel('esc_recusal_outage', { directory });
    const originalDeadline = machine.state.disputeDeadlineMs;
    const originalEvidenceDeadline = machine.state.evidenceDeadlineMs;

    const seat1Token = activeSeatToken(machine, 0);
    const seat2Token = activeSeatToken(machine, 1);
    const seat3Token = activeSeatToken(machine, 2);
    const seat2PersonId =
      machine.state.panelSeats[1]!.seatStatus === 'active' ? machine.state.panelSeats[1]!.personId : '';

    // Seat 1 votes 75%, Seat 2 votes 25% (two different votes -> still open)
    expect(voteWithProof(machine, seat1Token, 7500).ok).toBe(true);
    expect(voteWithProof(machine, seat2Token, 2500).ok).toBe(true);
    expect(machine.state.status).toBe('disputed_panel_voting');

    // Directory goes down -> Seat 2 recuses
    failReplacement = true;
    const recuseRes = machine.recusePanelSeat('seat_2');
    expect(recuseRes.ok).toBe(true);
    expect(recuseRes.replacementOutcome).toBe('retryable_outage');
    expect(machine.state.status).toBe('disputed_panel_replacement_pending');
    expect(machine.state.authorityMode).toBe('panel_active'); // outage != shortage!
    expect(machine.state.disputeDeadlineMs).toBe(originalDeadline);
    expect(machine.state.evidenceDeadlineMs).toBe(originalEvidenceDeadline);

    // Departing seat 2 is IMMEDIATELY revoked for reading & voting; unfinalized vote invalidated; seat 1 vote preserved
    expect(thread.readAsSeat(seat2Token).allowed).toBe(false);
    expect(voteWithProof(machine, seat2Token, 2500)).toEqual({
      ok: false,
      reason: 'panel_replacement_pending',
    });
    expect(machine.state.panelSeats[1]!.seatStatus).toBe('replacement_pending');
    expect(machine.state.panelSeats[1]!.voteBps).toBeNull();
    expect(machine.state.panelSeats[0]!.voteBps).toBe(7500); // Unaffected seat 1 preserved!

    // Process crash & restart while replacement is pending
    const savedState = serializePilotCase(machine.state);
    const savedThread = thread.serializeThreadState();
    const savedChain = chain.serializeChainState();

    const restoredThread = FakeCaseThreadSink.restoreThreadState(savedThread);
    const restoredChain = FakeEscrowSettlementChain.restoreChainState(savedChain);
    const restored = new ArbitrationPilotMachine(deserializePilotCase(savedState), {
      clock,
      directory,
      thread: restoredThread,
      authorizedSafeSigners: SAFE_SIGNERS,
      chain: restoredChain,
    });

    // After restart: recused token STILL revoked, recused person STILL excluded
    expect(restoredThread.readAsSeat(seat2Token).allowed).toBe(false);
    expect(restored.state.excludedPersonIds).toContain(seat2PersonId);
    expect(restored.retryPanelReplacement().ok).toBe(false); // still outage

    // Directory recovers -> replacement seats a fresh domestic candidate (never recused seat 2!)
    const originalSeatedIds = new Set(machine.state.panelSeats.map((s) => s.candidateId).filter(Boolean));
    failReplacement = false;
    const repRes = restored.retryPanelReplacement();
    expect(repRes.ok).toBe(true);
    expect(repRes.replacementOutcome).toBe('inviting');
    acceptAllPendingInvitations(restored);
    expect(restored.state.status).toBe('disputed_panel_voting');
    expect(restored.state.panelSeats[1]!.seatStatus).toBe('active');
    expect(restored.state.panelSeats[1]!.candidateId).not.toBeNull();
    expect(originalSeatedIds.has(restored.state.panelSeats[1]!.candidateId!)).toBe(false);
    expect(restored.state.panelSeats[1]!.personId).not.toBe(seat2PersonId);
    expect(restored.state.panelSeats[0]!.voteBps).toBe(7500); // Still preserved!

    // Seat 3 votes 75% -> matches preserved Seat 1 (75 / 75) -> immediate 75% ruling!
    expect(voteWithProof(restored, seat3Token, 7500).ok).toBe(true);
    expect(restored.state.status).toBe('disputed_pending_receipt');
    includeAndReconcileLatest(restored, clock.nowMs());
    expect(restored.state.status).toBe('resolved_panel');
    expect(restored.state.finalLedger?.workerCredit).toBe(375_000_000n);
    assertConservation(restored.state.snapshot, restored.state.finalLedger!);
  });

  it('revokes all remaining panel authority on confirmed replacement shortage, handles deadline expiry while waiting, and rejects recusal after ruling', () => {
    // 1. Confirmed replacement shortage (12 at initial draw, 0 available on replacement) -> Safe fallback
    {
      const { machine, clock, thread } = setupSeatedUsPanel('esc_recusal_shortage', {
        directory: makeExhaustingAfterSeatingDirectory(),
      });
      const seat1Token = activeSeatToken(machine, 0);
      const seat3Token = activeSeatToken(machine, 2);
      const originalEvidenceDeadline = machine.state.evidenceDeadlineMs;

      const res = machine.recusePanelSeat('seat_2');
      expect(res.ok).toBe(true);
      expect(res.replacementOutcome).toBe('safe_fallback');
      expect(machine.state.authorityMode).toBe('safe_fallback_locked');
      expect(machine.state.status).toBe('disputed_safe_review');
      expect(machine.state.evidenceDeadlineMs).toBe(originalEvidenceDeadline); // never reset!

      // All remaining panel tokens revoked; zero simultaneous panel + Safe authority
      expect(thread.getActiveSeatCount()).toBe(0);
      expect(thread.readAsSeat(seat1Token).allowed).toBe(false);
      expect(thread.readAsSeat(seat3Token).allowed).toBe(false);
      expect(voteWithProof(machine, seat1Token, 5000).ok).toBe(false);

      expect(machine.approveSafeRuling({ signerId: 'safe-signer-1', role: 'safe_signer', workerShareBps: 5000 }).ok).toBe(true);
      expect(machine.approveSafeRuling({ signerId: 'safe-signer-2', role: 'safe_signer', workerShareBps: 5000 }).ok).toBe(true);
      includeAndReconcileLatest(machine, clock.nowMs());
      expect(machine.state.status).toBe('resolved_safe');
      expect(machine.state.finalLedger?.safeFeeCredit).toBe(15_000_000n);
      expect(machine.state.finalLedger?.panelFeeCredit).toBe(0n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 2. Deadline expires while waiting in replacement_pending -> worker-protective timeout
    {
      let outage = false;
      const pool = makeUsPanelPool();
      const dir: CandidateDirectory = {
        lookup: (q) => (outage ? { ok: false, reason: 'timeout' } : { ok: true, candidates: refreshAvailability(pool, q.nowMs) }),
      };
      const { machine, clock } = setupSeatedUsPanel('esc_recusal_timeout', { directory: dir });
      outage = true;
      expect(machine.recusePanelSeat('seat_1').replacementOutcome).toBe('retryable_outage');
      clock.setMs(machine.state.disputeDeadlineMs! + 1);
      expect(machine.retryPanelReplacement()).toEqual({ ok: false, reason: 'dispute_window_expired' });
      expect(machine.permissionlessClaimAfterDisputeTimeout().ok).toBe(true);
      expect(machine.state.status).toBe('timed_out_worker_paid');
      expect(machine.state.finalLedger?.workerCredit).toBe(500_000_000n);
      expect(machine.state.finalLedger?.refundToCredit).toBe(15_000_000n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 3. Recusal rejected once 2 matching votes have established a ruling
    {
      const { machine } = setupSeatedUsPanel('esc_recusal_after_ruling');
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 7500).ok).toBe(true);
      expect(voteWithProof(machine, activeSeatToken(machine, 1), 7500).ok).toBe(true);
      expect(machine.recusePanelSeat('seat_3')).toEqual({ ok: false, reason: 'ruling_already_established' });
    }
  });
});

describe('Slice 6.2 Finding 3 — Authoritative evidenceDeadlineMs enforcement', () => {
  it('enforces exact boundaries (-1ms, exact, +1ms) for both parties, caps at disputeDeadlineMs, and preserves across restart & fallback', () => {
    // 1. Cap check: syntheticEvidenceWindowMs (8d) capped to disputeDeadlineMs when disputeWindow is 7d (O4.14-B min 7d)
    {
      const { machine, thread } = setupSeatedUsPanel('esc_ev_cap', {
        disputeWindowSecOverride: 7 * 24 * 3600,
        syntheticEvidenceWindowSecOverride: 8 * 24 * 3600,
        skipAdvanceToVotingWindow: true,
      });
      expect(machine.state.evidenceDeadlineMs).toBe(machine.state.disputeDeadlineMs);
      expect(thread.getAllCaseMessages()[0]?.deadlineMs).toBe(machine.state.evidenceDeadlineMs);
    }

    // 2. Boundary checks at deadline - 1ms, deadline, deadline + 1ms + restart & fallback preservation
    {
      const { machine, clock, thread, chain, directory } = setupSeatedUsPanel('esc_ev_bounds', {
        directory: makeExhaustingAfterSeatingDirectory(), // forces Safe fallback on recusal
        skipAdvanceToVotingWindow: true,
      });
      const evDeadline = machine.state.evidenceDeadlineMs!;
      expect(evDeadline).toBeLessThanOrEqual(machine.state.disputeDeadlineMs!);
      expect(thread.getAllCaseMessages()[0]?.deadlineMs).toBe(evDeadline);

      // Accepted at deadline - 1ms (hirer)
      clock.setMs(evDeadline - 1);
      expect(machine.submitEvidence({ party: 'hirer', evidenceRef: 'ev_h1', summary: 'Before cutoff' }).ok).toBe(true);

      // Restart + transition to Safe fallback: evidenceDeadlineMs must stay identical!
      const restoredThread = FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState());
      const restored = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
        clock,
        directory,
        thread: restoredThread,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain: FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState()),
      });
      expect(restored.recusePanelSeat('seat_1').replacementOutcome).toBe('safe_fallback');
      expect(restored.state.evidenceDeadlineMs).toBe(evDeadline);
      const safeMsg = restoredThread.getAllCaseMessages().find((m) => m.kind === 'system_safe_assigned');
      expect(safeMsg?.deadlineMs).toBe(evDeadline);

      // Accepted at exact deadline (worker, inclusive)
      clock.setMs(evDeadline);
      expect(restored.submitEvidence({ party: 'worker', evidenceRef: 'ev_w1', summary: 'At exact cutoff' }).ok).toBe(true);

      // Rejected at deadline + 1ms for both parties (even though disputeDeadlineMs is still days away!)
      clock.setMs(evDeadline + 1);
      expect(restored.state.disputeDeadlineMs!).toBeGreaterThan(clock.nowMs());
      expect(restored.submitEvidence({ party: 'hirer', evidenceRef: 'ev_h2', summary: 'Too late' })).toEqual({
        ok: false,
        reason: 'evidence_deadline_passed',
      });
      expect(restored.submitEvidence({ party: 'worker', evidenceRef: 'ev_w2', summary: 'Too late' })).toEqual({
        ok: false,
        reason: 'evidence_deadline_passed',
      });
    }
  });
});

describe('Slice 6.2 Finding 4 — Settlement reconciliation before timeout (all 10 regression scenarios)', () => {
  it('handles pre-deadline inclusion observed late, late inclusion revert, pre-deadline revert + retry, RPC outage, races, restarts, and conflicting callbacks', () => {
    // 1. Ruling included before deadline, receipt observed AFTER deadline -> settles as valid ruling!
    {
      const { machine, clock, chain } = setupSeatedUsPanel('esc_rec_1_late_obs');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 2500).ok).toBe(true);
      const v2 = voteWithProof(machine, activeSeatToken(machine, 1), 2500);
      expect(v2.ok).toBe(true);
      chain.includeTx(v2.txId!, deadline - 5_000); // included BEFORE deadline

      // Plane observes receipt AFTER deadline
      clock.setMs(deadline + 30_000);
      expect(machine.permissionlessClaimAfterDisputeTimeout().ok).toBe(true); // reconciles to ruling, NOT timeout!
      expect(machine.state.status).toBe('resolved_panel');
      expect(machine.state.verifiedIncludedAtMs).toBe(deadline - 5_000);
      expect(machine.state.verifiedObservedAtMs).toBe(deadline + 30_000);
      expect(machine.state.finalLedger?.workerCredit).toBe(125_000_000n);
      expect(machine.state.finalLedger?.panelFeeCredit).toBe(15_000_000n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 2. Ruling submitted before deadline, but included AFTER deadline -> reverts on chain; timeout pays 100% worker!
    {
      const { machine, clock, chain } = setupSeatedUsPanel('esc_rec_2_late_inc');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 0).ok).toBe(true);
      const v2 = voteWithProof(machine, activeSeatToken(machine, 1), 0);
      const inc = chain.includeTx(v2.txId!, deadline + 2_000); // included AFTER deadline -> reverts!
      expect(inc.status).toBe('included_reverted');

      clock.setMs(deadline + 3_000);
      expect(machine.reconcileSettlement()).toEqual({ ok: false, reason: 'submitted_tx_reverted_unresolved_on_chain' });
      expect(machine.state.finalLedger).toBeNull();
      expect(machine.permissionlessClaimAfterDisputeTimeout().ok).toBe(true);
      expect(machine.state.status).toBe('timed_out_worker_paid');
      expect(machine.state.finalLedger?.workerCredit).toBe(500_000_000n);
      expect(machine.state.finalLedger?.panelFeeCredit).toBe(0n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 3. Ruling reverted before deadline -> not finalized, retried before deadline, settles once verified!
    {
      const { machine, clock, chain } = setupSeatedUsPanel('esc_rec_3_revert_retry');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 5000).ok).toBe(true);
      const firstTx = voteWithProof(machine, activeSeatToken(machine, 1), 5000);
      chain.includeTx(firstTx.txId!, deadline - 3_500_000, { forceExecutionRevert: true });
      clock.setMs(deadline - 3_500_000);

      expect(machine.reconcileSettlement().ok).toBe(false);
      expect(machine.state.finalLedger).toBeNull();
      const retry = machine.resubmitPendingRulingTx();
      expect(retry.ok).toBe(true);
      chain.includeTx(retry.txId!, deadline - 3_400_000);
      clock.setMs(deadline - 3_400_000);
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('resolved_panel');
      expect(machine.state.finalLedger?.workerCredit).toBe(250_000_000n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 4 & 5. Pending tx + unavailable RPC at deadline -> disputed_settlement_uncertain; RPC recovers -> reconciles!
    {
      const { machine, clock, chain } = setupSeatedUsPanel('esc_rec_4_5_rpc_outage');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 7500).ok).toBe(true);
      const v2 = voteWithProof(machine, activeSeatToken(machine, 1), 7500);
      chain.includeTx(v2.txId!, deadline - 1_000); // actually succeeded on chain!

      // Plane RPC fails at deadline -> MUST remain uncertain, NEVER declare timeout or pay out!
      chain.setRpcAvailable(false, 'rpc_503');
      clock.setMs(deadline + 1_000);
      expect(machine.permissionlessClaimAfterDisputeTimeout()).toEqual({
        ok: false,
        reason: 'settlement_outcome_uncertain:rpc_503',
      });
      expect(machine.state.status).toBe('disputed_settlement_uncertain');
      expect(machine.state.finalLedger).toBeNull();

      // RPC recovers -> authoritative reconciliation finalizes the pre-deadline ruling!
      chain.setRpcAvailable(true);
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('resolved_panel');
      expect(machine.state.finalLedger?.workerCredit).toBe(375_000_000n);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 6. Timeout claim winning settlement race (permissionless on-chain even while plane RPC is down!)
    {
      const { machine, clock, chain } = setupSeatedUsPanel('esc_rec_6_timeout_wins_race');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 0).ok).toBe(true);
      const rulingTx = voteWithProof(machine, activeSeatToken(machine, 1), 0);
      // Ruling stays in mempool; plane RPC drops; worker submits permissionless timeout directly on chain!
      chain.setRpcAvailable(false, 'timeout');
      const directTimeout = chain.submitAndIncludeDirectTimeoutClaim({
        escrowId: machine.state.snapshot.escrowId,
        disputeDeadlineMs: deadline,
        includedAtMs: deadline + 1_000,
        timeoutLedger: buildTimeoutLedger(machine.state.snapshot),
      });
      expect(directTimeout.inclusion.status).toBe('included_success');
      // Delayed ruling mines after timeout -> reverts on chain
      expect(chain.includeTx(rulingTx.txId!, deadline + 3_000).status).toBe('included_reverted');

      clock.setMs(deadline + 5_000);
      chain.setRpcAvailable(true);
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('timed_out_worker_paid');
      expect(machine.state.finalLedger?.workerCredit).toBe(500_000_000n);
      expect(machine.state.finalLedger?.panelFeeCredit).toBe(0n);
      expect(machine.state.adverseRecordForHirer).toBe(false);
      expect(machine.state.adverseRecordForWorker).toBe(false);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 7. Ruling winning settlement race against competing post-deadline timeout attempt
    {
      const { machine, clock, chain } = setupSeatedUsPanel('esc_rec_7_ruling_wins_race');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 5000).ok).toBe(true);
      const rulingTx = voteWithProof(machine, activeSeatToken(machine, 1), 5000);
      expect(chain.includeTx(rulingTx.txId!, deadline - 500).status).toBe('included_success');

      // Worker submits direct timeout at deadline + 1s -> reverts already_settled on chain!
      const directTimeout = chain.submitAndIncludeDirectTimeoutClaim({
        escrowId: machine.state.snapshot.escrowId,
        disputeDeadlineMs: deadline,
        includedAtMs: deadline + 1_000,
        timeoutLedger: buildTimeoutLedger(machine.state.snapshot),
      });
      expect(directTimeout.inclusion.status).toBe('included_reverted');

      clock.setMs(deadline + 2_000);
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('resolved_panel');
      expect(machine.state.verifiedReceiptTxId).toBe(rulingTx.txId);
      assertConservation(machine.state.snapshot, machine.state.finalLedger!);
    }

    // 8 & 9. Restart with unresolved settlement + duplicate & conflicting receipt callbacks
    {
      const { machine, clock, thread, chain, directory } = setupSeatedUsPanel('esc_rec_8_9_restart_callbacks');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 7500).ok).toBe(true);
      const v2 = voteWithProof(machine, activeSeatToken(machine, 1), 7500);

      // Crash & restart while tx is unresolved in mempool
      const restoredChain = FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState());
      const restored = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
        clock,
        directory,
        thread: FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState()),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain: restoredChain,
      });
      expect(restored.state.status).toBe('disputed_pending_receipt');

      // Callback while tx is still mempool_pending on chain -> MUST NOT finalize!
      const expected = restored.state.pendingReceiptTarget!.expectedLedger;
      clock.setMs(deadline + 2);
      const unincludedCallback: SettlementReceipt = {
        txId: v2.txId!,
        escrowId: restored.state.snapshot.escrowId,
        status: 'verified',
        targetStatus: 'resolved_panel',
        workerShareBps: 7500,
        includedAtMs: deadline - 1_000,
        observedAtMs: deadline + 2,
        ...expected,
      };
      expect(restored.applySettlementReceipt(unincludedCallback)).toEqual({
        ok: false,
        reason: 'unverified_callback_chain_not_settled',
      });
      expect(restored.state.finalLedger).toBeNull();

      // Include ruling on chain BEFORE deadline, then observe via callback AFTER deadline -> finalizes!
      expect(restoredChain.includeTx(v2.txId!, deadline - 1_000).status).toBe('included_success');
      expect(restored.applySettlementReceipt(unincludedCallback).ok).toBe(true);
      // Duplicate identical callback -> idempotent OK
      expect(restored.applySettlementReceipt(unincludedCallback).ok).toBe(true);
      // Conflicting callback (different txId / timeout after ruling) -> rejected with zero mutation!
      clock.setMs(deadline + 6_000);
      const conflictingCallback: SettlementReceipt = {
        txId: '0xtx_conflict_timeout',
        escrowId: restored.state.snapshot.escrowId,
        status: 'verified',
        targetStatus: 'timed_out_worker_paid',
        workerShareBps: 10000,
        includedAtMs: deadline + 5_000,
        observedAtMs: deadline + 6_000,
        ...buildTimeoutLedger(restored.state.snapshot),
      };
      expect(restored.applySettlementReceipt(conflictingCallback)).toEqual({
        ok: false,
        reason: 'conflicting_callback_tx_id',
      });
      expect(restored.state.status).toBe('resolved_panel');
      expect(restored.state.finalLedger?.panelFeeCredit).toBe(15_000_000n);
      expect(restored.state.finalLedger?.safeFeeCredit).toBe(0n);
      assertConservation(restored.state.snapshot, restored.state.finalLedger!);
    }
  });
});

describe('0149 OneOff standard pricing', () => {
  for (const [marketCountry, caseLanguage, minimum, minimumFee] of [
    ['US', 'en', 50_000_000n, 2_000_000n],
    ['MX', 'es', 30_000_000n, 1_200_000n],
    ['BR', 'pt', 100_000_000n, 4_000_000n],
  ] as const) {
    it(`separates the hiring fee and strict deposit threshold in ${marketCountry}`, () => {
      const registry = new MutableMarketPolicyRegistry();
      const quote = (payAmount: bigint) => freezeMarketQuote(registry, {
        escrowId: `pricing_${marketCountry}_${payAmount}`,
        marketCountry,
        payAmount,
        funderId: 'h1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        workPlace: { kind: 'remote', hirerCountry: marketCountry, caseLanguage },
      });
      expect(() => quote(minimum - 1n)).toThrow('below_market_minimum');
      expect(quote(minimum).protocolFeeFunded).toBe(minimumFee);
      const line = 6n * minimum;
      expect(quote(line).expectedTotalFunded).toBe(line + 6n * minimumFee);
      const higher = quote(line + 1n);
      expect(higher.disputeDepositFunded).toBe(line * 3n / 100n);
      expect(higher.expectedTotalFunded).toBe(line + 1n + 6n * minimumFee + line * 3n / 100n);
    });
  }
});

describe('Preserved Slice 6.1 architecture invariants (0142 & 0130)', () => {
  it('preserves 6x threshold, dual 24h clocks, launch 2-of-3 Safe, own-job exclusion, US remote BR/MX, and on-site BR expansion', () => {
    const registry = new MutableMarketPolicyRegistry();
    const metrics: PilotCaseMetrics[] = [];

    // 1. Exact 6x (300 USDC) vs 6x + 1 (300.000001 USDC) + policy immutability
    const atLine = freezeMarketQuote(registry, {
      escrowId: 'esc_line_300',
      marketCountry: 'US',
      payAmount: 300_000_000n,
      funderId: 'h1',
      workerId: 'w1',
      jobStartTimeMs: T0,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    const aboveLine = freezeMarketQuote(registry, {
      escrowId: 'esc_line_300_1',
      marketCountry: 'US',
      payAmount: 300_000_001n,
      funderId: 'h1',
      refundToId: 'refund_separate',
      workerId: 'w1',
      jobStartTimeMs: T0,
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    expect(atLine.disputeEligible).toBe(false);
    expect(atLine.disputeDepositFunded).toBe(0n);
    expect(aboveLine.disputeEligible).toBe(true);
    expect(aboveLine.disputeDepositFunded).toBe(9_000_000n);
    registry.update('US', { policyVersion: 'us-v2', defaultResolverPhase: 'post_launch_panel_with_safe_fallback' });
    expect(aboveLine.policyVersion).toBe('us-v2-2026-12-20');
    expect(aboveLine.resolverPhase).toBe('launch_safe_only');

    // 2. Own-job exclusion & Launch 2-of-3 Safe
    const ownJob = freezeMarketQuote(registry, {
      escrowId: 'esc_own',
      marketCountry: 'US',
      payAmount: 500_000_000n,
      funderId: 'cofferdam',
      workerId: 'w1',
      isCofferdamFunded: true,
      jobStartTimeMs: T0,
      resolverPhase: 'launch_safe_only',
      workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
    });
    const ownM = new ArbitrationPilotMachine(createPilotCase(ownJob), {
      clock: createFakeClock(T0),
      directory: makeStaticDirectory([]),
      thread: new FakeCaseThreadSink(),
      authorizedSafeSigners: SAFE_SIGNERS,
    });
    expect(ownM.witnessCheckIn(buildValidPhaseConfirmation(ownM.state.snapshot, 'check_in', 'conf_in_1')).ok).toBe(true);
    expect(ownM.openDispute('hirer')).toEqual({ ok: false, reason: 'own_job_excluded' });

    // 3. US remote hiring workers in BR & MX -> English US panel, blind-operator thread, 0 prior history
    const usEnEligible = makeUsPanelPool(9);
    const usEnEligibleIds = new Set(usEnEligible.map((c) => c.candidateId));
    const remotePool: ArbiterCandidate[] = [
      makeCandidate({ candidateId: 'br_1', country: 'BR', verifiedLanguages: ['pt', 'en'], distanceKm: 1 }),
      makeCandidate({ candidateId: 'mx_1', country: 'MX', verifiedLanguages: ['es', 'en'], distanceKm: 2 }),
      makeCandidate({ candidateId: 'us_es', country: 'US', verifiedLanguages: ['es'], distanceKm: 3 }),
      ...usEnEligible,
    ];
    for (const wc of ['BR', 'MX'] as const satisfies readonly CountryCode[]) {
      const snap = freezeMarketQuote(registry, {
        escrowId: `esc_remote_${wc}`,
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'hirer_us',
        workerId: `worker_${wc}`,
        jobStartTimeMs: T0,
        resolverPhase: 'post_launch_panel_with_safe_fallback',
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en', workerCountryForTestOnly: wc },
      });
      const clock = createFakeClock(T0);
      const thread = new FakeCaseThreadSink();
      thread.addPreDisputePrivateMessage({ id: 'p0', sender: 'hirer', body: 'private', atMs: T0 - 100 });
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeStaticDirectory(remotePool),
        thread,
        authorizedSafeSigners: SAFE_SIGNERS,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(m.state.snapshot, 'check_in', 'conf_in_2')).ok).toBe(true);
      expect(m.openDispute('worker').ok).toBe(true);
      clock.advanceMs(PILOT_DURATIONS_MS.FORTY_EIGHT_HOURS + 1);
      expect(m.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(m);
      const seatedRemoteIds = m.state.panelSeats.map((s) => s.candidateId);
      expect(new Set(seatedRemoteIds).size).toBe(3);
      for (const id of seatedRemoteIds) {
        expect(usEnEligibleIds.has(id!)).toBe(true);
      }
      expect(thread.getAllCaseMessages()[0]?.text).toContain(PANEL_SEATED_SYSTEM_MESSAGE);
      expect(thread.readAsSeat(activeSeatToken(m, 0)).visiblePriorMessages).toHaveLength(0);
      clock.setMs(m.state.rebuttalDeadlineMs! + 1);
      expect(voteWithProof(m, activeSeatToken(m, 0), 5000).ok).toBe(true);
      expect(voteWithProof(m, activeSeatToken(m, 1), 5000).ok).toBe(true);
      includeAndReconcileLatest(m, clock.nowMs());
      expect(m.state.status).toBe('resolved_panel');
      thread.assertNoIdentityOrAreaLeak(['ring0:', 'ring1:']);
      metrics.push(m.getMetrics());
    }

    // 4. On-site BR local -> country expansion excluding closer AR/PY candidates (12 domestic BR across 3 rings)
    const brEligible: ArbiterCandidate[] = [
      ...Array.from({ length: 4 }, (_, i) =>
        makeCandidate({
          candidateId: `br_r0_${i}`,
          country: 'BR',
          verifiedLanguages: ['pt'],
          coarseAreaRings: ['ring0:foz', 'ring1:pr', 'country:BR'],
          distanceKm: 5 + i,
        }),
      ),
      ...Array.from({ length: 4 }, (_, i) =>
        makeCandidate({
          candidateId: `br_r1_${i}`,
          country: 'BR',
          verifiedLanguages: ['pt'],
          coarseAreaRings: ['ring1:pr', 'country:BR'],
          distanceKm: 40 + i,
        }),
      ),
      ...Array.from({ length: 4 }, (_, i) =>
        makeCandidate({
          candidateId: `br_r2_${i}`,
          country: 'BR',
          verifiedLanguages: ['pt'],
          coarseAreaRings: ['country:BR'],
          distanceKm: 300 + i,
        }),
      ),
    ];
    const brEligibleIds = new Set(brEligible.map((c) => c.candidateId));
    const brPool: ArbiterCandidate[] = [
      makeCandidate({ candidateId: 'ar_near', country: 'AR', coarseAreaRings: ['ring0:foz'], distanceKm: 1 }),
      makeCandidate({ candidateId: 'py_near', country: 'PY', coarseAreaRings: ['ring0:foz'], distanceKm: 2 }),
      ...brEligible,
    ];
    const brSnap = freezeMarketQuote(registry, {
      escrowId: 'esc_br_onsite',
      marketCountry: 'BR',
      payAmount: 1_000_000_000n,
      funderId: 'h_br',
      workerId: 'w_br',
      jobStartTimeMs: T0,
      resolverPhase: 'post_launch_panel_with_safe_fallback',
      workPlace: { kind: 'onsite', jobCountry: 'BR', caseLanguage: 'pt', coarseAreaRings: ['ring0:foz', 'ring1:pr', 'country:BR'] },
    });
    const brClock = createFakeClock(T0);
    const brThread = new FakeCaseThreadSink();
    const brM = new ArbitrationPilotMachine(createPilotCase(brSnap), {
      clock: brClock,
      directory: makeStaticDirectory(brPool),
      thread: brThread,
      authorizedSafeSigners: SAFE_SIGNERS,
    });
    expect(brM.witnessCheckIn(buildValidPhaseConfirmation(brM.state.snapshot, 'check_in', 'conf_in_3')).ok).toBe(true);
    expect(brM.openDispute('hirer').ok).toBe(true);
    brClock.advanceMs(PILOT_DURATIONS_MS.FORTY_EIGHT_HOURS + 1);
    expect(brM.beginAdjudication().ok).toBe(true);
    acceptAllPendingInvitations(brM);
    expect(brM.state.selectionRingExpandedTo).toBe(2);
    const seatedBrIds = brM.state.panelSeats.map((s) => s.candidateId);
    expect(new Set(seatedBrIds).size).toBe(3);
    for (const id of seatedBrIds) {
      expect(brEligibleIds.has(id!)).toBe(true);
    }
    brClock.setMs(brM.state.rebuttalDeadlineMs! + 1);
    expect(voteWithProof(brM, activeSeatToken(brM, 0), 10000).ok).toBe(true);
    expect(voteWithProof(brM, activeSeatToken(brM, 1), 10000).ok).toBe(true);
    includeAndReconcileLatest(brM, brClock.nowMs());
    expect(brM.state.status).toBe('resolved_panel');
    brThread.assertNoIdentityOrAreaLeak(['ring0:foz', 'ring1:pr']);
    metrics.push(brM.getMetrics());

    expect(metrics).toHaveLength(3);
  });
});

describe('Slice 6.3 Important 1 — Authoritative single-path settlement & exact ledger verification', () => {
  it('blocks unverified callbacks/reverts while pending, recovers after inclusion, rejects every single-field conflict, and enforces exact ledger recomputation', () => {
    // 1. Callback while pending cannot finalize, record revert, or unlock retry; recovery after inclusion works
    {
      const { machine, clock, chain, thread } = setupSeatedUsPanel('esc_63_imp1_pending');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 5000).ok).toBe(true);
      const v2 = voteWithProof(machine, activeSeatToken(machine, 1), 5000);
      clock.setMs(deadline - 60_000);
      expect(v2.ok).toBe(true);
      const expected = machine.state.pendingReceiptTarget!.expectedLedger;

      // Spoofed 'verified' callback while tx is still mempool_pending
      expect(
        machine.applySettlementReceipt({
          txId: v2.txId!,
          escrowId: machine.state.snapshot.escrowId,
          status: 'verified',
          targetStatus: 'resolved_panel',
          workerShareBps: 5000,
          includedAtMs: clock.nowMs(),
          observedAtMs: clock.nowMs(),
          ...expected,
        }),
      ).toEqual({ ok: false, reason: 'unverified_callback_chain_not_settled' });
      expect(machine.state.status).toBe('disputed_pending_receipt');
      expect(machine.state.finalLedger).toBeNull();

      // Unverified 'reverted' callback cannot mutate reconcileStatus or unlock resubmitPendingRulingTx()
      expect(
        machine.applySettlementReceipt({
          txId: v2.txId!,
          escrowId: machine.state.snapshot.escrowId,
          status: 'reverted',
          revertReason: 'execution_reverted',
          targetStatus: 'resolved_panel',
          workerShareBps: 5000,
          ...expected,
        }),
      ).toEqual({ ok: false, reason: 'unverified_revert_callback_rejected' });
      expect(machine.state.submittedSettlementTxs[0]?.reconcileStatus).toBe('pending');
      expect(machine.resubmitPendingRulingTx()).toEqual({
        ok: false,
        reason: 'unresolved_tx_already_in_flight',
      });

      // Pending callback rejected cleanly with zero mutation
      expect(
        machine.applySettlementReceipt({
          txId: v2.txId!,
          escrowId: machine.state.snapshot.escrowId,
          status: 'pending',
          targetStatus: 'resolved_panel',
          workerShareBps: 5000,
          ...expected,
        }),
      ).toEqual({ ok: false, reason: 'receipt_not_verified:pending' });

      // Now confirm chain revert -> reconciles and unlocks retry!
      const revertAt = deadline - 50_000;
      chain.includeTx(v2.txId!, revertAt, { forceExecutionRevert: true });
      clock.setMs(revertAt);
      expect(
        machine.applySettlementReceipt({
          txId: v2.txId!,
          escrowId: machine.state.snapshot.escrowId,
          status: 'reverted',
          revertReason: 'execution_reverted',
          targetStatus: 'resolved_panel',
          workerShareBps: 5000,
          ...expected,
        }),
      ).toEqual({ ok: false, reason: 'receipt_not_verified:confirmed_reverted_on_chain' });
      expect(machine.state.submittedSettlementTxs[0]?.reconcileStatus).toBe('reverted');

      const retry = machine.resubmitPendingRulingTx();
      expect(retry.ok).toBe(true);
      const includedAt = deadline - 40_000;
      chain.includeTx(retry.txId!, includedAt);
      // Observe late (after deadline) via callback
      clock.setMs(deadline + 10_000);
      const goodReceipt: SettlementReceipt = {
        txId: retry.txId!,
        escrowId: machine.state.snapshot.escrowId,
        status: 'verified',
        targetStatus: 'resolved_panel',
        workerShareBps: 5000,
        includedAtMs: includedAt,
        observedAtMs: deadline + 10_000,
        ...expected,
      };
      expect(machine.applySettlementReceipt(goodReceipt)).toEqual({ ok: true, txId: retry.txId });
      expect(machine.state.status).toBe('resolved_panel');
      expect(machine.state.verifiedIncludedAtMs).toBe(includedAt);
      expect(machine.state.verifiedObservedAtMs).toBe(deadline + 10_000);

      // Repeat identical delivery is idempotent: zero duplicate closure messages or credits
      const closureCountBefore = thread.getAllCaseMessages().filter((m) => m.kind === 'system_closed').length;
      expect(closureCountBefore).toBe(1);
      expect(machine.applySettlementReceipt(goodReceipt)).toEqual({ ok: true, txId: retry.txId });
      expect(machine.applySettlementReceipt(goodReceipt)).toEqual({ ok: true, txId: retry.txId });
      expect(thread.getAllCaseMessages().filter((m) => m.kind === 'system_closed')).toHaveLength(1);

      // Single-field conflicting callbacks after finalization — test EVERY field one at a time!
      const singleFieldConflicts: readonly { readonly patch: Partial<SettlementReceipt>; readonly expectedReason: string }[] = [
        { patch: { escrowId: 'esc_other' }, expectedReason: 'escrow_mismatch' },
        { patch: { status: 'reverted' }, expectedReason: 'conflicting_callback_status' },
        { patch: { status: 'pending' }, expectedReason: 'conflicting_callback_status' },
        { patch: { txId: '0xwrong_tx' }, expectedReason: 'conflicting_callback_tx_id' },
        { patch: { targetStatus: 'resolved_safe' }, expectedReason: 'conflicting_callback_target_status' },
        { patch: { workerShareBps: 7500 }, expectedReason: 'conflicting_callback_worker_share' },
        { patch: { includedAtMs: includedAt + 1 }, expectedReason: 'conflicting_callback_included_at' },
        { patch: { workerCredit: expected.workerCredit + 1n }, expectedReason: 'conflicting_callback_worker_credit' },
        { patch: { refundToCredit: expected.refundToCredit + 1n }, expectedReason: 'conflicting_callback_refund_to_credit' },
        { patch: { feePayeeCredit: expected.feePayeeCredit + 1n }, expectedReason: 'conflicting_callback_fee_payee_credit' },
        { patch: { panelFeeCredit: expected.panelFeeCredit + 1n }, expectedReason: 'conflicting_callback_panel_fee_credit' },
        { patch: { safeFeeCredit: 1n }, expectedReason: 'conflicting_callback_safe_fee_credit' },
      ];
      for (const c of singleFieldConflicts) {
        expect(machine.applySettlementReceipt({ ...goodReceipt, ...c.patch })).toEqual({
          ok: false,
          reason: c.expectedReason,
        });
      }
      // Finalized state completely untouched
      expect(machine.state.verifiedReceiptTxId).toBe(retry.txId);
      expect(ledgersEqual(machine.state.finalLedger!, expected)).toBe(true);
    }

    // 2. Conservation alone is insufficient: tampered timeout ledger that still sums to expectedTotalFunded MUST be rejected
    {
      const { machine, clock, chain } = setupSeatedUsPanel('esc_63_imp1_tampered_timeout');
      const deadline = machine.state.disputeDeadlineMs!;
      const snap = machine.state.snapshot;
      const exactTimeout = computeExpectedDisputeLedger(snap, 'timed_out_worker_paid', 10000);
      expect(exactTimeout).toEqual({
        workerCredit: snap.payAmount,
        refundToCredit: snap.disputeDepositFunded,
        feePayeeCredit: snap.protocolFeeFunded,
        panelFeeCredit: 0n,
        safeFeeCredit: 0n,
      });

      // Skewed ledger that still conserves total (steals disputeDepositFunded into safeFeeCredit!)
      const skewedTimeout = {
        ...exactTimeout,
        refundToCredit: 0n,
        safeFeeCredit: snap.disputeDepositFunded,
      };
      assertConservation(snap, skewedTimeout); // passes conservation, fails exact recomputation!
      chain.submitAndIncludeDirectTimeoutClaim({
        escrowId: snap.escrowId,
        disputeDeadlineMs: deadline,
        includedAtMs: deadline + 1_000,
        timeoutLedger: skewedTimeout,
      });
      clock.setMs(deadline + 2_000);
      expect(machine.reconcileSettlement()).toEqual({
        ok: false,
        reason: 'authoritative_ledger_mismatch',
      });
      expect(machine.state.finalLedger).toBeNull();
    }
  });
});

describe('Slice 6.3 Important 2 — Adjudication phase recovery across RPC outages & restarts (all 6 phases)', () => {
  it('recovers mutual_settlement, seating_retry, panel_voting, panel_replacement_pending, safe_review, and ruling_established cleanly after RPC outage + restart', () => {
    const registry = new MutableMarketPolicyRegistry();
    const restart = (
      machine: ArbitrationPilotMachine,
      clock: ReturnType<typeof createFakeClock>,
      directory: CandidateDirectory,
      thread: FakeCaseThreadSink,
      chain: FakeEscrowSettlementChain,
    ): { readonly m: ArbitrationPilotMachine; readonly c: FakeEscrowSettlementChain; readonly t: FakeCaseThreadSink } => {
      const c = FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState());
      const t = FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState());
      const m = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
        clock,
        directory,
        thread: t,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain: c,
      });
      return { m, c, t };
    };

    // Phase 1: mutual_settlement
    {
      const snap = freezeMarketQuote(registry, {
        escrowId: 'esc_63_imp2_p1_mutual',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'h1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        resolverPhase: 'post_launch_panel_with_safe_fallback',
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      });
      const clock = createFakeClock(T0);
      const chain = new FakeEscrowSettlementChain();
      const thread = new FakeCaseThreadSink();
      const dir = makeStaticDirectory(makeUsPanelPool());
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: dir,
        thread,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(m.state.snapshot, 'check_in', 'conf_in_4')).ok).toBe(true);
      expect(m.openDispute('hirer').ok).toBe(true);
      expect(m.proposeMutualSettlement('hirer', 5000).ok).toBe(true);

      chain.setRpcAvailable(false, 'rpc_503');
      expect(m.reconcileSettlement().ok).toBe(false);
      expect(m.state.status).toBe('disputed_settlement_uncertain');
      expect(m.state.adjudicationPhase).toBe('mutual_settlement');

      const { m: r, c: rc } = restart(m, clock, dir, thread, chain);
      rc.setRpcAvailable(true);
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('disputed_settlement_window');
      const acc = r.acceptMutualSettlement('worker');
      expect(acc.ok).toBe(true);
      rc.includeTx(acc.txId!, clock.nowMs());
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('settled_by_agreement');
    }

    // Phase 2: seating_retry
    {
      let dirOutage = true;
      const pool = makeUsPanelPool();
      const dir: CandidateDirectory = {
        lookup: (q) => (dirOutage ? { ok: false, reason: 'directory_unavailable' } : { ok: true, candidates: refreshAvailability(pool, q.nowMs) }),
      };
      const snap = freezeMarketQuote(registry, {
        escrowId: 'esc_63_imp2_p2_seating',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'h1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        resolverPhase: 'post_launch_panel_with_safe_fallback',
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      });
      const clock = createFakeClock(T0);
      const chain = new FakeEscrowSettlementChain();
      const thread = new FakeCaseThreadSink();
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: dir,
        thread,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(m.state.snapshot, 'check_in', 'conf_in_5')).ok).toBe(true);
      expect(m.openDispute('worker').ok).toBe(true);
      clock.advanceMs(PILOT_DURATIONS_MS.FORTY_EIGHT_HOURS + 1);
      expect(m.beginAdjudication().ok).toBe(false);
      expect(m.state.status).toBe('disputed_seating_retry');

      chain.setRpcAvailable(false, 'timeout');
      expect(m.reconcileSettlement().ok).toBe(false);
      expect(m.state.status).toBe('disputed_settlement_uncertain');

      const { m: r, c: rc } = restart(m, clock, dir, thread, chain);
      rc.setRpcAvailable(true);
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('disputed_seating_retry');

      dirOutage = false;
      expect(r.beginAdjudication().ok).toBe(true);
      acceptAllPendingInvitations(r);
      expect(r.state.status).toBe('disputed_panel_voting');
    }

    // Phase 3: panel_voting (preserves prior vote, evidenceDeadlineMs, disputeDeadlineMs, case access)
    {
      const { machine, clock, chain, thread, directory } = setupSeatedUsPanel('esc_63_imp2_p3_voting', {
        skipAdvanceToVotingWindow: true,
      });
      const evDeadline = machine.state.evidenceDeadlineMs!;
      const dispDeadline = machine.state.disputeDeadlineMs!;
      expect(machine.submitEvidence({ party: 'hirer', evidenceRef: 'ev_1', summary: 'before outage' }).ok).toBe(true);
      clock.setMs(machine.state.rebuttalDeadlineMs! + 1);
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 7500).ok).toBe(true);

      chain.setRpcAvailable(false, 'rpc_503');
      expect(machine.reconcileSettlement().ok).toBe(false);
      expect(machine.state.status).toBe('disputed_settlement_uncertain');

      const { m: r, c: rc } = restart(machine, clock, directory, thread, chain);
      rc.setRpcAvailable(true);
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('disputed_panel_voting');
      expect(r.state.evidenceDeadlineMs).toBe(evDeadline);
      expect(r.state.disputeDeadlineMs).toBe(dispDeadline);
      expect(r.state.panelSeats[0]?.voteBps).toBe(7500);

      // Next legal transition: 2nd matching vote immediately establishes ruling
      const v2 = voteWithProof(r, activeSeatToken(r, 1), 7500);
      expect(v2.ok).toBe(true);
      expect(v2.txId).toBeDefined();
      rc.includeTx(v2.txId!, clock.nowMs());
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('resolved_panel');
    }

    // Phase 4: panel_replacement_pending (preserves revoked token & exclusion, never restores departing seat)
    {
      let dirOutage = false;
      const pool = makeUsPanelPool();
      const dir: CandidateDirectory = {
        lookup: (q) => (dirOutage ? { ok: false, reason: 'directory_unavailable' } : { ok: true, candidates: refreshAvailability(pool, q.nowMs) }),
      };
      const { machine, clock, chain, thread } = setupSeatedUsPanel('esc_63_imp2_p4_replace', { directory: dir });
      const revokedToken = activeSeatToken(machine, 0);
      dirOutage = true;
      expect(machine.recusePanelSeat('seat_1').replacementOutcome).toBe('retryable_outage');

      chain.setRpcAvailable(false, 'timeout');
      expect(machine.reconcileSettlement().ok).toBe(false);
      expect(machine.state.status).toBe('disputed_settlement_uncertain');

      const { m: r, c: rc } = restart(machine, clock, dir, thread, chain);
      rc.setRpcAvailable(true);
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('disputed_panel_replacement_pending');
      expect(voteWithProof(r, revokedToken, 5000).ok).toBe(false);

      dirOutage = false;
      expect(r.retryPanelReplacement().replacementOutcome).toBe('inviting');
      acceptAllPendingInvitations(r);
      expect(r.state.status).toBe('disputed_panel_voting');
      expect(voteWithProof(r, revokedToken, 5000)).toEqual({
        ok: false,
        reason: 'invalid_or_revoked_seat_token',
      });
    }

    // Phase 5: safe_review (preserves authority lock, existing 1-of-3 approval, deadlines)
    {
      const snap = freezeMarketQuote(registry, {
        escrowId: 'esc_63_imp2_p5_safe',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'h1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        resolverPhase: 'launch_safe_only',
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      });
      const clock = createFakeClock(T0);
      const chain = new FakeEscrowSettlementChain();
      const thread = new FakeCaseThreadSink();
      const dir = makeStaticDirectory([]);
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: dir,
        thread,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(m.state.snapshot, 'check_in', 'conf_in_6')).ok).toBe(true);
      expect(m.openDispute('hirer').ok).toBe(true);
      clock.advanceMs(PILOT_DURATIONS_MS.FORTY_EIGHT_HOURS + 1);
      expect(m.beginAdjudication().ok).toBe(true);
      clock.setMs(m.state.rebuttalDeadlineMs! + 1);
      expect(m.approveSafeRuling({ signerId: 'safe-signer-1', role: 'safe_signer', workerShareBps: 2500 }).ok).toBe(true);

      chain.setRpcAvailable(false, 'rpc_503');
      expect(m.reconcileSettlement().ok).toBe(false);
      expect(m.state.status).toBe('disputed_settlement_uncertain');

      const { m: r, c: rc } = restart(m, clock, dir, thread, chain);
      rc.setRpcAvailable(true);
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('disputed_safe_review');
      expect(r.state.authorityMode).toBe('safe_launch_locked');
      expect(r.approveSafeRuling({ signerId: 'safe-signer-1', role: 'safe_signer', workerShareBps: 2500 })).toEqual({
        ok: false,
        reason: 'duplicate_safe_signer',
      });
      const s2 = r.approveSafeRuling({ signerId: 'safe-signer-2', role: 'safe_signer', workerShareBps: 2500 });
      expect(s2.ok).toBe(true);
      rc.includeTx(s2.txId!, clock.nowMs());
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('resolved_safe');
    }

    // Phase 6: ruling_established awaiting settlement (retains voting/recusal locks & pending tx history)
    {
      const { machine, clock, chain, thread, directory } = setupSeatedUsPanel('esc_63_imp2_p6_ruling');
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 5000).ok).toBe(true);
      const v2 = voteWithProof(machine, activeSeatToken(machine, 1), 5000);
      expect(v2.ok).toBe(true);

      chain.setRpcAvailable(false, 'rpc_503');
      expect(machine.reconcileSettlement().ok).toBe(false);
      expect(machine.state.status).toBe('disputed_settlement_uncertain');

      const { m: r, c: rc } = restart(machine, clock, directory, thread, chain);
      rc.setRpcAvailable(true);
      expect(r.reconcileSettlement()).toEqual({ ok: false, reason: 'settlement_tx_still_pending' });
      expect(r.state.status).toBe('disputed_pending_receipt');
      expect(r.state.adjudicationPhase).toBe('ruling_established');
      // Voting and recusal remain locked!
      expect(voteWithProof(r, activeSeatToken(r, 2), 0)).toEqual({
        ok: false,
        reason: 'ruling_already_established',
      });
      expect(r.recusePanelSeat('seat_3')).toEqual({ ok: false, reason: 'ruling_already_established' });

      rc.includeTx(v2.txId!, clock.nowMs());
      expect(r.reconcileSettlement().ok).toBe(true);
      expect(r.state.status).toBe('resolved_panel');
    }
  });
});

describe('Slice 6.3 Important 3 — Restored 6633fe4 semantic regression coverage on authoritative fake chain', () => {
  it('covers 10%/25% cancel tiers, 0% pre-start withdrawal, both 24h clocks (equality vs +1ms), clean checkout deposit return, launch Safe exclusions, mutual settlement, and metadata/closure privacy', () => {
    const registry = new MutableMarketPolicyRegistry();
    const makeSnap = (id: string, overrides?: Partial<Parameters<typeof freezeMarketQuote>[1]>) =>
      freezeMarketQuote(registry, {
        escrowId: id,
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'hirer_1',
        refundToId: 'refund_fixed',
        workerId: 'worker_1',
        jobStartTimeMs: T0 + 48 * 3_600_000,
        resolverPhase: 'launch_safe_only',
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
        ...overrides,
      });

    // 1. Below-market minimum rejected
    expect(() =>
      freezeMarketQuote(registry, {
        escrowId: 'esc_below_min',
        marketCountry: 'US',
        payAmount: 49_999_999n,
        funderId: 'h1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      }),
    ).toThrow(/below_market_minimum/);

    // 2. 10% early cancel (> 24h before start) & 25% late cancel (<= 24h before start)
    {
      const earlySnap = makeSnap('esc_cancel_10');
      const clock = createFakeClock(earlySnap.jobStartTimeMs - 25 * 3_600_000);
      const m = new ArbitrationPilotMachine(createPilotCase(earlySnap), {
        clock,
        directory: makeStaticDirectory([]),
        thread: new FakeCaseThreadSink(),
        authorizedSafeSigners: SAFE_SIGNERS,
      });
      expect(m.hirerCancelBeforeCheckIn().ok).toBe(true);
      expect(m.state.status).toBe('cancelled_by_hirer');
      expect(m.state.finalLedger?.workerCredit).toBe(50_000_000n); // 10% of 500
      expect(m.state.finalLedger?.feePayeeCredit).toBe(2_000_000n); // 4% of 50
      assertConservation(earlySnap, m.state.finalLedger!);
    }
    {
      const lateSnap = makeSnap('esc_cancel_25');
      const clock = createFakeClock(lateSnap.jobStartTimeMs - 24 * 3_600_000); // exact 24h -> late tier
      const m = new ArbitrationPilotMachine(createPilotCase(lateSnap), {
        clock,
        directory: makeStaticDirectory([]),
        thread: new FakeCaseThreadSink(),
        authorizedSafeSigners: SAFE_SIGNERS,
      });
      expect(m.hirerCancelBeforeCheckIn().ok).toBe(true);
      expect(m.state.finalLedger?.workerCredit).toBe(125_000_000n); // 25% of 500
      expect(m.state.finalLedger?.feePayeeCredit).toBe(5_000_000n); // 4% of 125
      assertConservation(lateSnap, m.state.finalLedger!);
    }

    // 3. Zero-cost pre-start worker withdrawal (before start ok; at exact start rejected)
    {
      const snap = makeSnap('esc_withdraw_0');
      const clock = createFakeClock(snap.jobStartTimeMs);
      const mAtStart = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeStaticDirectory([]),
        thread: new FakeCaseThreadSink(),
        authorizedSafeSigners: SAFE_SIGNERS,
      });
      expect(mAtStart.workerWithdrawBeforeStart()).toEqual({ ok: false, reason: 'start_already_reached' });

      const clockBefore = createFakeClock(snap.jobStartTimeMs - 1);
      const mBefore = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock: clockBefore,
        directory: makeStaticDirectory([]),
        thread: new FakeCaseThreadSink(),
        authorizedSafeSigners: SAFE_SIGNERS,
      });
      expect(mBefore.workerWithdrawBeforeStart().ok).toBe(true);
      expect(mBefore.state.status).toBe('withdrawn_by_worker');
      expect(mBefore.state.finalLedger?.workerCredit).toBe(0n);
      expect(mBefore.state.finalLedger?.refundToCredit).toBe(snap.expectedTotalFunded);
      assertConservation(snap, mBefore.state.finalLedger!);
    }

    // 4. Separate 24h clocks: no-show reclaim (exact equality rejected, +1ms succeeds with worker adverse record)
    {
      const snap = makeSnap('esc_noshow_clock');
      const clock = createFakeClock(snap.jobStartTimeMs + PILOT_DURATIONS_MS.TWENTY_FOUR_HOURS);
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeStaticDirectory([]),
        thread: new FakeCaseThreadSink(),
        authorizedSafeSigners: SAFE_SIGNERS,
      });
      expect(m.permissionlessReclaimNoShow()).toEqual({ ok: false, reason: 'checkin_window_still_open' });
      clock.advanceMs(1);
      expect(m.permissionlessReclaimNoShow().ok).toBe(true);
      expect(m.state.status).toBe('no_show_reclaimed');
      expect(m.state.adverseRecordForWorker).toBe(true);
      expect(m.state.finalLedger?.refundToCredit).toBe(snap.expectedTotalFunded);
      assertConservation(snap, m.state.finalLedger!);
    }

    // 5. Separate 24h clock #2: checkout timeout (checkedInAtMs + 24h exact rejected, +1ms succeeds) + clean checkout deposit return
    {
      const snap = makeSnap('esc_checkout_clock');
      const checkedInAt = snap.jobStartTimeMs + 5 * 3_600_000;
      const clock = createFakeClock(checkedInAt);
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeStaticDirectory([]),
        thread: new FakeCaseThreadSink(),
        authorizedSafeSigners: SAFE_SIGNERS,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(m.state.snapshot, 'check_in', 'conf_in_7')).ok).toBe(true);
      clock.setMs(checkedInAt + PILOT_DURATIONS_MS.TWENTY_FOUR_HOURS);
      expect(m.permissionlessClaimAfterCheckoutTimeout()).toEqual({ ok: false, reason: 'checkout_window_still_open' });
      clock.advanceMs(1);
      expect(m.permissionlessClaimAfterCheckoutTimeout().ok).toBe(true);
      expect(m.state.status).toBe('completed_checkout_timeout');
      expect(m.state.finalLedger?.workerCredit).toBe(snap.payAmount);
      expect(m.state.finalLedger?.refundToCredit).toBe(snap.disputeDepositFunded);
      assertConservation(snap, m.state.finalLedger!);
    }
    {
      const snap = makeSnap('esc_clean_checkout');
      const clock = createFakeClock(snap.jobStartTimeMs);
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeStaticDirectory([]),
        thread: new FakeCaseThreadSink(),
        authorizedSafeSigners: SAFE_SIGNERS,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(m.state.snapshot, 'check_in', 'conf_in_8')).ok).toBe(true);
      expect(m.witnessCheckOut(buildValidPhaseConfirmation(m.state.snapshot, 'check_out', 'conf_out_13')).ok).toBe(true);
      expect(m.state.status).toBe('completed_clean');
      expect(m.state.finalLedger?.workerCredit).toBe(snap.payAmount);
      expect(m.state.finalLedger?.refundToCredit).toBe(snap.disputeDepositFunded);
      expect(m.state.finalLedger?.feePayeeCredit).toBe(snap.protocolFeeFunded);
      assertConservation(snap, m.state.finalLedger!);
    }

    // 6. Launch 2-of-3 Safe full flow: minute watch, 48h gate, non-Safe role exclusion, duplicate signer rejection, metadata & closure
    {
      const snap = makeSnap('esc_launch_safe_full');
      const clock = createFakeClock(snap.jobStartTimeMs);
      const thread = new FakeCaseThreadSink();
      const chain = new FakeEscrowSettlementChain();
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeStaticDirectory([]),
        thread,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(m.state.snapshot, 'check_in', 'conf_in_9')).ok).toBe(true);
      expect(m.openDispute('worker').ok).toBe(true);
      expect(m.tickMinuteWatch().ok).toBe(true);
      expect(m.state.watchAlerts.map((a) => a.kind)).toContain('dispute_flagged');
      expect(m.beginAdjudication()).toEqual({ ok: false, reason: 'settlement_window_open' });

      clock.advanceMs(PILOT_DURATIONS_MS.FORTY_EIGHT_HOURS + 1);
      expect(m.beginAdjudication().ok).toBe(true);
      expect(m.state.authorityMode).toBe('safe_launch_locked');

      // Metadata & identifying text rejection (EXIF / GPS / contact info)
      expect(
        m.submitEvidence({
          party: 'hirer',
          evidenceRef: 'ev_exif',
          summary: 'photo',
          mockMetadata: { exif_gps: '37.7749,-122.4194' },
        }),
      ).toEqual({ ok: false, reason: 'identifying_metadata_rejected' });
      expect(
        m.submitEvidence({ party: 'worker', evidenceRef: 'ev_contact', summary: 'email me at worker@example.com' }),
      ).toEqual({ ok: false, reason: 'identifying_text_rejected' });

      // Exclude relay, quote_signer, bot, plane as voters/signers
      clock.setMs(m.state.rebuttalDeadlineMs! + 1);
      for (const badRole of ['relay', 'quote_signer', 'bot', 'plane'] as const) {
        expect(
          m.approveSafeRuling({ signerId: 'safe-signer-1', role: badRole, workerShareBps: 7500 }),
        ).toEqual({ ok: false, reason: 'unauthorized_safe_signer' });
      }
      expect(m.approveSafeRuling({ signerId: 'safe-signer-1', role: 'safe_signer', workerShareBps: 7500 }).ok).toBe(true);
      expect(m.approveSafeRuling({ signerId: 'safe-signer-1', role: 'safe_signer', workerShareBps: 7500 })).toEqual({
        ok: false,
        reason: 'duplicate_safe_signer',
      });
      const s2 = m.approveSafeRuling({ signerId: 'safe-signer-2', role: 'safe_signer', workerShareBps: 7500 });
      expect(s2.ok).toBe(true);
      chain.includeTx(s2.txId!, clock.nowMs());
      expect(m.reconcileSettlement().ok).toBe(true);
      expect(m.state.status).toBe('resolved_safe');
      expect(m.state.finalLedger?.safeFeeCredit).toBe(snap.disputeDepositFunded);
      expect(m.state.finalLedger?.panelFeeCredit).toBe(0n);
      expect(m.state.adverseRecordForHirer).toBe(true);
      expect(m.state.adverseRecordForWorker).toBe(false);
      assertConservation(snap, m.state.finalLedger!);
      // Closure expires access
      expect(thread.readAsSeat('any_token').allowed).toBe(false);
    }

    // 7. 48h mutual settlement acceptance: no self-accept, zero adverse records, O2 proposed deposit return
    {
      const snap = makeSnap('esc_mutual_accept');
      const clock = createFakeClock(snap.jobStartTimeMs);
      const chain = new FakeEscrowSettlementChain();
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeStaticDirectory([]),
        thread: new FakeCaseThreadSink(),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(m.state.snapshot, 'check_in', 'conf_in_10')).ok).toBe(true);
      expect(m.openDispute('hirer').ok).toBe(true);
      expect(m.proposeMutualSettlement('hirer', 7500).ok).toBe(true);
      expect(m.acceptMutualSettlement('hirer')).toEqual({ ok: false, reason: 'cannot_self_accept' });
      const acc = m.acceptMutualSettlement('worker');
      expect(acc.ok).toBe(true);
      chain.includeTx(acc.txId!, clock.nowMs());
      expect(m.reconcileSettlement().ok).toBe(true);
      expect(m.state.status).toBe('settled_by_agreement');
      expect(m.state.adverseRecordForHirer).toBe(false);
      expect(m.state.adverseRecordForWorker).toBe(false);
      expect(m.state.finalLedger?.panelFeeCredit).toBe(0n);
      expect(m.state.finalLedger?.safeFeeCredit).toBe(0n);
      assertConservation(snap, m.state.finalLedger!);
    }

    // 8. Domestic panel pool excludes relay, quote_signer, bot, and plane roles
    {
      const goodPool = makeUsPanelPool(9);
      const goodIds = new Set(goodPool.map((c) => c.candidateId));
      const mixedPool: ArbiterCandidate[] = [
        makeCandidate({ candidateId: 'bad_relay', role: 'relay', distanceKm: 1 }),
        makeCandidate({ candidateId: 'bad_quote', role: 'quote_signer', distanceKm: 1 }),
        makeCandidate({ candidateId: 'bad_bot', role: 'bot', distanceKm: 1 }),
        makeCandidate({ candidateId: 'bad_plane', role: 'plane', distanceKm: 1 }),
        ...goodPool,
      ];
      const { machine } = setupSeatedUsPanel('esc_panel_role_exclusions', {
        directory: makeStaticDirectory(mixedPool),
      });
      const seatedIds = machine.state.panelSeats.map((s) => s.candidateId);
      expect(new Set(seatedIds).size).toBe(3);
      for (const id of seatedIds) {
        expect(goodIds.has(id!)).toBe(true);
      }
    }
  });
});

describe('Slice 6.3 Nit — Simulated chronology & unconfirmed losing mempool tx status', () => {
  it('enforces submittedAtMs <= includedAtMs <= observedAtMs, hides future inclusions, and keeps unmined losing txs pending across restart', () => {
    // 1. includeTx throws when includedAtMs < submittedAtMs; equality works; future inclusion is invisible until clock advances
    {
      const chain = new FakeEscrowSettlementChain();
      const txId = chain.submitTx({
        escrowId: 'esc_nit_chrono',
        kind: 'panel_ruling',
        targetStatus: 'resolved_panel',
        workerShareBps: 5000,
        ledger: { workerCredit: 10n, refundToCredit: 0n, feePayeeCredit: 0n, panelFeeCredit: 0n, safeFeeCredit: 0n },
        disputeDeadlineMs: 2_000,
        submittedAtMs: 1_000,
      });
      expect(() => chain.includeTx(txId, 999)).toThrow(/CHRONOLOGY_VIOLATION/);
      expect(chain.includeTx(txId, 1_500).status).toBe('included_success');
      // Future inclusion is invisible at observedAtMs < includedAtMs
      expect(chain.readReceipt(txId, 1_499)).toEqual({ readStatus: 'not_found_or_mempool' });
      expect(chain.readEscrowSettlementState('esc_nit_chrono', 1_499)).toEqual({
        readStatus: 'unresolved_on_chain',
        observedAtMs: 1_499,
      });
      // Exact equality includedAtMs === observedAtMs is visible
      expect(chain.readReceipt(txId, 1_500).readStatus).toBe('included_success');
      expect(chain.readEscrowSettlementState('esc_nit_chrono', 1_500).readStatus).toBe('settled_on_chain');

      // Exact equality submittedAtMs === includedAtMs === observedAtMs (fresh chain instance)
      const eqChain = new FakeEscrowSettlementChain();
      const txEq = eqChain.submitTx({
        escrowId: 'esc_nit_eq',
        kind: 'panel_ruling',
        targetStatus: 'resolved_panel',
        workerShareBps: 5000,
        ledger: { workerCredit: 10n, refundToCredit: 0n, feePayeeCredit: 0n, panelFeeCredit: 0n, safeFeeCredit: 0n },
        disputeDeadlineMs: 2_000,
        submittedAtMs: 1_000,
      });
      expect(eqChain.includeTx(txEq, 1_000).status).toBe('included_success');
      expect(eqChain.readReceipt(txEq, 1_000).readStatus).toBe('included_success');
    }

    // 2. Unmined competing losing mempool tx stays 'pending' (NOT 'reverted') across restart until its own receipt confirms revert
    {
      const { machine, clock, chain, thread, directory } = setupSeatedUsPanel('esc_nit_losing_tx');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 0).ok).toBe(true);
      const rulingTx = voteWithProof(machine, activeSeatToken(machine, 1), 0);
      clock.setMs(deadline - 2_000);
      expect(rulingTx.ok).toBe(true);

      // Ruling stays unmined in mempool while an external permissionless timeout wins on chain!
      chain.submitAndIncludeDirectTimeoutClaim({
        escrowId: machine.state.snapshot.escrowId,
        disputeDeadlineMs: deadline,
        includedAtMs: deadline + 1_000,
        timeoutLedger: buildTimeoutLedger(machine.state.snapshot),
      });

      // Reject future callback (observedAtMs > now)
      clock.setMs(deadline + 1_000);
      expect(
        machine.applySettlementReceipt({
          txId: rulingTx.txId!,
          escrowId: machine.state.snapshot.escrowId,
          status: 'verified',
          targetStatus: 'resolved_panel',
          workerShareBps: 0,
          includedAtMs: deadline + 1_000,
          observedAtMs: deadline + 2_000,
          ...machine.state.pendingReceiptTarget!.expectedLedger,
        }),
      ).toEqual({ ok: false, reason: 'callback_observed_in_future' });

      // Reconcile to external timeout winner; unmined losing rulingTx MUST remain 'pending'!
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('timed_out_worker_paid');
      expect(machine.state.submittedSettlementTxs[0]?.reconcileStatus).toBe('pending');

      // Restart: losing mempool tx MUST still be 'pending'
      const restoredChain = FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState());
      const restored = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
        clock,
        directory,
        thread: FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState()),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain: restoredChain,
      });
      expect(restored.state.submittedSettlementTxs[0]?.reconcileStatus).toBe('pending');

      // Now the losing rulingTx is actually included as reverted on chain and observed
      expect(restoredChain.includeTx(rulingTx.txId!, deadline + 3_000).status).toBe('included_reverted');
      clock.setMs(deadline + 3_000);
      expect(restored.reconcileSettlement().ok).toBe(true);
      expect(restored.state.submittedSettlementTxs[0]?.reconcileStatus).toBe('reverted');
      expect(restored.state.submittedSettlementTxs[0]?.revertReason).toBe('already_settled');
      // Finalized timeout payout remains completely unchanged
      expect(restored.state.status).toBe('timed_out_worker_paid');
    }
  });
});

describe('Slice 6.3.1 — Settlement reconciliation & competing-tx chronology corrections', () => {
  it('Finding 1: requires an explicitly verified unresolved escrow before timeout submission and rejects after unsuccessful authoritative verification (including across restart)', () => {
    // 1a. Authoritative ledger mismatch on settled chain state -> reject timeout submission with zero new txs, survives restart
    {
      const { machine, clock, chain, thread, directory } = setupSeatedUsPanel('esc_631_f1_ledger_mismatch');
      const deadline = machine.state.disputeDeadlineMs!;
      const snap = machine.state.snapshot;
      const skewedTimeout = {
        ...buildTimeoutLedger(snap),
        refundToCredit: 0n,
        safeFeeCredit: snap.disputeDepositFunded,
      };
      assertConservation(snap, skewedTimeout);
      chain.submitAndIncludeDirectTimeoutClaim({
        escrowId: snap.escrowId,
        disputeDeadlineMs: deadline,
        includedAtMs: deadline + 1_000,
        timeoutLedger: skewedTimeout,
      });
      clock.setMs(deadline + 2_000);

      expect(machine.permissionlessClaimAfterDisputeTimeout()).toEqual({
        ok: false,
        reason: 'authoritative_ledger_mismatch',
      });
      expect(machine.state.settlementObservation).toBe('verification_failed');
      expect(machine.state.status).toBe('disputed_settlement_uncertain');
      expect(machine.state.submittedSettlementTxs).toHaveLength(0);
      expect(machine.state.finalLedger).toBeNull();

      // Restart recovery: still rejects timeout submission with zero new txs
      const restored = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
        clock,
        directory,
        thread: FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState()),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain: FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState()),
      });
      expect(restored.state.settlementObservation).toBe('verification_failed');
      expect(restored.permissionlessClaimAfterDisputeTimeout({ submitOnly: true })).toEqual({
        ok: false,
        reason: 'authoritative_ledger_mismatch',
      });
      expect(restored.state.submittedSettlementTxs).toHaveLength(0);
      expect(restored.state.finalLedger).toBeNull();
    }

    // 1b. Resolver authority mismatch (panel ruling on launch_safe_only escrow) -> reject timeout submission
    {
      const registry = new MutableMarketPolicyRegistry();
      const snap = freezeMarketQuote(registry, {
        escrowId: 'esc_631_f1_resolver_mismatch',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'h1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        resolverPhase: 'launch_safe_only',
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      });
      const clock = createFakeClock(T0);
      const chain = new FakeEscrowSettlementChain();
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: makeStaticDirectory([]),
        thread: new FakeCaseThreadSink(),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(m.state.snapshot, 'check_in', 'conf_in_11')).ok).toBe(true);
      expect(m.openDispute('hirer').ok).toBe(true);
      const deadline = m.state.disputeDeadlineMs!;
      const rogueTx = chain.submitTx({
        escrowId: snap.escrowId,
        kind: 'panel_ruling',
        targetStatus: 'resolved_panel',
        workerShareBps: 5000,
        ledger: computeExpectedDisputeLedger(snap, 'resolved_panel', 5000),
        disputeDeadlineMs: deadline,
        submittedAtMs: deadline - 2_000,
      });
      chain.includeTx(rogueTx, deadline - 1_000);
      clock.setMs(deadline + 1_000);

      expect(m.permissionlessClaimAfterDisputeTimeout()).toEqual({
        ok: false,
        reason: 'resolver_authority_mismatch',
      });
      expect(m.state.settlementObservation).toBe('verification_failed');
      expect(m.state.submittedSettlementTxs).toHaveLength(0);
      expect(m.state.finalLedger).toBeNull();
    }

    // 1c. Duplicate plane timeout submission rejected while a submitOnly timeout tx is pending; succeeds once included
    {
      const { machine, clock, chain } = setupSeatedUsPanel('esc_631_f1_dup_timeout');
      const deadline = machine.state.disputeDeadlineMs!;
      clock.setMs(deadline + 1_000);

      const first = machine.permissionlessClaimAfterDisputeTimeout({ submitOnly: true });
      expect(first.ok).toBe(true);
      expect(machine.state.submittedSettlementTxs).toHaveLength(1);

      expect(machine.permissionlessClaimAfterDisputeTimeout()).toEqual({
        ok: false,
        reason: 'timeout_tx_already_pending',
      });
      expect(machine.state.submittedSettlementTxs).toHaveLength(1);

      clock.setMs(deadline + 2_000);
      chain.includeTx(first.txId!, deadline + 2_000);
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('timed_out_worker_paid');
      expect(ledgersEqual(machine.state.finalLedger!, buildTimeoutLedger(machine.state.snapshot))).toBe(true);
    }
  });

  it('Finding 2: reconciles authoritative state immediately before retrying a ruling or agreement, preserving external winners and failing closed on RPC uncertainty', () => {
    // 2a. Panel ruling reverted -> RPC goes down -> resubmitPendingRulingTx fails closed (before & after restart), succeeds once RPC recovers
    {
      const { machine, clock, chain, thread, directory } = setupSeatedUsPanel('esc_631_f2_rpc_fail_closed');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 5000).ok).toBe(true);
      const first = voteWithProof(machine, activeSeatToken(machine, 1), 5000);
      clock.setMs(deadline - 60_000);
      chain.includeTx(first.txId!, deadline - 50_000, { forceExecutionRevert: true });
      clock.setMs(deadline - 50_000);
      expect(machine.reconcileSettlement()).toEqual({
        ok: false,
        reason: 'submitted_tx_reverted_unresolved_on_chain',
      });
      expect(machine.state.settlementObservation).toBe('verified_reverted_unresolved');

      // RPC drops right before retry -> MUST reconcile immediately and fail closed without submitting!
      chain.setRpcAvailable(false, 'rpc_503');
      expect(machine.resubmitPendingRulingTx()).toEqual({
        ok: false,
        reason: 'settlement_outcome_uncertain:rpc_503',
      });
      expect(machine.state.status).toBe('disputed_settlement_uncertain');
      expect(machine.state.submittedSettlementTxs).toHaveLength(1);

      // Restart during RPC outage -> still fails closed with zero new tx
      const restoredChain = FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState());
      const restored = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
        clock,
        directory,
        thread: FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState()),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain: restoredChain,
      });
      expect(restored.resubmitPendingRulingTx()).toEqual({
        ok: false,
        reason: 'settlement_outcome_uncertain:rpc_503',
      });
      expect(restored.state.submittedSettlementTxs).toHaveLength(1);

      // RPC recovers before deadline -> retry reconciles and submits cleanly
      restoredChain.setRpcAvailable(true);
      clock.setMs(deadline - 40_000);
      const retry = restored.resubmitPendingRulingTx();
      expect(retry.ok).toBe(true);
      expect(restored.state.submittedSettlementTxs).toHaveLength(2);
      restoredChain.includeTx(retry.txId!, deadline - 30_000);
      clock.setMs(deadline - 30_000);
      expect(restored.reconcileSettlement().ok).toBe(true);
      expect(restored.state.status).toBe('resolved_panel');
    }

    // 2b. Panel ruling reverted -> external permissionless timeout settles after deadline -> resubmitPendingRulingTx reconciles & preserves external winner
    {
      const { machine, clock, chain, thread, directory } = setupSeatedUsPanel('esc_631_f2_ext_timeout_winner');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 2500).ok).toBe(true);
      const first = voteWithProof(machine, activeSeatToken(machine, 1), 2500);
      clock.setMs(deadline - 60_000);
      chain.includeTx(first.txId!, deadline - 50_000, { forceExecutionRevert: true });
      clock.setMs(deadline - 50_000);
      expect(machine.reconcileSettlement().ok).toBe(false);

      // External actor submits & mines permissionless timeout after deadline
      const ext = chain.submitAndIncludeDirectTimeoutClaim({
        escrowId: machine.state.snapshot.escrowId,
        disputeDeadlineMs: deadline,
        includedAtMs: deadline + 1_000,
        timeoutLedger: buildTimeoutLedger(machine.state.snapshot),
      });
      clock.setMs(deadline + 2_000);

      // Calling resubmitPendingRulingTx reconciles immediately, preserves external timeout winner, and submits 0 retry txs!
      expect(machine.resubmitPendingRulingTx()).toEqual({
        ok: false,
        reason: 'already_settled_on_chain',
        txId: ext.txId,
      });
      expect(machine.state.status).toBe('timed_out_worker_paid');
      expect(machine.state.verifiedReceiptTxId).toBe(ext.txId);
      expect(machine.state.submittedSettlementTxs).toHaveLength(1);
      expect(ledgersEqual(machine.state.finalLedger!, buildTimeoutLedger(machine.state.snapshot))).toBe(true);
      expect(thread.getAllCaseMessages().filter((m) => m.kind === 'system_closed')).toHaveLength(1);

      // Survives restart with unchanged financial outcomes
      const restored = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
        clock,
        directory,
        thread: FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState()),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain: FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState()),
      });
      expect(restored.resubmitPendingRulingTx()).toEqual({ ok: false, reason: 'already_finalized' });
      expect(ledgersEqual(restored.state.finalLedger!, buildTimeoutLedger(restored.state.snapshot))).toBe(true);
    }

    // 2c. Mutual settlement agreement reverted -> external direct settlement tx settles before deadline -> resubmitPendingRulingTx preserves external agreement winner
    {
      const registry = new MutableMarketPolicyRegistry();
      const snap = freezeMarketQuote(registry, {
        escrowId: 'esc_631_f2_ext_agreement_winner',
        marketCountry: 'US',
        payAmount: 500_000_000n,
        funderId: 'h1',
        workerId: 'w1',
        jobStartTimeMs: T0,
        resolverPhase: 'post_launch_panel_with_safe_fallback',
        workPlace: { kind: 'remote', hirerCountry: 'US', caseLanguage: 'en' },
      });
      const clock = createFakeClock(T0);
      const chain = new FakeEscrowSettlementChain();
      const thread = new FakeCaseThreadSink();
      const dir = makeStaticDirectory(makeUsPanelPool());
      const m = new ArbitrationPilotMachine(createPilotCase(snap), {
        clock,
        directory: dir,
        thread,
        authorizedSafeSigners: SAFE_SIGNERS,
        chain,
      });
      expect(m.witnessCheckIn(buildValidPhaseConfirmation(m.state.snapshot, 'check_in', 'conf_in_12')).ok).toBe(true);
      expect(m.openDispute('hirer').ok).toBe(true);
      expect(m.proposeMutualSettlement('hirer', 7500).ok).toBe(true);
      const acc = m.acceptMutualSettlement('worker');
      expect(acc.ok).toBe(true);
      const agreementLedger = computeExpectedDisputeLedger(snap, 'settled_by_agreement', 7500);

      // First submission reverts on chain
      clock.advanceMs(10_000);
      chain.includeTx(acc.txId!, clock.nowMs(), { forceExecutionRevert: true });
      expect(m.reconcileSettlement()).toEqual({
        ok: false,
        reason: 'submitted_tx_reverted_unresolved_on_chain',
      });

      // External relayer/party submits & mines the same agreed mutual settlement directly on chain
      clock.advanceMs(5_000);
      const extAgreementTx = chain.submitTx({
        escrowId: snap.escrowId,
        kind: 'mutual_settlement',
        targetStatus: 'settled_by_agreement',
        workerShareBps: 7500,
        ledger: agreementLedger,
        disputeDeadlineMs: m.state.disputeDeadlineMs!,
        submittedAtMs: clock.nowMs(),
        customTxId: '0xext_mutual_winner',
      });
      chain.includeTx(extAgreementTx, clock.nowMs());

      expect(m.resubmitPendingRulingTx()).toEqual({
        ok: false,
        reason: 'already_settled_on_chain',
        txId: extAgreementTx,
      });
      expect(m.state.status).toBe('settled_by_agreement');
      expect(m.state.verifiedReceiptTxId).toBe(extAgreementTx);
      expect(m.state.submittedSettlementTxs).toHaveLength(1);
      expect(ledgersEqual(m.state.finalLedger!, agreementLedger)).toBe(true);
      expect(m.state.adverseRecordForHirer).toBe(false);
      expect(m.state.adverseRecordForWorker).toBe(false);
    }
  });

  it('Finding 3: enforces chronological consistency across competing simulated transactions, rejecting out-of-order and conflicting inclusions while preserving restart outcomes', () => {
    // 3a. Out-of-order inclusion request throws CHRONOLOGY_VIOLATION without mutating losing tx or winner
    {
      const { machine, clock, chain, thread, directory } = setupSeatedUsPanel('esc_631_f3_out_of_order');
      const deadline = machine.state.disputeDeadlineMs!;
      expect(voteWithProof(machine, activeSeatToken(machine, 0), 0).ok).toBe(true);
      const rulingTx = voteWithProof(machine, activeSeatToken(machine, 1), 0);
      clock.setMs(deadline - 2_000);
      expect(rulingTx.ok).toBe(true);

      const extTimeout = chain.submitAndIncludeDirectTimeoutClaim({
        escrowId: machine.state.snapshot.escrowId,
        disputeDeadlineMs: deadline,
        includedAtMs: deadline + 1_000,
        timeoutLedger: buildTimeoutLedger(machine.state.snapshot),
      });
      expect(extTimeout.inclusion.status).toBe('included_success');

      // Out-of-order inclusion of rulingTx at deadline - 500 (< deadline + 1_000) MUST throw!
      expect(() => chain.includeTx(rulingTx.txId!, deadline - 500)).toThrow(/CHRONOLOGY_VIOLATION/);
      // Conflicting re-inclusion of already-included extTimeout MUST throw!
      expect(() => chain.includeTx(extTimeout.txId, deadline + 2_000)).toThrow(/CHRONOLOGY_VIOLATION/);
      expect(() =>
        chain.includeTx(extTimeout.txId, deadline + 1_000, { forceExecutionRevert: true }),
      ).toThrow(/CHRONOLOGY_VIOLATION/);
      // Identical re-inclusion is idempotent
      expect(chain.includeTx(extTimeout.txId, deadline + 1_000).status).toBe('included_success');

      // rulingTx is STILL unmined in mempool after rejected out-of-order call
      clock.setMs(deadline + 1_500);
      expect(machine.reconcileSettlement().ok).toBe(true);
      expect(machine.state.status).toBe('timed_out_worker_paid');
      expect(machine.state.verifiedReceiptTxId).toBe(extTimeout.txId);
      expect(machine.state.submittedSettlementTxs[0]?.reconcileStatus).toBe('pending');
      const expectedLedger = machine.state.finalLedger!;

      // Restart preserves latestIncludedAtMs: out-of-order inclusion STILL rejected after restore!
      const restoredChain = FakeEscrowSettlementChain.restoreChainState(chain.serializeChainState());
      expect(() => restoredChain.includeTx(rulingTx.txId!, deadline + 500)).toThrow(/CHRONOLOGY_VIOLATION/);

      // In-order inclusion at deadline + 3_000 reverts cleanly as already_settled
      const restored = new ArbitrationPilotMachine(deserializePilotCase(serializePilotCase(machine.state)), {
        clock,
        directory,
        thread: FakeCaseThreadSink.restoreThreadState(thread.serializeThreadState()),
        authorizedSafeSigners: SAFE_SIGNERS,
        chain: restoredChain,
      });
      expect(restoredChain.includeTx(rulingTx.txId!, deadline + 3_000)).toEqual({
        status: 'included_reverted',
        includedAtMs: deadline + 3_000,
        revertReason: 'already_settled',
      });
      // Future revert at deadline + 3_000 is still invisible at deadline + 1_500
      expect(restored.reconcileSettlement().ok).toBe(true);
      expect(restored.state.submittedSettlementTxs[0]?.reconcileStatus).toBe('pending');

      // Advance clock to deadline + 3_000 -> losing tx updates to reverted; financial outcome & closure unchanged
      clock.setMs(deadline + 3_000);
      expect(restored.reconcileSettlement().ok).toBe(true);
      expect(restored.state.submittedSettlementTxs[0]?.reconcileStatus).toBe('reverted');
      expect(restored.state.submittedSettlementTxs[0]?.revertReason).toBe('already_settled');
      expect(ledgersEqual(restored.state.finalLedger!, expectedLedger)).toBe(true);
      expect(restored.state.verifiedReceiptTxId).toBe(extTimeout.txId);
      expect(restored.state.verifiedIncludedAtMs).toBe(deadline + 1_000);
    }

    // 3b. Same-block competing transactions (equal includedAtMs) execute deterministically in submission/inclusion order
    {
      const chain = new FakeEscrowSettlementChain();
      const ledger = { workerCredit: 10n, refundToCredit: 0n, feePayeeCredit: 0n, panelFeeCredit: 0n, safeFeeCredit: 0n };
      const tx1 = chain.submitTx({
        escrowId: 'esc_same_block',
        kind: 'panel_ruling',
        targetStatus: 'resolved_panel',
        workerShareBps: 5000,
        ledger,
        disputeDeadlineMs: 2_000,
        submittedAtMs: 1_000,
      });
      const tx2 = chain.submitTx({
        escrowId: 'esc_same_block',
        kind: 'panel_ruling',
        targetStatus: 'resolved_panel',
        workerShareBps: 5000,
        ledger,
        disputeDeadlineMs: 2_000,
        submittedAtMs: 1_000,
      });
      expect(chain.includeTx(tx1, 1_500)).toEqual({ status: 'included_success', includedAtMs: 1_500 });
      expect(chain.includeTx(tx2, 1_500)).toEqual({
        status: 'included_reverted',
        includedAtMs: 1_500,
        revertReason: 'already_settled',
      });
    }
  });
});
