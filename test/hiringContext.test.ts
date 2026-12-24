// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import type { DraftJobInput } from '@cofferdam/tools/catalogue/draftJob';
import { describe, expect, it, vi } from 'vitest';
import { hiringConversation, hiringReader } from '../src/services/work/hiringContext.js';
import { jobDraftCard } from '../src/tools/draftJob.js';

const owner = { host: 'typed', account: 'one', agentId: null } as const;
const planner = { hiringDraftFingerprint: () => 'draft', nextHiringStepForDraft: () => 'ask_start' as const };
const area = { region: 'us-tx', zone: 'America/Chicago' };
const midnight = Date.UTC(2026, 11, 19, 6);
const words = 'I need a plumber';
function draft(input: DraftJobInput) {
  return Promise.resolve(jobDraftCard(input, input.description, {
    fields: { task: 'Fix sink', when: null, budgetUsd: null, credential: null, language: null, languageCode: null, recurrence: null },
    scope: 'onsite', scopeP: 1, needs: [], certificate: null, language: null,
    intent: { scope: 'onsite', regions: [input.area.region], queryText: words, allOf: [], anyOf: [], mode: 'curated' },
    missing: ['budget', 'when'], start: null, instantAllowed: true, budget: { amount: null, currency: null }, belowMinimum: false,
  }, true));
}

describe('selected job area and conversation', () => {
  it.each(['typed', 'live'] as const)('binds the current %s selection and samples the job clock on each revision', async host => {
    let time = midnight - 1;
    const caller = { ...owner, host };
    const thread = hiringConversation(caller, planner, () => time);
    const binding = thread.select(area, midnight + 60_000)!;
    const ref = 'v1.' + thread.conversation + '.' + binding.reference.selection;
    const reader = hiringReader(() => binding, ref, caller)!;
    const run = vi.fn(draft);
    expect(await binding.revise(words, run)).toBe(true);
    expect(run).toHaveBeenLastCalledWith({ description: words, area: { region: 'us-tx' }, today: '2026-12-18', now: '23:59' });
    expect(reader.take(host)?.question).toMatch(/What time/);
    time = midnight;
    await binding.revise(words, run);
    expect(run).toHaveBeenLastCalledWith({ description: words, area: { region: 'us-tx' }, today: '2026-12-19', now: '00:00' });
    time += 60_000;
    expect(reader.take(host)).toBeNull();
    expect(hiringReader(() => binding, ref, caller)).toBeUndefined();
    expect(await binding.revise(words, run)).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not share a selection between accounts, bots, hosts or threads', () => {
    const a = hiringConversation(owner, planner, () => midnight);
    const b = hiringConversation(owner, planner, () => midnight);
    const binding = a.select(area, midnight + 60_000)!;
    const ref = 'v1.' + a.conversation + '.' + binding.reference.selection;
    for (const mismatch of [{ account: 'two' }, { host: 'live' as const }, { agentId: 'a'.repeat(20) }]) {
      expect(hiringReader(() => binding, ref, { ...owner, ...mismatch })).toBeUndefined();
    }
    expect(hiringReader(() => binding, ref.replace(a.conversation, b.conversation), owner)).toBeUndefined();
    expect(hiringReader(() => binding, ref.replace(binding.reference.selection, b.conversation), owner)).toBeUndefined();
    expect(hiringReader(() => { throw new Error('lookup unavailable'); }, ref, owner)).toBeUndefined();
    const lookup = vi.fn(() => binding);
    for (const invalid of [undefined, 'us-tx', ref + ', ' + ref, ref.replace('v1', 'v2'), 'v1.' + 'x'.repeat(73)]) {
      expect(hiringReader(lookup, invalid, owner)).toBeUndefined();
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('invalidates old writers, pending reads and delayed results on replacement or clear', async () => {
    const thread = hiringConversation(owner, planner, () => midnight);
    const expiry = midnight + 60_000;
    const first = thread.select(area, expiry)!;
    const reader = first.readerFor(owner, first.reference.selection)!;
    await first.revise(words, draft);
    const second = thread.select(area, expiry)!;
    expect(reader.take('typed')).toBeNull();
    expect(await first.revise(words, draft)).toBe(false);
    const pending = second.revise(words, draft);
    thread.clear();
    expect(await pending).toBe(false);
    expect(second.readerFor(owner, second.reference.selection)).toBeUndefined();
  });

  it('has no fallback for an invalid or missing area, zone or expiry', () => {
    const thread = hiringConversation(owner, planner, () => midnight);
    for (const invalid of [null, { ...area, zone: 'Mars/Olympus' }, { ...area, zone: '' }, { ...area, region: 'pt_BR' }]) {
      expect(thread.select(invalid, midnight + 60_000)).toBeNull();
    }
    expect(thread.select(area, midnight)).toBeNull();
    expect(thread.select(area, Infinity)).toBeNull();
  });
});
