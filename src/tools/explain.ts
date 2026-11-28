// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `explain(topic)`: what Cofferdam does, from the capability catalogue's
 * published facts (decision 0048), with no model. The facts are the ones the
 * app's own assistant carries, compiled from the workspace's user-audience
 * skills into `services/chat/facts.generated.ts` (read here, never edited);
 * a planned fact keeps its "Not yet:" so no agent describes it as working.
 *
 * The topic's words pick the facts that share the most of them; with none in
 * common the answer is the overview (the first facts) and a pointer to the
 * public docs. Nothing of the topic is logged or kept.
 *
 * TODO(0085, 0094): `explain` is to read the same published pages as the docs
 * MCP once they carry the product's facts; until then the compiled facts are
 * the published source.
 */

import { PRODUCT_FACTS } from '../services/chat/facts.generated.js';
import type { JsonSchema } from './schema.js';
import type { ToolDef } from './types.js';

export const DOCS_URL = 'https://cofferdam.xyz/docs';
const MAX_FACTS = 6;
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
    .slice(0, MAX_FACTS)
    .sort((a, b) => a.i - b.i);
  if (hits.length) return { facts: hits.map((h) => h.f), matched: true };
  return { facts: facts.slice(0, OVERVIEW_FACTS), matched: false };
}

export interface Explanation {
  topic: string;
  matched: boolean;
  facts: string[];
  docs: string;
}

const INPUT: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['topic'],
  properties: {
    topic: { type: 'string', minLength: 1, maxLength: 200, description: 'What to explain, in a few words, for example "escrow", "fees" or "how workers are verified".' },
  },
};

export const EXPLANATION_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['topic', 'matched', 'facts', 'docs'],
  properties: {
    topic: { type: 'string' },
    matched: { type: 'boolean' },
    facts: { type: 'array', items: { type: 'string' }, maxItems: MAX_FACTS },
    docs: { type: 'string' },
  },
};

export const explain: ToolDef<{ topic: string }, Explanation> = {
  name: 'explain',
  title: 'Explain Cofferdam',
  description:
    'Explains what Cofferdam does from its published facts: hiring by escrow, payments, identity, the Vault, messages, fees. A fact that starts "Not yet:" is planned and not available; never present it as working. It never runs a model, never looks anything up about a person or a company, and never keeps the topic.',
  mark: 'read',
  budget: 'none',
  card: null,
  audience: 'anonymous',
  inputSchema: INPUT,
  outputSchema: EXPLANATION_SCHEMA,
  run(_ctx, input) {
    const topic = input.topic.normalize('NFC').trim();
    const found = factsFor(topic);
    const lines = found.matched ? found.facts : ['No published fact matches that topic. In short:', ...found.facts];
    return Promise.resolve({
      ok: true,
      value: { topic, matched: found.matched, facts: found.facts, docs: DOCS_URL },
      text: [...lines.map((l) => `- ${l}`), `More: ${DOCS_URL}`].join('\n'),
    });
  },
};
