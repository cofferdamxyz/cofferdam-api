// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `web_read`'s runner (the founder, 2026-12-15): one public page read as text through Browser Run's `markdown` quick
 * action, cheaper than driving a browser for a page read. A gated tool, behind `WEB_READ` and the plan's `webSearch`, so
 * it is in `GATED_RUNNERS` and reaches the gateway only for a session opened with it (`ToolSession.gated`). The steps
 * are `services/web/run.ts`'; the spec is the plane's copy in `services/web/contract.ts`.
 */

import { runWebRead as run } from '../../services/web/run.js';
import type { WebToolValue } from '../../services/web/contract.js';
import type { ToolRunner } from '../types.js';

export const runWebRead: ToolRunner<{ url: string }, WebToolValue> = (ctx, input) => run(ctx, input);
