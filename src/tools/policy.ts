// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The one policy (workspace decisions 0133 rule 5.3 and 0134 rule 3), hoisted from the agents' action gateway: every
 * tool call an agent, the chat's tool step or a Code Mode run makes is `allow`, `ask` or `block`. The decision itself is
 * `@cofferdam/tools` `decide` (its pure half, shared with every consumer); this file reads it for a plane session.
 *
 *  - A tool not in the catalogue (nor among the plane's gated specs, `web_read`) is `block`, never `ask`: it is never
 *    run. The policy fails closed.
 *  - A `read` runs when the session was offered it; one it was not offered is `block`.
 *  - A `draft` is `ask`: its builder runs and its answer is a proposal the person confirms with a passkey in the app;
 *    nothing is created (decision 0024).
 *  - A background run (a routine) has nobody to ask, so every `ask` there is a `block`.
 *
 * The gateway (`gateway.ts`) applies the background rule to every call, so no consumer can run a draft from a routine
 * however it calls; the agent loop also reads the policy to turn an `ask` into a step on its card.
 */

import { decide, specOf, type Policy, type PolicyInput } from '@cofferdam/tools';

import { WEB_SPECS } from '../services/web/contract.js';
import type { ToolSession } from './sessions.js';

export { decide };
export type { Policy, PolicyInput };

/**
 * The policy for one call in a session. `offered` is required, as the package's `decide` requires it: whether the
 * session was offered the tool (the gateway's `offeredTo`: grant, owner, no draft in the background), or the names it
 * was offered.
 */
export function policyFor(session: Pick<ToolSession, 'background'>, name: string, offered: boolean | ReadonlySet<string>): Policy {
  // A gated tool's mark is its plane-side spec's (`web_read`); whether the session may call it is `offered`'s.
  const mark = specOf(name)?.mark ?? WEB_SPECS.find((s) => s.name === name)?.mark ?? null;
  return decide({ mark, background: session.background, offered: typeof offered === 'boolean' ? offered : offered.has(name) });
}
