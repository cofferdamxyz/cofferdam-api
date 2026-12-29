// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Fake authoritative on-chain escrow settlement layer for the offline arbitration pilot.
// Distinguishes:
// - Transaction submission vs. block inclusion
// - Authoritative inclusion timestamp (`includedAtMs`) vs. plane observation time (`observedAtMs`)
// - Verified settlement, verified revert, pending/mempool, RPC outage (unknown),
//   authoritatively unresolved escrow, permissionless on-chain timeout settlement, and
//   authoritative O7 B2 on-chain mutual agreement registration & no-argument execution.

import { keccak256, toBytes } from 'viem';

import { floorBps } from './marketQuote.ts';
import type {
  AgreementAuthorizationRecord,
  MutualAgreementRegistrationInput,
  PayoutLedger,
  RegisteredMutualAgreement,
  SettlementTxKind,
  TerminalDisputeStatus,
  WorkerShareBps,
} from './types.ts';

export type ChainRevertReason =
  | 'dispute_window_expired'
  | 'agreement_grace_expired'
  | 'pending_agreement_has_priority'
  | 'already_settled'
  | 'execution_reverted';

export type ChainTxInclusionState =
  | { readonly status: 'mempool_pending' }
  | {
      readonly status: 'included_success';
      readonly includedAtMs: number;
      /** Authoritative executed share & ledger (for no-arg settleByAgreement derived from latest registration). */
      readonly executedWorkerShareBps?: WorkerShareBps;
      readonly executedLedger?: PayoutLedger;
      readonly executedAgreementNonce?: number;
      readonly executedAgreementCommitment?: string;
    }
  | {
      readonly status: 'included_reverted';
      readonly includedAtMs: number;
      readonly revertReason: ChainRevertReason;
    };

export interface ChainDisputeAnchor {
  readonly escrowId: string;
  readonly chainId: number;
  readonly disputeId: string;
  readonly funderId: string;
  readonly workerId: string;
  readonly payAmount: bigint;
  readonly protocolFeeBps: number;
  readonly expectedTotalFunded: bigint;
  readonly disputedAtMs: number;
  readonly settlementDeadlineMs: number;
  readonly agreementExecutionDeadlineMs: number;
  readonly disputeDeadlineMs: number;
}

export interface SimulatedChainTx {
  readonly txId: string;
  readonly escrowId: string;
  readonly kind: SettlementTxKind;
  readonly targetStatus: TerminalDisputeStatus;
  readonly workerShareBps: WorkerShareBps;
  readonly ledger: PayoutLedger;
  readonly disputeDeadlineMs: number;
  readonly executionDeadlineMs?: number;
  readonly submittedAtMs: number;
  inclusion: ChainTxInclusionState;
}

export type ReceiptReadResult =
  | { readonly readStatus: 'rpc_unavailable'; readonly error: 'rpc_503' | 'timeout' }
  | { readonly readStatus: 'not_found_or_mempool' }
  | {
      readonly readStatus: 'included_success';
      readonly txId: string;
      readonly escrowId: string;
      readonly targetStatus: TerminalDisputeStatus;
      readonly workerShareBps: WorkerShareBps;
      readonly ledger: PayoutLedger;
      readonly includedAtMs: number;
      readonly observedAtMs: number;
    }
  | {
      readonly readStatus: 'included_reverted';
      readonly txId: string;
      readonly escrowId: string;
      readonly includedAtMs: number;
      readonly observedAtMs: number;
      readonly revertReason: ChainRevertReason;
    };

export type EscrowChainStateRead =
  | { readonly readStatus: 'rpc_unavailable'; readonly error: 'rpc_503' | 'timeout' }
  | { readonly readStatus: 'unresolved_on_chain'; readonly observedAtMs: number }
  | {
      readonly readStatus: 'settled_on_chain';
      readonly winningTxId: string;
      readonly targetStatus: TerminalDisputeStatus;
      readonly workerShareBps: WorkerShareBps;
      readonly ledger: PayoutLedger;
      readonly includedAtMs: number;
      readonly observedAtMs: number;
    };

