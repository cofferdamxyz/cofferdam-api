// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { reviewPack, type PackSnapshot } from './packDisputes.ts';

const pack: PackSnapshot = {
  currency: 'BRL', totalMinor: 31900n, confirmed: true, everReserved: false,
  insideVoluntaryWindow: true, now: 10, affected: ['0'], outcome: 'open', priorRelief: [],
  units: Array.from({ length: 15 }, (_, i) => ({
    id: String(i), originalMinor: i < 10 ? 2127n : 2126n,
    benefit: 'unused', funding: 'none', expires: 20,
  })),
};
function first(patch: Partial<PackSnapshot['units'][number]>, update: Partial<PackSnapshot> = {}) {
  return reviewPack({ ...pack, ...update, units: [{ ...pack.units[0]!, ...patch }, ...pack.units.slice(1)] });
}
it('0157 keeps reservation history even after release and requires payment confirmation', () => {
  expect(reviewPack(pack).voluntaryEligible).toBe(false);
  expect(first({}, { outcome: 'upheld-payment' }).voluntaryEligible).toBe(true);
  expect(first({}, { everReserved: true, outcome: 'upheld-payment' }).voluntaryEligible).toBe(false);
  expect(first({}, { insideVoluntaryWindow: false, outcome: 'upheld-payment' }).voluntaryEligible).toBe(false);
  expect(first({}, { confirmed: false }).actions[0]?.action).toBe('await-confirmation');
});
it('0157 targets only implicated unused benefits and reviews time lost across expiry', () => {
  expect(first({ benefit: 'unused-conversion' }).actions).toEqual([{ id: '0', action: 'suspend', remainingMinor: 2127n }]);
  expect(first({}, { outcome: 'upheld-payment' }).actions[0]?.action).toBe('restore');
  expect(first({}, { outcome: 'upheld-payment', now: 21 }).actions[0]?.action).toBe('review-lost-time');
  expect(first({}, { outcome: 'reversed' }).actions[0]?.action).toBe('cancel-unused');
});
it('0157 checks late funding before quote changes, even after reversal', () => {
  for (const funding of ['pending', 'funded', 'completed'] as const) {
    expect(first({ funding, benefit: 'quote' }, { outcome: 'reversed' }).actions[0]?.action)
      .toBe(funding === 'pending' ? 'reconcile-funding' : 'preserve');
  }
  expect(first({ funding: 'unfunded', benefit: 'quote' }, { outcome: 'upheld-payment' }).actions[0]?.action)
    .toBe('fresh-approval');
});
it('0157 preserves exact original pack allocations and avoids duplicate relief', () => {
  const prior = { id: 'provider-reference-0', unit: '0', minor: 127n };
  const result = reviewPack({ ...pack, affected: ['0', '1', '14'], priorRelief: [prior, prior] });
  expect(result.actions.map(u => u.remainingMinor)).toEqual([2000n, 2127n, 2126n]);
  expect(result.actions[0]?.action).toBe('review-partial-unit');
  expect(() => reviewPack({ ...pack, priorRelief: [prior, { ...prior, minor: 1n }] })).toThrow('conflicting_remedy');
  expect(() => reviewPack({ ...pack, priorRelief: [prior, { ...prior, id: 'refund', minor: 2127n }] }))
    .toThrow('duplicate_recovery');
});
