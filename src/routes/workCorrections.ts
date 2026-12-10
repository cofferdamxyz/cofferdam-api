// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * POST /v1/work/corrections: a worker's corrections at the end of the CV
 * review (workspace decision 0075 rule 5; decision 0120 rule 6).
 *
 *   POST /v1/work/corrections
 *     { account, region, lang, source, corrections: [{ kind, text, token, proposed }] }
 *     → { ok, recorded, skipped, counted }
 *
 *   Authorization: DPoP csa1:… + DPoP: <proof>   (a fast or slow session, decision 0055)
 *   (or Authorization: Bearer csa1:…, a v1 token, while CSA1_V1_ACCEPTED allows it)
 *
 * The phone sends one request when the worker saves the review: each claim
 * whose token the worker changed from the one the pipeline proposed, or
 * picked where it found none. `text` is the claim as the worker wrote it,
 * `token` the one they chose, `proposed` the pipeline's (null for none), and
 * `region` the coarse region of the profile's listing (`br-sp`, `mx`).
 * `source` is `cv_review` or `chat`. A confirmation is not a correction
 * (`proposed` equal to `token` is refused). A string sent twice (by kind and
 * normalized words) with the same token counts once; with different tokens
 * the worker's words mean two things, and neither counts (`skipped`). A
 * hirer's words never reach this route: it takes only the account's own
 * claims.
 *
 * What is kept (`services/work/layer.ts` `recordCorrection`): per claim, the
 * string, its language, the region, the kind and the token, with a count of
 * distinct workers, and one mark per account and string, an HMAC under
 * `WORK_CORRECTION_KEY` of the account's root (decision 0114, so moving to a
 * new account generation does not count a worker twice) and the string. No
 * account, pseudonym, listing, profile id or document is kept, the marks of
 * one worker's strings are unrelated, their times are the UTC day, and both
 * tables are `WITHOUT ROWID` (kept in hash order, so no rowid records the order
 * of writes), so the strings one request carried cannot be joined again. The body takes no other
 * key, so a phone that sent a profile id or a document would be refused, not
 * stored.
 *
 * Only an account bound to a passport counts (decision 0075 rule 2): the
 * binding is read on the session's chain (`readAccountBound`, as a listing's
 * personhood is), and an unbound account's correction is kept apart
 * (`unbound`), never counted. The Work gate admits only an active High
 * session, so a Partner-tier account never reaches the route.
 *
 * The gate is the Work gate without models (`routes/workGate.ts`: the global
 * brake, the body, the per-IP ceiling, the session and High, the per-account
 * bucket), on keys of its own (`work-fix:`), so saving a review never uses up
 * the parse or the listing. Development's admission without a token is
 * refused (`401 attestation_required`): `WORK_DB` is the live database under
 * `wrangler dev`, and that admission takes any account. Then the stores (`503 work_db_unprovisioned`), the
 * key (`503 correction_key_unprovisioned`), the tokens (`422
 * correction_refused`: each `token` an active registry token of the claim's
 * kind, `proposed` a registry token of that kind), the binding (`503
 * binding_check_unavailable`) and the writes (`503 corrections_unavailable`,
 * also before migration 0004 is applied). Every write is keyed by the mark,
 * so the phone may resend the whole request after a failure.
 *
 * KNOWN GAP: a passport re-bound to a new account (a recovery) is a new root,
 * so that person can count once more on a string they corrected before the
 * re-bind: four re-binds would reach the layer's five workers alone. Each
 * re-bind needs the passport, waits out the registry's delay with the bound
 * account able to veto it, and leaves the old account; a proposal is still a
 * person's to approve. The marks cannot key on the passport (identity rule:
 * nothing is keyed on the nullifier), and only the deprecated Self registry
 * counts re-binds (`rebindCount`, by nullifier), so the plane reads none. The
 * fix, if the founder wants one, is a re-bind epoch the identity registry
 * answers by account.
 *
 * The log line carries how many corrections and whether they counted, never
 * a string, a token or the account.
 */

import { Hono } from 'hono';
import type { Address } from 'viem';

import type { Env } from '../env.js';
import { accountRootOf } from '../services/accountSuccession.js';
import { BLOCK_LANGS, scanText, type BlockLang } from '../services/work/blocks.js';
import { correctionMark, D1LayerStore, type CorrectionSource } from '../services/work/layer.js';
import { DRAFT_LIMITS, REGION } from '../services/work/listings.js';
import { labelNorm, type TokenKind } from '../services/work/registry.js';
import { UNPROVISIONED } from '../services/work/stores.js';
import { createWorkGate, defaultWorkRouteDeps, workLog, type GateKeys, type WorkRouteDeps } from './workGate.js';
import { readAccountBound } from './workListing.js';

/** Saving a review counts on keys of its own: no other Work traffic uses up a correction, nor a correction the parse. */
export const CORRECTION_KEYS: GateKeys = { global: 'work-fix:global', account: 'work-fix:', ip: 'work-fix-ip:' };

