// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The listing projection and its publish (S4; workspace `docs/product/engine.md`,
 * Pipeline, Recall and the Bloom gate; decision 0019). Turning Looking for
 * work on publishes a listing: the phone sends the storefront part of the
 * Cofferdam CV the worker approved (titles, skills, certificates as claimed,
 * the fluent languages), a coarse region, the scope and the personhood tier;
 * the plane snaps the claims to registry tokens, puts the listing's vector
 * (the phone's under the v2 pin) into `jobs-listings-v2` in the namespace of its region and scope,
 * and keeps the exact token list in D1. Turning it off deletes both.
 *
 * Location is a coarse region (`us`, `br-sp`, `mx`; the app sends its
 * country) and, on site, the H3 cells of the worker's circle's centre at
 * resolutions 6 and 5 with the circle's radius (workspace decision 0067,
 * rule 8, as amended: the worker's radius decides who a job reaches): no
 * position reaches the plane, and the vector's metadata carries the region,
 * the scope, the tier, the Bloom filter, the model and, on site, the cells
 * (and their resolution-4 parent, which a search filters by) and the radius,
 * nothing else. The namespace is `<region>:onsite` for on-site work and
 * `<country>:remote` for remote work. A listing is keyed by the account's Work pseudonym and a
 * profile id, so one account can hold several, up to `MAX_WORK_PROFILES`
 * (Work Profiles, decision 0060); the pseudonym is the route's, an HMAC of
 * the account (`pseudonym.ts`).
 */

import type { Inference } from '../inference/index.js';
import { BLOCK_LANGS, scanText, type BlockLang } from './blocks.js';
import { bloomOf } from './bloom.js';
import type { ExecutorOptions } from './executor.js';
import { withCalls, WorkCallsError, type WorkCall } from './fields.js';
import { CLIENT_EMBED_MODELS, embedTexts, planeEmbeds, snap, type Embedding, type RegistryDeps, type SnapInput, type SnapResult, type TokenKind, type VectorIndex } from './registry.js';

export const SCOPES = ['onsite', 'remote'] as const;
export type Scope = (typeof SCOPES)[number];

/** ISO 3166-1 alpha-2, optionally with a subdivision: `us`, `us-tx`, `br-sp`, `mx-nle`. */
export const REGION = /^[a-z]{2}(-[a-z0-9]{1,3})?$/;

/**
 * An on-site listing's proximity cells (decision 0067, rule 8): the H3 cells at the centre of the worker's circle, at
 * resolution 6 (about 36 km²) and 5 (about 250 km²), which the phone computes from its approximate location. The plane
 * checks their shape and that the second is the first's parent, and adds their resolution-4 parent (about 1,770 km²); a
 * remote listing carries none.
 */
export interface ListingCells {
  r6: string;
  r5: string;
}

/** An H3 cell index as h3-js writes it, at resolution 4, 5 or 6: the cell mode, the resolution, its digits, the unused ones 7. */
export const H3_CELL: Readonly<Record<4 | 5 | 6, RegExp>> = {
  4: /^84[0-9a-f]{4}[13579bdf]f{8}$/,
  5: /^85[0-9a-f]{5}[37bf]f{7}$/,
  6: /^86[0-9a-f]{6}[7f]f{6}$/,
};

/** The highest base cell H3 has (122 base cells, 0 to 121): a cell whose index names another is out of shape. */
export const H3_MAX_BASE_CELL = 121;

/** Whether a string is an H3 cell at `res` as h3-js writes it: its shape, and a base cell H3 has (bits 45 to 51). */
export function isH3Cell(cell: unknown, res: 4 | 5 | 6): cell is string {
  return typeof cell === 'string' && H3_CELL[res].test(cell) && parseInt(cell.slice(2, 4), 16) >> 1 <= H3_MAX_BASE_CELL;
}

/** The parent of an H3 cell at a coarser resolution: the resolution set, and each digit past it unused (7). */
export function h3ParentAt(cell: string, res: number): string {
  let h = BigInt(`0x${cell}`);
  const from = Number((h >> 52n) & 0xfn);
  h = (h & ~(0xfn << 52n)) | (BigInt(res) << 52n);
  for (let digit = res + 1; digit <= from; digit++) h |= 0x7n << BigInt(45 - 3 * digit);
  return h.toString(16);
}

/** The centre child of an H3 cell at a finer resolution: the resolution set, and each digit past the cell's the centre (0). */
export function h3CenterChildAt(cell: string, res: number): string {
  let h = BigInt(`0x${cell}`);
  const from = Number((h >> 52n) & 0xfn);
  h = (h & ~(0xfn << 52n)) | (BigInt(res) << 52n);
  for (let digit = from + 1; digit <= res; digit++) h &= ~(0x7n << BigInt(45 - 3 * digit));
  return h.toString(16);
}

/** The radii a worker's circle may have, in kilometres (the app's `RADIUS_STEPS_KM`, the Looking For map). */
export const WORKER_RADIUS_STEPS_KM = [10, 25, 50, 100] as const;
/** An on-site listing's radius when an older phone sent its cells without one: the app's default. */
export const DEFAULT_WORKER_RADIUS_KM = 25;

/** Whether a listing's cells are a resolution-6 H3 cell and its resolution-5 parent. */
export function checkCells(c: unknown): c is ListingCells {
  if (!c || typeof c !== 'object') return false;
  const { r6, r5 } = c as Record<string, unknown>;
  return isH3Cell(r6, 6) && isH3Cell(r5, 5) && h3ParentAt(r6, 5) === r5;
}

export function countryOf(region: string): string {
  return region.slice(0, 2);
}

/** The listing's namespace: on-site work by region, remote work by country (decision 0019). */
export function namespaceOf(region: string, scope: Scope, prefix = ''): string {
  return scope === 'remote' ? `${prefix}${countryOf(region)}:remote` : `${prefix}${region}:onsite`;
}

/** The metadata schema of a listing's vector (`jobs-listings-v2`). */
export const LISTING_METADATA_VERSION = 1;
/**
 * How long after a publish its vector may still be unread in Vectorize. Every
 * vector this plane writes carries `at` (its record's last publish), so a
 * vector without it is a publish by a plane before `at`; the personhood refresh
 * takes one only for a record last published longer ago than this, when that
 * vector can only be the record's own.
 */
export const VECTOR_SETTLE_MS = 10 * 60 * 1000;

export interface ListingDraft {
  /** The account's Work pseudonym: opaque here, derived by the publishing route. */
  pseudonym: string;
  /** The Work Profile this listing publishes. */
  profileId: string;
  region: string;
  scope: Scope;
  /** Personhood: 0 unbound, 1 bound, 2 bound with verified experience. */
  tier: 0 | 1 | 2;
  /** The language the claims are written in. */
  lang: BlockLang;
  titles: string[];
  skills: string[];
  certificates: string[];
  /** ISO 639-1 codes of the languages the worker speaks fluently. */
  languages: string[];
  /** On-site only: the proximity cells of the worker's circle (decision 0067, rule 8). */
  cells?: ListingCells;
  /** With the cells: the circle's radius in kilometres, one of `WORKER_RADIUS_STEPS_KM` (`DEFAULT_WORKER_RADIUS_KM` when absent). */
  radiusKm?: number;
}

export interface ListingRecord {
  listingId: string;
  pseudonym: string;
  profileId: string;
  region: string;
  scope: Scope;
  namespace: string;
  tier: number;
  /** The exact token list (E3, E10). */
  tokens: string[];
  embedModel: string;
  publishedAt: number;
  updatedAt: number;
}

/** Work Profiles an account holds at launch, so listings per pseudonym (decision 0060 (1)). */
export const MAX_WORK_PROFILES = 3;

export interface ListingStore {
  /**
   * Write the record. With a `limit`, a new listing goes in only while its
   * pseudonym holds fewer than that many, in the same statement, so two
   * requests at once cannot both pass; a listing already there is always
   * updated. False when the limit refused it.
   */
  put(record: ListingRecord, limit?: number): Promise<boolean>;
  /** The records named, one read. */
  get(listingIds: string[]): Promise<Map<string, ListingRecord>>;
  /** The profile ids the pseudonym holds a listing for. */
  profilesOf(pseudonym: string): Promise<string[]>;
  delete(listingId: string): Promise<void>;
  /** Sets or clears the pseudonym's sealed push address on all its listings (decision 0131); how many it is on. */
  setPush(pseudonym: string, push: string | null): Promise<number>;
  /** Set the personhood of every listing the pseudonym holds, leaving `updatedAt` (the last publish) as it is; the ids of all of them. */
  setPersonhood(pseudonym: string, tier: 0 | 1 | 2): Promise<string[]>;
}

interface ListingRow {
  listing_id: string;
  pseudonym: string;
  profile_id: string;
  region: string;
  scope: Scope;
  namespace: string;
  tier: number;
  tokens: string;
  embed_model: string;
  published_at: number;
  updated_at: number;
}

export class D1ListingStore implements ListingStore {
  constructor(private readonly db: D1Database) {}

  setPush(pseudonym: string, push: string | null): Promise<number> {
    return setListingPush(this.db, pseudonym, push);
  }

  async put(r: ListingRecord, limit?: number): Promise<boolean> {
    // A negative ?12 is no limit. The SELECT's WHERE also keeps SQLite from
    // reading ON CONFLICT as a join constraint.
    const { meta } = await this.db
      .prepare(
        `INSERT INTO listings (listing_id, pseudonym, profile_id, region, scope, namespace, tier, tokens, embed_model, published_at, updated_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
         WHERE ?12 < 0
            OR EXISTS (SELECT 1 FROM listings WHERE listing_id = ?1)
            OR (SELECT COUNT(*) FROM listings WHERE pseudonym = ?2) < ?12
         ON CONFLICT (listing_id) DO UPDATE SET
           region = excluded.region, scope = excluded.scope, namespace = excluded.namespace, tier = excluded.tier,
           tokens = excluded.tokens, embed_model = excluded.embed_model, updated_at = excluded.updated_at`,
      )
      .bind(r.listingId, r.pseudonym, r.profileId, r.region, r.scope, r.namespace, r.tier, JSON.stringify(r.tokens), r.embedModel, r.publishedAt, r.updatedAt, limit ?? -1)
      .run();
    return meta.changes > 0;
  }

  async get(listingIds: string[]): Promise<Map<string, ListingRecord>> {
    const out = new Map<string, ListingRecord>();
    const ids = [...new Set(listingIds)];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const { results } = await this.db
        .prepare(`SELECT * FROM listings WHERE listing_id IN (${chunk.map(() => '?').join(', ')})`)
        .bind(...chunk)
        .all<ListingRow>();
      for (const r of results) {
        let tokens: string[] = [];
        try {
          const parsed: unknown = JSON.parse(r.tokens);
          if (Array.isArray(parsed)) tokens = parsed.filter((t): t is string => typeof t === 'string');
        } catch {
          // An unreadable token list holds nothing: the certificate confirm fails closed.
        }
        out.set(r.listing_id, {
          listingId: r.listing_id,
          pseudonym: r.pseudonym,
          profileId: r.profile_id,
          region: r.region,
          scope: r.scope,
          namespace: r.namespace,
          tier: r.tier,
          tokens,
          embedModel: r.embed_model,
          publishedAt: r.published_at,
          updatedAt: r.updated_at,
        });
      }
    }
    return out;
  }

  async profilesOf(pseudonym: string): Promise<string[]> {
    const { results } = await this.db
      .prepare('SELECT profile_id FROM listings WHERE pseudonym = ? ORDER BY profile_id')
      .bind(pseudonym)
      .all<{ profile_id: string }>();
    return results.map((r) => r.profile_id);
  }

  async delete(listingId: string): Promise<void> {
    await this.db.prepare('DELETE FROM listings WHERE listing_id = ?').bind(listingId).run();
  }

  async setPersonhood(pseudonym: string, tier: 0 | 1 | 2): Promise<string[]> {
    const { results } = await this.db
      .prepare('UPDATE listings SET tier = ?1 WHERE pseudonym = ?2 RETURNING listing_id')
      .bind(tier, pseudonym)
      .all<{ listing_id: string }>();
    return results.map((r) => r.listing_id).sort();
  }
}

