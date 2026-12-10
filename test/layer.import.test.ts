// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A generated layer's load (workspace decision 0120), run from the Mac
 * (opt-in: LAYER_IMPORT=1). Reads `cofferdam-training`'s `layer.jsonl` (the
 * generator's entries after the checks, the founder's keep rule and the
 * per-batch eval gate) and the registry's tokens, plans the kept entries as
 * alternative labels (`services/work/layer.ts` `planGeneratedLayer`) and
 * writes:
 *
 *   <LAYER_OUT>/generated-001.sql, …        → wrangler d1 execute cofferdam-work --remote --yes --file=… (each, in order, after migration 0004)
 *   <LAYER_OUT>/metadata/generated-001.ndjson, … → node scripts/work/embed-registry.mjs --in <LAYER_OUT>/metadata --out <LAYER_OUT>/vectors --litert <file> (the v2 vectors)
 *                                            → wrangler vectorize upsert token-registry-v2 --file=… (each, after the SQL)
 *   <LAYER_OUT>/embedded.sql                → wrangler d1 execute … once the vectors are in: marks the labels embedded
 *   <LAYER_OUT>/review.md                   → the counts per batch, what was skipped and why
 *
 *   cd cofferdam-api && LAYER_IMPORT=1 LAYER_FILE=../cofferdam-training/halo/out/layer/thin-1.gemma/layer.jsonl LAYER_VERSION=thin-1 ESCO_DIR=../cofferdam-training/esco yarn vitest run test/layer.import.test.ts
 *
 * Inputs:
 * - LAYER_FILE: the entries, one JSON object a line (`GeneratedEntry`).
 * - LAYER_VERSION: the run's name, in every label's source
 *   (`generated:<version>:<batch>`), so a batch can be withdrawn whole.
 * - ESCO_DIR: the ESCO v1.2.1 export the registry was loaded from, either
 *   flat (`occupations_en.csv`, `skills_pt.csv`, …) or as the export's own
 *   folders (`ESCO dataset - v1.2.1 - classification - en - csv/`). It names
 *   the tokens by URI and gives ESCO's own label ids, which the plan skips.
 * - LAYER_LIVE_TOKENS, optional and advised before a real load: the live
 *   registry as `wrangler d1 execute cofferdam-work --remote --json --command
 *   "SELECT token, kind, label_en, esco_uri AS uri, status FROM
 *   registry_tokens WHERE esco_uri IS NOT NULL"` prints it, in place of
 *   ESCO_DIR's plan.
 * - LAYER_LIVE_LABELS, optional: the live label ids (`SELECT label_id FROM
 *   registry_labels`, same form), so a label the US layer or a snap already
 *   gave is skipped too.
 *
 * Nothing is written to Cloudflare, and nothing is sent anywhere: the run reads
 * local files only. The entries hold public ESCO text and the generator's
 * labels; no bench data.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ESCO_LANGS, planEscoImport, type EscoLang } from '../src/services/work/esco.js';
import { generatedEmbeddedSql, generatedMetadataLine, generatedSqlFiles, planGeneratedLayer, type GeneratedEntry } from '../src/services/work/layer.js';
import type { RegistryToken, TokenKind } from '../src/services/work/registry.js';

const RUN = process.env.LAYER_IMPORT === '1';
/** Lines per metadata file, as the vector files are cut. */
const PER_FILE = 5_000;

const home = (p: string) => p.replace(/^~(?=\/)/, homedir());

/** `wrangler d1 execute --json` prints `[{ results: [...] }]`; a plain array is taken too. */
function rowsOf<T>(path: string): T[] {
  const parsed = JSON.parse(readFileSync(home(path), 'utf8')) as unknown;
  if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === 'object' && 'results' in (parsed[0] as object)) return (parsed as { results: T[] }[]).flatMap((p) => p.results);
  return parsed as T[];
}

function escoFile(dir: string, pillar: string, lang: EscoLang): string | undefined {
  for (const path of [join(dir, `${pillar}_${lang}.csv`), join(dir, `ESCO dataset - v1.2.1 - classification - ${lang} - csv`, `${pillar}_${lang}.csv`)]) {
    if (existsSync(path)) return readFileSync(path, 'utf8');
  }
  return undefined;
}

