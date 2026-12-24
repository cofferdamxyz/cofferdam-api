// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import type { JobDraftCard } from '@cofferdam/tools/catalogue/draftJob';
import type { Env } from '../../env.js';
import { meteredHiringRead } from '../../tools/gateway.js';
import type { ToolSession } from '../../tools/sessions.js';
import type { ToolDeps } from '../../tools/types.js';
import { WorkCallsError } from './fields.js';
import type { HirePlan } from './hire.js';
import { pseudonymKey, workPseudonym } from './pseudonym.js';
import { parseRemoteCountries, recall } from './recall.js';

type Range = { lowUsd: number; highUsd: number };
export type HiringResearch =
  | { matches: 'none' | 'unavailable' }
  | { matches: 'some'; estimate?: 'grounded' | 'unavailable'; range?: Range };

function validPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 1_000_000;
}

/** A reviewed guide row is a whole-job USD range, keyed by scope, exact area and occupation. */
export function estimateFromGuide(raw: string | undefined, card: JobDraftCard, plan: HirePlan, now: number): Range | null {
  const occupations = plan.needs.filter(need => !need.kept && need.token.startsWith('pos:'));
  if (!raw || raw.length > 64_000 || occupations.length !== 1 || plan.fields.recurrence || card.settings.amount !== null) return null;
  // The guide's rows are dollars: a draft in reais gets no estimate, never a dollar range read as reais.
  if (card.settings.currency !== 'USDC') return null;
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return null;
    const matches = (rows as unknown[]).filter((row): row is Record<string, unknown> => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
      const r = row as Record<string, unknown>;
      return r.region === card.place.region && r.scope === plan.scope && r.occupation === occupations[0]?.token;
    });
    if (matches.length !== 1) return null;
    const { lowUsd, highUsd, source, expiresAt } = matches[0]!;
    if (!validPrice(lowUsd) || !validPrice(highUsd) || lowUsd > highUsd ||
        lowUsd < card.settings.minimum || highUsd > card.settings.maximum ||
        typeof source !== 'string' || !source.trim() || typeof expiresAt !== 'number' ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= now) return null;
    return { lowUsd, highUsd };
  } catch {
    return null;
  }
}

/** Keep listing IDs inside recall. The planner receives only a three-state match signal. */
export function hiringResearchProvider(env: Env, deps: ToolDeps, session: ToolSession) {
  return async (card: JobDraftCard, plan: HirePlan): Promise<HiringResearch> => {
    const unavailable = { matches: 'unavailable' } as const;
    const owner = session.owner;
    if (!owner || card.count.state !== 'not_counted' || !plan.intent.regions.includes(card.place.region) ||
        plan.scope !== (card.read.scope === 'remote' ? 'remote' : 'onsite') ||
        (plan.fields.credential && !plan.certificate) || (plan.fields.language && !plan.language) ||
        !plan.intent.anyOf.length) return unavailable;
    const { listingIndex, listings, registry } = deps.stores(env);
    const inference = deps.inference(env);
    const key = pseudonymKey(env.WORK_PSEUDONYM_KEY);
    if (!listingIndex || !listings || !registry || !inference || !key) return unavailable;

    const matches = await meteredHiringRead(env, deps, session, async () => {
      try {
        const found = await recall({
          inference, index: listingIndex, listings, store: registry,
          remoteCountries: parseRemoteCountries(env.WORK_REMOTE_COUNTRIES),
          excludePseudonym: await workPseudonym(key, owner.root),
          now: () => deps.now(), log: (fields) => deps.log(fields),
        }, {
          ...plan.intent, mode: card.settings.mode,
          // Phone listings use country namespaces. This preview has no job cell.
          regions: [card.place.region.split('-')[0]!], at: undefined,
        });
        const value = !found.ok || found.calls.some(call => !call.ok) || found.finalists.some(finalist => !finalist.fit?.choice)
          ? 'unavailable' : found.finalists.some(finalist => finalist.gateTier === 1) ? 'some' : 'none';
        return { value, calls: found.calls };
      } catch (err) {
        return { value: 'unavailable', calls: err instanceof WorkCallsError ? err.calls : [] };
      }
    });
    if (matches !== 'some') return matches === 'none' ? { matches } : unavailable;
    if (card.settings.amount !== null) return { matches };
    const range = estimateFromGuide(env.HIRING_PRICE_GUIDE, card, plan, deps.now());
    return range ? { matches, estimate: 'grounded', range } : { matches, estimate: 'unavailable' };
  };
}
