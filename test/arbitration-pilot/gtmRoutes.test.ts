// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { SYNTHETIC_MARKET_POLICIES } from './marketQuote.ts';

// Decision 0163. Test fixture only. No route has production clearance.
const targets = {
  'US-US': ['first', 'first', 'first'],
  'US-BR': ['first', 'first', 'first'],
  'US-MX': ['first', 'first', 'first'],
  'BR-US': ['deferred', 'deferred', 'deferred'],
  'BR-BR': ['first', 'pilot', 'pilot'],
  'BR-MX': ['deferred', 'deferred', 'deferred'],
  'MX-US': ['deferred', 'deferred', 'deferred'],
  'MX-BR': ['deferred', 'deferred', 'deferred'],
  'MX-MX': ['first', 'pilot', 'pilot'],
} as const;

describe('0163 planning examples', () => {
  it('separates matching, direct escrow and matched escrow targets', () => {
    const routes = Object.values(targets);
    expect([0, 1, 2].map(i => routes.filter(r => r[i] === 'first').length)).toEqual([5, 3, 3]);
    expect([1, 2].map(i => routes.filter(r => r[i] === 'pilot').length)).toEqual([2, 2]);
    expect(routes.filter(r => r.every(x => x === 'deferred'))).toHaveLength(4);
  });

  it.each([
    ['US', 'USDC', 50n, 300n],
    ['BR', 'BRS', 100n, 600n],
    ['MX', 'USDC', 30n, 180n],
  ] as const)('checks the domestic %s quote fixture without enabling a route', (market, token, min, line) => {
    const p = SYNTHETIC_MARKET_POLICIES[market];
    expect(p.token).toBe(token);
    expect(p.marketMinimumBaseUnits).toBe(min * 1_000_000n);
    expect(p.marketMinimumBaseUnits * p.disputeThresholdMultiplier).toBe(line * 1_000_000n);
    expect([p.protocolFeeBps, p.disputeDepositBps]).toEqual([400, 300]);
  });
});