/** At most one correction per claim a listing can hold (`DRAFT_LIMITS`). */
export const MAX_CORRECTIONS = DRAFT_LIMITS.titles + DRAFT_LIMITS.skills + DRAFT_LIMITS.certificates;

const KINDS: readonly TokenKind[] = ['pos', 'skill', 'cert'];
const SOURCES: readonly CorrectionSource[] = ['cv_review', 'chat'];
const BODY_KEYS = new Set(['account', 'region', 'lang', 'source', 'corrections']);
const ITEM_KEYS = new Set(['kind', 'text', 'token', 'proposed']);
/** A registry token as the plane writes them (`tokenSlug`): its kind, a colon, then letters, digits and hyphens. */
const TOKEN = /^(pos|skill|cert):[\p{L}\p{N}][\p{L}\p{N}-]{0,199}$/u;

export interface CorrectionRouteDeps extends WorkRouteDeps {
  /** The layer store (default: D1 `WORK_DB`), or null while it is unbound. */
  layerStore?(env: Env): D1LayerStore | null;
  /** `isAccountBound(account)` on the session's chain's identity registry; throws when it cannot be read. */
  accountBound?(env: Env, account: Address, chainId: number): Promise<boolean>;
  /** The account's root (decision 0114; default: `accountRootOf`). */
  rootOf?(env: Env, account: Address): Promise<string>;
}

export interface CorrectionItem {
  /** Its place in the request's list, which a refusal names. */
  index: number;
  kind: TokenKind;
  text: string;
  token: string;
  proposed: string | null;
}

export interface CorrectionsBody {
  region: string;
  lang: BlockLang;
  source: CorrectionSource;
  corrections: CorrectionItem[];
  /** Strings sent with two different tokens: counted for neither. */
  skipped: number;
}

/** Why a body is refused, by name; `index` is the correction's place in the list. */
export type CorrectionsRefusal =
  | { status: 400; reason: 'bad_shape' | 'unknown_key' | 'bad_region' | 'bad_lang' | 'bad_source' | 'too_many' | 'none'; index?: number }
  | { status: 400; reason: 'bad_item' | 'bad_kind' | 'too_long' | 'empty_text' | 'bad_token' | 'not_a_correction'; index: number }
  | { status: 422; reason: 'refused_pattern'; index: number };

/** The body's check, before the per-IP ceiling and the session: shape only, no store. */
export function readCorrections(b: Record<string, unknown>): CorrectionsBody | CorrectionsRefusal {
  for (const k of Object.keys(b)) if (!BODY_KEYS.has(k)) return { status: 400, reason: 'unknown_key' };
  const { region, lang, source, corrections } = b;
  if (typeof region !== 'string' || !REGION.test(region)) return { status: 400, reason: 'bad_region' };
  if (!(BLOCK_LANGS as readonly unknown[]).includes(lang)) return { status: 400, reason: 'bad_lang' };
  if (!(SOURCES as readonly unknown[]).includes(source)) return { status: 400, reason: 'bad_source' };
  if (!Array.isArray(corrections)) return { status: 400, reason: 'bad_shape' };
  if (!corrections.length) return { status: 400, reason: 'none' };
  if (corrections.length > MAX_CORRECTIONS) return { status: 400, reason: 'too_many' };
  const seen = new Map<string, CorrectionItem | 'conflict'>();
  for (const [index, raw] of corrections.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { status: 400, reason: 'bad_item', index };
    const item = raw as Record<string, unknown>;
    if (Object.keys(item).some((k) => !ITEM_KEYS.has(k))) return { status: 400, reason: 'bad_item', index };
    const { kind, text, token, proposed } = item;
    if (!(KINDS as readonly unknown[]).includes(kind)) return { status: 400, reason: 'bad_kind', index };
    if (typeof text !== 'string') return { status: 400, reason: 'bad_item', index };
    if (text.length > DRAFT_LIMITS.chars) return { status: 400, reason: 'too_long', index };
    const norm = labelNorm(text);
    if (!norm) return { status: 400, reason: 'empty_text', index };
    const k = kind as TokenKind;
    const ofKind = (t: unknown) => typeof t === 'string' && TOKEN.test(t) && t.startsWith(`${k}:`);
    if (!ofKind(token) || (proposed !== null && proposed !== undefined && !ofKind(proposed))) return { status: 400, reason: 'bad_token', index };
    if (proposed === token) return { status: 400, reason: 'not_a_correction', index };
    if (scanText(text)) return { status: 422, reason: 'refused_pattern', index };
    const key = `${k}\u0000${norm}`;
    const earlier = seen.get(key);
    const x: CorrectionItem = { index, kind: k, text, token: token as string, proposed: (proposed as string | null | undefined) ?? null };
    // The same words twice: one count when they name one token; two tokens, no count for either.
    if (earlier === undefined) seen.set(key, x);
    else if (earlier !== 'conflict' && earlier.token !== x.token) seen.set(key, 'conflict');
  }
  const items = [...seen.values()].filter((x): x is CorrectionItem => x !== 'conflict');
  const skipped = seen.size - items.length;
  return { region: region.toLowerCase(), lang: lang as BlockLang, source: source as CorrectionSource, corrections: items, skipped };
}

