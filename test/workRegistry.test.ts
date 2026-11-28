// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import {
  D1RegistryStore,
  DEFAULT_TAU,
  DEFAULT_TAU_BY_MODEL,
  EMBED_DIMS_BY_MODEL,
  EMBED_PROMPTS_BY_MODEL,
  embedTexts,
  labelIdOf,
  labelLangs,
  labelNorm,
  parseTau,
  pivotRequest,
  readPivot,
  reasoningPivot,
  requestFallback,
  snap,
  tauFor,
  tokenOf,
  tokenSlug,
  validPivot,
  vectorizeIndex,
  type Candidate,
  type LabelKind,
  type RegistryDeps,
  type RegistryLabel,
  type SnapInput,
  type TokenKind,
} from '../src/services/work/registry.js';
import { adjudicationQuestions } from '../src/services/work/clef.js';
import type { InferenceOp } from '../src/services/inference/index.js';
import { WorkCallsError } from '../src/services/work/fields.js';
import { sqliteD1 } from './fixtures/work/d1.js';
import { axis, embedAnswer, fakeInference, jsonModeResult, memoryIndex, near, type FakeCall, type FakeResponses } from './fixtures/work/fakes.js';

const NOW = Date.parse('2026-10-24T12:00:00Z');
/** The pivot before the founder's ruling of 2026-10-31: JSON-mode naming without candidates, its English name through any English label. */
const LLAMA = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

interface SeedToken {
  token: string;
  kind: TokenKind;
  labelEn: string;
  /** A label is preferred unless it names its kind. */
  labels: [lang: string, label: string, vector: number[], kind?: LabelKind][];
}

const SEED: SeedToken[] = [
  { token: 'pos:electrician', kind: 'pos', labelEn: 'electrician', labels: [['en', 'electrician', axis(0)], ['pt', 'eletricista', near(0, 9, 0.99)]] },
  { token: 'pos:plumber', kind: 'pos', labelEn: 'plumber', labels: [['en', 'plumber', axis(1)], ['es', 'plomero', near(1, 9, 0.99)]] },
  { token: 'pos:welder', kind: 'pos', labelEn: 'welder', labels: [['en', 'welder', axis(2)]] },
  { token: 'skill:leak-repair', kind: 'skill', labelEn: 'leak repair', labels: [['en', 'leak repair', axis(3)]] },
  { token: 'cert:bosiet', kind: 'cert', labelEn: 'BOSIET', labels: [['en', 'BOSIET', axis(4)]] },
];

async function registry(responses: FakeResponses = {}, calls: FakeCall[] = [], extra: SeedToken[] = [], models: Partial<Record<InferenceOp, string>> = {}) {
  const db = sqliteD1();
  const store = new D1RegistryStore(db.d1);
  const index = memoryIndex();
  for (const t of [...SEED, ...extra]) {
    const labels: RegistryLabel[] = [];
    for (const [lang, label, , kind = 'preferred'] of t.labels) {
      labels.push({ labelId: await labelIdOf(t.token, lang, labelNorm(label)), token: t.token, lang, label, labelNorm: labelNorm(label), kind, embedded: true });
    }
    expect(await store.insertToken({ token: t.token, kind: t.kind, source: 'seed', labelEn: t.labelEn, escoUri: null, iscoCode: null, status: 'active', mergedInto: null }, labels, 0)).toBe(true);
    await index.upsert(labels.map((l, i) => ({ id: l.labelId, values: t.labels[i]![2], metadata: { token: t.token, kind: t.kind, lang: l.lang, label: l.label, source: 'seed' } })));
  }
  let n = 0;
  const deps: RegistryDeps = { inference: fakeInference(responses, calls, models), store, index, now: () => NOW, newId: () => `d${++n}` };
  const decisions = () => db.sqlite.prepare('SELECT decision, token, specialization, probability, raw FROM registry_decisions ORDER BY id').all();
  return { deps, store, index, db, decisions };
}

const clef = (choice: string, p: number, specialization = 0.1) => ({
  model: 'clef-flash',
  answers: { match: { type: 'choice', choice, probabilities: { [choice]: p } }, specialization: { type: 'noul', noul: specialization } },
  usage: { input_tokens: 180 },
});

describe('the token shape', () => {
  it('is lower case, folded, hyphenated and prefixed', () => {
    expect(tokenSlug('Marine Engineer')).toBe('marine-engineer');
    expect(tokenOf('skill', 'Soldagem TIG')).toBe('skill:soldagem-tig');
    expect(tokenOf('pos', "Plumber's helper")).toBe('pos:plumber-s-helper');
    expect(tokenSlug('x'.repeat(80)).length).toBeLessThanOrEqual(56);
    expect(labelNorm('  Eletricista   de Manutenção! ')).toBe('eletricista de manutencao');
  });

  it('gives each label a stable id a Vectorize id can hold', async () => {
    const id = await labelIdOf('pos:plumber', 'es', 'plomero');
    expect(id).toBe(await labelIdOf('pos:plumber', 'es', 'plomero'));
    expect(id).not.toBe(await labelIdOf('pos:plumber', 'pt', 'plomero'));
    expect(id).toMatch(/^l[A-Za-z0-9_-]{43}$/);
  });

  it('keeps τ ordered and inside (0, 1], and takes what the environment leaves from the model', () => {
    expect(parseTau(undefined, undefined)).toEqual({});
    expect(parseTau('0.9', '0.7')).toEqual({ auto: 0.9, low: 0.7 });
    expect(parseTau('2', 'x')).toEqual({});
    const bge = '@cf/baai/bge-m3';
    const gemma = '@cf/google/embeddinggemma-300m';
    expect(tauFor(bge)).toEqual(DEFAULT_TAU);
    expect(tauFor(gemma)).toEqual(DEFAULT_TAU_BY_MODEL[gemma]);
    expect(tauFor('@cf/some/other-model')).toEqual(DEFAULT_TAU);
    expect(tauFor(bge, parseTau('0.9', '0.7'))).toEqual({ auto: 0.9, low: 0.7 });
    expect(tauFor(bge, parseTau('0.9', undefined))).toEqual({ auto: 0.9, low: DEFAULT_TAU.low });
    // A pair with low not below auto keeps the model's.
    expect(tauFor(bge, parseTau('0.6', '0.7'))).toEqual(DEFAULT_TAU);
    expect(tauFor(gemma, parseTau(undefined, '0.99'))).toEqual(DEFAULT_TAU_BY_MODEL[gemma]);
  });

  it('takes a pivot only as a short plain English name', () => {
    expect(validPivot(' Marine Engineer ')).toBe('marine engineer');
    expect(validPivot("plumber's helper")).toBe("plumber's helper");
    for (const bad of ['ingeniero marino 3', 'pos:marine-engineer', 'a', 'one two three four five six seven', 'ingénieur']) expect(validPivot(bad), bad).toBeNull();
  });
});

describe('the registry in D1', () => {
  it('enforces where codes come from and how a merge is written', () => {
    const { sqlite } = sqliteD1();
    const insert = (token: string, kind: string, source: string, esco: string | null, isco: string | null, status = 'active', merged: string | null = null) =>
      sqlite
        .prepare('INSERT INTO registry_tokens (token, kind, source, label_en, esco_uri, isco_code, status, merged_into, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)')
        .run(token, kind, source, token, esco, isco, status, merged);
    expect(() => insert('cert:x', 'cert', 'emergent', null, null)).toThrow(/CHECK/);
    expect(() => insert('pos:a', 'pos', 'esco', null, '9990')).toThrow(/CHECK/);
    expect(() => insert('pos:b', 'pos', 'esco', 'http://data.europa.eu/esco/occupation/test-b', '99')).toThrow(/CHECK/);
    expect(() => insert('pos:c', 'pos', 'seed', null, null, 'merged', null)).toThrow(/CHECK/);
    insert('pos:d', 'pos', 'esco', 'http://data.europa.eu/esco/occupation/test-d', '9990');
    expect(() => insert('pos:e', 'pos', 'esco', 'http://data.europa.eu/esco/occupation/test-d', '9990')).toThrow(/UNIQUE/);
  });

  it('follows merges to the live token, and refuses a second token of one name', async () => {
    const { store, db } = await registry();
    db.sqlite.prepare("INSERT INTO registry_tokens VALUES ('pos:electricista', 'pos', 'emergent', 'electricista', NULL, NULL, 'merged', 'pos:electrician', 0, 0)").run();
    const found = await store.tokens(['pos:electricista', 'pos:none']);
    expect([...found.entries()].map(([k, v]) => [k, v.token])).toEqual([['pos:electricista', 'pos:electrician']]);
    expect(await store.insertToken({ token: 'pos:plumber', kind: 'pos', source: 'seed', labelEn: 'x', escoUri: null, iscoCode: null, status: 'active', mergedInto: null }, [], 1)).toBe(false);
  });
});

describe('the Vectorize adapter', () => {
  it('asks every query for exact scores, keeps topK within 50, and drops the values it returns', async () => {
    const asked: unknown[] = [];
    const binding = {
      query: (_vector: number[], options: unknown) => {
        asked.push(options);
        return Promise.resolve({ count: 1, matches: [{ id: 'a', score: 0.97, values: [0.6, 0.8], metadata: { token: 'pos:a', kind: 'pos' } }] });
      },
    } as unknown as Vectorize;
    const index = vectorizeIndex(binding);
    expect(await index.query([0.6, 0.8], { topK: 20, filter: { kind: 'pos' } })).toEqual([{ id: 'a', score: 0.97, metadata: { token: 'pos:a', kind: 'pos' } }]);
    await index.query([0.6, 0.8], { topK: 80, namespace: 'br-sp:onsite' });
    expect(asked).toEqual([
      { topK: 20, returnValues: true, returnMetadata: 'all', filter: { kind: 'pos' } },
      { topK: 50, returnValues: true, returnMetadata: 'all', namespace: 'br-sp:onsite' },
    ]);
  });
});

