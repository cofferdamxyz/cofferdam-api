// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Cofferdam layer (workspace decisions 0075 and 0119): generated and
 * corrected labels never decide without a model, a label's state, the
 * corrections and their marks, Clef's choice of change, the review queue, and
 * a generated batch's load and withdrawal, on node:sqlite with the real
 * migrations and an in-memory index.
 */

import { describe, expect, it } from 'vitest';

import {
  applyChange,
  correctionDay,
  correctionMark,
  countryOf,
  D1LayerStore,
  decideChange,
  eligibleCorrection,
  generatedMetadataLine,
  generatedSqlFiles,
  LAYER_MIN_WORKERS,
  planGeneratedLayer,
  proposalOptions,
  proposeFromCorrections,
  revertChange,
  setVectorState,
  type CorrectionGroup,
  type GeneratedEntry,
  type ProposalContext,
} from '../src/services/work/layer.js';
import { D1RegistryStore, labelIdOf, labelNorm, snap, vectorMayDecide, type RegistryDeps, type RegistryLabel, type RegistryToken, type TokenKind } from '../src/services/work/registry.js';
import { sqliteD1, workMigrations } from './fixtures/work/d1.js';
import { axis, embedAnswer, fakeInference, memoryIndex, near, type FakeCall, type FakeResponses } from './fixtures/work/fakes.js';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const KEY = 'k'.repeat(32);

const token = (t: string, kind: TokenKind, labelEn: string, escoUri: string | null = null): RegistryToken => ({
  token: t,
  kind,
  source: 'esco',
  labelEn,
  escoUri,
  iscoCode: null,
  status: 'active',
  mergedInto: null,
});

async function world(responses: FakeResponses = {}, calls: FakeCall[] = []) {
  const db = sqliteD1();
  const store = new D1RegistryStore(db.d1);
  const layer = new D1LayerStore(db.d1);
  const index = memoryIndex();
  const seed: [RegistryToken, [string, string, number[], RegistryLabel['kind']][]][] = [
    [token('pos:plumber', 'pos', 'plumber', 'esco:plumber'), [['en', 'plumber', axis(1), 'preferred']]],
    [token('pos:carpet-fitter', 'pos', 'carpet fitter', 'esco:carpet'), [['en', 'carpet fitter', axis(2), 'preferred'], ['pt', 'encanador', axis(12), 'observed']]],
    [token('pos:welder', 'pos', 'welder', 'esco:welder'), [['en', 'welder', axis(3), 'preferred']]],
  ];
  for (const [t, labels] of seed) {
    const rows: RegistryLabel[] = [];
    for (const [lang, label, , kind] of labels) rows.push({ labelId: await labelIdOf(t.token, lang, labelNorm(label)), token: t.token, lang, label, labelNorm: labelNorm(label), kind, embedded: true });
    await store.insertToken(t, rows, 0);
    await index.upsert(rows.map((l, i) => ({ id: l.labelId, values: labels[i]![2], metadata: { token: t.token, kind: t.kind, lang: l.lang, label: l.label, source: 'esco', label_kind: l.kind, state: 'active' } })));
  }
  let n = 0;
  const deps: RegistryDeps & { layer: D1LayerStore; newId: () => string } = {
    inference: fakeInference(responses, calls),
    store,
    index,
    layer,
    now: () => NOW,
    newId: () => `x${++n}`,
  };
  return { db, store, layer, index, deps };
}

const clefChange = (choice: string, p: number) => ({ model: 'clef-flash', answers: { change: { type: 'choice', choice, probabilities: { [choice]: p } } }, usage: { input_tokens: 220 } });
const clefMatch = (choice: string, p: number) => ({
  model: 'clef-flash',
  answers: { match: { type: 'choice', choice, probabilities: { [choice]: p } }, specialization: { type: 'noul', noul: 0.1 } },
  usage: { input_tokens: 180 },
});

