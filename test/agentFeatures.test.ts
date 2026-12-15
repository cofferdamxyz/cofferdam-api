// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import { featuresOf } from '../src/routes/agents.js';

describe('featuresOf (decision 0136 build step 8)', () => {
  it('adds nothing while both flags are off or unset', () => {
    expect(featuresOf({})).toEqual({});
    expect(featuresOf({ COMPUTER_USE: 'off', X402_PAYMENTS: 'off' })).toEqual({});
    expect(featuresOf({ COMPUTER_USE: 'On', X402_PAYMENTS: 'true' })).toEqual({});
  });

  it('reports each flag once either is exactly "on"', () => {
    expect(featuresOf({ COMPUTER_USE: 'on' })).toEqual({ features: { computerUse: true, x402: false } });
    expect(featuresOf({ X402_PAYMENTS: 'on' })).toEqual({ features: { computerUse: false, x402: true } });
    expect(featuresOf({ COMPUTER_USE: 'on', X402_PAYMENTS: 'on' })).toEqual({ features: { computerUse: true, x402: true } });
  });
});
