// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A browsing run's browser, as the run loop sees it (workspace decision 0136 C2, C5 and C10 step 5, proposed; nothing
 * reaches it while `COMPUTER_USE` is anything but `"on"`). `BrowseRun` is `AgentTools.browse` (`agents/run.ts`): it
 * opens the run's one fresh browser lazily on the first valid browse call, and only after, in this order,
 *
 *  1. the slots: the account's browsers at once (`browsersAtOnce`, 1), the plane-wide brake (`PLANE_BROWSERS_AT_ONCE`,
 *     2, in the hub `plane:global`) and the account's day (`browseStepsPerDay`, `browseSecondsPerDay`), the run's own
 *     limits clamped to what is left of the day (`BrowseSlots`, `agents/browseStore.ts`);
 *  2. the meter: the run's browser seconds reserved at `BROWSER_MICRO_USD_PER_SECOND` before the browser opens (C5.5),
 *     settled at close by `RunMeter.settle` with the seconds it was open;
 *  3. the driver (`browserEnv.ts` `browserFor`: the flag, the binding, a factory; none exists before build step 9).
 *
 * Any refusal leaves the run without a browser: the model is told browsing is unavailable and answers without it.
 * `stop()` (the person's stop or the kill switch) closes the browser at once and the loop ends the run `cancelled`;
 * `close()` runs whenever the run ends, gives the slots back with the day's use and clears the `AgentDO` session handle.
 */

import type { AgentPlan } from '../agents/plans.js';
import { readBrowseAction } from './contract.js';
import type { BrowserAvailability } from './browserEnv.js';
import { BrowseSession, randomRef, type BrowseDeps, type BrowseStep, type BrowseStepResult, type PaymentCheck } from './executor.js';
import type { PrivateHostCheck } from './privateHost.js';

/** The first step's input for a browsing run's reservation (C5.4): an estimate, the observation is the bulk of it. */
export const AGENT_BROWSE_STEP_INPUT_TOKENS = 20_000;
/** The most a browsing step may write (C1.1, `agent-browse`'s own `max_tokens`): one action and a short line. */
export const AGENT_BROWSE_MAX_TOKENS = 1_500;
/** Browse actions one model step may run (C3.3, C5.1 "one browse action each"); the rest are refused. */
export const MAX_BROWSE_PER_STEP = 1;
/** Browse runs open at once across the plane (C5.2): DeepSeek on Workers AI is shared at 20 requests a minute. */
export const PLANE_BROWSERS_AT_ONCE = 2;
/** After a run's deadline, how long before the `AgentDO` alarm closes a browser left open (C2.2). */
export const BROWSE_CLOSE_GRACE_MS = 60_000;

/** The loop's view of a browsing run's browser. */
export interface AgentBrowseTool {
  /** Model steps the run may take (the plan's `browseStepCap`). */
  readonly stepCap: number;
  /** The run's wall clock (the plan's `browseSecondsPerRun`), its `TurnBudget`'s stop. */
  readonly secondsPerRun: number;
  /** One browse call; never throws. */
  step(args: unknown): Promise<BrowseStepResult>;
  /** True once the run was stopped (the person, or the kill switch). */
  stopped(): boolean;
}

/** What the account's and the plane's hubs answer for a browser (`agents/browseStore.ts`). */
export type SlotRefusal = 'account_busy' | 'plane_busy' | 'daily_cap' | 'unavailable';

export interface BrowseSlots {
  /** Takes the account's and the plane's slots and checks the day: the run's limits, clamped to the day's rest. */
  acquire(runId: string, now: number, deadline: number): Promise<{ ok: true; steps: number; seconds: number } | { ok: false; reason: SlotRefusal }>;
  /** Gives both slots back and adds what the run used to the account's day. */
  release(runId: string, used: { steps: number; seconds: number }, now: number): Promise<void>;
}

/** The `AgentDO`'s session handle: the run id and its deadline, for the close alarm (C2.2); never page content. */
export interface BrowseHandle {
  opened(runId: string, deadline: number): Promise<void>;
  closed(runId: string): Promise<void>;
}

export interface BrowseRunDeps {
  runId: string;
  plan: Pick<AgentPlan, 'browseStepCap' | 'browseSecondsPerRun'>;
  slots: BrowseSlots;
  /** Reserves the run's browser seconds on the meter before the browser opens (C5.5); false refuses. */
  reserveSeconds(seconds: number): Promise<boolean>;
  driver(): BrowserAvailability;
  hosts: PrivateHostCheck;
  flags: BrowseDeps['flags'];
  log: (fields: Record<string, unknown>) => void;
  now: () => number;
  newRef?: () => string;
  payment?: PaymentCheck;
  handle?: BrowseHandle;
}

/** What a closed run used, for the meter and the day. */
export interface BrowseUse {
  steps: number;
  seconds: number;
}

export class BrowseRun implements AgentBrowseTool {
  readonly stepCap: number;
  readonly secondsPerRun: number;
  private session: BrowseSession | null = null;
  private refused = false;
  private stop_ = false;
  private openedAt = 0;
  private steps = 0;
  private done: BrowseUse | null = null;

  constructor(private readonly deps: BrowseRunDeps) {
    this.stepCap = deps.plan.browseStepCap;
    this.secondsPerRun = deps.plan.browseSecondsPerRun;
  }

  stopped(): boolean {
    return this.stop_;
  }

  /** Whether a browser is open now. */
  get open(): boolean {
    return this.session != null && !this.session.isClosed;
  }

  /** The person's stop or the kill switch: close the browser now; the loop ends the run `cancelled` (C2.4). */
  async stop(): Promise<void> {
    this.stop_ = true;
    await this.session?.close();
  }

  async step(args: unknown): Promise<BrowseStepResult> {
    if (this.stop_) return { ok: true, step: cancelledStep() };
    if (!this.session) {
      if (this.refused || this.done) return { ok: false, error: 'unavailable' };
      // A malformed call never opens a browser.
      const read = readBrowseAction(args);
      if (!read.ok) return { ok: false, error: read.reason };
      if (!(await this.start())) {
        this.refused = true;
        return { ok: false, error: 'unavailable' };
      }
    }
    this.steps += 1;
    return this.session!.step(args);
  }

  /** Slots, the meter, then the driver; any refusal gives back what was taken. */
  private async start(): Promise<boolean> {
    const d = this.deps;
    const now = d.now();
    const deadline = now + this.secondsPerRun * 1000;
    let slot;
    try {
      slot = await d.slots.acquire(d.runId, now, deadline);
    } catch (err) {
      d.log({ event: 'browse_open', outcome: 'unavailable', reason: err instanceof Error ? err.name : 'error' });
      return false;
    }
    if (!slot.ok) {
      d.log({ event: 'browse_open', outcome: slot.reason });
      return false;
    }
    const giveBack = () => d.slots.release(d.runId, { steps: 0, seconds: 0 }, d.now()).catch(() => undefined);
    if (!(await d.reserveSeconds(slot.seconds).catch(() => false))) {
      d.log({ event: 'browse_open', outcome: 'meter_refused' });
      await giveBack();
      return false;
    }
    const av = d.driver();
    if (!av.ok) {
      d.log({ event: 'browse_open', outcome: av.reason });
      await giveBack();
      return false;
    }
    this.session = new BrowseSession({
      driver: av.driver,
      hosts: d.hosts,
      flags: d.flags,
      log: d.log,
      now: d.now,
      newRef: d.newRef ?? randomRef,
      limits: { steps: slot.steps, seconds: slot.seconds },
      ...(d.payment ? { payment: d.payment } : {}),
    });
    this.openedAt = d.now();
    try {
      await d.handle?.opened(d.runId, this.openedAt + slot.seconds * 1000);
    } catch (err) {
      d.log({ event: 'browse_handle_failed', reason: err instanceof Error ? err.name : 'error' });
    }
    d.log({ event: 'browse_open', outcome: 'ok' });
    return true;
  }

  /** Whenever the run ends: close the browser, give the slots back with the day's use, clear the handle. Safe twice. */
  async close(): Promise<BrowseUse> {
    if (this.done) return this.done;
    if (!this.session) {
      this.done = { steps: 0, seconds: 0 };
      return this.done;
    }
    const d = this.deps;
    await this.session.close();
    const used = { steps: this.steps, seconds: Math.max(1, Math.ceil((d.now() - this.openedAt) / 1000)) };
    this.done = used;
    await d.slots.release(d.runId, used, d.now()).catch((err: unknown) => d.log({ event: 'browse_release_failed', reason: err instanceof Error ? err.name : 'error' }));
    await d.handle?.closed(d.runId).catch(() => undefined);
    return used;
  }
}

function cancelledStep(): BrowseStep {
  return { output: { blocked: 'cap' }, text: 'Stopped: the person stopped this run.', end: 'cancelled' };
}

/**
 * One line an earlier observation collapses to once a newer page arrives (C5.4): step, action, host, outcome. The host
 * is the redacted one the executor showed; the line never carries page text, typed text or a URL's path.
 */
export function browseSummary(step: number, args: unknown, s: BrowseStep): string {
  const action = typeof (args as { action?: unknown } | null)?.action === 'string' ? String((args as { action: string }).action).slice(0, 10) : 'action';
  const out = s.output;
  const host = 'host' in out ? out.host : null;
  const outcome = s.end ?? ('blocked' in out ? `blocked ${out.blocked}` : 'read');
  return `[browse step ${step}: ${action}${host ? ` on ${host}` : ''}: ${outcome}; page text no longer shown]`;
}
