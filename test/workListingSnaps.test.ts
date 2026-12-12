// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkCallsError } from '../src/services/work/fields.js';
import { publishListing, SNAP_CONCURRENCY, SNAP_DEADLINE_MS, SNAP_START_BUDGET_MS, type ListingDraft, type ListingStore, type PublishDeps } from '../src/services/work/listings.js';
import type * as Registry from '../src/services/work/registry.js';
import type { RegistryDeps, SnapInput, SnapResult } from '../src/services/work/registry.js';
import { EMBEDDINGGEMMA_2_LITERT } from '../src/services/work/registry.js';
import { fakeInference, memoryIndex } from './fixtures/work/fakes.js';

// The registry's snap stands in here: each claim takes its own time, so the snaps finish out of order.
const snapCalls: SnapInput[] = [];
/** The deadline each snap was given (`RegistryDeps.deadline`). */
const snapDeadlines: (number | undefined)[] = [];
let running = 0;
let peak = 0;
let failOn: string | null = null;
/** Runs as each snap ends: the budget test moves its clock here. */
let afterSnap: (() => void) | null = null;
vi.mock('../src/services/work/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Registry>();
  return {
    ...actual,
    snap: async (deps: RegistryDeps, input: SnapInput): Promise<SnapResult> => {
      snapCalls.push(input);
      snapDeadlines.push(deps.deadline);
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 2 + ((input.raw.length * 7) % 9)));
      running--;
      afterSnap?.();
      const call = { op: 'work-adjudicate', model: 'clef', usage: { inputTokens: 1, outputTokens: 1 } } as unknown as SnapResult['candidates'][number];
      if (input.raw === failOn) throw new WorkCallsError(new Error('store down'), [call as never]);
      const slug = input.raw.toLowerCase().replace(/[^a-z]+/g, '-');
      return { decision: 'auto', token: `${input.kind}:${slug}`, labelEn: input.raw, specialization: false, score: 1, probability: null, candidates: [], calls: [call as never] } as unknown as SnapResult;
    },
  };
});

const draft = (skills: string[]): ListingDraft => ({
  pseudonym: 'P',
  profileId: 'main',
  region: 'br',
  scope: 'onsite',
  tier: 0,
  lang: 'pt',
  titles: ['Eletricista'],
  skills,
  certificates: [],
  languages: [],
});

const deps = (): PublishDeps => {
  const records = new Map<string, unknown>();
  const listings: ListingStore = {
    put: async (r) => {
      records.set(r.listingId, r);
      return true;
    },
    get: async () => new Map(),
    profilesOf: async () => [],
    delete: async () => undefined,
    setPersonhood: async () => [],
    setPush: async () => 0,
  };
  const inference = fakeInference({});
  // The store answers no ISCO-08 group for the occupation; the snaps never reach it (`snap` is the fake above).
  const store = { tokens: async () => new Map() } as unknown as RegistryDeps['store'];
  return { inference, registry: { inference, store, index: memoryIndex() }, listings, index: memoryIndex() };
};

const SKILLS = ['Solda TIG', 'Leitura de desenho', 'Painéis elétricos', 'NR-10 prática', 'Montagem industrial', 'Manutenção preventiva', 'Comandos elétricos', 'Instrumentação'];

afterEach(() => {
  snapCalls.length = 0;
  snapDeadlines.length = 0;
  running = 0;
  peak = 0;
  failOn = null;
  afterSnap = null;
});

describe("a listing's claims snap a few at a time", () => {
  it('runs at most SNAP_CONCURRENCY snaps at once and keeps every claim, whatever order they finish in', async () => {
    const out = await publishListing(deps(), draft(SKILLS), { listing: Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)) });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(SNAP_CONCURRENCY);
    expect(snapCalls.map((c) => c.raw)).toEqual(['Eletricista', ...SKILLS]);
    expect(out.ok && out.tokens).toEqual(expect.arrayContaining(['pos:eletricista', 'skill:solda-tig', 'skill:instrumenta-o']));
    // The claims' query vectors in one call, then every snap's call, one each, all metered, and none was left.
    expect(out.calls.filter((c) => c.op === 'work-embed')).toHaveLength(1);
    expect(out.calls).toHaveLength(1 + 1 + SKILLS.length);
    expect(out.ok && out.unsnapped).toBe(0);
  });

  it('starts no snap after the budget, publishes with what it read, titles first, and counts the claims left', async () => {
    let clock = 0;
    afterSnap = () => {
      clock = SNAP_START_BUDGET_MS + 1_000;
    };
    const out = await publishListing({ ...deps(), now: () => clock }, draft(SKILLS), { listing: Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)) });
    // The first wave started before the budget ran out; nothing started after.
    expect(snapCalls).toHaveLength(SNAP_CONCURRENCY);
    expect(snapCalls[0]!.raw).toBe('Eletricista');
    expect(out.ok && out.unsnapped).toBe(1 + SKILLS.length - SNAP_CONCURRENCY);
    expect(out.ok && out.tokens).toContain('pos:eletricista');
  });

  it('meters the listing text’s call, made before the snaps, when a store read after them throws', async () => {
    const cloud = (input: Record<string, unknown>) => ({ data: (input.input as string[]).map((_, index) => ({ index, embedding: Array.from({ length: 768 }, (_, j) => (j === index ? 1 : 0)) })) });
    const inference = fakeInference({ 'work-embed-cloud': cloud }, [], { 'work-embed': EMBEDDINGGEMMA_2_LITERT });
    const store = {
      tokens: async () => {
        throw new Error('D1 down');
      },
    } as unknown as RegistryDeps['store'];
    const base = deps();
    const err = await publishListing({ ...base, inference, registry: { ...base.registry, inference, store } }, draft(SKILLS)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkCallsError);
    // The claims' queries and the listing text, each one call to the stand-in, then every snap's.
    expect((err as WorkCallsError).calls.filter((c) => c.op === 'work-embed-cloud')).toHaveLength(2);
    expect((err as WorkCallsError).calls).toHaveLength(2 + 1 + SKILLS.length);
  });

  it('gives every snap one deadline, SNAP_DEADLINE_MS after the publish began, and keeps a caller’s sooner one', async () => {
    const t0 = 1_000_000;
    await publishListing({ ...deps(), now: () => t0 }, draft(SKILLS), { listing: Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)) });
    expect(snapDeadlines).toHaveLength(1 + SKILLS.length);
    expect(new Set(snapDeadlines)).toEqual(new Set([t0 + SNAP_DEADLINE_MS]));
    snapDeadlines.length = 0;
    const base = deps();
    await publishListing({ ...base, now: () => t0, registry: { ...base.registry, deadline: t0 + 5_000 } }, draft(SKILLS), { listing: Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)) });
    expect(new Set(snapDeadlines)).toEqual(new Set([t0 + 5_000]));
  });

  it('starts no new snap after a failure, and throws it with the calls made', async () => {
    failOn = 'Leitura de desenho';
    const err = await publishListing(deps(), draft(SKILLS), { listing: Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkCallsError);
    // The batched query call, the failed claim's call and those of the snaps that finished are all carried; claims
    // after the failure never started.
    expect(snapCalls.length).toBeLessThan(1 + SKILLS.length);
    expect((err as WorkCallsError).calls.length).toBe(1 + snapCalls.length);
  });
});
