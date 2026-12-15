// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import { addCard } from '../src/services/agents/run.js';

describe('a run’s web sources', () => {
  it('join one web_sources card, so the run card’s card limit never drops a citable source', () => {
    const cards: Record<string, unknown>[] = [];
    addCard(cards, { card: 'schedule', v: 1 });
    addCard(cards, { card: 'web_sources', v: 1, sources: [{ host: 'a.com', title: 'A' }] });
    addCard(cards, { card: 'web_sources', v: 1, sources: [{ host: 'b.com', title: null }, { host: 'a.com', title: 'A' }] });
    expect(cards).toEqual([
      { card: 'schedule', v: 1 },
      { card: 'web_sources', v: 1, sources: [{ host: 'a.com', title: 'A' }, { host: 'b.com', title: null }] },
    ]);
  });
});
