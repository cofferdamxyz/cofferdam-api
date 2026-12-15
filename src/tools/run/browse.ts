// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `browse`'s runner (workspace decision 0136 C7.3, proposed): one action on the run's browser, answered as the spec's
 * output and its untrusted-frame text. It holds no browser of its own: the run's `BrowseRun` comes from
 * `ToolDeps.browse`, which only a browsing run sets (`COMPUTER_USE` "on", the plan, the bot's opt-in, a browser model);
 * anywhere else it answers `unavailable`. `browse` is in `@cofferdam/tools`' `GATED_CATALOGUE` (contract 1.1.0), never
 * its `CATALOGUE`, so this runner is in `GATED_RUNNERS`, not `RUNNERS`, and the gateway does not list it; the agents'
 * loop drives the same `BrowseRun` directly, since an ask it records ends the run (`agents/run.ts`).
 */

import type { BrowseOutput } from '../../services/browse/contract.js';
import type { ToolRunner } from '../types.js';

export const runBrowse: ToolRunner<unknown, BrowseOutput> = async (ctx, input) => {
  const browser = ctx.deps.browse?.() ?? null;
  if (!browser) return { ok: false, error: 'unavailable', message: 'browse runs only in a browsing run' };
  const r = await browser.step(input);
  if (!r.ok) {
    return r.error === 'unavailable'
      ? { ok: false, error: 'unavailable', message: 'no browser for this run' }
      : { ok: false, error: r.error === 'identifier' ? 'identifier_in_input' : 'bad_request', message: 'not a valid browse action' };
  }
  return { ok: true, value: r.step.output, text: r.step.text };
};