/** A listing's id, which is its vector's id: stable for (pseudonym, profile), 44 characters. */
export async function listingIdOf(pseudonym: string, profileId: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`listing\u0000${pseudonym}\u0000${profileId}`)));
  let b64 = '';
  for (const b of bytes) b64 += String.fromCharCode(b);
  return `L${btoa(b64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

// ── The draft ───────────────────────────────────────────────────────────────

export const DRAFT_LIMITS = { titles: 5, skills: 30, certificates: 20, languages: 8, chars: 120 } as const;

export type DraftRefusal =
  | 'bad_shape'
  | 'bad_region'
  | 'bad_scope'
  | 'bad_cells'
  | 'bad_radius'
  | 'bad_tier'
  | 'bad_lang'
  | 'too_many'
  | 'too_long'
  | 'refused_pattern'
  | 'no_claims';

/** Check a draft before anything is snapped or embedded; every string passes the same tripwire as a block. */
export function checkDraft(d: ListingDraft): DraftRefusal | null {
  const lists = [d.titles, d.skills, d.certificates, d.languages];
  if (typeof d.pseudonym !== 'string' || !d.pseudonym || d.pseudonym.length > 64 || !/^[a-z0-9-]{1,32}$/.test(d.profileId) || lists.some((l) => !Array.isArray(l))) {
    return 'bad_shape';
  }
  if (!REGION.test(d.region)) return 'bad_region';
  if (!(SCOPES as readonly string[]).includes(d.scope)) return 'bad_scope';
  // A remote listing carries no cell; an on-site one may (an older phone's has none, and recall's ring then misses it).
  if (d.cells !== undefined && (d.scope !== 'onsite' || !checkCells(d.cells))) return 'bad_cells';
  // The radius goes with the cells, and only as one of the map's steps.
  if (d.radiusKm !== undefined && (d.cells === undefined || !(WORKER_RADIUS_STEPS_KM as readonly unknown[]).includes(d.radiusKm))) return 'bad_radius';
  if (![0, 1, 2].includes(d.tier)) return 'bad_tier';
  if (!(BLOCK_LANGS as readonly unknown[]).includes(d.lang)) return 'bad_lang';
  if (
    d.titles.length > DRAFT_LIMITS.titles ||
    d.skills.length > DRAFT_LIMITS.skills ||
    d.certificates.length > DRAFT_LIMITS.certificates ||
    d.languages.length > DRAFT_LIMITS.languages
  )
    return 'too_many';
  const strings = [...d.titles, ...d.skills, ...d.certificates];
  if (strings.some((s) => typeof s !== 'string' || s.length > DRAFT_LIMITS.chars)) return 'too_long';
  if (d.languages.some((l) => typeof l !== 'string' || !/^[a-z]{2}$/.test(l))) return 'bad_shape';
  if (strings.some((s) => scanText(s))) return 'refused_pattern';
  if (!d.titles.length && !d.skills.length) return 'no_claims';
  return null;
}

/**
 * What a claim snaps with: an occupation or a skill in the listing's market
 * (`SnapInput.market`), so the registry's model steps read "Encanador" from
 * `br-sp` as Brazilian Portuguese; a certificate without it, since a claim
 * names its own jurisdiction or matches no licence.
 */
export function claimSnapInput(kind: TokenKind, raw: string, draft: Pick<ListingDraft, 'lang' | 'region'>, vectors?: ClaimVectors): SnapInput {
  const base: SnapInput = kind === 'cert' ? { kind, raw, lang: draft.lang } : { kind, raw, lang: draft.lang, market: draft.region };
  return vectors ? { ...base, vectors } : base;
}

/** A claim's vectors from the phone, both already checked against the pinned model. */
export interface ClaimVectors {
  query: number[];
  document: number[];
}

/** The key a claim's vectors are found by: its kind and its text as the draft holds it. */
export const claimKey = (kind: TokenKind, text: string) => `${kind}\u0000${text}`;

/**
 * What the client embedded for a listing, under a generation whose model the
 * phone runs: the listing text's document vector, and each claim string's
 * query and document vectors (`claimKey`). A claim without them snaps as the
 * plane can snap it: by its own embedding, or under a pin it cannot run, by
 * exact label only.
 */
export interface ClientEmbeddings {
  listing?: number[];
  claims?: ReadonlyMap<string, ClaimVectors>;
}

/** What the listing's vector embeds: the claims as written, then the registry's English names for them. */
export function listingText(d: ListingDraft, english: string[]): string {
  const parts = [d.titles.join('; '), d.skills.join('; '), d.certificates.join('; ')].filter(Boolean);
  const pivots = [...new Set(english)].filter(Boolean);
  return `${parts.join('. ')}${pivots.length ? ` (${pivots.join('; ')})` : ''}`;
}

/** The draft without its last `n` claims: certificates from the last, then skills from the last, never a title. */
export function withoutLastClaims(d: ListingDraft, n: number): ListingDraft {
  const certificates = Math.min(Math.max(0, n), d.certificates.length);
  const skills = Math.min(Math.max(0, n) - certificates, d.skills.length);
  return { ...d, certificates: d.certificates.slice(0, d.certificates.length - certificates), skills: d.skills.slice(0, d.skills.length - skills) };
}

/**
 * The listing text a phone embeds under a generation it runs (`listingText` without the English names, which only
 * the snaps find), within the embedder's input: the whole text when the embedder takes it, else the longest it takes
 * with claims dropped from the end (`withoutLastClaims`; each drop takes a suffix off, so the fewest drops it takes
 * are found by halving). `accepts` says whether the embedder takes a text: LiteRT-LM's file holds its tokenizer, so
 * the phones and the Mac refuse the same texts ("Input sequence length (2130) exceeds maximum supported signature
 * length (1024)" from all three for one text, workspace decision 0068), and a draft gives one text everywhere. The
 * record keeps every claim's token, so a dropped claim still gates; only the vector's ranking loses it. Throws when
 * the titles alone are refused: `DRAFT_LIMITS` counts characters, not tokens, so five titles of 120 characters in a
 * script the tokenizer splits finely can pass the draft's check and still be refused here; the publish flow answers
 * that with a refusal the worker sees.
 */
export async function listingTextWithin(d: ListingDraft, accepts: (text: string) => Promise<boolean>): Promise<{ text: string; dropped: number }> {
  const textDropping = (n: number) => listingText(withoutLastClaims(d, n), []);
  if (await accepts(textDropping(0))) return { text: textDropping(0), dropped: 0 };
  let refused = 0;
  let taken = d.skills.length + d.certificates.length;
  if (!(await accepts(textDropping(taken)))) throw new Error('the embedder refuses the listing text of the titles alone');
  while (taken - refused > 1) {
    const mid = (refused + taken) >> 1;
    if (await accepts(textDropping(mid))) taken = mid;
    else refused = mid;
  }
  return { text: textDropping(taken), dropped: taken };
}

export interface PublishDeps {
  inference: Inference;
  /** The registry the claims snap to (its store, its index, its τ). */
  registry: RegistryDeps;
  listings: ListingStore;
  /** `jobs-listings-v2`. */
  index: VectorIndex;
  now?: () => number;
  /** Prefixes every namespace (the live check uses its own, never production's). */
  namespacePrefix?: string;
  log?: ExecutorOptions['log'];
}

export type PublishOutcome =
  | {
      ok: true;
      listingId: string;
      namespace: string;
      tokens: string[];
      /** Claims the budget left unsnapped (`SNAP_START_BUDGET_MS`). */
      unsnapped: number;
      /** The radius stored with an on-site listing's cells (rule 8, as amended), which the phone keeps as the one published. */
      radius?: number;
      calls: WorkCall[];
    }
  | { ok: false; error: 'draft_refused'; reason: DraftRefusal; calls: WorkCall[] }
  | { ok: false; error: 'profile_limit'; limit: number; calls: WorkCall[] }
  | { ok: false; error: 'embedding_failed'; calls: WorkCall[] };

/**
 * Claims a publish snaps at once. A claim that reaches the registry's step 3 waits on a reasoning model (DeepSeek
 * V4.1 Flash at high effort: about 3 s at the median and up to about 24 s, 2026-10-31), the phone hears nothing until
 * the publish ends, and iOS ends a request that hears nothing for 60 s; one claim after another, a draft of several such
 * claims would pass that. The registry's writes take two snaps at once (a token or label written twice leaves one row).
 */
export const SNAP_CONCURRENCY = 4;

/**
 * How long a publish starts new snaps. A snap started at the last moment may still wait on the reasoning model (up to
 * about 24 s), and the whole publish must answer within iOS's 60 s, so no snap starts after 30 s. A claim left
 * unsnapped stays in the listing's text, so the phone's vector still carries it, misses only the gate's tokens, and
 * snaps at the next publish; the answer counts them (`unsnapped`). Titles snap first, then skills, then certificates.
 */
export const SNAP_START_BUDGET_MS = 30_000;

/**
 * How long a listing's own embedding calls wait: the claims' query vectors, in one call, and the listing text's
 * vector, both started as the publish starts. Workers AI's EmbeddingGemma 2 answers a warm call in well under a
 * second, but a cold one passed the op's 10 s (2026-11-28: the first publish after a quiet spell failed on the
 * listing's vector, `embedding_failed`, and the second, a few seconds later, went through).
 */
export const LISTING_EMBED_TIMEOUT_MS = 15_000;

/**
 * The time from a publish's start after which its listing vector is not asked for again. A failed first call is
 * retried once, with what is left of this (at most the op's own timeout), so a publish whose snaps ran to the budget
 * still answers inside iOS's 60 s; with less than `LISTING_RETRY_MIN_MS` left it fails as before.
 */
export const LISTING_EMBED_DEADLINE_MS = 50_000;

/**
 * When every snap's model calls must have ended, from the publish's start (`RegistryDeps.deadline`): a snap started
 * just before `SNAP_START_BUDGET_MS` could otherwise chain Clef (6 s), the fallback (18 s) and a mint's document vectors
 * (10 s) past iOS's 60 s. Each call waits no longer than the time left; with none left, Clef is not asked (the claim
 * stays unmatched until a later publish) and a mint's labels stay unembedded. The stores' writes come after.
 */
export const SNAP_DEADLINE_MS = 48_000;
export const LISTING_RETRY_MIN_MS = 5_000;
const LISTING_RETRY_MAX_MS = 10_000;

/**
 * Snaps the claims `SNAP_CONCURRENCY` at a time, the results in the claims' order, starting none
 * `SNAP_START_BUDGET_MS` after the publish started (those left come back null and are counted). Each finished snap's calls go to `calls`; after a
 * failure no new snap starts, and the first failure is thrown once the ones running have settled, with the calls of any
 * other failure kept.
 */
async function snapClaims(deps: PublishDeps, inputs: readonly SnapInput[], calls: WorkCall[], started: number): Promise<{ results: (SnapResult | null)[]; unsnapped: number }> {
  const now = deps.now ?? Date.now;
  const out: (SnapResult | null)[] = new Array<SnapResult | null>(inputs.length).fill(null);
  const errors: unknown[] = [];
  // Every snap's model calls end by the publish's deadline (`SNAP_DEADLINE_MS`), or the caller's if sooner.
  const registry: RegistryDeps = { ...deps.registry, now: deps.registry.now ?? now, deadline: Math.min(deps.registry.deadline ?? Infinity, started + SNAP_DEADLINE_MS) };
  let next = 0;
  const runner = async () => {
    while (next < inputs.length && errors.length === 0 && now() - started < SNAP_START_BUDGET_MS) {
      const i = next++;
      try {
        const s = await snap(registry, inputs[i]!);
        calls.push(...s.calls);
        out[i] = s;
      } catch (err) {
        errors.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SNAP_CONCURRENCY, inputs.length) }, runner));
  if (errors.length) {
    for (const err of errors.slice(1)) if (err instanceof WorkCallsError) calls.push(...err.calls);
    throw errors[0];
  }
  return { results: out, unsnapped: inputs.length - next };
}

/** The listing text's document vector, waiting up to `timeoutMs` (the listing's longer wait for a cold model). */
function embedListing(deps: PublishDeps, text: string, timeoutMs: number, now: () => number): Promise<Embedding> {
  return embedTexts(deps.inference, [text], { role: 'document', now, log: deps.log, timeoutMs });
}

/**
 * Publish (or republish) a listing; the claims snap with minting allowed,
 * certificates never mint, `SNAP_CONCURRENCY` at a time. A pseudonym holds at most `MAX_WORK_PROFILES`
 * listings: a new profile beyond them is refused before anything is snapped,
 * and again by the record's write when two arrive at once. A store or index
 * failure throws a `WorkCallsError` carrying the calls already made.
 */
export async function publishListing(deps: PublishDeps, draft: ListingDraft, client: ClientEmbeddings = {}): Promise<PublishOutcome> {
  const refused = checkDraft(draft);
  if (refused) return { ok: false, error: 'draft_refused', reason: refused, calls: [] };
  return withCalls((calls) => publishWith(deps, draft, client, calls));
}

async function publishWith(deps: PublishDeps, draft: ListingDraft, client: ClientEmbeddings, calls: WorkCall[]): Promise<PublishOutcome> {
  const now = deps.now ?? Date.now;
  const held = await deps.listings.profilesOf(draft.pseudonym);
  if (!held.includes(draft.profileId) && held.length >= MAX_WORK_PROFILES) return { ok: false, error: 'profile_limit', limit: MAX_WORK_PROFILES, calls };
  const tokens = new Set<string>();
  const english: string[] = [];
  const claims: [TokenKind, string[]][] = [
    ['pos', draft.titles],
    ['skill', draft.skills],
    ['cert', draft.certificates],
  ];
  const inputs = claims.flatMap(([kind, raws]) => raws.map((raw) => claimSnapInput(kind, raw, draft, client.claims?.get(claimKey(kind, raw)))));
  const started = now();
  const pinned = await deps.inference.model('work-embed');
  const canEmbed = planeEmbeds(pinned);
  // The plane's own embeddings start together, before any snap, each one call however many claims: the claims' query
  // vectors (those the phone did not send), and, under a client-only pin, whose listing text leaves out the snaps'
  // English names, the listing text's vector. A cold model is then waited for once, not by every claim in turn.
  // Each string as the snap reads it; one the snap would end on before embedding (empty) is left out, so it cannot sink the call.
  const snapText = (raw: string) => raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  const unembedded = canEmbed ? inputs.flatMap((input, i) => (input.vectors?.query || !snapText(input.raw) ? [] : [i])) : [];
  const batched = unembedded.length
    ? embedTexts(deps.inference, unembedded.map((i) => snapText(inputs[i]!.raw)), { role: 'query', now, log: deps.log, timeoutMs: LISTING_EMBED_TIMEOUT_MS })
    : null;
  let early = !client.listing && canEmbed && CLIENT_EMBED_MODELS.has(pinned) ? embedListing(deps, listingText(draft, []), LISTING_EMBED_TIMEOUT_MS, now) : null;
  try {
    return await publishRest();
  } catch (err) {
    // The listing's call, already made, is metered with the rest on every way out (an embedding call never throws).
    if (early) calls.push((await early).call);
    throw err;
  }

  async function publishRest(): Promise<PublishOutcome> {
    if (batched) {
      const embedding = await batched;
      calls.push(embedding.call);
      // A failed call leaves each claim to embed itself, as before.
      if (embedding.ok) for (const [j, i] of unembedded.entries()) inputs[i] = { ...inputs[i]!, planeQuery: { values: embedding.vectors[j]!, model: embedding.call.model } };
    }
    const { results, unsnapped } = await snapClaims(deps, inputs, calls, started);
    for (const s of results) {
      if (s?.token) {
        tokens.add(s.token);
        if (s.labelEn) english.push(s.labelEn);
      }
    }
    // The occupations' ISCO-08 unit groups (`isco:7126`): a plan that needs a close occupation matches the group (decision 0069).
    const occupations = [...tokens].filter((t) => t.startsWith('pos:'));
    if (occupations.length) {
      for (const row of (await deps.registry.store.tokens(occupations)).values()) if (row.iscoCode && /^\d{4}$/.test(row.iscoCode)) tokens.add(`isco:${row.iscoCode}`);
    }
    for (const code of draft.languages) tokens.add(`lang:${code}`);
    const list = [...tokens].sort();

    // The listing's vector: the client's, for its own listing text, when it sent one; else the plane embeds it. Under a
    // client-only pin (v2) the plane's stand-in embeds the text the phone would, without the English names (workspace
    // decision 0084), so a Cofferdam Cloud listing compares with a Local one like with like; a model the plane runs
    // embeds the claims and the registry's English names for them, as under v1.
    // A first call that failed (a cold model's timeout) is asked once more, now that the snaps have warmed it, while the
    // publish has time left (`LISTING_EMBED_DEADLINE_MS`).
    let values: number[];
    let embedModel: string;
    if (client.listing) {
      values = client.listing;
      embedModel = pinned;
    } else {
      const text = CLIENT_EMBED_MODELS.has(pinned) ? listingText(draft, []) : listingText(draft, english);
      // After the snaps, a first ask waits no later than the deadline, so a pin the plane runs answers in time too.
      const first = early ?? embedListing(deps, text, Math.max(LISTING_RETRY_MIN_MS, Math.min(LISTING_EMBED_TIMEOUT_MS, LISTING_EMBED_DEADLINE_MS - (now() - started))), now);
      early = null;
      let embedding = await first;
      calls.push(embedding.call);
      const left = LISTING_EMBED_DEADLINE_MS - (now() - started);
      if (!embedding.ok && canEmbed && left >= LISTING_RETRY_MIN_MS) {
        embedding = await embedTexts(deps.inference, [text], { role: 'document', now, log: deps.log, timeoutMs: Math.min(left, LISTING_RETRY_MAX_MS) });
        calls.push(embedding.call);
      }
      if (!embedding.ok) return { ok: false, error: 'embedding_failed', calls };
      values = embedding.vectors[0]!;
      embedModel = embedding.call.model;
    }

    const listingId = await listingIdOf(draft.pseudonym, draft.profileId);
    const namespace = namespaceOf(draft.region, draft.scope, deps.namespacePrefix);
    const at = now();
    const before = (await deps.listings.get([listingId])).get(listingId);
    // The record first, under the limit; then the vector. A refused or failed
    // write leaves no vector without its record, and a failed index write
    // leaves a record recall cannot reach until the phone retries.
    const stored = await deps.listings.put(
      {
        listingId,
        pseudonym: draft.pseudonym,
        profileId: draft.profileId,
        region: draft.region,
        scope: draft.scope,
        namespace,
        tier: draft.tier,
        tokens: list,
        embedModel,
        publishedAt: before?.publishedAt ?? at,
        updatedAt: at,
      },
      MAX_WORK_PROFILES,
    );
    if (!stored) return { ok: false, error: 'profile_limit', limit: MAX_WORK_PROFILES, calls };
    if (before && before.namespace !== namespace) await deps.index.deleteByIds([listingId]);
    await deps.index.upsert([
      {
        id: listingId,
        values,
        namespace,
        metadata: {
          v: LISTING_METADATA_VERSION,
          region: draft.region,
          scope: draft.scope,
          tier: draft.tier,
          bloom: bloomOf(list),
          model: embedModel,
          // The record's last publish, so a later metadata rewrite can tell this vector from an older one (`refreshPersonhood`).
          at,
          // The proximity cells (`cell6`, `cell5`, `cell4`, indexed on `jobs-listings-v2`; a search filters by `cell4`) and the
          // radius recall measures a job's distance against (decision 0067, rule 8, as amended).
          ...(draft.scope === 'onsite' && draft.cells
            ? {
                cell6: draft.cells.r6,
                cell5: draft.cells.r5,
                cell4: h3ParentAt(draft.cells.r5, 4),
                radius: draft.radiusKm ?? DEFAULT_WORKER_RADIUS_KM,
              }
            : {}),
        },
      },
    ]);
    const radius = draft.scope === 'onsite' && draft.cells ? (draft.radiusKm ?? DEFAULT_WORKER_RADIUS_KM) : undefined;
    return { ok: true, listingId, namespace, tokens: list, unsnapped, ...(radius !== undefined ? { radius } : {}), calls };
  }
}

/**
 * The personhood refresh (P3, the tier refresh on bind): every listing the
 * pseudonym holds takes `tier`, the record first and then its vector's
 * metadata. The record is what a Verified-only search decides on
 * (`recall.ts`), so a lowered personhood takes effect with the first write,
 * and a raised one reaches Verified searches once the vector's metadata
 * follows. Every vector whose metadata differs is rewritten, not only those
 * whose record changed now, so a refresh after a failed vector write mends it.
 *
 * Vectorize applies an upsert later than it answers, so a vector read back can
 * be an older publish's, or not there yet. A vector is rewritten only when its
 * `at` is the record's last publish (`updatedAt`), so a refresh never writes an
 * older publish's values, namespace or cells back over a newer one; a vector
 * without `at` (a publish by a plane before it) only once its record's last
 * publish is `VECTOR_SETTLE_MS` old. Any other is `pending`, and the phone asks
 * again a little later (it also asks after any publish it began before its
 * bind landed, whose own read of the binding may have been the old one).
 *
 * A publish or an unpublish can still land between the read and the upsert.
 * So the records are read again after it: a listing taken down meanwhile has
 * the vector the refresh wrote deleted, and one published again meanwhile is
 * answered as pending, for the phone to publish again if the refresh's upsert
 * landed last. Answers how many listings the pseudonym holds, how many vectors
 * were rewritten and how many are pending.
 */
export async function refreshPersonhood(
  deps: Pick<PublishDeps, 'index' | 'listings'>,
  pseudonym: string,
  tier: 0 | 1 | 2,
  now: number,
): Promise<{ listings: number; vectors: number; pending: number }> {
  const ids = await deps.listings.setPersonhood(pseudonym, tier);
  if (!ids.length) return { listings: 0, vectors: 0, pending: 0 };
  if (!deps.index.getByIds) return { listings: ids.length, vectors: 0, pending: ids.length };
  const [records, stored] = await Promise.all([deps.listings.get(ids), deps.index.getByIds(ids)]);
  // A record gone (an unpublish meanwhile) passes never, so no deleted listing comes back.
  const current = stored.flatMap((v) => {
    const record = records.get(v.id);
    if (!record) return [];
    const fresh = v.metadata.at === undefined ? now - record.updatedAt >= VECTOR_SETTLE_MS : v.metadata.at === record.updatedAt;
    return fresh ? [{ vector: v, record }] : [];
  });
  const stale = current.filter(({ vector }) => vector.metadata.tier !== tier);
  if (!stale.length) return { listings: ids.length, vectors: 0, pending: ids.length - current.length };
  // The namespace is the record's: the index's answer may leave it out, and a vector upserted without it would leave every search.
  await deps.index.upsert(stale.map(({ vector, record }) => ({ ...vector, namespace: record.namespace, metadata: { ...vector.metadata, tier } })));
  // A publish or an unpublish that landed meanwhile: the vector of a listing gone goes, a listing published again is pending.
  const after = await deps.listings.get(stale.map(({ vector }) => vector.id));
  const gone = stale.filter(({ vector }) => !after.has(vector.id)).map(({ vector }) => vector.id);
  if (gone.length) await deps.index.deleteByIds(gone);
  const moved = stale.filter(({ vector, record }) => {
    const again = after.get(vector.id);
    return again !== undefined && again.updatedAt !== record.updatedAt;
  }).length;
  return { listings: ids.length, vectors: stale.length - gone.length - moved, pending: ids.length - current.length + moved };
}

/** Looking for work off: the vector and the record go. */

export async function unpublishListing(deps: Pick<PublishDeps, 'index' | 'listings'>, pseudonym: string, profileId: string): Promise<string> {
  const listingId = await listingIdOf(pseudonym, profileId);
  await deps.index.deleteByIds([listingId]);
  await deps.listings.delete(listingId);
  return listingId;
}

/**
 * Sets (or clears, with null) the worker's sealed push address on every listing of a pseudonym (workspace decision
 * 0131). Answers how many listings it is on now.
 */
export async function setListingPush(db: D1Database, pseudonym: string, push: string | null): Promise<number> {
  const { meta } = await db.prepare('UPDATE listings SET push = ? WHERE pseudonym = ?').bind(push, pseudonym).run();
  return meta.changes ?? 0;
}
