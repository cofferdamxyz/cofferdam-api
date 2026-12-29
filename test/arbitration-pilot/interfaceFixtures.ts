// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Test-only proposed interface fixtures for Slice 7 (`CofferdamWorkEscrow`,
// `CofferdamWorkEscrowFactory`, and `CofferdamDisputeResolver`). Diagnostic values only —
// NOT an approved or frozen ABI. Zero runtime imports, zero private workspace imports, VERDICT: BLOCK DEPLOY.

import { encodeAbiParameters, keccak256, toBytes, toEventSelector, toFunctionSelector, type Hex } from 'viem';

/** Append-only `IEscrow.EscrowState` preserved verbatim from `base-contracts/contracts/escrow/IEscrow.sol` (indices 0..8). */
export const IESCROW_V2_STATES = {
  Created: 0,
  Funded: 1,
  Active: 2,
  Pending: 3,
  Released: 4,
  Disputed: 5,
  Cancelled: 6,
  Refunded: 7,
  Void: 8,
} as const;

export const WORK_KIND_ENUM = {
  OneOff: 0,
  Recurring: 1,
} as const;

export const ASSIGNMENT_MODE_ENUM = {
  Contractor: 0,
  Employment: 1,
} as const;

export const CLOSEOUT_WINDOW_SENTINEL = 0xffff; // type(uint16).max

export interface AbiFieldDecl {
  readonly name: string;
  readonly type: string;
}

/** Complete 31-field `WorkEscrowTerms` struct in exact declared Solidity order. */
export const WORK_ESCROW_TERMS_FIELDS = [
  { name: 'token', type: 'address' },
  { name: 'funder', type: 'address' },
  { name: 'refundTo', type: 'address' },
  { name: 'witness', type: 'address' },
  { name: 'arbiter', type: 'address' },
  { name: 'feePayee', type: 'address' },
  { name: 'feeBps', type: 'uint16' },
  { name: 'originRef', type: 'bytes32' },
  { name: 'termsHash', type: 'bytes32' },
  { name: 'policyCommit', type: 'bytes32' },
  { name: 'resolverPolicyCommit', type: 'bytes32' },
  { name: 'workKind', type: 'uint8' },
  { name: 'assignmentMode', type: 'uint8' },
  { name: 'offerDeadline', type: 'uint64' },
  { name: 'jobStartTime', type: 'uint64' },
  { name: 'checkInTimeout', type: 'uint32' },
  { name: 'checkOutTimeout', type: 'uint32' },
  { name: 'disputeWindow', type: 'uint32' },
  { name: 'pay', type: 'uint128' },
  { name: 'disputeDeposit', type: 'uint128' },
  { name: 'earlyCancelBps', type: 'uint16' },
  { name: 'lateCancelBps', type: 'uint16' },
  { name: 'requiresScanCommit', type: 'bool' },
  { name: 'window0Start', type: 'uint32' },
  { name: 'windowEnds', type: 'uint32[]' },
  { name: 'held', type: 'uint128' },
  { name: 'closeout', type: 'uint128' },
  { name: 'noticeWindows', type: 'uint16' },
  { name: 'workerNoticeWindows', type: 'uint16' },
  { name: 'releaseDelay', type: 'uint32' },
  { name: 'contestWindow', type: 'uint32' },
] as const;

/** Complete 18-field `WorkEscrowQuote` struct in exact declared Solidity order (5 consecutive `bytes32`s before `workKind`; O4.14-B adds `quoteIssuedAt`). */
export const WORK_ESCROW_QUOTE_FIELDS = [
  { name: 'funder', type: 'address' },
  { name: 'refundTo', type: 'address' },
  { name: 'token', type: 'address' },
  { name: 'feePayee', type: 'address' },
  { name: 'arbiter', type: 'address' },
  { name: 'termsHash', type: 'bytes32' },
  { name: 'canonicalTermsDigest', type: 'bytes32' },
  { name: 'policyCommit', type: 'bytes32' },
  { name: 'resolverPolicyCommit', type: 'bytes32' },
  { name: 'originRef', type: 'bytes32' },
  { name: 'workKind', type: 'uint8' },
  { name: 'assignmentMode', type: 'uint8' },
  { name: 'feeBps', type: 'uint16' },
  { name: 'disputeDeposit', type: 'uint128' },
  { name: 'expectedTotal', type: 'uint256' },
  { name: 'quoteNonce', type: 'bytes32' },
  { name: 'quoteIssuedAt', type: 'uint64' },
  { name: 'quoteExpiry', type: 'uint64' },
] as const;

export const STRUCT_REGISTRY: Readonly<Record<string, readonly AbiFieldDecl[]>> = {
  WorkEscrowTerms: WORK_ESCROW_TERMS_FIELDS,
  WorkEscrowQuote: WORK_ESCROW_QUOTE_FIELDS,
};

