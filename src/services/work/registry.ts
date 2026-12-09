// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The token registry (S3; workspace decision 0018, `docs/product/engine.md`,
 * Token registry): any title, skill or certificate, in any language, to one
 * token, through retrieve-then-choose.
 *
 *  1. An exact known label (ESCO's, a national layer's, or one observed
 *     before) snaps without a model, read in the string's own
 *     language and in English only (`labelLangs`): another language may use
 *     the word for something else, as ESCO's Spanish gives "instructor" to
 *     the air force officer and "coach" to the life coach.
 *  2. Otherwise the string's query vector (`work-embed`: under the v2 pin the
 *     phone's when it sent one, else the plane's through Workers AI's stand-in,
 *     workspace decision 0084) asks `token-registry-v2`, on exact
 *     scores, for the nearest labels of the same kind, in
 *     every language. The best token is taken when one of its labels in
 *     those two languages is at or above τ_auto; in the band down to τ_low,
 *     or when only another language's label reaches τ_auto (bge-m3 puts a
 *     word and its case variant near 0.95, and the same word at 1),
 *     `clef-flash` (`work-adjudicate`) chooses one candidate or none and says
 *     whether the title is a specialization of it; below the band, or when
 *     Clef chooses none at or above its floor, an occupation or a skill is
 *     minted and a certificate stays unmatched (certificates are never
 *     minted). A Clef call that fails or answers nothing leaves the string
 *     unmatched; one that answers below its floor is undecided, and the
 *     string may still reach an existing token through the pivot, but never
 *     mints.
 *  3. When nothing matched, the fallback (`work-pivot`; the founder's rulings
 *     of 2026-10-31: DeepSeek V4.1 Flash, reasoning off) reads the string with
 *     its locale and the nearest candidates, and picks one, or gives its
 *     international-English name, or says the words fit several occupations
 *     (no token). The name snaps through a preferred English label of exactly
 *     one token, or to the token whose slug it is; never an alternative label
 *     alone. Otherwise a second call is shown the English labels that share
 *     the name's words, and may pick one (`fallbackFind`). Only a name no
 *     English label holds mints a new token, `pending`: it snaps from then
 *     on, and waits for review and an `isco:` code. On a model that does not
 *     reason (`WORK_PIVOT_MODEL` on llama), the name is JSON-mode naming with
 *     no candidates, and any English label of one token takes it, as before.
 *
 * The English pivot in the band (`RegistryDeps.pivotBand`, `WORK_PIVOT_BAND`;
 * workspace decision 0018, amendment proposed 2026-10-30, off until the
 * founder rules on it): a worker's Portuguese or Spanish occupation or skill
 * that misses the exact label asks `work-pivot` for its English name in
 * parallel with the embedding, since ESCO's Portuguese is Portugal's and its
 * Spanish is Spain's, and Clef can confidently pick a European label of
 * another trade ("oficial de máquinas", the marine mechanic, for a Brazilian
 * "Terceiro Oficial de Máquinas"). In the band, the token that name names
 * (step 3's rule) is shown to Clef after the nearest candidates, as the
 * English name's match, when they do not hold it; Clef still chooses by key.
 * A τ_auto take, through a label in the string's own language or English,
 * needs it no more than the exact label does: a call still running is
 * cancelled. Clef's none at its
 * floor refuses the name's token as well, so the string stays unmatched: a
 * mint of the name would copy a label the registry already holds. An answer
 * under the floor, or no band, leaves the name to step 3, which reads the
 * same call, so the band and step 3's first reading are one call (step 3's
 * second list, on a reasoning model, may ask once more).
 *
 * The model steps read a string with its locale (`locale.ts`), as context:
 * Clef's band state names its language, and for a worker's occupation or
 * skill the variant and the market of their listing (`SnapInput.market`:
 * "An occupation written in Brazilian Portuguese by a worker in Brazil
 * (br-sp)"); each candidate shows the language of the label that matched,
 * and a national layer's region ("life coach (matched "coach", Spanish)");
 * and the pivot reads the same state, so a Brazilian "Bombeiro hidráulico"
 * names a plumber, not a firefighter. No step prefers a label of the
 * string's language or region because of it: ESCO's Portuguese is
 * Portugal's and its Spanish is Spain's, and its Spanish gives "instructor"
 * to the air force officer. The market decides nothing without a model, and
 * is not stored: a decision keeps the string's language only, and so does
 * the alias a snap observes, which then decides that string by label for
 * every market of its language.
 *
 * A certificate snaps as a skill does (workspace decision 0070, the
 * founder's rulings of 2026-10-30): the exact label, the nearest labels and
 * τ_auto, then Clef in the band. A worker's claim and a hirer's words reach
 * only a certificate token that exists: neither mints one, and neither goes
 * on to the pivot. Only a Vault document will mint a certificate (decision
 * 0070 (a), not built), so until then the registry holds none and every
 * certificate stays unmatched. A certificate claim reads no market
 * (`listings.ts` `claimSnapInput`).
 *
 * The Cofferdam layer (workspace decision 0119, `layer.ts`) adds generated
 * and corrected labels, and a state over any label. Such a label, or one
 * marked ambiguous, brings its token in as a candidate and never decides
 * without a model: the exact-label shortcut and the pivot's English lists
 * leave it out, a τ_auto take never counts it, and a decision it routed names
 * it. A withdrawn label is out of both.
 *
 * No model ever writes an ESCO or ISCO code: those come only from the ESCO
 * export (`esco.ts`). Clef answers which of the candidates it was shown, by
 * key. Every decision past the exact-label shortcut is recorded
 * (`registry_decisions`), and every snap of a worker's string adds it as an
 * observed alias in the string's language, so the same string snaps by label
 * next time: in that language, and in every language when it is English. A
 * hirer's words never become an alias. Raw strings come from published
 * listings and intents, never from a CV, and no account, document or listing
 * id is stored with them.
 */

import { InferenceTimeout, OPS, type Inference } from '../inference/index.js';
import { fold, scanText, type BlockLang } from './blocks.js';
import { adjudicationQuestions, adjudicationState, clefInput, readChoice, readNoul, type BandEntry } from './clef.js';
import { failureCode, type ExecutorOptions } from './executor.js';
import { estimatedUsage, fieldsRequest, readFieldsAnswer, usageOrEstimate, withCalls, type FieldSet, type WorkCall } from './fields.js';
import { labelLocale, languageName, regionName, type StringLocale } from './locale.js';

export const TOKEN_KINDS = ['pos', 'skill', 'cert'] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

export type TokenSource = 'esco' | 'emergent' | 'seed';
export type TokenStatus = 'active' | 'pending' | 'merged';

export interface RegistryToken {
  token: string;
  kind: TokenKind;
  source: TokenSource;
  /** The international-English pivot (`industry_english_title`). */
  labelEn: string;
  escoUri: string | null;
  iscoCode: string | null;
  status: TokenStatus;
  mergedInto: string | null;
}

export type LabelKind = 'preferred' | 'alternative' | 'hidden' | 'observed';

export interface RegistryLabel {
  /** Also the label's vector id in the registry's index (`token-registry-v2`) when `embedded`. */
  labelId: string;
  token: string;
  lang: string;
  label: string;
  labelNorm: string;
  kind: LabelKind;
  embedded: boolean;
}

// ── Token shape ─────────────────────────────────────────────────────────────

/** The longest slug after the prefix; Vectorize indexes the first 64 bytes of a string. */
export const SLUG_MAX = 56;

/** A label as the exact-label shortcut compares it: accents folded, lower case, punctuation and runs of space collapsed. */
export function labelNorm(label: string): string {
  return fold(label)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Lower case, accents folded, hyphenated: "Marine Engineer" → `marine-engineer`. */
export function tokenSlug(label: string): string {
  return labelNorm(label).replace(/ /g, '-').slice(0, SLUG_MAX).replace(/-+$/, '');
}

export function tokenOf(kind: TokenKind, label: string): string {
  return `${kind}:${tokenSlug(label)}`;
}

/**
 * The languages whose labels may decide a string in `lang` without a model
 * (founder, 2026-10-26): the exact-label shortcut reads only these, and a
 * best candidate at τ_auto is taken only through a label in one of them. The
 * string's own, so a word another language gives another occupation never
 * catches it, and English, so a Portuguese or Spanish CV's English title
 * still snaps.
 */
export function labelLangs(lang: string): string[] {
  return lang === 'en' ? ['en'] : [lang, 'en'];
}

/**
 * A label's id, which is its vector's id: stable for (token, language, label), 44 characters. The Cofferdam layer's
 * labels (decision 0119) pass their `space`, `generated` or `correction:<change id>`, so one never takes the id of
 * ESCO's, a national layer's or an observed label of the same words, and a withdrawal or a revert never reaches those.
 */
export async function labelIdOf(token: string, lang: string, norm: string, space?: 'generated' | `correction:${string}`): Promise<string> {
  const key = `${token}\u0000${lang}\u0000${norm}${space ? `\u0000${space}` : ''}`;
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  let b64 = '';
  for (const b of bytes) b64 += String.fromCharCode(b);
  return `l${btoa(b64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

// ── Labels that may decide (workspace decision 0119) ───────────────────────

/**
 * A label's state (`registry_label_states`, migration 0004, an overlay over any
 * label, ESCO's own included; no row is active): `ambiguous` keeps it as a
 * candidate in retrieval that never decides without a model, `withdrawn` takes
 * it out of the exact-label shortcut and the index.
 */
export const LABEL_STATES = ['active', 'ambiguous', 'withdrawn'] as const;
export type LabelState = (typeof LABEL_STATES)[number];

/**
 * The Cofferdam layer's own labels (decision 0119, ruling 5): a generated
 * label (source `generated:<layer version>:<batch>`, vector metadata `layer:
 * 'generated'`) and a corrected one (`correction:<change id>`, `layer:
 * 'correction'`). Never preferred and never deciding without a model: they
 * feed retrieval only.
 */
export const LAYER_SOURCE_PREFIXES = ['generated:', 'correction:'] as const;
export const LAYER_VECTOR_LAYERS: ReadonlySet<string> = new Set(['generated', 'correction']);

/** Whether a label's source is the Cofferdam layer's (`LAYER_SOURCE_PREFIXES`). */
export function isLayerSource(source: string | null | undefined): boolean {
  return typeof source === 'string' && LAYER_SOURCE_PREFIXES.some((p) => source.startsWith(p));
}

/**
 * The labels the exact-label shortcut and the pivot's English lists may read,
 * as SQL over `registry_labels l`: not the layer's own, and not marked
 * ambiguous or withdrawn. Every one of them was a deciding label before
 * migration 0004, so nothing loaded before it changes.
 */
const NOT_LAYER_SQL = `(l.source IS NULL OR (${LAYER_SOURCE_PREFIXES.map((p) => `l.source NOT LIKE '${p}%'`).join(' AND ')}))`;
const DECIDING_LABEL_SQL = `${NOT_LAYER_SQL}
           AND NOT EXISTS (SELECT 1 FROM registry_label_states s WHERE s.label_id = l.label_id AND s.state <> 'active')`;
/** Every label but a withdrawn one: what a mint must not copy (a layer or ambiguous label still holds its words). */
const HELD_LABEL_SQL = `NOT EXISTS (SELECT 1 FROM registry_label_states s WHERE s.label_id = l.label_id AND s.state = 'withdrawn')`;

/**
 * Whether the database has migration 0004's state overlay. A plane deployed before the migration is applied
 * reads no state (no label can have one then) rather than failing every snap; once seen, it is remembered for the
 * isolate, and a miss is asked again after a minute.
 */
const overlaySeen = new WeakMap<D1Database, { has: boolean; at: number }>();
async function hasStateOverlay(db: D1Database): Promise<boolean> {
  const seen = overlaySeen.get(db);
  if (seen && (seen.has || Date.now() - seen.at < 60_000)) return seen.has;
  const row = await db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'registry_label_states'`).first<{ ok: number }>();
  overlaySeen.set(db, { has: !!row, at: Date.now() });
  return !!row;
}

/**
 * Whether a label's vector may take its token at τ_auto, read from its
 * metadata: not a layer label (`layer` generated or correction) and not
 * marked (`state` other than active). A vector loaded before the fields
 * existed carries neither and decides as before.
 */
export function vectorMayDecide(metadata: Record<string, unknown> | undefined): boolean {
  const layer = metadata?.layer;
  const state = metadata?.state;
  if (typeof layer === 'string' && LAYER_VECTOR_LAYERS.has(layer)) return false;
  return state === undefined || state === 'active';
}

/** Whether a label's vector is still a candidate at all: a withdrawn one is not, though its vector has not been deleted yet. */
export function vectorInRetrieval(metadata: Record<string, unknown> | undefined): boolean {
  return metadata?.state !== 'withdrawn';
}

// ── The store (D1) ──────────────────────────────────────────────────────────

export interface SnapRecord {
  id: string;
  kind: TokenKind;
  raw: string;
  lang: string;
  decision: SnapDecision;
  token: string | null;
  specialization: boolean;
  score: number | null;
  probability: number | null;
  /** The nearest candidates with their cosines, then the English pivot's token when the band showed it after them (with the English name, no cosine). */
  candidates: ({ token: string; score: number; via?: string } | { token: string; pivot: string })[];
  model: string | null;
  at: number;
}

export interface RegistryStore {
  /**
   * Tokens of the kind that hold this exact label (in one of `langs` only,
   * when they are given), merges followed; where a curated label in those
   * languages holds it, the tokens that hold it there only as an observed
   * alias are left out.
   */
  tokensByLabel(norm: string, kind: TokenKind, langs?: readonly string[], labelKinds?: readonly LabelKind[], opts?: { held?: boolean }): Promise<RegistryToken[]>;
  /**
   * The tokens of the kind whose curated English labels (never an observed alias) hold any of these words as whole
   * words, the most words first, then the shorter label, with that label: at most `limit`, merges followed. The
   * fallback's second list, for an English title no label holds whole ("gas station attendant" finds ESCO's "gas
   * station salesperson").
   */
  tokensByLabelWords(words: readonly string[], kind: TokenKind, limit: number): Promise<{ token: RegistryToken; label: string; hits: number }[]>;
  /** The tokens named, merges followed, keyed by the name asked for. */
  tokens(names: string[]): Promise<Map<string, RegistryToken>>;
  /** Insert a token with its labels; false, and nothing written, when the token exists. */
  insertToken(token: RegistryToken, labels: RegistryLabel[], at: number): Promise<boolean>;
  /** Add labels to tokens that exist; a label already known is left as it is. */
  addLabels(labels: RegistryLabel[], at: number): Promise<void>;
  /** The labels whose vectors are now in the registry's index (`token-registry-v2`). */
  markEmbedded(labelIds: string[]): Promise<void>;
  recordDecision(record: SnapRecord): Promise<void>;
}

interface TokenRow {
  token: string;
  kind: TokenKind;
  source: TokenSource;
  label_en: string;
  esco_uri: string | null;
  isco_code: string | null;
  status: TokenStatus;
  merged_into: string | null;
}

const rowToken = (r: TokenRow): RegistryToken => ({
  token: r.token,
  kind: r.kind,
  source: r.source,
  labelEn: r.label_en,
  escoUri: r.esco_uri,
  iscoCode: r.isco_code,
  status: r.status,
  mergedInto: r.merged_into,
});

/** How many merges are followed before a chain is called broken. */
const MERGE_HOPS = 5;

export class D1RegistryStore implements RegistryStore {
  constructor(private readonly db: D1Database) {}

  private async rows(names: string[]): Promise<Map<string, RegistryToken>> {
    const out = new Map<string, RegistryToken>();
    const unique = [...new Set(names)];
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const { results } = await this.db
        .prepare(`SELECT * FROM registry_tokens WHERE token IN (${chunk.map(() => '?').join(', ')})`)
        .bind(...chunk)
        .all<TokenRow>();
      for (const r of results) out.set(r.token, rowToken(r));
    }
    return out;
  }

  async tokens(names: string[]): Promise<Map<string, RegistryToken>> {
    const found = await this.rows(names);
    const out = new Map<string, RegistryToken>();
    for (const name of names) {
      let t = found.get(name);
      for (let hop = 0; t && t.status === 'merged' && t.mergedInto && hop < MERGE_HOPS; hop++) {
        const next = t.mergedInto;
        t = found.get(next) ?? (await this.rows([next])).get(next);
        if (t) found.set(t.token, t);
      }
      if (t && t.status !== 'merged') out.set(name, t);
    }
    return out;
  }

  /**
   * Only labels that may decide (decision 0119: not the layer's own, not ambiguous or withdrawn); with `held`, every
   * label but a withdrawn one, for a mint's check that no label holds the words already.
   */
  async tokensByLabel(norm: string, kind: TokenKind, langs?: readonly string[], labelKinds?: readonly LabelKind[], opts: { held?: boolean } = {}): Promise<RegistryToken[]> {
    if ((langs && !langs.length) || (labelKinds && !labelKinds.length)) return [];
    const overlay = await hasStateOverlay(this.db);
    const which = opts.held ? (overlay ? HELD_LABEL_SQL : 'true') : overlay ? DECIDING_LABEL_SQL : NOT_LAYER_SQL;
    // `observed` is 1 for a token that holds the label, in the languages read, only as an alias a snap observed.
    const { results } = await this.db
      .prepare(
        `SELECT t.token, MIN(l.kind = 'observed') AS observed FROM registry_labels l JOIN registry_tokens t ON t.token = l.token
         WHERE l.label_norm = ? AND t.kind = ? AND ${which}${langs ? ` AND l.lang IN (${langs.map(() => '?').join(', ')})` : ''}${
           labelKinds ? ` AND l.kind IN (${labelKinds.map(() => '?').join(', ')})` : ''
         } GROUP BY t.token`,
      )
      .bind(norm, kind, ...(langs ?? []), ...(labelKinds ?? []))
      .all<{ token: string; observed: number }>();
    // A curated label (ESCO's, a national layer's) outranks an observed alias (decision 0066 (4)).
    const curated = results.filter((r) => !r.observed);
    const resolved = await this.tokens((curated.length ? curated : results).map((r) => r.token));
    const seen = new Map<string, RegistryToken>();
    for (const t of resolved.values()) seen.set(t.token, t);
    return [...seen.values()];
  }

  async tokensByLabelWords(words: readonly string[], kind: TokenKind, limit: number): Promise<{ token: RegistryToken; label: string; hits: number }[]> {
    const unique = [...new Set(words)].filter((w) => /^[\p{L}\p{N}]+$/u.test(w)).slice(0, 6);
    if (!unique.length || limit < 1) return [];
    // Whole words of the folded label: the label padded with spaces holds " word ".
    const like = unique.map(() => `(' ' || l.label_norm || ' ' LIKE ?)`);
    const deciding = (await hasStateOverlay(this.db)) ? DECIDING_LABEL_SQL : NOT_LAYER_SQL;
    const { results } = await this.db
      .prepare(
        `SELECT l.token, l.label, ${like.join(' + ')} AS hits FROM registry_labels l JOIN registry_tokens t ON t.token = l.token
         WHERE l.lang = 'en' AND l.kind <> 'observed' AND ${deciding} AND t.kind = ? AND t.status <> 'merged' AND (${like.join(' OR ')})
         ORDER BY hits DESC, length(l.label) ASC, l.label ASC, l.token ASC LIMIT ?`,
      )
      .bind(...unique.map((w) => `% ${w} %`), kind, ...unique.map((w) => `% ${w} %`), limit * 20)
      .all<{ token: string; label: string; hits: number }>();
    // The best label of each token, in the order found, then the tokens live, merges followed.
    const best = new Map<string, { label: string; hits: number }>();
    for (const r of results) if (!best.has(r.token)) best.set(r.token, { label: r.label, hits: r.hits });
    const live = await this.tokens([...best.keys()]);
    const out = new Map<string, { token: RegistryToken; label: string; hits: number }>();
    for (const [name, b] of best) {
      const t = live.get(name);
      if (t && !out.has(t.token)) out.set(t.token, { token: t, ...b });
      if (out.size >= limit) break;
    }
    return [...out.values()];
  }

  private labelStatement(l: RegistryLabel, at: number) {
    return this.db
      .prepare(
        `INSERT INTO registry_labels (label_id, embedded, token, lang, label, label_norm, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (label_id) DO NOTHING`,
      )
      .bind(l.labelId, l.embedded ? 1 : 0, l.token, l.lang, l.label, l.labelNorm, l.kind, at);
  }

  async insertToken(t: RegistryToken, labels: RegistryLabel[], at: number): Promise<boolean> {
    // One transaction; the insert itself says who created the token, so two
    // mints of one token at once leave one row (and the other's labels as aliases).
    const [inserted] = (await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO registry_tokens (token, kind, source, label_en, esco_uri, isco_code, status, merged_into, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (token) DO NOTHING`,
        )
        .bind(t.token, t.kind, t.source, t.labelEn, t.escoUri, t.iscoCode, t.status, t.mergedInto, at, at),
      ...labels.map((l) => this.labelStatement(l, at)),
    ])) as { meta?: { changes?: number } }[];
    return (inserted?.meta?.changes ?? 0) > 0;
  }

  async addLabels(labels: RegistryLabel[], at: number): Promise<void> {
    if (labels.length) await this.db.batch(labels.map((l) => this.labelStatement(l, at)));
  }

  async markEmbedded(labelIds: string[]): Promise<void> {
    const ids = [...new Set(labelIds)];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      await this.db
        .prepare(`UPDATE registry_labels SET embedded = 1 WHERE label_id IN (${chunk.map(() => '?').join(', ')})`)
        .bind(...chunk)
        .run();
    }
  }

  async recordDecision(r: SnapRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO registry_decisions (id, kind, raw, lang, decision, token, specialization, score, probability, candidates, model, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(r.id, r.kind, r.raw, r.lang, r.decision, r.token, r.specialization ? 1 : 0, r.score, r.probability, JSON.stringify(r.candidates), r.model, r.at)
      .run();
  }
}

// ── The index (Vectorize) ───────────────────────────────────────────────────

export interface IndexMatch {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface IndexVector {
  id: string;
  values: number[];
  namespace?: string;
  metadata: Record<string, string | number | boolean>;
}

/** A metadata filter: each field equal to a value, or (`$in`) to one of a set, as Vectorize takes it on an indexed field. */
export type IndexFilter = Record<string, string | number | boolean | { $in: (string | number)[] }>;

export interface VectorIndex {
  query(vector: number[], opts: { topK: number; namespace?: string; filter?: IndexFilter }): Promise<IndexMatch[]>;
  upsert(vectors: IndexVector[]): Promise<void>;
  deleteByIds(ids: string[]): Promise<void>;
  /** The stored vectors named, with values, namespace and metadata; a missing id is left out. For a metadata change, which Vectorize takes only as an upsert. */
  getByIds?(ids: string[]): Promise<IndexVector[]>;
}

/**
 * The plane's one Vectorize adapter, for both indexes. Every query asks for
 * exact scores: Vectorize scores approximately unless a query asks for the
 * stored values (`returnValues: true`, its docs' "Control over scoring
 * precision and query accuracy"), and its approximate scores sat 0.23 to 0.36
 * below the exact cosines on `token-registry-v2` (a label 0.74 against
 * itself; 2026-10-30, `scripts/work/v2-load-check.mjs`), while τ and the
 * tier-2 floor are set on exact cosines. The values are dropped here. Metadata
 * returns with every match ("all": the unindexed fields too); topK stays within
 * the 50 Vectorize allows with values or metadata.
 */
export function vectorizeIndex(binding: Vectorize): VectorIndex {
  return {
    async query(vector, opts) {
      const res = await binding.query(vector, {
        topK: Math.min(50, opts.topK),
        returnValues: true,
        returnMetadata: 'all',
        ...(opts.namespace ? { namespace: opts.namespace } : {}),
        ...(opts.filter ? { filter: opts.filter } : {}),
      });
      return res.matches.map((m) => ({ id: m.id, score: m.score, metadata: (m.metadata ?? {}) as Record<string, unknown> }));
    },
    async upsert(vectors) {
      for (let i = 0; i < vectors.length; i += 500) await binding.upsert(vectors.slice(i, i + 500));
    },
    async deleteByIds(ids) {
      for (let i = 0; i < ids.length; i += 500) await binding.deleteByIds(ids.slice(i, i + 500));
    },
    async getByIds(ids) {
      const out: IndexVector[] = [];
      // Vectorize answers at most 20 ids a call.
      for (let i = 0; i < ids.length; i += 20) {
        for (const v of await binding.getByIds(ids.slice(i, i + 20))) {
          out.push({
            id: v.id,
            values: Array.from(v.values),
            ...(v.namespace ? { namespace: v.namespace } : {}),
            metadata: (v.metadata ?? {}) as Record<string, string | number | boolean>,
          });
        }
      }
      return out;
    },
  };
}

// ── Embeddings ──────────────────────────────────────────────────────────────

/**
 * EmbeddingGemma 2's GGUF, as the phone ran it through llama.rn until
 * 2026-10-30. Never published: the v3 generation it was to define
 * (`token-registry-v3`, `jobs-listings-v3`) gave way to the LiteRT-LM file's v2
 * below when llama.rn left the app; kept for the evaluations that measured it
 * (its vectors from `scripts/work/embed-registry.mjs`).
 */
export const EMBEDDINGGEMMA_2_GGUF = 'gguf:ggml-org/embeddinggemma-2-GGUF:Q8_0';

/**
 * EmbeddingGemma 2 on the phone through LiteRT-LM, as a model id the plane
 * pins: the artefact itself, Google's text-only file in its repository
 * (`litertlm:<repo>:<file>`), since Workers AI does not run it. Its vectors
 * come from the client and from a Mac script (`scripts/work/embed-registry.mjs
 * --litert`), never from the plane (which embeds through its stand-in,
 * `PLANE_STAND_INS`, workspace decision 0084), and the v2 index generation holds
 * them (`token-registry-v2`, `jobs-listings-v2`): the founder's ruling of
 * 2026-10-30 (workspace decision 0068), since its int4 vectors are not the
 * GGUF's (cosine 0.990 at the median, `test/work-eval/embedder-litert-2026-10-30.md`)
 * and v1 is the only generation ever published.
 */
export const EMBEDDINGGEMMA_2_LITERT = 'litertlm:litert-community/embeddinggemma-2-text-270m-litert-lm:embeddinggemma-2-text-270m.litertlm';

/**
 * The vector size of each model `work-embed` may be pinned to; any other model
 * fails closed. Each generation of indexes holds one model's vectors: v1
 * bge-m3's 1024, the one published; v2 EmbeddingGemma 2's 768 from the phone's
 * LiteRT-LM file (2026-10-30). EmbeddingGemma's 768 on Workers AI (decision
 * 0067, rule 7) and the GGUF's were measured for generations never published.
 * Pinning another model in production needs new indexes of its size and every
 * label and listing embedded again.
 */
export const EMBED_DIMS_BY_MODEL: Readonly<Record<string, number>> = {
  '@cf/baai/bge-m3': 1024,
  '@cf/google/embeddinggemma-300m': 768,
  [EMBEDDINGGEMMA_2_GGUF]: 768,
  [EMBEDDINGGEMMA_2_LITERT]: 768,
};

/**
 * The models the plane cannot run itself: under such a pin a client's vector
 * is taken when sent (`readClientVector`, that model's only), and the plane
 * embeds a text the client sent none for only through the pin's stand-in
 * (`PLANE_STAND_INS`); a pin without one fails closed, and a snap without a
 * client vector meets the registry by exact label only.
 */
export const CLIENT_EMBED_MODELS: ReadonlySet<string> = new Set([EMBEDDINGGEMMA_2_GGUF, EMBEDDINGGEMMA_2_LITERT]);

/** Workers AI's EmbeddingGemma 2 (live 2026-11-12): Cofferdam Cloud's embedder under the v2 pin. */
export const WORKERS_AI_EMBEDDINGGEMMA_2 = '@cf/google/embeddinggemma-2';

/**
 * The hosted model that stands in for a client-only pin on the plane, the one
 * pair whose vectors may share an index (workspace decision 0084): Workers
 * AI's EmbeddingGemma 2 for the phone's LiteRT-LM file, measured against the
 * v2 index's own vectors before it was wired (`test/work-eval/cloud-embed-2026-11-13.md`,
 * `test/workCloudEmbed.eval.test.ts`). Under the v2 pin a request without a
 * vector (a Cofferdam Cloud user's) is embedded by it through `work-embed-cloud`,
 * with the same role prompts, at the pin's size; a phone's vector is still
 * taken when sent. A vector it makes is named by its own model where the plane
 * records one (a listing's `model`, a minted label's `model`), so the index can
 * tell the two apart, and τ and the tier-2 floor stay the pin's. Any other
 * model on `work-embed-cloud` fails closed (`stand_in_mismatch`).
 */
export const PLANE_STAND_INS: Readonly<Record<string, string>> = {
  [EMBEDDINGGEMMA_2_LITERT]: WORKERS_AI_EMBEDDINGGEMMA_2,
};

/** Whether the plane can embed a text under the pinned `work-embed`: a model it runs, or a client-only pin with a stand-in. */
export function planeEmbeds(model: string): boolean {
  return !CLIENT_EMBED_MODELS.has(model) || PLANE_STAND_INS[model] !== undefined;
}

/** The op the plane embeds with under a pin: the pin's own, or its stand-in's for a client-only pin (`embedTexts`). */
function planeEmbedOp(model: string): 'work-embed' | 'work-embed-cloud' {
  return CLIENT_EMBED_MODELS.has(model) ? 'work-embed-cloud' : 'work-embed';
}

/** How far a client vector's length may be from 1. */
export const UNIT_NORM_TOLERANCE = 1e-3;

export type ClientVectorRefusal = 'model' | 'dims' | 'values' | 'norm';

/**
 * A vector the client embedded for a request's text, as the body sends it
 * (`{ model, dims, values }`): taken only for the pinned generation's model,
 * at its size, with finite values of unit length (the phone L2-normalises).
 */
export function readClientVector(raw: unknown, model: string): { ok: true; values: number[] } | { ok: false; reason: ClientVectorRefusal } {
  const v = raw as { model?: unknown; dims?: unknown; values?: unknown } | null;
  if (!v || typeof v !== 'object' || v.model !== model) return { ok: false, reason: 'model' };
  const dims = EMBED_DIMS_BY_MODEL[model];
  if (dims === undefined || v.dims !== dims || !Array.isArray(v.values) || v.values.length !== dims) return { ok: false, reason: 'dims' };
  const values = v.values as unknown[];
  if (!values.every((x) => typeof x === 'number' && Number.isFinite(x))) return { ok: false, reason: 'values' };
  let n = 0;
  for (const x of values as number[]) n += x * x;
  if (Math.abs(Math.sqrt(n) - 1) > UNIT_NORM_TOLERANCE) return { ok: false, reason: 'norm' };
  return { ok: true, values: values as number[] };
}

export type Embedding = { ok: true; vectors: number[][]; call: WorkCall } | { ok: false; call: WorkCall };

/**
 * What a text is to the index: a `query` searched against stored labels and
 * listings (a snapped string, a hirer's task), or a `document` stored in it
 * (a label, a listing).
 */
export type EmbedRole = 'query' | 'document';

/**
 * A model's prompts per role, prefixed to every text it embeds. EmbeddingGemma
 * was trained with them (its model card's retrieval prompts, as the
 * 2026-10-25 encoder comparison used them); bge-m3 takes none.
 */
export const EMBED_PROMPTS_BY_MODEL: Readonly<Record<string, Readonly<Record<EmbedRole, string>>>> = {
  '@cf/google/embeddinggemma-300m': { query: 'task: search result | query: ', document: 'title: none | text: ' },
  // The phone and the Mac script prefix the same two (the coordinator's spec, 2026-10-26).
  [EMBEDDINGGEMMA_2_GGUF]: { query: 'task: search result | query: ', document: 'title: none | text: ' },
  [EMBEDDINGGEMMA_2_LITERT]: { query: 'task: search result | query: ', document: 'title: none | text: ' },
};

export interface EmbedOptions extends ExecutorOptions {
  role: EmbedRole;
  /** Overrides the op's timeout for this call: a listing's batched calls wait longer for a cold model (`publishListing`). */
  timeoutMs?: number;
}

/**
 * The hosted embedders that take OpenAI's request (`{ input, dimensions }`) and
 * answer `data: [{ index, embedding }]`; the others take `{ text }` and answer
 * `data` as the vectors themselves (bge-m3, EmbeddingGemma 300M).
 */
const OPENAI_SHAPED_EMBEDDERS: ReadonlySet<string> = new Set([WORKERS_AI_EMBEDDINGGEMMA_2]);

/** An answer's vectors in the texts' order, or null when it is not `count` vectors of `dims` finite values. */
function embeddingsOf(result: unknown, count: number, dims: number | undefined): number[][] | null {
  const data = (result as { data?: unknown } | null)?.data;
  if (dims === undefined || !Array.isArray(data) || data.length !== count) return null;
  const out: (number[] | undefined)[] = new Array<number[] | undefined>(count);
  for (const [i, d] of (data as unknown[]).entries()) {
    const item = d as { index?: unknown; embedding?: unknown } | null;
    const at = Array.isArray(d) ? i : typeof item?.index === 'number' ? item.index : -1;
    const v = Array.isArray(d) ? d : item?.embedding;
    if (!Number.isInteger(at) || at < 0 || at >= count || out[at] || !Array.isArray(v) || v.length !== dims) return null;
    if (!(v as unknown[]).every((x) => typeof x === 'number' && Number.isFinite(x))) return null;
    out[at] = v as number[];
  }
  return out as number[][];
}

/** A vector scaled to unit length, as the phone's are and as `readClientVector` requires of them. */
function unitLength(v: number[]): number[] {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  return n > 0 ? v.map((x) => x / n) : v;
}

/**
 * Embed texts in their role with the pinned `work-embed`: on its own model when
 * the plane runs it, else through the pin's stand-in on `work-embed-cloud`
 * (`PLANE_STAND_INS`), at the pin's size and with its prompts, the answer's
 * vectors at unit length; the call is named by the model that ran. Fails
 * closed on a pin without a stand-in, on another model pinned to
 * `work-embed-cloud`, and on a missing or misshapen answer.
 */
export async function embedTexts(inference: Inference, texts: string[], opts: EmbedOptions): Promise<Embedding> {
  const now = opts.now ?? Date.now;
  const pinned = await inference.model('work-embed');
  const t0 = now();
  const prompt = EMBED_PROMPTS_BY_MODEL[pinned]?.[opts.role] ?? '';
  const prompted = prompt ? texts.map((t) => prompt + t) : texts;
  const dims = EMBED_DIMS_BY_MODEL[pinned];
  let op: 'work-embed' | 'work-embed-cloud' = 'work-embed';
  let model = pinned;
  if (CLIENT_EMBED_MODELS.has(pinned)) {
    const standIn = PLANE_STAND_INS[pinned];
    const hosted = standIn ? await inference.model('work-embed-cloud') : undefined;
    if (!standIn || hosted !== standIn) {
      // No hosted call: the plane does not run this model and no measured stand-in is pinned; the call is not metered.
      opts.log?.({ event: 'work_embed_failed', model: pinned, reason: standIn ? 'stand_in_mismatch' : 'no_plane_embedder' });
      return { ok: false, call: { op: standIn ? 'work-embed-cloud' : 'work-embed', model: hosted ?? pinned, ok: false, ms: 0, usage: { tokensIn: 0, tokensOut: 0, neurons: null } } };
    }
    op = 'work-embed-cloud';
    model = hosted;
  }
  // The stand-in reads each text as the phone writes it (NFC, each run of white space one space; the app's `embeddingInput`).
  const asPhone = op === 'work-embed-cloud' ? prompted.map((t) => t.normalize('NFC').replace(/\s+/g, ' ').trim()) : prompted;
  const request = OPENAI_SHAPED_EMBEDDERS.has(model) ? { input: asPhone, dimensions: dims } : { text: asPhone };
  let result: unknown;
  try {
    result = await inference.run(op, request, { signal: opts.signal, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
  } catch (err) {
    opts.log?.({ event: 'work_embed_failed', model, reason: failureCode(err) });
    return { ok: false, call: { op, model, ok: false, ms: now() - t0, usage: estimatedUsage(request) } };
  }
  const usage = usageOrEstimate(result, request);
  const vectors = embeddingsOf(result, texts.length, dims);
  const call: WorkCall = { op, model, ok: vectors !== null, ms: now() - t0, usage };
  if (!vectors) {
    opts.log?.({ event: 'work_embed_failed', model, reason: 'bad_shape' });
    return { ok: false, call };
  }
  return { ok: true, vectors: op === 'work-embed-cloud' ? vectors.map(unitLength) : vectors, call };
}

// ── Retrieve, then choose ───────────────────────────────────────────────────

export type SnapDecision = 'label' | 'auto' | 'chosen' | 'pivot' | 'minted' | 'unmatched';

export interface Tau {
  /** At or above: the best candidate is taken without a model. */
  auto: number;
  /** Down to here, Clef adjudicates; below, a mint (or no certificate). */
  low: number;
}

/**
 * bge-m3's values, set before tuning on the seed set. Decision 0018's example
 * (`marine-electrician` 0.91 against `electrician`, adjudicated a
 * specialization) sits inside the band, so τ_auto is above it.
 */
export const DEFAULT_TAU: Tau = { auto: 0.95, low: 0.6 };

/**
 * τ follows the embedding model, since every model has its own cosine scale:
 * pinning another `work-embed` brings its values (decision 0067, rule 7).
 * A model without values here takes `DEFAULT_TAU`.
 *
 * EmbeddingGemma's were set against bge-m3's on 2,000 of ESCO's own
 * alternative and hidden labels, held out (`test/registry.tau.test.ts`,
 * `test/work-eval/tau-embeddinggemma-300m-2026-10-26.md`): at 0.81 it takes
 * no more strings without Clef than bge-m3 does at 0.95 (37.5% against 40.4%),
 * 92.1% of them right against 83.5% (an occupation 86.3% against 62.4%); at
 * 0.45 it leaves out of the band no more strings whose token was among the
 * best five (0.1%).
 *
 * The v2 generation's, EmbeddingGemma 2's LiteRT-LM file, by the same method on
 * the registry's v2 vectors (`test/work-eval/tau-embeddinggemma-2-text-270m-litert-lm-…-2026-10-30.md`):
 * at 0.96 it takes 36.4% of the strings without Clef, 84.5% of them right
 * (an occupation 73.7% against bge-m3's 62.4%), and at 0.81 it leaves out of
 * the band 0.1% of strings whose token was among the best five, the GGUF's
 * values on its own scale. Every model the plane cannot run has its own here
 * (`test/workRegistryTools.test.ts`), so pinning one never falls back to
 * bge-m3's, which sit below this model's unrelated pairs.
 */
export const DEFAULT_TAU_BY_MODEL: Readonly<Record<string, Tau>> = {
  '@cf/baai/bge-m3': DEFAULT_TAU,
  '@cf/google/embeddinggemma-300m': { auto: 0.81, low: 0.45 },
  // EmbeddingGemma 2's GGUF on its own scale (unrelated labels 0.68 on average, crowded at the top), on held-out ESCO
  // labels from its llama-embedding vectors, the same at 768 and 512 dimensions (test/work-eval, 2026-10-27).
  [EMBEDDINGGEMMA_2_GGUF]: { auto: 0.96, low: 0.81 },
  // The v2 generation: EmbeddingGemma 2's LiteRT-LM file (unrelated labels 0.685), from the registry's v2 vectors
  // and held-out ESCO labels embedded as the phone embeds them (test/work-eval, 2026-10-30).
  [EMBEDDINGGEMMA_2_LITERT]: { auto: 0.96, low: 0.81 },
};

/** τ as `WORK_TAU_AUTO` and `WORK_TAU_LOW` set it: either, both or neither. */
export interface TauSetting {
  auto?: number;
  low?: number;
}

/** The model's τ, with what the environment sets in place of its values; a pair with low not below auto keeps the model's. */
export function tauFor(model: string, setting: TauSetting = {}): Tau {
  const base = DEFAULT_TAU_BY_MODEL[model] ?? DEFAULT_TAU;
  const t = { auto: setting.auto ?? base.auto, low: setting.low ?? base.low };
  return t.low < t.auto ? t : base;
}

/** Clef's pick counts at or above this; below, the candidates are refused. */
export const ADJUDICATION_FLOOR = 0.5;
/** A chosen candidate is a specialization above this. */
export const SPECIALIZATION_FLOOR = 0.5;
/** Candidates Clef is shown at most, best first. */
export const ADJUDICATION_CANDIDATES = 5;
/** The longest raw string the registry takes. */
export const RAW_MAX_CHARS = 120;

/** `WORK_TAU_AUTO` and `WORK_TAU_LOW`, each kept only in (0, 1]; `tauFor` joins them to the model's values. */
export function parseTau(auto: string | undefined, low: string | undefined): TauSetting {
  const n = (raw: string | undefined) => {
    const v = Number(raw);
    return raw && Number.isFinite(v) && v > 0 && v <= 1 ? v : undefined;
  };
  const out: TauSetting = {};
  const a = n(auto);
  const l = n(low);
  if (a !== undefined) out.auto = a;
  if (l !== undefined) out.low = l;
  return out;
}

export interface SnapInput {
  kind: TokenKind;
  raw: string;
  lang: BlockLang;
  /** False for a hirer's words: an intent snaps to what exists, never mints and leaves no alias. Default true. A certificate never mints either way. */
  mint?: boolean;
  /**
   * A worker's occupation or skill only: the coarse region of their listing
   * (`br-sp`, `mx`, `us-tx`), so the model steps read the string in its
   * regional variant ("Encanador" in Brazilian Portuguese). Context for Clef's
   * state and the pivot, never a rule: no step prefers a label of that
   * language or region, it decides nothing without a model, and it is not
   * stored. Never a certificate's: a claim names its own jurisdiction, and a
   * market never names one for it.
   */
  market?: string;
  /**
   * The string's vectors as the client embedded them (EmbeddingGemma 2 on the
   * phone), already checked against the pinned model (`readClientVector`):
   * the query the snap searches with, and the document a mint stores for the
   * string's own label. Without a query vector the plane embeds the string,
   * or, under a pin it cannot run, the snap ends at the exact label.
   */
  vectors?: { query?: number[]; document?: number[] };
  /**
   * The string's query vector as the plane already embedded it, with the
   * model that made it: a listing embeds all its claims in one call before
   * they snap (`publishListing`), so a snap does not make a call of its own.
   * The client's `vectors.query` wins when both are set.
   */
  planeQuery?: { values: number[]; model: string };
}

export interface Candidate {
  token: string;
  labelEn: string;
  /** The label that matched, as written, and its language (null when its vector names none). */
  matched: string;
  matchedLang: string | null;
  /** The matched label's region, a national layer's (`us`); null or absent for ESCO's and a mint's labels. */
  matchedRegion?: string | null;
  score: number;
  /**
   * With the languages `candidatesFor` was given: the best score through one
   * of the nearest labels in them that may decide (`vectorMayDecide`), null
   * when none of those is.
   */
  scoped?: number | null;
  /**
   * The matched label's id when it is the Cofferdam layer's own (generated or
   * corrected) or marked ambiguous: recorded with the decision, so a decision
   * that label routed can be found and snapped again after a withdrawal
   * (decision 0119, ruling 5).
   */
  via?: string;
}

/** The English pivot as a snap read it (`work-pivot`). */
export interface SnapPivot {
  /** The string's English name. */
  english: string;
  /** The token the name names (the one token holding it as an English label, else its slug), or null. */
  token: string | null;
  /** The band showed that token to Clef after the nearest candidates, as entry `c${candidates.length}`, since they did not hold it. */
  added: boolean;
}

export interface SnapResult {
  decision: SnapDecision;
  token: string | null;
  labelEn: string | null;
  specialization: boolean;
  score: number | null;
  probability: number | null;
  /** The nearest candidates, best first, as the band showed them to Clef (`c0`, `c1`, …). */
  candidates: Candidate[];
  /** The English name, when the snap read one: in the band, with the pivot in the band, or at step 3. */
  pivot?: SnapPivot;
  calls: WorkCall[];
}

export interface RegistryDeps {
  inference: Inference;
  store: RegistryStore;
  index: VectorIndex;
  /** What the environment sets of τ; the rest is the embedding model's (`tauFor`). */
  tau?: TauSetting;
  /**
   * The English pivot in the band (`WORK_PIVOT_BAND`; workspace decision 0018, amendment proposed 2026-10-30): a
   * worker's Portuguese or Spanish occupation or skill asks `work-pivot` in parallel with the embedding, and the token
   * its English name names joins Clef's candidates (the module comment). Off unless true.
   */
  pivotBand?: boolean;
  /** How hard a reasoning pivot thinks (`PIVOT_EFFORT` unless an evaluation sets another). */
  pivotEffort?: PivotEffort;
  /**
   * When the caller needs the snap's answer by (epoch ms): the fallback's, sooner than `PIVOT_BUDGET_MS` from its start,
   * and every other model call of the snap (the query's embedding, Clef, a mint's document vectors), whose wait is
   * the op's own or the time left, whichever is shorter. A Clef call with no time left is not made (no snap); a mint
   * with none left keeps its labels unembedded, where the exact label still finds them. A listing publish sets it.
   */
  deadline?: number;
  now?: () => number;
  /** A new decision id (default: a random UUID). */
  newId?: () => string;
  log?: (fields: Record<string, unknown>) => void;
}

/** The JSON-mode request for a new token's English pivot. */
export const PIVOT_FIELDS = {
  english: {
    type: 'text',
    instructions: 'The plain international English name, singular and in lower case, without rank, grade, employer or place.',
  },
} satisfies FieldSet;

/** The message names the string's language, and for a worker's string the variant and the market (`adjudicationState`), as context. */
const PIVOT_SYSTEM: Record<'pos' | 'skill', string> = {
  pos: 'You name occupations. Given a job title in any language, with the language it is written in and, when known, where the worker who wrote it is, answer only with JSON: the plain international English name of the occupation ("Terceiro Oficial de Máquinas" is "marine engineer", "Plomero Oficial" is "plumber").',
  skill: 'You name skills. Given a skill in any language, with the language it is written in and, when known, where the worker who wrote it is, answer only with JSON: its plain international English name ("soldagem TIG" is "tig welding").',
};

const PIVOT_OK = /^[a-z][a-z' -]{0,58}[a-z]$/;

/** A pivot as the registry takes it: lower case Latin letters, spaces, hyphens and apostrophes, two to six words. */
export function validPivot(english: string): string | null {
  const v = english.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
  const words = v.split(' ').length;
  return PIVOT_OK.test(v) && words <= 6 ? v : null;
}

// ── The pivot on a reasoning model ─────────────────────────────────────────

/**
 * The founder's rulings of 2026-10-31: the fallback reads a regional string on
 * DeepSeek V4.1 Flash, with the context to pick the label, since a wrong
 * profile costs more than a few cents; then, "maybe we don't need DeepSeek at
 * highest level for this", the cheapest setting that reads as well. On a model
 * that reasons (`reasoningPivot`), the pivot reads the string as the worker
 * who wrote it means it, with its language variant and market, says whether
 * the words name one occupation (or skill), and, shown the registry's nearest
 * candidates, picks the one that is this work, or none (`fallbackFind` has the
 * rest). Measured on the 39 locale cases on the v2 replica, the whole fallback
 * two strings at a time: 33 right with reasoning off (a median 3.8 s, 28 s at
 * most, $0.00012 a string), 29 at low and 30 at high, which time out and meet
 * the rate limit more often (a median 5 s, up to 48 s).
 */
export type PivotEffort = 'none' | 'low' | 'high';
export const PIVOT_EFFORT: PivotEffort = 'none';
/** The answer's room at each effort, the thinking included (`jobProfile.ts` measured the same model). */
const PIVOT_MAX_OUT: Record<PivotEffort, number> = { none: 1_500, low: 6_000, high: 16_000 };
/** How many English labels sharing the title's words the fallback's second list shows. */
export const WORD_CANDIDATES = 8;
/** Waits before another try when Workers AI refuses a pivot call for its rate (429, capacity). */
const PIVOT_RETRY_MS = [2_000, 5_000];
/**
 * The whole fallback's time, its calls and their tries together, unless the caller's `RegistryDeps.deadline` is
 * sooner: a listing publish stops starting snaps at 30 s and ends every snap's calls by its own deadline, so that it
 * answers the phone within 60 s (`listings.ts`, `SNAP_DEADLINE_MS`).
 */
export const PIVOT_BUDGET_MS = 18_000;

/** The least time left for a snap to start a model call under `RegistryDeps.deadline`. */
export const SNAP_CALL_MIN_MS = 1_000;

/** A model call's wait under the caller's deadline: the op's own, or the time left if shorter; null when too little is left. */
function waitWithin(deps: RegistryDeps, opMs: number): { timeoutMs?: number } | null {
  if (deps.deadline === undefined) return {};
  const left = deps.deadline - (deps.now ?? Date.now)();
  return left < SNAP_CALL_MIN_MS ? null : { timeoutMs: Math.min(opMs, left) };
}
/** One pivot call's longest wait, as the op pins it (`inference/index.ts` `work-pivot`), however much time is left. */
const PIVOT_CALL_MS = 20_000;
/** The least time left for the fallback's second call to be asked at all. */
const SECOND_CALL_MIN_MS = 5_000;
const rateLimited = (err: unknown) => /\b429\b|rate limit|per min|capacity|\b3040\b/i.test(err instanceof Error ? err.message : String(err));

/** Whether the pivot's model reasons before it answers, and so takes the reading request. */
export const reasoningPivot = (model: string): boolean => model.startsWith('@cf/deepseek-ai/') || /gpt-oss/.test(model);

/** What the pivot reads: a worker's title or skill (the snap's string), or a hirer's whole request (`requestFallback`). */
export type PivotSubject = 'title' | 'request';

const READING_SYSTEM: Record<'pos' | 'skill', string> = {
  pos: [
    'You read job titles as the worker who wrote them means them. Given a job title, the language variant it is written in and the country of the worker, answer only with JSON.',
    'Regional and colloquial words keep the meaning they have in that country, which can differ from the same word elsewhere ("Pedreiro" in Brazil is a bricklayer).',
    '',
    'Fields:',
    '- english: the job title an English-speaking employer would write for this work, singular and in lower case, without rank, grade, employer or place.',
    '- duties: one short English sentence on what this worker does.',
    '- specific: true when the title alone names one occupation; false when it fits several different occupations (a bare "assistant").',
  ].join('\n'),
  skill: [
    'You read skills as the worker who wrote them means them. Given a skill, the language variant it is written in and the country of the worker, answer only with JSON.',
    'Regional and colloquial words keep the meaning they have in that country, which can differ from the same word elsewhere.',
    '',
    'Fields:',
    '- english: the plain international English name of the skill, in lower case ("soldagem TIG" is "tig welding").',
    '- duties: one short English sentence on what someone with this skill does.',
    '- specific: true when the words name one skill; false when they fit several different skills.',
  ].join('\n'),
};
const REQUEST_SYSTEM = [
  'You read requests for work as the person who wrote them means them. Given a request, the language variant it is written in and the country, answer only with JSON about the one occupation the request asks for.',
  'Regional and colloquial words keep the meaning they have in that country, which can differ from the same word elsewhere ("Pedreiro" in Brazil is a bricklayer).',
  '',
  'Fields:',
  '- english: the job title an English-speaking employer would write for this work, singular and in lower case, without rank, grade, employer or place.',
  '- duties: one short English sentence on what this worker does.',
  '- specific: true when the request names one occupation; false when it fits several different occupations or names none.',
].join('\n');
const CHOICE_FIELD: Record<PivotSubject, Record<'pos' | 'skill', string>> = {
  title: {
    pos: '- choice: the key of the listed occupation that is this work as the worker means it, or "none" when none of them is; a listed occupation that only shares a word with the title is not it.',
    skill: '- choice: the key of the listed skill that is this skill as the worker means it, or "none" when none of them is; a listed skill that only shares a word with it is not it.',
  },
  request: {
    pos: '- choice: the key of the listed occupation the request asks for, or "none" when none of them is.',
    skill: '- choice: the key of the listed skill the request asks for, or "none" when none of them is.',
  },
};

/** A candidate as the pivot is shown it, in the band's words: "plumber (matched "Canalizador", Portuguese)". */
const entryLine = (e: BandEntry, i: number) => {
  const where = labelLocale(e.matchedLang, e.matchedRegion);
  return `- c${i}: ${e.labelEn} (matched "${e.matched}"${where ? `, ${where}` : ''})`;
};

/** A hirer's request with its locale, as the pivot reads it (the job profile's words, `jobProfile.ts` `postedIn`). */
export function requestPivotState(text: string, lang: string, region?: string | null): string {
  return `A request for work written in ${languageName(lang, region)}${region ? ` by someone hiring in ${regionName(region)}` : ''}:\n${text}`;
}

/**
 * The pivot's request on the pinned model: on a reasoning model, the reading
 * (the OpenAI JSON-schema wrapper, as `jobProfile.ts` asks DeepSeek, at
 * `PIVOT_EFFORT`), the nearest candidates listed by key when there are any;
 * on any other model, today's JSON-mode naming, which reads no candidate.
 */
export function pivotRequest(
  model: string,
  kind: 'pos' | 'skill',
  state: string,
  raw: string,
  entries: readonly BandEntry[] = [],
  subject: PivotSubject = 'title',
  effort: PivotEffort = PIVOT_EFFORT,
  heading?: string,
): Record<string, unknown> {
  if (!reasoningPivot(model)) return fieldsRequest(model, PIVOT_FIELDS, { name: 'pivot', system: PIVOT_SYSTEM[kind], user: state, state: raw });
  const keys = entries.map((_, i) => `c${i}`);
  const system = subject === 'request' ? REQUEST_SYSTEM : READING_SYSTEM[kind];
  const listed = heading ?? `The registry's nearest ${kind === 'pos' ? 'occupations' : 'skills'}`;
  const schema = {
    type: 'object',
    properties: {
      english: { type: 'string' },
      duties: { type: 'string' },
      specific: { type: 'boolean' },
      ...(keys.length ? { choice: { type: 'string', enum: [...keys, 'none'] } } : {}),
    },
    required: ['english', 'duties', 'specific', ...(keys.length ? ['choice'] : [])],
    additionalProperties: false,
  };
  return {
    messages: [
      { role: 'system', content: keys.length ? `${system}\n${CHOICE_FIELD[subject][kind]}` : system },
      { role: 'user', content: keys.length ? `${state}\n\n${listed}:\n${entries.map(entryLine).join('\n')}` : state },
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'pivot', schema, strict: true } },
    // Reasoning off reads at temperature 0, as `jobProfile.ts` asks the same model; gpt-oss cannot turn it off.
    ...(model.startsWith('@cf/deepseek-ai/')
      ? { reasoning_effort: effort, max_completion_tokens: PIVOT_MAX_OUT[effort], ...(effort === 'none' ? { temperature: 0 } : {}) }
      : { reasoning_effort: effort === 'none' ? 'low' : effort, max_tokens: PIVOT_MAX_OUT[effort === 'none' ? 'low' : effort] }),
  };
}

/**
 * One pivot call before `deadline`, its timeout the time left, tried again when Workers AI refuses it for its rate
 * while a try still fits; never after the caller cancelled it.
 */
async function runPivot(deps: RegistryDeps, req: Record<string, unknown>, deadline: number, signal?: AbortSignal): Promise<unknown> {
  const now = deps.now ?? Date.now;
  for (let attempt = 0; ; attempt++) {
    const left = deadline - now();
    if (left < 1_000) throw new InferenceTimeout('work-pivot', Math.max(0, left));
    try {
      return await deps.inference.run('work-pivot', req, { timeoutMs: Math.min(left, PIVOT_CALL_MS), ...(signal ? { signal } : {}) });
    } catch (err) {
      const wait = PIVOT_RETRY_MS[attempt];
      if (signal?.aborted || wait === undefined || !rateLimited(err) || now() + wait + 1_000 > deadline) throw err;
      deps.log?.({ event: 'work_pivot_retried', reason: 'rate_limited', attempt: attempt + 1 });
      await new Promise((r) => setTimeout(r, wait));
      if (signal?.aborted) throw err;
    }
  }
}

/** What the pivot read: its English name (none when it named nothing valid, or said the words fit several), and the candidate it chose. */
export interface PivotReading {
  english: string | null;
  choice: BandEntry | null;
}

/**
 * An answer's JSON object in any of Workers AI's shapes, as `parse.ts` `resultObject` reads one (the message content
 * first, a code fence stripped, never an array), kept here so the registry imports nothing of the chat.
 */
function answerObject(result: unknown): Record<string, unknown> | null {
  const r = (result ?? {}) as { choices?: { message?: { content?: unknown } }[]; response?: unknown };
  let v: unknown = r.choices?.[0]?.message?.content ?? r.response;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, ''));
    } catch {
      return null;
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * The pivot's answer, or null out of shape. A choice names a candidate it was shown, by key; words the pivot says fit
 * several occupations name none and choose none, so a generic word never becomes a candidate's alias.
 */
export function readPivot(model: string, result: unknown, entries: readonly BandEntry[] = []): PivotReading | null {
  if (!reasoningPivot(model)) {
    const read = readFieldsAnswer(model, PIVOT_FIELDS, result);
    return read.ok ? { english: typeof read.fields.english?.value === 'string' ? validPivot(read.fields.english.value) : null, choice: null } : null;
  }
  const a = answerObject(result);
  if (!a) return null;
  if (a.specific === false) return { english: null, choice: null };
  const key = typeof a.choice === 'string' ? /^c(\d+)$/.exec(a.choice) : null;
  const choice = key ? (entries[Number(key[1])] ?? null) : null;
  const english = typeof a.english === 'string' ? validPivot(a.english) : null;
  return { english, choice };
}

/**
 * A snap's English pivot (`work-pivot`): one call at most, started before the band (in parallel with the embedding)
 * or when step 3 needs the name, and read once. A call started and never read (a τ_auto take, a failed embedding, a
 * store or index failure) is metered when the snap ends: as it answered, or, still running, cancelled and metered at
 * its estimated input, as any call that ends without an answer is.
 */
class PivotAsk {
  private done: Promise<{ reading: PivotReading; call: WorkCall }> | null = null;
  /** The call once it ended, read or not. */
  private ended: { reading: PivotReading; call: WorkCall } | null = null;
  private read: Promise<PivotReading> | null = null;
  private cancel: (() => WorkCall) | null = null;
  /** When the fallback must have answered: `PIVOT_BUDGET_MS` from the first call's start, or the caller's sooner deadline. */
  deadline = Infinity;

  constructor(
    private readonly deps: RegistryDeps,
    private readonly calls: WorkCall[],
  ) {}

  /**
   * Starts the call, unless it has started. Its message is Clef's band state, the string with its locale, or a
   * hirer's whole request with its own; on a reasoning model, with the nearest candidates to choose from when there
   * are any (none for the band's early call, which runs before the search).
   */
  async start(kind: 'pos' | 'skill', state: string, raw: string, entries: readonly BandEntry[] = [], subject: PivotSubject = 'title'): Promise<void> {
    if (this.done) return;
    const deps = this.deps;
    const now = deps.now ?? Date.now;
    const model = await deps.inference.model('work-pivot');
    if (this.done) return;
    const t0 = now();
    this.deadline = Math.min(t0 + PIVOT_BUDGET_MS, deps.deadline ?? Infinity);
    // The pivot is free text by nature, so it never reads a field back as a span: its answer is validated as a pivot,
    // and a choice is read only as a key of the candidates it was shown.
    const req = pivotRequest(model, kind, state, raw, entries, subject, deps.pivotEffort);
    const ctl = new AbortController();
    const unanswered = (): WorkCall => ({ op: 'work-pivot', model, ok: false, ms: now() - t0, usage: estimatedUsage(req) });
    const nothing: PivotReading = { english: null, choice: null };
    this.cancel = () => {
      ctl.abort();
      return unanswered();
    };
    this.done = (async () => {
      try {
        const result = await runPivot(deps, req, this.deadline, ctl.signal);
        const read = readPivot(model, result, entries);
        const call: WorkCall = { op: 'work-pivot', model, ok: read !== null, ms: now() - t0, usage: usageOrEstimate(result, req) };
        return { reading: read ?? nothing, call };
      } catch (err) {
        // A call the snap cancelled is no failure of the model's.
        if (!ctl.signal.aborted) deps.log?.({ event: 'work_pivot_failed', model, reason: failureCode(err) });
        return { reading: nothing, call: unanswered() };
      }
    })();
    void this.done.then((r) => {
      this.ended = r;
    });
  }

  /** What the started call read, once it ends: nothing when none started, or when it failed. Its call joins the snap's calls once. */
  reading(): Promise<PivotReading> {
    if (!this.done) return Promise.resolve({ english: null, choice: null });
    this.read ??= this.done.then(({ reading, call }) => {
      this.calls.push(call);
      return reading;
    });
    return this.read;
  }

  /** The English name alone, as the band reads it: null when none started, or when it failed or named nothing valid. */
  async english(): Promise<string | null> {
    return (await this.reading()).english;
  }

  /** Meters a started call no step read: as it ended, or, still running, cancelled. */
  settle(): void {
    if (!this.cancel || this.read) return;
    this.calls.push(this.ended ? this.ended.call : this.cancel());
    this.read = Promise.resolve({ english: null, choice: null });
  }
}

/**
 * The token an English name names: the one token holding it as an English label (a curated label before an observed
 * alias, as in the shortcut), else the token whose slug it is, else none. The name is a label far more often than a
 * slug: "truck driver" is no token's slug, but one of ESCO's alternative labels for its cargo vehicle driver. Only
 * English labels count, since another language may use the word for something else (ESCO's Spanish gives
 * "instructor" to its air force officer). A label several tokens hold ("electrician", which ESCO also gives three
 * other occupations) leaves the choice to the slug.
 */
async function pivotToken(store: RegistryStore, kind: TokenKind, english: string, labelKinds?: readonly LabelKind[]): Promise<RegistryToken | null> {
  const named = await store.tokensByLabel(labelNorm(english), kind, ['en'], labelKinds);
  if (named.length === 1) return named[0]!;
  const slug = tokenOf(kind, english);
  return (await store.tokens([slug])).get(slug) ?? null;
}

/** Words an English title shares with too many labels to tell them apart. */
const STOP_WORDS = new Set(['and', 'the', 'for', 'with', 'from']);

/**
 * What the fallback found for a string: the token and how (a candidate chosen, the title's own token, a candidate of
 * the second list), and the English title; `unsure` when no token was found and a mint of the title is not safe: an
 * English label of the registry holds it (a mint would copy it), or the second list was found but not asked (too
 * little time) or not answered (a failed call), so a label it holds may still be the one. The string then stays
 * unmatched, and snaps again at its next publish.
 */
export interface FallbackFind {
  token: RegistryToken | null;
  english: string | null;
  via: 'choice' | 'title' | 'words' | null;
  unsure?: true;
}

/** One more pivot call (`fallbackFind`'s second list): its reading, or null when it failed; its call metered either way. */
async function askPivot(
  deps: RegistryDeps,
  calls: WorkCall[],
  kind: 'pos' | 'skill',
  state: string,
  raw: string,
  entries: readonly BandEntry[],
  subject: PivotSubject,
  heading: string,
  deadline: number,
): Promise<PivotReading | null> {
  const now = deps.now ?? Date.now;
  const model = await deps.inference.model('work-pivot');
  const req = pivotRequest(model, kind, state, raw, entries, subject, deps.pivotEffort, heading);
  const t0 = now();
  try {
    const result = await runPivot(deps, req, deadline);
    const read = readPivot(model, result, entries);
    calls.push({ op: 'work-pivot', model, ok: read !== null, ms: now() - t0, usage: usageOrEstimate(result, req) });
    return read;
  } catch (err) {
    calls.push({ op: 'work-pivot', model, ok: false, ms: now() - t0, usage: estimatedUsage(req) });
    deps.log?.({ event: 'work_pivot_failed', model, reason: failureCode(err) });
    return null;
  }
}

/**
 * The fallback after the pivot's first reading (the founder's rulings of 2026-10-31): a candidate it chose; else, on
 * a reasoning model, the English title's own token, through a preferred English label of one token or the token of
 * its slug, never an alternative label alone ("teacher" is one of the politics lecturer's, OD-28); else the English
 * labels that share the title's words, shown in a second call that may choose one ("gas station attendant" finds
 * ESCO's "gas station salesperson", which no embedding of the title was made to find), asked only while `deadline` leaves it
 * time. On any other model the title goes through any English label, as before. Nothing here mints or keeps an
 * alias: the caller does.
 */
async function fallbackFind(
  deps: RegistryDeps,
  calls: WorkCall[],
  kind: 'pos' | 'skill',
  state: string,
  raw: string,
  _shown: readonly BandEntry[],
  reading: PivotReading,
  subject: PivotSubject,
  deadline: number,
): Promise<FallbackFind> {
  const live = async (token: string) => (await deps.store.tokens([token])).get(token) ?? null;
  const { english, choice } = reading;
  if (choice) return { token: await live(choice.token), english, via: 'choice' };
  if (!english) return { token: null, english: null, via: null };
  if (!reasoningPivot(await deps.inference.model('work-pivot'))) return { token: await pivotToken(deps.store, kind, english), english, via: 'title' };
  const own = await pivotToken(deps.store, kind, english, ['preferred']);
  if (own) return { token: own, english, via: 'title' };
  // A title another label holds (an alternative label, a hidden one) is no new token's to take: a mint would copy it.
  const held = (await deps.store.tokensByLabel(labelNorm(english), kind, ['en'], undefined, { held: true })).length > 0;
  const words = labelNorm(english)
    .split(' ')
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  // A token the first list showed comes back when a label of it shares the title's words: that label is news.
  const found = await deps.store.tokensByLabelWords(words, kind, WORD_CANDIDATES);
  if (!found.length) return { token: null, english, via: null, ...(held ? { unsure: true } : {}) };
  // A second list found but not asked in time is no answer: a label it holds may be the one, so nothing mints.
  if (deadline - (deps.now ?? Date.now)() < SECOND_CALL_MIN_MS) return { token: null, english, via: null, unsure: true };
  const entries: BandEntry[] = found.map((f) => ({ token: f.token.token, labelEn: f.token.labelEn, matched: f.label, matchedLang: 'en' }));
  const heading = `The registry's ${kind === 'pos' ? 'occupations' : 'skills'} whose English labels share words with "${english}"`;
  const second = await askPivot(deps, calls, kind, state, raw, entries, subject, heading, deadline);
  if (second?.choice) return { token: await live(second.choice.token), english, via: 'words' };
  // A failed second call is no answer either; a clean none leaves a title no label holds free to mint.
  return { token: null, english, via: null, ...(held || second === null ? { unsure: true } : {}) };
}

/**
 * The fallback alone, for a worker's string and its nearest candidates as step 3 reads them, without minting,
 * keeping an alias or recording a decision: for evaluations.
 */
export async function pivotFallback(
  deps: RegistryDeps,
  input: { kind: 'pos' | 'skill'; raw: string; locale: StringLocale; candidates: readonly BandEntry[] },
): Promise<FallbackFind & { calls: WorkCall[] }> {
  return withCalls(async (calls) => {
    const pivot = new PivotAsk(deps, calls);
    const state = adjudicationState(input.kind, input.raw, input.locale);
    await pivot.start(input.kind, state, input.raw, input.candidates);
    return { ...(await fallbackFind(deps, calls, input.kind, state, input.raw, input.candidates, await pivot.reading(), 'title', pivot.deadline)), calls };
  });
}

/**
 * The fallback for a hirer's request whose needs passed no occupation (`hire.ts` step 3; the founder's ruling of
 * 2026-10-31): the pivot reads the whole request with its language and region, shown the nearest occupations, and
 * names the one it asks for, found as step 3 finds a worker's (`fallbackFind`). It never mints, and a hirer's words
 * never become an alias. A store or index failure throws a `WorkCallsError` carrying the pivot's calls.
 */
export async function requestFallback(
  deps: RegistryDeps,
  input: { request: string; lang: string; region?: string | null; candidates: readonly BandEntry[] },
): Promise<{ token: RegistryToken | null; english: string | null; calls: WorkCall[] }> {
  return withCalls(async (calls) => {
    const pivot = new PivotAsk(deps, calls);
    const state = requestPivotState(input.request, input.lang, input.region);
    await pivot.start('pos', state, input.request, input.candidates, 'request');
    const found = await fallbackFind(deps, calls, 'pos', state, input.request, input.candidates, await pivot.reading(), 'request', pivot.deadline);
    return { token: found.token, english: found.english, calls };
  });
}

/**
 * The nearest tokens of the kind, best score per token, active or pending
 * only, best first. With `langs`, each also carries `scoped`, its best score
 * through a label in one of them, and of two labels of a token at one score
 * the one in `langs` is the match shown: ESCO gives many tokens one text in
 * two languages, two vectors at one score, listed in no set order. A label
 * whose vector names no language is in none. Each match carries its label's
 * language and, for a national layer's label, its region, from the vector.
 */
export async function candidatesFor(deps: Pick<RegistryDeps, 'store' | 'index'>, kind: TokenKind, vector: number[], langs?: readonly string[]): Promise<Candidate[]> {
  const matches = (await deps.index.query(vector, { topK: 20, filter: { kind } })).filter((m) => vectorInRetrieval(m.metadata));
  // A layer label or an ambiguous one brings its token in, but never counts toward a τ_auto take.
  const inLangs = (m: IndexMatch) => langs !== undefined && typeof m.metadata?.lang === 'string' && langs.includes(m.metadata.lang) && vectorMayDecide(m.metadata);
  const best = new Map<string, IndexMatch>();
  const scoped = new Map<string, number>();
  for (const m of matches) {
    const token = m.metadata?.token;
    if (typeof token !== 'string' || !token.startsWith(`${kind}:`)) continue;
    const had = best.get(token);
    if (!had || m.score > had.score || (m.score === had.score && inLangs(m) && !inLangs(had))) best.set(token, m);
    if (inLangs(m) && m.score > (scoped.get(token) ?? -Infinity)) scoped.set(token, m.score);
  }
  const live = await deps.store.tokens([...best.keys()]);
  const out = new Map<string, Candidate>();
  // A merge can bring two names to one live token: it keeps the best of each score.
  const scopedLive = new Map<string, number>();
  for (const [asked, m] of best) {
    const t = live.get(asked);
    if (!t) continue;
    const s = scoped.get(asked);
    if (s !== undefined && s > (scopedLive.get(t.token) ?? -Infinity)) scopedLive.set(t.token, s);
    const had = out.get(t.token);
    if (had && had.score >= m.score) continue;
    out.set(t.token, {
      token: t.token,
      labelEn: t.labelEn,
      matched: typeof m.metadata?.label === 'string' ? m.metadata.label : t.labelEn,
      matchedLang: typeof m.metadata?.lang === 'string' ? m.metadata.lang : null,
      matchedRegion: typeof m.metadata?.region === 'string' ? m.metadata.region : null,
      score: m.score,
      ...(vectorMayDecide(m.metadata) ? {} : { via: m.id }),
    });
  }
  if (langs) for (const c of out.values()) c.scoped = scopedLive.get(c.token) ?? null;
  return [...out.values()].sort((a, b) => b.score - a.score);
}

/**
 * Retrieve, then choose: see the module comment. Never throws on a model
 * failure (the decision says what happened); a store or index failure throws
 * a `WorkCallsError` carrying the calls already made.
 */
export async function snap(deps: RegistryDeps, input: SnapInput): Promise<SnapResult> {
  return withCalls((calls) => snapWith(deps, input, calls));
}

async function snapWith(deps: RegistryDeps, input: SnapInput, calls: WorkCall[]): Promise<SnapResult> {
  const pivot = new PivotAsk(deps, calls);
  try {
    return await snapSteps(deps, input, calls, pivot);
  } finally {
    // A pivot asked for the band that no step read is metered: as it answered, or, still running, cancelled.
    pivot.settle();
  }
}

async function snapSteps(deps: RegistryDeps, input: SnapInput, calls: WorkCall[], pivot: PivotAsk): Promise<SnapResult> {
  const now = deps.now ?? Date.now;
  const tau = tauFor(await deps.inference.model('work-embed'), deps.tau);
  const raw = input.raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  /** The English name, once a step read it, and the token it names. */
  let seen: SnapPivot | undefined;
  const result = (r: Omit<SnapResult, 'calls'>): SnapResult => ({ ...r, ...(seen ? { pivot: seen } : {}), calls });
  const none = { token: null, labelEn: null, specialization: false, score: null, probability: null, candidates: [] };
  if (!raw || raw.length > RAW_MAX_CHARS || scanText(raw)) return result({ decision: 'unmatched', ...none });
  const norm = labelNorm(raw);
  const at = now();
  const record = async (r: Omit<SnapResult, 'calls'>, model: string | null) => {
    await deps.store.recordDecision({
      id: deps.newId?.() ?? crypto.randomUUID(),
      kind: input.kind,
      raw,
      lang: input.lang,
      decision: r.decision,
      token: r.token,
      specialization: r.specialization,
      score: r.score,
      probability: r.probability,
      candidates: [
        ...r.candidates.map((c) => ({ token: c.token, score: Math.round(c.score * 1e4) / 1e4, ...(c.via ? { via: c.via } : {}) })),
        ...(seen?.added && seen.token ? [{ token: seen.token, pivot: seen.english }] : []),
      ],
      model,
      at,
    });
    return result(r);
  };
  // A worker's string becomes an alias of the token it snapped to. A hirer's words never do: a phrase that leaves a
  // licence's state open ("licensed electrician") would otherwise decide a state-bound licence for every worker's claim.
  // A token only a layer label or an ambiguous one brought in (`Candidate.via`) is not observed: the alias would
  // decide by label from then on, and outlive the label's withdrawal (decision 0119, ruling 5).
  let shown: Candidate[] = [];
  const observe = async (token: string, throughDecidingLabel = false) => {
    if (input.mint === false) return;
    if (!throughDecidingLabel && shown.some((c) => c.token === token && c.via)) return;
    await deps.store.addLabels([{ labelId: await labelIdOf(token, input.lang, norm), token, lang: input.lang, label: raw, labelNorm: norm, kind: 'observed', embedded: false }], at);
  };

  const kind = input.kind;
  /** What the model steps are told of the string, as context: its language, and a worker's market, never a certificate's. */
  const locale: StringLocale = { lang: input.lang, ...(input.market && kind !== 'cert' ? { market: input.market } : {}) };

  // 1. An exact known label, in the string's own language or English.
  const langs = labelLangs(input.lang);
  const labelled = await deps.store.tokensByLabel(norm, input.kind, langs);
  if (labelled.length === 1) {
    const t = labelled[0]!;
    return result({ decision: 'label', token: t.token, labelEn: t.labelEn, specialization: false, score: 1, probability: null, candidates: [] });
  }

  // 2. The nearest labels, in every language: through the client's query vector when it sent one, else the plane's
  // (under a client-only pin, its stand-in's, decision 0084), and where the plane cannot embed, no further than the
  // exact label.
  const embedModel = await deps.inference.model('work-embed');
  if (!input.vectors?.query && !input.planeQuery && !planeEmbeds(embedModel)) return result({ decision: 'unmatched', ...none });
  // The English pivot in the band: a worker's Portuguese or Spanish occupation or skill asks for its English name now,
  // so the call runs while the string is embedded and the index searched (a certificate and a hirer's words never ask).
  if (deps.pivotBand && (input.lang === 'pt' || input.lang === 'es') && kind !== 'cert' && input.mint !== false) await pivot.start(kind, adjudicationState(kind, raw, locale), raw);
  let vector: number[];
  let queryModel = embedModel;
  if (input.vectors?.query) vector = input.vectors.query;
  else if (input.planeQuery) {
    vector = input.planeQuery.values;
    queryModel = input.planeQuery.model;
  } else {
    // The query is always asked (without it the snap can do nothing), waiting no longer than the caller's deadline allows.
    const wait = waitWithin(deps, OPS[planeEmbedOp(embedModel)].timeoutMs) ?? { timeoutMs: SNAP_CALL_MIN_MS };
    const embedding = await embedTexts(deps.inference, [raw], { role: 'query', now, log: deps.log, ...wait });
    calls.push(embedding.call);
    if (!embedding.ok) return result({ decision: 'unmatched', ...none });
    vector = embedding.vectors[0]!;
    queryModel = embedding.call.model;
  }
  const candidates = (await candidatesFor(deps, input.kind, vector, langs)).slice(0, ADJUDICATION_CANDIDATES);
  shown = candidates;
  const top = candidates[0];

  // Without a model only through a label the shortcut would read: bge-m3 puts
  // a word near 0.95 to its case variant and at 1 to itself, so an English
  // "Instructor" can reach ESCO's Spanish "instructor" (the air force officer)
  // at τ_auto. The best token is taken when one of its labels in those
  // languages is at τ_auto; when only another language's is, Clef decides, as in the band.
  if (top && top.scoped != null && top.scoped >= tau.auto) {
    // A τ_auto take is always through a label that may decide (`scoped`), whatever matched best.
    await observe(top.token, true);
    // Named by the model that made the query vector: the pin for a phone's, the stand-in for the plane's (decision 0084).
    return record({ decision: 'auto', token: top.token, labelEn: top.labelEn, specialization: false, score: top.score, probability: null, candidates }, queryModel);
  }

  let clefModel: string | null = null;
  /** Clef answered in the band, but below its floor: the pivot may find an existing token, never mint one. */
  let undecided: number | null = null;
  /** The token the English name names, once the band looked it up (null: none). */
  let named: RegistryToken | null | undefined;
  if (top && top.score >= tau.low) {
    // With the pivot in the band, its English name is read here, and the token it names joins the nearest candidates,
    // as the name's match, when they do not hold it: never twice, and Clef still chooses by key.
    const english = await pivot.english();
    let added: RegistryToken | null = null;
    if (english) {
      const t = await pivotToken(deps.store, kind, english);
      named = t;
      added = t && !candidates.some((c) => c.token === t.token) ? t : null;
      seen = { english, token: t?.token ?? null, added: added !== null };
    }
    const entries: BandEntry[] = added && english ? [...candidates, { token: added.token, labelEn: added.labelEn, matched: english, matchedLang: 'en' }] : candidates;
    clefModel = await deps.inference.model('work-adjudicate');
    const request = clefInput(clefModel, adjudicationState(kind, raw, locale), adjudicationQuestions(kind, entries, { labelLocales: true }));
    const wait = waitWithin(deps, OPS['work-adjudicate'].timeoutMs);
    if (!wait) {
      // The caller's deadline left no time for Clef: no adjudication is no snap, and nothing was asked.
      deps.log?.({ event: 'work_adjudicate_failed', model: clefModel, reason: 'deadline' });
      return record({ decision: 'unmatched', ...none, score: top.score, candidates }, clefModel);
    }
    const t0 = now();
    let answer: unknown;
    try {
      answer = await deps.inference.run('work-adjudicate', request, wait);
    } catch (err) {
      calls.push({ op: 'work-adjudicate', model: clefModel, ok: false, ms: now() - t0, usage: estimatedUsage(request) });
      deps.log?.({ event: 'work_adjudicate_failed', model: clefModel, reason: failureCode(err) });
      // Fail closed: no adjudication is no snap.
      return record({ decision: 'unmatched', ...none, score: top.score, candidates }, clefModel);
    }
    const keys = [...entries.map((_, i) => `c${i}`), 'none'];
    const pick = readChoice(answer, 'match', keys, ADJUDICATION_FLOOR);
    const answered = pick.p > 0 || Object.keys(pick.probabilities).length > 0;
    calls.push({ op: 'work-adjudicate', model: clefModel, ok: answered, ms: now() - t0, usage: { ...usageOrEstimate(answer, request), neurons: null } });
    if (pick.choice && pick.choice !== 'none') {
      const chosen = entries[Number(pick.choice.slice(1))]!;
      const specialization = (readNoul(answer, 'specialization') ?? 0) > SPECIALIZATION_FLOOR;
      await observe(chosen.token);
      return record({ decision: 'chosen', token: chosen.token, labelEn: chosen.labelEn, specialization, score: top.score, probability: pick.p, candidates }, clefModel);
    }
    // Only Clef's own "none", at or above the floor, sends the string on to a
    // mint. No answer is no snap; an answer below the floor goes on undecided.
    if (!answered) {
      deps.log?.({ event: 'work_adjudicate_failed', model: clefModel, reason: 'no_answer' });
      return record({ decision: 'unmatched', ...none, score: top.score, candidates }, clefModel);
    }
    // Clef was shown the English name's token, among the nearest or after them, so its none refuses that token too:
    // step 3 would take it, and a mint of the name would copy a label the registry holds. The string stays unmatched.
    if (pick.choice === 'none' && named) return record({ decision: 'unmatched', ...none, score: top.score, probability: pick.p, candidates }, clefModel);
    if (pick.choice !== 'none') undecided = pick.p;
  }

  // 3. Nothing matched: a certificate and anything a hirer wrote stay unmatched, never minted and never sent to the
  // pivot (decision 0070: only a Vault document will mint a certificate); a worker's occupations and skills mint.
  const score = top?.score ?? null;
  if (kind === 'cert' || input.mint === false) return record({ decision: 'unmatched', ...none, score, probability: undecided, candidates }, clefModel);
  // The band's call when the pivot was in the band (a snap asks once), else one now: on a reasoning model, the string
  // read with its locale and the nearest candidates (the founder's ruling of 2026-10-31).
  const state = adjudicationState(kind, raw, locale);
  await pivot.start(kind, state, raw, candidates);
  const reading = await pivot.reading();
  // With the pivot in the band, Clef was shown the token its name names, and step 3 takes that token as the amendment
  // has it; otherwise the fallback finds one: a candidate chosen, the title's own token, or one of its second list.
  const found: FallbackFind =
    named !== undefined
      ? { token: reading.english ? named : null, english: reading.english, via: named && reading.english ? 'title' : null }
      : await fallbackFind(deps, calls, kind, state, raw, candidates, reading, 'title', pivot.deadline);
  const english = found.english;
  if (found.token) {
    seen = { english: english ?? found.token.labelEn, token: found.token.token, added: seen?.added ?? false };
    await observe(found.token.token);
    return record({ decision: 'pivot', token: found.token.token, labelEn: found.token.labelEn, specialization: false, score, probability: null, candidates }, clefModel);
  }
  if (!english) return record({ decision: 'unmatched', ...none, score, probability: undecided, candidates }, clefModel);
  seen = { english, token: null, added: seen?.added ?? false };
  const englishNorm = labelNorm(english);
  const token = tokenOf(input.kind, english);
  // Nothing mints when Clef was undecided, nor when the fallback is unsure: a title an English label holds, or a second
  // list it could not ask or read.
  if (undecided != null || found.unsure) return record({ decision: 'unmatched', ...none, score, probability: undecided, candidates }, clefModel);
  const labels: RegistryLabel[] = [
    { labelId: await labelIdOf(token, 'en', englishNorm), token, lang: 'en', label: english, labelNorm: englishNorm, kind: 'preferred', embedded: false },
  ];
  if (input.lang !== 'en' || englishNorm !== norm) {
    labels.push({ labelId: await labelIdOf(token, input.lang, norm), token, lang: input.lang, label: raw, labelNorm: norm, kind: 'observed', embedded: false });
  }
  const minted: RegistryToken = { token, kind: input.kind, source: 'emergent', labelEn: english, escoUri: null, iscoCode: null, status: 'pending', mergedInto: null };
  if (!(await deps.store.insertToken(minted, labels, at))) {
    // Another request minted it a moment ago: it is a pivot match now.
    return record({ decision: 'pivot', token, labelEn: english, specialization: false, score, probability: null, candidates }, clefModel);
  }
  // The new token's own labels join the index, so the next snap finds it by vector too. They are documents:
  // - a model with role prompts embeds them again as such, and one without reuses the query's vector;
  // - the string's own label takes the client's document vector when it sent one;
  // - where the plane cannot embed, the rest (the English name) waits at embedded = 0 (no backfill is built yet).
  // Each vector names the model that made it (`model`): the pin for the client's, the call's for the plane's, which
  // under the v2 pin is Workers AI's stand-in (decision 0084), so a re-index can tell them apart.
  const canEmbed = planeEmbeds(embedModel);
  const prompted = Boolean(EMBED_PROMPTS_BY_MODEL[embedModel]);
  const clientDoc = input.vectors?.document;
  const own = labels.length === 1 ? 0 : 1;
  const planned = !canEmbed ? [] : prompted ? labels.map((_, i) => i).filter((i) => !(clientDoc && i === own)) : labels.length > 1 ? [0] : [];
  // Under the caller's deadline with no time left, the planned call is not made: those labels wait at embedded = 0, as
  // after a failed call (never under another label's vector).
  const docWait = planned.length ? waitWithin(deps, OPS[planeEmbedOp(embedModel)].timeoutMs) : null;
  const docEmbedding = planned.length && docWait ? await embedTexts(deps.inference, planned.map((i) => labels[i]!.label), { role: 'document', now, log: deps.log, ...docWait }) : null;
  if (docEmbedding) calls.push(docEmbedding.call);
  const docVector = (i: number): { values: number[]; model: string } | undefined => {
    const j = planned.indexOf(i);
    if (j >= 0) return docEmbedding?.ok ? { values: docEmbedding.vectors[j]!, model: docEmbedding.call.model } : undefined;
    if (i === own && clientDoc) return { values: clientDoc, model: embedModel };
    return !prompted && canEmbed ? { values: vector, model: queryModel } : undefined;
  };
  const vectors: IndexVector[] = [];
  const pivotVector = docVector(0);
  if (pivotVector) vectors.push({ id: labels[0]!.labelId, values: pivotVector.values, metadata: { token, kind: input.kind, lang: 'en', label: english, source: 'emergent', label_kind: 'preferred', state: 'active', model: pivotVector.model } });
  const rawVector = labels[1] ? docVector(1) : undefined;
  if (labels[1] && rawVector) vectors.push({ id: labels[1].labelId, values: rawVector.values, metadata: { token, kind: input.kind, lang: input.lang, label: raw, source: 'emergent', label_kind: 'observed', state: 'active', model: rawVector.model } });
  // A label is marked embedded only once its vector is in: one whose document
  // call failed stays at embedded = 0, where the exact-label shortcut still
  // finds it and no vector holds it (nothing embeds it later yet).
  await deps.index.upsert(vectors);
  await deps.store.markEmbedded(vectors.map((v) => v.id));
  return record({ decision: 'minted', token, labelEn: english, specialization: false, score, probability: null, candidates }, clefModel);
}
