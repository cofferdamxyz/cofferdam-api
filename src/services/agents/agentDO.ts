// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `AgentDO`: one SQLite-backed Durable Object per agent (Coworkers' BotAgent; workspace decision 0133), named
 * `<root>:<id>`, so a request can reach only the agents of the root its session resolved to. It holds the agent's
 * sealed row and last results and runs its routine on the object's alarm. The behaviour is `AgentCore` (`core.ts`);
 * the SQL is in `store.ts`; this class wires the env: the sealing key ring, the executor, the hub and the push notifier.
 * With `AGENTS_ENABLED` off it runs nothing, its alarm included, which looks again every fifteen minutes.
 *
 * Computer use (workspace decision 0136 C2.2 and C2.4, proposed; nothing of it runs while `COMPUTER_USE` is off): the
 * object holds its run's browser while the run lasts (`liveBrowse`) and a session handle in SQLite (the run id and its
 * deadline, never page content), and its one alarm also closes a browser left open at the deadline plus
 * `BROWSE_CLOSE_GRACE_MS` (`browseStore.ts` `alarmAt`). `stop()` (the app's stop) ends the running run `cancelled` and
 * closes its browser at once; `closeBrowser()` is the plane's hub's kill switch.
 *
 * A chat's task (the founder, 2026-12-15): `startTask` accepts a browsing task the person asked in the chat and sets the
 * alarm to now; the alarm runs it before the routine's turn (`AgentCore.runTask`).
 *
 * x402 (workspace decision 0136 C6, proposed; nothing of it runs while `X402_PAYMENTS` is off): the bot's ledger and
 * limits are its SQLite tables (`x402/ledger.ts`, made by `migrateAgentTables`), and `payments()` builds
 * `PaymentsCore` with the real forwarder (`x402/http.ts`), the watcher on Base Sepolia's node and the account's hub
 * for the account-wide cap; the payment routes call the `payment*` methods, and a kept paid response starts a
 * `resume` run.
 */

import { DurableObject, RpcTarget } from 'cloudflare:workers';

import type { BrowseRun } from '../browse/agentBrowse.js';
import { flagOn } from '../browse/contract.js';
import { dohResolver, PrivateHostCheck } from '../browse/privateHost.js';
import { httpForwarder } from '../x402/http.js';
import { X402_ACCOUNT_LIMITS, type Limits } from '../x402/ledger.js';
import { PaymentsCore, type AccountCapPort } from '../x402/payments.js';
import { envAuthorizationWatcher } from '../x402/watcher.js';

import type { Env } from '../../env.js';
import { codeModeOn } from '../../codemode/layer.js';
import { envNotifier } from '../notify.js';
import type { RunTrigger } from './card.js';
import { alarmAt, clearBrowseHandle, handleDueAt, migrateBrowseAgentTables, readBrowseHandle, writeBrowseHandle } from './browseStore.js';
import { AgentCore, RUN_LEASE_MS, type CreateInput, type UpdateInput } from './core.js';
import { envExecutor, type AgentBrowseHooks, type RunStep } from './execute.js';
import { planFor, primeDevPro } from './plans.js';
import { agentKeyring } from './seal.js';
import { migrateAgentTables, readAgentRow } from './store.js';

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify(fields));

/** While `AGENTS_ENABLED` is off, how often a routine's alarm looks again. */
export const DISABLED_RETRY_MS = 15 * 60_000;

