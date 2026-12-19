// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import * as catalogue from '@cofferdam/tools/catalogue/draftJob';
import { findIdentifier, streetAddress } from '@cofferdam/tools/identifiers';
import type { Env } from '../../env.js';
import { chatSession, newRunBudget } from '../../tools/sessions.js';
import type { ToolDeps } from '../../tools/types.js';
import type { HirePlan } from './hire.js';
import { hiringResearchProvider, type HiringResearch } from './hiringResearch.js';
import { hiringAreaObject, type HiringArea } from './hiringArea.js';
import { hiringSession, isHiringQuestion, meteredHiringDraft, type HiringPlanner } from './hiringSession.js';

type Draft = ReturnType<typeof meteredHiringDraft>;
type Research = (card: catalogue.JobDraftCard, plan: HirePlan) => Promise<HiringResearch>;
type Message = { role: 'user' | 'assistant'; text: string };
type Language = NonNullable<catalogue.DraftJobInput['language']>;
type Revision = Awaited<ReturnType<ReturnType<typeof createHiringHost>['revise']>>;

/** Namespace lookup keeps the current package pin usable. Local B1 exposes both functions. */
export function installedHiringPlanner(): HiringPlanner | null {
  const exports = catalogue as unknown as Partial<HiringPlanner>;
  return typeof exports.hiringDraftFingerprint === 'function' && typeof exports.nextHiringStepForDraft === 'function'
    ? { hiringDraftFingerprint: exports.hiringDraftFingerprint, nextHiringStepForDraft: exports.nextHiringStepForDraft }
    : null;
}

/** The phone already supplies bounded, privacy-gated history. Follow only adjacent
 * replies to a hiring question when the router identifies the same job. */
export function typedHiringWords(messages: readonly Message[], job: 'new' | 'same' | undefined): string[] {
  const newest = messages.at(-1);
  if (newest?.role !== 'user') return [];
  const words = [newest.text];
  if (job !== 'same') return words;
  for (let i = messages.length - 2; i > 0; i -= 2) {
    const question = messages[i];
    const answer = messages[i - 1];
    if (question?.role !== 'assistant' || !isHiringQuestion(question.text) || answer?.role !== 'user') break;
    words.unshift(answer.text);
  }
  return words;
}

export function createHiringHost(area: HiringArea, planner: HiringPlanner, draft: Draft, now: () => number, current: () => Promise<boolean>, research?: Research) {
  const session = hiringSession(area.owner.host, planner);
  const clock = new Intl.DateTimeFormat('en-CA', {
    timeZone: area.area.zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  });
  let generation = 0;
  return {
    cancel() { generation++; },
    async revise(words: readonly string[], language: Language = 'en') {
      const ticket = ++generation;
      const description = words.map(word => word.trim()).filter(Boolean).join('\n');
      if (!description || description.length > catalogue.DESCRIPTION_MAX ||
          findIdentifier(description) !== null || streetAddress(description)) return null;
      try {
        if (now() >= area.expiresAt || !await current() || ticket !== generation) return null;
        const parts = Object.fromEntries(clock.formatToParts(now()).map(({ type, value }) => [type, value]));
        const context = {
          region: area.area.region, today: `${parts.year}-${parts.month}-${parts.day}`, now: `${parts.hour}:${parts.minute}`,
        };
        let plan: HirePlan | undefined;
        const ok = await session.revise(description, context, input => draft({ ...input, language }, value => { plan = value; }));
        const valid = async () => now() < area.expiresAt && await current() && ticket === generation;
        if (!ok || !await valid()) return null;
        const currentPlan = plan;
        let evidence: HiringResearch | undefined;
        if (research && currentPlan) {
          // B1 admits the read only once the draft is ready for research.
          await session.research(async (card, scope) => {
            try {
              evidence = await research(card, currentPlan);
            } catch {
              evidence = { matches: 'unavailable' };
            }
            return { scope, value: evidence };
          });
          if (!await valid()) return null;
        }
        const turn = session.reader.take(area.owner.host);
        if (!turn || !evidence) return turn;
        const notes: string[] = [];
        if (evidence.matches !== 'unavailable') {
          if (evidence.matches === 'some') notes.push('Matching listings were found. Availability for this job is unconfirmed.');
          if (turn.card.read.scope === 'on_site') notes.push('The search covered country-wide listings.');
        }
        if (evidence.matches === 'some' && evidence.estimate === 'grounded' && evidence.range) {
          const { lowUsd, highUsd } = evidence.range;
          notes.push(`The non-binding guide suggests USD ${lowUsd} to USD ${highUsd} for the job.`);
        }
        return { ...turn, question: [...notes, turn.question].join('\n') };
      } catch {
        return null;
      }
    },
  };
}

export function issuedHiringHost(env: Env, area: HiringArea, root: string, deps: ToolDeps, now: () => number) {
  const planner = installedHiringPlanner();
  if (!planner || !env.AI_GATEWAY_ID?.trim()) return null;
  const session = chatSession({
    personId: `chat:${crypto.randomUUID()}`, now: now(),
    owner: { root, locale: null, zone: area.area.zone },
    budget: newRunBudget({ maxCalls: 6, maxModelCalls: 6, maxOutputChars: 36_000 }),
  });
  return createHiringHost(area, planner, meteredHiringDraft(env, deps, session), now, async () =>
    !!await hiringAreaObject(env, area.conversation)?.read(area.owner, area.selection),
    hiringResearchProvider(env, deps, session),
  );
}

/** Retain only the current utterance and accepted hiring answers in the open call. */
export function liveHiringHost(
  host: Pick<ReturnType<typeof createHiringHost>, 'revise' | 'cancel'>,
  language: Language,
  transcriptWaitMs = 750,
) {
  let words: string[] = [];
  let input = '';
  let busy = false;
  let used = false;
  let generation = 0;
  let wake: (() => void) | undefined;

  function reset() {
    generation++;
    host.cancel();
    input = '';
    used = false;
    wake?.();
  }

  return {
    hear(text: string) {
      const remaining = catalogue.DESCRIPTION_MAX + 1 - input.length;
      if (remaining > 0) input += text.slice(0, remaining);
      if (used && busy) {
        // New speech arrived after the snapshot. Do not present a partial draft.
        generation++;
        host.cancel();
      }
      if (input.trim()) wake?.();
    },
    interrupt: reset,
    complete() {
      // Gemini can complete again after speaking a tool result, without fresh user input.
      if (input.trim() && !used && !busy) words = [];
      reset();
    },
    async read(): Promise<Revision> {
      if (busy || used) return null;
      busy = true;
      const ticket = generation;
      try {
        // Google may deliver the tool call before the input transcription.
        if (!input.trim() && transcriptWaitMs > 0) {
          await new Promise<void>(resolve => {
            const timeout = setTimeout(() => finish(), transcriptWaitMs);
            const finish = () => {
              clearTimeout(timeout);
              wake = undefined;
              resolve();
            };
            wake = finish;
          });
        }
        if (ticket !== generation || !input.trim()) return null;
        used = true;
        const next = [...words, input];
        const revision = await host.revise(next, language);
        if (!revision || ticket !== generation) return null;
        words = next;
        return revision;
      } finally {
        busy = false;
      }
    },
  };
}
