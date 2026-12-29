// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * What each plan opens for agents (workspace decision 0133 rule 7, proposed and built as proposed on 2026-12-14) and
 * the account's monthly AI allowance (workspace decision 0112). Nothing is sold yet (plans come through the App Stores
 * later, 0112 question 2), so `planFor` answers Free for every root but the development accounts of `DEV_PRO_ROOTS`.
 * The allowance in dollars is one figure, "AI and automation", for the chat, voice (half of it at most), the Work
 * routes and the agents' runs (`monthlyCapMicro`): Free's is the var `CHAT_MONTHLY_USD_CAP`, a paid plan's its own.
 *
 * | | Free | Pro | Max | Ultra |
 * |---|---|---|---|---|
 * | Monthly AI allowance (USD) | `CHAT_MONTHLY_USD_CAP` | 2 | 8 | 30 |
 * | Agents | 1 | 5 | 20 | 50 |
 * | Routines enabled | 1, daily at most, trial only | 5 | 20 | 50 |
 *
 * Routines are a paid feature (the founder, 2026-12-15; decisions 0112, 0133 and 0136). Free keeps its bots and Run
 * now, and a routine trial (`routineTrial`): `ROUTINE_TRIAL_RUNS` routine runs within `ROUTINE_TRIAL_MS` of the first
 * time a routine of the account is enabled, kept in the account's hub (`store.ts` `trialStart`, `trialTake`); then its
 * routine is switched off and enabling one answers `403 routine_trial_over` until the person upgrades. A trial run is
 * a routine run the alarm makes; a missed or busy skip and Run now never count. Paid plans never consult it.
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
 * Page reads (`webSearch`, the tool `web_read`; the founder, 2026-12-15), read only while `WEB_READ` is `"on"`: Free
 * no, Pro, Max and Ultra yes. Each read's browser time is metered against the same monthly allowance
 * (`services/web/meter.ts`).
 *
 * `planFor` answers Free for every root but the development accounts in `DEV_PRO_ROOTS`, which get Pro (question 6,
 * ruled 2026-12-15), so nobody else browses until plans are read.
 */

import type { Env } from '../../env.js';
import { accountRootOf, MAX_HOPS, successionPortOf, type AccountSuccessionPort, type SuccessionEnv } from '../accountSuccession.js';
import { parseUsdMicro, type UsageSide } from '../chatUsageStore.js';

export type AgentPlanId = 'free' | 'pro' | 'max' | 'ultra';

/** Routine runs Free's trial allows (the founder, 2026-12-15). */
export const ROUTINE_TRIAL_RUNS = 7;
/** How long Free's trial lasts from the first time a routine of the account is enabled. */
export const ROUTINE_TRIAL_MS = 7 * 24 * 60 * 60_000;

