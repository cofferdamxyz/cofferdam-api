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
}

export const AGENT_PLANS: Record<AgentPlanId, AgentPlan> = {
  free: { id: 'free', maxAgents: 1, maxRoutines: 1, maxRunsPerDay: 1, stepCap: 3 },
  pro: { id: 'pro', maxAgents: 5, maxRoutines: 5, maxRunsPerDay: null, stepCap: 6 },
  max: { id: 'max', maxAgents: 20, maxRoutines: 20, maxRunsPerDay: null, stepCap: 8 },
  ultra: { id: 'ultra', maxAgents: 50, maxRoutines: 50, maxRunsPerDay: null, stepCap: 10 },
};

/** The plan of an account's root. TODO(0112 q2): read the stored plan once plans are sold. */
export function planFor(_root: string): AgentPlan {
  return AGENT_PLANS.free;
}
