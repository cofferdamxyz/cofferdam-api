// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

// 0160 synthetic monthly examples only. No checkout or billing integration.
function canReserve(active: boolean, capCents: number | null, excess: number, pending: number, requested: number) {
  const blocks = Math.ceil((excess + pending + requested) / 2_000);
  return active && capCents !== null && blocks * 100 <= capCents;
}

describe('0160 provisional AI purchase examples', () => {
  it('accounts for pending excess and rounds only the combined month', () => {
    expect(canReserve(true, 100, 500, 500, 1_000)).toBe(true);
    expect(canReserve(true, 100, 500, 500, 1_001)).toBe(false);
    expect(canReserve(true, 25_000, 499_999, 0, 1)).toBe(true);
    expect(canReserve(true, 25_000, 499_999, 1, 1)).toBe(false);
  });

  it('rejects absent, disabled or exhausted authority', () => {
    expect(canReserve(false, 25_000, 0, 0, 1)).toBe(false);
    expect(canReserve(true, null, 0, 0, 1)).toBe(false);
    expect(canReserve(true, 0, 0, 0, 1)).toBe(false);
  });

  it('counts unique confirmed Team purchases independently of spend', () => {
    const paid = new Map<string, number>();
    const confirm = (order: string, units: number) => {
      if (paid.has(order)) return;
      if ([...paid.values()].reduce((sum, n) => sum + n, units) <= 100_000) paid.set(order, units);
    };
    confirm('first', 50_000);
    confirm('first', 50_000);
    confirm('second', 50_000);
    confirm('third', 10_000);
    expect([...paid.keys()]).toEqual(['first', 'second']);
  });
});
