// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The tool layer's types (workspace build plan B3; decisions 0085 rule 6 and
 * 0106 rules 6 and 18). A tool is hand-written and typed: an input schema, an
 * output schema for its `structuredContent`, a mark (`read` or `draft`, never
 * `write`), a budget class and the card its result draws as. It takes the
 * caller's grant and checks it itself (`grants.ts`), because Code Mode, which
 * will call the same tools from generated code (build plan E6), authorizes
 * nothing.
 */

import type { Env } from '../env.js';
import type { ChatUsageStore } from '../services/chatUsageStore.js';
import type { Inference } from '../services/inference/index.js';
import type { WorkCall } from '../services/work/fields.js';
import type { WorkStores } from '../services/work/stores.js';
import type { Grant } from './grants.js';
import type { LedgerReader } from './ledger.js';
import type { PersonSources } from './person.js';
import type { JsonSchema } from './schema.js';

/**
 * What a tool may do. There is no `write`: an agent reads and drafts, and a
 * change, a signature or a value move becomes a hand-off to the app (0085's
 * ruling (b); 0106 rule 7).
 */
export const TOOL_MARKS = ['read', 'draft'] as const;
export type ToolMark = (typeof TOOL_MARKS)[number];

/**
 * What a call costs against the AI budget (0106 rule 12): `model` runs a model
 * of ours (it passes the plane's AI caps first and is metered after), `none`
 * runs none and counts only against the rate limit. The AI limit stops only
 * `model` tools.
 */
export type BudgetClass = 'model' | 'none';

/**
 * The card a tool's `structuredContent` draws as (build plan B2's catalogue;
 * the components live in `cofferdam-common`), or null for text only.
 */
export type CardType = 'job_draft' | 'matches' | 'unlock_balance' | 'plan_usage' | 'member' | 'grants' | 'hand_off' | 'invoice';

/** Who calls: the agent itself, or a card (an MCP Apps view's `tools/call`, 0106 rule 19). */
export type CallOrigin = 'agent' | 'card';

/** Who may call a tool: anyone (0085 phase 1: `draft_job` and `explain`), a signed-in caller, or one acting for a company. */
export type ToolAudience = 'anonymous' | 'signed_in' | 'company';

/**
 * Whose data a person-scoped tool reads (workspace decision 0133; the agents review's item 1): the agent's owner, set
 * by the plane from the agent's own object (`services/agents/execute.ts`), never from the model, the arguments or a
 * claim, and never on the grant. `root` is the account root the agent's object is named by; it stays on the plane: no
 * tool answers it, logs it or hands it to a model. `zone` and `locale` are the person's, sent by the app and kept with
 * the agent, so "today" and "this week" are theirs; null when the agent has none (then UTC).
 */
export interface ToolOwner {
  root: string;
  zone: string | null;
  locale: string | null;
}

export interface ToolCall {
  grant: Grant;
  /** The agent's owner, for an agent's own call only (`via: 'agent'`); a card's call never carries one. */
  owner?: ToolOwner;
  /** Who made the call (default `agent`). */
  via?: CallOrigin;
  /**
   * True when the person confirmed a draft called from a card (the host's
   * confirmation of a tool that is not read-only, 0106 rule 19). Read only
   * for `via: 'card'`.
   */
  confirmed?: boolean;
}

export interface ToolDeps {
  now(): number;
  /** The inference seam, or null when Workers AI is not bound. */
  inference(env: Env): Inference | null;
  /** The Work stores (`draft_job` reads the token registry). */
  stores(env: Env): WorkStores;
  /** The usage meter, or null when `CHAT_USAGE_DO` is not bound. */
  usageStore(env: Env): ChatUsageStore | null;
  /** The unlock ledger and plans (Session B, build plan B4 and D1), or null until it is wired. */
  ledger(env: Env): LedgerReader | null;
  /** The person-scoped reads (`person.ts`); absent, the env's (`envPersonSources`). */
  person?(env: Env): PersonSources;
  /** Work that may finish after the answer (the meter's writes). */
  waitUntil(p: Promise<unknown>): void;
  /** One JSON line: never arguments, text or a result's content. */
  log(fields: Record<string, unknown>): void;
}

/** What a tool's own code receives. */
export interface ToolContext {
  env: Env;
  deps: ToolDeps;
  grant: Grant;
  /** The agent's owner, only on an agent's own call; a person-scoped tool refuses without it. */
  owner?: ToolOwner;
}

/** A tool's own answer: its `structuredContent` and the text form for hosts with no cards. */
export type ToolOutcome<O> = ({ ok: true; value: O; text: string } | { ok: false; error: ToolErrorCode; message: string; reason?: string }) & {
  /** The hosted model calls the tool made, success or not, for the meter (a `model` tool's only). */
  calls?: readonly WorkCall[];
};

export type ToolErrorCode =
  // the call
  | 'unknown_tool'
  | 'bad_request'
  | 'identifier_in_input'
  | 'street_address'
  | 'text_refused'
  | 'refused'
  // the grant
  | 'grant_unverified'
  | 'not_allowed'
  | 'scope_missing'
  | 'grant_expired'
  | 'company_required'
  | 'owner_required'
  // limits
  | 'rate_limited'
  | 'ai_budget_reached'
  // the plane
  | 'unavailable'
  | 'not_built'
  | 'output_withheld';

export interface ToolDef<I = unknown, O = unknown> {
  name: string;
  title: string;
  /** What the tool does, for the agent, and what it never does (a test holds every tool to a "never" sentence). */
  description: string;
  mark: ToolMark;
  budget: BudgetClass;
  card: CardType | null;
  audience: ToolAudience;
  /**
   * True for a tool that reads the person's own data (`my_schedule`, `my_jobs`, `my_payments`): it is listed and run
   * only for a call that carries the agent's owner (`ToolCall.owner`), and refuses `owner_required` otherwise.
   */
  needsOwner?: true;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  run(ctx: ToolContext, input: I): Promise<ToolOutcome<O>>;
}

/** What a client is told about a tool (MCP's `tools/list` entry, before the connector adds its `_meta.ui`). */
export interface ToolDescriptor {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  annotations: { readOnlyHint: boolean; destructiveHint: false; idempotentHint: boolean; openWorldHint: false };
  mark: ToolMark;
  budget: BudgetClass;
  card: CardType | null;
}

/**
 * A call's answer, in MCP's shape (`content`, `structuredContent`, `isError`)
 * plus the plane's own `status`, `error` and `card`.
 */
export interface ToolResult {
  status: 'ok' | 'error' | 'confirmation_required';
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: true;
  error?: ToolErrorCode;
  reason?: string;
  card: CardType | null;
}
