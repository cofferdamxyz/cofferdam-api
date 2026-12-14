// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `explain(topic)`'s runner (spec: `@cofferdam/tools` `catalogue/explain.ts`; workspace decision 0134 rule 3): what
 * Cofferdam does, from the capability catalogue's published facts (decision 0048), with no model. The facts are the
 * ones the app's own assistant carries, compiled from the workspace's user-audience skills into
 * `services/chat/facts.generated.ts` (read here, never edited); a planned fact keeps its "Not yet:" so no agent
 * describes it as working.
 *
 * The topic's words pick the facts that share the most of them; with none in common the answer is the overview (the
 * first facts) and a pointer to the public docs. Nothing of the topic is logged or kept.
 *
 * TODO(0085, 0094): `explain` is to read the same published pages as the docs MCP once they carry the product's facts;
 * until then the compiled facts are the published source.
 */

import { DOCS_URL, EXPLAIN_MAX_FACTS, explanationText, type Explanation } from '@cofferdam/tools/catalogue/explain';

import { PRODUCT_FACTS } from '../../services/chat/facts.generated.js';
import type { ToolRunner } from '../types.js';

const OVERVIEW_FACTS = 4;

/** The published facts, one per line, without the block's opening instruction. */
export function publishedFacts(block: string = PRODUCT_FACTS): string[] {
  return block
    .split('\n')
    .filter((l) => l.startsWith('- '))
    .map((l) => l.slice(2).trim());
}

const STOP = new Set(['the', 'and', 'for', 'with', 'how', 'what', 'does', 'can', 'are', 'you', 'your', 'about', 'cofferdam', 'from', 'that', 'this', 'into', 'when', 'who', 'why', 'which']);

const words = (s: string) =>
  new Set(
    s
      .normalize('NFKD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3 && !STOP.has(w))
      .map((w) => (w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w)),
  );

/** The facts that best match the topic, in catalogue order, or the overview when none share a word. */
export function factsFor(topic: string, facts: readonly string[] = publishedFacts()): { facts: string[]; matched: boolean } {
  const want = words(topic);
  const scored = facts.map((f, i) => {
    const have = words(f);
    let score = 0;
    for (const w of want) if (have.has(w)) score++;
    return { f, i, score };
  });
  const hits = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, EXPLAIN_MAX_FACTS)
    .sort((a, b) => a.i - b.i);
  if (hits.length) return { facts: hits.map((h) => h.f), matched: true };
  return { facts: facts.slice(0, OVERVIEW_FACTS), matched: false };
}

export const runExplain: ToolRunner<{ topic: string }, Explanation> = (_ctx, input) => {
  const topic = input.topic.normalize('NFC').trim();
  const found = factsFor(topic);
  const value: Explanation = { topic, matched: found.matched, facts: found.facts, docs: DOCS_URL };
  return Promise.resolve({ ok: true, value, text: explanationText(value) });
};
