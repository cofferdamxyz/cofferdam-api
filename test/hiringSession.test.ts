// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import * as catalogue from '@cofferdam/tools/catalogue/draftJob';
import { describe, expect, it, vi } from 'vitest';
import { liveHiringQuestion, hiringRead } from '../src/services/live/hiring.js';
import { liveSetup, toolResponseMessage } from '../src/services/live/session.js';
import { hiringSession, type HiringPlanner } from '../src/services/work/hiringSession.js';
import { readStart } from '../src/services/work/start.js';
import { jobDraftCard } from '../src/tools/draftJob.js';

const local = { region: 'us-tx', today: '2026-12-19', now: '13:00' };
const words = 'I need a plumber to fix a sink';
function draft(when: string | null, signedIn = true) {
  return (input: catalogue.DraftJobInput) => Promise.resolve(jobDraftCard(input, input.description, {
    fields: { task: 'Fix a sink', when, budgetUsd: null, credential: null, language: null, languageCode: null, recurrence: null },
    scope: 'onsite', scopeP: 1, needs: [], certificate: null, language: null,
    intent: { scope: 'onsite', regions: [input.area.region], queryText: words, allOf: [], anyOf: [], mode: 'curated' },
    missing: when ? ['budget'] : ['budget', 'when'],
    start: readStart(when, input.today, 'en'), instantAllowed: true, budget: { amount: null, currency: null }, belowMinimum: false,
  }, signedIn));
}

const spyPlanner = (): HiringPlanner => ({
  hiringDraftFingerprint: () => 'same',
  nextHiringStepForDraft: vi.fn<HiringPlanner['nextHiringStepForDraft']>(() => 'research'),
});

describe('plane hiring session', () => {
  it('requires the host area and refuses a card from another area', async () => {
    const session = hiringSession('typed', spyPlanner());
    const run = vi.fn(draft(null));
    expect(await session.revise('plumber in us-tx', null, run)).toBe(false);
    expect(await session.revise(words, { ...local, region: 'en_US' }, run)).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(await session.revise(words, { ...local, region: 'br-sp' }, input => run({ ...input, area: { region: 'us-tx' } }))).toBe(false);
    expect(session.reader.take('typed')).toBeNull();
  });

  it('discards an older draft finishing after a newer turn, even when the newer area is absent', async () => {
    const s = hiringSession('typed', spyPlanner());
    const old = s.revise(words, local, draft('tomorrow at 9am'));
    expect(await s.revise(words, null, draft(null))).toBe(false);
    expect(await old).toBe(false);
    expect(s.reader.take('typed')).toBeNull();
  });

  it('binds retries to their own request and projects only confirmed states', async () => {
    const planner = spyPlanner();
    const s = hiringSession('typed', planner);
    await s.revise(words, local, draft('tomorrow at 9am'));
    const first = s.research((_, scope) => Promise.resolve({ scope, value: { matches: 'none' } }));
    const latest = s.research((_, scope) => Promise.resolve({ scope, value: { matches: 'some', estimate: 'grounded', quote: 100 } }));
    expect(await first).toBe(false);
    expect(await latest).toBe(true);
    s.reader.take('typed');
    expect(planner.nextHiringStepForDraft).toHaveBeenLastCalledWith(expect.anything(), {
      fingerprint: 'same', value: { matches: 'some', estimate: 'grounded' },
    });
  });

  it('isolates transports, delivers one question and ignores model-supplied evidence', async () => {
    const session = hiringSession('live', spyPlanner());
    expect(await session.revise(words, local, draft(null))).toBe(true);
    expect(session.reader.take('typed')).toBeNull();
    expect(liveHiringQuestion(session.reader, { matches: 'none' })).toBe('Unavailable.');
    const setup = liveSetup({ voice: 'Achird', brief: null, tools: [hiringRead], browse: false });
    expect(setup).toContain(hiringRead.name);
    expect(setup).not.toMatch(/draft_job|post_job/);
    const output = liveHiringQuestion(session.reader, {});
    expect(toolResponseMessage([{ name: hiringRead.name, id: 'a', output }]).match(/\?/g)).toHaveLength(1);
    expect(liveHiringQuestion(session.reader, {})).toBe('No pending question.');
  });

  it('rejects late evidence after an identical revision and across identical conversations', async () => {
    const planner = spyPlanner();
    const a = hiringSession('typed', planner);
    const b = hiringSession('typed', planner);
    const run = draft('tomorrow at 9am');
    await a.revise(words, local, run);
    await b.revise(words, local, run);
    const late = a.research(async (_, scope) => {
      expect(await b.research(() => Promise.resolve({ scope, value: { matches: 'none' } }))).toBe(false);
      await a.revise(words, local, run);
      return { scope, value: { matches: 'none' } };
    });
    expect(await late).toBe(false);
    expect(a.reader.take('typed')).toBeTruthy();
    expect(planner.nextHiringStepForDraft).toHaveBeenLastCalledWith(expect.anything(), undefined);
  });
});

// This suite runs with the B1 package installed. The current production pin predates it.
describe.runIf('nextHiringStepForDraft' in catalogue)('B1 planner integration', () => {
  const planner = catalogue as unknown as HiringPlanner;
  it.each(['typed', 'live'] as const)('guides the plumber in %s', async host => {
    const s = hiringSession(host, planner);
    const question = () => s.reader.take(host)?.question;
    await s.revise(words, local, draft(null));
    expect(question()).toMatch(/What time/);
    await s.revise(words, local, draft('right now'));
    expect(question()).toMatch(/15 minutes/);
    await s.revise(words, local, draft('today at 1:14pm'));
    expect(question()).toMatch(/15 minutes/);
    await s.revise(words, local, draft('today at 1:15pm'));
    expect(question()).toMatch(/check for workers/);
    const tomorrow = draft('tomorrow at 9am');
    await s.revise(words, local, tomorrow);
    expect(s.reader.take(host)?.card.settings.start).toMatchObject({ date: '2026-12-20', time: '09:00' });
    await s.research((_, scope) => Promise.resolve({ scope, value: { matches: 'none' } }));
    expect(question()).toMatch(/continue/);
    await s.research(() => Promise.reject(new Error('offline')));
    expect(question()).toMatch(/retry/);
    await s.research((_, scope) => Promise.resolve({ scope, value: { matches: 'some', estimate: 'grounded' } }));
    const review = s.reader.take(host);
    expect(review?.question).toMatch(/review the non-binding estimate/);
    expect(review?.card.settings.fee).toBeNull();
    expect(review?.card.next.kind).toBe('not_open');
    await s.revise('Another plumber', local, tomorrow);
    expect(question()).toMatch(/check for workers/);
    await s.revise(words, local, draft('tomorrow at 9am', false));
    expect(await s.research(() => Promise.reject(new Error()))).toBe(false);
    expect(question()).toMatch(/sign in/);
  });
});