export interface AgentPlan {
  id: AgentPlanId;
  /** The monthly AI allowance in US dollars (decision 0112); null on Free, whose allowance is `CHAT_MONTHLY_USD_CAP`. */
  monthlyUsd: number | null;
  /** Routines only through the trial (`ROUTINE_TRIAL_RUNS` within `ROUTINE_TRIAL_MS`); true on Free alone. */
  routineTrial: boolean;
  maxAgents: number;
  maxRoutines: number;
  /** Runs a local day a routine may make; null for no limit beyond one every 15 minutes. */
  maxRunsPerDay: number | null;
  /** Model steps in one run before it pauses and asks (`needs_you`, `step_cap`). */
  stepCap: number;
  /** Computer use (decision 0136 C5.1); false on Free (decision 0133 rule 7). */
  computerUse: boolean;
  /** `web_read` while `WEB_READ` is on (the founder, 2026-12-15); false on Free. */
  webSearch: boolean;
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
  free: { id: 'free', monthlyUsd: null, routineTrial: true, maxAgents: 1, maxRoutines: 1, maxRunsPerDay: 1, stepCap: 3, webSearch: false, ...NO_BROWSE },
  pro: {
    id: 'pro',
    webSearch: true,
    monthlyUsd: 2,
    routineTrial: false,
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
    webSearch: true,
    monthlyUsd: 8,
    routineTrial: false,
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
    webSearch: true,
    monthlyUsd: 30,
    routineTrial: false,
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

/**
 * Whether a root is one of `DEV_PRO_ROOTS`. Empty or unset lists nobody. An entry may be any account of a succession
 * chain (decision 0114), not only its root: `primeDevPro` resolves each entry to its root, kept per isolate, and a root
 * matches an entry itself or an entry's resolved root. Before a prime (or when the store cannot be read) only the
 * entries themselves match, so a failure never grants Pro, it only withholds it.
 */
export function isDevPro(root: string, devProRoots?: string): boolean {
  if (!root || !devProRoots) return false;
  const want = root.trim().toLowerCase();
  if (want === '') return false;
  if (devProRoots.split(',').some((r) => r.trim().toLowerCase() === want)) return true;
  const primed = devProMemo.get(devProRoots);
  return primed != null && primed.roots.has(want);
}

/** Resolved `DEV_PRO_ROOTS`, by the secret's raw value: the roots its entries resolve to. */
const devProMemo = new Map<string, { roots: Set<string>; at: number }>();
export const DEV_PRO_TTL_MS = 5 * 60_000;

/** An address's root along `previousOf`, ignoring any successor: a listed old account names its own chain too. */
async function chainRoot(port: AccountSuccessionPort, address: string): Promise<string> {
  let cur = address;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const prev = await port.previousOf(cur);
    if (!prev) break;
    cur = prev.toLowerCase();
  }
  return cur;
}

/**
 * Resolve `DEV_PRO_ROOTS`'s entries to their roots, at most every `DEV_PRO_TTL_MS` per isolate; awaited by the async
 * paths before they read a plan (the agents' gate, the account's cap, an agent's core). Never throws.
 */
export async function primeDevPro(env: Pick<Env, 'DEV_PRO_ROOTS'> & SuccessionEnv, now: number = Date.now(), port: AccountSuccessionPort | null = successionPortOf(env)): Promise<void> {
  const raw = env.DEV_PRO_ROOTS;
  if (!raw || !port) return;
  const hit = devProMemo.get(raw);
  if (hit && now - hit.at < DEV_PRO_TTL_MS) return;
  try {
    const entries = raw.split(',').map((r) => r.trim().toLowerCase()).filter((r) => /^0x[0-9a-f]{40}$/.test(r));
    const roots = new Set<string>();
    for (const e of entries) roots.add(await chainRoot(port, e));
    devProMemo.set(raw, { roots, at: now });
  } catch {
    // unreadable: the entries alone match until the next try
  }
}

/**
 * The account's monthly AI allowance in micro-dollars, or null for none, by the plan of its `root` (the meter keys on
 * the root, decision 0114): Free's is `CHAT_MONTHLY_USD_CAP`, a paid plan's its `monthlyUsd`.
 */
export function monthlyCapMicro(env: Pick<Env, 'CHAT_MONTHLY_USD_CAP' | 'DEV_PRO_ROOTS'>, root: string): number | null {
  const plan = planFor(root, env.DEV_PRO_ROOTS);
  return plan.monthlyUsd == null ? parseUsdMicro(env.CHAT_MONTHLY_USD_CAP) : Math.round(plan.monthlyUsd * 1_000_000);
}

/**
 * Which plane-wide monthly total an account's hosted AI counts in (decision 0112 rule 11), by the plan of its `root`:
 * `free` on Free and for a call with no owner, `paid` on any other plan. An async path awaits `primeDevPro` first.
 */
export function sideOf(env: Pick<Env, 'DEV_PRO_ROOTS'>, root: string | null | undefined): UsageSide {
  return root && planFor(root, env.DEV_PRO_ROOTS).id !== 'free' ? 'paid' : 'free';
}

/**
 * `monthlyCapMicro` and `sideOf` for an account its route has not resolved: its root first (memoised by the gate's
 * `rootRefusal`). A root that cannot be read counts as the account itself, so a failing store never lifts anyone above
 * Free.
 */
export async function accountAllowance(env: Env, account: string): Promise<{ cap: number | null; side: UsageSide }> {
  await primeDevPro(env);
  let root = account;
  try {
    root = await accountRootOf(env, account);
  } catch {
    // the gate refuses a moved account; an unreadable store leaves the account's own plan
  }
  return { cap: monthlyCapMicro(env, root), side: sideOf(env, root) };
}

/** `accountAllowance`'s monthly allowance alone. */
export async function accountCapMicro(env: Env, account: string): Promise<number | null> {
  return (await accountAllowance(env, account)).cap;
}