export type RegisteredAgreementReadResult =
  | { readonly readStatus: 'rpc_unavailable'; readonly error: 'rpc_503' | 'timeout' }
  | { readonly readStatus: 'ambiguous'; readonly reason: string }
  | { readonly readStatus: 'none' }
  | { readonly readStatus: 'found'; readonly record: RegisteredMutualAgreement };

interface SerializedChainSnapshot {
  readonly rpcAvailable: boolean;
  readonly rpcError: 'rpc_503' | 'timeout';
  readonly txCounter: number;
  readonly latestIncludedAtMs?: number | null;
  readonly settledByEscrow: readonly [string, string][];
  readonly txs: readonly [string, SimulatedChainTx][];
  readonly registeredAgreements?: readonly [string, RegisteredMutualAgreement][];
  readonly disputeAnchors?: readonly [string, ChainDisputeAnchor][];
  readonly ambiguousAgreementReadEscrows?: readonly string[];
}

/** O7 B2 [DESIGN PROPOSAL]: Builds a deterministic simulated party authorization over exact agreement terms. */
export function createSimulatedAgreementAuth(input: {
  readonly escrowId: string;
  readonly chainId: number;
  readonly disputeId: string;
  readonly workerShareBps: WorkerShareBps;
  readonly agreementNonce: number;
  readonly validUntilMs: number;
  readonly party: 'hirer' | 'worker';
  readonly signerId: string;
}): AgreementAuthorizationRecord {
  const signature = keccak256(
    toBytes(
      JSON.stringify({
        domain: 'cofferdam.work.agreement_auth.v1',
        escrowId: input.escrowId,
        chainId: input.chainId,
        disputeId: input.disputeId,
        workerShareBps: input.workerShareBps,
        agreementNonce: input.agreementNonce,
        validUntilMs: input.validUntilMs,
        party: input.party,
        signerId: input.signerId,
      }),
    ),
  );
  return { ...input, signature };
}

function validateDualAgreementAuth(
  agreement: MutualAgreementRegistrationInput,
  includedAtMs: number,
): { readonly ok: boolean; readonly reason?: string } {
  const { hirerAuth, workerAuth } = agreement;
  if (!hirerAuth || !workerAuth) {
    return { ok: false, reason: 'dual_authorization_records_required' };
  }
  if (hirerAuth.party !== 'hirer' || workerAuth.party !== 'worker') {
    return { ok: false, reason: 'invalid_authorization_party_role' };
  }
  if (hirerAuth.signerId !== agreement.funderId || workerAuth.signerId !== agreement.workerId) {
    return { ok: false, reason: 'authorization_signer_mismatch' };
  }
  if (hirerAuth.signature === workerAuth.signature || !hirerAuth.signature || !workerAuth.signature) {
    return { ok: false, reason: 'dual_distinct_party_signatures_required' };
  }
  for (const auth of [hirerAuth, workerAuth]) {
    if (
      auth.escrowId !== agreement.escrowId ||
      auth.chainId !== agreement.chainId ||
      auth.disputeId !== agreement.disputeId ||
      auth.workerShareBps !== agreement.workerShareBps ||
      auth.agreementNonce !== agreement.agreementNonce ||
      auth.validUntilMs !== agreement.validUntilMs
    ) {
      return { ok: false, reason: 'authorization_terms_mismatch' };
    }
    const expected = createSimulatedAgreementAuth({
      escrowId: auth.escrowId,
      chainId: auth.chainId,
      disputeId: auth.disputeId,
      workerShareBps: auth.workerShareBps,
      agreementNonce: auth.agreementNonce,
      validUntilMs: auth.validUntilMs,
      party: auth.party,
      signerId: auth.signerId,
    });
    if (auth.signature !== expected.signature) {
      return { ok: false, reason: 'invalid_authorization_signature' };
    }
  }
  if (includedAtMs > agreement.validUntilMs) {
    return { ok: false, reason: 'agreement_authorization_expired' };
  }
  return { ok: true };
}