describe('snap: retrieve, then choose', () => {
  it('snaps a known label without a model', async () => {
    const calls: FakeCall[] = [];
    const { deps } = await registry({}, calls);
    expect(await snap(deps, { kind: 'pos', raw: 'Eletricista', lang: 'pt' })).toMatchObject({ decision: 'label', token: 'pos:electrician', labelEn: 'electrician' });
    expect(calls).toEqual([]);
  });

  it('takes the best candidate at or above τ_auto, and knows the string next time', async () => {
    const calls: FakeCall[] = [];
    const { deps, decisions } = await registry({ 'work-embed': embedAnswer({ 'Journeyman Electrician': near(0, 10, 0.97) }) }, calls);
    const first = await snap(deps, { kind: 'pos', raw: 'Journeyman Electrician', lang: 'en' });
    expect(first).toMatchObject({ decision: 'auto', token: 'pos:electrician' });
    expect(first.candidates[0]).toMatchObject({ token: 'pos:electrician', matched: 'electrician' });
    expect(first.score).toBeCloseTo(0.97, 5);
    expect(calls.map((c) => c.op)).toEqual(['work-embed']);
    expect(await snap(deps, { kind: 'pos', raw: 'journeyman  electrician', lang: 'en' })).toMatchObject({ decision: 'label', token: 'pos:electrician' });
    expect(decisions()).toEqual([{ decision: 'auto', token: 'pos:electrician', specialization: 0, probability: null, raw: 'Journeyman Electrician' }]);
  });

  it('lets Clef choose in the band, with the candidates by key and a specialization flag', async () => {
    const calls: FakeCall[] = [];
    const { deps } = await registry({ 'work-embed': embedAnswer({ 'marine electrician': near(0, 10, 0.91) }), 'work-adjudicate': clef('c0', 0.88, 0.83) }, calls);
    const out = await snap(deps, { kind: 'pos', raw: 'marine electrician', lang: 'en' });
    expect(out).toMatchObject({ decision: 'chosen', token: 'pos:electrician', specialization: true, probability: 0.88 });
    const clefInput = calls.find((c) => c.op === 'work-adjudicate')!.input as { model: string; state: string; questions: { match: { criteria: Record<string, string> } } };
    expect(clefInput.model).toBe('clef-flash');
    expect(clefInput.state).toContain('marine electrician');
    expect(Object.keys(clefInput.questions.match.criteria)[0]).toBe('c0');
    expect(clefInput.questions.match.criteria.none).toMatch(/different occupation/);
    expect(JSON.stringify(clefInput)).not.toMatch(/esco|isco/i);
  });

  it('gives Clef no more than the caller’s deadline leaves, and asks nothing with under a second left', async () => {
    // A fresh registry per snap: a chosen string becomes an alias, which the next snap would take by its exact label.
    const run = async (deadline?: number) => {
      const waits: (number | undefined)[] = [];
      const calls: FakeCall[] = [];
      const answer = clef('c0', 0.88, 0.83);
      const { deps } = await registry({ 'work-embed': embedAnswer({ 'marine electrician': near(0, 10, 0.91) }), 'work-adjudicate': (_input: Record<string, unknown>, call: { timeoutMs?: number }) => (waits.push(call.timeoutMs), answer) }, calls);
      const out = await snap(deadline === undefined ? deps : { ...deps, deadline }, { kind: 'pos', raw: 'marine electrician', lang: 'en' });
      return { out, waits, ops: calls.map((c) => c.op) };
    };
    // The registry's clock stands still at NOW: 3 s left is Clef's wait, under its op's 6 s.
    const inTime = await run(NOW + 3_000);
    expect(inTime.out).toMatchObject({ decision: 'chosen', token: 'pos:electrician' });
    expect(inTime.waits).toEqual([3_000]);
    // Without a deadline, the op's own timeout stands (none is passed).
    expect((await run()).waits).toEqual([undefined]);
    // Half a second left: the query is still embedded, Clef is not asked, and the string stays unmatched.
    const late = await run(NOW + 500);
    expect(late.out).toMatchObject({ decision: 'unmatched', token: null });
    expect(late.ops).toEqual(['work-embed']);
    expect(late.waits).toEqual([]);
  });

  it('mints a pending occupation when Clef chooses none, through the English pivot, and finds it by label and vector after', async () => {
    const calls: FakeCall[] = [];
    const { deps, store, index } = await registry(
      {
        'work-embed': embedAnswer({ 'Confeiteiro': near(1, 11, 0.62), 'pastry chef': axis(12) }),
        'work-adjudicate': clef('none', 0.9),
        'work-pivot': jsonModeResult({ english: 'Pastry Chef' }),
      },
      calls,
    );
    const out = await snap(deps, { kind: 'pos', raw: 'Confeiteiro', lang: 'pt' });
    expect(out).toMatchObject({ decision: 'minted', token: 'pos:pastry-chef', labelEn: 'pastry chef' });
    expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate', 'work-pivot', 'work-embed']);
    const minted = (await store.tokens(['pos:pastry-chef'])).get('pos:pastry-chef');
    expect(minted).toMatchObject({ source: 'emergent', status: 'pending', iscoCode: null, escoUri: null });
    expect([...index.vectors.values()].filter((v) => v.metadata.token === 'pos:pastry-chef').map((v) => v.metadata.lang).sort()).toEqual(['en', 'pt']);
    expect(await snap(deps, { kind: 'pos', raw: 'confeiteiro', lang: 'pt' })).toMatchObject({ decision: 'label', token: 'pos:pastry-chef' });
  });

  it('reads τ on the pinned model\'s scale: a cosine of 0.85 snaps under EmbeddingGemma and goes to Clef under bge-m3', async () => {
    const at85 = (dims: number) => near(0, 10, 0.85).slice(0, dims);
    const gemma = await registry({ 'work-embed': embedAnswer({ 'task: search result | query: house wireman': at85(768) }) }, [], [], { 'work-embed': '@cf/google/embeddinggemma-300m' });
    expect(await snap(gemma.deps, { kind: 'pos', raw: 'house wireman', lang: 'en' })).toMatchObject({ decision: 'auto', token: 'pos:electrician' });
    const calls: FakeCall[] = [];
    const bge = await registry({ 'work-embed': embedAnswer({ 'house wireman': at85(1024) }), 'work-adjudicate': clef('c0', 0.9) }, calls);
    expect(await snap(bge.deps, { kind: 'pos', raw: 'house wireman', lang: 'en' })).toMatchObject({ decision: 'chosen', token: 'pos:electrician' });
    expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate']);
  });

  it("under EmbeddingGemma, embeds the snapped string as a query and a new token's labels again as documents", async () => {
    const calls: FakeCall[] = [];
    const QUERY = 'task: search result | query: ';
    const DOC = 'title: none | text: ';
    // The seed's vectors are 1024 axes; EmbeddingGemma answers 768, the same axes cut short.
    const cut = (v: number[]) => v.slice(0, 768);
    const table: Record<string, number[]> = {
      [`${QUERY}Confeiteiro`]: cut(near(1, 11, 0.62)),
      [`${DOC}pastry chef`]: cut(axis(12)),
      [`${DOC}Confeiteiro`]: cut(axis(13)),
    };
    const { deps, index } = await registry(
      { 'work-embed': embedAnswer(table), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'Pastry Chef' }) },
      calls,
      [],
      { 'work-embed': '@cf/google/embeddinggemma-300m' },
    );
    const out = await snap({ ...deps, tau: { auto: 0.95, low: 0.5 } }, { kind: 'pos', raw: 'Confeiteiro', lang: 'pt' });
    expect(out).toMatchObject({ decision: 'minted', token: 'pos:pastry-chef' });
    expect(calls.filter((c) => c.op === 'work-embed').map((c) => c.input.text)).toEqual([[`${QUERY}Confeiteiro`], [`${DOC}pastry chef`, `${DOC}Confeiteiro`]]);
    // The raw string's label holds its document vector, not the query's.
    const stored = [...index.vectors.values()].filter((v) => v.metadata.token === 'pos:pastry-chef');
    expect(stored.find((v) => v.metadata.lang === 'pt')!.values).toEqual(table[`${DOC}Confeiteiro`]);
    expect(stored.find((v) => v.metadata.lang === 'en')!.values).toEqual(table[`${DOC}pastry chef`]);
  });

  it('marks a minted label embedded only once its vector is in the index', async () => {
    // No fake embedding for "pastry chef": the pivot's own vector fails.
    const { deps, db, index } = await registry({
      'work-embed': embedAnswer({ 'Confeiteiro': near(1, 11, 0.62) }),
      'work-adjudicate': clef('none', 0.9),
      'work-pivot': jsonModeResult({ english: 'Pastry Chef' }),
    });
    expect(await snap(deps, { kind: 'pos', raw: 'Confeiteiro', lang: 'pt' })).toMatchObject({ decision: 'minted', token: 'pos:pastry-chef' });
    const rows = db.sqlite.prepare("SELECT lang, embedded FROM registry_labels WHERE token = 'pos:pastry-chef' ORDER BY lang").all();
    expect(rows).toEqual([
      { lang: 'en', embedded: 0 },
      { lang: 'pt', embedded: 1 },
    ]);
    expect([...index.vectors.values()].filter((v) => v.metadata.token === 'pos:pastry-chef').map((v) => v.metadata.lang)).toEqual(['pt']);
  });

  it('skips a mint’s document call the caller’s deadline leaves no time for: the English name stays unembedded, never under the query’s vector', async () => {
    let t = NOW;
    const calls: FakeCall[] = [];
    const { deps, db, index } = await registry(
      {
        'work-embed': embedAnswer({ Confeiteiro: near(1, 11, 0.62), 'Pastry Chef': axis(12) }),
        'work-adjudicate': clef('none', 0.9),
        // The pivot answers as the deadline nears: half a second is left for the document call.
        'work-pivot': () => ((t = NOW + 47_500), jsonModeResult({ english: 'Pastry Chef' })),
      },
      calls,
    );
    const out = await snap({ ...deps, now: () => t, deadline: NOW + 48_000 }, { kind: 'pos', raw: 'Confeiteiro', lang: 'pt' });
    expect(out).toMatchObject({ decision: 'minted', token: 'pos:pastry-chef' });
    // The query's embedding only: no document call was made.
    expect(calls.filter((c) => c.op === 'work-embed')).toHaveLength(1);
    const rows = db.sqlite.prepare("SELECT lang, embedded FROM registry_labels WHERE token = 'pos:pastry-chef' ORDER BY lang").all();
    expect(rows).toEqual([
      { lang: 'en', embedded: 0 },
      { lang: 'pt', embedded: 1 },
    ]);
    expect([...index.vectors.values()].filter((v) => v.metadata.token === 'pos:pastry-chef').map((v) => v.metadata.lang)).toEqual(['pt']);
  });

  it("under EmbeddingGemma, a mint whose document call fails stores no vector and marks no label embedded, never the query's vector in their place", async () => {
    const QUERY = 'task: search result | query: ';
    // Only the query has a fake embedding, so the call for the new labels as documents fails.
    const { deps, db, index } = await registry(
      { 'work-embed': embedAnswer({ [`${QUERY}Confeiteiro`]: near(1, 11, 0.62).slice(0, 768) }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'Pastry Chef' }) },
      [],
      [],
      { 'work-embed': '@cf/google/embeddinggemma-300m' },
    );
    expect(await snap({ ...deps, tau: { auto: 0.95, low: 0.5 } }, { kind: 'pos', raw: 'Confeiteiro', lang: 'pt' })).toMatchObject({ decision: 'minted', token: 'pos:pastry-chef' });
    expect(db.sqlite.prepare("SELECT lang, embedded FROM registry_labels WHERE token = 'pos:pastry-chef' ORDER BY lang").all()).toEqual([
      { lang: 'en', embedded: 0 },
      { lang: 'pt', embedded: 0 },
    ]);
    expect([...index.vectors.values()].filter((v) => v.metadata.token === 'pos:pastry-chef')).toEqual([]);
  });

  it('mints only on Clef’s own none at its floor: an empty or unknown answer in the band is no token', async () => {
    for (const answer of [{ answers: {} }, { answers: { match: { choice: 'c9', probabilities: { c9: 0.9 } } } }]) {
      const calls: FakeCall[] = [];
      const { deps, decisions } = await registry(
        { 'work-embed': embedAnswer({ 'Confeiteiro': near(1, 11, 0.62) }), 'work-adjudicate': answer, 'work-pivot': jsonModeResult({ english: 'pastry chef' }) },
        calls,
      );
      const out = await snap(deps, { kind: 'pos', raw: 'Confeiteiro', lang: 'pt' });
      expect(out, JSON.stringify(answer)).toMatchObject({ decision: 'unmatched', token: null });
      expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate']);
      // A Clef call that reported no tokens is metered at its estimated input.
      expect(out.calls[1]!.usage.tokensIn).toBeGreaterThan(0);
      expect(out.calls[1]!.ok).toBe(false);
      expect(decisions()).toMatchObject([{ decision: 'unmatched', token: null }]);
    }
  });

  it('lets an answer below the floor reach an existing token through the pivot, and never mint', async () => {
    for (const answer of [clef('none', 0.4), clef('c0', 0.3)]) {
      const calls: FakeCall[] = [];
      const fresh = await registry(
        { 'work-embed': embedAnswer({ 'Confeiteiro': near(1, 11, 0.62) }), 'work-adjudicate': answer, 'work-pivot': jsonModeResult({ english: 'pastry chef' }) },
        calls,
      );
      const out = await snap(fresh.deps, { kind: 'pos', raw: 'Confeiteiro', lang: 'pt' });
      expect(out, JSON.stringify(answer)).toMatchObject({ decision: 'unmatched', token: null });
      expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate', 'work-pivot']);
      expect((await fresh.store.tokens(['pos:pastry-chef'])).size).toBe(0);
      expect(fresh.decisions()).toMatchObject([{ decision: 'unmatched', token: null, probability: answer.answers.match.probabilities[answer.answers.match.choice] }]);
      const known = await registry({ 'work-embed': embedAnswer({ 'Encanador': near(1, 11, 0.62) }), 'work-adjudicate': answer, 'work-pivot': jsonModeResult({ english: 'plumber' }) });
      expect(await snap(known.deps, { kind: 'pos', raw: 'Encanador', lang: 'pt' })).toMatchObject({ decision: 'pivot', token: 'pos:plumber' });
    }
  });

  it('snaps to an existing token when the pivot names one', async () => {
    const { deps } = await registry({ 'work-embed': embedAnswer({ 'Encanador': near(1, 11, 0.5) }), 'work-pivot': jsonModeResult({ english: 'plumber' }) });
    expect(await snap(deps, { kind: 'pos', raw: 'Encanador', lang: 'pt' })).toMatchObject({ decision: 'pivot', token: 'pos:plumber' });
  });

  it('lets the pivot on llama snap to the one token that holds its English name as a label, where no slug names it, and mints nothing', async () => {
    // As in ESCO: "truck driver" is an alternative label of the cargo vehicle driver, and no token is pos:truck-driver.
    const driver: SeedToken = {
      token: 'pos:cargo-vehicle-driver',
      kind: 'pos',
      labelEn: 'cargo vehicle driver',
      labels: [['en', 'cargo vehicle driver', axis(5)], ['en', 'truck driver', near(5, 14, 0.97), 'alternative']],
    };
    const cases = [
      { why: 'below the band', cos: 0.3, answer: null },
      { why: 'Clef’s own none at its floor', cos: 0.7, answer: clef('none', 0.9) },
      { why: 'an answer below the floor', cos: 0.7, answer: clef('none', 0.4) },
    ];
    for (const { why, cos, answer } of cases) {
      const calls: FakeCall[] = [];
      const { deps, store, decisions } = await registry(
        { 'work-embed': embedAnswer({ Caminhoneiro: near(5, 15, cos) }), 'work-adjudicate': answer, 'work-pivot': jsonModeResult({ english: 'truck driver' }) },
        calls,
        [driver],
        { 'work-pivot': LLAMA },
      );
      expect(await snap(deps, { kind: 'pos', raw: 'Caminhoneiro', lang: 'pt' }), why).toMatchObject({ decision: 'pivot', token: 'pos:cargo-vehicle-driver', labelEn: 'cargo vehicle driver' });
      expect(calls.map((c) => c.op), why).toEqual(answer ? ['work-embed', 'work-adjudicate', 'work-pivot'] : ['work-embed', 'work-pivot']);
      expect((await store.tokens(['pos:truck-driver'])).size, why).toBe(0);
      expect(decisions(), why).toEqual([{ decision: 'pivot', token: 'pos:cargo-vehicle-driver', specialization: 0, probability: null, raw: 'Caminhoneiro' }]);
      // The string is observed on the token, so it snaps by label next time.
      expect(await snap(deps, { kind: 'pos', raw: 'caminhoneiro', lang: 'pt' }), why).toMatchObject({ decision: 'label', token: 'pos:cargo-vehicle-driver' });
    }
    // A hirer's words still never reach the pivot.
    const calls: FakeCall[] = [];
    const hirer = await registry({ 'work-embed': embedAnswer({ Caminhoneiro: near(5, 15, 0.3) }), 'work-pivot': jsonModeResult({ english: 'truck driver' }) }, calls, [driver]);
    expect(await snap(hirer.deps, { kind: 'pos', raw: 'Caminhoneiro', lang: 'pt', mint: false })).toMatchObject({ decision: 'unmatched', token: null });
    expect(calls.map((c) => c.op)).toEqual(['work-embed']);
  });

  it('on llama, leaves an English name several tokens hold to the slug, as before: the token of that slug, else a mint, and nothing on an undecided answer', async () => {
    // As in ESCO: "porter" is an alternative label of the hotel porter and the hospital porter, and no token is pos:porter.
    const porters: SeedToken[] = [
      { token: 'pos:hotel-porter', kind: 'pos', labelEn: 'hotel porter', labels: [['en', 'hotel porter', axis(6)], ['en', 'porter', near(6, 14, 0.9), 'alternative']] },
      { token: 'pos:hospital-porter', kind: 'pos', labelEn: 'hospital porter', labels: [['en', 'hospital porter', axis(7)], ['en', 'porter', near(7, 14, 0.9), 'alternative']] },
    ];
    const calls: FakeCall[] = [];
    const two = await registry({ 'work-embed': embedAnswer({ Bagageiro: near(6, 15, 0.3), porter: axis(16) }), 'work-pivot': jsonModeResult({ english: 'porter' }) }, calls, porters, { 'work-pivot': LLAMA });
    expect((await two.store.tokensByLabel('porter', 'pos')).map((t) => t.token).sort()).toEqual(['pos:hospital-porter', 'pos:hotel-porter']);
    expect(await snap(two.deps, { kind: 'pos', raw: 'Bagageiro', lang: 'pt' })).toMatchObject({ decision: 'minted', token: 'pos:porter', labelEn: 'porter' });
    expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-pivot', 'work-embed']);
    expect((await two.store.tokens(['pos:porter'])).get('pos:porter')).toMatchObject({ source: 'emergent', status: 'pending' });

    const undecided = await registry(
      { 'work-embed': embedAnswer({ Bagageiro: near(6, 15, 0.7) }), 'work-adjudicate': clef('none', 0.4), 'work-pivot': jsonModeResult({ english: 'porter' }) },
      [],
      porters,
      { 'work-pivot': LLAMA },
    );
    expect(await snap(undecided.deps, { kind: 'pos', raw: 'Bagageiro', lang: 'pt' })).toMatchObject({ decision: 'unmatched', token: null });
    expect((await undecided.store.tokens(['pos:porter'])).size).toBe(0);

    // ESCO also gives "electrician" to other occupations, the domestic electrician among them; the slug names the one the pivot snaps to.
    const domestic: SeedToken = {
      token: 'pos:domestic-electrician',
      kind: 'pos',
      labelEn: 'domestic electrician',
      labels: [['en', 'domestic electrician', axis(8)], ['en', 'electrician', near(8, 14, 0.9), 'alternative']],
    };
    const slugged = await registry({ 'work-embed': embedAnswer({ 'Eletricista predial': near(8, 15, 0.3) }), 'work-pivot': jsonModeResult({ english: 'electrician' }) }, [], [domestic], { 'work-pivot': LLAMA });
    expect((await slugged.store.tokensByLabel('electrician', 'pos')).map((t) => t.token).sort()).toEqual(['pos:domestic-electrician', 'pos:electrician']);
    expect(await snap(slugged.deps, { kind: 'pos', raw: 'Eletricista predial', lang: 'pt' })).toMatchObject({ decision: 'pivot', token: 'pos:electrician' });
  });

  it('reads the pivot against English labels only, so a word another language gives another occupation never catches it', async () => {
    // As in ESCO: "instructor" is a Spanish alternative label of the air force officer, and no English one.
    const officer: SeedToken = {
      token: 'pos:air-force-officer',
      kind: 'pos',
      labelEn: 'air force officer',
      labels: [['en', 'air force officer', axis(5)], ['es', 'instructor', near(5, 14, 0.9), 'alternative']],
    };
    const calls: FakeCall[] = [];
    const { deps, store } = await registry(
      { 'work-embed': embedAnswer({ Instrutor: near(5, 15, 0.3), instructor: axis(16) }), 'work-pivot': jsonModeResult({ english: 'instructor' }) },
      calls,
      [officer],
    );
    // The store reads every language unless it is told which.
    expect((await store.tokensByLabel('instructor', 'pos')).map((t) => t.token)).toEqual(['pos:air-force-officer']);
    expect(await store.tokensByLabel('instructor', 'pos', ['en'])).toEqual([]);
    expect(await snap(deps, { kind: 'pos', raw: 'Instrutor', lang: 'pt' })).toMatchObject({ decision: 'minted', token: 'pos:instructor', labelEn: 'instructor' });
    expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-pivot', 'work-embed']);
    // The string was observed on the new token, not on the air force officer.
    expect(await snap(deps, { kind: 'pos', raw: 'instrutor', lang: 'pt' })).toMatchObject({ decision: 'label', token: 'pos:instructor' });
  });

  describe('the languages a label decides without a model: the string’s own and English', () => {
    // As in ESCO v1.2.1: "instructor" is only a Spanish label, of the air force
    // officer; "truck driver" an English alternative label of the cargo vehicle driver.
    const officer: SeedToken = {
      token: 'pos:air-force-officer',
      kind: 'pos',
      labelEn: 'air force officer',
      labels: [['en', 'air force officer', axis(5)], ['es', 'instructor', axis(14), 'alternative']],
    };
    const driver: SeedToken = {
      token: 'pos:cargo-vehicle-driver',
      kind: 'pos',
      labelEn: 'cargo vehicle driver',
      labels: [['en', 'cargo vehicle driver', axis(6)], ['en', 'truck driver', axis(15), 'alternative']],
    };

    it('reads an exact label in the string’s own language and in English, never in a third', async () => {
      expect(labelLangs('en')).toEqual(['en']);
      expect(labelLangs('pt')).toEqual(['pt', 'en']);
      const calls: FakeCall[] = [];
      const { deps, store } = await registry({}, calls, [officer, driver]);
      // A Spanish label decides a Spanish string, and an English one every string: a Portuguese or Spanish CV's English title.
      expect(await snap(deps, { kind: 'pos', raw: 'Instructor', lang: 'es' })).toMatchObject({ decision: 'label', token: 'pos:air-force-officer' });
      for (const lang of ['en', 'pt', 'es'] as const) expect(await snap(deps, { kind: 'pos', raw: 'Truck Driver', lang }), lang).toMatchObject({ decision: 'label', token: 'pos:cargo-vehicle-driver' });
      expect(await snap(deps, { kind: 'pos', raw: 'Eletricista', lang: 'pt' })).toMatchObject({ decision: 'label', token: 'pos:electrician' });
      expect(calls).toEqual([]);
      // Neither an English nor a Portuguese string reads the Spanish one.
      expect(await store.tokensByLabel('instructor', 'pos', labelLangs('en'))).toEqual([]);
      expect(await store.tokensByLabel('instructor', 'pos', labelLangs('pt'))).toEqual([]);
      expect(await store.tokensByLabel('instructor', 'pos', [])).toEqual([]);
    });

    it('sends a best match through another language’s label to Clef even at τ_auto, so Clef’s none reaches the pivot, and a hirer’s words still never mint', async () => {
      for (const lang of ['en', 'pt'] as const) {
        const calls: FakeCall[] = [];
        const { deps, store, db, decisions } = await registry(
          { 'work-embed': embedAnswer({ Instructor: near(14, 16, 0.97), instructor: axis(17) }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'instructor' }) },
          calls,
          [officer],
        );
        const out = await snap(deps, { kind: 'pos', raw: 'Instructor', lang });
        expect(out, lang).toMatchObject({ decision: 'minted', token: 'pos:instructor', labelEn: 'instructor' });
        expect(out.score, lang).toBeCloseTo(0.97, 5);
        // Its best label in the languages read is the English "air force officer", far from the string.
        expect(out.candidates[0], lang).toMatchObject({ token: 'pos:air-force-officer', matched: 'instructor', matchedLang: 'es', scoped: 0 });
        expect(calls.map((c) => c.op), lang).toEqual(lang === 'en' ? ['work-embed', 'work-adjudicate', 'work-pivot'] : ['work-embed', 'work-adjudicate', 'work-pivot', 'work-embed']);
        const asked = calls.find((c) => c.op === 'work-adjudicate')!.input as { state: string; questions: { match: { criteria: Record<string, string> } } };
        // Clef is told the string's language and the language of the label that matched: context, never a preference.
        expect(asked.state, lang).toBe(`An occupation written in ${lang === 'en' ? 'English' : 'Portuguese'} by a worker or a hirer:\nInstructor`);
        expect(asked.questions.match.criteria.c0, lang).toBe('air force officer (matched "instructor", Spanish)');
        expect(decisions(), lang).toEqual([{ decision: 'minted', token: 'pos:instructor', specialization: 0, probability: null, raw: 'Instructor' }]);
        // Nothing was observed on the air force officer, and the next English string snaps to the new token by label.
        expect(db.sqlite.prepare("SELECT label FROM registry_labels WHERE token = 'pos:air-force-officer' AND kind = 'observed'").all(), lang).toEqual([]);
        expect((await store.tokensByLabel('instructor', 'pos', labelLangs('en'))).map((t) => t.token), lang).toEqual(['pos:instructor']);
      }

      // Clef below its floor: the pivot names no existing token, so nothing mints.
      const undecided = await registry(
        { 'work-embed': embedAnswer({ Instructor: near(14, 16, 0.97) }), 'work-adjudicate': clef('none', 0.4), 'work-pivot': jsonModeResult({ english: 'instructor' }) },
        [],
        [officer],
      );
      expect(await snap(undecided.deps, { kind: 'pos', raw: 'Instructor', lang: 'en' })).toMatchObject({ decision: 'unmatched', token: null });
      expect((await undecided.store.tokens(['pos:instructor'])).size).toBe(0);

      // A hirer's words: Clef's none is no token, before any pivot.
      const calls: FakeCall[] = [];
      const hirer = await registry({ 'work-embed': embedAnswer({ Instructor: near(14, 16, 0.97) }), 'work-adjudicate': clef('none', 0.9) }, calls, [officer]);
      expect(await snap(hirer.deps, { kind: 'pos', raw: 'Instructor', lang: 'en', mint: false })).toMatchObject({ decision: 'unmatched', token: null });
      expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate']);
    });

    it('lets Clef take another language’s label: a Spanish word on a Portuguese CV', async () => {
      // SEED gives the plumber the Spanish "plomero"; ESCO's Portuguese has no such word.
      const calls: FakeCall[] = [];
      const { deps } = await registry({ 'work-embed': embedAnswer({ Plomero: near(1, 9, 0.92) }), 'work-adjudicate': clef('c0', 0.9) }, calls);
      const out = await snap(deps, { kind: 'pos', raw: 'Plomero', lang: 'pt' });
      expect(out).toMatchObject({ decision: 'chosen', token: 'pos:plumber', probability: 0.9 });
      expect(out.candidates[0]).toMatchObject({ token: 'pos:plumber', matched: 'plomero', matchedLang: 'es' });
      expect(out.candidates[0]!.score).toBeGreaterThanOrEqual(DEFAULT_TAU.auto);
      expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate']);
      // Its alias is Portuguese now; a Spanish string had its own label all along.
      calls.length = 0;
      expect(await snap(deps, { kind: 'pos', raw: 'plomero', lang: 'pt' })).toMatchObject({ decision: 'label', token: 'pos:plumber' });
      expect(await snap(deps, { kind: 'pos', raw: 'Plomero', lang: 'es' })).toMatchObject({ decision: 'label', token: 'pos:plumber' });
      expect(calls).toEqual([]);
    });

    it('reads one text a token holds in two languages as the string’s own, whichever vector the index lists first', async () => {
      // ESCO gives 36 occupations and 215 skills a label whose text is the same in English and in Portuguese or Spanish ("chef", "Haskell"): two vectors at one score.
      for (const first of ['es', 'en'] as const) {
        const second = first === 'es' ? 'en' : 'es';
        const twins: SeedToken = { token: 'pos:chef', kind: 'pos', labelEn: 'chef', labels: [[first, 'chef', axis(18)], [second, 'chef', axis(18)]] };
        const calls: FakeCall[] = [];
        const { deps } = await registry({ 'work-embed': embedAnswer({ 'Chef de Partie': near(18, 19, 0.96) }) }, calls, [twins]);
        const out = await snap(deps, { kind: 'pos', raw: 'Chef de Partie', lang: 'en' });
        expect(out, first).toMatchObject({ decision: 'auto', token: 'pos:chef' });
        expect(out.candidates[0], first).toMatchObject({ matched: 'chef', matchedLang: 'en' });
        expect(out.candidates[0]!.scoped, first).toBeCloseTo(0.96, 5);
        expect(calls.map((c) => c.op), first).toEqual(['work-embed']);
      }
    });

    it('takes nothing without a model through a label whose vector names no language', async () => {
      const calls: FakeCall[] = [];
      const { deps, index } = await registry({ 'work-embed': embedAnswer({ 'Pipe Welder': near(19, 20, 0.97) }), 'work-adjudicate': clef('c0', 0.9) }, calls);
      await index.upsert([{ id: 'lno-language', values: axis(19), metadata: { token: 'pos:welder', kind: 'pos', label: 'pipe welder', source: 'seed' } }]);
      const out = await snap(deps, { kind: 'pos', raw: 'Pipe Welder', lang: 'en' });
      expect(out).toMatchObject({ decision: 'chosen', token: 'pos:welder' });
      // The welder's English label, "welder", is far from the string; the match without a language counts in none.
      expect(out.candidates[0]).toMatchObject({ token: 'pos:welder', matched: 'pipe welder', scoped: 0 });
      expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate']);
    });

    it('takes a best match at τ_auto without a model through an English label or one in the string’s own language', async () => {
      const calls: FakeCall[] = [];
      const { deps } = await registry({ 'work-embed': embedAnswer({ 'Eletricista Industrial': near(0, 10, 0.97), 'Plomero Oficial': near(1, 9, 0.99), Plumbers: near(1, 9, 0.96) }) }, calls);
      const pt = await snap(deps, { kind: 'pos', raw: 'Eletricista Industrial', lang: 'pt' });
      expect(pt).toMatchObject({ decision: 'auto', token: 'pos:electrician' });
      expect(pt.candidates[0]).toMatchObject({ matched: 'electrician', matchedLang: 'en' });
      const es = await snap(deps, { kind: 'pos', raw: 'Plomero Oficial', lang: 'es' });
      expect(es).toMatchObject({ decision: 'auto', token: 'pos:plumber' });
      expect(es.candidates[0]).toMatchObject({ matched: 'plomero', matchedLang: 'es' });
      // The plumber's Spanish label is nearer, but its English one is at τ_auto too, so no model is needed to name it.
      const en = await snap(deps, { kind: 'pos', raw: 'Plumbers', lang: 'en' });
      expect(en).toMatchObject({ decision: 'auto', token: 'pos:plumber' });
      expect(en.candidates[0]).toMatchObject({ matched: 'plomero', matchedLang: 'es' });
      expect(en.candidates[0]!.scoped).toBeCloseTo(0.96, 5);
      expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-embed', 'work-embed']);
    });

    it('keeps an observed alias in its string’s language: one observed in English reaches every language, one in Portuguese only Portuguese', async () => {
      const calls: FakeCall[] = [];
      const { deps } = await registry({ 'work-embed': embedAnswer({ 'Journeyman Electrician': near(0, 10, 0.97), 'Eletricista Industrial': near(0, 11, 0.97) }) }, calls);
      expect(await snap(deps, { kind: 'pos', raw: 'Journeyman Electrician', lang: 'en' })).toMatchObject({ decision: 'auto', token: 'pos:electrician' });
      expect(await snap(deps, { kind: 'pos', raw: 'Eletricista Industrial', lang: 'pt' })).toMatchObject({ decision: 'auto', token: 'pos:electrician' });
      calls.length = 0;
      for (const lang of ['en', 'pt', 'es'] as const) expect(await snap(deps, { kind: 'pos', raw: 'journeyman electrician', lang }), lang).toMatchObject({ decision: 'label', token: 'pos:electrician' });
      expect(await snap(deps, { kind: 'pos', raw: 'eletricista industrial', lang: 'pt' })).toMatchObject({ decision: 'label', token: 'pos:electrician' });
      expect(calls).toEqual([]);
      // A Spanish string does not read the Portuguese alias: it goes through the embedding again.
      expect(await snap(deps, { kind: 'pos', raw: 'Eletricista Industrial', lang: 'es' })).toMatchObject({ decision: 'auto', token: 'pos:electrician' });
      expect(calls.map((c) => c.op)).toEqual(['work-embed']);
    });

    it('ranks a curated label over an observed alias among the languages it reads', async () => {
      const coaches: SeedToken[] = [
        { token: 'pos:life-coach', kind: 'pos', labelEn: 'life coach', labels: [['en', 'life coach', axis(5)], ['es', 'coach', axis(14), 'alternative']] },
        { token: 'pos:sports-coach', kind: 'pos', labelEn: 'sports coach', labels: [['en', 'sports coach', axis(6)]] },
      ];
      const calls: FakeCall[] = [];
      const { deps, store } = await registry({}, calls, coaches);
      // An English snap observed "Coach" on the sports coach.
      await store.addLabels([{ labelId: await labelIdOf('pos:sports-coach', 'en', 'coach'), token: 'pos:sports-coach', lang: 'en', label: 'Coach', labelNorm: 'coach', kind: 'observed', embedded: false }], 1);
      const holders = async (langs?: string[]) => (await store.tokensByLabel('coach', 'pos', langs)).map((t) => t.token);
      expect(await holders()).toEqual(['pos:life-coach']);
      expect(await holders(labelLangs('es'))).toEqual(['pos:life-coach']);
      expect(await holders(labelLangs('en'))).toEqual(['pos:sports-coach']);
      expect(await snap(deps, { kind: 'pos', raw: 'Coach', lang: 'en' })).toMatchObject({ decision: 'label', token: 'pos:sports-coach' });
      expect(await snap(deps, { kind: 'pos', raw: 'Coach', lang: 'es' })).toMatchObject({ decision: 'label', token: 'pos:life-coach' });
      expect(calls).toEqual([]);
    });

    it('reads a certificate’s labels as a skill’s: in the string’s own language and English', async () => {
      const calls: FakeCall[] = [];
      const { deps, store } = await registry({}, calls);
      // A Portuguese claim kept as an alias of BOSIET.
      const alias = 'Segurança offshore BOSIET básico';
      await store.addLabels([{ labelId: await labelIdOf('cert:bosiet', 'pt', labelNorm(alias)), token: 'cert:bosiet', lang: 'pt', label: alias, labelNorm: labelNorm(alias), kind: 'observed', embedded: false }], 1);
      expect(await snap(deps, { kind: 'cert', raw: 'Segurança Offshore BOSIET Básico', lang: 'pt' })).toMatchObject({ decision: 'label', token: 'cert:bosiet' });
      // The English label decides a Spanish string too.
      expect(await snap(deps, { kind: 'cert', raw: 'BOSIET', lang: 'es' })).toMatchObject({ decision: 'label', token: 'cert:bosiet' });
      expect(calls).toEqual([]);
      // Another language's label decides nothing without a model: an English string goes on to the embedding, which answers nothing here.
      expect(await snap(deps, { kind: 'cert', raw: 'Segurança Offshore BOSIET Básico', lang: 'en' })).toMatchObject({ decision: 'unmatched', token: null });
      expect(calls.map((c) => c.op)).toEqual(['work-embed']);
    });
  });

  it('snaps a certificate as a skill: the band’s questions, its language without a market, and only a token that exists', async () => {
    const calls: FakeCall[] = [];
    const { deps, store, decisions } = await registry({ 'work-embed': embedAnswer({ 'BOSIET with CA-EBS': near(4, 13, 0.8) }), 'work-adjudicate': clef('c0', 0.9) }, calls);
    // A market given to a certificate is never read: a claim names its own jurisdiction.
    expect(await snap(deps, { kind: 'cert', raw: 'BOSIET with CA-EBS', lang: 'en', market: 'us-tx' })).toMatchObject({ decision: 'chosen', token: 'cert:bosiet', probability: 0.9 });
    const asked = calls.find((c) => c.op === 'work-adjudicate')!.input as { state: string; questions: { match: { criteria: Record<string, string> } } };
    expect(asked.state).toBe('A certificate or licence written in English by a worker or a hirer:\nBOSIET with CA-EBS');
    expect(Object.keys(asked.questions)).toEqual(['match', 'specialization']);
    expect(asked.questions.match.criteria).toEqual({ c0: 'BOSIET', none: 'None of these: a different certificate or licence' });
    expect(JSON.stringify(asked)).not.toMatch(/us-tx|United States/);
    expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate']);
    expect(decisions()).toMatchObject([{ decision: 'chosen', token: 'cert:bosiet' }]);
    // The claim is kept as an alias, as a skill's is, so the same string snaps by label next time.
    expect((await store.tokensByLabel(labelNorm('BOSIET with CA-EBS'), 'cert', ['en'])).map((t) => t.token)).toEqual(['cert:bosiet']);
  });

  it('keeps a hirer’s words out of the aliases: a certificate they reach at τ_auto or through Clef leaves no label', async () => {
    const { deps, db, decisions } = await registry({ 'work-embed': embedAnswer({ 'BOSIET card': near(4, 13, 0.99), 'BOSIET with CA-EBS': near(4, 13, 0.8) }), 'work-adjudicate': clef('c0', 0.9) });
    expect(await snap(deps, { kind: 'cert', raw: 'BOSIET card', lang: 'en', mint: false })).toMatchObject({ decision: 'auto', token: 'cert:bosiet' });
    expect(await snap(deps, { kind: 'cert', raw: 'BOSIET with CA-EBS', lang: 'en', mint: false })).toMatchObject({ decision: 'chosen', token: 'cert:bosiet' });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM registry_labels WHERE kind = 'observed'").get()).toEqual({ n: 0 });
    // The decisions are still recorded, for review.
    expect(decisions()).toMatchObject([{ decision: 'auto', token: 'cert:bosiet' }, { decision: 'chosen', token: 'cert:bosiet' }]);
  });

  it('never mints a certificate', async () => {
    const calls: FakeCall[] = [];
    const { deps, store } = await registry({ 'work-embed': embedAnswer({ 'TWIC card': near(4, 13, 0.7), 'NR-34': near(4, 13, 0.2) }), 'work-adjudicate': clef('none', 0.95) }, calls);
    expect(await snap(deps, { kind: 'cert', raw: 'TWIC card', lang: 'en' })).toMatchObject({ decision: 'unmatched', token: null });
    expect(await snap(deps, { kind: 'cert', raw: 'NR-34', lang: 'pt' })).toMatchObject({ decision: 'unmatched', token: null });
    expect(calls.map((c) => c.op)).not.toContain('work-pivot');
    expect((await store.tokensByLabel('twic card', 'cert')).length).toBe(0);
  });

  it('fails closed: no embedding, no Clef answer, a bad pivot or a refused string is no token', async () => {
    const calls: FakeCall[] = [];
    const down = await registry({ 'work-embed': new Error('down') }, calls);
    expect(await snap(down.deps, { kind: 'pos', raw: 'Pipe welder', lang: 'en' })).toMatchObject({ decision: 'unmatched' });
    const clefDown = await registry({ 'work-embed': embedAnswer({ 'Soldador TIG': near(2, 10, 0.8) }), 'work-adjudicate': new Error('down') });
    expect(await snap(clefDown.deps, { kind: 'pos', raw: 'Soldador TIG', lang: 'pt' })).toMatchObject({ decision: 'unmatched', token: null });
    const badPivot = await registry({ 'work-embed': embedAnswer({ 'Pâtissier': near(1, 10, 0.3) }), 'work-pivot': jsonModeResult({ english: 'pos:pastry-chef!' }) });
    expect(await snap(badPivot.deps, { kind: 'pos', raw: 'Pâtissier', lang: 'es' })).toMatchObject({ decision: 'unmatched' });
    const quiet: FakeCall[] = [];
    const refused = await registry({}, quiet);
    expect(await snap(refused.deps, { kind: 'pos', raw: 'Welder, call (713) 555-0142', lang: 'en' })).toMatchObject({ decision: 'unmatched' });
    expect(quiet).toEqual([]);
  });

  it('carries the calls it made on a store failure, so the route can still meter them', async () => {
    const { deps, store } = await registry({ 'work-embed': embedAnswer({ 'Journeyman Electrician': near(0, 10, 0.97) }) });
    store.recordDecision = async () => {
      throw new Error('d1 down');
    };
    const err = await snap(deps, { kind: 'pos', raw: 'Journeyman Electrician', lang: 'en' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkCallsError);
    expect((err as WorkCallsError).calls.map((c) => c.op)).toEqual(['work-embed']);
    expect((err as WorkCallsError).cause).toMatchObject({ message: 'd1 down' });
  });

  it('asks Clef about the kind it is snapping', () => {
    const q = adjudicationQuestions('skill', [{ token: 'skill:leak-repair', labelEn: 'leak repair', matched: 'reparación de fugas', matchedLang: 'es' }]);
    expect(q.match).toMatchObject({ type: 'choice', criteria: { c0: 'leak repair (matched "reparación de fugas")', none: 'None of these: a different skill' } });
    expect(q.specialization).toMatchObject({ type: 'noul' });
  });
});

