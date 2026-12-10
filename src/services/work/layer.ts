// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Cofferdam layer over ESCO (workspace decisions 0075 and 0119,
 * `docs/product/engine.md`, Token registry). ESCO stays the spine: the layer
 * adds labels to ESCO's tokens and a state over any label, and never edits
 * ESCO's rows. Its tables are migration `0004_layer.sql`.
 *
 * - **Generated labels.** `cofferdam-training`'s generator (an open model on
 *   Modal, from public ESCO text only) proposes regional labels, ranks,
 *   abbreviations and tool names; its checks and the founder's keep rule decide
 *   what is kept, and the per-batch eval gate decides that no batch makes recall
 *   worse. `planGeneratedLayer` turns the kept entries into alternative labels
 *   with source `generated:<layer version>:<batch>` (the batch is the language
 *   and the ISCO-08 sub-major group, `pt-31`), the SQL that loads them and one
 *   metadata line per vector for `scripts/work/embed-registry.mjs`. A bad batch
 *   is withdrawn whole (`withdrawBatch`), never edited by hand.
 * - **Corrections** (decision 0075). A worker who changes the token of a claim
 *   at the end of the CV review leaves one count, under a one-way mark of the
 *   account and the string (`correctionMark`), so a worker counts once per
 *   string and no two strings of one worker can be linked. Only a
 *   passport-bound worker counts; an account with no passport is kept apart
 *   (`unbound`). `POST /v1/work/corrections` (`routes/workCorrections.ts`)
 *   captures them (decision 0075 rule 5); the app does not send them yet.
 * - **Corrections to proposals** (decision 0119 rule 6, rulings 2 and 3).
 *   When `LAYER_MIN_WORKERS` distinct passport-bound workers in one language
 *   and country chose one token for a string, with at least `LAYER_MIN_SHARE`
 *   of that string's counts, Clef chooses one change from a closed set (add the
 *   string as a regional label of the chosen token; mark the label that decided
 *   wrongly ambiguous; propose an emergent token, only with an official file's
 *   code behind it; no change), rule 3's checks run, and the proposal enters the
 *   review queue. A person approves each applied change; nothing here applies
 *   one by itself.
 *
 * A generated or corrected label is never preferred and never decides without
 * a model: the exact-label shortcut and the pivot's English lists leave it out,
 * and a τ_auto take never counts it (`registry.ts`, `DECIDING_LABEL_SQL`,
 * `vectorMayDecide`). It brings its token in as a candidate, and Clef decides.
 * No model writes a code (decision 0018), and a hirer's words never become a
 * label or a correction.
 */

import { clefInput, readChoice, type ClefQuestion } from './clef.js';
import { sqlValue } from './esco.js';
import { failureCode } from './executor.js';
import { estimatedUsage, usageOrEstimate, withCalls, type WorkCall } from './fields.js';
import { languageName, regionName } from './locale.js';
import {
  embedTexts,
  isLayerSource,
  labelIdOf,
  labelLangs,
  labelNorm,
  planeEmbeds,
  type IndexVector,
  type LabelState,
  type RegistryDeps,
  type RegistryLabel,
  type RegistryToken,
  type TokenKind,
} from './registry.js';

// ── Rules (decision 0119, ruling 2) ─────────────────────────────────────────

/** Distinct passport-bound workers in one language and country before a string's corrections become a layer proposal. */
export const LAYER_MIN_WORKERS = 5;
/** The share of those workers' counts for the string that one token must hold. */
export const LAYER_MIN_SHARE = 0.8;
/** Clef's probability for its own choice of change, below which the proposal is closed as undecided. */
export const LAYER_CHOICE_FLOOR = 0.5;

/** The four change types a correction may become (decision 0119 rule 6), the keys Clef answers. */
export const CORRECTION_CHANGES = ['add_label', 'mark_ambiguous', 'propose_emergent', 'no_change'] as const;
export type CorrectionChange = (typeof CORRECTION_CHANGES)[number];
export type LayerChangeType = CorrectionChange | 'load_batch' | 'withdraw_batch';
export type LayerChangeStatus = 'proposed' | 'approved' | 'applied' | 'rejected' | 'closed' | 'reverted';

/** The country of a listing's coarse region: `br-sp` → `br`, `mx` → `mx`. */
export function countryOf(region: string): string {
  return region.toLowerCase().split('-')[0] ?? region.toLowerCase();
}

/** A correction's time as the tables keep it: the UTC day, so the marks one review writes at once cannot be joined by time. */
export function correctionDay(at: number): number {
  return Math.floor(at / 86_400_000) * 86_400_000;
}