describe.skipIf(!RUN)('generated layer load (opt-in, from the Mac)', () => {
  it('plans the kept entries and writes the files wrangler and the embedder load', async () => {
    const file = home(process.env.LAYER_FILE ?? '');
    const version = process.env.LAYER_VERSION ?? '';
    const escoDir = home(process.env.ESCO_DIR ?? '');
    if (!file || !version || (!escoDir && !process.env.LAYER_LIVE_TOKENS)) throw new Error('LAYER_IMPORT needs LAYER_FILE, LAYER_VERSION and ESCO_DIR or LAYER_LIVE_TOKENS');
    const out = home(process.env.LAYER_OUT ?? join(file, '..', 'plane'));
    mkdirSync(join(out, 'metadata'), { recursive: true });

    const tokensByUri = new Map<string, RegistryToken>();
    const existing = new Set<string>();
    if (process.env.LAYER_LIVE_TOKENS) {
      for (const r of rowsOf<{ token: string; kind: TokenKind; label_en: string; uri: string; status: RegistryToken['status'] }>(process.env.LAYER_LIVE_TOKENS)) {
        tokensByUri.set(r.uri, { token: r.token, kind: r.kind, source: 'esco', labelEn: r.label_en, escoUri: r.uri, iscoCode: null, status: r.status, mergedInto: null });
      }
    } else {
      const read = (pillar: string) => Object.fromEntries(ESCO_LANGS.flatMap((l) => (escoFile(escoDir, pillar, l) ? [[l, escoFile(escoDir, pillar, l)!]] : []))) as Partial<Record<EscoLang, string>>;
      const esco = await planEscoImport({ occupations: read('occupations'), skills: read('skills') });
      for (const t of esco.tokens) if (t.escoUri) tokensByUri.set(t.escoUri, t);
      for (const l of esco.labels) existing.add(l.labelId);
    }
    if (process.env.LAYER_LIVE_LABELS) for (const r of rowsOf<{ label_id: string }>(process.env.LAYER_LIVE_LABELS)) existing.add(r.label_id);

    const entries = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as GeneratedEntry);
    const plan = await planGeneratedLayer(entries, tokensByUri, { version, existing });
    expect(plan.labels.length).toBeGreaterThan(0);

    // A previous run's numbered files would load beside this run's.
    for (const f of readdirSync(out)) if (/^generated-\d{3}\.sql$/.test(f)) rmSync(join(out, f));
    for (const f of readdirSync(join(out, 'metadata'))) if (/^generated-\d{3}\.ndjson$/.test(f)) rmSync(join(out, 'metadata', f));
    const at = Date.now();
    generatedSqlFiles(plan, at).forEach((text, i) => writeFileSync(join(out, `generated-${String(i + 1).padStart(3, '0')}.sql`), text));
    const byToken = new Map([...tokensByUri.values()].map((t) => [t.token, t]));
    const lines = plan.labels.map((l) => generatedMetadataLine(l, byToken.get(l.token)!));
    for (let i = 0; i < lines.length; i += PER_FILE) {
      writeFileSync(join(out, 'metadata', `generated-${String(i / PER_FILE + 1).padStart(3, '0')}.ndjson`), lines.slice(i, i + PER_FILE).join('\n') + '\n');
    }
    writeFileSync(join(out, 'embedded.sql'), [...plan.batches.keys()].sort().map(generatedEmbeddedSql).join(''));

    const byLang = new Map<string, number>();
    const byForm = new Map<string, number>();
    const byKind = new Map<string, number>();
    for (const l of plan.labels) {
      const lr = `${l.lang}${l.region ? `-${l.region}` : ''}`;
      byLang.set(lr, (byLang.get(lr) ?? 0) + 1);
      byForm.set(l.form, (byForm.get(l.form) ?? 0) + 1);
      byKind.set(l.token.split(':')[0]!, (byKind.get(l.token.split(':')[0]!) ?? 0) + 1);
    }
    const table = (m: Map<string, number>) => [...m].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `| ${k} | ${n} |`).join('\n');
    const review = [
      `# Generated layer ${version}: the load`,
      '',
      `${entries.length} entries read from \`${file.split('/').slice(-3).join('/')}\`; ${plan.labels.length} labels in ${plan.batches.size} batches; tokens from ${process.env.LAYER_LIVE_TOKENS ? 'the live registry' : 'the ESCO export'}.`,
      '',
      '## Skipped',
      '',
      '| reason | entries |',
      '|---|---|',
      table(new Map(Object.entries(plan.skipped))),
      '',
      '## Labels by language and region',
      '',
      '| language | labels |',
      '|---|---|',
      table(byLang),
      '',
      '## By form and kind',
      '',
      '| form or kind | labels |',
      '|---|---|',
      table(new Map([...byForm, ...byKind])),
      '',
      '## Batches',
      '',
      '| source | labels |',
      '|---|---|',
      table(plan.batches),
      '',
    ].join('\n');
    writeFileSync(join(out, 'review.md'), review);
    process.stdout.write(`${plan.labels.length} labels, ${plan.batches.size} batches, skipped ${JSON.stringify(plan.skipped)}; files in ${out}\n`);
  }, 600_000);
});
