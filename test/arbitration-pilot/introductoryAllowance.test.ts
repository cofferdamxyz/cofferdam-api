// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { IntroductoryAllowance } from './introductoryAllowance.ts';

const duration = 30 * 24 * 3600_000;
const ledger = () => new IntroductoryAllowance(10_000n); // provisional example in USD cents
const q = (id: string, grossFee = 9000n, start = 20) => ({
  id, grossFee, enterprise: false, expires: start + 10, work: { kind: 'OneOff' as const, start },
});

it('isolates previews, protects competing allocations and releases only confirmed unused amounts', () => {
  const a = ledger();
  expect(a.preview(q('a'), 0).covered).toBe(9000n);
  expect(a.balance(0)).toEqual({ available: 10000n, end: undefined });
  a.reserve(q('a'), 1);
  expect(a.reserve(q('b', 4000n), 1)).toMatchObject({ covered: 1000n, due: 3000n });
  expect(() => a.reserve(q('b'), 1)).toThrow();
  a.fund('b', 2);
  a.fund('a', 3);
  expect(() => a.release('b', 4, 'failed')).toThrow();
  expect(a.settle('a', 6000n, 5).covered).toBe(6000n);
  expect(a.balance(5)).toEqual({ available: 3000n, end: duration + 2 });
  expect(() => a.settle('a', 0n, 6)).toThrow();
  expect(a.settle('b', 4000n, duration + 3).beforeCredits).toBe(3000n);
  expect(a.balance(duration + 3).available).toBe(0n);
});

it('releases failed and expired quotes without starting the clock', () => {
  const a = ledger();
  a.reserve(q('a'), 0);
  a.release('a', 1, 'failed');
  a.reserve(q('b'), 2);
  expect(() => a.release('b', 30, 'expired')).toThrow();
  expect(() => a.fund('b', 31)).toThrow();
  a.release('b', 31, 'expired');
  expect(a.balance(31)).toEqual({ end: undefined, available: 10000n });
});

it('checks scheduled start, final recurring instant and explicit enterprise coverage', () => {
  const a = ledger();
  a.reserve({ ...q('a'), work: { kind: 'Recurring', start: 1, end: duration } }, 0);
  a.fund('a', 0);
  expect(a.preview(q('b', 1000n, duration), 1).covered).toBe(1000n);
  expect(a.preview(q('c', 1000n, duration + 1), 1).covered).toBe(0n);
  expect(a.preview({ ...q('d'), work: { kind: 'Recurring', start: 5, end: duration + 1 } }, 1).covered).toBe(0n);
  expect(a.preview({ ...q('e'), enterprise: true }, 1).covered).toBe(0n);
  expect(a.preview({ ...q('e'), enterprise: true, writtenWaiver: true }, 1).covered).toBe(1000n);
});

it('preserves funded benefits after expiry but reprices new additions only with a fresh quote', () => {
  const a = ledger();
  a.reserve(q('a'), 0);
  a.fund('a', 0);
  const extra = { ...q('extra', 500n, duration), work: { kind: 'Addition' as const, parent: 'a' } };
  expect(a.reserve(extra, duration).covered).toBe(500n);
  expect(() => a.fund('extra', duration + 1)).toThrow();
  expect(a.preview({ ...extra, id: 'new' }, duration + 1).due).toBe(500n);
  expect(a.settle('a', 500n, duration + 2).covered).toBe(500n);
  expect(a.balance(duration + 2).available).toBe(0n);
});
