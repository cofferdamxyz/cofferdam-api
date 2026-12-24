// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env.js';
import { JOB_AREAS, type HiringArea } from '../src/services/work/hiringArea.js';
import { installedHiringPlanner, issuedHiringHost, liveHiringHost } from '../src/services/work/hiringHost.js';
import { estimateFromGuide, hiringResearchProvider } from '../src/services/work/hiringResearch.js';
import type { HirePlan } from '../src/services/work/hire.js';
import { publishListing } from '../src/services/work/listings.js';
import { workPseudonym } from '../src/services/work/pseudonym.js';
import { jobDraftCard } from '../src/tools/draftJob.js';
import { chatSession, newRunBudget } from '../src/tools/sessions.js';
import type { ToolDeps } from '../src/tools/types.js';
import { memoryUsageStore } from './fixtures/work/fakes.js';
import { clefSays, intentAnswer, workWorld } from './fixtures/work/world.js';

const now = () => Date.UTC(2026, 11, 19, 1);
const root = '0x' + 'ab'.repeat(20);
const key = 'unit test only pseudonym key for B2';
const text = 'I need a plumber for a leaking kitchen sink tomorrow at 9am';
const row = { region: 'us-tx', scope: 'onsite', occupation: 'pos:plumber', lowUsd: 80, highUsd: 120, source: 'synthetic guide', expiresAt: now() + 60_000 };
const plan: HirePlan = {
  scope: 'onsite', scopeP: 1,
  fields: { task: 'Fix a leaking kitchen sink', when: 'tomorrow at 9am', budgetUsd: null, credential: null, language: null, languageCode: null, recurrence: null },
  missing: ['budget'], needs: [{ token: 'pos:plumber', label: 'plumber', p: 1 }],
  certificate: null, language: null, start: { date: '2026-12-19', time: '09:00' }, instantAllowed: true, budget: { amount: null, currency: null }, belowMinimum: false,
  intent: { scope: 'onsite', regions: ['us-tx'], queryText: text, allOf: [], anyOf: ['pos:plumber'], mode: 'curated' },
};
const card = jobDraftCard({ description: text, area: { region: 'us-tx' } }, text, plan, true);

async function world(host: 'typed' | 'live' = 'typed', fit = true) {
  const w = await workWorld({
    'work-intent': intentAnswer({ task: 'leaking kitchen sink', budget: null, when: 'tomorrow at 9am' }),
    'work-classify': clefSays(/plumber|leak/),
    'work-decide': { answers: fit ? { fit: { choice: 'fit', probabilities: { fit: 0.99, other: 0.01 } } } : {} },
  });
  const area: HiringArea = {
    owner: { account: root, host, agentId: null }, area: JOB_AREAS[0],
    conversation: 'conversation', selection: 'selection', expiresAt: now() + 60_000,
  };
  const env = {
    ENVIRONMENT: 'development', AI_GATEWAY_ID: 'cofferdam-strict', WORK_PSEUDONYM_KEY: key,
    HIRING_PRICE_GUIDE: JSON.stringify([row]),
    HIRING_AREA_DO: { idFromName: () => 'id', get: () => ({ read: () => Promise.resolve(area) }) },
  } as unknown as Env;
  const { store, recorded } = memoryUsageStore();
  const pending: Promise<unknown>[] = [];
  const deps: ToolDeps = {
    now, inference: () => w.inference, stores: () => w.stores, usageStore: () => store,
    ledger: () => null, log: () => {}, waitUntil: p => { pending.push(p); },
  };
  const session = chatSession({ personId: 'hiring', now: now(), owner: { root, zone: null, locale: null }, budget: newRunBudget() });
  const publish = async (pseudonym: string) => {
    const result = await publishListing({
      inference: w.inference, registry: { inference: w.inference, store: w.registry, index: w.tokenIndex },
      listings: w.listings, index: w.listingIndex,
    }, { pseudonym, profileId: 'main', region: 'us', scope: 'onsite', tier: 1, lang: 'en', titles: ['plumber'], skills: [], certificates: [], languages: ['en'] });
    expect(result.ok).toBe(true);
  };
  return { w, env, deps, session, publish, area, recorded, pending };
}