/** Recursively expands a Solidity parameter type (including struct tuples & arrays) into canonical ABI syntax. */
export function expandCanonicalParamType(
  rawType: string,
  structs: Readonly<Record<string, readonly AbiFieldDecl[]>> = STRUCT_REGISTRY,
): string {
  const arrayMatch = /^([A-Za-z0-9_]+)(\[[^\]]*\])$/.exec(rawType);
  if (arrayMatch) {
    const base = arrayMatch[1]!;
    const suffix = arrayMatch[2]!;
    const structFields = structs[base];
    if (structFields) {
      return `(${structFields.map((f) => expandCanonicalParamType(f.type, structs)).join(',')})${suffix}`;
    }
    return rawType;
  }
  const structFields = structs[rawType];
  if (structFields) {
    return `(${structFields.map((f) => expandCanonicalParamType(f.type, structs)).join(',')})`;
  }
  return rawType;
}

export type FunctionGroup =
  | 'IEscrow view'
  | 'WorkEscrow view'
  | 'Shared mutator'
  | 'OneOff mutator'
  | 'Recurring mutator'
  | 'Factory'
  | 'Resolver';

export interface StructuredFunctionDecl {
  readonly group: FunctionGroup;
  readonly name: string;
  readonly params: readonly AbiFieldDecl[];
  readonly authorizedCaller: string;
}

export function deriveCanonicalFunctionSignature(
  decl: Pick<StructuredFunctionDecl, 'name' | 'params'>,
  structs: Readonly<Record<string, readonly AbiFieldDecl[]>> = STRUCT_REGISTRY,
): string {
  const expanded = decl.params.map((p) => expandCanonicalParamType(p.type, structs)).join(',');
  return `${decl.name}(${expanded})`;
}

export function deriveSelectorFromSignature(canonicalSignature: string): Hex {
  return keccak256(toBytes(canonicalSignature)).slice(0, 10) as Hex;
}

