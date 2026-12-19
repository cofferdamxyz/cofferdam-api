// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { CLOCK, draftJob, gapsOf, type DraftJobInput, type JobDraftCard } from '@cofferdam/tools/catalogue/draftJob';
import { ISO_DAY, REGION } from '@cofferdam/tools/constants';
import { violation } from '@cofferdam/tools/schema';

import type { HirePlan } from './hire.js';
import type { Env } from '../../env.js';
import { call } from '../../tools/gateway.js';
import type { ToolSession } from '../../tools/sessions.js';
import type { ToolDeps } from '../../tools/types.js';

/** Bound by the authenticated host, never added to the model's list of tools. */
export function meteredHiringDraft(env: Env, deps: ToolDeps, session: ToolSession) {
  return async (input: DraftJobInput, observeHiringPlan?: (plan: HirePlan) => void): Promise<JobDraftCard | null> => {
    if (session.via !== 'chat' || !session.owner || session.background || session.grant.kind !== 'person') return null;
    const result = await call(env, { ...deps, observeHiringPlan }, session, 'draft_job', input);
    if (result.status !== 'ok' || violation(draftJob.outputSchema, result.structuredContent)) return null;
    return result.structuredContent as unknown as JobDraftCard;
  };
}

const prompts = {
  ask_scope: 'What work needs doing?',
  ask_start: 'What time should the work start?',
  change_start: 'What later start works, at least 15 minutes from now?',
  change_mode: 'Would you like to use Curated instead?',
  change_amount: 'What pay would you like within the limits on the draft?',
  sign_in: 'Would you like to sign in to check for workers?',
  research: 'Would you like to check for workers and estimated pay?',
  ask_continue: 'No workers matched this search. Would you like to continue?',
  retry_search: 'The search was unavailable. Would you like to retry?',
  ask_budget: 'What budget do you have in mind?',
  review_estimate: 'Would you like to review the non-binding estimate?',
  review_draft: 'Would you like to review the draft?',
};

export function isHiringQuestion(text: string): boolean {
  return Object.values(prompts).some(prompt => prompt === text.trim().split('\n').at(-1));
}

type Evidence = { matches: 'some'; estimate?: 'grounded' | 'unavailable' } | { matches: 'none' | 'unavailable' };
// Project only known states into the planner, even if a provider returns
// extra fields or an unknown status. Never interpret a failed read as zero.
function checkedEvidence(value: Evidence): Evidence | null {
  if (value?.matches === 'none' || value?.matches === 'unavailable') return { matches: value.matches };
  if (value?.matches !== 'some') return null;
  if (value.estimate === undefined) return { matches: 'some' };
  if (value.estimate !== 'grounded' && value.estimate !== 'unavailable') return null;
  return { matches: 'some', estimate: value.estimate };
}

type RequestScope = { readonly fingerprint: string };
type Snapshot = { fingerprint: string; value: Evidence };

// Inject the two public exports together until the plane can pin B1.
export interface HiringPlanner {
  hiringDraftFingerprint(card: JobDraftCard): string;
  nextHiringStepForDraft(this: void, card: JobDraftCard, evidence?: Snapshot): keyof typeof prompts;
}

type Host = 'typed' | 'live';
type Turn = { card: JobDraftCard; question: string };
export interface HiringReader {
  take(host: Host): Turn | null;
}

/**
 * One instance per authenticated conversation and host. Only the plane holding the
 * writer can revise or research. Give transports the reader alone. Never key a
 * shared cache by account, bot, or fingerprint. No draft is persisted.
 */
export function hiringSession(host: Host, planner: HiringPlanner) {
  let current: JobDraftCard | undefined;
  let evidence: Snapshot | undefined;
  let revision = 0;
  let pending = false;

  const reader: HiringReader = {
    take(source) {
      if (source !== host || !current || !pending) return null;
      pending = false;
      const step = planner.nextHiringStepForDraft(current, evidence);
      return { card: structuredClone(current), question: prompts[step] };
    },
  };

  return {
    reader,
    // The host supplies the complete revised words, selected area and its wall
    // clock. The callback wraps the metered draft_job runner, never a model card.
    async revise(
      description: string,
      context: { region: string; today: string; now: string } | null,
      draft: (input: DraftJobInput) => Promise<JobDraftCard | null>,
    ) {
      const ticket = ++revision;
      current = undefined;
      evidence = undefined;
      pending = false;
      if (!context) return false;
      const { region, today, now } = context;
      if (typeof region !== 'string' || typeof today !== 'string' || typeof now !== 'string') return false;
      if (!REGION.test(region) || !ISO_DAY.test(today) || !CLOCK.test(now)) return false;
      const date = new Date(today);
      if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(today)) return false;
      const input = { description, area: { region }, today, now };
      if (violation(draftJob.inputSchema, input)) return false;
      const result = await draft(input);
      if (ticket !== revision || !result || violation(draftJob.outputSchema, result) || result.place.region !== region) return false;
      const card = structuredClone(result);
      // The time reader may leave relative immediacy without a clock time.
      if (/^right now[.!]?$/i.test(card.read.when?.trim() ?? '')) {
        card.settings.start = { date: today, time: now, said: card.read.when };
      }
      card.gaps = gapsOf(card.settings, { today, now }, card.gaps.includes('instant_later_day'));
      current = card;
      pending = true;
      return true;
    },
    // Only a conversation-bound, authenticated service can answer this call.
    // A private ticket also rejects late results after A -> B -> A or a retry.
    async research(lookup: (card: JobDraftCard, scope: RequestScope) => Promise<{ scope: RequestScope; value: Evidence }>) {
      if (!current || planner.nextHiringStepForDraft(current) !== 'research') return false;
      const ticket = ++revision;
      const fingerprint = planner.hiringDraftFingerprint(current);
      pending = false;
      evidence = undefined;
      const scope = Object.freeze({ fingerprint });
      let result: { scope: RequestScope; value: Evidence };
      try {
        result = await lookup(structuredClone(current), scope);
      } catch {
        result = { scope, value: { matches: 'unavailable' } };
      }
      if (ticket !== revision) return false;
      const value = result?.scope === scope ? checkedEvidence(result.value) : null;
      if (!value) {
        pending = true; // No evidence for this draft. Never report a zero count.
        return false;
      }
      evidence = { fingerprint, value };
      pending = true;
      return true;
    },
  };
}
