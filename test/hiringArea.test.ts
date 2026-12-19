// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { JOB_AREAS, matchesArea, parseAreaReference, type HiringArea } from '../src/services/work/hiringArea.js';

describe('hiring area references', () => {
  it('checks both opaque parts and binds account, bot, host and expiry', () => {
    const record: HiringArea = {
      owner: { account: '0x123', agentId: null, host: 'live' },
      conversation: crypto.randomUUID(), selection: crypto.randomUUID(), area: JOB_AREAS[0], expiresAt: 10,
    };
    const { owner, selection, conversation } = record;
    expect(parseAreaReference(`v1.${conversation}.${selection}`)).toEqual({ conversation, selection });
    expect(parseAreaReference(`v1.${conversation}.us-tx`)).toBeNull();
    expect(matchesArea(record, owner, selection, 9)).toBe(true);
    expect(matchesArea(record, owner, selection, 10)).toBe(false);
    expect(matchesArea(record, owner, crypto.randomUUID(), 9)).toBe(false);
    expect(matchesArea(record, { ...owner, host: 'typed' }, selection, 9)).toBe(false);
    expect(matchesArea(record, { ...owner, agentId: 'other' }, selection, 9)).toBe(false);
    expect(matchesArea(record, { ...owner, account: '0x456' }, selection, 9)).toBe(false);
  });
});