export const STRUCTURED_FUNCTION_DECLARATIONS: readonly StructuredFunctionDecl[] = [
  // IEscrow v2 views (7)
  { group: 'IEscrow view', name: 'token', params: [], authorizedCaller: 'Public view' },
  { group: 'IEscrow view', name: 'funder', params: [], authorizedCaller: 'Public view' },
  { group: 'IEscrow view', name: 'worker', params: [], authorizedCaller: 'Public view' },
  { group: 'IEscrow view', name: 'arbiter', params: [], authorizedCaller: 'Public view' },
  { group: 'IEscrow view', name: 'termsHash', params: [], authorizedCaller: 'Public view' },
  { group: 'IEscrow view', name: 'state', params: [], authorizedCaller: 'Public view' },
  { group: 'IEscrow view', name: 'credits', params: [{ name: 'recipient', type: 'address' }], authorizedCaller: 'Public view' },
  // WorkEscrow views (7)
  { group: 'WorkEscrow view', name: 'refundTo', params: [], authorizedCaller: 'Public view' },
  { group: 'WorkEscrow view', name: 'offeredWorker', params: [], authorizedCaller: 'Public view' },
  { group: 'WorkEscrow view', name: 'witness', params: [], authorizedCaller: 'Public view' },
  { group: 'WorkEscrow view', name: 'feePayee', params: [], authorizedCaller: 'Public view' },
  { group: 'WorkEscrow view', name: 'workKind', params: [], authorizedCaller: 'Public view' },
  { group: 'WorkEscrow view', name: 'assignmentMode', params: [], authorizedCaller: 'Public view' },
  { group: 'WorkEscrow view', name: 'offerDeadline', params: [], authorizedCaller: 'Public view' },
  // Shared mutators (5)
  { group: 'Shared mutator', name: 'offer', params: [{ name: 'worker', type: 'address' }], authorizedCaller: 'funder (High/0x00 on Recurring; capped 0028(b) grant on OneOff)' },
  { group: 'Shared mutator', name: 'accept', params: [{ name: 'clearance', type: 'bytes' }], authorizedCaller: 'offeredWorker (0x00 owner op at lazy deploy)' },
  { group: 'Shared mutator', name: 'reclaim', params: [], authorizedCaller: 'funder (<= offerDeadline, unoffered) / permissionless (> offerDeadline)' },
  { group: 'Shared mutator', name: 'setWitness', params: [{ name: 'newWitness', type: 'address' }], authorizedCaller: 'funder (High/0x00 only)' },
  { group: 'Shared mutator', name: 'release', params: [{ name: 'recipient', type: 'address' }], authorizedCaller: 'Permissionless' },
  // OneOff mutators (9)
  { group: 'OneOff mutator', name: 'checkIn', params: [{ name: 'scanCommit', type: 'bytes32' }], authorizedCaller: 'witness (or funder when self-witnessed)' },
  { group: 'OneOff mutator', name: 'checkOut', params: [{ name: 'scanCommit', type: 'bytes32' }], authorizedCaller: 'witness (or funder when self-witnessed)' },
  { group: 'OneOff mutator', name: 'cancel', params: [{ name: 'reasonCode', type: 'bytes32' }], authorizedCaller: 'funder (pre-checkIn)' },
  { group: 'OneOff mutator', name: 'withdrawBeforeStart', params: [], authorizedCaller: 'worker (< jobStartTime, pre-checkIn)' },
  { group: 'OneOff mutator', name: 'reclaimNoShow', params: [], authorizedCaller: 'Permissionless (> jobStartTime + checkInTimeout, pre-checkIn)' },
  { group: 'OneOff mutator', name: 'claimAfterCheckoutTimeout', params: [], authorizedCaller: 'Permissionless (> checkedInAt + checkOutTimeout, post-checkIn)' },
  { group: 'OneOff mutator', name: 'raiseDispute', params: [{ name: 'reasonHash', type: 'bytes32' }], authorizedCaller: 'funder or worker (disputeDeposit > 0, post-checkIn, <= checkedInAt + checkOutTimeout)' },
  {
    group: 'OneOff mutator',
    name: 'registerAgreement',
    params: [
      { name: 'workerShareBps', type: 'uint16' },
      { name: 'agreementNonce', type: 'uint64' },
      { name: 'funderSig', type: 'bytes' },
      { name: 'workerSig', type: 'bytes' },
    ],
    authorizedCaller: 'Permissionless relay ([DESIGN PROPOSAL O7 B2]: dual-signed agreement <= T + 48h inclusive)',
  },
  {
    group: 'OneOff mutator',
    name: 'settleByAgreement',
    params: [],
    authorizedCaller: 'Permissionless ([DESIGN PROPOSAL O7 B2]: executes timely registered agreement <= T + 50h inclusive; 0 resolver fee)',
  },
  { group: 'OneOff mutator', name: 'resolveDispute', params: [{ name: 'workerShareBps', type: 'uint16' }], authorizedCaller: 'arbiter (<= disputeDeadline; Safe at launch or fixed resolver post-launch)' },
  { group: 'OneOff mutator', name: 'claimAfterDisputeTimeout', params: [], authorizedCaller: 'Permissionless (> disputeDeadline; 100% worker-protective)' },
  // Recurring mutators (10)
  { group: 'Recurring mutator', name: 'deduct', params: [{ name: 'window', type: 'uint16' }, { name: 'amount', type: 'uint256' }, { name: 'evidenceHash', type: 'bytes32' }], authorizedCaller: 'witness (started window or CLOSEOUT_WINDOW for-cause)' },
  { group: 'Recurring mutator', name: 'confirm', params: [{ name: 'window', type: 'uint16' }], authorizedCaller: 'witness (started window with deducted == 0)' },
  { group: 'Recurring mutator', name: 'contest', params: [{ name: 'window', type: 'uint16' }], authorizedCaller: 'worker (window with deduction before releaseAt)' },
  { group: 'Recurring mutator', name: 'addPay', params: [{ name: 'window', type: 'uint16' }, { name: 'amount', type: 'uint256' }], authorizedCaller: 'funder (High/0x00 only; needs TOKEN.approve)' },
  { group: 'Recurring mutator', name: 'settle', params: [{ name: 'window', type: 'uint16' }], authorizedCaller: 'Permissionless (strict window order, > releaseAt)' },
  { group: 'Recurring mutator', name: 'resolve', params: [{ name: 'window', type: 'uint16' }, { name: 'workerShare', type: 'uint256' }], authorizedCaller: 'arbiter (<= settledAt + disputeWindow, bounded to contested)' },
  { group: 'Recurring mutator', name: 'claimAfterDisputeTimeout', params: [{ name: 'window', type: 'uint16' }], authorizedCaller: 'Permissionless (> settledAt + disputeWindow; 100% worker-protective)' },
  { group: 'Recurring mutator', name: 'terminate', params: [{ name: 'forCause', type: 'bool' }, { name: 'reasonHash', type: 'bytes32' }], authorizedCaller: 'funder (High/0x00 only)' },
  { group: 'Recurring mutator', name: 'endByWorker', params: [], authorizedCaller: 'worker (0x00 owner)' },
  { group: 'Recurring mutator', name: 'close', params: [], authorizedCaller: 'Permissionless (all started windows settled, no open contests)' },
  // Factory (5)
  {
    group: 'Factory',
    name: 'createAndFund',
    params: [
      { name: 'terms', type: 'WorkEscrowTerms' },
      { name: 'quote', type: 'WorkEscrowQuote' },
      { name: 'quoteSig', type: 'bytes' },
      { name: 'salt', type: 'bytes32' },
    ],
    authorizedCaller: 'funder (High/0x00 Stage 2 executeBatch; direct TOKEN.safeTransferFrom to escrow)',
  },
  { group: 'Factory', name: 'predictEscrowAddress', params: [{ name: 'token', type: 'address' }, { name: 'salt', type: 'bytes32' }], authorizedCaller: 'Public view' },
  { group: 'Factory', name: 'implementationOf', params: [{ name: 'token', type: 'address' }], authorizedCaller: 'Public view' },
  { group: 'Factory', name: 'REGISTRY', params: [], authorizedCaller: 'Public view' },
  { group: 'Factory', name: 'CLEARANCE_VERIFIER', params: [], authorizedCaller: 'Public view' },
  {
    group: 'Factory',
    name: 'approvePolicy',
    params: [
      { name: 'policyCommit', type: 'bytes32' },
      { name: 'resolverPolicyCommit', type: 'bytes32' },
    ],
    authorizedCaller: 'Cofferdam 2-of-3 Safe (O4.14-C on-chain policy approval)',
  },
  {
    group: 'Factory',
    name: 'retirePolicy',
    params: [
      { name: 'policyCommit', type: 'bytes32' },
      { name: 'resolverPolicyCommit', type: 'bytes32' },
    ],
    authorizedCaller: 'Cofferdam 2-of-3 Safe (O4.14-C on-chain policy retirement; never affects funded escrows)',
  },
  {
    group: 'Factory',
    name: 'isPolicyActive',
    params: [
      { name: 'policyCommit', type: 'bytes32' },
      { name: 'resolverPolicyCommit', type: 'bytes32' },
    ],
    authorizedCaller: 'Public view (O4.14-C)',
  },
  // Resolver (1) — post-launch versioned immutable CofferdamDisputeResolver [DESIGN PROPOSAL O4.9 C]
  {
    group: 'Resolver',
    name: 'finalizeSeatRewards',
    params: [{ name: 'escrow', type: 'address' }],
    authorizedCaller: 'Permissionless ([DESIGN PROPOSAL O4.9 C]: settles reserved 3rd-seat share and returns unearned shares + dust to refundTo)',
  },
];

