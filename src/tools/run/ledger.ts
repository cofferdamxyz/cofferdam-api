// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The ledger tools' runners (specs: `@cofferdam/tools` `catalogue/ledger.ts`; workspace build plan B3, decision 0134
 * rule 3): `get_unlocks`, `get_plan` and `get_usage` read through the `LedgerReader` seam, which answers
 * `not_built` until the unlock ledger and the plans are wired in (`ToolDeps.ledger`). TODO(B4/D1): implement
 * `LedgerReader` over the enterprise Postgres services and pass it in `defaultToolDeps`, and add the units open roles
 * hold (`UnlockBalance.held` of `services/enterprise/unlocks.ts`) to the card.
 *
 * What the three never answer (0106 rules 11 and 12): an address, a treasury figure, tokens of AI use (a company sees
 * a percentage), another company's figures.
 */

import { getPlan, getUnlocks, getUsage, type PlanView, type UnlockBalance, type UsageView } from '@cofferdam/tools/catalogue/ledger';

import type { ToolContext, ToolOutcome, ToolRunner } from '../types.js';

/** What the unlock ledger answers the tools (B4 and D1 implement it), keyed by the grant's company. */
export interface LedgerReader {
  unlocks(companyAnchor: string, now: number): Promise<UnlockBalance>;
  plan(companyAnchor: string, now: number): Promise<PlanView>;
  usage(companyAnchor: string, now: number): Promise<UsageView>;
}

const NOT_BUILT = 'The unlock ledger is not connected to the tools yet.';

/** The company the grant acts for, then the ledger, or the outcome to answer instead. */
function readLedger<O>(read: (ledger: LedgerReader, company: string) => Promise<O>, text: (o: O) => string) {
  return async (ctx: ToolContext): Promise<ToolOutcome<O>> => {
    const company = ctx.grant.kind === 'anonymous' ? null : ctx.grant.companyAnchor;
    if (!company) return { ok: false, error: 'company_required', message: 'This tool reads a company’s figures; sign in for a company.' };
    const ledger = ctx.deps.ledger(ctx.env);
    if (!ledger) return { ok: false, error: 'not_built', message: NOT_BUILT };
    const value = await read(ledger, company);
    return { ok: true, value, text: text(value) };
  };
}

export const runGetUnlocks: ToolRunner<Record<string, never>, UnlockBalance> = (ctx) => readLedger((l, c) => l.unlocks(c, ctx.deps.now()), (v) => getUnlocks.text(v))(ctx);
export const runGetPlan: ToolRunner<Record<string, never>, PlanView> = (ctx) => readLedger((l, c) => l.plan(c, ctx.deps.now()), (v) => getPlan.text(v))(ctx);
export const runGetUsage: ToolRunner<Record<string, never>, UsageView> = (ctx) => readLedger((l, c) => l.usage(c, ctx.deps.now()), (v) => getUsage.text(v))(ctx);