export class AgentDO extends DurableObject<Env> {
  /** The running run's browser, while it has one (decision 0136 C2.2). */
  private liveBrowse: BrowseRun | null = null;
  /** The running run's latest step, for the app's progress row (`get`); memory only, never stored or logged. */
  private lastStep: RunStep | null = null;
  /** When this incarnation began: a run lease older than it belongs to a run a reset killed (`AgentCoreDeps.bornAt`). */
  private readonly bornAt = Date.now();
  /** The person asked to stop the running run (C2.4). */
  private stopRequested = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrateAgentTables(this.ctx.storage.sql);
      migrateBrowseAgentTables(this.ctx.storage.sql);
    });
  }

  /** The routine's alarm and the browser's close alarm share the object's one alarm: the earlier is set. */
  private async setAlarmAt(routineAt: number | null): Promise<void> {
    const at = alarmAt(routineAt, handleDueAt(readBrowseHandle(this.ctx.storage.sql)));
    if (at == null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  /** While a handle is open, its close alarm is set (never later than its due time). */
  private async keepHandleAlarm(): Promise<void> {
    const due = handleDueAt(readBrowseHandle(this.ctx.storage.sql));
    if (due == null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current == null || current > due) await this.ctx.storage.setAlarm(due);
  }

  private browseHooks(): AgentBrowseHooks {
    return {
      live: (run) => {
        this.liveBrowse = run;
      },
      stopped: () => this.stopRequested,
      step: (s) => {
        this.lastStep = s;
      },
      // x402 (decision 0136 C6.1): the executor calls it only while `X402_PAYMENTS` is "on", and `payments()` asks again.
      payment: (runId) => async (res, ctx, ref) => {
        const p = await this.payments();
        return p ? p.paymentCheck(runId)(res, ctx, ref) : false;
      },
      handle: {
        opened: async (runId, deadline) => {
          writeBrowseHandle(this.ctx.storage.sql, runId, deadline);
          await this.keepHandleAlarm();
        },
        closed: async (runId) => {
          clearBrowseHandle(this.ctx.storage.sql, runId);
        },
      },
    };
  }

  /**
   * The bot's x402 payments (decision 0136 C6, `x402/payments.ts`), or null unless `X402_PAYMENTS` is exactly "on" and
   * the agent exists: with the flag off nothing here is built, no forwarder, no watcher, no hub call.
   */
  private async payments(): Promise<PaymentsCore | null> {
    if (!flagOn(this.env.X402_PAYMENTS)) return null;
    const sql = this.ctx.storage.sql;
    const row = readAgentRow(sql);
    if (!row) return null;
    const core = await this.core();
    const hubs = this.env.AGENT_HUB_DO;
    const account: AccountCapPort | null =
      hubs && X402_ACCOUNT_LIMITS
        ? {
            hold: (h) => hubs.getByName(row.owner).x402Hold(h),
            mark: (ref, state, signedAt) => hubs.getByName(row.owner).x402Mark(ref, state, signedAt ?? null),
            left: (now, zone, except) => hubs.getByName(row.owner).x402Left(now, zone, except),
          }
        : null;
    return new PaymentsCore({
      sql,
      agentId: row.id,
      agentName: `${row.owner}:${row.id}`,
      now: () => Date.now(),
      zone: () => core.zone(),
      account,
      forwarder: httpForwarder({ fetch: (input, init) => fetch(input, init), hosts: new PrivateHostCheck(dohResolver(fetch)), log }),
      watcher: envAuthorizationWatcher(this.env),
      seal: (text) => core.sealPaid(text),
      open: (sealed) => core.openPaid(sealed),
      log,
    });
  }

  /** `GET /v1/agents/:id/payments/:ref`: the ask's card now. */
  async paymentCard(ref: string) {
    const p = await this.payments();
    return p ? p.card(ref) : ('not_found' as const);
  }

  /** `GET /v1/agents/:id/payments`: the limits and the recent asks. */
  async paymentList() {
    const p = await this.payments();
    if (!p) return 'not_found' as const;
    return { limits: await p.limits(), payments: await p.list() };
  }

  async paymentLimits(set?: Limits) {
    const p = await this.payments();
    if (!p) return 'not_found' as const;
    return set ? p.setLimits(set) : p.limits();
  }

  async paymentQuote(ref: string) {
    const p = await this.payments();
    return p ? p.quote(ref) : ('not_found' as const);
  }

  async paymentDecline(ref: string) {
    const p = await this.payments();
    return p ? p.decline(ref) : ('not_found' as const);
  }

  /** The signed payment, then the `resume` run when the paid response was kept (C6.5). */
  async paymentPay(ref: string, account: string, paymentSignature: string) {
    const p = await this.payments();
    if (!p) return 'not_found' as const;
    const paid = await p.pay(ref, account, paymentSignature);
    if (!('ok' in paid) || !paid.resumable) return paid;
    return { ...paid, resume: await this.resumeWith(p, ref) };
  }

  /** `POST /v1/agents/:id/payments/:ref/resume`: run the `resume` run again (it met a run already going). */
  async paymentResume(ref: string) {
    const p = await this.payments();
    return p ? this.resumeWith(p, ref) : ('not_found' as const);
  }

  private async resumeWith(p: PaymentsCore, ref: string) {
    if (!this.enabled()) return { ran: false as const, reason: 'agents_off' };
    const input = await p.resumeInput(ref);
    if (!input) return { ran: false as const, reason: 'nothing_kept' };
    this.stopRequested = false;
    const out = await (await this.core()).run('resume', input);
    if (typeof out === 'string') return { ran: false as const, reason: out };
    p.consumeResume(ref);
    return out.ok ? { ran: true as const, card: out.card } : { ran: false as const, reason: out.refusal.error };
  }

  /** The core, its identity read from the row, or given by a create, the first write. */
  private async core(identity?: { owner: string; id: string }): Promise<AgentCore> {
    const sql = this.ctx.storage.sql;
    const row = readAgentRow(sql);
    const owner = identity?.owner ?? row?.owner ?? '';
    const id = identity?.id ?? row?.id ?? '';
    const keyP = agentKeyring(this.env.AGENT_KEY);
    const notifier = envNotifier(this.env);
    await primeDevPro(this.env);
    const plan = planFor(owner, this.env.DEV_PRO_ROOTS);
    return new AgentCore({
      sql,
      objectName: `${owner}:${id}`,
      key: keyP ? await keyP : null,
      now: () => Date.now(),
      bornAt: this.bornAt,
      setAlarm: (at) => this.setAlarmAt(at),
      // The runtime's RpcTarget for Code Mode's dispatcher, read only when the op is on (0134 rule 4).
      execute: (input) =>
        envExecutor(this.env, owner, id, (p) => this.ctx.waitUntil(p), log, codeModeOn(this.env, 'agent-run') ? RpcTarget : null, this.browseHooks())(input),
      routineOff: async () => {
        if (!this.env.AGENT_HUB_DO || !owner) return;
        await this.env.AGENT_HUB_DO.getByName(owner).setRoutine(id, false, plan.maxRoutines);
      },
      // Free's routine trial (plans.ts), in the account's hub; a hub that cannot be asked runs nothing (fails closed).
      ...(plan.routineTrial
        ? {
            trialTake: async () => {
              const hubs = this.env.AGENT_HUB_DO;
              if (!hubs || !owner) return 'unavailable' as const;
              try {
                return await hubs.getByName(owner).trialTake(Date.now());
              } catch (err) {
                log({ event: 'agent_trial_unavailable', reason: err instanceof Error ? err.name : 'error' });
                return 'unavailable' as const;
              }
            },
          }
        : {}),
      notify: notifier
        ? async (push, agentId) => {
            const outcome = await notifier(push, 'agent_result', agentId);
            // The relay says no key opens the address: forget it, as the job events do.
            if (outcome === 'gone') this.ctx.storage.sql.exec('UPDATE agent SET push = NULL WHERE one = 1');
          }
        : undefined,
      log,
    });
  }

  /** The object's name is `<root>:<id>`; a create names both, and every later call reads them from the row. */
  async create(input: CreateInput) {
    return (await this.core({ owner: input.owner, id: input.id })).create(input);
  }

  async get() {
    const view = await (await this.core()).get();
    // While a run is going, the step it is on (the tool and a page's host), for the app's progress row.
    if (view && typeof view === 'object' && 'running' in view) return view.running && this.lastStep ? { ...view, step: this.lastStep } : view;
    return view;
  }

  async update(patch: UpdateInput) {
    return (await this.core()).update(patch);
  }

  async remove() {
    return (await this.core()).remove();
  }

  async results(limit?: number) {
    return (await this.core()).results(limit);
  }

  private enabled(): boolean {
    return this.env.AGENTS_ENABLED === 'true';
  }

  /** Switched off, nothing runs: the routes are a 404 then, and so is a run reaching the object directly. */
  async run(trigger: RunTrigger) {
    if (!this.enabled()) return 'not_found' as const;
    this.stopRequested = false;
    return (await this.core()).run(trigger);
  }

  /**
   * A task the person asked in the chat (the founder, 2026-12-15; `routes/chat.ts`): accepted or refused at once, then
   * run by this object's alarm, set to now, so the chat's request never waits on the run. The alarm, not
   * `ctx.waitUntil`: an alarm is a durable event of its own (retried if the object is reset, 15 minutes of wall time,
   * one at a time with the routine's), and the task is kept sealed in SQLite until it starts, while a `waitUntil` promise
   * lives only in this isolate's memory and is lost to an eviction or a runtime update before it ends.
   */
  async startTask(task: string) {
    if (!this.enabled()) return 'not_found' as const;
    const out = await (await this.core()).startTask(task);
    if (out === 'started') await this.ctx.storage.setAlarm(Date.now());
    return out;
  }

  /**
   * The app's stop (decision 0136 C2.4; the route answers only while `COMPUTER_USE` is "on"): the running run ends
   * `cancelled` before its next step and its browser closes now. `idle` when nothing runs.
   */
  async stop(): Promise<'stopped' | 'idle'> {
    const row = readAgentRow(this.ctx.storage.sql);
    // A lease left by a run a reset killed: nothing is running, so the stop clears it at once.
    if (!this.liveBrowse && row?.runningSince != null && row.runningSince < this.bornAt) {
      if ((await this.core()).clearStaleLease()) {
        log({ event: 'agent_run_stop', browser: false, stale: true });
        return 'stopped';
      }
    }
    const running = row?.runningSince != null && Date.now() - row.runningSince < RUN_LEASE_MS;
    if (!running && !this.liveBrowse) return 'idle';
    this.stopRequested = true;
    await this.liveBrowse?.stop();
    log({ event: 'agent_run_stop', browser: this.liveBrowse != null });
    return 'stopped';
  }

  /** The kill switch or a deadline (C2.4): close the run's browser, if this run still has it; the run ends `cancelled`. */
  async closeBrowser(runId?: string): Promise<boolean> {
    const handle = readBrowseHandle(this.ctx.storage.sql);
    if (runId && handle && handle.runId !== runId) return false;
    const had = this.liveBrowse != null;
    await this.liveBrowse?.stop();
    clearBrowseHandle(this.ctx.storage.sql, runId);
    return had;
  }

  override async alarm(): Promise<void> {
    // A browser left open past its deadline and the grace closes first (C2.2), whatever the routine does.
    const handle = readBrowseHandle(this.ctx.storage.sql);
    const due = handleDueAt(handle);
    if (handle && due != null && Date.now() >= due) {
      await this.liveBrowse?.stop();
      clearBrowseHandle(this.ctx.storage.sql, handle.runId);
      log({ event: 'browse_close_alarm' });
    }
    // A stop asked of an earlier run never carries over to the routine's run.
    this.stopRequested = false;
    const core = await this.core();
    // A chat's task first (it holds the agent from its acceptance); the routine's turn follows, as before.
    if (core.hasTask()) {
      if (!this.enabled()) core.dropTask();
      else {
        await core.runTask();
        this.stopRequested = false;
      }
    }
    if (!this.enabled()) await core.alarmPaused(DISABLED_RETRY_MS);
    else await core.alarm();
    await this.keepHandleAlarm();
  }
}
