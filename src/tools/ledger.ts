// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

// Split by workspace decision 0134 rule 3: the specs (types, schemas, text forms) are `@cofferdam/tools`'
// `catalogue/ledger.ts`, the runners and the `LedgerReader` seam are `run/ledger.ts`. This path re-exports both, and
// the tools as the gateway holds them, for one release.

import type { PlanView, UnlockBalance, UsageView } from '@cofferdam/tools';

import { toolOf } from './gateway.js';
import type { ToolDef } from './types.js';

export * from '@cofferdam/tools/catalogue/ledger';
export * from './run/ledger.js';

export const getUnlocks = toolOf('get_unlocks') as unknown as ToolDef<Record<string, never>, UnlockBalance>;
export const getPlan = toolOf('get_plan') as unknown as ToolDef<Record<string, never>, PlanView>;
export const getUsage = toolOf('get_usage') as unknown as ToolDef<Record<string, never>, UsageView>;
