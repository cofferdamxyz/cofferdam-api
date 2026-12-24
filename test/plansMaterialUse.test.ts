// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

// Decision 0158. Synthetic review signals only. Each grant identifies a
// purchase and month, or just the incremental entitlement of an upgrade.
type Use = {
  id: string;
  grant: string;
  kind: 'hosted' | 'local' | 'pack' | 'unlock' | 'bulk' | 'essential' | 'free' | 'setup';
  units: number;
  status: 'success' | 'failed' | 'reversed';
};

function signals(grant: string, allowance: number, events: Use[]) {
  const scoped = events.filter(e => e.grant === grant);
  const reversed = new Set(scoped.filter(e => e.status === 'reversed').map(e => e.id));
  const paid = new Map<string, Use>();
  for (const e of scoped) {
    if (e.status === 'success' && !reversed.has(e.id)) paid.set(e.id, e);
  }
  const uses = [...paid.values()];
  const units = uses.reduce((sum, e) => sum + (e.kind === 'hosted' ? e.units : 0), 0);
  return {
    units,
    aiSignal: allowance > 0 ? units * 100 >= allowance * 5 : null,
    independent: uses.some(e => e.kind === 'unlock' || e.kind === 'bulk'),
  };
}

describe('voluntary Plans review examples', () => {
  const use: Use = { id: 'a', grant: 'upgrade-June', kind: 'hosted', units: 50, status: 'success' };
  it('uses the incremental monthly grant once, including paid automation', () => {
    expect(signals(use.grant, 1000, [use, use, { ...use, id: 'b', grant: 'base-June' },
      { ...use, id: 'c', grant: 'upgrade-July' }])).toEqual({ units: 50, aiSignal: true, independent: false });
    expect(signals(use.grant, 1001, [use]).aiSignal).toBe(false);
    expect(signals(use.grant, 0, [use]).aiSignal).toBeNull();
  });
  it('excludes failures and reversals even with unordered delivery', () => {
    expect(signals(use.grant, 1000, [{ ...use, status: 'reversed' }, use,
      { ...use, id: 'b', status: 'failed' }]).units).toBe(0);
  });
  it('separates subscription signals from excluded activity', () => {
    for (const kind of ['local', 'pack', 'essential', 'free', 'setup', 'unlock', 'bulk'] as const) {
      expect(signals(use.grant, 1000, [{ ...use, kind }])).toEqual({
        units: 0, aiSignal: false, independent: kind === 'unlock' || kind === 'bulk',
      });
    }
  });
});
