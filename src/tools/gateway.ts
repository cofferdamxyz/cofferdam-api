// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The one gateway to the tools (workspace build plan B3; decisions 0085 rule 6, 0106 rules 6, 12, 18 and 19, 0134
 * rules 1 and 3). Every consumer reaches a tool here and nowhere else: the plane's agents and the hosted chat in
 * process, the connector and the console over the service binding (`entrypoint.ts`), Code Mode for each inner call.
 * Each tool is a spec of `@cofferdam/tools`' catalogue paired with its runner (`run/index.ts`); the spec is what a
 * consumer is told, the runner what only the plane can do.
 *
 * `list(session)` answers the tools the session may call with the contract's version and their hash. `call(session,
 * name, args)` runs the same steps, in this order, so no caller can skip one:
 *
 *  1. the tool exists;
 *  2. the session's run budget, when it has one: a call slot, and a model slot for a `model` tool, taken before the
 *     call awaits anything (`run_limit` past a cap);
 *  3. the grant (`checkGrant`): the tool's audience, the grant's expiry and the scope its mark needs; a person-scoped
 *     tool (`needsOwner`) also needs the session's owner, else `owner_required`; a card's call never carries one; the
 *     owner reaches the runner's context and nothing else;
 *  4. the policy (`policy.ts`): a background session never runs a draft;
 *  5. a draft called from a card answers `confirmation_required` until the person has confirmed it (0106 rule 19);
 *  6. the arguments: no address-like identifier anywhere (`findIdentifier`), then the spec's `inputSchema`;
 *  7. the caller's rate limit on `WORK_RL`, keyed on the account root when the session has an owner (so N agents or N
 *     chat sessions of one person share it), else on the grant's subject; an anonymous grant is limited by the
 *     connector per IP and globally;
 *  8. for a `model` tool: the plane-wide brake `tools:global` on `WORK_RL`, the strict gateway outside development and
 *     the plane's AI budget for the owner's side (`chatUsageStore.ts` `globalBudget`), before any model call; a `none`
 *     tool skips both;
 *  9. the runner; its model calls are metered to that side's plane-wide row and, with an owner, to the person's account,
 *     whatever the outcome (TODO(B5): a company grant's meter once the ledger has one);
 * 10. the result: no address-like identifier anywhere, else it is withheld; then the run budget's output characters.
 *
 * The log line names the tool, the grant's kind, the origin, the consumer, the outcome and the result's size, never the
 * arguments, the text, the grant's ids or the owner. TODO(E2): the audit log of 0106 rule 6.
 */

import {
  CATALOGUE,
  catalogueHash,
  checkGrant,
  CONTRACT_VERSION,
  describeSpec,
  findIdentifier,
  subjectOf,
  violation,
  type AnyToolSpec,
  type ToolDescriptor,
  type ToolErrorCode,
  type ToolList,
  type ToolResult,
} from '@cofferdam/tools';
import { cardTypeOf } from '@cofferdam/tools/spec';
import { getAddress, isAddress } from 'viem';

import type { Env } from '../env.js';
import { envUsageStore } from '../routes/workGate.js';
import { primeDevPro, sideOf } from '../services/agents/plans.js';
import { globalBudget, globalSpent, monthOf } from '../services/chatUsageStore.js';
import { createInference } from '../services/inference/index.js';
import { workUsageDeltas } from '../services/work/meter.js';
import { envWorkStores } from '../services/work/stores.js';
import { policyFor } from './policy.js';
import { WEB_SPECS } from '../services/web/contract.js';
import { GATED_RUNNERS, RUNNERS } from './run/index.js';
import { sessionOf, type ToolSession } from './sessions.js';
import type { ToolCall, ToolDef, ToolDeps, ToolOutcome } from './types.js';

/** A spec with its runner, as the gateway holds it (`runners`: the catalogue's, or the gated ones). */
export function toolDef(spec: AnyToolSpec, runners: Readonly<Record<string, ToolDef['run']>> = RUNNERS): ToolDef<never, unknown> {
  const run = runners[spec.name];
  if (!run) throw new Error(`no runner for the tool ${spec.name}`);
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    mark: spec.mark,
    budget: spec.budget,
    card: cardTypeOf(spec.card),
    audience: spec.audience,
    ...(spec.needsOwner ? { needsOwner: true as const } : {}),
    inputSchema: spec.inputSchema,
    outputSchema: spec.outputSchema,
    spec,
    run,
  };
}

/** Every tool, in the catalogue's order. */
export const TOOLS: readonly ToolDef<never, unknown>[] = CATALOGUE.map((s) => toolDef(s));

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/**
 * The gated tools the gateway can run (`run/index.ts` `GATED_RUNNERS` with the plane's copies of their specs): never
 * listed or run unless the session was opened with them (`ToolSession.gated`, set by the plane's builders from a flag
 * and the plan). Today `web_read` (`WEB_READ`); `browse` is driven by the agents' loop, not here.
 */
export const GATED_TOOLS: readonly ToolDef<never, unknown>[] = WEB_SPECS.map((s) => toolDef(s, GATED_RUNNERS));
const GATED_BY_NAME = new Map(GATED_TOOLS.map((t) => [t.name, t]));

/** The tool of a name, or undefined; a gated tool's too (its mark and title, for the policy and the card). */
export function toolOf(name: string): ToolDef<never, unknown> | undefined {
  return BY_NAME.get(name) ?? GATED_BY_NAME.get(name);
}

/** The tools a session may see: the catalogue's, then the gated ones it was opened with. */
function toolsFor(session: Pick<ToolSession, 'gated'>): readonly ToolDef<never, unknown>[] {
  const gated = session.gated?.length ? GATED_TOOLS.filter((t) => session.gated!.includes(t.name)) : [];
  return gated.length ? [...TOOLS, ...gated] : TOOLS;
}

/** The tool a call in the session names: a catalogue tool, or a gated one the session was opened with. */
function sessionTool(session: Pick<ToolSession, 'gated'>, name: string): ToolDef<never, unknown> | undefined {
  return BY_NAME.get(name) ?? (session.gated?.includes(name) ? GATED_BY_NAME.get(name) : undefined);
}

export const toolLog = (fields: Record<string, unknown>) => console.log(JSON.stringify(fields));

export const defaultToolDeps = (waitUntil: (p: Promise<unknown>) => void): ToolDeps => ({
  now: () => Date.now(),
  inference: (env) => createInference(env),
  stores: envWorkStores,
  usageStore: envUsageStore,
  // TODO(B4/D1): the ledger's reader over the enterprise Postgres, once branch `cofferdam-ai/ledger` lands.
  ledger: () => null,
  waitUntil,
  log: toolLog,
});

/** What a client is told about a tool: MCP's `tools/list` entry. */
export function describe(tool: Pick<ToolDef, 'spec'>): ToolDescriptor {
  return describeSpec(tool.spec);
}

/** The owner a session's call may use: never a card's. */
const ownerOf = (session: Pick<ToolSession, 'owner' | 'via'>) => (session.via === 'card' ? undefined : session.owner);

/** Whether the session may call the tool (the grant, the owner and the background rule); the steps `call` runs first. */
function offeredTo(session: ToolSession, tool: ToolDef<never, unknown>, now: number): boolean {
  return checkGrant(session.grant, tool, now).ok && (!tool.needsOwner || Boolean(ownerOf(session))) && !(session.background && tool.mark === 'draft');
}

/** The specs the session may call, in the catalogue's order: what `list` and `describeSurface` describe. */
export function offeredSpecs(call: ToolCall | ToolSession, now: number): AnyToolSpec[] {
  const session = sessionOf(call);
  return toolsFor(session).filter((t) => offeredTo(session, t, now)).map((t) => t.spec);
}

/** `list(session)` (rule 1): the contract's version, the hash of the specs listed and their descriptors. */
export function list(call: ToolCall | ToolSession, now: number): ToolList {
  const specs = offeredSpecs(call, now);
  return { version: CONTRACT_VERSION, hash: catalogueHash(specs), tools: specs.map(describeSpec) };
}

/** The descriptors alone, as the first callers read them (`registry.ts`' `listTools`). */
export function listTools(call: ToolCall | ToolSession, now: number): ToolDescriptor[] {
  return list(call, now).tools;
}

const MESSAGES: Partial<Record<ToolErrorCode, string>> = {
  unknown_tool: 'There is no such Cofferdam tool.',
  identifier_in_input: 'Cofferdam tools never take an address, a nullifier or another long identifier; leave it out.',
  not_allowed: 'Sign in to Cofferdam to use this tool.',
  scope_missing: 'This connection may not use this tool.',
  grant_expired: 'This connection has expired; sign in again.',
  company_required: 'This tool reads a company’s figures; sign in for a company.',
  owner_required: 'This tool reads the person’s own data; it runs only inside their agent.',
  rate_limited: 'Too many requests; retry shortly.',
  run_limit: 'This run has used all the calls it may make; answer with what you have.',
  ai_budget_reached: 'Cofferdam’s AI is at its limit for now; tools that run no model still work.',
  unavailable: 'Cofferdam could not do this just now; try again shortly.',
  output_withheld: 'Cofferdam withheld this answer.',
};

function errorResult(error: ToolErrorCode, card: ToolResult['card'], message?: string, reason?: string): ToolResult {
  return {
    status: 'error',
    content: [{ type: 'text', text: message ?? MESSAGES[error] ?? 'The request could not be done.' }],
    isError: true,
    error,
    ...(reason ? { reason } : {}),
    card,
  };
}

/** A missing binding or a binding error never blocks (as on the Work routes). */
async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    const { success } = await rl.limit({ key });
    return !success;
  } catch {
    return false;
  }
}

/**
 * The rate-limit key of a session (rule 3): the account root when it has an owner, so every agent and chat session of
 * one person shares one bucket; else the grant's subject. The key goes to the limiter only, never to a log line.
 */
export function rateKeyOf(session: Pick<ToolSession, 'grant' | 'owner' | 'via'>): string {
  const owner = ownerOf(session);
  return owner ? `tools:account:${owner.root.toLowerCase()}` : `tools:${subjectOf(session.grant)}`;
}

/**
 * Step 8: whether a model may run now, by the brake of the owner's side (free without an owner); an unreadable meter lets
 * the call through, as on the Work routes. Primes the plan for `meter`.
 */
async function modelRefusal(env: Env, deps: ToolDeps, owner: ToolSession['owner']): Promise<ToolErrorCode | null> {
  if (env.ENVIRONMENT !== 'development' && !env.AI_GATEWAY_ID) return 'unavailable';
  await primeDevPro(env);
  const budget = globalBudget(env, sideOf(env, owner?.root));
  const store = deps.usageStore(env);
  if (budget.limit == null || !store) return null;
  try {
    if ((await globalSpent(store, monthOf(deps.now()), budget)) >= budget.limit) return 'ai_budget_reached';
  } catch (err) {
    deps.log({ event: 'tool_usage_read_failed', reason: err instanceof Error ? err.name : 'error' });
  }
  return null;
}

/**
 * Step 9: the runner's model calls into the meter, through `waitUntil`: the owner's side's plane-wide row always (free without
 * an owner) and, with an owner, the person's account row (closing TODO(B5) for persons; the account as the chat and Work routes key it, its root).
 */
function meter(env: Env, deps: ToolDeps, outcome: ToolOutcome<unknown>, owner: ToolSession['owner']): void {
  const calls = outcome.calls ?? [];
  if (!calls.length) return;
  const store = deps.usageStore(env);
  if (!store) return;
  const at = deps.now();
  const month = monthOf(at);
  const deltas = workUsageDeltas(calls, at, (fields) => deps.log(fields));
  if (!deltas.length) return;
  const account = owner && isAddress(owner.root, { strict: false }) ? getAddress(owner.root) : null;
  const side = sideOf(env, owner?.root);
  // TODO(B5): a company grant's meter (0106 rule 12): reserve before the call, settle after, attributed to the company,
  // the person's pseudonym and the source.
  deps.waitUntil(
    Promise.all(deltas.flatMap((d) => [store.recordGlobal(month, d, side), ...(account ? [store.record(account, month, d)] : [])])).catch((err) =>
      deps.log({ event: 'tool_usage_failed', reason: err instanceof Error ? err.name : 'error' }),
    ),
  );
}

/** A plane-owned hiring read shares the draft tool's grant, spend brakes and meter. */
export async function meteredHiringRead<T>(
  env: Env, deps: ToolDeps, session: ToolSession,
  read: () => Promise<{ value: T; calls?: ToolOutcome<unknown>['calls'] }>,
): Promise<T | null> {
  const owner = ownerOf(session);
  const budget = session.budget;
  if (session.via !== 'chat' || session.background || session.grant.kind !== 'person' ||
      !owner || !session.grant.scopes.includes('read') || session.grant.expiresAt <= deps.now() || !budget || budget.calls >= budget.maxCalls ||
      budget.modelCalls >= budget.maxModelCalls || !env.AI_GATEWAY_ID?.trim()) return null;
  budget.calls++;
  budget.modelCalls++;
  if (await overLimit(env.WORK_RL, rateKeyOf(session)) || await overLimit(env.WORK_RL, 'tools:global') ||
      await modelRefusal(env, deps, owner)) return null;
  const result = await read();
  meter(env, deps, { ok: true, value: null, text: '', calls: result.calls }, owner);
  return result.value;
}

/** The size of what a result hands its caller, for the run budget: its text and its structured content. */
const resultChars = (r: ToolResult) => r.content.reduce((n, c) => n + c.text.length, 0) + (r.structuredContent ? JSON.stringify(r.structuredContent).length : 0);

/** `call(session, name, args)` (rule 1): one call, through every step of the module comment. */
export async function call(env: Env, deps: ToolDeps, input: ToolCall | ToolSession, name: string, args: unknown): Promise<ToolResult> {
  const session = sessionOf(input);
  const tool = sessionTool(session, name);
  const done = (result: ToolResult, extra: Record<string, unknown> = {}) => {
    deps.log({
      event: 'tool_call',
      tool: tool ? tool.name : 'unknown',
      grant: session.grant.kind,
      via: session.via,
      consumer: session.consumer,
      status: result.status,
      ...(result.error ? { error: result.error } : {}),
      bytes: JSON.stringify(result.structuredContent ?? {}).length,
      ...extra,
    });
    return result;
  };
  if (!tool) return done(errorResult('unknown_tool', null));
  const card = tool.card;

  // Step 2, before the first await: a slot taken here is taken even when a later step refuses, as a run's attempt.
  const budget = session.budget;
  if (budget) {
    if (budget.calls >= budget.maxCalls) return done(errorResult('run_limit', card));
    if (tool.budget === 'model' && budget.modelCalls >= budget.maxModelCalls) return done(errorResult('run_limit', card));
    budget.calls += 1;
    if (tool.budget === 'model') budget.modelCalls += 1;
  }

  const allowed = checkGrant(session.grant, tool, deps.now());
  if (!allowed.ok) return done(errorResult(allowed.error, card));
  const owner = ownerOf(session);
  if (tool.needsOwner && !owner) return done(errorResult('owner_required', card));

  if (policyFor(session, tool.name, offeredTo(session, tool, deps.now())) === 'block') {
    return done(errorResult('not_allowed', card, 'A scheduled run never drafts anything; the person does that in the Cofferdam app.'));
  }

  if (tool.mark === 'draft' && session.via === 'card' && session.confirmed !== true) {
    return done({
      status: 'confirmation_required',
      content: [{ type: 'text', text: `Confirm before Cofferdam runs ${tool.title.toLowerCase()}.` }],
      card,
    });
  }

  if (findIdentifier(args)) return done(errorResult('identifier_in_input', card));
  const bad = violation(tool.inputSchema, args ?? {});
  if (bad) return done(errorResult('bad_request', card, `The arguments do not fit the tool: ${bad}.`));

  if (session.grant.kind !== 'anonymous' && (await overLimit(env.WORK_RL, rateKeyOf(session)))) return done(errorResult('rate_limited', card));

  if (tool.budget === 'model') {
    // The plane-wide brake is for model work only, as `/v1/jobs` keeps `jobs:global`: every key on `WORK_RL` shares
    // its 30 a minute, too low to hold every cheap read of every caller (the connector limits those per IP and globally).
    if (await overLimit(env.WORK_RL, 'tools:global')) return done(errorResult('rate_limited', card));
    const refused = await modelRefusal(env, deps, owner);
    if (refused) return done(errorResult(refused, card));
  }

  let outcome: ToolOutcome<unknown>;
  try {
    outcome = await tool.run({ env, deps, grant: session.grant, ...(owner ? { owner } : {}) }, (args ?? {}) as never);
  } catch (err) {
    deps.log({ event: 'tool_failed', tool: tool.name, reason: err instanceof Error ? err.name : 'error' });
    return done(errorResult('unavailable', card));
  }
  meter(env, deps, outcome, owner);
  if (!outcome.ok) return done(errorResult(outcome.error, card, outcome.message, outcome.reason), { calls: outcome.calls?.length ?? 0 });

  const result: ToolResult = {
    status: 'ok',
    content: [{ type: 'text', text: outcome.text }],
    structuredContent: outcome.value as Record<string, unknown>,
    card,
  };
  if (findIdentifier(result)) {
    deps.log({ event: 'tool_output_withheld', tool: tool.name });
    return done(errorResult('output_withheld', card));
  }
  if (budget) {
    const size = resultChars(result);
    if (budget.outputChars + size > budget.maxOutputChars) return done(errorResult('run_limit', card), { calls: outcome.calls?.length ?? 0 });
    budget.outputChars += size;
  }
  return done(result, { calls: outcome.calls?.length ?? 0 });
}

/** One call in the first callers' argument order (`registry.ts`' `callTool`): the same steps as `call`. */
export function callTool(env: Env, deps: ToolDeps, name: string, args: unknown, input: ToolCall | ToolSession): Promise<ToolResult> {
  return call(env, deps, input, name, args);
}
