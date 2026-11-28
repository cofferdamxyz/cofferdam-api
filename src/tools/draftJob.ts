// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `draft_job`: the plane's reading of a job from the hirer's words and a
 * coarse area (workspace build plan B3; decision 0085 phase 1; the job card's
 * contract, `docs/architecture/job-card.md`). It runs the same plan as
 * `POST /v1/jobs/intent` (`services/work/hire.ts` `planHire`: the tripwire,
 * Clef's safety and scope checks, the intent's fields, the needed registry
 * tokens, Instant or Curated) without the phone's vector, which an agent has
 * not got (under the v2 pin the plane's stand-in embeds the sentence,
 * decision 0084), and without recall: no worker is counted or matched here.
 *
 * Nothing is kept: no intent record, no draft, no log of the words. The
 * answer is the job card's document (`card: 'job_draft'`, v1) with the count
 * left for after sign-in, and `next` not open: funding happens in the app,
 * and the sealed-draft link of the job card's contract is not built
 * (TODO(0085): `next.kind: 'fund_by_link'` once the link format is ruled).
 *
 * The input has no address field. The description tells the agent to leave
 * the street address out, and the tool refuses words that look like one
 * (`identifiers.ts` `streetAddress`), beside the tripwire's own refusals
 * (emails, links, handles, ID numbers, long numbers).
 */

import { MIN_BUDGET_USD, planHire, type HirePlan, type HirerRequest } from '../services/work/hire.js';
import { WorkCallsError, type WorkCall } from '../services/work/fields.js';
import { REGION } from '../services/work/listings.js';
import { ISO_DAY } from '../services/work/start.js';
import { parseTau } from '../services/work/registry.js';
import { streetAddress } from './identifiers.js';
import type { JsonSchema } from './schema.js';
import type { ToolContext, ToolDef, ToolOutcome } from './types.js';

/** The app's ceiling on a job's pay (the job card's `settings.maximum`). */
export const MAX_AMOUNT_USD = 1_000_000;
/** Curated's default shortlist (decision 0064). */
export const CURATED_SHORTLIST = 5;
export const AREA_LABEL_MAX = 60;
export const DESCRIPTION_MAX = 1_000;

export type JobMode = 'instant' | 'curated';
export type Gap = 'amount' | 'below_minimum' | 'above_maximum' | 'instant_unavailable' | 'start';

export interface DraftJobInput {
  description: string;
  area: { region: string; label?: string };
  language?: 'en' | 'pt' | 'es';
  today?: string;
  settings?: { amount?: number; mode?: JobMode };
}

/** The job card's document (`docs/architecture/job-card.md`, The document) as the tool answers it. */
export interface JobDraftCard {
  card: 'job_draft';
  v: 1;
  job: { text: string; shortened: false };
  read: {
    task: string | null;
    when: string | null;
    budgetUsd: number | null;
    credential: string | null;
    language: string | null;
    needs: { token: string; label: string; p: number }[];
    scope: 'on_site' | 'remote';
    missing: ('budget' | 'when')[];
  };
  place: { kind: 'coarse_area' | 'remote'; region: string; label: string | null };
  /** No worker is counted here: anonymously never (0085 phase 1), and signed in by the matching tools later. */
  count: { state: 'after_sign_in' | 'not_counted' };
  settings: {
    amount: number | null;
    currency: 'USDC';
    minimum: number;
    maximum: number;
    mode: JobMode;
    instantAllowed: boolean;
    shortlist: number;
    /** The start the words name, read against `today`; the time zone is the area's, which the agent knows and the plane does not. */
    start: { date: string | null; time: string | null; said: string | null } | null;
    fee: null;
  };
  gaps: Gap[];
  next: { kind: 'not_open'; link: null; expiresAt: null };
  privacy: { gated: 0 };
}