function computeAgreementLedgerFromAnchor(
  anchor: ChainDisputeAnchor,
  workerShareBps: WorkerShareBps,
): PayoutLedger {
  const workerCredit = floorBps(anchor.payAmount, workerShareBps);
  const feePayeeCredit = floorBps(workerCredit, anchor.protocolFeeBps);
  const refundToCredit = anchor.expectedTotalFunded - workerCredit - feePayeeCredit;
  return {
    workerCredit,
    refundToCredit,
    feePayeeCredit,
    panelFeeCredit: 0n,
    safeFeeCredit: 0n,
  };
}

export class FakeEscrowSettlementChain {
  private rpcAvailable = true;
  private rpcError: 'rpc_503' | 'timeout' = 'rpc_503';
  private txCounter = 0;
  private latestIncludedAtMs: number | null = null;
  private readonly settledByEscrow = new Map<string, string>();
  private readonly txs = new Map<string, SimulatedChainTx>();
  private readonly registeredAgreements = new Map<string, RegisteredMutualAgreement>();
  private readonly disputeAnchors = new Map<string, ChainDisputeAnchor>();
  private readonly ambiguousAgreementReadEscrows = new Set<string>();

  setRpcAvailable(available: boolean, error: 'rpc_503' | 'timeout' = 'rpc_503'): void {
    this.rpcAvailable = available;
    this.rpcError = error;
  }

  /** Test hook to simulate an ambiguous/corrupt agreement state read (must fail closed). */
  setAmbiguousAgreementRead(escrowId: string, ambiguous: boolean): void {
    if (ambiguous) {
      this.ambiguousAgreementReadEscrows.add(escrowId);
    } else {
      this.ambiguousAgreementReadEscrows.delete(escrowId);
    }
  }

  /** Registers authoritative on-chain dispute opening anchors (`T`, `T+48h`, `T+50h`, `disputeDeadline`). */
  registerDisputeOnChain(anchor: ChainDisputeAnchor): void {
    if (!this.disputeAnchors.has(anchor.escrowId)) {
      this.disputeAnchors.set(anchor.escrowId, anchor);
    }
  }

  /**
   * O7 B2 [DESIGN PROPOSAL]: Independently verifiable on-chain registration of a dual-signed
   * mutual agreement commitment. Inclusion timestamp `<= settlementDeadlineMs` (`T + 48h` inclusive)
   * proves timely mutual consent without trusting an off-chain clock; strictly higher
   * `agreementNonce` supersedes an unexecuted registration before `T + 48h`.
   */
  registerAgreementOnChain(input: {
    readonly agreement: MutualAgreementRegistrationInput;
    readonly includedAtMs: number;
    readonly settlementDeadlineMs?: number;
    readonly executionDeadlineMs?: number;
  }): { readonly ok: boolean; readonly reason?: string; readonly record?: RegisteredMutualAgreement } {
    const escrowId = input.agreement.escrowId;
    if (this.settledByEscrow.has(escrowId)) {
      return { ok: false, reason: 'already_settled' };
    }

    const anchor = this.disputeAnchors.get(escrowId);
    if (anchor) {
      if (input.agreement.chainId !== anchor.chainId) {
        return { ok: false, reason: 'wrong_chain_id' };
      }
      if (input.agreement.disputeId !== anchor.disputeId) {
        return { ok: false, reason: 'wrong_dispute_id' };
      }
      if (input.agreement.funderId !== anchor.funderId || input.agreement.workerId !== anchor.workerId) {
        return { ok: false, reason: 'party_mismatch' };
      }
    }

    const authCheck = validateDualAgreementAuth(input.agreement, input.includedAtMs);
    if (!authCheck.ok) {
      return authCheck;
    }

    const effectiveSettlementDeadlineMs = anchor?.settlementDeadlineMs ?? input.settlementDeadlineMs;
    const effectiveExecutionDeadlineMs = anchor?.agreementExecutionDeadlineMs ?? input.executionDeadlineMs;
    if (effectiveSettlementDeadlineMs === undefined || effectiveExecutionDeadlineMs === undefined) {
      return { ok: false, reason: 'dispute_not_anchored_on_chain' };
    }

    if (input.includedAtMs > effectiveSettlementDeadlineMs) {
      return { ok: false, reason: 'agreement_registration_cutoff_passed' };
    }
    if (this.latestIncludedAtMs !== null && input.includedAtMs < this.latestIncludedAtMs) {
      throw new Error(
        `CHRONOLOGY_VIOLATION: agreement registration includedAtMs=${input.includedAtMs} < latestIncludedAtMs=${this.latestIncludedAtMs}`,
      );
    }
    const existing = this.registeredAgreements.get(escrowId);
    if (existing) {
      if (existing.executed) {
        return { ok: false, reason: 'agreement_already_executed' };
      }
      if (input.agreement.agreementNonce <= existing.agreementNonce) {
        return { ok: false, reason: 'stale_agreement_nonce' };
      }
    }
    const commitmentHash = keccak256(
      toBytes(
        JSON.stringify({
          domain: 'cofferdam.work.mutual_agreement.v1',
          escrowId: input.agreement.escrowId,
          chainId: input.agreement.chainId,
          disputeId: input.agreement.disputeId,
          workerShareBps: input.agreement.workerShareBps,
          agreementNonce: input.agreement.agreementNonce,
          validUntilMs: input.agreement.validUntilMs,
          funderId: input.agreement.funderId,
          workerId: input.agreement.workerId,
        }),
      ),
    );
    const record: RegisteredMutualAgreement = {
      ...input.agreement,
      commitmentHash,
      registeredAtMs: input.includedAtMs,
      executionDeadlineMs: effectiveExecutionDeadlineMs,
      executed: false,
    };
    this.registeredAgreements.set(escrowId, record);
    this.latestIncludedAtMs = input.includedAtMs;
    return { ok: true, record };
  }

