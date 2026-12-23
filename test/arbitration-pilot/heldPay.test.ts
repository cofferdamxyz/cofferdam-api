// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
// Decision 0151. Offline amounts deliberately stress the arithmetic, not commercial limits.
import { describe, expect, it } from 'vitest';
import { RecurringEscrowSimulator, type RecurringEscrowConfig } from './recurringLifecycle.ts';

const make = (patch: Partial<RecurringEscrowConfig> = {}) => new RecurringEscrowSimulator({
  funderId: 'f', workerId: 'w', arbiterId: 'a', witnessId: 't', refundToId: 'r', feePayeeId: 'p',
  window0StartMs: 10, windowEndsMs: [100, 200], releaseDelayMs: 50, contestWindowMs: 30,
  disputeWindowMs: 100, feeBps: 200, windowPay: 1000n, held: 500n, closeout: 400n,
  heldApproval: { hirer: true, worker: true }, ...patch,
});

function check(x: RecurringEscrowSimulator, expected: bigint[]) {
  expect(x.close().ok).toBe(true);
  expect([x.totalFunded, x.totalWorkerCredited, x.totalFeeCredited, x.totalRefundToCredited]).toEqual(expected);
  expect(x.close().ok).toBe(false);
}

describe('0151 deferred compensation', () => {
  it('requires both approvals and excludes employee holds', () => {
    expect(() => make({ heldApproval: undefined })).toThrow('held_pay_not_authorized');
    expect(() => make({ heldApproval: { worker: false, hirer: true } })).toThrow('held_pay_not_authorized');
    expect(() => make({ employee: true })).toThrow('held_pay_not_authorized');
    expect(make({ employee: true, held: 0n }).totalFunded).toBe(2448n);
  });

  it('reserves each installment, returns ordinary closeout and charges held only once', () => {
    const x = make();
    expect(x.totalFunded).toBe(3468n);
    expect(x.releaseUndisputedHeld().ok).toBe(false);
    expect(x.settleWindow(0, 151).ok).toBe(true);
    expect(x.heldBalance).toBe(500n);
    expect(x.releaseUndisputedHeld().ok).toBe(false);
    expect(x.settleWindow(1, 251).ok).toBe(true);
    expect(x.heldBalance).toBe(1000n);
    expect(x.releaseUndisputedHeld().ok).toBe(true);
    expect(x.releaseUndisputedHeld().ok).toBe(false);
    check(x, [3468n, 3000n, 60n, 408n]);
  });

  it('excludes installments before start and pays only the due termination amount', () => {
    const x = make();
    expect(x.terminate('f', false, 5, 0).ok).toBe(true);
    check(x, [3468n, 400n, 8n, 3060n]);
  });

  it('preserves notice and accrued amounts on worker exit without closeout', () => {
    const x = make({ noticeWindows: 1, workerNoticeWindows: 1 });
    expect(x.endByWorker('w', 12).ok).toBe(true);
    expect(x.settleWindow(0, 151).ok).toBe(true);
    expect(x.settleWindow(1, 251).ok).toBe(true);
    check(x, [3468n, 3000n, 60n, 408n]);
    const y = make();
    expect(y.endByWorker('w', 12).ok).toBe(true);
    expect(y.settleWindow(0, 151).ok).toBe(true);
    check(y, [3468n, 1500n, 30n, 1938n]);
  });

  for (const timeout of [false, true]) {
    it('limits deductions to the relevant window and restores ' + (timeout ? 'all on timeout' : 'the award'), () => {
      const x = make();
      expect(x.deduct('t', 0, 1501n, 20).ok).toBe(false);
      expect(x.deduct('t', 0, 1200n, 20).ok).toBe(true);
      expect(x.contest('w', 0, 130).ok).toBe(true);
      expect(x.settleWindow(0, 152).ok).toBe(true);
      expect(x.heldBalance).toBe(300n);
      expect(x.settleWindow(1, 251).ok).toBe(true);
      expect(x.releaseUndisputedHeld().ok).toBe(true);
      expect(x.totalWorkerCredited).toBe(1800n);
      expect(x.close().ok).toBe(false);
      if (timeout) {
        expect(x.claimAfterDisputeTimeout(0, 253).ok).toBe(true);
        check(x, [3468n, 3000n, 60n, 408n]);
      } else {
        expect(x.resolve('a', 0, 100n, 252).ok).toBe(true);
        check(x, [3468n, 1900n, 38n, 1530n]);
      }
    });
  }
});
