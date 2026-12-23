// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { reconcileFees } from './feeReductions.ts';
import { IntroductoryAllowance } from './introductoryAllowance.ts';

const scope = { escrow: 'assignment', asset: 'USDC' as const };
const q = { ...scope, bps: 400, fundedAt: 1, components: new Map([['work', 1000n]]),
  intro: { amount: 15n, expires: 30 }, matching: { amount: 10n, expires: 365 } };
const row = { ...scope, sequence: 0, component: 'work', event: 'pay', amount: 1000n, kind: 'credit' as const };

it('0154 reconciles the entity reservation against each possible whole pay outcome', () => {
  for (let amount = 0n; amount <= 1000n; amount++) {
    const ledger = new IntroductoryAllowance(15n);
    const entry = ledger.reserve({ id: q.escrow, grossFee: 40n, expires: 10, enterprise: false,
      work: { kind: 'OneOff', start: 2 } }, 0);
    ledger.fund(q.escrow, 1);
    const out = reconcileFees({ ...q, intro: { amount: entry.covered, expires: entry.end } }, [{ ...row, amount }], 20);
    const gross = amount / 25n;
    const actual = ledger.settle(q.escrow, gross, 20);
    expect(out.restoreIntro).toBe(ledger.balance(20).available);
    expect(out.collected).toBe(gross > 25n ? gross - 25n : 0n);
    expect(out.collected + out.reserveRefund).toBe(15n);
    expect(out.collected + 10n - out.restoreMatching).toBe(actual.beforeCredits);
    expect(1000n + out.reserve + 30n).toBe(1045n);
  }
});

it('0154 uses credits in order, floors per component and never charges held release twice', () => {
  const terms = { ...q, bps: 200, components: new Map([['work', 1049n], ['held', 499n]]) };
  const events = [{ ...row, amount: 1049n },
    { ...row, sequence: 1, event: 'earn', component: 'held', kind: 'held-earned' as const, amount: 499n },
    { ...row, sequence: 2, event: 'release', component: 'held', kind: 'held-release' as const, amount: 499n }];
  expect(reconcileFees(terms, events, 40).rows).toEqual([
    { gross: 20n, allowance: 15n, credit: 5n, fee: 0n },
    { gross: 9n, allowance: 0n, credit: 5n, fee: 4n },
    { gross: 0n, allowance: 0n, credit: 0n, fee: 0n },
  ]);
});

it('0154 rejects duplicate, out-of-order, excess and cross-scope entries', () => {
  expect(() => reconcileFees(q, [row, { ...row, sequence: 1 }], 5)).toThrow('invalid_history');
  for (const patch of [{ sequence: 1 }, { escrow: 'other' }, { asset: 'BRS' as const }]) {
    expect(() => reconcileFees(q, [{ ...row, ...patch }], 5)).toThrow('invalid_history');
  }
  expect(() => reconcileFees(q, [{ ...row, amount: 1001n }], 5)).toThrow('excess_pay');
  expect(() => reconcileFees(q, [{ ...row, kind: 'held-release' }], 5)).toThrow('unearned_release');
  expect(() => reconcileFees({ ...q, bps: 200 }, [], 5)).toThrow('excess_allocation');
});

it('0154 preserves funded benefits while applying original expiries separately on restoration', () => {
  const history = [{ ...row, amount: 250n }];
  const result = reconcileFees(q, history, 31);
  expect(result).toMatchObject({ collected: 0n, reserveRefund: 15n, restoreIntro: 0n, restoreMatching: 10n });
  expect(reconcileFees(q, history, 31)).toEqual(result);
  expect(reconcileFees(q, history, 30).restoreIntro).toBe(5n);
  expect(reconcileFees(q, history, 366).restoreMatching).toBe(0n);
});