export interface SelectorFixtureEntry {
  readonly group: FunctionGroup;
  readonly signature: string;
  readonly selector: Hex;
  readonly authorizedCaller: string;
}

export const WORK_ESCROW_SELECTOR_FIXTURES: readonly SelectorFixtureEntry[] = STRUCTURED_FUNCTION_DECLARATIONS.map(
  (decl) => {
    const signature = deriveCanonicalFunctionSignature(decl);
    return {
      group: decl.group,
      signature,
      selector: toFunctionSelector(signature),
      authorizedCaller: decl.authorizedCaller,
    };
  },
);

export const SELECTOR_BY_SIGNATURE: Readonly<Record<string, Hex>> = Object.fromEntries(
  WORK_ESCROW_SELECTOR_FIXTURES.map((entry) => [entry.signature, entry.selector]),
);

/**
 * Diagnostic selector literals pinned for regression checking (NOT an approved/frozen ABI).
 * Independently cross-checked against `STRUCTURED_FUNCTION_DECLARATIONS` in tests.
 */
export const PINNED_DIAGNOSTIC_SELECTORS: Readonly<Record<string, Hex>> = {
  'token()': '0xfc0c546a',
  'funder()': '0x041ae880',
  'worker()': '0x4d547ada',
  'arbiter()': '0xfe25e00a',
  'termsHash()': '0xb311d9fd',
  'state()': '0xc19d93fb',
  'credits(address)': '0xfe5ff468',
  'refundTo()': '0x9aa8becd',
  'offeredWorker()': '0x3d6b4bac',
  'witness()': '0x39046e8b',
  'feePayee()': '0x082442f5',
  'workKind()': '0x572c46f6',
  'assignmentMode()': '0xca4ae81c',
  'offerDeadline()': '0x3ea2976d',
  'offer(address)': '0xce2d4aca',
  'accept(bytes)': '0xafafb797',
  'reclaim()': '0x80e9071b',
  'setWitness(address)': '0x0bc14f8b',
  'release(address)': '0x19165587',
  'checkIn(bytes32)': '0x4662d1dd',
  'checkOut(bytes32)': '0x08122cc7',
  'cancel(bytes32)': '0xc4d252f5',
  'withdrawBeforeStart()': '0xefa8c61f',
  'reclaimNoShow()': '0xa8059c7e',
  'claimAfterCheckoutTimeout()': '0x16cdfbd0',
  'raiseDispute(bytes32)': '0xe14f5b7d',
  'registerAgreement(uint16,uint64,bytes,bytes)': '0xfed69c27',
  'settleByAgreement()': '0x1d93d137',
  'resolveDispute(uint16)': '0xb80d9a1d',
  'claimAfterDisputeTimeout()': '0x974e09bb',
  'deduct(uint16,uint256,bytes32)': '0xe657d2c5',
  'confirm(uint16)': '0x6e424acd',
  'contest(uint16)': '0x86d0c56d',
  'addPay(uint16,uint256)': '0xcaf1519b',
  'settle(uint16)': '0x6975fc23',
  'resolve(uint16,uint256)': '0xe2bc4d99',
  'claimAfterDisputeTimeout(uint16)': '0xf2d8933f',
  'terminate(bool,bytes32)': '0x70b73861',
  'endByWorker()': '0xc0135cb9',
  'close()': '0x43d726d6',
  'createAndFund((address,address,address,address,address,address,uint16,bytes32,bytes32,bytes32,bytes32,uint8,uint8,uint64,uint64,uint32,uint32,uint32,uint128,uint128,uint16,uint16,bool,uint32,uint32[],uint128,uint128,uint16,uint16,uint32,uint32),(address,address,address,address,address,bytes32,bytes32,bytes32,bytes32,bytes32,uint8,uint8,uint16,uint128,uint256,bytes32,uint64,uint64),bytes,bytes32)':
    '0xf1c4a660',
  'predictEscrowAddress(address,bytes32)': '0x94920fd8',
  'implementationOf(address)': '0x8b4872b8',
  'REGISTRY()': '0x06433b1b',
  'CLEARANCE_VERIFIER()': '0x38481629',
  'approvePolicy(bytes32,bytes32)': '0xc88090af',
  'retirePolicy(bytes32,bytes32)': '0xc5f49b3f',
  'isPolicyActive(bytes32,bytes32)': '0x0d1aa521',
  'finalizeSeatRewards(address)': '0x00f7b90c',
};