  readRegisteredAgreement(escrowId: string, observedAtMs: number): RegisteredAgreementReadResult {
    if (!this.rpcAvailable) {
      return { readStatus: 'rpc_unavailable', error: this.rpcError };
    }
    if (this.ambiguousAgreementReadEscrows.has(escrowId)) {
      return { readStatus: 'ambiguous', reason: 'ambiguous_agreement_state_read' };
    }
    const rec = this.registeredAgreements.get(escrowId);
    if (!rec || rec.registeredAtMs > observedAtMs) {
      return { readStatus: 'none' };
    }
    return { readStatus: 'found', record: rec };
  }

  /** Submits a settlement tx into the simulated mempool (submission is NOT settlement). */
  submitTx(input: {
    readonly escrowId: string;
    readonly kind: SettlementTxKind;
    readonly targetStatus: TerminalDisputeStatus;
    readonly workerShareBps: WorkerShareBps;
    readonly ledger: PayoutLedger;
    readonly disputeDeadlineMs: number;
    readonly executionDeadlineMs?: number;
    readonly submittedAtMs: number;
    readonly customTxId?: string;
  }): string {
    if (input.submittedAtMs < 0) {
      throw new Error(`CHRONOLOGY_VIOLATION: negative submittedAtMs=${input.submittedAtMs}`);
    }
    this.txCounter += 1;
    const txId = input.customTxId ?? `0xsim_tx_${this.txCounter}`;
    if (this.txs.has(txId)) {
      throw new Error(`DUPLICATE_TX_ID: simulated tx ${txId} already exists`);
    }
    this.txs.set(txId, {
      txId,
      escrowId: input.escrowId,
      kind: input.kind,
      targetStatus: input.targetStatus,
      workerShareBps: input.workerShareBps,
      ledger: input.ledger,
      disputeDeadlineMs: input.disputeDeadlineMs,
      ...(input.executionDeadlineMs !== undefined ? { executionDeadlineMs: input.executionDeadlineMs } : {}),
      submittedAtMs: input.submittedAtMs,
      inclusion: { status: 'mempool_pending' },
    });
    return txId;
  }

