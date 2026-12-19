// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Fake authoritative on-chain escrow settlement layer for the offline arbitration pilot.
// Distinguishes:
// - Transaction submission vs. block inclusion
// - Authoritative inclusion timestamp (`includedAtMs`) vs. plane observation time (`observedAtMs`)
// - Verified settlement, verified revert, pending/mempool, RPC outage (unknown),
//   authoritatively unresolved escrow, and permissionless on-chain timeout settlement.

import { keccak256, toBytes } from 'viem';

import type {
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
  | 'already_settled'
  | 'execution_reverted';

export type ChainTxInclusionState =
  | { readonly status: 'mempool_pending' }
  | {
      readonly status: 'included_success';
      readonly includedAtMs: number;
    }
  | {
      readonly status: 'included_reverted';
      readonly includedAtMs: number;
      readonly revertReason: ChainRevertReason;
    };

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

interface SerializedChainSnapshot {
  readonly rpcAvailable: boolean;
  readonly rpcError: 'rpc_503' | 'timeout';
  readonly txCounter: number;
  readonly latestIncludedAtMs?: number | null;
  readonly settledByEscrow: readonly [string, string][];
  readonly txs: readonly [string, SimulatedChainTx][];
  readonly registeredAgreements?: readonly [string, RegisteredMutualAgreement][];
}

export class FakeEscrowSettlementChain {
  private rpcAvailable = true;
  private rpcError: 'rpc_503' | 'timeout' = 'rpc_503';
  private txCounter = 0;
  private latestIncludedAtMs: number | null = null;
  private readonly settledByEscrow = new Map<string, string>();
  private readonly txs = new Map<string, SimulatedChainTx>();
  private readonly registeredAgreements = new Map<string, RegisteredMutualAgreement>();

  setRpcAvailable(available: boolean, error: 'rpc_503' | 'timeout' = 'rpc_503'): void {
    this.rpcAvailable = available;
    this.rpcError = error;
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
    readonly settlementDeadlineMs: number;
    readonly executionDeadlineMs: number;
  }): { readonly ok: boolean; readonly reason?: string; readonly record?: RegisteredMutualAgreement } {
    if (this.settledByEscrow.has(input.agreement.escrowId)) {
      return { ok: false, reason: 'already_settled' };
    }
    if (input.includedAtMs > input.settlementDeadlineMs) {
      return { ok: false, reason: 'agreement_registration_cutoff_passed' };
    }
    if (this.latestIncludedAtMs !== null && input.includedAtMs < this.latestIncludedAtMs) {
      throw new Error(
        `CHRONOLOGY_VIOLATION: agreement registration includedAtMs=${input.includedAtMs} < latestIncludedAtMs=${this.latestIncludedAtMs}`,
      );
    }
    const existing = this.registeredAgreements.get(input.agreement.escrowId);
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
          funderId: input.agreement.funderId,
          workerId: input.agreement.workerId,
        }),
      ),
    );
    const record: RegisteredMutualAgreement = {
      ...input.agreement,
      commitmentHash,
      registeredAtMs: input.includedAtMs,
      executionDeadlineMs: input.executionDeadlineMs,
      executed: false,
    };
    this.registeredAgreements.set(input.agreement.escrowId, record);
    this.latestIncludedAtMs = input.includedAtMs;
    return { ok: true, record };
  }

  readRegisteredAgreement(escrowId: string, observedAtMs: number): RegisteredMutualAgreement | null {
    if (!this.rpcAvailable) return null;
    const rec = this.registeredAgreements.get(escrowId);
    if (!rec || rec.registeredAtMs > observedAtMs) return null;
    return rec;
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
   * Includes a previously submitted tx in a block at authoritative `includedAtMs`.
   * Enforces on-chain invariants independent of plane RPC availability:
   * - Single settlement per escrow (`already_settled` if another tx already won).
   * - Rulings/agreements must include at `includedAtMs <= disputeDeadlineMs`.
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
    if (tx.kind === 'dispute_timeout_claim') {
      if (includedAtMs <= tx.disputeDeadlineMs) {
        tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'execution_reverted' };
        this.latestIncludedAtMs = includedAtMs;
        return tx.inclusion;
      }
      this.settledByEscrow.set(tx.escrowId, tx.txId);
      tx.inclusion = { status: 'included_success', includedAtMs };
      this.latestIncludedAtMs = includedAtMs;
      return tx.inclusion;
    }

    // Mutual settlement: MUST be included on or before executionDeadlineMs (T+50h grace) and <= disputeDeadlineMs
    if (tx.kind === 'mutual_settlement' && tx.executionDeadlineMs !== undefined) {
      if (includedAtMs > tx.executionDeadlineMs) {
        tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'agreement_grace_expired' };
        this.latestIncludedAtMs = includedAtMs;
        return tx.inclusion;
      }
    }

    // Ruling or mutual settlement: MUST be included on or before disputeDeadlineMs
    if (includedAtMs > tx.disputeDeadlineMs) {
      tx.inclusion = { status: 'included_reverted', includedAtMs, revertReason: 'dispute_window_expired' };
      this.latestIncludedAtMs = includedAtMs;
      return tx.inclusion;
    }

    this.settledByEscrow.set(tx.escrowId, tx.txId);
    if (tx.kind === 'mutual_settlement') {
      const reg = this.registeredAgreements.get(tx.escrowId);
      if (reg) {
        this.registeredAgreements.set(tx.escrowId, { ...reg, executed: true });
      }
    }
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
      workerShareBps: tx.workerShareBps,
      ledger: tx.ledger,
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
      workerShareBps: tx.workerShareBps,
      ledger: tx.ledger,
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
    chain.latestIncludedAtMs = parsed.latestIncludedAtMs ?? maxIncluded;
    return chain;
  }
}
