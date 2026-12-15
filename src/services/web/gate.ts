// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Who is offered `web_read` (the founder, 2026-12-15): `WEB_READ` exactly `"on"` and the plan of the account's root
 * with `webSearch` (Pro, Max, Ultra; every root is Free but `DEV_PRO_ROOTS`'s, `plans.ts` `planFor`). The chat's lookup
 * step and every agent run, browsing runs included, open their tool session with what this answers
 * (`ToolSession.gated`); anything else, and the session does not hold it, so its list and its prompt are as before.
 * A caller that can await primes `DEV_PRO_ROOTS` first (`primeDevPro`), so an entry naming an older account of a chain
 * counts.
 */

import type { Env } from '../../env.js';
import { planFor } from '../agents/plans.js';
import { WEB_TOOL_NAMES, webToolsOn } from './contract.js';

/** The gated web tools a session for this root is opened with: `web_read`, or none. */
export function webToolsFor(env: Pick<Env, 'WEB_READ' | 'DEV_PRO_ROOTS'>, root: string | null | undefined): readonly string[] {
  if (!webToolsOn(env) || !root) return [];
  return planFor(root, env.DEV_PRO_ROOTS).webSearch ? WEB_TOOL_NAMES : [];
}
