// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `draft_job`'s time, mirroring the app's Instant rule (`cofferdam-app` `src/lib/work/terms.ts`,
 * `INSTANT_SAME_DAY_ONLY` and `MIN_START_LEAD_MS`; `components/chat/hire/time.ts` `withDayRule` and `timeGaps`): an
 * Instant job starts today, where the job is, and at least 15 minutes ahead.
 */

import { describe, expect, it } from 'vitest';

import type { HirePlan } from '../src/services/work/hire.js';
import { gapsOf, jobDraftCard, JOB_DRAFT_SCHEMA, timeGapsOf, type DraftJobInput } from '../src/tools/draftJob.js';
import { violation } from '../src/tools/schema.js';

const plan = (start: HirePlan['start']): HirePlan =>
  ({
    fields: { task: 'Fix a leaking sink', when: 'today after 2pm', budgetUsd: 120, credential: null, language: null },
    scope: 'onsite',
    scopeP: 0.9,
    needs: [],
    certificate: null,
    language: null,
    intent: {},
    missing: [],
    start,
    instantAllowed: true,
    budget: { amount: 120, currency: 'USDC' },
    belowMinimum: false,
  }) as unknown as HirePlan;

const input = (extra: Partial<DraftJobInput>): DraftJobInput => ({
  description: 'Fix a leaking sink today after 2pm, $120',
  area: { region: 'us-tx', label: 'Austin' },
  today: '2026-12-14',
  settings: { mode: 'instant' },
  ...extra,
});

describe('draft_job time', () => {
  it('keeps Instant for a start today, at least 15 minutes ahead', () => {
    const card = jobDraftCard(input({ now: '13:00' }), 'x', plan({ date: '2026-12-14', time: '14:00' }), false);
    expect(card.settings).toMatchObject({ mode: 'instant', shortlist: 1 });
    expect(card.gaps).toEqual([]);
    expect(violation(JOB_DRAFT_SCHEMA, card)).toBeNull();
  });

  it('reads an Instant start on another day as Curated, and says why', () => {
    const card = jobDraftCard(input({ now: '13:00' }), 'x', plan({ date: '2026-12-15', time: '09:00' }), false);
    expect(card.settings).toMatchObject({ mode: 'curated', shortlist: 5 });
    expect(card.gaps).toEqual(['instant_later_day']);
    expect(violation(JOB_DRAFT_SCHEMA, card)).toBeNull();
  });

  it('leaves a Curated start on another day alone', () => {
    const card = jobDraftCard(input({ settings: { mode: 'curated' } }), 'x', plan({ date: '2026-12-20', time: '09:00' }), false);
    expect(card.settings.mode).toBe('curated');
    expect(card.gaps).toEqual([]);
  });

  it('names a start less than 15 minutes ahead, and one already past', () => {
    expect(timeGapsOf({ mode: 'instant', start: { date: '2026-12-14', time: '13:10', said: null } }, { today: '2026-12-14', now: '13:00' })).toEqual(['start_soon']);
    expect(timeGapsOf({ mode: 'instant', start: { date: '2026-12-14', time: '13:15', said: null } }, { today: '2026-12-14', now: '13:00' })).toEqual([]);
    expect(timeGapsOf({ mode: 'instant', start: { date: null, time: '12:30', said: null } }, { today: '2026-12-14', now: '13:00' })).toEqual(['start_passed']);
    // Across midnight: 23:55 today to 00:05 tomorrow is ten minutes (and another day for Instant).
    expect(timeGapsOf({ mode: 'curated', start: { date: '2026-12-15', time: '00:05', said: null } }, { today: '2026-12-14', now: '23:55' })).toEqual(['start_soon']);
    const card = jobDraftCard(input({ now: '13:00' }), 'x', plan({ date: null, time: '13:05' }), false);
    expect(card.gaps).toEqual(['start_soon']);
    expect(violation(JOB_DRAFT_SCHEMA, card)).toBeNull();
  });

  it('judges nothing without today, and no lead without the time now', () => {
    expect(timeGapsOf({ mode: 'instant', start: { date: '2026-12-15', time: '09:00', said: null } }, {})).toEqual([]);
    expect(timeGapsOf({ mode: 'instant', start: { date: '2026-12-14', time: '00:01', said: null } }, { today: '2026-12-14' })).toEqual([]);
    expect(gapsOf({ amount: 120, mode: 'instant', instantAllowed: true, start: { date: '2026-12-14', time: null, said: 'today' } })).toEqual([]);
  });
});

describe('draft_job coin', () => {
  const priced = (budget: HirePlan['budget']) => ({ ...plan({ date: '2026-12-14', time: '14:00' }), budget }) as HirePlan;
  const draft = (region: string, budget: HirePlan['budget'], settings?: DraftJobInput['settings']) => {
    const card = jobDraftCard({ description: 'x', area: { region }, today: '2026-12-14', ...(settings ? { settings } : {}) }, 'x', priced(budget), false);
    expect(violation(JOB_DRAFT_SCHEMA, card)).toBeNull();
    return card;
  };

  it('takes the area’s coin for a number alone and for no pay', () => {
    const sp = draft('br-sp', { amount: 400, currency: null });
    expect(sp).toMatchObject({ v: 2, read: { budgetUsd: null, missing: [] }, settings: { amount: 400, currency: 'BRS', minimum: 100 }, gaps: [] });
    expect(draft('br', { amount: null, currency: null })).toMatchObject({ v: 2, read: { missing: ['budget'] }, settings: { amount: null, currency: 'BRS' }, gaps: ['amount'] });
    expect(draft('us-tx', { amount: 400, currency: null })).toMatchObject({ v: 1, read: { budgetUsd: 400 }, settings: { amount: 400, currency: 'USDC', minimum: 50 } });
  });

  it('takes the words’ coin in any area, and holds each to its minimum', () => {
    expect(draft('br', { amount: 60, currency: 'USDC' })).toMatchObject({ v: 1, settings: { amount: 60, currency: 'USDC' }, gaps: [] });
    expect(draft('us', { amount: 60, currency: 'BRS' })).toMatchObject({ v: 2, read: { budgetUsd: null }, settings: { amount: 60, currency: 'BRS' }, gaps: ['below_minimum'] });
  });

  it('keeps what the hirer set: an amount with no coin is in the words’ coin, else USDC, and a read pay never changes coin', () => {
    expect(draft('us', { amount: 400, currency: 'BRS' }, { amount: 500 }).settings).toMatchObject({ amount: 500, currency: 'BRS' });
    expect(draft('br', { amount: 400, currency: null }, { amount: 80 }).settings).toMatchObject({ amount: 80, currency: 'USDC' });
    expect(draft('br', { amount: 400, currency: null }, { amount: 300, currency: 'BRS' }).settings).toMatchObject({ amount: 300, currency: 'BRS' });
    expect(draft('br', { amount: 400, currency: 'BRS' }, { currency: 'USDC' }).settings).toMatchObject({ amount: null, currency: 'USDC' });
  });
});
