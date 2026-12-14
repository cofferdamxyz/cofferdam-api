// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The action gateway's policy step (workspace decision 0133 rule 5.3, Coworkers' `decide()` and OpenBot's gateway):
 * every tool call an agent makes is `allow`, `ask` or `block`, decided here and nowhere else.
 *
 *  - A tool not in the plane's registry is `block`, never `ask`: it is never run, and the name the model invented never
 *    reaches the card as a step. The policy fails closed.
 *  - A `read` tool runs when the agent was offered it; a read the agent was not offered (another audience's) is `block`.
 *  - A `draft` tool (a write, in the gateway's sense: it prepares a change) is `ask`: it becomes a step on the run's
 *    card that the person taps, never a call the agent makes (decision 0024).
 *  - A background run (a routine) has nobody to ask, so every `ask` there is a `block`.
 *
 * The grant (step 1) is the registry's own `checkGrant`, run again inside `callTool`; the plan (step 2) is the run's
 * reservation in `meter.ts`; the audit (step 4) is the run's one log line per call, the tool and outcome only.
 */

import type { ToolMark } from '../../tools/types.js';

export type Policy = 'allow' | 'ask' | 'block';

export interface PolicyInput {
  /** The registry's mark for the tool, or null when the registry has no such tool. */
  mark: ToolMark | null;
  background: boolean;
  /** False when the tool is a read the agent was not offered; absent counts as offered. */
  offered?: boolean;
}

export function decide({ mark, background, offered }: PolicyInput): Policy {
  if (mark == null) return 'block';
  if (mark === 'read') return offered === false ? 'block' : 'allow';
  return background ? 'block' : 'ask';
}
