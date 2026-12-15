// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Guards that keep a run from going off the rails, lifted from the Coworkers fork (`coworkers/src/agents/guards.ts`
 * at pin `8cc548b`; workspace decision 0133 rule 5: "lifted from the fork as they are"). Pure, so they test without a
 * Durable Object. `LoopGuard` and `TurnBudget` keep the fork's numbers and words; the result cap keeps its limit, on
 * the text of a tool result as the model sees it.
 */

/** Identical consecutive calls allowed before the guard blocks the next one. */
export const MAX_IDENTICAL_CALLS = 5;

/** JSON with sorted keys, so `{a, b}` and `{b, a}` are the same call. */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

/**
 * Stops a model that keeps making the exact same tool call. A call that differs in any argument resets the count, so
 * a retry with a fix is never blocked.
 */
export class LoopGuard {
  #last = '';
  #count = 0;

  reset(): void {
    this.#last = '';
    this.#count = 0;
  }

  /** Returns a block reason once the same call repeats too often. */
  check(toolName: string, input: unknown): string | null {
    const key = `${toolName}:${stableJson(input)}`;
    this.#count = key === this.#last ? this.#count + 1 : 1;
    this.#last = key;
    if (this.#count <= MAX_IDENTICAL_CALLS) return null;
    return `You have made this exact ${toolName} call ${MAX_IDENTICAL_CALLS} times in a row and it will not change the result. Stop retrying. Tell the user what you were trying to do, what came back, and what you need from them.`;
  }
}

/** Work this long without a word to the user and the bot is told to post one. */
export const UPDATE_AFTER_MS = 60_000;
/** Past this, the bot is told to stop exploring and report what it has. */
export const WRAP_UP_AFTER_MS = 3 * 60_000;
/** Past this, tools are switched off for the step: it has to answer. */
export const STOP_AFTER_MS = 5 * 60_000;

export type BudgetAction = { kind: 'update'; note: string } | { kind: 'wrap_up'; note: string } | { kind: 'stop'; note: string };

/** A budget's limits; a browsing run's stop is its plan's `browseSecondsPerRun` (workspace decision 0136 C5.1). */
export interface TurnBudgetLimits {
  stopAfterMs: number;
  wrapUpAfterMs: number;
}

/**
 * The browse `TurnBudget`'s limits: the stop at the run's wall clock, the wrap-up nudge a minute before it (never before
 * half of it), so a browsing run reports before the executor closes the browser at the same limit.
 */
export function browseBudgetLimits(secondsPerRun: number): TurnBudgetLimits {
  const stopAfterMs = Math.max(1, Math.floor(secondsPerRun)) * 1000;
  return { stopAfterMs, wrapUpAfterMs: Math.max(Math.floor(stopAfterMs / 2), stopAfterMs - 60_000) };
}

/** Keeps a run from going quiet or grinding on. Each nudge is given once per run. */
export class TurnBudget {
  readonly #stopAfterMs: number;
  readonly #wrapUpAfterMs: number;
  #startedAt: number | null = null;
  #lastUpdateAt = 0;
  #given = new Set<BudgetAction['kind']>();

  /** Without limits, the fork's five minutes and three; a browsing run passes `browseBudgetLimits`. */
  constructor(limits?: TurnBudgetLimits) {
    this.#stopAfterMs = limits?.stopAfterMs ?? STOP_AFTER_MS;
    this.#wrapUpAfterMs = limits?.wrapUpAfterMs ?? WRAP_UP_AFTER_MS;
  }

  start(now: number): void {
    this.#startedAt = now;
    this.#lastUpdateAt = now;
    this.#given.clear();
  }

  /** The bot wrote something the user can see. */
  spoke(now: number): void {
    this.#lastUpdateAt = now;
    this.#given.delete('update');
  }

  check(now: number): BudgetAction | null {
    if (this.#startedAt === null) return null;
    const worked = now - this.#startedAt;
    const minutes = Math.max(1, Math.round(worked / 60_000));
    if (worked >= this.#stopAfterMs && !this.#given.has('stop')) {
      this.#given.add('stop');
      return {
        kind: 'stop',
        note: `[From the app, not the user] You have worked ${minutes} minutes on this and tools are now off. Reply now with what you have: the answer so far (even partial, with its sources), what blocked you, and one line offering the next step you would take if they want you to keep going.`,
      };
    }
    if (worked >= this.#wrapUpAfterMs && !this.#given.has('wrap_up')) {
      this.#given.add('wrap_up');
      return {
        kind: 'wrap_up',
        note: `[From the app, not the user] You have worked ${minutes} minutes and the user is waiting. Do not start on new sources or approaches. Finish with at most one or two more calls, then give the result with what you have, say plainly what blocked you, and offer to keep going.`,
      };
    }
    if (now - this.#lastUpdateAt >= UPDATE_AFTER_MS && !this.#given.has('update')) {
      this.#given.add('update');
      return {
        kind: 'update',
        note: '[From the app, not the user] The user has seen nothing from you for over a minute. In this step, before any tool call, write one or two sentences: what you have found so far (or what is blocking you) and what you are trying next.',
      };
    }
    return null;
  }
}

/** Longest tool result the model sees, in characters. */
export const MAX_TOOL_RESULT_CHARS = 12_000;

/** A tool result as the model sees it: capped, with the fork's marker. */
export function capResult(text: string, max = MAX_TOOL_RESULT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[Truncated: this result had ${text.length} characters and only the first ${max} are shown. Narrow the request.]`;
}
