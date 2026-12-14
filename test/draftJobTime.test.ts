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