async function digestId(prefix: string, parts: readonly string[]): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('\u0000'))));
  let b64 = '';
  for (const b of bytes) b64 += String.fromCharCode(b);
  return `${prefix}${btoa(b64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

// ── Corrections (decision 0075) ─────────────────────────────────────────────

/**
 * Whether the worker's account is bound to a passport, read on chain when the
 * correction is captured. Only `bound` counts (decision 0075 rule 2: one person
 * cannot vote with throwaway accounts); `unbound` is kept apart. The Work gate
 * admits only a High session, so a Partner-tier account never reaches it.
 */
export type CorrectionTier = 'bound' | 'unbound';
export type CorrectionSource = 'cv_review' | 'chat';

/** The string a correction is about, as one worker counts once for it: its normalized form, language and kind. */
export function correctionStringId(norm: string, lang: string, kind: TokenKind): Promise<string> {
  return digestId('s', [norm, lang, kind]);
}

/** A correction row's id, derived from its key. */
export function correctionIdOf(norm: string, lang: string, region: string, kind: TokenKind, token: string): Promise<string> {
  return digestId('c', [norm, lang, region, kind, token]);
}

/**
 * A correction's one-way mark (decision 0075 rule 2): HMAC-SHA-256, under the
 * Worker secret `WORK_CORRECTION_KEY`, of the account and the string. It cannot
 * be reversed to the account, and two strings of one worker carry unrelated
 * marks. Rotating the key restarts the dedupe. The account is lower-cased, so
 * one address counts once however it is written.
 */
export async function correctionMark(key: string, account: string, norm: string, lang: string, kind: TokenKind): Promise<string> {
  if (key.length < 32) throw new Error('WORK_CORRECTION_KEY must be at least 32 characters');
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(['correction-v1', account.toLowerCase(), kind, lang, norm].join('\u0000'))));
  let b64 = '';
  for (const b of mac) b64 += String.fromCharCode(b);
  return `m${btoa(b64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

export interface CorrectionInput {
  /** The claim's string as the worker wrote it. */
  label: string;
  lang: string;
  /** The coarse region of the worker's listing (`br-sp`). */
  region: string;
  kind: TokenKind;
  /** The token the worker confirmed or chose: one the registry holds. */
  token: string;
  /** The token the pipeline proposed for the claim; null when it found none. */
  proposed: string | null;
  tier: CorrectionTier;
  source: CorrectionSource;
  /** `correctionMark` of the account and the string. */
  mark: string;
  at: number;
}

/** One token's counts for a string, in one country. */
export interface CorrectionTally {
  token: string;
  workers: number;
  /** Accounts with no passport: kept, never counted. */
  unbound: number;
}

/** A string's corrections in one language and country, the token most chose first. */
export interface CorrectionGroup {
  labelNorm: string;
  /** The string as the latest correction wrote it. */
  label: string;
  lang: string;
  country: string;
  kind: TokenKind;
  tallies: CorrectionTally[];
  /** How the pipeline's proposals for the leading token's workers split, most first; null: it found none. */
  proposed: { token: string | null; workers: number }[];
}

/** A string ready for a layer proposal (ruling 2): its group, the chosen token and its share. */
export interface EligibleCorrection {
  group: CorrectionGroup;
  token: string;
  workers: number;
  /** Passport-bound workers for any token of the string, in that language and country. */
  total: number;
  share: number;
}

/** Ruling 2: at least `LAYER_MIN_WORKERS` passport-bound workers for one token, with `LAYER_MIN_SHARE` of the string's. Unbound accounts never count. */
export function eligibleCorrection(group: CorrectionGroup, rule = { minWorkers: LAYER_MIN_WORKERS, minShare: LAYER_MIN_SHARE }): EligibleCorrection | null {
  const total = group.tallies.reduce((n, t) => n + t.workers, 0);
  const top = [...group.tallies].sort((a, b) => b.workers - a.workers || a.token.localeCompare(b.token))[0];
  if (!top || total === 0) return null;
  const share = top.workers / total;
  if (top.workers < rule.minWorkers || share < rule.minShare) return null;
  return { group, token: top.token, workers: top.workers, total, share };
}

// ── Layer changes ───────────────────────────────────────────────────────────

export interface LayerChange {
  id: string;
  origin: 'correction' | 'generator';
  change: LayerChangeType;
  status: LayerChangeStatus;
  kind: TokenKind | null;
  label: string | null;
  labelNorm: string | null;
  lang: string | null;
  region: string | null;
  token: string | null;
  proposedToken: string | null;
  labelId: string | null;
  batch: string | null;
  choiceModel: string | null;
  probability: number | null;
  probabilities: Record<string, number>;
  rationale: string | null;
  rationaleModel: string | null;
  counts: Record<string, unknown>;
  checks: Record<string, unknown>;
  reviewer: string | null;
  note: string | null;
  createdAt: number;
  decidedAt: number | null;
  appliedAt: number | null;
}

interface ChangeRow {
  id: string;
  origin: 'correction' | 'generator';
  change: LayerChangeType;
  status: LayerChangeStatus;
  kind: TokenKind | null;
  label: string | null;
  label_norm: string | null;
  lang: string | null;
  region: string | null;
  token: string | null;
  proposed_token: string | null;
  label_id: string | null;
  batch: string | null;
  choice_model: string | null;
  probability: number | null;
  probabilities: string;
  rationale: string | null;
  rationale_model: string | null;
  counts: string;
  checks: string;
  reviewer: string | null;
  note: string | null;
  created_at: number;
  decided_at: number | null;
  applied_at: number | null;
}

const rowChange = (r: ChangeRow): LayerChange => ({
  id: r.id,
  origin: r.origin,
  change: r.change,
  status: r.status,
  kind: r.kind,
  label: r.label,
  labelNorm: r.label_norm,
  lang: r.lang,
  region: r.region,
  token: r.token,
  proposedToken: r.proposed_token,
  labelId: r.label_id,
  batch: r.batch,
  choiceModel: r.choice_model,
  probability: r.probability,
  probabilities: JSON.parse(r.probabilities) as Record<string, number>,
  rationale: r.rationale,
  rationaleModel: r.rationale_model,
  counts: JSON.parse(r.counts) as Record<string, unknown>,
  checks: JSON.parse(r.checks) as Record<string, unknown>,
  reviewer: r.reviewer,
  note: r.note,
  createdAt: r.created_at,
  decidedAt: r.decided_at,
  appliedAt: r.applied_at,
});

/** A label as a layer change reads it: its row, with its state (no overlay row is active). */
export interface LayerLabelRow {
  labelId: string;
  token: string;
  lang: string;
  label: string;
  labelNorm: string;
  kind: RegistryLabel['kind'];
  source: string | null;
  region: string | null;
  embedded: boolean;
  state: LabelState;
}

const CHANGE_COLUMNS =
  'id, origin, change, status, kind, label, label_norm, lang, region, token, proposed_token, label_id, batch, choice_model, probability, probabilities, rationale, rationale_model, counts, checks, reviewer, note, created_at, decided_at, applied_at';

function changeValues(c: LayerChange): unknown[] {
  return [
    c.id,
    c.origin,
    c.change,
    c.status,
    c.kind,
    c.label,
    c.labelNorm,
    c.lang,
    c.region,
    c.token,
    c.proposedToken,
    c.labelId,
    c.batch,
    c.choiceModel,
    c.probability,
    JSON.stringify(c.probabilities),
    c.rationale,
    c.rationaleModel,
    JSON.stringify(c.counts),
    JSON.stringify(c.checks),
    c.reviewer,
    c.note,
    c.createdAt,
    c.decidedAt,
    c.appliedAt,
  ];
}

/** The layer's tables in D1 (`cofferdam-work`, migration 0004). */
export class D1LayerStore {
  constructor(private readonly db: D1Database) {}

  /**
   * Count one worker's correction: the row for the string and token, and the
   * worker's mark for the string, moved from the token they chose before, if
   * any. Both rows' counts are recounted from the marks in the same batch.
   */
  async recordCorrection(c: CorrectionInput): Promise<{ correctionId: string; moved: boolean }> {
    const norm = labelNorm(c.label);
    if (!norm) throw new Error('empty correction string');
    const region = c.region.toLowerCase();
    const day = correctionDay(c.at);
    const id = await correctionIdOf(norm, c.lang, region, c.kind, c.token);
    const stringId = await correctionStringId(norm, c.lang, c.kind);
    const before = await this.db
      .prepare('SELECT correction_id FROM registry_correction_marks WHERE string_id = ? AND mark = ?')
      .bind(stringId, c.mark)
      .first<{ correction_id: string }>();
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO registry_corrections (id, label_norm, label, lang, region, kind, token, workers, unbound, first_at, last_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
           ON CONFLICT (id) DO UPDATE SET label = excluded.label, last_at = excluded.last_at`,
        )
        .bind(id, norm, c.label.normalize('NFC').replace(/\s+/g, ' ').trim(), c.lang, region, c.kind, c.token, day, day),
      this.db
        .prepare(
          `INSERT INTO registry_correction_marks (string_id, mark, correction_id, tier, source, proposed, at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (string_id, mark) DO UPDATE SET correction_id = excluded.correction_id, tier = excluded.tier,
             source = excluded.source, proposed = excluded.proposed, at = excluded.at`,
        )
        .bind(stringId, c.mark, id, c.tier, c.source, c.proposed, day),
      // Every row of the string, recounted from its marks in the same transaction: a mark that moved leaves no stale count.
      this.db
        .prepare(
          `UPDATE registry_corrections SET
             workers = (SELECT COUNT(*) FROM registry_correction_marks m WHERE m.correction_id = registry_corrections.id AND m.tier = 'bound'),
             unbound = (SELECT COUNT(*) FROM registry_correction_marks m WHERE m.correction_id = registry_corrections.id AND m.tier = 'unbound')
           WHERE label_norm = ? AND lang = ? AND kind = ?`,
        )
        .bind(norm, c.lang, c.kind),
    ]);
    return { correctionId: id, moved: !!before && before.correction_id !== id };
  }

  /** The registry's rows for these tokens, as a correction is checked against them: kind and status. */
  async tokenKinds(tokens: readonly string[]): Promise<Map<string, { kind: TokenKind; status: string }>> {
    const out = new Map<string, { kind: TokenKind; status: string }>();
    const unique = [...new Set(tokens)];
    for (let i = 0; i < unique.length; i += 50) {
      const part = unique.slice(i, i + 50);
      const { results } = await this.db
        .prepare(`SELECT token, kind, status FROM registry_tokens WHERE token IN (${part.map(() => '?').join(', ')})`)
        .bind(...part)
        .all<{ token: string; kind: TokenKind; status: string }>();
      for (const r of results) out.set(r.token, { kind: r.kind, status: r.status });
    }
    return out;
  }

  /**
   * Every string with at least `minWorkers` passport-bound workers in one
   * language and country, grouped so, each with its tokens' counts and the
   * pipeline's proposals for the leading token.
   */
  async correctionGroups(minWorkers = LAYER_MIN_WORKERS): Promise<CorrectionGroup[]> {
    const country = `CASE WHEN instr(region, '-') > 0 THEN substr(region, 1, instr(region, '-') - 1) ELSE region END`;
    const { results } = await this.db
      .prepare(
        `WITH c AS (SELECT *, ${country} AS country FROM registry_corrections),
              hot AS (SELECT label_norm, lang, kind, country FROM c GROUP BY 1, 2, 3, 4 HAVING SUM(workers) >= ?)
         SELECT c.label_norm, c.lang, c.kind, c.country, c.token, SUM(c.workers) AS workers, SUM(c.unbound) AS unbound,
                (SELECT c2.label FROM c c2 WHERE c2.label_norm = c.label_norm AND c2.lang = c.lang AND c2.kind = c.kind AND c2.country = c.country ORDER BY c2.last_at DESC LIMIT 1) AS label
         FROM c JOIN hot USING (label_norm, lang, kind, country)
         GROUP BY c.label_norm, c.lang, c.kind, c.country, c.token`,
      )
      .bind(minWorkers)
      .all<{ label_norm: string; lang: string; kind: TokenKind; country: string; token: string; workers: number; unbound: number; label: string }>();
    const groups = new Map<string, CorrectionGroup>();
    for (const r of results) {
      const key = [r.label_norm, r.lang, r.kind, r.country].join('\u0000');
      let g = groups.get(key);
      if (!g) {
        g = { labelNorm: r.label_norm, label: r.label, lang: r.lang, country: r.country, kind: r.kind, tallies: [], proposed: [] };
        groups.set(key, g);
      }
      g.tallies.push({ token: r.token, workers: r.workers, unbound: r.unbound });
    }
    for (const g of groups.values()) {
      g.tallies.sort((a, b) => b.workers - a.workers || a.token.localeCompare(b.token));
      const lead = g.tallies[0]!.token;
      const { results: split } = await this.db
        .prepare(
          `SELECT m.proposed AS token, COUNT(*) AS workers FROM registry_correction_marks m JOIN registry_corrections c ON c.id = m.correction_id
           WHERE c.label_norm = ? AND c.lang = ? AND c.kind = ? AND c.token = ? AND m.tier = 'bound'
             AND (CASE WHEN instr(c.region, '-') > 0 THEN substr(c.region, 1, instr(c.region, '-') - 1) ELSE c.region END) = ?
           GROUP BY m.proposed ORDER BY workers DESC, m.proposed ASC`,
        )
        .bind(g.labelNorm, g.lang, g.kind, lead, g.country)
        .all<{ token: string | null; workers: number }>();
      g.proposed = split;
    }
    return [...groups.values()];
  }

  /** The labels of any token that hold this string, in these languages (every language when none are given), with their states. */
  async labelsByNorm(norm: string, kind: TokenKind, langs?: readonly string[]): Promise<LayerLabelRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT l.label_id, l.token, l.lang, l.label, l.label_norm, l.kind, l.source, l.region, l.embedded, COALESCE(s.state, 'active') AS state
         FROM registry_labels l JOIN registry_tokens t ON t.token = l.token LEFT JOIN registry_label_states s ON s.label_id = l.label_id
         WHERE l.label_norm = ? AND t.kind = ?${langs ? ` AND l.lang IN (${langs.map(() => '?').join(', ')})` : ''}
         ORDER BY l.label_id`,
      )
      .bind(norm, kind, ...(langs ?? []))
      .all<{ label_id: string; token: string; lang: string; label: string; label_norm: string; kind: RegistryLabel['kind']; source: string | null; region: string | null; embedded: number; state: LabelState }>();
    return results.map((r) => ({
      labelId: r.label_id,
      token: r.token,
      lang: r.lang,
      label: r.label,
      labelNorm: r.label_norm,
      kind: r.kind,
      source: r.source,
      region: r.region,
      embedded: r.embedded === 1,
      state: r.state,
    }));
  }

  async label(labelId: string): Promise<LayerLabelRow | null> {
    const r = await this.db
      .prepare(
        `SELECT l.label_id, l.token, l.lang, l.label, l.label_norm, l.kind, l.source, l.region, l.embedded, COALESCE(s.state, 'active') AS state
         FROM registry_labels l LEFT JOIN registry_label_states s ON s.label_id = l.label_id WHERE l.label_id = ?`,
      )
      .bind(labelId)
      .first<{ label_id: string; token: string; lang: string; label: string; label_norm: string; kind: RegistryLabel['kind']; source: string | null; region: string | null; embedded: number; state: LabelState }>();
    return r
      ? { labelId: r.label_id, token: r.token, lang: r.lang, label: r.label, labelNorm: r.label_norm, kind: r.kind, source: r.source, region: r.region, embedded: r.embedded === 1, state: r.state }
      : null;
  }

  async insertChange(c: LayerChange): Promise<void> {
    await this.db
      .prepare(`INSERT INTO registry_layer_changes (${CHANGE_COLUMNS}) VALUES (${CHANGE_COLUMNS.split(', ').map(() => '?').join(', ')})`)
      .bind(...changeValues(c))
      .run();
  }

  async change(id: string): Promise<LayerChange | null> {
    const r = await this.db.prepare(`SELECT ${CHANGE_COLUMNS} FROM registry_layer_changes WHERE id = ?`).bind(id).first<ChangeRow>();
    return r ? rowChange(r) : null;
  }

  /** The changes in one status, oldest first: the review queue is `proposed`. */
  async changes(status: LayerChangeStatus, limit = 100): Promise<LayerChange[]> {
    const { results } = await this.db
      .prepare(`SELECT ${CHANGE_COLUMNS} FROM registry_layer_changes WHERE status = ? ORDER BY created_at ASC, id ASC LIMIT ?`)
      .bind(status, limit)
      .all<ChangeRow>();
    return results.map(rowChange);
  }

  /** The latest correction change for a string in one language and country, any status. */
  async latestFor(norm: string, lang: string, kind: TokenKind, country: string): Promise<LayerChange | null> {
    const r = await this.db
      .prepare(
        `SELECT ${CHANGE_COLUMNS} FROM registry_layer_changes WHERE origin = 'correction' AND label_norm = ? AND lang = ? AND kind = ? AND region = ?
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .bind(norm, lang, kind, country)
      .first<ChangeRow>();
    return r ? rowChange(r) : null;
  }

  /** Move a change from one status to another; false when it was not in `from` (someone else ruled first). */
  async setStatus(id: string, from: LayerChangeStatus, to: LayerChangeStatus, fields: { reviewer?: string; note?: string | null; labelId?: string; at: number }): Promise<boolean> {
    const stamp = to === 'approved' || to === 'rejected' ? 'decided_at' : to === 'applied' ? 'applied_at' : null;
    const r = await this.db
      .prepare(
        `UPDATE registry_layer_changes SET status = ?${fields.reviewer !== undefined ? ', reviewer = ?' : ''}${fields.note !== undefined ? ', note = ?' : ''}${
          fields.labelId !== undefined ? ', label_id = ?' : ''
        }${stamp ? `, ${stamp} = ?` : ''} WHERE id = ? AND status = ?`,
      )
      .bind(
        to,
        ...(fields.reviewer !== undefined ? [fields.reviewer] : []),
        ...(fields.note !== undefined ? [fields.note] : []),
        ...(fields.labelId !== undefined ? [fields.labelId] : []),
        ...(stamp ? [fields.at] : []),
        id,
        from,
      )
      .run();
    return (r.meta?.changes ?? 0) > 0;
  }

  /** Set a label's state, with the change that set it; active removes the overlay row. */
  async setLabelState(labelId: string, state: LabelState, changeId: string, at: number): Promise<void> {
    if (state === 'active') {
      await this.db.prepare('DELETE FROM registry_label_states WHERE label_id = ?').bind(labelId).run();
      return;
    }
    await this.db
      .prepare(
        `INSERT INTO registry_label_states (label_id, state, change_id, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (label_id) DO UPDATE SET state = excluded.state, change_id = excluded.change_id, updated_at = excluded.updated_at`,
      )
      .bind(labelId, state, changeId, at)
      .run();
  }

  /** Lift a mark this change set, and only that: a label withdrawn since keeps its state. */
  async clearLabelState(labelId: string, changeId: string): Promise<boolean> {
    const r = await this.db
      .prepare(`DELETE FROM registry_label_states WHERE label_id = ? AND change_id = ? AND state = 'ambiguous'`)
      .bind(labelId, changeId)
      .run();
    return (r.meta?.changes ?? 0) > 0;
  }

  /** Add a corrected label (`correction:<change id>`); false when the label id exists already. */
  async insertLayerLabel(l: RegistryLabel & { source: string; region: string | null }, at: number): Promise<boolean> {
    const r = await this.db
      .prepare(
        `INSERT INTO registry_labels (label_id, embedded, token, lang, label, label_norm, kind, source, region, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (label_id) DO NOTHING`,
      )
      .bind(l.labelId, l.embedded ? 1 : 0, l.token, l.lang, l.label, l.labelNorm, l.kind, l.source, l.region, at)
      .run();
    return (r.meta?.changes ?? 0) > 0;
  }

  /**
   * Withdraw a generated batch whole (decision 0119 rule 3): every label of the
   * source is marked withdrawn under one logged change. Answers the label ids,
   * whose vectors the caller deletes from the index.
   */
  async withdrawBatch(source: string, change: { id: string; reviewer: string; note: string | null; at: number }): Promise<string[]> {
    if (!source.startsWith('generated:')) throw new Error('only a generated batch is withdrawn whole');
    const { results } = await this.db.prepare('SELECT label_id FROM registry_labels WHERE source = ?').bind(source).all<{ label_id: string }>();
    const record: LayerChange = {
      ...emptyChange(change.id, 'generator', 'withdraw_batch', 'applied', change.at),
      batch: source,
      counts: { labels: results.length },
      reviewer: change.reviewer,
      note: change.note,
      decidedAt: change.at,
      appliedAt: change.at,
    };
    await this.db.batch([
      this.db.prepare(`INSERT INTO registry_layer_changes (${CHANGE_COLUMNS}) VALUES (${CHANGE_COLUMNS.split(', ').map(() => '?').join(', ')})`).bind(...changeValues(record)),
      this.db
        .prepare(
          `INSERT INTO registry_label_states (label_id, state, change_id, updated_at)
           SELECT label_id, 'withdrawn', ?, ? FROM registry_labels WHERE source = ? AND true
           ON CONFLICT (label_id) DO UPDATE SET state = 'withdrawn', change_id = excluded.change_id, updated_at = excluded.updated_at`,
        )
        .bind(change.id, change.at, source),
    ]);
    return results.map((r) => r.label_id);
  }

  /**
   * The decisions a label routed (it was the match that brought a candidate
   * in, `Candidate.via`), to snap again after a withdrawal (ruling 5).
   */
  async decisionsVia(labelIds: readonly string[]): Promise<{ id: string; raw: string; lang: string; kind: TokenKind; token: string | null }[]> {
    const out: { id: string; raw: string; lang: string; kind: TokenKind; token: string | null }[] = [];
    for (let i = 0; i < labelIds.length; i += 50) {
      const chunk = labelIds.slice(i, i + 50);
      const { results } = await this.db
        .prepare(
          `SELECT DISTINCT d.id, d.raw, d.lang, d.kind, d.token FROM registry_decisions d, json_each(d.candidates) c
           WHERE json_extract(c.value, '$.via') IN (${chunk.map(() => '?').join(', ')})`,
        )
        .bind(...chunk)
        .all<{ id: string; raw: string; lang: string; kind: TokenKind; token: string | null }>();
      out.push(...results);
    }
    return out;
  }
}

function emptyChange(id: string, origin: LayerChange['origin'], change: LayerChangeType, status: LayerChangeStatus, at: number): LayerChange {
  return {
    id,
    origin,
    change,
    status,
    kind: null,
    label: null,
    labelNorm: null,
    lang: null,
    region: null,
    token: null,
    proposedToken: null,
    labelId: null,
    batch: null,
    choiceModel: null,
    probability: null,
    probabilities: {},
    rationale: null,
    rationaleModel: null,
    counts: {},
    checks: {},
    reviewer: null,
    note: null,
    createdAt: at,
    decidedAt: null,
    appliedAt: null,
  };
}

// ── Clef's choice among the four change types ───────────────────────────────

/** What Clef reads of a string the workers corrected: its words, language and country, and the two tokens. */
export interface ProposalContext {
  label: string;
  lang: string;
  country: string;
  kind: TokenKind;
  chosen: RegistryToken;
  /** The token the pipeline proposed most often for those workers' claims; null when it found none. */
  proposed: RegistryToken | null;
  /** The label of the proposed token that holds the string in its language or English: the one that decided wrongly. */
  deciding: LayerLabelRow | null;
  workers: number;
  total: number;
  /** Counts for other tokens of the string, beside the chosen one. */
  others: { token: string; labelEn: string; workers: number }[];
}

const KIND_NOUN: Record<TokenKind, string> = { pos: 'occupation', skill: 'skill', cert: 'certificate' };

/** The state Clef reads: the string with its locale, what the pipeline read, what the workers chose, and the split. */
export function proposalState(ctx: ProposalContext): string {
  const lines = [
    `A ${KIND_NOUN[ctx.kind]} written in ${languageName(ctx.lang, ctx.country)} by workers in ${regionName(ctx.country)}: "${ctx.label}"`,
    ctx.proposed ? `Cofferdam read it as: "${ctx.proposed.labelEn}"` : 'Cofferdam found no match for it.',
    `${ctx.workers} of ${ctx.total} verified workers who corrected it chose: "${ctx.chosen.labelEn}"`,
  ];
  if (ctx.deciding) lines.push(`Cofferdam matched it through the label "${ctx.deciding.label}" (${languageName(ctx.deciding.lang)}) of "${ctx.proposed?.labelEn ?? ctx.deciding.token}".`);
  for (const o of ctx.others) lines.push(`${o.workers} chose instead: "${o.labelEn}"`);
  return lines.join('\n');
}

/** The options offered: add and no change always, the mark only when a label decided, an emergent token only for an occupation. */
export function proposalOptions(ctx: ProposalContext): CorrectionChange[] {
  const out: CorrectionChange[] = ['add_label'];
  if (ctx.deciding && ctx.deciding.state === 'active') out.push('mark_ambiguous');
  if (ctx.kind === 'pos') out.push('propose_emergent');
  out.push('no_change');
  return out;
}

export function proposalQuestions(ctx: ProposalContext, options: readonly CorrectionChange[]): Record<string, ClefQuestion> {
  const where = regionName(ctx.country);
  const criteria: Record<string, string> = {};
  for (const o of options) {
    if (o === 'add_label') criteria[o] = `"${ctx.label}" is a name workers in ${where} use for "${ctx.chosen.labelEn}"`;
    if (o === 'mark_ambiguous' && ctx.deciding) criteria[o] = `The label "${ctx.deciding.label}" of "${ctx.proposed?.labelEn ?? ctx.deciding.token}" is a different job and should not decide this alone`;
    if (o === 'propose_emergent') criteria[o] = `"${ctx.label}" names a distinct ${KIND_NOUN[ctx.kind]} that neither "${ctx.chosen.labelEn}" nor any other option covers`;
    if (o === 'no_change') criteria[o] = `The workers' choice describes their own jobs, not what "${ctx.label}" means`;
  }
  return {
    change: {
      type: 'choice',
      instructions: `Which change to Cofferdam's ${KIND_NOUN[ctx.kind]} names do these corrections support?`,
      criteria,
    },
  };
}

// ── Rule 3's checks, on the plane ───────────────────────────────────────────

export interface AddLabelChecks {
  /** Other tokens of the kind that hold the string, in any language and state, with the label's kind. */
  exact: { pass: boolean; own: boolean; holders: { token: string; lang: string; kind: string; state: LabelState }[] };
  /** The string's nearest labels by the stock embedder (the registry's index): the chosen token's best against any other's. */
  nearest: { pass: boolean; own: number | null; other: number | null; otherToken: string | null } | { pass: null; reason: string };
  /** The label against its concept's description, on a frozen stock embedder (ruling 5): run offline in cofferdam-training. */
  placement: 'offline';
}

/**
 * The checks a correction's add_label passes before review (rule 3, ruling 3):
 * no other token holds the string, and the stock embedder places it nearest
 * the chosen token. The string is embedded as a document, as a stored label is.
 */
export async function addLabelChecks(
  deps: Pick<RegistryDeps, 'inference' | 'index' | 'now' | 'log'>,
  layer: D1LayerStore,
  ctx: Pick<ProposalContext, 'label' | 'lang' | 'kind' | 'chosen'>,
  calls: WorkCall[],
): Promise<AddLabelChecks> {
  const norm = labelNorm(ctx.label);
  const all = (await layer.labelsByNorm(norm, ctx.kind)).filter((l) => l.state !== 'withdrawn');
  const holders = all.filter((l) => l.token !== ctx.chosen.token);
  // The chosen token holding the string in its language already makes the label nothing new.
  const held = all.some((l) => l.token === ctx.chosen.token && l.lang === ctx.lang);
  const exact = { pass: holders.length === 0 && !held, own: held, holders: holders.map((h) => ({ token: h.token, lang: h.lang, kind: h.kind, state: h.state })) };
  if (!planeEmbeds(await deps.inference.model('work-embed'))) return { exact, nearest: { pass: null, reason: 'no_plane_embedder' }, placement: 'offline' };
  const e = await embedTexts(deps.inference, [ctx.label], { role: 'document', ...(deps.now ? { now: deps.now } : {}), ...(deps.log ? { log: deps.log } : {}) });
  calls.push(e.call);
  if (!e.ok) return { exact, nearest: { pass: null, reason: 'embed_failed' }, placement: 'offline' };
  const matches = await deps.index.query(e.vectors[0]!, { topK: 20, filter: { kind: ctx.kind } });
  let own: number | null = null;
  let other: number | null = null;
  let otherToken: string | null = null;
  for (const m of matches) {
    if (m.metadata?.state === 'withdrawn') continue;
    const t = m.metadata?.token;
    if (typeof t !== 'string') continue;
    if (t === ctx.chosen.token) own = Math.max(own ?? -Infinity, m.score);
    else if (other === null || m.score > other) {
      other = m.score;
      otherToken = t;
    }
  }
  const round = (v: number | null) => (v === null ? null : Math.round(v * 1e4) / 1e4);
  return { exact, nearest: { pass: own !== null && (other === null || own >= other), own: round(own), other: round(other), otherToken }, placement: 'offline' };
}

// ── Corrections to proposals ────────────────────────────────────────────────

export interface ProposeDeps extends Pick<RegistryDeps, 'inference' | 'store' | 'index' | 'now' | 'log'> {
  layer: D1LayerStore;
  newId?: () => string;
}

export interface ProposeOutcome {
  proposed: LayerChange[];
  closed: LayerChange[];
  /** Strings that met the rule but were skipped: an open or applied change for them already, or a token no longer live. */
  skipped: { labelNorm: string; lang: string; country: string; reason: string }[];
  calls: WorkCall[];
}

/** Statuses that hold a string: no new proposal while one of these exists at the same or a higher count. */
const HOLDING: ReadonlySet<LayerChangeStatus> = new Set(['proposed', 'approved', 'applied']);

/**
 * Turn the corrections that meet ruling 2 into layer proposals (rule 6): for
 * each, Clef chooses a change among the four, rule 3's checks run on an
 * add_label, and the change enters the review queue as `proposed`, or is
 * logged `closed` when Clef chose no change or answered under its floor. A
 * string with a change still open or applied is skipped; one closed or
 * rejected is asked again only once more workers have corrected it. Nothing
 * is applied here. Never throws on a model failure: the string is skipped
 * and asked again next time.
 */
export async function proposeFromCorrections(deps: ProposeDeps): Promise<ProposeOutcome> {
  return withCalls(async (calls) => {
    const now = deps.now ?? Date.now;
    const out: ProposeOutcome = { proposed: [], closed: [], skipped: [], calls };
    for (const group of await deps.layer.correctionGroups()) {
      const eligible = eligibleCorrection(group);
      if (!eligible) continue;
      const skip = (reason: string) => out.skipped.push({ labelNorm: group.labelNorm, lang: group.lang, country: group.country, reason });
      const last = await deps.layer.latestFor(group.labelNorm, group.lang, group.kind, group.country);
      const lastWorkers = typeof last?.counts.workers === 'number' ? last.counts.workers : 0;
      if (last && (HOLDING.has(last.status) || lastWorkers >= eligible.workers)) {
        skip(HOLDING.has(last.status) ? `open_${last.status}` : 'no_new_counts');
        continue;
      }
      const proposedName = group.proposed[0]?.token ?? null;
      const names = [eligible.token, ...(proposedName ? [proposedName] : []), ...group.tallies.slice(1).map((t) => t.token)];
      const live = await deps.store.tokens(names);
      const chosen = live.get(eligible.token);
      if (!chosen) {
        skip('token_not_live');
        continue;
      }
      const proposed = proposedName ? (live.get(proposedName) ?? null) : null;
      // The label that decided: one the shortcut reads (not the layer's own, active), the string's own language first.
      const deciding = proposed
        ? ((await deps.layer.labelsByNorm(group.labelNorm, group.kind, labelLangs(group.lang)))
            .filter((l) => l.token === proposed.token && !isLayerSource(l.source) && l.state === 'active')
            .sort((a, b) => Number(b.lang === group.lang) - Number(a.lang === group.lang))[0] ?? null)
        : null;
      const ctx: ProposalContext = {
        label: group.label,
        lang: group.lang,
        country: group.country,
        kind: group.kind,
        chosen,
        proposed: proposed && proposed.token !== chosen.token ? proposed : null,
        deciding: proposed && proposed.token !== chosen.token ? deciding : null,
        workers: eligible.workers,
        total: eligible.total,
        others: group.tallies
          .slice(1)
          .filter((t) => t.workers > 0)
          .map((t) => ({ token: t.token, labelEn: live.get(t.token)?.labelEn ?? t.token, workers: t.workers })),
      };
      const options = proposalOptions(ctx);
      const model = await deps.inference.model('work-adjudicate');
      const request = clefInput(model, proposalState(ctx), proposalQuestions(ctx, options));
      const t0 = now();
      let answer: unknown;
      try {
        answer = await deps.inference.run('work-adjudicate', request);
      } catch (err) {
        calls.push({ op: 'work-adjudicate', model, ok: false, ms: now() - t0, usage: estimatedUsage(request) });
        deps.log?.({ event: 'layer_propose_failed', model, reason: failureCode(err) });
        skip('clef_failed');
        continue;
      }
      const pick = readChoice(answer, 'change', options, LAYER_CHOICE_FLOOR);
      const answered = pick.p > 0 || Object.keys(pick.probabilities).length > 0;
      calls.push({ op: 'work-adjudicate', model, ok: answered, ms: now() - t0, usage: { ...usageOrEstimate(answer, request), neurons: null } });
      if (!answered) {
        skip('clef_no_answer');
        continue;
      }
      const change: CorrectionChange = pick.choice ?? 'no_change';
      const checks: Record<string, unknown> = { clef: pick.choice ? 'chose' : 'below_floor' };
      if (change === 'add_label') Object.assign(checks, await addLabelChecks(deps, deps.layer, ctx, calls));
      if (change === 'mark_ambiguous' && ctx.deciding) {
        const rest = (await deps.layer.labelsByNorm(ctx.deciding.labelNorm, group.kind)).length;
        checks.label = { labelId: ctx.deciding.labelId, kind: ctx.deciding.kind, source: ctx.deciding.source, holders: rest };
      }
      if (change === 'propose_emergent') checks.officialCode = 'needed';
      const counts = {
        workers: eligible.workers,
        total: eligible.total,
        share: Math.round(eligible.share * 1e4) / 1e4,
        unbound: group.tallies.reduce((n, t) => n + t.unbound, 0),
        split: group.tallies,
        proposed: group.proposed,
      };
      const record: LayerChange = {
        ...emptyChange(deps.newId?.() ?? crypto.randomUUID(), 'correction', change, change === 'no_change' ? 'closed' : 'proposed', now()),
        kind: group.kind,
        label: group.label,
        labelNorm: group.labelNorm,
        lang: group.lang,
        region: group.country,
        token: change === 'mark_ambiguous' && ctx.deciding ? ctx.deciding.token : chosen.token,
        proposedToken: ctx.proposed?.token ?? null,
        labelId: change === 'mark_ambiguous' && ctx.deciding ? ctx.deciding.labelId : null,
        choiceModel: model,
        probability: pick.choice ? pick.p : null,
        probabilities: pick.probabilities as Record<string, number>,
        rationale: rationaleOf(ctx, change, pick),
        counts,
        checks,
      };
      await deps.layer.insertChange(record);
      (record.status === 'closed' ? out.closed : out.proposed).push(record);
    }
    return out;
  });
}

/** The rationale the plane writes from the counts and Clef's answer; no model drafts it yet (`rationale_model` null). */
function rationaleOf(ctx: ProposalContext, change: CorrectionChange, pick: { choice: string | null; p: number }): string {
  const pct = Math.round((ctx.workers / ctx.total) * 100);
  const read = ctx.proposed ? `Cofferdam read "${ctx.proposed.labelEn}"` : 'Cofferdam found nothing';
  const clef = pick.choice ? `Clef chose ${change} at ${pick.p.toFixed(2)}` : `Clef answered under its floor (${pick.p.toFixed(2)}); logged as no change`;
  return `${ctx.workers} verified workers in ${ctx.country.toUpperCase()} (${ctx.lang}) chose "${ctx.chosen.labelEn}" for "${ctx.label}" (${pct}% of ${ctx.total}); ${read}. ${clef}.`;
}

// ── The review queue ────────────────────────────────────────────────────────

/** A person rules on a proposed change (ruling 3: the founder, while the queue is young). */
export async function decideChange(layer: D1LayerStore, id: string, ruling: 'approved' | 'rejected', reviewer: string, note: string | null, at: number): Promise<boolean> {
  if (!reviewer.trim()) throw new Error('a ruling names its reviewer');
  return layer.setStatus(id, 'proposed', ruling, { reviewer, note, at });
}

export type ApplyResult = { ok: true; change: LayerChange } | { ok: false; reason: 'not_found' | 'not_approved' | 'needs_official_file' | 'token_not_live' | 'label_missing' | 'label_exists' | 'nothing_to_apply' };

/**
 * Apply an approved change. add_label adds the string as an alternative label
 * of the chosen token, in its language and country (source `correction:<id>`),
 * embeds it as a document when the plane can and upserts its vector (`layer:
 * 'correction'`, never deciding); without a vector it changes nothing until a
 * re-embed. mark_ambiguous sets the label's state and its vector's metadata.
 * An emergent token is never applied here: it needs an official file's code
 * (rule 4) and comes in through that file's import.
 */
export async function applyChange(deps: Pick<RegistryDeps, 'inference' | 'store' | 'index' | 'now' | 'log'> & { layer: D1LayerStore }, id: string): Promise<ApplyResult & { calls: WorkCall[] }> {
  return withCalls(async (calls) => {
    const now = (deps.now ?? Date.now)();
    const c = await deps.layer.change(id);
    if (!c) return { ok: false, reason: 'not_found', calls };
    if (c.status !== 'approved') return { ok: false, reason: 'not_approved', calls };
    if (c.change === 'propose_emergent') return { ok: false, reason: 'needs_official_file', calls };
    if (c.change === 'add_label' && c.token && c.label && c.lang && c.kind) {
      const token = (await deps.store.tokens([c.token])).get(c.token);
      if (!token) return { ok: false, reason: 'token_not_live', calls };
      const norm = labelNorm(c.label);
      // The layer's own id space, per change: never the id of ESCO's or any other label of the same words, and a
      // later change for words a reverted one added gets a row of its own.
      const labelId = await labelIdOf(token.token, c.lang, norm, `correction:${c.id}`);
      const live = (await deps.layer.labelsByNorm(norm, c.kind, [c.lang])).some((l) => l.token === token.token && l.state !== 'withdrawn' && l.source?.startsWith('correction:') && l.source !== `correction:${c.id}`);
      if (live) return { ok: false, reason: 'label_exists', calls };
      // Claimed before anything is written, so two applies of one change write once; given back if a write fails.
      if (!(await deps.layer.setStatus(c.id, 'approved', 'applied', { labelId, at: now }))) return { ok: false, reason: 'not_approved', calls };
      try {
        await deps.layer.insertLayerLabel(
          { labelId, token: token.token, lang: c.lang, label: c.label, labelNorm: norm, kind: 'alternative', embedded: false, source: `correction:${c.id}`, region: c.region },
          now,
        );
        if (planeEmbeds(await deps.inference.model('work-embed'))) {
          const e = await embedTexts(deps.inference, [c.label], { role: 'document', ...(deps.now ? { now: deps.now } : {}), ...(deps.log ? { log: deps.log } : {}) });
          calls.push(e.call);
          if (e.ok) {
            await deps.index.upsert([
              {
                id: labelId,
                values: e.vectors[0]!,
                metadata: {
                  token: token.token,
                  kind: token.kind,
                  lang: c.lang,
                  label: c.label.slice(0, 200),
                  source: token.source,
                  layer: 'correction',
                  label_kind: 'alternative',
                  state: 'active',
                  change: c.id,
                  model: e.call.model,
                  ...(c.region ? { region: c.region } : {}),
                  ...(token.iscoCode ? { isco: token.iscoCode } : {}),
                },
              },
            ]);
            await deps.store.markEmbedded([labelId]);
          }
        }
      } catch (err) {
        // Nothing half-applied is left marked applied: the row (if written) waits unembedded, and the change can go again.
        await deps.layer.setStatus(c.id, 'applied', 'approved', { at: now });
        throw err;
      }
      return { ok: true, change: { ...c, status: 'applied', labelId, appliedAt: now }, calls };
    }
    if (c.change === 'mark_ambiguous' && c.labelId) {
      const label = await deps.layer.label(c.labelId);
      if (!label) return { ok: false, reason: 'label_missing', calls };
      if (!(await deps.layer.setStatus(c.id, 'approved', 'applied', { at: now }))) return { ok: false, reason: 'not_approved', calls };
      await deps.layer.setLabelState(c.labelId, 'ambiguous', c.id, now);
      if (label.embedded) await setVectorState(deps.index, [c.labelId], 'ambiguous');
      return { ok: true, change: { ...c, status: 'applied', appliedAt: now }, calls };
    }
    return { ok: false, reason: 'nothing_to_apply', calls };
  });
}

/**
 * Undo an applied change: a corrected label is withdrawn (its vector deleted),
 * a mark is lifted. The change stays in the log, `reverted`; any revert pauses
 * an automation (ruling 3, when one is built).
 */
export async function revertChange(deps: Pick<RegistryDeps, 'index' | 'now'> & { layer: D1LayerStore }, id: string, reviewer: string, note: string | null): Promise<boolean> {
  const now = (deps.now ?? Date.now)();
  const c = await deps.layer.change(id);
  if (!c || c.status !== 'applied' || !c.labelId) return false;
  if (c.change === 'add_label') {
    if (await deps.layer.label(c.labelId)) await deps.layer.setLabelState(c.labelId, 'withdrawn', c.id, now);
    await deps.index.deleteByIds([c.labelId]);
  } else if (c.change === 'mark_ambiguous') {
    // Only this change's mark is lifted: a label withdrawn since stays withdrawn.
    if (await deps.layer.clearLabelState(c.labelId, c.id)) {
      const label = await deps.layer.label(c.labelId);
      if (label?.embedded) await setVectorState(deps.index, [c.labelId], 'active');
    }
  } else return false;
  return deps.layer.setStatus(c.id, 'applied', 'reverted', { reviewer, note, at: now });
}

/** Rewrite the `state` of stored vectors' metadata, which Vectorize takes only as an upsert of the whole vector. */
export async function setVectorState(index: RegistryDeps['index'], ids: readonly string[], state: LabelState): Promise<number> {
  if (!index.getByIds) throw new Error('the index cannot read vectors back');
  const found = await index.getByIds([...ids]);
  const out: IndexVector[] = found.map((v) => ({ ...v, metadata: { ...v.metadata, state } }));
  if (out.length) await index.upsert(out);
  return out.length;
}

// ── Generated labels ────────────────────────────────────────────────────────

/** One entry of `cofferdam-training`'s `layer.jsonl` (decision 0119, phase 1), as far as the plane reads it. */
export interface GeneratedEntry {
  /** The ESCO concept, by URI: the generator never writes a code or a token. */
  concept: string;
  kind: 'occupation' | 'skill';
  lang: string;
  /** `BR`, `MX`, `PT`, `ES`, `US`, or empty: no region. */
  region: string;
  /** What the generator proposed it as: a regional label, a rank, an abbreviation or a tool name. */
  label_kind: string;
  text: string;
  /** The language and ISCO-08 sub-major group: `pt-31`. */
  batch: string;
  /** The checks' state (active or ambiguous); read by the review only, since `keep` decides. */
  state: string;
  keep?: boolean;
}

export interface GeneratedLabel extends RegistryLabel {
  /** `generated:<layer version>:<batch>`. */
  source: string;
  region: string | null;
  /** The batch alone (`pt-31`), and what the generator proposed it as. */
  batch: string;
  form: string;
}

export interface GeneratedPlan {
  labels: GeneratedLabel[];
  /** Labels per batch source, for the load's change rows. */
  batches: Map<string, number>;
  skipped: Record<string, number>;
}

const ENTRY_KINDS: Record<string, TokenKind> = { occupation: 'pos', skill: 'skill' };
const LAYER_LANGS: ReadonlySet<string> = new Set(['en', 'es', 'pt']);
/** A layer version names the run: lower-case letters, digits, dots and hyphens. */
const VERSION_RE = /^[a-z0-9][a-z0-9.-]{0,31}$/;

/**
 * The kept entries of a generated layer as alternative labels of the tokens
 * their URIs name. `keep` alone decides, as `cofferdam-training`'s
 * `layer/checks.py` set it by the founder's rulings of 2026-12-09: a label
 * active in the checks and kept by the second family's self-check, or a tool
 * name O*NET lists as a software example that no other concept carries (such
 * a tool may have failed the description check, `state` ambiguous, and is
 * still kept). An entry whose concept is not a live token of its kind, whose
 * label the token already holds in that language (`existing`, the live label
 * ids) or that another entry already gave is skipped and counted.
 */
export async function planGeneratedLayer(
  entries: Iterable<GeneratedEntry>,
  tokensByUri: ReadonlyMap<string, RegistryToken>,
  opts: { version: string; existing?: ReadonlySet<string> },
): Promise<GeneratedPlan> {
  if (!VERSION_RE.test(opts.version)) throw new Error(`bad layer version: ${opts.version}`);
  const labels: GeneratedLabel[] = [];
  const batches = new Map<string, number>();
  const skipped: Record<string, number> = {};
  const seen = new Set<string>();
  const skip = (why: string) => (skipped[why] = (skipped[why] ?? 0) + 1);
  for (const e of entries) {
    if (e.keep !== true) {
      skip('not_kept');
      continue;
    }
    const kind = ENTRY_KINDS[e.kind];
    if (!kind || !LAYER_LANGS.has(e.lang) || !/^[a-z]{2}-[0-9]{2}$/.test(e.batch)) {
      skip('bad_entry');
      continue;
    }
    const token = tokensByUri.get(e.concept);
    if (!token || token.kind !== kind || token.status !== 'active') {
      skip('token_not_live');
      continue;
    }
    const text = e.text.normalize('NFC').replace(/\s+/g, ' ').trim();
    const norm = labelNorm(text);
    if (!norm || text.length > 200) {
      skip('bad_text');
      continue;
    }
    // Skipped when the token already holds these words in the language (ESCO's id for them); loaded under the
    // layer's own id space, so a load, an embed or a withdrawal never reaches another label's row or vector.
    if (opts.existing?.has(await labelIdOf(token.token, e.lang, norm))) {
      skip('held_already');
      continue;
    }
    const labelId = await labelIdOf(token.token, e.lang, norm, 'generated');
    if (seen.has(labelId)) {
      skip('duplicate');
      continue;
    }
    seen.add(labelId);
    const source = `generated:${opts.version}:${e.batch}`;
    labels.push({
      labelId,
      token: token.token,
      lang: e.lang,
      label: text,
      labelNorm: norm,
      kind: 'alternative',
      embedded: true,
      source,
      region: /^[A-Za-z]{2}$/.test(e.region) ? e.region.toLowerCase() : null,
      batch: e.batch,
      form: e.label_kind,
    });
    batches.set(source, (batches.get(source) ?? 0) + 1);
  }
  return { labels, batches, skipped };
}

/**
 * The load as SQL files for `wrangler d1 execute cofferdam-work --remote
 * --file=…`, in order, each at most `per` statements: the labels, then one
 * `load_batch` change per batch (applied; the id names the batch, so a second
 * load logs nothing twice). Needs migration 0004.
 */
export function generatedSqlFiles(plan: GeneratedPlan, at: number, per = 100): string[] {
  const out: string[] = [];
  for (let i = 0; i < plan.labels.length; i += 100) {
    const rows = plan.labels
      .slice(i, i + 100)
      .map((l) => `(${[l.labelId, 0, l.token, l.lang, l.label, l.labelNorm, l.kind, l.source, l.region, at].map(sqlValue).join(', ')})`);
    out.push(
      `INSERT INTO registry_labels (label_id, embedded, token, lang, label, label_norm, kind, source, region, created_at) VALUES\n${rows.join(',\n')}\nON CONFLICT DO NOTHING;`,
    );
  }
  for (const [source, n] of [...plan.batches].sort(([a], [b]) => a.localeCompare(b))) {
    const c: LayerChange = { ...emptyChange(`load:${source}`, 'generator', 'load_batch', 'applied', at), batch: source, counts: { labels: n }, appliedAt: at };
    out.push(`INSERT INTO registry_layer_changes (${CHANGE_COLUMNS}) VALUES (${changeValues(c).map((v) => sqlValue(v as string | number | null)).join(', ')}) ON CONFLICT DO NOTHING;`);
  }
  const files: string[] = [];
  for (let i = 0; i < out.length; i += per) files.push(out.slice(i, i + per).join('\n') + '\n');
  return files;
}

/** The SQL that marks a batch's labels embedded once its vectors are in the index. */
export function generatedEmbeddedSql(source: string): string {
  return `UPDATE registry_labels SET embedded = 1 WHERE source = ${sqlValue(source)};\n`;
}

/**
 * One line per label for `scripts/work/embed-registry.mjs`, which embeds
 * `metadata.label` as a document with the pinned model and writes the vector
 * files: the ESCO metadata, the layer, its batch, the generator's form, the
 * label's kind and state.
 */
export function generatedMetadataLine(label: GeneratedLabel, token: RegistryToken): string {
  const metadata: Record<string, string> = {
    token: label.token,
    kind: token.kind,
    lang: label.lang,
    label: label.label.slice(0, 200),
    source: token.source,
    layer: 'generated',
    batch: label.source,
    form: label.form,
    label_kind: label.kind,
    state: 'active',
    ...(label.region ? { region: label.region } : {}),
    ...(token.iscoCode ? { isco: token.iscoCode } : {}),
  };
  return JSON.stringify({ id: label.labelId, metadata });
}