export interface StructuredEventParamDecl {
  readonly name: string;
  readonly type: string;
  readonly indexed: boolean;
}

export interface StructuredEventDecl {
  readonly name: string;
  readonly params: readonly StructuredEventParamDecl[];
  readonly tokenAware: boolean;
}

export const STRUCTURED_EVENT_DECLARATIONS: readonly StructuredEventDecl[] = [
  {
    name: 'EscrowStateChanged',
    tokenAware: false,
    params: [
      { name: 'escrowId', type: 'uint256', indexed: true },
      { name: 'fromState', type: 'uint8', indexed: false },
      { name: 'toState', type: 'uint8', indexed: false },
      { name: 'actor', type: 'address', indexed: true },
      { name: 'timestamp', type: 'uint64', indexed: false },
      { name: 'proofHash', type: 'bytes32', indexed: false },
    ],
  },
  {
    name: 'WorkEscrowCreated',
    tokenAware: true,
    params: [
      { name: 'escrow', type: 'address', indexed: true },
      { name: 'funder', type: 'address', indexed: true },
      { name: 'termsHash', type: 'bytes32', indexed: true },
      { name: 'token', type: 'address', indexed: false },
      { name: 'refundTo', type: 'address', indexed: false },
      { name: 'workKind', type: 'uint8', indexed: false },
      { name: 'assignmentMode', type: 'uint8', indexed: false },
      { name: 'totalFunded', type: 'uint256', indexed: false },
      { name: 'offerDeadline', type: 'uint64', indexed: false },
      { name: 'policyCommit', type: 'bytes32', indexed: false },
      { name: 'resolverPolicyCommit', type: 'bytes32', indexed: false },
    ],
  },
  {
    name: 'Offered',
    tokenAware: false,
    params: [
      { name: 'worker', type: 'address', indexed: true },
      { name: 'offerDeadline', type: 'uint64', indexed: false },
    ],
  },
  {
    name: 'Accepted',
    tokenAware: false,
    params: [
      { name: 'worker', type: 'address', indexed: true },
      { name: 'acceptedAt', type: 'uint64', indexed: false },
      { name: 'publicClearance', type: 'bool', indexed: false },
    ],
  },
  {
    name: 'Reclaimed',
    tokenAware: true,
    params: [
      { name: 'caller', type: 'address', indexed: true },
      { name: 'refundTo', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'expired', type: 'bool', indexed: false },
    ],
  },
  {
    name: 'WitnessUpdated',
    tokenAware: false,
    params: [
      { name: 'previousWitness', type: 'address', indexed: true },
      { name: 'newWitness', type: 'address', indexed: true },
    ],
  },
  {
    name: 'CheckedIn',
    tokenAware: false,
    params: [
      { name: 'witness', type: 'address', indexed: true },
      { name: 'scanCommit', type: 'bytes32', indexed: false },
      { name: 'checkedInAt', type: 'uint64', indexed: false },
    ],
  },
  {
    name: 'CheckedOut',
    tokenAware: true,
    params: [
      { name: 'witness', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'scanCommit', type: 'bytes32', indexed: false },
      { name: 'workerAmount', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
      { name: 'depositReturned', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'CancelledBeforeCheckIn',
    tokenAware: true,
    params: [
      { name: 'funder', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'reasonCode', type: 'bytes32', indexed: false },
      { name: 'cancelBps', type: 'uint16', indexed: false },
      { name: 'workerAmount', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
      { name: 'refundAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'WorkerWithdrew',
    tokenAware: true,
    params: [
      { name: 'worker', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'refundAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'NoShowReclaimed',
    tokenAware: true,
    params: [
      { name: 'caller', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'refundAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'CheckoutTimeoutClaimed',
    tokenAware: true,
    params: [
      { name: 'caller', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'workerAmount', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
      { name: 'depositReturned', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'DisputeRaised',
    tokenAware: false,
    params: [
      { name: 'disputer', type: 'address', indexed: true },
      { name: 'reasonHash', type: 'bytes32', indexed: false },
      { name: 'disputedAt', type: 'uint64', indexed: false },
      { name: 'disputeDeadline', type: 'uint64', indexed: false },
    ],
  },
  {
    name: 'AgreementRegistered',
    tokenAware: false,
    params: [
      { name: 'caller', type: 'address', indexed: true },
      { name: 'workerShareBps', type: 'uint16', indexed: false },
      { name: 'agreementNonce', type: 'uint64', indexed: false },
      { name: 'registeredAt', type: 'uint64', indexed: false },
    ],
  },
  {
    name: 'DisputeSettledByAgreement',
    tokenAware: true,
    params: [
      { name: 'caller', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'workerShareBps', type: 'uint16', indexed: false },
      { name: 'workerAmount', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
      { name: 'depositReturned', type: 'uint256', indexed: false },
      { name: 'refundAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'DisputeResolved',
    tokenAware: true,
    params: [
      { name: 'arbiter', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'workerShareBps', type: 'uint16', indexed: false },
      { name: 'workerAmount', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
      { name: 'refundAmount', type: 'uint256', indexed: false },
      { name: 'resolverFeeAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'DisputeTimeoutClaimed',
    tokenAware: true,
    params: [
      { name: 'caller', type: 'address', indexed: true },
      { name: 'window', type: 'uint16', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'workerAmount', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
      { name: 'depositReturned', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'Deducted',
    tokenAware: true,
    params: [
      { name: 'window', type: 'uint16', indexed: true },
      { name: 'witness', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'runningTotal', type: 'uint256', indexed: false },
      { name: 'evidenceHash', type: 'bytes32', indexed: false },
    ],
  },
  {
    name: 'Confirmed',
    tokenAware: true,
    params: [
      { name: 'window', type: 'uint16', indexed: true },
      { name: 'witness', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'workerAmount', type: 'uint256', indexed: false },
      { name: 'heldAdded', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'Contested',
    tokenAware: true,
    params: [
      { name: 'window', type: 'uint16', indexed: true },
      { name: 'worker', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'contestedAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'PayAdded',
    tokenAware: true,
    params: [
      { name: 'window', type: 'uint16', indexed: true },
      { name: 'funder', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
      { name: 'creditedImmediately', type: 'bool', indexed: false },
    ],
  },
  {
    name: 'WindowSettled',
    tokenAware: true,
    params: [
      { name: 'window', type: 'uint16', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'workerAmount', type: 'uint256', indexed: false },
      { name: 'heldAdded', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
      { name: 'contestedHeld', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'Resolved',
    tokenAware: true,
    params: [
      { name: 'window', type: 'uint16', indexed: true },
      { name: 'arbiter', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'workerShare', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'Terminated',
    tokenAware: false,
    params: [
      { name: 'funder', type: 'address', indexed: true },
      { name: 'forCause', type: 'bool', indexed: false },
      { name: 'reasonHash', type: 'bytes32', indexed: false },
      { name: 'effectiveEnd', type: 'uint16', indexed: false },
    ],
  },
  {
    name: 'EndedByWorker',
    tokenAware: false,
    params: [
      { name: 'worker', type: 'address', indexed: true },
      { name: 'effectiveEnd', type: 'uint16', indexed: false },
    ],
  },
  {
    name: 'Closed',
    tokenAware: true,
    params: [
      { name: 'caller', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'heldPaid', type: 'uint256', indexed: false },
      { name: 'closeoutPaid', type: 'uint256', indexed: false },
      { name: 'feeAmount', type: 'uint256', indexed: false },
      { name: 'refundAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'Credited',
    tokenAware: true,
    params: [
      { name: 'recipient', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'Released',
    tokenAware: true,
    params: [
      { name: 'recipient', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
  {
    name: 'PolicyApproved',
    tokenAware: false,
    params: [
      { name: 'policyCommit', type: 'bytes32', indexed: true },
      { name: 'resolverPolicyCommit', type: 'bytes32', indexed: true },
      { name: 'approvedBy', type: 'address', indexed: true },
    ],
  },
  {
    name: 'PolicyRetired',
    tokenAware: false,
    params: [
      { name: 'policyCommit', type: 'bytes32', indexed: true },
      { name: 'resolverPolicyCommit', type: 'bytes32', indexed: true },
      { name: 'retiredBy', type: 'address', indexed: true },
    ],
  },
  {
    name: 'PanelSeatRewardsFinalized',
    tokenAware: true,
    params: [
      { name: 'escrow', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'paidSeats', type: 'uint256', indexed: false },
      { name: 'paidAmount', type: 'uint256', indexed: false },
      { name: 'unearnedReturned', type: 'uint256', indexed: false },
      { name: 'dustReturned', type: 'uint256', indexed: false },
    ],
  },
];

export interface EventFixtureEntry {
  readonly name: string;
  readonly declaration: string;
  readonly canonicalSignature: string;
  readonly indexedPositions: readonly number[];
  readonly indexedCount: number;
  readonly topic0: Hex;
  readonly tokenAware: boolean;
}

export const WORK_ESCROW_EVENT_FIXTURES: readonly EventFixtureEntry[] = STRUCTURED_EVENT_DECLARATIONS.map((decl) => {
  const declaration = `event ${decl.name}(${decl.params
    .map((p) => `${p.type}${p.indexed ? ' indexed' : ''} ${p.name}`)
    .join(', ')})`;
  const canonicalSignature = `${decl.name}(${decl.params.map((p) => p.type).join(',')})`;
  const indexedPositions = decl.params
    .map((p, idx) => (p.indexed ? idx : -1))
    .filter((idx) => idx >= 0);
  return {
    name: decl.name,
    declaration,
    canonicalSignature,
    indexedPositions,
    indexedCount: indexedPositions.length,
    topic0: toEventSelector(canonicalSignature),
    tokenAware: decl.tokenAware,
  };
});

/** Technical OT2 delegate capacity (unchanged from `CofferdamOT2Account.sol`). */
export const OT2_TECHNICAL_CAPACITY = {
  maxDelegateSelectors: 8,
  singleTargetOnly: true,
  zeroValueOnly: true,
  delegateSignsErc1271: false,
} as const;

export interface PermittedAuthorityPolicyEntry {
  readonly roleId: string;
  readonly workKind: 'OneOff' | 'Recurring';
  readonly grantClass: '0x01_partner_scoped' | '0x01_managed_witness' | '0x01_worker_session';
  readonly permittedSignatures: readonly string[];
  readonly forbiddenSignatures: readonly string[];
  readonly governingRule: string;
}

export const PERMITTED_SCOPED_AUTHORITY_POLICY: readonly PermittedAuthorityPolicyEntry[] = [
  {
    roleId: 'one_off_hirer_scoped_0028b',
    workKind: 'OneOff',
    grantClass: '0x01_partner_scoped',
    permittedSignatures: [
      'offer(address)',
      'checkIn(bytes32)',
      'checkOut(bytes32)',
      'cancel(bytes32)',
      'raiseDispute(bytes32)',
    ],
    forbiddenSignatures: ['setWitness(address)', 'reclaim()', 'addPay(uint16,uint256)', 'terminate(bool,bytes32)'],
    governingRule: '0028(b) + 0063 capped per-escrow key on one-instalment horizon',
  },
  {
    roleId: 'one_off_separate_witness',
    workKind: 'OneOff',
    grantClass: '0x01_managed_witness',
    permittedSignatures: ['checkIn(bytes32)', 'checkOut(bytes32)'],
    forbiddenSignatures: ['offer(address)', 'cancel(bytes32)', 'raiseDispute(bytes32)', 'setWitness(address)', 'reclaim()'],
    governingRule: '0110 §4.1 witness separation',
  },
  {
    roleId: 'one_off_worker_session',
    workKind: 'OneOff',
    grantClass: '0x01_worker_session',
    permittedSignatures: ['withdrawBeforeStart()', 'raiseDispute(bytes32)'],
    forbiddenSignatures: ['accept(bytes)'],
    governingRule: '0110 §4.1 + 0083 (accept runs as 0x00 owner op at lazy deploy)',
  },
  {
    roleId: 'recurring_managed_witness',
    workKind: 'Recurring',
    grantClass: '0x01_managed_witness',
    permittedSignatures: ['deduct(uint16,uint256,bytes32)', 'confirm(uint16)'],
    forbiddenSignatures: [
      'offer(address)',
      'setWitness(address)',
      'terminate(bool,bytes32)',
      'addPay(uint16,uint256)',
      'reclaim()',
    ],
    governingRule: '0110 ruling 8 + Assignments §5.1 / §5.5 (funder High-only actions excluded)',
  },
  {
    roleId: 'recurring_worker_session',
    workKind: 'Recurring',
    grantClass: '0x01_worker_session',
    permittedSignatures: ['contest(uint16)'],
    forbiddenSignatures: ['accept(bytes)', 'endByWorker()'],
    governingRule: '0110 ruling 8 (accept and endByWorker stay worker 0x00 owner actions)',
  },
];

export const WORK_ESCROW_QUOTE_EIP712_DOMAIN = {
  name: 'CofferdamWorkEscrowFactory',
  version: '1',
} as const;

export const WORK_ESCROW_QUOTE_EIP712_TYPES = {
  WorkEscrowQuote: WORK_ESCROW_QUOTE_FIELDS,
} as const;

/** Complete 31-field on-chain `WorkEscrowTerms` struct (distinct from off-chain `termsHash` and `quote.expectedTotal`). */
export interface WorkEscrowTermsStruct {
  readonly token: Hex;
  readonly funder: Hex;
  readonly refundTo: Hex;
  readonly witness: Hex;
  readonly arbiter: Hex;
  readonly feePayee: Hex;
  readonly feeBps: number;
  readonly originRef: Hex;
  readonly termsHash: Hex;
  readonly policyCommit: Hex;
  readonly resolverPolicyCommit: Hex;
  readonly workKind: 0 | 1;
  readonly assignmentMode: 0 | 1;
  readonly offerDeadline: bigint;
  readonly jobStartTime: bigint;
  readonly checkInTimeout: number;
  readonly checkOutTimeout: number;
  readonly disputeWindow: number;
  readonly pay: bigint;
  readonly disputeDeposit: bigint;
  readonly earlyCancelBps: number;
  readonly lateCancelBps: number;
  readonly requiresScanCommit: boolean;
  readonly window0Start: number;
  readonly windowEnds: readonly number[];
  readonly held: bigint;
  readonly closeout: bigint;
  readonly noticeWindows: number;
  readonly workerNoticeWindows: number;
  readonly releaseDelay: number;
  readonly contestWindow: number;
}

/**
 * Encodes `WorkEscrowTerms` as a single dynamic Solidity tuple (`abi.encode(terms)`):
 * - Word 0 (`bytes 0..31`): `0x20` outer dynamic tuple offset
 * - Bytes `32..1023`: 31 struct head words (head word 24 = `0x3e0` relative offset for `windowEnds`)
 * - Bytes `1024..`: `windowEnds.length` followed by `windowEnds.length` 32-byte elements.
 */
export function encodeWorkEscrowTerms(terms: WorkEscrowTermsStruct): Hex {
  return encodeAbiParameters(
    [
      {
        name: 'terms',
        type: 'tuple',
        components: WORK_ESCROW_TERMS_FIELDS,
      },
    ],
    [terms],
  );
}

/** Canonical on-chain terms commitment: `keccak256(abi.encode(terms))` over all 31 `WorkEscrowTerms` fields. */
export function computeCanonicalTermsDigest(terms: WorkEscrowTermsStruct): Hex {
  return keccak256(encodeWorkEscrowTerms(terms));
}

export const ONE_OFF_TERMS_VECTOR: WorkEscrowTermsStruct = {
  token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  funder: '0x1000000000000000000000000000000000000001',
  refundTo: '0x1000000000000000000000000000000000000002',
  witness: '0x1000000000000000000000000000000000000003',
  arbiter: '0x1000000000000000000000000000000000000004',
  feePayee: '0x1000000000000000000000000000000000000005',
  feeBps: 200,
  originRef: `0x${'11'.repeat(32)}`,
  termsHash: `0x${'22'.repeat(32)}`,
  policyCommit: `0x${'33'.repeat(32)}`,
  resolverPolicyCommit: `0x${'44'.repeat(32)}`,
  workKind: 0,
  assignmentMode: 0,
  offerDeadline: 1_798_000_000n,
  jobStartTime: 1_798_086_400n,
  checkInTimeout: 86_400,
  checkOutTimeout: 86_400,
  disputeWindow: 604_800,
  pay: 500_000_000n,
  disputeDeposit: 15_000_000n,
  earlyCancelBps: 1_000,
  lateCancelBps: 2_500,
  requiresScanCommit: true,
  window0Start: 0,
  windowEnds: [],
  held: 0n,
  closeout: 0n,
  noticeWindows: 0,
  workerNoticeWindows: 0,
  releaseDelay: 0,
  contestWindow: 0,
};

export const RECURRING_TERMS_VECTOR: WorkEscrowTermsStruct = {
  token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  funder: '0x1000000000000000000000000000000000000001',
  refundTo: '0x1000000000000000000000000000000000000002',
  witness: '0x1000000000000000000000000000000000000003',
  arbiter: '0x1000000000000000000000000000000000000004',
  feePayee: '0x1000000000000000000000000000000000000005',
  feeBps: 200,
  originRef: `0x${'11'.repeat(32)}`,
  termsHash: `0x${'22'.repeat(32)}`,
  policyCommit: `0x${'33'.repeat(32)}`,
  resolverPolicyCommit: `0x${'44'.repeat(32)}`,
  workKind: 1,
  assignmentMode: 0,
  offerDeadline: 1_798_000_000n,
  jobStartTime: 0n,
  checkInTimeout: 0,
  checkOutTimeout: 0,
  disputeWindow: 604_800,
  pay: 5_500_000_000n,
  disputeDeposit: 0n,
  earlyCancelBps: 0,
  lateCancelBps: 0,
  requiresScanCommit: false,
  window0Start: 1_798_070_400,
  windowEnds: [1_800_748_800, 1_803_168_000, 1_805_846_400],
  held: 500_000_000n,
  closeout: 6_000_000_000n,
  noticeWindows: 1,
  workerNoticeWindows: 1,
  releaseDelay: 432_000,
  contestWindow: 172_800,
};