const INPUT: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['description', 'area'],
  properties: {
    description: {
      type: 'string',
      minLength: 1,
      maxLength: DESCRIPTION_MAX,
      description:
        'The job in the hirer’s own words: the work, when, the pay in US dollars, any licence or language the worker needs. Leave out the street address, names, phone numbers, emails, links and ID numbers.',
    },
    area: {
      type: 'object',
      additionalProperties: false,
      required: ['region'],
      description: 'Where the job is, coarsely: never a street address or coordinates.',
      properties: {
        region: {
          type: 'string',
          pattern: REGION.source,
          description: 'The country or state code in lower case: "us", "us-tx", "br-sp", "mx".',
        },
        label: {
          type: 'string',
          maxLength: AREA_LABEL_MAX,
          description: 'The area in words as the hirer said it, a city or a neighbourhood ("Austin 78704", "Pinheiros"); never a street address.',
        },
      },
    },
    language: { enum: ['en', 'pt', 'es'], description: 'The description’s language (English when absent).' },
    today: { type: 'string', pattern: ISO_DAY.source, description: 'Today’s date where the job is, YYYY-MM-DD, so "tomorrow" can be read.' },
    settings: {
      type: 'object',
      additionalProperties: false,
      description: 'What the hirer already set on an earlier draft of the same job, kept on a refinement.',
      properties: {
        amount: { type: 'integer', minimum: 1, maximum: MAX_AMOUNT_USD, description: 'The pay in whole US dollars (USDC).' },
        mode: { enum: ['instant', 'curated'], description: 'Instant (the first good match) or Curated (the hirer picks from a shortlist).' },
      },
    },
  },
};

const nullable = (type: 'string' | 'integer'): JsonSchema => ({ type: [type, 'null'] });

export const JOB_DRAFT_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['card', 'v', 'job', 'read', 'place', 'count', 'settings', 'gaps', 'next', 'privacy'],
  properties: {
    card: { const: 'job_draft' },
    v: { const: 1 },
    job: { type: 'object', additionalProperties: false, required: ['text', 'shortened'], properties: { text: { type: 'string' }, shortened: { const: false } } },
    read: {
      type: 'object',
      additionalProperties: false,
      required: ['task', 'when', 'budgetUsd', 'credential', 'language', 'needs', 'scope', 'missing'],
      properties: {
        task: nullable('string'),
        when: nullable('string'),
        budgetUsd: nullable('integer'),
        credential: nullable('string'),
        language: nullable('string'),
        needs: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['token', 'label', 'p'],
            properties: { token: { type: 'string' }, label: { type: 'string' }, p: { type: 'number', minimum: 0, maximum: 1 } },
          },
        },
        scope: { enum: ['on_site', 'remote'] },
        missing: { type: 'array', items: { enum: ['budget', 'when'] } },
      },
    },
    place: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'region', 'label'],
      properties: { kind: { enum: ['coarse_area', 'remote'] }, region: { type: 'string' }, label: nullable('string') },
    },
    count: { type: 'object', additionalProperties: false, required: ['state'], properties: { state: { enum: ['after_sign_in', 'not_counted'] } } },
    settings: {
      type: 'object',
      additionalProperties: false,
      required: ['amount', 'currency', 'minimum', 'maximum', 'mode', 'instantAllowed', 'shortlist', 'start', 'fee'],
      properties: {
        amount: nullable('integer'),
        currency: { const: 'USDC' },
        minimum: { type: 'integer' },
        maximum: { type: 'integer' },
        mode: { enum: ['instant', 'curated'] },
        instantAllowed: { type: 'boolean' },
        shortlist: { type: 'integer', minimum: 1 },
        start: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['date', 'time', 'said'],
          properties: { date: nullable('string'), time: nullable('string'), said: nullable('string') },
        },
        fee: { type: 'null' },
      },
    },
    gaps: { type: 'array', items: { enum: ['amount', 'below_minimum', 'above_maximum', 'instant_unavailable', 'start'] } },
    next: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'link', 'expiresAt'],
      properties: { kind: { const: 'not_open' }, link: { type: 'null' }, expiresAt: { type: 'null' } },
    },
    privacy: { type: 'object', additionalProperties: false, required: ['gated'], properties: { gated: { const: 0 } } },
  },
};

/** The funding gaps in the card's order (the job card's `gaps`; `start_passed` needs the area's zone, which the plane has not got). */
export function gapsOf(s: Pick<JobDraftCard['settings'], 'amount' | 'mode' | 'instantAllowed' | 'start'>): Gap[] {
  const gaps: Gap[] = [];
  if (s.amount == null) gaps.push('amount');
  else if (s.amount < MIN_BUDGET_USD) gaps.push('below_minimum');
  else if (s.amount > MAX_AMOUNT_USD) gaps.push('above_maximum');
  if (s.mode === 'instant' && !s.instantAllowed) gaps.push('instant_unavailable');
  if (!s.start || (s.start.date == null && s.start.time == null)) gaps.push('start');
  return gaps;
}

