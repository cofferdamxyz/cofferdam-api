// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The plane's half of the tool layer's types (workspace build plan B3; decisions 0085 rule 6, 0106 rules 6 and 18,
 * 0134 rules 2 and 3). The contract every consumer shares (`ToolMark`, `BudgetClass`, `CardType`, `CallOrigin`,
 * `ToolAudience`, `ToolErrorCode`, `ToolDescriptor`, `ToolResult`, `ToolSpec`) is `@cofferdam/tools`, re-exported
 * here; what stays on the plane is what no consumer may name: the owner a person-scoped tool reads for, the deps and
 * context a runner gets, a runner's own answer and the session a call runs in (`sessions.ts`).
 *
 * A tool is a spec (the package's catalogue) plus its runner (`run/`, keyed by the spec's name). It takes the caller's
 * grant and checks it in the gateway (`gateway.ts`), because Code Mode, which calls the same tools from generated code
 * (decision 0134 rule 4), authorizes nothing.
 */

import type { HirePlan } from '../services/work/hire.js';
import type { AnyToolSpec, CallOrigin, CardType, Grant, ToolErrorCode } from '@cofferdam/tools';

import type { Env } from '../env.js';
import type { ChatUsageStore } from '../services/chatUsageStore.js';
import type { AgentBrowseTool } from '../services/browse/agentBrowse.js';
import type { Inference } from '../services/inference/index.js';
import type { WorkCall } from '../services/work/fields.js';
import type { WorkStores } from '../services/work/stores.js';
import type { LedgerReader } from './run/ledger.js';
import type { PersonSources } from './run/personSources.js';

export { TOOL_MARKS } from '@cofferdam/tools';
export type { BudgetClass, CallOrigin, CardType, ToolAudience, ToolDescriptor, ToolErrorCode, ToolMark, ToolResult } from '@cofferdam/tools';

/**
 * Whose data a person-scoped tool reads (workspace decision 0133; the agents review's item 1): the session's owner,
 * set by the plane from its own records (an agent's object, `accountRootOf` of a signed-in account; `sessions.ts`),
 * never from the model, the arguments, a claim or generated code, and never on the grant. `root` is the account root;
 * it stays on the plane: no tool answers it, logs it or hands it to a model, and it is not a type the package names.
 * `zone` and `locale` are the person's, so "today" and "this week" are theirs; null when the session has none (then UTC).
 */
export interface ToolOwner {
  root: string;
  zone: string | null;
  locale: string | null;
  /**
   * Ephemeral one-time addresses the phone holds for this turn only (decisions 0059/0086):
   * never persisted, never logged, and never passed to any model or tool result.
   */
  extraAccounts?: readonly string[];
}

/**
 * The loose shape the first callers built (`registry.ts`' `callTool`, the tests): every field but the grant optional.
 * The gateway reads it as a session with the defaults of `sessions.ts` `sessionOf` (via `agent`, foreground, no run
 * budget).
 */
export interface ToolCall {
  grant: Grant;
  /** The session's owner, for a call of the plane's own (`via: 'agent'`, `'chat'`, `'code'`); a card's call never carries one. */
  owner?: ToolOwner;
  /** Who made the call (default `agent`). */
  via?: CallOrigin;
  /** A background run (a routine): no drafts, nobody to ask (default false). */
  background?: boolean;
  /**
   * True when the person confirmed a draft called from a card (the host's
   * confirmation of a tool that is not read-only, 0106 rule 19). Read only
   * for `via: 'card'`.
   */
  confirmed?: boolean;
}

export interface ToolDeps {
  /** Internal handoff to the authenticated hiring host. Never serialized. */
  observeHiringPlan?: (plan: HirePlan) => void;
  now(): number;
  /** The inference seam, or null when Workers AI is not bound. */
  inference(env: Env): Inference | null;
  /** The Work stores (`draft_job` reads the token registry). */
  stores(env: Env): WorkStores;
  /** The usage meter, or null when `CHAT_USAGE_DO` is not bound. */
  usageStore(env: Env): ChatUsageStore | null;
  /** The unlock ledger and plans (Session B, build plan B4 and D1), or null until it is wired. */
  ledger(env: Env): LedgerReader | null;
  /** The person-scoped reads (`run/personSources.ts`); absent, the env's (`envPersonSources`). */
  person?(env: Env): PersonSources;
  /**
   * The run's browser (workspace decision 0136), for `browse`'s runner (`run/browse.ts`); absent or null outside a
   * browsing run, so `browse` answers `unavailable`. Never set while `COMPUTER_USE` is off.
   */
  browse?(): AgentBrowseTool | null;
  /**
   * The fetch `web_read` uses for its DNS-over-HTTPS host check (`services/web/run.ts`); absent, the
   * global one. The tests pass a fake, so no test reaches the network.
   */
  fetch?: typeof fetch;
  /** Work that may finish after the answer (the meter's writes). */
  waitUntil(p: Promise<unknown>): void;
  /** One JSON line: never arguments, text or a result's content. */
  log(fields: Record<string, unknown>): void;
}

/** What a runner receives. */
export interface ToolContext {
  env: Env;
  deps: ToolDeps;
  grant: Grant;
  /** The session's owner, only on a call of the plane's own; a person-scoped tool refuses without it. */
  owner?: ToolOwner;
}

/** A runner's own answer: its `structuredContent` and the text form for hosts with no cards. */
export type ToolOutcome<O> = ({ ok: true; value: O; text: string } | { ok: false; error: ToolErrorCode; message: string; reason?: string }) & {
  /** The hosted model calls the tool made, success or not, for the meter (a `model` tool's only). */
  calls?: readonly WorkCall[];
};

/** A tool's executor (decision 0134 rule 3): today's `run()` body, keyed by its spec's name in `run/index.ts`. */
export type ToolRunner<I = unknown, O = unknown> = (ctx: ToolContext, input: I) => Promise<ToolOutcome<O>>;

/**
 * A spec paired with its runner, as the gateway holds it: the spec's fields, its card by name (`job_draft`, as MCP
 * descriptors and results carry it) and its runner. `spec` is the package's own object.
 */
export interface ToolDef<I = unknown, O = unknown> {
  name: string;
  title: string;
  /** What the tool does, for the agent, and what it never does (a test holds every tool to a "never" sentence). */
  description: string;
  mark: AnyToolSpec['mark'];
  budget: AnyToolSpec['budget'];
  card: CardType | null;
  audience: AnyToolSpec['audience'];
  /**
   * True for a tool that reads the person's own data (`my_schedule`, `my_jobs`, `my_payments`): it is listed and run
   * only for a session that carries an owner, and refuses `owner_required` otherwise.
   */
  needsOwner?: true;
  inputSchema: AnyToolSpec['inputSchema'];
  outputSchema: AnyToolSpec['outputSchema'];
  spec: AnyToolSpec;
  run(ctx: ToolContext, input: I): Promise<ToolOutcome<O>>;
}
