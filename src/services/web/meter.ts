// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `web_read`'s meter (the founder, 2026-12-15): each page read is browser time on Browser Run, priced as a browsing
 * run's browser seconds are (`agents/meter.ts` `BROWSER_MICRO_USD_PER_SECOND`, 25 micro-dollars a second, US$0.09 a
 * browser-hour), checked against the account's monthly AI allowance (`plans.ts` `monthlyCapMicro`, the one figure the
 * chat, voice, the Work routes and the agents' runs share) and the plane's brake (`AI_MONTHLY_BUDGET_USD`) before the
 * read at its most (`WEB_READ_RESERVE_SECONDS`), and recorded after, to the account's month and `plane:global`, as the
 * model row `web-read` with no turns, the browser seconds Browser Run reported (`X-Browser-Ms-Used`, else the wall
 * time), the way `routes/speak.ts` records `chat-speak`: the AI usage screen lists it and the allowance counts it, and
 * `capEstimate` keeps it out of the cost of a chat turn. The meter fails closed: with no usage store the read is
 * refused, never made unmetered.
 */

import { getAddress, isAddress } from 'viem';

import type { Env } from '../../env.js';
import type { ToolDeps } from '../../tools/types.js';
import { BROWSER_MICRO_USD_PER_SECOND } from '../agents/meter.js';
import { monthlyCapMicro, primeDevPro } from '../agents/plans.js';
import { monthOf, parseUsdMicro, type ChatUsageDelta } from '../chatUsageStore.js';

/** The model row a page read is recorded under. */
export const WEB_READ_METER_MODEL = 'web-read';
/** The most browser time one read may take (its quick action's own limit), for the check before it. */
export const WEB_READ_RESERVE_SECONDS = 20;

/** A read's price for `seconds` of browser time, whole seconds up. */
export function webReadMicroUsd(seconds: number): number {
  return Math.max(0, Math.ceil(seconds)) * BROWSER_MICRO_USD_PER_SECOND;
}

export type WebMeterRefusal = 'fair_use_cap' | 'ai_budget_reached' | 'meter_unavailable';

/** The account the meter keys on: the owner's root, checksummed; null when it is not an address. */
export function meterAccount(root: string): `0x${string}` | null {
  return isAddress(root, { strict: false }) ? getAddress(root) : null;
}

/**
 * Whether a read priced `cost` may start: the plane's brake first, then the account's allowance (its month's total plus
 * the read at most the plan's cap). An unreadable meter refuses.
 */
export async function webAllowance(env: Env, deps: ToolDeps, root: string, cost: number): Promise<WebMeterRefusal | null> {
  const store = deps.usageStore(env);
  const account = meterAccount(root);
  if (!store || !account) return 'meter_unavailable';
  const month = monthOf(deps.now());
  const budget = parseUsdMicro(env.AI_MONTHLY_BUDGET_USD);
  await primeDevPro(env);
  const cap = monthlyCapMicro(env, root);
  try {
    const [global, usage] = await Promise.all([budget != null ? store.readGlobal(month) : null, cap != null ? store.read(account, month) : null]);
    if (budget != null && (global?.estimatedMicroUsd ?? 0) >= budget) return 'ai_budget_reached';
    if (cap != null && (usage?.estimatedMicroUsd ?? 0) + cost > cap) return 'fair_use_cap';
  } catch (err) {
    deps.log({ event: 'web_meter_unreadable', reason: err instanceof Error ? err.name : 'error' });
    return 'meter_unavailable';
  }
  return null;
}

/** Records one read's browser time, through `waitUntil`, to the account and `plane:global`. */
export function recordWebRead(env: Env, deps: ToolDeps, root: string, seconds: number): void {
  const store = deps.usageStore(env);
  const account = meterAccount(root);
  if (!store || !account) return;
  const at = deps.now();
  const month = monthOf(at);
  const s = Math.max(0, Math.ceil(seconds));
  const cost = webReadMicroUsd(s);
  const delta: ChatUsageDelta = { turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd: cost, model: WEB_READ_METER_MODEL, modelMicroUsd: cost, browserSeconds: s, at };
  deps.waitUntil(
    Promise.all([store.record(account, month, delta), store.recordGlobal(month, delta)]).catch((err) =>
      deps.log({ event: 'web_meter_failed', reason: err instanceof Error ? err.name : 'error' }),
    ),
  );
}