  /**
   * Simulates an external actor permissionlessly calling no-argument `settleByAgreement()` on chain.
   * Derives execution deadline and payout strictly from the authoritative on-chain registration.
   */
  submitAndIncludeExternalAgreementExecution(input: {
    readonly escrowId: string;
    readonly submittedAtMs: number;
    readonly includedAtMs: number;
  }): { readonly txId: string; readonly inclusion: ChainTxInclusionState } {
    const anchor = this.disputeAnchors.get(input.escrowId);
    const reg = this.registeredAgreements.get(input.escrowId);
    const fallbackShare: WorkerShareBps = reg?.workerShareBps ?? 0;
    const fallbackLedger: PayoutLedger = anchor
      ? computeAgreementLedgerFromAnchor(anchor, fallbackShare)
      : { workerCredit: 0n, refundToCredit: 0n, feePayeeCredit: 0n, panelFeeCredit: 0n, safeFeeCredit: 0n };
    const txId = this.submitTx({
      escrowId: input.escrowId,
      kind: 'mutual_settlement',
      targetStatus: 'settled_by_agreement',
      workerShareBps: fallbackShare,
      ledger: fallbackLedger,
      disputeDeadlineMs: anchor?.disputeDeadlineMs ?? (reg?.executionDeadlineMs ?? input.includedAtMs),
      submittedAtMs: input.submittedAtMs,
    });
    const inclusion = this.includeTx(txId, input.includedAtMs);
    return { txId, inclusion };
  }

