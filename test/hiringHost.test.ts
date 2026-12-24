// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import type { DraftJobInput } from '@cofferdam/tools/catalogue/draftJob';
import { describe, expect, it, vi } from 'vitest';
import { JOB_AREAS, type HiringArea } from '../src/services/work/hiringArea.js';
import { createHiringHost, installedHiringPlanner, liveHiringHost, typedHiringWords } from '../src/services/work/hiringHost.js';
import { readStart } from '../src/services/work/start.js';
import { jobDraftCard } from '../src/tools/draftJob.js';

const NOW = Date.UTC(2026, 11, 19, 1, 0); // 19:00 on December 18 in Austin.
const question = 'What time should the work start?';
const later = 'What later start works, at least 15 minutes from now?';
const plumber = 'I need a plumber to fix a sink';
const user = (text: string) => ({ role: 'user' as const, text });
const assistant = (text: string) => ({ role: 'assistant' as const, text });
const planner = installedHiringPlanner();
const fakePlanner = { hiringDraftFingerprint: () => 'test', nextHiringStepForDraft: () => 'ask_start' as const };

function area(host: 'typed' | 'live'): HiringArea {
  return { owner: { account: 'account', agentId: null, host }, conversation: 'a', selection: 'b', area: JOB_AREAS[0], expiresAt: NOW + 60_000 };
}

// Fake only the intent read. The card builder, start parser and B1 planner are real.
function draft(input: DraftJobInput) {
  const when = input.description.includes('tomorrow at 9am') ? 'tomorrow at 9am'
    : input.description.includes('right now') ? 'right now' : null;
  const card = jobDraftCard(input, input.description, {
    fields: { task: plumber, when, budgetUsd: null, credential: null, language: null, languageCode: null, recurrence: null },
    scope: 'onsite', scopeP: 1, needs: [], certificate: null, language: null,
    intent: { scope: 'onsite', regions: [input.area.region], queryText: plumber, allOf: [], anyOf: [], mode: 'curated' },
    missing: when ? ['budget'] : ['budget', 'when'],
    start: readStart(when, input.today, 'en'), instantAllowed: true, budget: { amount: null, currency: null }, belowMinimum: false,
  }, true);
  return Promise.resolve(card);
}

describe('hiring conversation assembly', () => {
  it('loads the draft planner from the pinned tools package', () => {
    expect(planner).not.toBeNull();
  });

  it('uses user replies in the current job chain only', () => {
    const messages = [user('Unrelated question'), assistant('Unrelated reply'), user(plumber), assistant(question), user('right now'), assistant(later), user('tomorrow at 9am')];
    expect(typedHiringWords(messages, 'same')).toEqual([plumber, 'right now', 'tomorrow at 9am']);
    expect(typedHiringWords(messages, 'new')).toEqual(['tomorrow at 9am']);
    expect(typedHiringWords(messages, undefined)).toEqual(['tomorrow at 9am']);
    expect(typedHiringWords([user(plumber), assistant('Invented clarification'), user('right now')], 'same')).toEqual(['right now']);
  });

  it('stops on expiry, rotation, excessive input or private identifiers', async () => {
    let time = NOW;
    let current = true;
    const run = vi.fn(draft);
    const host = createHiringHost(area('typed'), fakePlanner, async input => {
      const card = await run(input);
      current = false; // The reference rotated while the draft was running.
      return card;
    }, () => time, () => Promise.resolve(current));
    expect(await host.revise([plumber, 'x'.repeat(1_000)])).toBeNull();
    expect(await host.revise(['123 Main Street'])).toBeNull();
    expect(await host.revise(['0x' + 'ab'.repeat(20)])).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(await host.revise([plumber])).toBeNull();
    expect(run).toHaveBeenCalledOnce();
    time = area('typed').expiresAt;
    current = true;
    expect(await host.revise([plumber])).toBeNull();
    expect(run).toHaveBeenCalledOnce();
  });

  it('discards an in-flight Live revision when interrupted and rejects duplicate reads', async () => {
    const run = vi.fn(draft);
    const live = liveHiringHost(createHiringHost(area('live'), fakePlanner, run, () => NOW, () => Promise.resolve(true)), 'en', 0);
    expect(await live.read()).toBeNull();
    live.hear(plumber);
    const first = live.read();
    expect(await live.read()).toBeNull();
    live.interrupt();
    expect(await first).toBeNull();
    live.hear(plumber);
    expect((await live.read())?.question).toBe(question);
    expect(await live.read()).toBeNull();
  });

  it('keeps the accepted draft when Gemini completes a tool continuation without new input', async () => {
    const run = vi.fn(draft);
    const live = liveHiringHost(createHiringHost(area('live'), fakePlanner, run, () => NOW, () => Promise.resolve(true)), 'en', 0);
    live.hear(plumber);
    expect(await live.read()).toBeTruthy();
    live.complete();
    live.complete();
    live.hear('tomorrow at 9am');
    expect(await live.read()).toBeTruthy();
    expect(run.mock.lastCall?.[0].description).toBe(plumber + '\ntomorrow at 9am');
  });

  it('accepts a transcript arriving after the read request and cancels a partial snapshot', async () => {
    const run = vi.fn(draft);
    const live = liveHiringHost(createHiringHost(area('live'), fakePlanner, run, () => NOW, () => Promise.resolve(true)), 'en');
    const early = live.read();
    live.hear(plumber);
    expect((await early)?.question).toBe(question);
    live.complete();
    live.hear('Tomorrow');
    const partial = live.read();
    live.hear(' at 9am');
    expect(await partial).toBeNull();
  });

  it.runIf(planner !== null)('rebuilds a typed revision with B1 and the issued Austin day', async () => {
    const run = vi.fn(draft);
    const host = createHiringHost(area('typed'), planner!, run, () => NOW, () => Promise.resolve(true));
    expect((await host.revise([plumber]))?.question).toBe(question);
    expect((await host.revise(typedHiringWords([user(plumber), assistant(question), user('right now')], 'same')))?.question).toBe(later);
    const messages = [user(plumber), assistant(question), user('right now'), assistant(later), user('tomorrow at 9am')];
    const revision = await host.revise(typedHiringWords(messages, 'same'));
    expect(revision?.card.settings.start).toMatchObject({ date: '2026-12-19', time: '09:00' });
    expect(run.mock.lastCall?.[0]).toEqual({
      description: [plumber, 'right now', 'tomorrow at 9am'].join('\n'),
      area: { region: 'us-tx' }, today: '2026-12-18', now: '19:00', language: 'en',
    });
  });

  it.runIf(planner !== null)('revises only from captured user words and emits one question per Live utterance with B1', async () => {
    const live = liveHiringHost(createHiringHost(area('live'), planner!, draft, () => NOW, () => Promise.resolve(true)), 'en');
    live.hear('I need a plumber');
    live.hear(' to fix a sink');
    expect((await live.read())?.question).toBe(question);
    expect(await live.read()).toBeNull();
    live.complete();
    live.hear('right now');
    expect((await live.read())?.question).toBe(later);
    live.complete();
    live.hear('tomorrow at 9am');
    const result = await live.read();
    expect(result?.card.settings.start).toMatchObject({ date: '2026-12-19', time: '09:00' });
    expect(result?.question).toMatch(/check for workers/);
    expect(result?.card.next.kind).toBe('not_open');
  });
});
