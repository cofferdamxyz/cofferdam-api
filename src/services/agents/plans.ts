// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * What each plan opens for agents (workspace decision 0133 rule 7, proposed and built as proposed on 2026-12-14).
 * Every account is Free today (`vaultLimitsFor`, the chat meter; nothing is sold until 0112 question 2 is ruled), so
 * `planFor` answers Free for every root. The allowance in dollars is the chat's own cap, `CHAT_MONTHLY_USD_CAP`: one
 * figure, "AI and automation", covers the chat and the agents' runs.
 *
 * | | Free | Pro | Max | Ultra |
 * |---|---|---|---|---|
 * | Agents | 1 | 5 | 20 | 50 |
 * | Routines enabled | 1, daily at most | 5 | 20 | 50 |
 *
 * Only Free is reachable; the others are written down so the figures live in one place when plans are stored.
 *
 * Computer use (workspace decision 0136 C5.1, proposed defaults, not ruled), read only while `COMPUTER_USE` is `"on"`:
 *
 * | | Free | Pro | Max | Ultra |
 * |---|---|---|---|---|
 * | Computer use | no | yes | yes | yes |
 * | `browseStepCap` (model steps, one browse action each) | 0 | 20 | 30 | 40 |
 * | `browseSecondsPerRun` | 0 | 300 | 480 | 600 |
 * | Browsers at once per account | 0 | 1 | 1 | 1 |
 * | Browse steps per account per day | 0 | 100 | 200 | 400 |
 * | Browser seconds per account per day | 0 | 1,800 | 3,600 | 7,200 |
 *
 * `planFor` answers Free for every root but the development accounts in `DEV_PRO_ROOTS`, which get Pro (question 6,
 * ruled 2026-12-15), so nobody else browses until plans are read.
 */

export type AgentPlanId = 'free' | 'pro' | 'max' | 'ultra';

export interface AgentPlan {
  id: AgentPlanId;
  maxAgents: number;
  maxRoutines: number;
  /** Runs a local day a routine may make; null for no limit beyond one every 15 minutes. */
  maxRunsPerDay: number | null;
  /** Model steps in one run before it pauses and asks (`needs_you`, `step_cap`). */
  stepCap: number;
  /** Computer use (decision 0136 C5.1); false on Free (decision 0133 rule 7). */
  computerUse: boolean;
  /** A browsing run's model steps, one browse action each, in place of `stepCap`. */
  browseStepCap: number;
  /** A browsing run's wall clock in seconds, its `TurnBudget` stop in place of five minutes; 600 at most (C5.3). */
  browseSecondsPerRun: number;
  /** Browsers open at once for the account (1 on every plan, to agree with the plane-wide brake). */
  browsersAtOnce: number;
  /** Browse steps per account per UTC day (`BROWSE_DAY_ZONE`). */
  browseStepsPerDay: number;
  /** Browser seconds per account per UTC day. */
  browseSecondsPerDay: number;
}

/** The day the daily browse caps count in (decision 0136 C5.1 leaves it open; UTC, as the meter's month). */
export const BROWSE_DAY_ZONE = 'UTC';
/** A browsing run's wall clock never passes ten minutes, whatever a plan says (C5.3). */
export const BROWSE_SECONDS_MAX = 600;

const NO_BROWSE = { computerUse: false, browseStepCap: 0, browseSecondsPerRun: 0, browsersAtOnce: 0, browseStepsPerDay: 0, browseSecondsPerDay: 0 } as const;

export const AGENT_PLANS: Record<AgentPlanId, AgentPlan> = {
  free: { id: 'free', maxAgents: 1, maxRoutines: 1, maxRunsPerDay: 1, stepCap: 3, ...NO_BROWSE },
  pro: {
    id: 'pro',
    maxAgents: 5,
    maxRoutines: 5,
    maxRunsPerDay: null,
    stepCap: 6,
    computerUse: true,
    browseStepCap: 20,
    browseSecondsPerRun: 300,
    browsersAtOnce: 1,
    browseStepsPerDay: 100,
    browseSecondsPerDay: 1_800,
  },
  max: {
    id: 'max',
    maxAgents: 20,
    maxRoutines: 20,
    maxRunsPerDay: null,
    stepCap: 8,
    computerUse: true,
    browseStepCap: 30,
    browseSecondsPerRun: 480,
    browsersAtOnce: 1,
    browseStepsPerDay: 200,
    browseSecondsPerDay: 3_600,
  },
  ultra: {
    id: 'ultra',
    maxAgents: 50,
    maxRoutines: 50,
    maxRunsPerDay: null,
    stepCap: 10,
    computerUse: true,
    browseStepCap: 40,
    browseSecondsPerRun: 600,
    browsersAtOnce: 1,
    browseStepsPerDay: 400,
    browseSecondsPerDay: 7_200,
  },
};

/**
 * The plan of an account's root. TODO(0112 q2): read the stored plan once plans are sold.
 *
 * Until then every root is Free, except the development accounts the founder lists in the secret `DEV_PRO_ROOTS`
 * (account roots, comma-separated, any case; workspace decision 0136 question 6, ruled 2026-12-15): those get Pro, so
 * the Pro allowances are measured on real use before plans are priced. A secret, not a var: this repository is public.
 */
export function planFor(root: string, devProRoots?: string): AgentPlan {
  return isDevPro(root, devProRoots) ? AGENT_PLANS.pro : AGENT_PLANS.free;
}

/** Whether a root is one of `DEV_PRO_ROOTS`. Empty or unset lists nobody. */
export function isDevPro(root: string, devProRoots?: string): boolean {
  if (!root || !devProRoots) return false;
  const want = root.trim().toLowerCase();
  return devProRoots.split(',').some((r) => r.trim().toLowerCase() === want && want !== '');
}
