// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `draft_job`'s runner (spec: `@cofferdam/tools` `catalogue/draftJob.ts`; workspace decision 0134 rule 3): the
 * plane's reading of a job from the hirer's words and a
 * coarse area (workspace build plan B3; decision 0085 phase 1; the job card's
 * contract, `docs/architecture/job-card.md`). It runs the same plan as
 * `POST /v1/jobs/intent` (`services/work/hire.ts` `planHire`: the tripwire,
 * Clef's safety and scope checks, the intent's fields, the needed registry
 * tokens, Instant or Curated) without the phone's vector, which an agent has
 * not got (under the v2 pin the plane's stand-in embeds the sentence,
 * decision 0084), and without recall: no worker is counted or matched here.
 *
 * Nothing is kept: no intent record, no draft, no log of the words. The
 * answer is the job card's document (`card: 'job_draft'`, v1 for a pay in USDC, v2 for one in BRS) with the count
 * left for after sign-in, and `next` not open: funding happens in the app,
 * and the sealed-draft link of the job card's contract is not built
 * (TODO(0085): `next.kind: 'fund_by_link'` once the link format is ruled).
 *
 * The input has no address field. The description tells the agent to leave
 * the street address out, and the tool refuses words that look like one
 * (`@cofferdam/tools` `streetAddress`), beside the tripwire's own refusals
 * (emails, links, handles, ID numbers, long numbers).
 *
 * The time follows the app's Instant rule (2026-12-14): Instant is today only,
 * so an Instant start on another day than `today` reads Curated with the gap
 * `instant_later_day`, and with `now` (the area's wall clock) a start under 15
 * minutes ahead is `start_soon` and one already past `start_passed`.
 */

import {
  CURATED_SHORTLIST,
  draftVersionOf,
  gapsOf,
  jobDraftText,
  MAX_AMOUNT_USD,
  timeGapsOf,
  type DraftJobInput,
  type JobDraftCard,
  type JobMode,
  type LocalNow,
} from '@cofferdam/tools/catalogue/draftJob';
import { coinOfRegion, MIN_PAY, type JobCoin } from '@cofferdam/tools/constants';
import { streetAddress } from '@cofferdam/tools/identifiers';

import { WorkCallsError, type WorkCall } from '../../services/work/fields.js';
import { planHire, type HirePlan, type HirerRequest } from '../../services/work/hire.js';
import { parseTau } from '../../services/work/registry.js';
import type { ToolOutcome, ToolRunner } from '../types.js';

/** The card from the plan, the input's settings first (a refinement keeps what the hirer set). */
export function jobDraftCard(input: DraftJobInput, text: string, plan: HirePlan, signedIn: boolean): JobDraftCard {
  // The coin the words name, else the area's (workspace decision 0046, 2026-12-24): BRS in Brazil, USDC elsewhere. What
  // the hirer set comes first, an amount set with no coin taking the one the words name, else USDC, and a pay read in one
  // coin never fills another's.
  const set = input.settings;
  const readIn: JobCoin = plan.budget.currency ?? coinOfRegion(input.area.region);
  const currency: JobCoin = set?.currency ?? (set?.amount != null ? (plan.budget.currency ?? 'USDC') : readIn);
  const amount = set?.amount ?? (currency === readIn ? plan.budget.amount : null);
  // Curated is the default (decision 0065 (4); the job card's inconsistency 1): Instant only when the hirer chose it.
  const chosen: JobMode = input.settings?.mode ?? 'curated';
  const start = plan.start ? { date: plan.start.date, time: plan.start.time, said: plan.fields.when } : null;
  const local: LocalNow = { today: input.today, now: input.now };
  // Instant is today only: a start on another day reads Curated, and the gap says why (the app's `withDayRule`).
  const laterDay = timeGapsOf({ mode: chosen, start }, local).includes('instant_later_day');
  const mode: JobMode = laterDay ? 'curated' : chosen;
  const settings = {
    amount,
    currency,
    minimum: MIN_PAY[currency],
    maximum: MAX_AMOUNT_USD,
    mode,
    instantAllowed: plan.instantAllowed,
    shortlist: mode === 'instant' ? 1 : CURATED_SHORTLIST,
    start,
    fee: null,
  };
  return {
    card: 'job_draft',
    v: draftVersionOf(currency),
    job: { text, shortened: false },
    read: {
      task: plan.fields.task,
      when: plan.fields.when,
      budgetUsd: readIn === 'USDC' ? plan.budget.amount : null,
      credential: plan.fields.credential,
      language: plan.fields.language,
      needs: plan.needs.map((n) => ({ token: n.token, label: n.label, p: n.p })),
      scope: plan.scope === 'remote' ? 'remote' : 'on_site',
      missing: [...(plan.budget.amount == null ? (['budget'] as const) : []), ...plan.missing.filter((m) => m !== 'budget')],
    },
    place: { kind: plan.scope === 'remote' ? 'remote' : 'coarse_area', region: input.area.region, label: input.area.label?.trim() || null },
    count: { state: signedIn ? 'not_counted' : 'after_sign_in' },
    settings,
    gaps: gapsOf(settings, local, laterDay),
    next: { kind: 'not_open', link: null, expiresAt: null },
    privacy: { gated: 0 },
  };
}

const TEXT_REFUSED =
  'The description carries something that must stay out: an email, a link, a handle, a name with a personal detail, an ID or a long number. Describe the work, when and the pay only.';

const fail = (error: 'unavailable', calls: readonly WorkCall[]): ToolOutcome<JobDraftCard> => ({
  ok: false,
  error,
  message: 'Cofferdam could not read the job just now; try again shortly.',
  calls,
});

export const runDraftJob: ToolRunner<DraftJobInput, JobDraftCard> = async (ctx, input) => {
  const text = input.description.normalize('NFC').trim();
  if (streetAddress(text) || (input.area.label != null && streetAddress(input.area.label))) {
    return {
      ok: false,
      error: 'street_address',
      message: 'Leave the street address out: give the region code and, in area.label, a city, neighbourhood or postcode.',
    };
  }
  const inference = ctx.deps.inference(ctx.env);
  const stores = ctx.deps.stores(ctx.env);
  if (!inference || !stores.registry || !stores.tokenIndex) return { ok: false, error: 'unavailable', message: 'Job drafting is not available on this deployment.' };
  const now = () => ctx.deps.now();
  const log = (fields: Record<string, unknown>) => ctx.deps.log(fields);
  const registry = { inference, store: stores.registry, index: stores.tokenIndex, tau: parseTau(ctx.env.WORK_TAU_AUTO, ctx.env.WORK_TAU_LOW), now, log };
  const req: HirerRequest = {
    sentence: text,
    lang: input.language ?? 'en',
    regions: [input.area.region],
    ...(input.today ? { today: input.today } : {}),
  };
  let planned;
  try {
    planned = await planHire({ registry, now, log }, req);
  } catch (err) {
    if (!(err instanceof WorkCallsError)) throw err;
    return fail('unavailable', err.calls);
  }
  const calls = planned.calls;
  if (!planned.ok) {
    switch (planned.error) {
      case 'refused':
        return { ok: false, error: 'refused', reason: planned.reason, message: 'Cofferdam does not draft this job.', calls };
      case 'text_refused':
        return { ok: false, error: 'text_refused', reason: planned.reason, message: TEXT_REFUSED, calls };
      case 'bad_request':
        return { ok: false, error: 'bad_request', reason: planned.reason, message: 'The area, language or date is not one Cofferdam reads.', calls };
      case 'intent_failed':
      case 'classification_failed':
      case 'embedding_failed':
        return fail('unavailable', calls);
    }
  }
  const card = jobDraftCard(input, text, planned.plan, ctx.grant.kind !== 'anonymous');
  ctx.deps.observeHiringPlan?.(planned.plan);
  return { ok: true, value: card, text: jobDraftText(card), calls };
};