describe('authenticated hiring research', () => {
  it('uses the Work index, excludes the hirer, and returns only aggregate evidence and a guide range', async () => {
    const { env, deps, session, publish, pending, recorded } = await world();
    await publish(await workPseudonym(key, root));
    expect(await hiringResearchProvider(env, deps, session)(card, plan)).toEqual({ matches: 'none' });
    await publish('somebody-else');
    const next = { ...session, budget: newRunBudget() };
    expect(await hiringResearchProvider(env, deps, next)(card, plan)).toEqual({ matches: 'some', estimate: 'grounded', range: { lowUsd: 80, highUsd: 120 } });
    await Promise.all(pending);
    expect(recorded.map(x => x.account.toLowerCase())).toEqual(expect.arrayContaining([root, 'global']));
  });

  it('returns unavailable when authentication or the search fails and withholds an estimate without guide data', async () => {
    const { env, deps, session, publish } = await world();
    await publish('somebody-else');
    const read = (over: Partial<Env> = {}) => hiringResearchProvider({ ...env, ...over }, deps, { ...session, budget: newRunBudget() });
    expect(await hiringResearchProvider(env, deps, { ...session, owner: undefined })(card, plan)).toEqual({ matches: 'unavailable' });
    expect(await read({ WORK_PSEUDONYM_KEY: undefined })(card, plan)).toEqual({ matches: 'unavailable' });
    expect(await read({ HIRING_PRICE_GUIDE: undefined })(card, plan)).toEqual({ matches: 'some', estimate: 'unavailable' });
    expect(await read({ WORK_RL: { limit: () => Promise.resolve({ success: false }) } })(card, plan)).toEqual({ matches: 'unavailable' });
    const failed = await world('typed', false);
    await failed.publish('somebody-else');
    expect(await hiringResearchProvider(failed.env, failed.deps, failed.session)(card, plan)).toEqual({ matches: 'unavailable' });
  });

  it('holds unsupported, ambiguous, expired and malformed guide rows', () => {
    const lookup = (rows: unknown[]) => estimateFromGuide(JSON.stringify(rows), card, plan, now());
    expect(lookup([row])).toEqual({ lowUsd: 80, highUsd: 120 });
    for (const change of [{ region: 'us-ny' }, { occupation: 'pos:electrician' }, { scope: 'remote' }, { expiresAt: now() }, { highUsd: 20 }, { source: '' }]) {
      expect(lookup([{ ...row, ...change }])).toBeNull();
    }
    expect(lookup([row, row])).toBeNull();
    expect(estimateFromGuide('invalid', card, plan, now())).toBeNull();
  });

  it.runIf(installedHiringPlanner() !== null)('discards a search and its estimate when the issued reference rotates during recall', async () => {
    const { w, env, deps, publish, area } = await world();
    await publish('somebody-else');
    let active = true;
    const changed = {
      ...deps,
      stores: () => ({
        ...w.stores,
        listingIndex: {
          ...w.listingIndex,
          async query(...args: Parameters<typeof w.listingIndex.query>) {
            const result = await w.listingIndex.query(...args);
            active = false;
            return result;
          },
        },
      }),
    };
    const simulated = {
      ...env, HIRING_AREA_DO: { idFromName: () => 'id', get: () => ({ read: () => Promise.resolve(active ? area : null) }) },
    } as unknown as Env;
    expect(await issuedHiringHost(simulated, area, root, changed, now)?.revise([text])).toBeNull();
    expect(active).toBe(false);
  });

  it.runIf(installedHiringPlanner() !== null).each(['typed', 'live'] as const)('feeds read-only evidence to local B1 in %s', async transport => {
    const { env, deps, publish, area } = await world(transport);
    await publish('somebody-else');
    const host = issuedHiringHost(env, area, root, deps, now)!;
    const live = transport === 'live' ? liveHiringHost(host, 'en', 0) : null;
    live?.hear(text);
    const turn = live ? await live.read() : await host.revise([text]);
    expect(turn?.question).toContain('Availability for this job is unconfirmed');
    expect(turn?.question).toContain('USD 80 to USD 120');
    expect(turn?.question).toContain('Would you like to review the non-binding estimate?');
    expect(turn?.card.settings).toMatchObject({ amount: null, fee: null });
    expect(turn?.card.next.kind).toBe('not_open');
    expect(JSON.stringify(turn)).not.toContain('somebody-else');
  });
});