  /**
   * Includes a previously submitted tx in a block at authoritative `includedAtMs`.
   * Enforces on-chain invariants independent of plane RPC availability:
   * - Single settlement per escrow (`already_settled` if another tx already won).
   * - `mutual_settlement` (no-arg `settleByAgreement()`): requires an active registered agreement
   *   on chain, derives authoritative execution deadline (`<= T + 50h` inclusive) and authoritative
   *   allocation from the CURRENT latest registration at `includedAtMs` (never settling superseded
   *   or unregistered terms!).
   * - Rulings must include at `includedAtMs <= disputeDeadlineMs`.
   * - Permissionless `dispute_timeout_claim` must include at `includedAtMs > disputeDeadlineMs`.
   */
  includeTx(
    txId: string,
    includedAtMs: number,
    options?: { readonly forceExecutionRevert?: boolean },
  ): ChainTxInclusionState {
    const tx = this.txs.get(txId);
    if (!tx) throw new Error(`Unknown simulated tx: ${txId}`);
    if (includedAtMs < tx.submittedAtMs) {
      throw new Error(
        `CHRONOLOGY_VIOLATION: includedAtMs=${includedAtMs} < submittedAtMs=${tx.submittedAtMs} for tx ${txId}`,
      );
    }
    if (tx.inclusion.status !== 'mempool_pending') {
      if (tx.inclusion.includedAtMs !== includedAtMs) {
        throw new Error(
          `CHRONOLOGY_VIOLATION: tx ${txId} already included at ${tx.inclusion.includedAtMs}, cannot re-include at ${includedAtMs}`,
        );
      }
      if (options?.forceExecutionRevert && tx.inclusion.status === 'included_success') {
        throw new Error(`CHRONOLOGY_VIOLATION: conflicting re-inclusion options for tx ${txId}`);
      }
      return tx.inclusion;
    }

    // Enforce monotonic block inclusion across competing transactions (reject out-of-order inclusion requests)
    if (this.latestIncludedAtMs !== null && includedAtMs < this.latestIncludedAtMs) {
      throw new Error(
        `CHRONOLOGY_VIOLATION: out-of-order inclusion request includedAtMs=${includedAtMs} < latestIncludedAtMs=${this.latestIncludedAtMs} for tx ${txId}`,
      );
    }
    for (const other of this.txs.values()) {
      if (
        other.escrowId === tx.escrowId &&
        other.inclusion.status !== 'mempool_pending' &&
        includedAtMs < other.inclusion.includedAtMs
      ) {
        throw new Error(
          `CHRONOLOGY_VIOLATION: out-of-order inclusion request includedAtMs=${includedAtMs} < prior escrow inclusion ${other.inclusion.includedAtMs} (${other.txId})`,
        );
      }
    }

    const existingWinnerId = this.settledByEscrow.get(tx.escrowId);
    if (existingWinnerId !== undefined) {
      const winner = this.txs.get(existingWinnerId);
      if (!winner || winner.inclusion.status !== 'included_success') {
        throw new Error(`Corrupt chain state for escrow ${tx.escrowId}: ${existingWinnerId}`);
      }
      if (includedAtMs < winner.inclusion.includedAtMs) {
        throw new Error(
          `CHRONOLOGY_VIOLATION: includedAtMs=${includedAtMs} < winningTx includedAtMs=${winner.inclusion.includedAtMs} (${existingWinnerId})`,
        );
      }
      tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'already_settled' };
      this.latestIncludedAtMs = includedAtMs;
      return tx.inclusion;
    }
    if (options?.forceExecutionRevert) {
      tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'execution_reverted' };
      this.latestIncludedAtMs = includedAtMs;
      return tx.inclusion;
    }

    const anchor = this.disputeAnchors.get(tx.escrowId);
    const effectiveDisputeDeadlineMs = anchor?.disputeDeadlineMs ?? tx.disputeDeadlineMs;

    if (tx.kind === 'dispute_timeout_claim') {
      if (includedAtMs <= effectiveDisputeDeadlineMs) {
        tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'execution_reverted' };
        this.latestIncludedAtMs = includedAtMs;
        return tx.inclusion;
      }
      this.settledByEscrow.set(tx.escrowId, tx.txId);
      tx.inclusion = { status: 'included_success', includedAtMs };
      this.latestIncludedAtMs = includedAtMs;
      return tx.inclusion;
    }

    if (tx.kind === 'mutual_settlement') {
      const reg = this.registeredAgreements.get(tx.escrowId);
      // Unregistered mutual settlement terms can NEVER settle on chain!
      if (!reg || reg.registeredAtMs > includedAtMs) {
        tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'execution_reverted' };
        this.latestIncludedAtMs = includedAtMs;
        return tx.inclusion;
      }
      if (reg.executed) {
        tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'already_settled' };
        this.latestIncludedAtMs = includedAtMs;
        return tx.inclusion;
      }
      // Authoritative chain-derived grace cutoff (`<= T + 50h` inclusive), never dependent on optional tx field
      const authoritativeGraceCutoff = Math.min(
        effectiveDisputeDeadlineMs,
        anchor?.agreementExecutionDeadlineMs ?? reg.executionDeadlineMs,
      );
      if (includedAtMs > authoritativeGraceCutoff) {
        tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'agreement_grace_expired' };
        this.latestIncludedAtMs = includedAtMs;
        return tx.inclusion;
      }
      // No-argument `settleByAgreement()` derives authoritative share & ledger from CURRENT registered agreement
      const authoritativeShareBps = reg.workerShareBps;
      const authoritativeLedger = anchor
        ? computeAgreementLedgerFromAnchor(anchor, authoritativeShareBps)
        : tx.workerShareBps === authoritativeShareBps
          ? tx.ledger
          : null;
      if (!authoritativeLedger) {
        tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'execution_reverted' };
        this.latestIncludedAtMs = includedAtMs;
        return tx.inclusion;
      }
      this.settledByEscrow.set(tx.escrowId, tx.txId);
      this.registeredAgreements.set(tx.escrowId, { ...reg, executed: true });
      tx.inclusion = {
        status: 'included_success',
        includedAtMs,
        executedWorkerShareBps: authoritativeShareBps,
        executedLedger: authoritativeLedger,
        executedAgreementNonce: reg.agreementNonce,
        executedAgreementCommitment: reg.commitmentHash,
      };
      this.latestIncludedAtMs = includedAtMs;
      return tx.inclusion;
    }

    // Panel or Safe ruling: MUST NOT displace an active timely registered mutual agreement during grace (<= T+50h)!
    const activeReg = this.registeredAgreements.get(tx.escrowId);
    if (activeReg && activeReg.registeredAtMs <= includedAtMs && !activeReg.executed) {
      const authoritativeGraceCutoff = Math.min(
        effectiveDisputeDeadlineMs,
        anchor?.agreementExecutionDeadlineMs ?? activeReg.executionDeadlineMs,
        activeReg.executionDeadlineMs,
      );
      if (includedAtMs <= authoritativeGraceCutoff) {
        tx.inclusion = {
          status: 'included_reverted',
          includedAtMs,
          revertReason: 'pending_agreement_has_priority',
        };
        this.latestIncludedAtMs = includedAtMs;
        return tx.inclusion;
      }
    }

    // Panel or Safe ruling: MUST be included on or before disputeDeadlineMs
    if (includedAtMs > effectiveDisputeDeadlineMs) {
      tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'dispute_window_expired' };
      this.latestIncludedAtMs = includedAtMs;
      return tx.inclusion;
    }

    this.settledByEscrow.set(tx.escrowId, tx.txId);
    tx.inclusion = { status: 'included_success', includedAtMs };
    this.latestIncludedAtMs = includedAtMs;
    return tx.inclusion;
  }

  /**
   * Simulates an external actor (worker app / third party) submitting and mining
   * permissionless `claimAfterDisputeTimeout()` directly on Base — never blocked by
   * off-chain plane RPC uncertainty!
   */
  submitAndIncludeDirectTimeoutClaim(input: {
    readonly escrowId: string;
    readonly disputeDeadlineMs: number;
    readonly submittedAtMs?: number;
    readonly includedAtMs: number;
    readonly timeoutLedger: PayoutLedger;
  }): { readonly txId: string; readonly inclusion: ChainTxInclusionState } {
    const txId = this.submitTx({
      escrowId: input.escrowId,
      kind: 'dispute_timeout_claim',
      targetStatus: 'timed_out_worker_paid',
      workerShareBps: 10000,
      ledger: input.timeoutLedger,
      disputeDeadlineMs: input.disputeDeadlineMs,
      submittedAtMs: input.submittedAtMs ?? input.includedAtMs,
    });
    const inclusion = this.includeTx(txId, input.includedAtMs);
    return { txId, inclusion };
  }

  readReceipt(txId: string, observedAtMs: number): ReceiptReadResult {
    if (!this.rpcAvailable) {
      return { readStatus: 'rpc_unavailable', error: this.rpcError };
    }
    const tx = this.txs.get(txId);
    if (!tx || tx.submittedAtMs > observedAtMs || tx.inclusion.status === 'mempool_pending') {
      return { readStatus: 'not_found_or_mempool' };
    }
    // Enforce submittedAtMs <= includedAtMs <= observedAtMs: future inclusions are invisible.
    if (tx.inclusion.includedAtMs > observedAtMs) {
      return { readStatus: 'not_found_or_mempool' };
    }
    if (tx.inclusion.status === 'included_reverted') {
      return {
        readStatus: 'included_reverted',
        txId: tx.txId,
        escrowId: tx.escrowId,
        includedAtMs: tx.inclusion.includedAtMs,
        observedAtMs,
        revertReason: tx.inclusion.revertReason,
      };
    }
    return {
      readStatus: 'included_success',
      txId: tx.txId,
      escrowId: tx.escrowId,
      targetStatus: tx.targetStatus,
      workerShareBps: tx.inclusion.executedWorkerShareBps ?? tx.workerShareBps,
      ledger: tx.inclusion.executedLedger ?? tx.ledger,
      includedAtMs: tx.inclusion.includedAtMs,
      observedAtMs,
    };
  }

  readEscrowSettlementState(escrowId: string, observedAtMs: number): EscrowChainStateRead {
    if (!this.rpcAvailable) {
      return { readStatus: 'rpc_unavailable', error: this.rpcError };
    }
    const winningTxId = this.settledByEscrow.get(escrowId);
    if (!winningTxId) {
      return { readStatus: 'unresolved_on_chain', observedAtMs };
    }
    const tx = this.txs.get(winningTxId);
    if (!tx || tx.inclusion.status !== 'included_success') {
      throw new Error(`Corrupt chain state for escrow ${escrowId}: ${winningTxId}`);
    }
    // Future block inclusion is not observable before its includedAtMs.
    if (tx.inclusion.includedAtMs > observedAtMs) {
      return { readStatus: 'unresolved_on_chain', observedAtMs };
    }
    return {
      readStatus: 'settled_on_chain',
      winningTxId: tx.txId,
      targetStatus: tx.targetStatus,
      workerShareBps: tx.inclusion.executedWorkerShareBps ?? tx.workerShareBps,
      ledger: tx.inclusion.executedLedger ?? tx.ledger,
      includedAtMs: tx.inclusion.includedAtMs,
      observedAtMs,
    };
  }

  serializeChainState(): string {
    const snap: SerializedChainSnapshot = {
      rpcAvailable: this.rpcAvailable,
      rpcError: this.rpcError,
      txCounter: this.txCounter,
      latestIncludedAtMs: this.latestIncludedAtMs,
      settledByEscrow: [...this.settledByEscrow.entries()],
      txs: [...this.txs.entries()],
      registeredAgreements: [...this.registeredAgreements.entries()],
      disputeAnchors: [...this.disputeAnchors.entries()],
      ambiguousAgreementReadEscrows: [...this.ambiguousAgreementReadEscrows],
    };
    return JSON.stringify(snap, (_k, v: unknown) => (typeof v === 'bigint' ? `bigint:${v.toString()}` : v));
  }

  static restoreChainState(raw: string): FakeEscrowSettlementChain {
    const parsed = JSON.parse(raw, (_k, v: unknown) => {
      if (typeof v === 'string' && v.startsWith('bigint:')) {
        return BigInt(v.slice('bigint:'.length));
      }
      return v;
    }) as SerializedChainSnapshot;
    const chain = new FakeEscrowSettlementChain();
    chain.rpcAvailable = parsed.rpcAvailable;
    chain.rpcError = parsed.rpcError;
    chain.txCounter = parsed.txCounter;
    let maxIncluded: number | null = null;
    for (const [txId, tx] of parsed.txs) {
      if (tx.submittedAtMs < 0) {
        throw new Error(`CHRONOLOGY_VIOLATION: negative submittedAtMs in restored tx ${txId}`);
      }
      if (tx.inclusion.status !== 'mempool_pending') {
        if (tx.inclusion.includedAtMs < tx.submittedAtMs) {
          throw new Error(`CHRONOLOGY_VIOLATION: restored tx ${txId} has includedAtMs < submittedAtMs`);
        }
        if (maxIncluded === null || tx.inclusion.includedAtMs > maxIncluded) {
          maxIncluded = tx.inclusion.includedAtMs;
        }
      }
      chain.txs.set(txId, tx);
    }
    for (const [escrowId, txId] of parsed.settledByEscrow) {
      const winner = chain.txs.get(txId);
      if (!winner || winner.inclusion.status !== 'included_success') {
        throw new Error(`Corrupt restored chain state for escrow ${escrowId}: ${txId}`);
      }
      for (const other of chain.txs.values()) {
        if (
          other.escrowId === escrowId &&
          other.inclusion.status === 'included_reverted' &&
          other.inclusion.revertReason === 'already_settled' &&
          other.inclusion.includedAtMs < winner.inclusion.includedAtMs
        ) {
          throw new Error(
            `CHRONOLOGY_VIOLATION: restored already_settled tx ${other.txId} included before winner ${txId}`,
          );
        }
      }
      chain.settledByEscrow.set(escrowId, txId);
    }
    if (
      parsed.latestIncludedAtMs !== undefined &&
      parsed.latestIncludedAtMs !== null &&
      maxIncluded !== null &&
      parsed.latestIncludedAtMs < maxIncluded
    ) {
      throw new Error(
        `CHRONOLOGY_VIOLATION: restored latestIncludedAtMs=${parsed.latestIncludedAtMs} < maxIncluded=${maxIncluded}`,
      );
    }
    for (const [escrowId, reg] of parsed.registeredAgreements ?? []) {
      chain.registeredAgreements.set(escrowId, reg);
    }
    for (const [escrowId, anchor] of parsed.disputeAnchors ?? []) {
      chain.disputeAnchors.set(escrowId, anchor);
    }
    for (const escrowId of parsed.ambiguousAgreementReadEscrows ?? []) {
      chain.ambiguousAgreementReadEscrows.add(escrowId);
    }
    chain.latestIncludedAtMs = parsed.latestIncludedAtMs ?? maxIncluded;
    return chain;
  }
}
