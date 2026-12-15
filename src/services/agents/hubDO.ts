// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `AgentHubDO`: one SQLite-backed Durable Object per account root (Coworkers' UserHub; workspace decision 0133), named
 * by the lower-cased root, and one named `plane:global` for the plane's run reservations. It holds the agent list
 * against the plan's caps (with each agent's template id), the reservations and whether the person deleted Coffy
 * (decision 0135), and Free's routine trial (when it started, the routine runs it counted); never a name, an
 * instruction or a result. The SQL is in `store.ts`.
 *
 * Computer use (workspace decision 0136 C5.1, C5.2 and C2.4, proposed; `browseStore.ts`): the browsers open now and the
 * account's day of browsing, written only by a browsing run, so never while `COMPUTER_USE` is off. The plane's hub
 * sweeps its open browsers on its alarm while any is open: with the flag off, it tells each agent's object to close
 * its browser (the kill switch).
 *
 * x402 (workspace decision 0136 C6.8, proposed; `x402/ledger.ts`): `x402_account`, each payment ask's amount and state
 * across the account's bots, for the account-wide cap; written only by a payment ask, so never while `X402_PAYMENTS`
 * is off.
 */

import { DurableObject } from 'cloudflare:workers';

import type { Env } from '../../env.js';
import { flagOn } from '../browse/contract.js';
import { accountLeft, holdAccount, markAccount, migrateX402HubTables, X402_ACCOUNT_LIMITS, type LedgerState } from '../x402/ledger.js';
import { acquireBrowseSlot, BROWSE_SWEEP_MS, migrateBrowseHubTables, releaseBrowseSlot, sweepBrowseSlots, type SlotAnswer, type SlotRequest } from './browseStore.js';
import {
  addHubAgent,
  clearHubCoffy,
  hasHubAgent,
  hubCoffy,
  listHubAgents,
  migrateHubTables,
  release,
  removeHubAgent,
  reserve,
  readTrial,
  setHubRoutine,
  trialStart,
  trialTake,
  trialView,
  type CoffyState,
  type RoutineTrialView,
  type HubAddResult,
  type HubAgent,
} from './store.js';

export class AgentHubDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrateHubTables(this.ctx.storage.sql);
      migrateBrowseHubTables(this.ctx.storage.sql);
      migrateX402HubTables(this.ctx.storage.sql);
    });
  }

  async list(): Promise<HubAgent[]> {
    return listHubAgents(this.ctx.storage.sql);
  }

  async add(id: string, now: number, max: number, template: string | null = null): Promise<HubAddResult> {
    return addHubAgent(this.ctx.storage.sql, id, now, max, template);
  }

  async has(id: string): Promise<boolean> {
    return hasHubAgent(this.ctx.storage.sql, id);
  }

  /** `dismiss`: the person's delete, which records a deleted Coffy. */
  async remove(id: string, dismiss = false): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => removeHubAgent(this.ctx.storage.sql, id, dismiss, Date.now()));
  }

  async coffy(): Promise<CoffyState> {
    return hubCoffy(this.ctx.storage.sql);
  }

  async clearCoffy(): Promise<void> {
    clearHubCoffy(this.ctx.storage.sql);
  }

  async setRoutine(id: string, on: boolean, max: number): Promise<'ok' | 'routine_limit' | 'not_found'> {
    return setHubRoutine(this.ctx.storage.sql, id, on, max);
  }

  /** Free's routine trial (plans.ts): started by enabling a routine; `over` refuses the enable. */
  async trialStart(now: number): Promise<'ok' | 'over'> {
    return this.ctx.storage.transactionSync(() => trialStart(this.ctx.storage.sql, now));
  }

  /** One routine run of Free's trial, taken before the run; `over` runs nothing. */
  async trialTake(now: number): Promise<'ok' | 'over'> {
    return this.ctx.storage.transactionSync(() => trialTake(this.ctx.storage.sql, now));
  }

  async trial(now: number): Promise<RoutineTrialView> {
    return trialView(readTrial(this.ctx.storage.sql), now);
  }

  async reserve(scope: string, id: string, microUsd: number, limit: number | null, used: number, now: number): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => reserve(this.ctx.storage.sql, scope, id, microUsd, limit, used, now));
  }

  async release(scope: string, id: string): Promise<void> {
    release(this.ctx.storage.sql, scope, id);
  }

  /** A browser slot (decision 0136 C5); `sweep` (the plane's hub) keeps the kill-switch alarm going while any is open. */
  async acquireBrowse(req: SlotRequest, sweep = false): Promise<SlotAnswer> {
    const answer = this.ctx.storage.transactionSync(() => acquireBrowseSlot(this.ctx.storage.sql, req));
    if (answer.ok && sweep && (await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + BROWSE_SWEEP_MS);
    return answer;
  }

  async releaseBrowse(runId: string, used: { steps: number; seconds: number } | null, now: number): Promise<void> {
    this.ctx.storage.transactionSync(() => releaseBrowseSlot(this.ctx.storage.sql, runId, used, now));
  }

  /** The account-wide x402 cap (decision 0136 C6.8, question 16): check-and-hold in one transaction. */
  async x402Hold(h: { ref: string; agent: string; amount: number; now: number; expiresAt: number; zone: string | null }): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => holdAccount(this.ctx.storage.sql, h, X402_ACCOUNT_LIMITS));
  }

  async x402Mark(ref: string, state: LedgerState, signedAt: number | null = null): Promise<void> {
    markAccount(this.ctx.storage.sql, ref, state, signedAt);
  }

  async x402Left(now: number, zone: string | null, except?: string): Promise<{ today: number; week: number } | null> {
    return accountLeft(this.ctx.storage.sql, now, zone, X402_ACCOUNT_LIMITS, except);
  }

  /** The plane's sweep (C2.4): with `COMPUTER_USE` off every open browser is closed; expired rows go either way. */
  override async alarm(): Promise<void> {
    const agents = this.env.AGENT_DO;
    const next = await sweepBrowseSlots(this.ctx.storage.sql, Date.now(), flagOn(this.env.COMPUTER_USE), async (agent, runId) => {
      if (!agents) return;
      await agents.getByName(agent).closeBrowser(runId);
    });
    if (next != null) await this.ctx.storage.setAlarm(next);
  }
}