async function correct(layer: D1LayerStore, label: string, tok: string, account: string, opts: { region?: string; tier?: 'high' | 'partner'; proposed?: string | null } = {}) {
  const norm = labelNorm(label);
  return layer.recordCorrection({
    label,
    lang: 'pt',
    region: opts.region ?? 'br-sp',
    kind: 'pos',
    token: tok,
    proposed: opts.proposed === undefined ? 'pos:carpet-fitter' : opts.proposed,
    tier: opts.tier ?? 'high',
    source: 'cv_review',
    mark: await correctionMark(KEY, account, norm, 'pt', 'pos'),
    at: NOW,
  });
}

describe('labels that never decide', () => {
  it('reads a vector as deciding unless it is a layer label or marked', () => {
    expect(vectorMayDecide({})).toBe(true);
    expect(vectorMayDecide({ label_kind: 'alternative', state: 'active' })).toBe(true);
    expect(vectorMayDecide({ layer: 'onet', state: 'active' })).toBe(true);
    expect(vectorMayDecide({ layer: 'generated', state: 'active' })).toBe(false);
    expect(vectorMayDecide({ layer: 'correction' })).toBe(false);
    expect(vectorMayDecide({ state: 'ambiguous' })).toBe(false);
  });

  it('leaves a generated label out of the exact label and τ_auto: Clef decides, and the decision names the label', async () => {
    const calls: FakeCall[] = [];
    const { deps, layer, index, db } = await world({ 'work-embed': embedAnswer({ 'Encanador hidráulico': near(10, 11, 0.999) }), 'work-adjudicate': clefMatch('c0', 0.9) }, calls);
    const gen: GeneratedEntry = { concept: 'esco:plumber', kind: 'occupation', lang: 'pt', region: 'BR', label_kind: 'regional', text: 'Encanador hidráulico', batch: 'pt-71', state: 'active', keep: true };
    const plan = await planGeneratedLayer([gen], new Map([['esco:plumber', token('pos:plumber', 'pos', 'plumber', 'esco:plumber')]]), { version: 'thin-1' });
    for (const f of generatedSqlFiles(plan, NOW)) db.sqlite.exec(f);
    const l = plan.labels[0]!;
    await index.upsert([{ id: l.labelId, values: axis(10), metadata: JSON.parse(generatedMetadataLine(l, token('pos:plumber', 'pos', 'plumber'))).metadata }]);

    // The exact string the generated label holds goes past the shortcut, and its near-identical vector is not a τ_auto take.
    const r = await snap(deps, { kind: 'pos', raw: 'Encanador hidráulico', lang: 'pt' });
    expect(r.decision).toBe('chosen');
    expect(r.token).toBe('pos:plumber');
    expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate']);
    expect(r.candidates[0]).toMatchObject({ token: 'pos:plumber', via: l.labelId });
    expect(await layer.decisionsVia([l.labelId])).toEqual([expect.objectContaining({ raw: 'Encanador hidráulico', token: 'pos:plumber' })]);
    // The layer label's id is its own, never ESCO's for the same words, and no alias was observed through it.
    expect(l.labelId).not.toBe(await labelIdOf('pos:plumber', 'pt', labelNorm(gen.text)));
    expect(db.sqlite.prepare("SELECT count(*) AS n FROM registry_labels WHERE kind = 'observed' AND token = 'pos:plumber'").get()).toEqual({ n: 0 });
    // A mint's check still sees the words as held.
    expect(await deps.store.tokensByLabel(labelNorm(gen.text), 'pos', ['pt'])).toEqual([]);
    expect((await deps.store.tokensByLabel(labelNorm(gen.text), 'pos', ['pt'], undefined, { held: true })).map((t) => t.token)).toEqual(['pos:plumber']);
  });

  it('reads labels as before on a database without migration 0004', async () => {
    const db = sqliteD1(workMigrations().slice(0, 3));
    const store = new D1RegistryStore(db.d1);
    await store.insertToken(token('pos:plumber', 'pos', 'plumber', 'esco:plumber'), [{ labelId: 'l1', token: 'pos:plumber', lang: 'en', label: 'plumber', labelNorm: 'plumber', kind: 'preferred', embedded: true }], 0);
    expect((await store.tokensByLabel('plumber', 'pos', ['en'])).map((t) => t.token)).toEqual(['pos:plumber']);
    expect((await store.tokensByLabelWords(['plumber'], 'pos', 5)).map((t) => t.token.token)).toEqual(['pos:plumber']);
  });

  it('stops an ambiguous label deciding by label, and drops a withdrawn vector from the candidates', async () => {
    const calls: FakeCall[] = [];
    const { deps, layer, index } = await world({ 'work-embed': embedAnswer({ Encanador: near(12, 9, 0.99) }), 'work-adjudicate': clefMatch('none', 0.9) }, calls);
    expect((await snap(deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', mint: false })).decision).toBe('label');
    const alias = await labelIdOf('pos:carpet-fitter', 'pt', 'encanador');
    await layer.setLabelState(alias, 'ambiguous', null as unknown as string, NOW);
    await setVectorState(index, [alias], 'ambiguous');
    // Neither the label nor its vector decides now: Clef is asked, and its none leaves the string unmatched.
    const r = await snap(deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', mint: false });
    expect(r.decision).toBe('unmatched');
    expect(r.candidates[0]).toMatchObject({ token: 'pos:carpet-fitter', matched: 'encanador', via: alias });
    expect(calls.map((c) => c.op)).toEqual(['work-embed', 'work-adjudicate']);
    await setVectorState(index, [alias], 'withdrawn');
    const again = await snap(deps, { kind: 'pos', raw: 'Encanador', lang: 'pt', mint: false });
    expect(again.candidates.some((c) => c.matched === 'encanador')).toBe(false);
  });
});

describe('corrections (decision 0075)', () => {
  it('marks a worker per string, one way, and refuses a short key', async () => {
    const a = await correctionMark(KEY, '0xAbC', 'encanador', 'pt', 'pos');
    expect(a).toBe(await correctionMark(KEY, '0xabc', 'encanador', 'pt', 'pos'));
    expect(a).not.toBe(await correctionMark(KEY, '0xabc', 'eletricista', 'pt', 'pos'));
    expect(a).not.toBe(await correctionMark('j'.repeat(32), '0xabc', 'encanador', 'pt', 'pos'));
    expect(a).not.toContain('abc');
    await expect(correctionMark('short', '0xabc', 'encanador', 'pt', 'pos')).rejects.toThrow(/32/);
  });

  it('counts a worker once per string, moves a changed mind, and keeps Partner-tier apart', async () => {
    const { layer, db } = await world();
    await correct(layer, 'Encanador', 'pos:plumber', '0x1');
    await correct(layer, 'encanador ', 'pos:plumber', '0x1');
    await correct(layer, 'Encanador', 'pos:plumber', '0x2', { tier: 'partner' });
    const rows = () => db.sqlite.prepare('SELECT token, workers, partners FROM registry_corrections ORDER BY token').all();
    expect(rows()).toEqual([{ token: 'pos:plumber', workers: 1, partners: 1 }]);
    expect((await correct(layer, 'Encanador', 'pos:welder', '0x1')).moved).toBe(true);
    expect(rows()).toEqual([
      { token: 'pos:plumber', workers: 0, partners: 1 },
      { token: 'pos:welder', workers: 1, partners: 0 },
    ]);
    // Nothing of the account is kept, and times are days, so one review's marks cannot be joined by time.
    expect(JSON.stringify(db.sqlite.prepare('SELECT * FROM registry_correction_marks').all())).not.toMatch(/0x1/);
    expect(db.sqlite.prepare('SELECT DISTINCT at FROM registry_correction_marks').all()).toEqual([{ at: correctionDay(NOW) }]);
    expect(db.sqlite.prepare('SELECT DISTINCT first_at, last_at FROM registry_corrections').all()).toEqual([{ first_at: correctionDay(NOW), last_at: correctionDay(NOW) }]);
  });

  it('needs five passport-bound workers and 80% of the string for one token', () => {
    const group = (tallies: [string, number][]): CorrectionGroup => ({
      labelNorm: 'encanador',
      label: 'Encanador',
      lang: 'pt',
      country: 'br',
      kind: 'pos',
      tallies: tallies.map(([t, w]) => ({ token: t, workers: w, partners: 0 })),
      proposed: [],
    });
    expect(eligibleCorrection(group([['pos:plumber', LAYER_MIN_WORKERS - 1]]))).toBeNull();
    expect(eligibleCorrection(group([['pos:plumber', 5]]))).toMatchObject({ token: 'pos:plumber', workers: 5, share: 1 });
    expect(eligibleCorrection(group([['pos:plumber', 8], ['pos:welder', 2]]))).toMatchObject({ share: 0.8 });
    expect(eligibleCorrection(group([['pos:plumber', 7], ['pos:welder', 2]]))).toBeNull();
    expect(countryOf('br-sp')).toBe('br');
    expect(countryOf('MX')).toBe('mx');
  });

  it('groups by country, so five workers across São Paulo and Rio count together', async () => {
    const { layer } = await world();
    for (let i = 0; i < 3; i++) await correct(layer, 'Encanador', 'pos:plumber', `0xa${i}`, { region: 'br-sp' });
    for (let i = 0; i < 2; i++) await correct(layer, 'Encanador', 'pos:plumber', `0xb${i}`, { region: 'br-rj' });
    const [g] = await layer.correctionGroups();
    expect(g).toMatchObject({ country: 'br', tallies: [{ token: 'pos:plumber', workers: 5 }], proposed: [{ token: 'pos:carpet-fitter', workers: 5 }] });
  });
});

describe('corrections to proposals (decision 0119 rule 6)', () => {
  const ctx = (over: Partial<ProposalContext> = {}): ProposalContext => ({
    label: 'Encanador',
    lang: 'pt',
    country: 'br',
    kind: 'pos',
    chosen: token('pos:plumber', 'pos', 'plumber'),
    proposed: null,
    deciding: null,
    workers: 5,
    total: 5,
    others: [],
    ...over,
  });

  it('offers the mark only when a label decided, and an emergent token only for an occupation', () => {
    expect(proposalOptions(ctx())).toEqual(['add_label', 'propose_emergent', 'no_change']);
    expect(proposalOptions(ctx({ kind: 'skill' }))).toEqual(['add_label', 'no_change']);
    const deciding = { labelId: 'l1', token: 'pos:carpet-fitter', lang: 'pt', label: 'encanador', labelNorm: 'encanador', kind: 'observed' as const, source: null, region: null, embedded: true, state: 'active' as const };
    expect(proposalOptions(ctx({ deciding }))).toEqual(['add_label', 'mark_ambiguous', 'propose_emergent', 'no_change']);
  });

  it('proposes an add_label with its checks, waits for a person, applies it as a label that never decides, and reverts it', async () => {
    const calls: FakeCall[] = [];
    const { deps, layer, index, db } = await world({ 'work-adjudicate': clefChange('add_label', 0.86), 'work-embed': embedAnswer({ Encanador: near(1, 11, 0.95) }) }, calls);
    for (let i = 0; i < 5; i++) await correct(layer, 'Encanador', 'pos:plumber', `0x${i}`);
    const out = await proposeFromCorrections(deps);
    expect(out.proposed).toHaveLength(1);
    const p = out.proposed[0]!;
    expect(p).toMatchObject({ change: 'add_label', status: 'proposed', token: 'pos:plumber', proposedToken: 'pos:carpet-fitter', region: 'br', probability: 0.86 });
    // The carpet fitter's observed alias holds the string: the exact check fails and says who holds it.
    expect(p.checks).toMatchObject({ exact: { pass: false, own: false, holders: [{ token: 'pos:carpet-fitter', kind: 'observed' }] }, nearest: { pass: true, otherToken: 'pos:carpet-fitter' }, placement: 'offline' });
    expect(p.counts).toMatchObject({ workers: 5, total: 5, partners: 0 });
    // Clef read the string, both tokens and the label that decided; no account.
    const state = (calls.find((c) => c.op === 'work-adjudicate')!.input as { state: string }).state;
    expect(state).toContain('"Encanador"');
    expect(state).toContain('plumber');
    expect(state).toContain('carpet fitter');
    expect(state).not.toMatch(/0x/);

    // An open proposal holds the string.
    expect((await proposeFromCorrections(deps)).skipped).toEqual([expect.objectContaining({ reason: 'open_proposed' })]);
    // Nothing applies before a person approves.
    expect(await applyChange(deps, p.id)).toMatchObject({ ok: false, reason: 'not_approved' });
    expect(await decideChange(layer, p.id, 'approved', 'founder', null, NOW)).toBe(true);
    expect(await decideChange(layer, p.id, 'rejected', 'founder', null, NOW)).toBe(false);
    const applied = await applyChange(deps, p.id);
    expect(applied).toMatchObject({ ok: true, change: { status: 'applied' } });
    const labelId = await labelIdOf('pos:plumber', 'pt', 'encanador', `correction:${p.id}`);
    expect(db.sqlite.prepare('SELECT kind, source, region, embedded FROM registry_labels WHERE label_id = ?').get(labelId)).toEqual({
      kind: 'alternative',
      source: `correction:${p.id}`,
      region: 'br',
      embedded: 1,
    });
    expect(index.vectors.get(labelId)!.metadata).toMatchObject({ layer: 'correction', label_kind: 'alternative', state: 'active', change: p.id });
    // The new label never decides: the observed alias still does, until it is marked.
    expect((await deps.store.tokensByLabel('encanador', 'pos', ['pt', 'en'])).map((t) => t.token)).toEqual(['pos:carpet-fitter']);

    // A second change for the same words is refused at apply, and nothing is written for it.
    await layer.insertChange({ ...p, id: 'dup', status: 'approved' });
    expect(await applyChange(deps, 'dup')).toMatchObject({ ok: false, reason: 'label_exists' });
    expect((await layer.change('dup'))!.status).toBe('approved');

    expect(await revertChange(deps, p.id, 'founder', 'test')).toBe(true);
    expect(index.vectors.has(labelId)).toBe(false);
    expect((await layer.change(p.id))!.status).toBe('reverted');
    // Once reverted, a later change for the same words applies, under its own row.
    expect(await applyChange(deps, 'dup')).toMatchObject({ ok: true, change: { status: 'applied' } });
    expect((await layer.change('dup'))!.labelId).not.toBe(labelId);
  });

  it('marks the label that decided wrongly ambiguous, and the shortcut stops reading it', async () => {
    const { deps, layer, index } = await world({ 'work-adjudicate': clefChange('mark_ambiguous', 0.77) });
    for (let i = 0; i < 6; i++) await correct(layer, 'Encanador', 'pos:plumber', `0x${i}`);
    const [p] = (await proposeFromCorrections(deps)).proposed;
    const alias = await labelIdOf('pos:carpet-fitter', 'pt', 'encanador');
    expect(p).toMatchObject({ change: 'mark_ambiguous', token: 'pos:carpet-fitter', labelId: alias, checks: { label: { kind: 'observed' } } });
    if (!p) throw new Error('no proposal');
    await decideChange(layer, p!.id, 'approved', 'founder', null, NOW);
    expect((await applyChange(deps, p!.id)).ok).toBe(true);
    expect(await deps.store.tokensByLabel('encanador', 'pos', ['pt', 'en'])).toEqual([]);
    expect(index.vectors.get(alias)!.metadata.state).toBe('ambiguous');
    expect((await layer.label(alias))!.state).toBe('ambiguous');
    // Reverting the mark lifts it; had the label been withdrawn since, it would stay withdrawn.
    await layer.insertChange({ ...p, id: 'w9', origin: 'generator', change: 'withdraw_batch', status: 'applied' });
    await layer.setLabelState(alias, 'withdrawn', 'w9', NOW);
    expect(await revertChange(deps, p!.id, 'founder', null)).toBe(true);
    expect((await layer.label(alias))!.state).toBe('withdrawn');
  });

  it('gives an apply that fails back to the queue as approved', async () => {
    const { deps, layer, index } = await world({ 'work-adjudicate': clefChange('add_label', 0.9), 'work-embed': embedAnswer({ Encanador: axis(1) }) });
    for (let i = 0; i < 5; i++) await correct(layer, 'Encanador', 'pos:plumber', `0x${i}`);
    const [p] = (await proposeFromCorrections(deps)).proposed;
    await decideChange(layer, p!.id, 'approved', 'founder', null, NOW);
    const failing = { ...index, upsert: () => Promise.reject(new Error('index down')) };
    await expect(applyChange({ ...deps, index: failing }, p!.id)).rejects.toThrow();
    expect((await layer.change(p!.id))!.status).toBe('approved');
    expect((await applyChange(deps, p!.id)).ok).toBe(true);
  });

  it("fails the exact check when the chosen token already holds the words in the string's language", async () => {
    const { deps, layer, db } = await world({ 'work-adjudicate': clefChange('add_label', 0.9), 'work-embed': embedAnswer({ Encanador: axis(1) }) });
    db.sqlite.exec(`INSERT INTO registry_labels (label_id, embedded, token, lang, label, label_norm, kind, created_at) VALUES ('lp', 0, 'pos:plumber', 'pt', 'encanador', 'encanador', 'alternative', 0)`);
    for (let i = 0; i < 5; i++) await correct(layer, 'Encanador', 'pos:plumber', `0x${i}`);
    const [p] = (await proposeFromCorrections(deps)).proposed;
    expect(p!.checks).toMatchObject({ exact: { pass: false, own: true } });
  });

  it('logs no change and Clef under its floor as closed, and asks again only with more workers', async () => {
    let answer = clefChange('no_change', 0.4);
    const { deps, layer } = await world({ 'work-adjudicate': () => answer });
    for (let i = 0; i < 5; i++) await correct(layer, 'Encanador', 'pos:plumber', `0x${i}`);
    const first = await proposeFromCorrections(deps);
    expect(first.closed).toEqual([expect.objectContaining({ change: 'no_change', status: 'closed', probability: null, checks: { clef: 'below_floor' } })]);
    expect((await proposeFromCorrections(deps)).skipped).toEqual([expect.objectContaining({ reason: 'no_new_counts' })]);
    await correct(layer, 'Encanador', 'pos:plumber', '0x9');
    answer = clefChange('propose_emergent', 0.7);
    const again = await proposeFromCorrections(deps);
    expect(again.proposed).toEqual([expect.objectContaining({ change: 'propose_emergent', checks: expect.objectContaining({ officialCode: 'needed' }) })]);
    await decideChange(layer, again.proposed[0]!.id, 'approved', 'founder', null, NOW);
    expect(await applyChange(deps, again.proposed[0]!.id)).toMatchObject({ ok: false, reason: 'needs_official_file' });
  });

  it('skips a string when Clef fails, and asks it again next time', async () => {
    let fail = true;
    const { deps, layer } = await world({ 'work-adjudicate': () => (fail ? new Error('down') : clefChange('add_label', 0.9)), 'work-embed': embedAnswer({ Encanador: axis(1) }) });
    for (let i = 0; i < 5; i++) await correct(layer, 'Encanador', 'pos:plumber', `0x${i}`);
    expect((await proposeFromCorrections(deps)).skipped).toEqual([expect.objectContaining({ reason: 'clef_failed' })]);
    fail = false;
    expect((await proposeFromCorrections(deps)).proposed).toHaveLength(1);
  });
});

describe('generated labels (decision 0119 rule 2)', () => {
  const tokens = new Map([
    ['esco:plumber', token('pos:plumber', 'pos', 'plumber', 'esco:plumber')],
    ['esco:welding', token('skill:welding', 'skill', 'welding', 'esco:welding')],
  ]);
  const entry = (over: Partial<GeneratedEntry> = {}): GeneratedEntry => ({
    concept: 'esco:plumber',
    kind: 'occupation',
    lang: 'pt',
    region: 'BR',
    label_kind: 'regional',
    text: 'Encanador',
    batch: 'pt-71',
    state: 'active',
    keep: true,
    ...over,
  });

  it('keeps only kept entries of live tokens, once each, as alternative labels of the batch', async () => {
    const held = await labelIdOf('pos:plumber', 'es', 'fontanero');
    const plan = await planGeneratedLayer(
      [
        entry(),
        entry({ text: '  encanador ' }),
        entry({ keep: false, text: 'bombeiro' }),
        entry({ keep: undefined, text: 'bombeiro hidraulico' }),
        entry({ state: 'ambiguous', label_kind: 'tool', text: 'AutoCAD', concept: 'esco:welding', kind: 'skill', batch: 'pt-72' }),
        entry({ concept: 'esco:gone' }),
        entry({ concept: 'esco:welding' }),
        entry({ lang: 'es', region: '', text: 'fontanero', batch: 'es-71' }),
        entry({ concept: 'esco:welding', kind: 'skill', lang: 'en', region: 'US', label_kind: 'tool', text: 'MIG welder', batch: 'en-72' }),
      ],
      tokens,
      { version: 'thin-1', existing: new Set([held]) },
    );
    expect(plan.labels.map((l) => [l.token, l.lang, l.label, l.kind, l.source, l.region, l.form])).toEqual([
      ['pos:plumber', 'pt', 'Encanador', 'alternative', 'generated:thin-1:pt-71', 'br', 'regional'],
      ['skill:welding', 'pt', 'AutoCAD', 'alternative', 'generated:thin-1:pt-72', 'br', 'tool'],
      ['skill:welding', 'en', 'MIG welder', 'alternative', 'generated:thin-1:en-72', 'us', 'tool'],
    ]);
    expect(plan.skipped).toEqual({ duplicate: 1, not_kept: 2, token_not_live: 2, held_already: 1 });
    await expect(planGeneratedLayer([], tokens, { version: 'Thin 1' })).rejects.toThrow(/version/);
  });

  it('loads as SQL that logs each batch once, and withdraws a batch whole', async () => {
    const { db, layer } = await world();
    db.sqlite.exec("INSERT INTO registry_tokens VALUES ('skill:welding', 'skill', 'esco', 'welding', 'esco:welding', NULL, 'active', NULL, 0, 0)");
    const plan = await planGeneratedLayer([entry(), entry({ text: 'Bombeiro hidráulico' }), entry({ concept: 'esco:welding', kind: 'skill', text: 'soldagem MIG', batch: 'pt-72' })], tokens, { version: 'thin-1' });
    const files = generatedSqlFiles(plan, NOW);
    for (const f of [...files, ...files]) db.sqlite.exec(f);
    expect(db.sqlite.prepare("SELECT count(*) AS n FROM registry_labels WHERE source LIKE 'generated:%'").get()).toEqual({ n: 3 });
    expect(db.sqlite.prepare('SELECT id, change, status, counts FROM registry_layer_changes ORDER BY id').all()).toEqual([
      { id: 'load:generated:thin-1:pt-71', change: 'load_batch', status: 'applied', counts: '{"labels":2}' },
      { id: 'load:generated:thin-1:pt-72', change: 'load_batch', status: 'applied', counts: '{"labels":1}' },
    ]);
    const line = JSON.parse(generatedMetadataLine(plan.labels[0]!, tokens.get('esco:plumber')!)) as { id: string; metadata: Record<string, string> };
    expect(line).toEqual({
      id: plan.labels[0]!.labelId,
      metadata: { token: 'pos:plumber', kind: 'pos', lang: 'pt', label: 'Encanador', source: 'esco', layer: 'generated', batch: 'generated:thin-1:pt-71', form: 'regional', label_kind: 'alternative', state: 'active', region: 'br' },
    });

    const ids = await layer.withdrawBatch('generated:thin-1:pt-71', { id: 'w1', reviewer: 'founder', note: 'test', at: NOW });
    expect(ids).toHaveLength(2);
    expect(db.sqlite.prepare("SELECT count(*) AS n FROM registry_label_states WHERE state = 'withdrawn' AND change_id = 'w1'").get()).toEqual({ n: 2 });
    expect((await layer.change('w1'))).toMatchObject({ change: 'withdraw_batch', status: 'applied', counts: { labels: 2 } });
    await expect(layer.withdrawBatch('onet:31.0:x', { id: 'w2', reviewer: 'founder', note: null, at: NOW })).rejects.toThrow(/generated/);
  });
});