/** The correction key, when it is long enough to key the marks. */
export function correctionKey(raw: string | undefined): string | null {
  return raw && raw.length >= 32 ? raw : null;
}

/** A store failure, as a log reason: the error's name, never a value. */
function failureOf(err: unknown): string {
  return err instanceof Error ? err.name : 'error';
}

export function createWorkCorrectionRoutes(deps: CorrectionRouteDeps = defaultWorkRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();
  const gate = createWorkGate(deps, CORRECTION_KEYS);
  const layerOf = (env: Env) => (deps.layerStore ? deps.layerStore(env) : env.WORK_DB ? new D1LayerStore(env.WORK_DB) : null);
  const boundOf = (env: Env, account: Address, chainId: number) => (deps.accountBound ? deps.accountBound(env, account, chainId) : readAccountBound(env, account, chainId));

  routes.post('/corrections', async (c) => {
    const admitted = await gate.admitWithoutModels<CorrectionsBody>(c, (b) => {
      const read = readCorrections(b);
      if ('corrections' in read) return read;
      workLog({ event: 'work_corrections_refused', reason: read.reason });
      const error = read.status === 422 ? 'correction_refused' : 'bad_request';
      return c.json({ ok: false, error, reason: read.reason, ...(read.index !== undefined ? { index: read.index } : {}) }, read.status);
    });
    if (admitted instanceof Response) return admitted;
    const { account, chainId, input } = admitted;
    if (!admitted.verified) {
      return c.json({ ok: false, error: 'attestation_required', message: 'a correction needs a session, also in development' }, 401);
    }

    const layer = layerOf(c.env);
    if (!layer) return c.json({ ok: false, error: UNPROVISIONED.WORK_DB }, 503);
    const key = correctionKey(c.env.WORK_CORRECTION_KEY);
    if (!key) return c.json({ ok: false, error: 'correction_key_unprovisioned' }, 503);

    // Rule 4: a correction names a token the registry holds, never a new one.
    let rows: Awaited<ReturnType<D1LayerStore['tokenKinds']>>;
    try {
      rows = await layer.tokenKinds(input.corrections.flatMap((x) => (x.proposed ? [x.token, x.proposed] : [x.token])));
    } catch (err) {
      workLog({ event: 'work_corrections_failed', step: 'tokens', reason: failureOf(err) });
      return c.json({ ok: false, error: 'corrections_unavailable' }, 503);
    }
    for (const x of input.corrections) {
      const { index } = x;
      const chosen = rows.get(x.token);
      if (!chosen || chosen.kind !== x.kind || chosen.status !== 'active') {
        workLog({ event: 'work_corrections_refused', reason: 'unknown_token' });
        return c.json({ ok: false, error: 'correction_refused', reason: 'unknown_token', index }, 422);
      }
      const proposed = x.proposed ? rows.get(x.proposed) : null;
      if (x.proposed && (!proposed || proposed.kind !== x.kind)) {
        workLog({ event: 'work_corrections_refused', reason: 'unknown_proposed' });
        return c.json({ ok: false, error: 'correction_refused', reason: 'unknown_proposed', index }, 422);
      }
    }

    let bound: boolean;
    try {
      bound = await boundOf(c.env, account, chainId);
    } catch (err) {
      workLog({ event: 'work_corrections_failed', step: 'binding', reason: failureOf(err) });
      return c.json({ ok: false, error: 'binding_check_unavailable' }, 503);
    }

    const at = deps.now();
    try {
      const root = await (deps.rootOf ?? accountRootOf)(c.env, account);
      for (const x of input.corrections) {
        const mark = await correctionMark(key, root, labelNorm(x.text), input.lang, x.kind);
        await layer.recordCorrection({
          label: x.text,
          lang: input.lang,
          region: input.region,
          kind: x.kind,
          token: x.token,
          proposed: x.proposed,
          tier: bound ? 'bound' : 'unbound',
          source: input.source,
          mark,
          at,
        });
      }
    } catch (err) {
      workLog({ event: 'work_corrections_failed', step: 'record', reason: failureOf(err) });
      return c.json({ ok: false, error: 'corrections_unavailable' }, 503);
    }
    workLog({ event: 'work_corrections', n: input.corrections.length, skipped: input.skipped, counted: bound });
    return c.json({ ok: true, recorded: input.corrections.length, skipped: input.skipped, counted: bound });
  });

  return routes;
}

export const workCorrectionRoutes = createWorkCorrectionRoutes();
