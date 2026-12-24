// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

// Synthetic decision 0161 examples, no live campaign configuration.
// One credit costs one ten-thousandth of a dollar in this provisional model.
function fits(pair: number, categoryLeft: number, monthlyLeft: number, outstandingLeft?: number) {
  return outstandingLeft !== undefined && pair * 2 <= Math.min(categoryLeft, monthlyLeft, outstandingLeft);
}

describe('campaign cost reservations', () => {
  it('reserves both sides and requires a configured outstanding ceiling', () => {
    expect(fits(1_000, 500_000, 2_000_000)).toBe(false);
    expect(fits(1_000, 500_000, 2_000_000, 1_999)).toBe(false);
    expect(fits(1_000, 500_000, 2_000_000, 2_000)).toBe(true);
  });
  it('enforces both the Team referral allocation and shared issuance budget', () => {
    expect(fits(5_000, 9_999, 10_000, 20_000)).toBe(false);
    expect(fits(5_000, 10_000, 9_999, 20_000)).toBe(false);
    expect(fits(5_000, 10_000, 10_000, 20_000)).toBe(true);
  });
});