describe('the locale the model steps read', () => {
  // As in ESCO v1.2.1, whose Portuguese is Portugal's: the Brazilian "Encanador" is no label, and bge-m3 reads it
  // by its letters, near the assayer's Portuguese "Ensaiador" and the carpet fitter's Spanish "enmoquetador".
  const lookalikes: SeedToken[] = [
    { token: 'pos:assayer', kind: 'pos', labelEn: 'assayer', labels: [['en', 'assayer', axis(20)], ['pt', 'Ensaiador', axis(21), 'alternative']] },
    { token: 'pos:carpet-fitter', kind: 'pos', labelEn: 'carpet fitter', labels: [['en', 'carpet fitter', axis(22)], ['es', 'enmoquetador', axis(23), 'alternative']] },
  ];
  /** A unit vector at these cosines to these axes, the rest along axis 30. */
  const toward = (...parts: [axis: number, cos: number][]) => {
    const v = new Array<number>(1024).fill(0);
    for (const [a, cos] of parts) v[a] = cos;
    v[30] = Math.sqrt(Math.max(0, 1 - parts.reduce((s, [, cos]) => s + cos * cos, 0)));
    return v;
  };
  const encanador = toward([21, 0.74], [23, 0.66]);
  type Asked = { state: string; questions: { match: { instructions: string; criteria: Record<string, string> } } };
  type PivotAsked = { messages: { role: string; content: string }[] };
  const criteriaOf = (q: ReturnType<typeof adjudicationQuestions>) => (q.match as { criteria: Record<string, string> }).criteria;

  it('tells Clef and the pivot a worker’s string in its variant and market, and each candidate the language of its label', async () => {
    const calls: FakeCall[] = [];
    const { deps } = await registry(
      { 'work-embed': embedAnswer({ Encanador: encanador }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'plumber' }) },
      calls,
      lookalikes,
    );
    expect(await snap(deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', market: 'br-sp' })).toMatchObject({ decision: 'pivot', token: 'pos:plumber' });
    const state = 'An occupation written in Brazilian Portuguese by a worker in Brazil (br-sp):\nEncanador';
    const asked = calls.find((c) => c.op === 'work-adjudicate')!.input as unknown as Asked;
    expect(asked.state).toBe(state);
    expect(asked.questions.match.criteria).toMatchObject({ c0: 'assayer (matched "Ensaiador", Portuguese)', c1: 'carpet fitter (matched "enmoquetador", Spanish)' });
    // The question is the one every string gets, whatever its language.
    expect(asked.questions.match.instructions).toBe((adjudicationQuestions('pos', []).match as { instructions: string }).instructions);
    // The pivot reads the same text, so a Brazilian word is read as Brazilian Portuguese, then the nearest candidates
    // in the band's words (the reading on DeepSeek, the founder's ruling of 2026-10-31).
    const pivoted = calls.find((c) => c.op === 'work-pivot')!.input as unknown as PivotAsked;
    const user = pivoted.messages.find((m) => m.role === 'user')!.content;
    expect(user.startsWith(`${state}\n\nThe registry's nearest occupations:\n`)).toBe(true);
    expect(user).toContain('- c0: assayer (matched "Ensaiador", Portuguese)');
    expect(user).toContain('- c1: carpet fitter (matched "enmoquetador", Spanish)');
    expect(pivoted.messages[0]!.content).toContain('Given a job title, the language variant it is written in and the country of the worker');
    // Context, never a preference: nothing tells a model to favour a language or a region.
    expect(JSON.stringify([asked, pivoted])).not.toMatch(/prefer|favou?r|priorit/i);

    // Without a market the state names the language alone, and so does the pivot.
    const plain: FakeCall[] = [];
    const without = await registry({ 'work-embed': embedAnswer({ Encanador: encanador }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'plumber' }) }, plain, lookalikes);
    await snap(without.deps, { kind: 'pos', raw: 'Encanador', lang: 'pt' });
    expect((plain.find((c) => c.op === 'work-adjudicate')!.input as unknown as Asked).state).toBe('An occupation written in Portuguese by a worker or a hirer:\nEncanador');
    expect((plain.find((c) => c.op === 'work-pivot')!.input as unknown as PivotAsked).messages[1]!.content.startsWith('An occupation written in Portuguese by a worker or a hirer:\nEncanador\n\n')).toBe(true);

    // WORK_PIVOT_MODEL on llama gives back today's JSON-mode naming: the state alone, the locale clause, no candidates.
    const llama: FakeCall[] = [];
    const named = await registry(
      { 'work-embed': embedAnswer({ Encanador: encanador }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'plumber' }) },
      llama,
      lookalikes,
      { 'work-pivot': '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
    );
    expect(await snap(named.deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', market: 'br-sp' })).toMatchObject({ decision: 'pivot', token: 'pos:plumber' });
    const old = llama.find((c) => c.op === 'work-pivot')!.input as unknown as PivotAsked & { reasoning_effort?: string };
    expect(old.messages[1]!.content).toBe(state);
    expect(old.messages[0]!.content).toContain('with the language it is written in and, when known, where the worker who wrote it is');
    expect(old.reasoning_effort).toBeUndefined();
  });

  describe('the pivot on a reasoning model, the fallback of the founder’s ruling of 2026-10-31', () => {
    const encanadorAt = (p: number) => toward([21, p], [23, p - 0.08]);
    const reading = (answer: Record<string, unknown>) => jsonModeResult(answer);

    it('asks DeepSeek with reasoning off at temperature 0, the nearest candidates by key, in the OpenAI wrapper', async () => {
      const calls: FakeCall[] = [];
      const { deps } = await registry({ 'work-embed': embedAnswer({ Encanador: encanador }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': reading({ english: 'plumber', duties: 'fixes pipes', specific: true, choice: 'none' }) }, calls, lookalikes);
      const out = await snap(deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', market: 'br-sp' });
      const req = calls.find((c) => c.op === 'work-pivot')!.input as unknown as {
        reasoning_effort: string;
        max_completion_tokens: number;
        response_format: { type: string; json_schema: { name: string; strict: boolean; schema: { required: string[]; properties: { choice: { enum: string[] } } } } };
        messages: { role: string; content: string }[];
      };
      expect(req).toMatchObject({ reasoning_effort: 'none', temperature: 0, max_completion_tokens: 1_500 });
      expect(req.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'pivot', strict: true } });
      expect(out.candidates.length).toBeGreaterThan(1);
      expect(req.response_format.json_schema.schema.properties.choice.enum).toEqual([...out.candidates.map((_, i) => `c${i}`), 'none']);
      expect(req.response_format.json_schema.schema.required).toEqual(['english', 'duties', 'specific', 'choice']);
      expect(req.messages[0]!.content).toContain('- choice: the key of the listed occupation that is this work as the worker means it');
    });

    it('takes the candidate it chose, as a choice of Clef’s, and keeps the worker’s string as its alias', async () => {
      const { deps, store, decisions } = await registry(
        { 'work-embed': embedAnswer({ Encanador: encanadorAt(0.74) }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': reading({ english: 'carpet layer', duties: 'lays carpets', specific: true, choice: 'c1' }) },
        [],
        lookalikes,
      );
      const out = await snap(deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', market: 'br-sp' });
      expect(out).toMatchObject({ decision: 'pivot', token: out.candidates[1]!.token, pivot: { english: 'carpet layer', token: out.candidates[1]!.token, added: false } });
      expect((await store.tokensByLabel(labelNorm('Encanador'), 'pos', ['pt'])).map((t) => t.token)).toEqual([out.candidates[1]!.token]);
      expect(decisions()).toMatchObject([{ decision: 'pivot', token: out.candidates[1]!.token }]);
    });

    it('leaves words that fit several occupations unmatched, never minting their English name', async () => {
      const { deps, store } = await registry(
        { 'work-embed': embedAnswer({ Instrutor: encanadorAt(0.5) }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': reading({ english: 'instructor', duties: 'teaches', specific: false, choice: 'none' }) },
        [],
        lookalikes,
      );
      expect(await snap(deps, { kind: 'pos', raw: 'Instrutor', lang: 'pt', market: 'br-sp' })).toMatchObject({ decision: 'unmatched', token: null });
      expect((await store.tokens(['pos:instructor'])).size).toBe(0);
    });

    it('never lets an alternative label decide alone: it lists the English labels that share the title’s words, and takes the one chosen', async () => {
      // As in ESCO: "truck driver" is an alternative label of the cargo vehicle driver, and no token is pos:truck-driver.
      const driver: SeedToken = {
        token: 'pos:cargo-vehicle-driver',
        kind: 'pos',
        labelEn: 'cargo vehicle driver',
        labels: [['en', 'cargo vehicle driver', axis(5)], ['en', 'truck driver', near(5, 14, 0.97), 'alternative']],
      };
      /** DeepSeek: "truck driver" among the nearest, then the key of the cargo vehicle driver in the second list, or none. */
      const deepseek = (second: 'driver' | 'none') => (input: Record<string, unknown>) => {
        const user = (input.messages as { role: string; content: string }[])[1]!.content;
        if (!user.includes('share words with')) return reading({ english: 'truck driver', duties: 'drives trucks', specific: true, choice: 'none' });
        const key = /- (c\d+): cargo vehicle driver/.exec(user)?.[1];
        return reading({ english: 'truck driver', duties: 'drives trucks', specific: true, choice: second === 'driver' && key ? key : 'none' });
      };
      const calls: FakeCall[] = [];
      const { deps, store } = await registry({ 'work-embed': embedAnswer({ Caminhoneiro: near(5, 15, 0.3) }), 'work-pivot': deepseek('driver') }, calls, [driver]);
      expect(await snap(deps, { kind: 'pos', raw: 'Caminhoneiro', lang: 'pt', market: 'br-pr' })).toMatchObject({ decision: 'pivot', token: 'pos:cargo-vehicle-driver' });
      expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-pivot', 'work-pivot']);
      const second = (calls[2]!.input as unknown as { messages: { role: string; content: string }[] }).messages[1]!.content;
      expect(second).toContain('The registry\'s occupations whose English labels share words with "truck driver":\n- c0: cargo vehicle driver (matched "truck driver", English)');
      // Chosen nowhere, the title an alternative label holds stays unmatched: a mint would copy the label.
      const none = await registry({ 'work-embed': embedAnswer({ Caminhoneiro: near(5, 15, 0.3) }), 'work-pivot': deepseek('none') }, [], [driver]);
      expect(await snap(none.deps, { kind: 'pos', raw: 'Caminhoneiro', lang: 'pt', market: 'br-pr' })).toMatchObject({ decision: 'unmatched', token: null });
      expect((await none.store.tokens(['pos:truck-driver'])).size).toBe(0);
      // A preferred English label still decides alone, with no second call.
      const own: FakeCall[] = [];
      const plain = await registry({ 'work-embed': embedAnswer({ Caminhoneiro: near(5, 15, 0.3) }), 'work-pivot': reading({ english: 'cargo vehicle driver', duties: 'x', specific: true, choice: 'none' }) }, own, [driver]);
      expect(await snap(plain.deps, { kind: 'pos', raw: 'Caminhoneiro', lang: 'pt' })).toMatchObject({ decision: 'pivot', token: 'pos:cargo-vehicle-driver' });
      expect(own.map((c) => c.op)).toEqual(['work-embed', 'work-pivot']);
      expect((await store.tokens(['pos:truck-driver'])).size).toBe(0);
    });

    it('asks no second list when the caller’s deadline leaves too little time, and leaves the string unmatched', async () => {
      const driver: SeedToken = {
        token: 'pos:cargo-vehicle-driver',
        kind: 'pos',
        labelEn: 'cargo vehicle driver',
        labels: [['en', 'cargo vehicle driver', axis(5)], ['en', 'truck driver', near(5, 14, 0.97), 'alternative']],
      };
      const calls: FakeCall[] = [];
      const { deps } = await registry({ 'work-embed': embedAnswer({ Caminhoneiro: near(5, 15, 0.3) }), 'work-pivot': reading({ english: 'truck driver', duties: 'x', specific: true, choice: 'none' }) }, calls, [driver]);
      // The registry's clock stands still in these tests: a deadline 3 s ahead leaves no room for the second call.
      expect(await snap({ ...deps, deadline: NOW + 3_000 }, { kind: 'pos', raw: 'Caminhoneiro', lang: 'pt' })).toMatchObject({ decision: 'unmatched', token: null });
      expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-pivot']);
      // Under a second left, not even the first call is asked: it is metered as a call that ended without an answer.
      const late: FakeCall[] = [];
      const gone = await registry({ 'work-embed': embedAnswer({ Caminhoneiro: near(5, 15, 0.3) }), 'work-pivot': reading({ english: 'truck driver', duties: 'x', specific: true, choice: 'none' }) }, late, [driver]);
      const out = await snap({ ...gone.deps, deadline: NOW + 500 }, { kind: 'pos', raw: 'Caminhoneiro', lang: 'pt' });
      expect(out).toMatchObject({ decision: 'unmatched', token: null });
      expect(late.map((c) => c.op)).toEqual(['work-embed']);
      expect(out.calls.filter((c) => c.op === 'work-pivot')).toMatchObject([{ ok: false }]);
    });

    it('mints nothing when a second list was found but its call failed: a label it holds may still be the one', async () => {
      // As in ESCO: the fuel station seller holds "gas station salesperson"; DeepSeek reads a Brazilian "Frentista" as a gas station attendant.
      const seller: SeedToken = {
        token: 'pos:fuel-station-specialised-seller',
        kind: 'pos',
        labelEn: 'fuel station specialised seller',
        labels: [['en', 'fuel station specialised seller', axis(9)], ['en', 'gas station salesperson', near(9, 14, 0.9), 'alternative']],
      };
      const firstThenDown = (input: Record<string, unknown>) => {
        const user = (input.messages as { role: string; content: string }[])[1]!.content;
        if (user.includes('share words with')) throw new Error('down');
        return reading({ english: 'gas station attendant', duties: 'fuels cars', specific: true, choice: 'none' });
      };
      const calls: FakeCall[] = [];
      const { deps, store } = await registry({ 'work-embed': embedAnswer({ Frentista: near(1, 11, 0.3) }), 'work-pivot': firstThenDown }, calls, [seller]);
      const out = await snap(deps, { kind: 'pos', raw: 'Frentista', lang: 'pt', market: 'br-mg' });
      expect(out).toMatchObject({ decision: 'unmatched', token: null });
      expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-pivot', 'work-pivot']);
      expect(out.calls.filter((c) => c.op === 'work-pivot').map((c) => c.ok)).toEqual([true, false]);
      expect((await store.tokens(['pos:gas-station-attendant'])).size).toBe(0);
      expect(await store.tokensByLabel(labelNorm('Frentista'), 'pos', ['pt'])).toEqual([]);
    });

    it('mints a title no label holds when the second list has nothing, and tries a call Workers AI refused for its rate again', async () => {
      let refused = 0;
      const calls: FakeCall[] = [];
      const busy = () => {
        if (refused++ === 0) throw new Error('Workers AI @cf/deepseek-ai/deepseek-v4.1-flash-1017 answered 429: inference request per min rate reached');
        return reading({ english: 'pastry chef', duties: 'makes pastries', specific: true, choice: 'none' });
      };
      const { deps, store } = await registry({ 'work-embed': embedAnswer({ Confeiteiro: near(1, 11, 0.3) }), 'work-pivot': busy }, calls);
      expect(await snap(deps, { kind: 'pos', raw: 'Confeiteiro', lang: 'pt', market: 'br-sp' })).toMatchObject({ decision: 'minted', token: 'pos:pastry-chef' });
      expect(refused).toBe(2);
      expect(calls.filter((c) => c.op === 'work-pivot')).toHaveLength(2);
      expect((await store.tokens(['pos:pastry-chef'])).get('pos:pastry-chef')).toMatchObject({ status: 'pending' });
    }, 10_000);

    it('reads with reasoning off at temperature 0, and at low or high with room to think', () => {
      const model = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
      const ask = (effort: 'none' | 'low' | 'high') => pivotRequest(model, 'pos', 'An occupation written in Portuguese by a worker or a hirer:\nEncanador', 'Encanador', [], 'title', effort);
      expect(ask('none')).toMatchObject({ reasoning_effort: 'none', temperature: 0, max_completion_tokens: 1_500 });
      expect(ask('low')).toMatchObject({ reasoning_effort: 'low', max_completion_tokens: 6_000 });
      expect(ask('low')).not.toHaveProperty('temperature');
      expect(ask('high')).toMatchObject({ reasoning_effort: 'high', max_completion_tokens: 16_000 });
      expect(pivotRequest('@cf/openai/gpt-oss-120b', 'pos', 's', 'r', [], 'title', 'none')).toMatchObject({ reasoning_effort: 'low', max_tokens: 6_000 });
    });

    it('reads only a key it showed, and an answer out of shape as none', () => {
      const entries = [{ token: 'pos:plumber', labelEn: 'plumber', matched: 'Canalizador', matchedLang: 'pt' }];
      const model = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
      expect(readPivot(model, jsonModeResult({ english: 'plumber', duties: 'x', specific: true, choice: 'c0' }), entries)).toEqual({ english: 'plumber', choice: entries[0] });
      expect(readPivot(model, jsonModeResult({ english: 'plumber', duties: 'x', specific: true, choice: 'c3' }), entries)).toEqual({ english: 'plumber', choice: null });
      expect(readPivot(model, jsonModeResult({ english: 'Teacher', duties: 'x', specific: false, choice: 'none' }), entries)).toEqual({ english: null, choice: null });
      // Words that fit several occupations choose none either, so a generic word never becomes a candidate's alias.
      expect(readPivot(model, jsonModeResult({ english: 'assistant', duties: 'x', specific: false, choice: 'c0' }), entries)).toEqual({ english: null, choice: null });
      // A fenced answer reads as `parse.ts` reads one.
      expect(readPivot(model, { choices: [{ message: { content: '```json\n{"english":"plumber","duties":"x","specific":true,"choice":"c0"}\n```' } }] }, entries)).toEqual({ english: 'plumber', choice: entries[0] });
      expect(readPivot(model, { choices: [{ message: { content: 'not json' } }] }, entries)).toBeNull();
      expect(reasoningPivot(model) && !reasoningPivot('@cf/meta/llama-3.3-70b-instruct-fp8-fast')).toBe(true);
    });

    it('reads a hirer’s whole request for the fallback, naming a token without minting or keeping an alias', async () => {
      const calls: FakeCall[] = [];
      const { deps, store } = await registry({ 'work-pivot': reading({ english: 'plumber', duties: 'fixes pipes', specific: true, choice: 'none' }) }, calls, lookalikes);
      const shown = [{ token: 'pos:assayer', labelEn: 'assayer', matched: 'Ensaiador', matchedLang: 'pt' }];
      const out = await requestFallback(deps, { request: 'Preciso de um encanador agora na minha casa', lang: 'pt', region: 'br-sp', candidates: shown });
      expect(out).toMatchObject({ token: { token: 'pos:plumber' }, english: 'plumber' });
      expect(out.calls.map((c) => c.op)).toEqual(['work-pivot']);
      const req = calls[0]!.input as unknown as { messages: { role: string; content: string }[] };
      expect(req.messages[1]!.content).toBe(
        'A request for work written in Brazilian Portuguese by someone hiring in Brazil (br-sp):\nPreciso de um encanador agora na minha casa\n\nThe registry\'s nearest occupations:\n- c0: assayer (matched "Ensaiador", Portuguese)',
      );
      expect(req.messages[0]!.content).toContain('You read requests for work as the person who wrote them means them.');
      // A hirer's words never become an alias, and nothing is minted.
      expect(await store.tokensByLabel(labelNorm('Preciso de um encanador agora na minha casa'), 'pos', ['pt'])).toEqual([]);
      const chose = await registry({ 'work-pivot': reading({ english: 'x', duties: 'x', specific: true, choice: 'c0' }) }, [], lookalikes);
      expect((await requestFallback(chose.deps, { request: 'Preciso de um ensaiador', lang: 'pt', candidates: shown })).token?.token).toBe('pos:assayer');
    });
  });

  it('shows a national layer’s label with its region, a label of no language with none, and the US layer’s import keeps its questions', async () => {
    const calls: FakeCall[] = [];
    // An O*NET title the US layer placed on the cargo vehicle driver: its vector names the region (`national.ts`).
    const driver: SeedToken = { token: 'pos:cargo-vehicle-driver', kind: 'pos', labelEn: 'cargo vehicle driver', labels: [['en', 'cargo vehicle driver', axis(24)]] };
    const { deps, index } = await registry({ 'work-embed': embedAnswer({ 'Tractor-Trailer Driver': toward([25, 0.9]) }), 'work-adjudicate': clef('c0', 0.9) }, calls, [driver]);
    await index.upsert([{ id: 'lonet-truck-driver', values: axis(25), metadata: { token: 'pos:cargo-vehicle-driver', kind: 'pos', lang: 'en', label: 'Truck Driver', source: 'esco', region: 'us', layer: 'onet' } }]);
    const out = await snap(deps, { kind: 'pos', raw: 'Tractor-Trailer Driver', lang: 'en', market: 'us-tx' });
    expect(out).toMatchObject({ decision: 'chosen', token: 'pos:cargo-vehicle-driver' });
    expect(out.candidates[0]).toMatchObject({ matched: 'Truck Driver', matchedLang: 'en', matchedRegion: 'us' });
    const asked = calls.find((c) => c.op === 'work-adjudicate')!.input as unknown as Asked;
    expect(asked.state).toBe('An occupation written in American English by a worker in the United States (us-tx):\nTractor-Trailer Driver');
    expect(asked.questions.match.criteria.c0).toBe('cargo vehicle driver (matched "Truck Driver", American English)');

    const shown: Candidate[] = [
      { token: 'pos:life-coach', labelEn: 'life coach', matched: 'coach', matchedLang: 'es', score: 0.9 },
      { token: 'pos:welder', labelEn: 'welder', matched: 'pipe welder', matchedLang: null, score: 0.8 },
      { token: 'pos:plumber', labelEn: 'plumber', matched: 'plumber', matchedLang: 'en', score: 0.7 },
      { token: 'pos:pipefitter', labelEn: 'pipefitter', matched: 'ayudante de tubero', matchedLang: 'es', matchedRegion: 'co', score: 0.66 },
      { token: 'pos:fitter', labelEn: 'fitter', matched: 'Monteur', matchedLang: 'de', matchedRegion: 'de-by', score: 0.65 },
    ];
    expect(criteriaOf(adjudicationQuestions('pos', shown, { labelLocales: true }))).toEqual({
      c0: 'life coach (matched "coach", Spanish)',
      c1: 'welder (matched "pipe welder")',
      c2: 'plumber',
      c3: 'pipefitter (matched "ayudante de tubero", Spanish, Colombia)',
      c4: 'fitter (matched "Monteur", de, de-by)',
      none: 'None of these: a different occupation',
    });
    // The US layer's import (`onet.ts`) asks without them, as it was calibrated on 2026-10-25.
    expect(criteriaOf(adjudicationQuestions('pos', shown)).c0).toBe('life coach (matched "coach")');
  });

  it('decides nothing by the market without a model: the exact label and τ_auto read the same languages with one or without', async () => {
    const officer: SeedToken = { token: 'pos:air-force-officer', kind: 'pos', labelEn: 'air force officer', labels: [['en', 'air force officer', axis(5)], ['es', 'instructor', axis(14), 'alternative']] };
    for (const market of [undefined, 'mx-cmx', 'us-tx', 'br-sp']) {
      const calls: FakeCall[] = [];
      const { deps } = await registry(
        { 'work-embed': embedAnswer({ 'Plomero Oficial': near(1, 9, 0.99), Instructor: near(14, 16, 0.97) }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'instructor' }) },
        calls,
        [officer],
      );
      const m = market ? { market } : {};
      // ESCO's Spanish label decides a Spanish string from any market: the locale is not its fix, and no curated list will be (workspace OD-28).
      expect(await snap(deps, { kind: 'pos', raw: 'Instructor', lang: 'es', ...m }), market).toMatchObject({ decision: 'label', token: 'pos:air-force-officer' });
      expect(await snap(deps, { kind: 'pos', raw: 'Plomero Oficial', lang: 'es', ...m }), market).toMatchObject({ decision: 'auto', token: 'pos:plumber' });
      expect(calls.map((c) => c.op), market).toEqual(['work-embed']);
      // Another language's label at τ_auto goes to Clef from every market.
      expect(await snap(deps, { kind: 'pos', raw: 'Instructor', lang: 'en', ...m }), market).toMatchObject({ decision: 'minted', token: 'pos:instructor' });
      expect(calls.map((c) => c.op), market).toEqual(['work-embed', 'work-embed', 'work-adjudicate', 'work-pivot']);
    }
  });

  it('fails closed with a market as without: no Clef answer, a bad pivot or no embedding is no token, an answer below the floor never mints, nor does a hirer or a certificate', async () => {
    const m = { market: 'br-sp' };
    for (const answer of [new Error('down'), { answers: {} }]) {
      const calls: FakeCall[] = [];
      const { deps } = await registry({ 'work-embed': embedAnswer({ Encanador: encanador }), 'work-adjudicate': answer, 'work-pivot': jsonModeResult({ english: 'plumber' }) }, calls, lookalikes);
      expect(await snap(deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', ...m })).toMatchObject({ decision: 'unmatched', token: null });
      expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate']);
    }
    for (const [english, expected] of [
      ['plumber', { decision: 'pivot', token: 'pos:plumber' }],
      ['pipe layer', { decision: 'unmatched', token: null }],
    ] as const) {
      const { deps, store } = await registry({ 'work-embed': embedAnswer({ Encanador: encanador }), 'work-adjudicate': clef('none', 0.4), 'work-pivot': jsonModeResult({ english }) }, [], lookalikes);
      expect(await snap(deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', ...m }), english).toMatchObject(expected);
      expect((await store.tokens(['pos:pipe-layer'])).size, english).toBe(0);
    }
    const hirer = await registry({ 'work-embed': embedAnswer({ Encanador: encanador }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'plumber' }) }, [], lookalikes);
    expect(await snap(hirer.deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', mint: false, ...m })).toMatchObject({ decision: 'unmatched', token: null });
    const badPivot = await registry({ 'work-embed': embedAnswer({ Encanador: encanador }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'pos:plumber!' }) }, [], lookalikes);
    expect(await snap(badPivot.deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', ...m })).toMatchObject({ decision: 'unmatched', token: null });
    const down = await registry({ 'work-embed': new Error('down') }, [], lookalikes);
    expect(await snap(down.deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', ...m })).toMatchObject({ decision: 'unmatched', token: null });
    const cert = await registry({ 'work-embed': embedAnswer({ 'TWIC card': near(4, 13, 0.7) }), 'work-adjudicate': clef('none', 0.95) });
    expect(await snap(cert.deps, { kind: 'cert', raw: 'TWIC card', lang: 'en', market: 'us-tx' })).toMatchObject({ decision: 'unmatched', token: null });
    expect((await cert.store.tokensByLabel('twic card', 'cert')).length).toBe(0);
  });

  it('keeps the market out of the registry: a decision keeps the string’s language, and an alias or a mint no region', async () => {
    const { deps, db } = await registry({ 'work-embed': embedAnswer({ Encanador: encanador }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'plumber' }) }, [], lookalikes);
    expect(await snap(deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', market: 'br-sp' })).toMatchObject({ decision: 'pivot', token: 'pos:plumber' });
    const decisions = db.sqlite.prepare('SELECT * FROM registry_decisions').all();
    const observed = db.sqlite.prepare("SELECT * FROM registry_labels WHERE kind = 'observed'").all();
    expect(decisions).toMatchObject([{ raw: 'Encanador', lang: 'pt', decision: 'pivot', token: 'pos:plumber' }]);
    expect(observed).toMatchObject([{ token: 'pos:plumber', lang: 'pt', label: 'Encanador', region: null, source: null }]);
    expect(JSON.stringify([decisions, observed])).not.toMatch(/br-sp|Brazil/);

    const minted = await registry({ 'work-embed': embedAnswer({ Confeiteiro: near(1, 11, 0.62), 'pastry chef': axis(12) }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'pastry chef' }) });
    expect(await snap(minted.deps, { kind: 'pos', raw: 'Confeiteiro', lang: 'pt', market: 'br-sp' })).toMatchObject({ decision: 'minted', token: 'pos:pastry-chef' });
    const vectors = [...minted.index.vectors.values()].filter((v) => v.metadata.token === 'pos:pastry-chef');
    expect(vectors).toHaveLength(2);
    expect(JSON.stringify([vectors.map((v) => v.metadata), minted.db.sqlite.prepare('SELECT * FROM registry_labels WHERE token = ?').all('pos:pastry-chef')])).not.toMatch(/br-sp|Brazil|region":"/);
  });
});

describe('the English pivot in the band (workspace decision 0018, amendment proposed 2026-10-30)', () => {
  // As in ESCO v1.2.1: its Spanish gives "oficial de máquinas" to the marine mechanic, and a Brazilian "Terceiro
  // Oficial de Máquinas", a marine engineer, lands near it and a Portuguese machine operator, far from the marine engineer.
  const ships: SeedToken[] = [
    { token: 'pos:marine-mechanic', kind: 'pos', labelEn: 'marine mechanic', labels: [['en', 'marine mechanic', axis(40)], ['es', 'oficial de máquinas', axis(41), 'alternative']] },
    { token: 'pos:machine-operator', kind: 'pos', labelEn: 'machine operator', labels: [['en', 'machine operator', axis(42)], ['pt', 'Operador de máquinas', axis(43), 'alternative']] },
    { token: 'pos:marine-engineer', kind: 'pos', labelEn: 'marine engineer', labels: [['en', 'marine engineer', axis(44)], ['en', 'ship engineer', axis(45), 'alternative']] },
  ];
  /** A unit vector at these cosines to these axes, the rest along axis 59. */
  const toward = (...parts: [axis: number, cos: number][]) => {
    const v = new Array<number>(1024).fill(0);
    for (const [a, cos] of parts) v[a] = cos;
    v[59] = Math.sqrt(Math.max(0, 1 - parts.reduce((s, [, cos]) => s + cos * cos, 0)));
    return v;
  };
  // The nearest five: the marine mechanic (0.75, its Spanish label), the machine operator (0.62), then SEED's three occupations; the marine engineer is sixth.
  const terceiro = toward([41, 0.75], [43, 0.62], [0, 0.1], [1, 0.1], [2, 0.1]);
  const raw = 'Terceiro Oficial de Máquinas';
  const input = { kind: 'pos', raw, lang: 'pt', market: 'br-rj' } as const;
  const on = (deps: RegistryDeps): RegistryDeps => ({ ...deps, pivotBand: true });
  /** The amendment was built and measured with the pivot on llama, whose English name reaches any English label; the reading on DeepSeek has tests of its own. */
  const llamaRegistry = (responses: FakeResponses = {}, calls: FakeCall[] = [], extra: SeedToken[] = []) => registry(responses, calls, extra, { 'work-pivot': LLAMA });
  type Asked = { state: string; questions: { match: { criteria: Record<string, string> } } };
  const asked = (calls: FakeCall[]) => calls.find((c) => c.op === 'work-adjudicate')!.input as unknown as Asked;
  /** A pivot that answers only when cancelled, so a snap that waited for it would never end. */
  const hanging = (seen: { signal?: AbortSignal }) => (_input: Record<string, unknown>, call: { signal?: AbortSignal }) => {
    seen.signal = call.signal;
    return new Promise((_, reject) => call.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true }));
  };

  it('shows Clef the English name’s token after the nearest five, as the name’s match, and takes Clef’s pick of it', async () => {
    const calls: FakeCall[] = [];
    const { deps, db, decisions } = await llamaRegistry(
      { 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': clef('c5', 0.86), 'work-pivot': jsonModeResult({ english: 'ship engineer' }) },
      calls,
      ships,
    );
    const out = await snap(on(deps), input);
    expect(out).toMatchObject({ decision: 'chosen', token: 'pos:marine-engineer', labelEn: 'marine engineer', probability: 0.86 });
    expect(out.pivot).toEqual({ english: 'ship engineer', token: 'pos:marine-engineer', added: true });
    // The pivot is asked before the embedding, so the two run together; the snap reads it in the band, before Clef.
    expect(calls.map((c) => c.op)).toEqual(['work-pivot', 'work-embed', 'work-adjudicate']);
    expect(out.calls.map((c) => c.op)).toEqual(['work-embed', 'work-pivot', 'work-adjudicate']);
    // The nearest five, then the name's token as the English name's match: Clef still answers by key.
    expect(out.candidates.map((c) => c.token)).toEqual(['pos:marine-mechanic', 'pos:machine-operator', 'pos:electrician', 'pos:plumber', 'pos:welder']);
    const q = asked(calls);
    expect(q.state).toBe(`An occupation written in Brazilian Portuguese by a worker in Brazil (br-rj):\n${raw}`);
    expect(q.questions.match.criteria).toMatchObject({
      c0: 'marine mechanic (matched "oficial de máquinas", Spanish)',
      c5: 'marine engineer (matched "ship engineer", English)',
      none: 'None of these: a different occupation',
    });
    expect(Object.keys(q.questions.match.criteria)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'none']);
    // The pivot reads the band's state, as at step 3.
    const pivoted = calls.find((c) => c.op === 'work-pivot')!.input as { messages: { role: string; content: string }[] };
    expect(pivoted.messages.find((m) => m.role === 'user')!.content).toBe(q.state);
    // The decision keeps the nearest five's cosines and the name's token with the English name, no cosine.
    expect(decisions()).toEqual([{ decision: 'chosen', token: 'pos:marine-engineer', specialization: 0, probability: 0.86, raw }]);
    const recorded = JSON.parse((db.sqlite.prepare('SELECT candidates FROM registry_decisions').get() as { candidates: string }).candidates) as unknown[];
    expect(recorded).toHaveLength(6);
    expect(recorded[0]).toEqual({ token: 'pos:marine-mechanic', score: 0.75 });
    expect(recorded[5]).toEqual({ token: 'pos:marine-engineer', pivot: 'ship engineer' });
    // The string is a Portuguese alias of the marine engineer now: the next snap needs no model.
    calls.length = 0;
    expect(await snap(on(deps), { ...input, raw: 'terceiro oficial de maquinas' })).toMatchObject({ decision: 'label', token: 'pos:marine-engineer' });
    expect(calls).toEqual([]);
  });

  it('adds nothing when the nearest five hold the name’s token, and never shows a token twice', async () => {
    const calls: FakeCall[] = [];
    const { deps } = await llamaRegistry(
      { 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': clef('c0', 0.8), 'work-pivot': jsonModeResult({ english: 'marine mechanic' }) },
      calls,
      ships,
    );
    const out = await snap(on(deps), input);
    expect(out).toMatchObject({ decision: 'chosen', token: 'pos:marine-mechanic' });
    expect(out.pivot).toEqual({ english: 'marine mechanic', token: 'pos:marine-mechanic', added: false });
    expect(Object.keys(asked(calls).questions.match.criteria)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'none']);
  });

  it('reads a name several tokens hold as step 3 does: the token of its slug, or no entry', async () => {
    // As in ESCO: "porter" is an English label of the hotel porter and the hospital porter, and no token is pos:porter.
    const porters: SeedToken[] = [
      { token: 'pos:hotel-porter', kind: 'pos', labelEn: 'hotel porter', labels: [['en', 'hotel porter', axis(46)], ['en', 'porter', axis(47), 'alternative']] },
      { token: 'pos:hospital-porter', kind: 'pos', labelEn: 'hospital porter', labels: [['en', 'hospital porter', axis(48)], ['en', 'porter', axis(49), 'alternative']] },
    ];
    const calls: FakeCall[] = [];
    const none = await llamaRegistry(
      { 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': clef('c0', 0.8), 'work-pivot': jsonModeResult({ english: 'porter' }) },
      calls,
      [...ships, ...porters],
    );
    const out = await snap(on(none.deps), input);
    expect(out).toMatchObject({ decision: 'chosen', token: 'pos:marine-mechanic' });
    expect(out.pivot).toEqual({ english: 'porter', token: null, added: false });
    expect(Object.keys(asked(calls).questions.match.criteria)).toHaveLength(6);

    // ESCO also gives "electrician" to the domestic electrician; the slug names pos:electrician, which the nearest five hold.
    const domestic: SeedToken = { token: 'pos:domestic-electrician', kind: 'pos', labelEn: 'domestic electrician', labels: [['en', 'domestic electrician', axis(50)], ['en', 'electrician', axis(51), 'alternative']] };
    const slugged = await llamaRegistry(
      { 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': clef('c2', 0.7), 'work-pivot': jsonModeResult({ english: 'electrician' }) },
      [],
      [...ships, domestic],
    );
    const viaSlug = await snap(on(slugged.deps), input);
    expect(viaSlug.pivot).toEqual({ english: 'electrician', token: 'pos:electrician', added: false });
    expect(viaSlug).toMatchObject({ decision: 'chosen', token: 'pos:electrician' });
  });

  it('refuses the name’s token on Clef’s none at its floor, shown after the five or among them: no mint, no alias', async () => {
    for (const [english, refused] of [
      ['ship engineer', 'pos:marine-engineer'],
      ['marine mechanic', 'pos:marine-mechanic'],
    ] as const) {
      const calls: FakeCall[] = [];
      const { deps, db, store, decisions } = await llamaRegistry(
        { 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english }) },
        calls,
        ships,
      );
      const out = await snap(on(deps), input);
      expect(out, english).toMatchObject({ decision: 'unmatched', token: null, probability: 0.9 });
      expect(out.pivot?.token, english).toBe(refused);
      expect(calls.map((c) => c.op), english).toEqual(['work-pivot', 'work-embed', 'work-adjudicate']);
      expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM registry_tokens WHERE source = 'emergent'").get(), english).toEqual({ n: 0 });
      expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM registry_labels WHERE kind = 'observed'").get(), english).toEqual({ n: 0 });
      expect((await store.tokensByLabel(labelNorm(raw), 'pos', ['pt'])).length, english).toBe(0);
      expect(decisions(), english).toEqual([{ decision: 'unmatched', token: null, specialization: 0, probability: 0.9, raw }]);
    }
    // Off, the same answers take the token at step 3, as before.
    const off = await llamaRegistry({ 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'ship engineer' }) }, [], ships);
    expect(await snap(off.deps, input)).toMatchObject({ decision: 'pivot', token: 'pos:marine-engineer' });
  });

  it('mints on Clef’s none when the name names no token, and asks the pivot once', async () => {
    const calls: FakeCall[] = [];
    const { deps, store } = await llamaRegistry(
      { 'work-embed': embedAnswer({ [raw]: terceiro, 'third engineer officer': axis(52) }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'third engineer officer' }) },
      calls,
      ships,
    );
    const out = await snap(on(deps), input);
    expect(out).toMatchObject({ decision: 'minted', token: 'pos:third-engineer-officer' });
    expect(out.pivot).toEqual({ english: 'third engineer officer', token: null, added: false });
    expect(calls.map((c) => c.op)).toEqual(['work-pivot', 'work-embed', 'work-adjudicate', 'work-embed']);
    expect((await store.tokens(['pos:third-engineer-officer'])).get('pos:third-engineer-officer')).toMatchObject({ source: 'emergent', status: 'pending' });
  });

  it('leaves the name to step 3 on an answer under the floor, which reads the same call and never mints', async () => {
    const calls: FakeCall[] = [];
    const { deps } = await llamaRegistry(
      { 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': clef('c0', 0.3), 'work-pivot': jsonModeResult({ english: 'ship engineer' }) },
      calls,
      ships,
    );
    const out = await snap(on(deps), input);
    expect(out).toMatchObject({ decision: 'pivot', token: 'pos:marine-engineer', probability: null });
    expect(out.pivot).toEqual({ english: 'ship engineer', token: 'pos:marine-engineer', added: true });
    expect(calls.filter((c) => c.op === 'work-pivot')).toHaveLength(1);
    const undecided = await llamaRegistry(
      { 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': clef('c0', 0.3), 'work-pivot': jsonModeResult({ english: 'third engineer officer' }) },
      [],
      ships,
    );
    expect(await snap(on(undecided.deps), input)).toMatchObject({ decision: 'unmatched', token: null, probability: 0.3 });
    expect((await undecided.store.tokens(['pos:third-engineer-officer'])).size).toBe(0);
  });

  it('below the band, takes the name as step 3 always has, from a call that ran while the string was embedded', async () => {
    const calls: FakeCall[] = [];
    const { deps } = await llamaRegistry({ 'work-embed': embedAnswer({ Caminhoneiro: toward([40, 0.3]) }), 'work-pivot': jsonModeResult({ english: 'ship engineer' }) }, calls, ships);
    const out = await snap(on(deps), { kind: 'pos', raw: 'Caminhoneiro', lang: 'pt', market: 'br-pr' });
    expect(out).toMatchObject({ decision: 'pivot', token: 'pos:marine-engineer' });
    expect(out.pivot).toEqual({ english: 'ship engineer', token: 'pos:marine-engineer', added: false });
    expect(calls.map((c) => c.op)).toEqual(['work-pivot', 'work-embed']);
  });

  it('cancels the pivot on a τ_auto take through the string’s own label, never waits for it, and meters it', async () => {
    const pivotCall: { signal?: AbortSignal } = {};
    const logs: Record<string, unknown>[] = [];
    const { deps } = await llamaRegistry({ 'work-embed': embedAnswer({ 'Eletricista Industrial': near(0, 10, 0.97) }), 'work-pivot': hanging(pivotCall) });
    const out = await snap({ ...on(deps), log: (e) => logs.push(e) }, { kind: 'pos', raw: 'Eletricista Industrial', lang: 'pt', market: 'br-sp' });
    expect(out).toMatchObject({ decision: 'auto', token: 'pos:electrician' });
    expect(out.pivot).toBeUndefined();
    expect(pivotCall.signal?.aborted).toBe(true);
    const metered = out.calls.find((c) => c.op === 'work-pivot')!;
    expect(metered).toMatchObject({ ok: false });
    expect(metered.usage.tokensIn).toBeGreaterThan(0);
    // A call the snap cancelled is no failure of the model's.
    await new Promise((r) => setTimeout(r, 0));
    expect(logs.filter((e) => e.event === 'work_pivot_failed')).toEqual([]);
  });

  it('meters a pivot that answered before a τ_auto take as it answered, not as cancelled', async () => {
    const { deps } = await llamaRegistry({ 'work-embed': embedAnswer({ 'Eletricista Industrial': near(0, 10, 0.97) }), 'work-pivot': jsonModeResult({ english: 'industrial electrician' }) });
    const out = await snap(on(deps), { kind: 'pos', raw: 'Eletricista Industrial', lang: 'pt', market: 'br-sp' });
    expect(out).toMatchObject({ decision: 'auto', token: 'pos:electrician' });
    const metered = out.calls.filter((c) => c.op === 'work-pivot');
    expect(metered).toHaveLength(1);
    // The model's own usage, its output tokens included, not the estimate of a call that never answered.
    expect(metered[0]).toMatchObject({ ok: true });
    expect(metered[0]!.usage.tokensOut).toBeGreaterThan(0);
  });

  it('falls back to the band as before when the pivot fails or names nothing valid, and asks it no second time', async () => {
    for (const failure of [new Error('down'), jsonModeResult({ english: 'pos:marine-engineer!' })]) {
      const why = failure instanceof Error ? 'thrown' : 'invalid';
      const calls: FakeCall[] = [];
      const picked = await llamaRegistry({ 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': clef('c0', 0.8), 'work-pivot': failure }, calls, ships);
      const out = await snap(on(picked.deps), input);
      expect(out, why).toMatchObject({ decision: 'chosen', token: 'pos:marine-mechanic' });
      expect(out.pivot, why).toBeUndefined();
      expect(Object.keys(asked(calls).questions.match.criteria), why).toHaveLength(6);
      // A thrown call is metered as unanswered; an invalid name came from an answered call, read and refused.
      expect(out.calls.find((c) => c.op === 'work-pivot'), why).toMatchObject({ ok: why === 'invalid' });
      // Clef's none: as before when the pivot fails, no token; nothing asks the pivot again.
      const refusedCalls: FakeCall[] = [];
      const refused = await llamaRegistry({ 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': failure }, refusedCalls, ships);
      expect(await snap(on(refused.deps), input), why).toMatchObject({ decision: 'unmatched', token: null });
      expect(refusedCalls.filter((c) => c.op === 'work-pivot'), why).toHaveLength(1);
    }
  });

  it('fails closed, and meters the pivot whatever ends the snap', async () => {
    // No embedding: no token, the pivot cancelled and metered.
    const pivotCall: { signal?: AbortSignal } = {};
    const down = await llamaRegistry({ 'work-embed': new Error('down'), 'work-pivot': hanging(pivotCall) }, [], ships);
    const out = await snap(on(down.deps), input);
    expect(out).toMatchObject({ decision: 'unmatched', token: null });
    expect(out.calls.map((c) => [c.op, c.ok])).toEqual([
      ['work-embed', false],
      ['work-pivot', false],
    ]);
    expect(pivotCall.signal?.aborted).toBe(true);
    // Clef down: no token, whatever the pivot named.
    const clefDown = await llamaRegistry({ 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-adjudicate': new Error('down'), 'work-pivot': jsonModeResult({ english: 'ship engineer' }) }, [], ships);
    expect(await snap(on(clefDown.deps), input)).toMatchObject({ decision: 'unmatched', token: null });
    // The index down: the error carries the embedding and the cancelled pivot, so the route still meters both.
    const indexDown = await llamaRegistry({ 'work-embed': embedAnswer({ [raw]: terceiro }), 'work-pivot': hanging({}) }, [], ships);
    indexDown.index.query = async () => {
      throw new Error('vectorize down');
    };
    const err = await snap(on(indexDown.deps), input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkCallsError);
    expect((err as WorkCallsError).calls.map((c) => c.op)).toEqual(['work-embed', 'work-pivot']);
  });

  it('keeps today’s rules: a hirer’s words, a certificate and an English string never ask before the band, nor does any string when it is off', async () => {
    const cases: { why: string; deps: (d: RegistryDeps) => RegistryDeps; input: SnapInput; ops: string[]; decision: string }[] = [
      { why: 'a hirer’s words', deps: on, input: { ...input, mint: false }, ops: ['work-embed', 'work-adjudicate'], decision: 'unmatched' },
      { why: 'a certificate', deps: on, input: { kind: 'cert', raw: 'BOSIET com CA-EBS', lang: 'pt' }, ops: ['work-embed', 'work-adjudicate'], decision: 'unmatched' },
      { why: 'an English string', deps: on, input: { kind: 'pos', raw, lang: 'en', market: 'us-tx' }, ops: ['work-embed', 'work-adjudicate', 'work-pivot'], decision: 'pivot' },
      { why: 'off', deps: (d) => d, input, ops: ['work-embed', 'work-adjudicate', 'work-pivot'], decision: 'pivot' },
    ];
    for (const c of cases) {
      const calls: FakeCall[] = [];
      const { deps } = await llamaRegistry(
        { 'work-embed': embedAnswer({ [raw]: terceiro, 'BOSIET com CA-EBS': near(4, 13, 0.8) }), 'work-adjudicate': clef('none', 0.9), 'work-pivot': jsonModeResult({ english: 'ship engineer' }) },
        calls,
        ships,
      );
      expect(await snap(c.deps(deps), c.input), c.why).toMatchObject({ decision: c.decision });
      expect(calls.map((x) => x.op), c.why).toEqual(c.ops);
      // Clef is shown the nearest candidates only.
      expect(JSON.stringify(asked(calls)), c.why).not.toContain('ship engineer');
    }
  });

  it('asks the pivot beside the client’s query vector, with no embedding of the plane’s', async () => {
    const calls: FakeCall[] = [];
    const { deps } = await llamaRegistry({ 'work-adjudicate': clef('c5', 0.9), 'work-pivot': jsonModeResult({ english: 'marine engineer' }) }, calls, ships);
    const out = await snap(on(deps), { ...input, vectors: { query: terceiro } });
    expect(out).toMatchObject({ decision: 'chosen', token: 'pos:marine-engineer' });
    expect(calls.map((c) => c.op)).toEqual(['work-pivot', 'work-adjudicate']);
    // The name is the token's own English name, so the entry shows it alone.
    expect(asked(calls).questions.match.criteria.c5).toBe('marine engineer');
  });
});

describe('embedTexts', () => {
  const answer = (dims: number) => () => ({ shape: [1, dims], data: [new Array<number>(dims).fill(0.01)] });

  it("accepts the pinned model's vector size and fails closed on any other", async () => {
    const gemma = fakeInference({ 'work-embed': answer(768) }, [], { 'work-embed': '@cf/google/embeddinggemma-300m' });
    expect((await embedTexts(gemma, ['plumber'], { role: 'query' })).ok).toBe(true);
    expect((await embedTexts(fakeInference({ 'work-embed': answer(1024) }), ['plumber'], { role: 'query' })).ok).toBe(true);
    // bge-m3's indexes hold 1024 dimensions: a 768-dimension answer under that pin is a bad shape.
    expect((await embedTexts(fakeInference({ 'work-embed': answer(768) }), ['plumber'], { role: 'query' })).ok).toBe(false);
    const unknown = fakeInference({ 'work-embed': answer(1024) }, [], { 'work-embed': '@cf/some/other-model' });
    expect((await embedTexts(unknown, ['plumber'], { role: 'query' })).ok).toBe(false);
    expect(EMBED_DIMS_BY_MODEL['@cf/baai/bge-m3']).toBe(1024);
  });

  it("sends EmbeddingGemma its prompt for the role, and bge-m3 the texts as they are", async () => {
    const calls: FakeCall[] = [];
    const sent = () => calls.map((c) => c.input.text);
    const many = (dims: number) => (input: Record<string, unknown>) => ({ data: (input.text as string[]).map(() => new Array<number>(dims).fill(0.01)) });
    const gemma = fakeInference({ 'work-embed': many(768) }, calls, { 'work-embed': '@cf/google/embeddinggemma-300m' });
    await embedTexts(gemma, ['Plomero'], { role: 'query' });
    await embedTexts(gemma, ['plumber', 'pipe fitter'], { role: 'document' });
    expect(sent()).toEqual([['task: search result | query: Plomero'], ['title: none | text: plumber', 'title: none | text: pipe fitter']]);
    calls.length = 0;
    await embedTexts(fakeInference({ 'work-embed': many(1024) }, calls), ['Plomero'], { role: 'query' });
    await embedTexts(fakeInference({ 'work-embed': many(1024) }, calls), ['plumber'], { role: 'document' });
    expect(sent()).toEqual([['Plomero'], ['plumber']]);
    expect(EMBED_PROMPTS_BY_MODEL['@cf/baai/bge-m3']).toBeUndefined();
  });
});