/** The card from the plan, the input's settings first (a refinement keeps what the hirer set). */
export function jobDraftCard(input: DraftJobInput, text: string, plan: HirePlan, signedIn: boolean): JobDraftCard {
  const amount = input.settings?.amount ?? plan.fields.budgetUsd;
  // Curated is the default (decision 0065 (4); the job card's inconsistency 1): Instant only when the hirer chose it.
  const mode: JobMode = input.settings?.mode ?? 'curated';
  const start = plan.start ? { date: plan.start.date, time: plan.start.time, said: plan.fields.when } : null;
  const settings = {
    amount,
    currency: 'USDC' as const,
    minimum: MIN_BUDGET_USD,
    maximum: MAX_AMOUNT_USD,
    mode,
    instantAllowed: plan.instantAllowed,
    shortlist: mode === 'instant' ? 1 : CURATED_SHORTLIST,
    start,
    fee: null,
  };
  return {
    card: 'job_draft',
    v: 1,
    job: { text, shortened: false },
    read: {
      task: plan.fields.task,
      when: plan.fields.when,
      budgetUsd: plan.fields.budgetUsd,
      credential: plan.fields.credential,
      language: plan.fields.language,
      needs: plan.needs.map((n) => ({ token: n.token, label: n.label, p: n.p })),
      scope: plan.scope === 'remote' ? 'remote' : 'on_site',
      missing: [...plan.missing],
    },
    place: { kind: plan.scope === 'remote' ? 'remote' : 'coarse_area', region: input.area.region, label: input.area.label?.trim() || null },
    count: { state: signedIn ? 'not_counted' : 'after_sign_in' },
    settings,
    gaps: gapsOf(settings),
    next: { kind: 'not_open', link: null, expiresAt: null },
    privacy: { gated: 0 },
  };
}

/** The card's text form, one line per section, for hosts that draw no cards. */
export function jobDraftText(card: JobDraftCard): string {
  const r = card.read;
  const s = card.settings;
  const lines = [`Job: ${r.task ?? card.job.text}`];
  lines.push(card.place.kind === 'remote' ? 'Remote' : `Around ${card.place.label ?? card.place.region}`);
  if (r.needs.length) lines.push(`Looks for: ${r.needs.map((n) => n.label).join(', ')}`);
  if (r.credential) lines.push(`Must hold: ${r.credential}`);
  if (r.language) lines.push(`Must speak: ${r.language}`);
  lines.push(s.amount != null ? `Pay: ${s.amount} USDC${s.amount < s.minimum ? ` (under the ${s.minimum} USDC minimum)` : ''}` : 'Pay: not set');
  lines.push(`Start: ${s.start?.said ?? 'not set'}`);
  lines.push(`How the worker is chosen: ${s.mode === 'instant' ? 'Instant, the first good match' : `Curated, from a shortlist of ${s.shortlist}`}${s.instantAllowed ? '' : ' (Instant is not open for this job)'}`);
  lines.push(card.count.state === 'after_sign_in' ? 'Sign in at id.cofferdam.xyz to see how many workers could take it.' : 'Workers are not counted yet.');
  lines.push('The hirer funds the job in the Cofferdam app; nothing is posted or paid from here.');
  return lines.join('\n');
}

const TEXT_REFUSED =
  'The description carries something that must stay out: an email, a link, a handle, a name with a personal detail, an ID or a long number. Describe the work, when and the pay only.';

const fail = (error: 'unavailable', calls: readonly WorkCall[]): ToolOutcome<JobDraftCard> => ({
  ok: false,
  error,
  message: 'Cofferdam could not read the job just now; try again shortly.',
  calls,
});

async function run(ctx: ToolContext, input: DraftJobInput): Promise<ToolOutcome<JobDraftCard>> {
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
  return { ok: true, value: card, text: jobDraftText(card), calls };
}

export const draftJob: ToolDef<DraftJobInput, JobDraftCard> = {
  name: 'draft_job',
  title: 'Draft a job',
  description:
    'Reads a job from the hirer’s words and a coarse area into a job draft: the work, the skills and licence it needs, the pay, the start, and whether it can be Instant. Give the area as a region code and, if the hirer named one, a city or neighbourhood; leave the street address out, with names, contacts and ID numbers. It never posts the job, never contacts or counts workers, never keeps the words, and never funds anything: the hirer funds the job in the Cofferdam app.',
  mark: 'draft',
  budget: 'model',
  card: 'job_draft',
  audience: 'anonymous',
  inputSchema: INPUT,
  outputSchema: JOB_DRAFT_SCHEMA,
  run,
};
