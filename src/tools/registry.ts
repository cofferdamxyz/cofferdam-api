// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The tool registry (workspace build plan B3; decisions 0085 rule 6, 0106
 * rules 6, 12 and 19). One list of hand-written tools and one way to call
 * them, which the connector reaches over the service binding
 * (`entrypoint.ts`) and the console's chat will reach through `/v1/chat`.
 * Every call runs the same steps, in this order, so no caller can skip one:
 *
 *  1. the tool exists;
 *  2. the grant (`grants.ts` `checkGrant`): the tool's audience, the grant's
 *     expiry and the scope its mark needs; a person-scoped tool (`needsOwner`)
 *     also needs the agent's owner on the call (`ToolCall.owner`, an agent's
 *     own call only, set by the plane from the agent's object), else
 *     `owner_required`; the owner reaches the tool's context and nothing else;
 *  3. a draft called from a card answers `confirmation_required` until the
 *     person has confirmed it (0106 rule 19, the spec's rule for a tool that
 *     is not read-only); a read runs;
 *  4. the arguments: no address-like identifier anywhere (`identifiers.ts`),
 *     then the tool's own `inputSchema`;
 *  5. the signed-in caller's own rate limit, `tools:<subject>` on `WORK_RL`
 *     (the connector limits anonymous callers per IP and globally before the
 *     call reaches the plane);
 *  6. for a `model` tool: the plane-wide brake `tools:global` on `WORK_RL`
 *     (30 a minute, as `jobs:global`), the strict gateway outside development and the
 *     plane's AI budget (`AI_MONTHLY_BUDGET_USD`, `503 ai_budget_reached`
 *     on the routes), before any model call; a `none` tool skips both, since
 *     the AI limit stops only model work (0106 rule 12);
 *  7. the tool runs; its model calls are metered to `plane:global` whatever
 *     the outcome (TODO(B5): and to the company's meter, with the person's
 *     pseudonym and the source);
 *  8. the result: no address-like identifier anywhere, else it is withheld.
 *
 * The log line names the tool, the grant's kind, the outcome and the result's
 * size, never the arguments, the text or the grant's ids. TODO(E2): the audit
 * log of 0106 rule 6 (who, which connection, which tool, when, the size).
 */

import type { Env } from '../env.js';
import { envUsageStore } from '../routes/workGate.js';
import { monthOf, parseUsdMicro } from '../services/chatUsageStore.js';
import { createInference } from '../services/inference/index.js';
import { workUsageDeltas } from '../services/work/meter.js';
import { envWorkStores } from '../services/work/stores.js';
import { draftJob } from './draftJob.js';
import { explain } from './explain.js';
import { checkGrant, subjectOf } from './grants.js';
import { handOff } from './handOff.js';
import { findIdentifier } from './identifiers.js';
import { getPlan, getUnlocks, getUsage } from './ledger.js';
import { myJobs } from './myJobs.js';
import { myPayments } from './myPayments.js';
import { mySchedule } from './mySchedule.js';
import { violation } from './schema.js';
import type { ToolCall, ToolDef, ToolDeps, ToolDescriptor, ToolErrorCode, ToolOutcome, ToolResult } from './types.js';

/** Every tool, in the order a client lists them. */
export const TOOLS: readonly ToolDef<never, unknown>[] = [
  draftJob,
  explain,
  handOff,
  getUnlocks,
  getPlan,
  getUsage,
  mySchedule,
  myJobs,
  myPayments,
] as readonly ToolDef<never, unknown>[];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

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

export function describe(tool: ToolDef<never, unknown>): ToolDescriptor {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: { readOnlyHint: tool.mark === 'read', destructiveHint: false, idempotentHint: tool.mark === 'read', openWorldHint: false },
    mark: tool.mark,
    budget: tool.budget,
    card: tool.card,
  };
}

/** The agent's owner a call may carry: an agent's own call only, never a card's. */
const ownerOf = (call: Pick<ToolCall, 'owner' | 'via'>) => (call.via === 'card' ? undefined : call.owner);

/** The tools this caller may call, as a client is told about them; a person-scoped tool only with the agent's owner. */
export function listTools(call: Pick<ToolCall, 'grant' | 'owner' | 'via'>, now: number): ToolDescriptor[] {
  return TOOLS.filter((t) => checkGrant(call.grant, t, now).ok && (!t.needsOwner || ownerOf(call))).map(describe);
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

/** Step 6: whether a model may run now; an unreadable meter lets the call through, as on the Work routes. */
async function modelRefusal(env: Env, deps: ToolDeps): Promise<ToolErrorCode | null> {
  if (env.ENVIRONMENT !== 'development' && !env.AI_GATEWAY_ID) return 'unavailable';
  const budget = parseUsdMicro(env.AI_MONTHLY_BUDGET_USD);
  const store = deps.usageStore(env);
  if (budget == null || !store) return null;
  try {
    const row = await store.readGlobal(monthOf(deps.now()));
    if ((row?.estimatedMicroUsd ?? 0) >= budget) return 'ai_budget_reached';
  } catch (err) {
    deps.log({ event: 'tool_usage_read_failed', reason: err instanceof Error ? err.name : 'error' });
  }
  return null;
}

/** Step 7: the calls into the meter, through `waitUntil`. */
function meter(env: Env, deps: ToolDeps, outcome: ToolOutcome<unknown>): void {
  const calls = outcome.calls ?? [];
  if (!calls.length) return;
  const store = deps.usageStore(env);
  if (!store) return;
  const at = deps.now();
  const month = monthOf(at);
  const deltas = workUsageDeltas(calls, at, (fields) => deps.log(fields));
  if (!deltas.length) return;
  // TODO(B5): the company's meter (0106 rule 12): reserve before the call, settle after, attributed to the
  // company, the person's pseudonym and the source.
  deps.waitUntil(
    Promise.all(deltas.map((d) => store.recordGlobal(month, d))).catch((err) =>
      deps.log({ event: 'tool_usage_failed', reason: err instanceof Error ? err.name : 'error' }),
    ),
  );
}

/** One call, through every step of the module comment. */
export async function callTool(env: Env, deps: ToolDeps, name: string, args: unknown, call: ToolCall): Promise<ToolResult> {
  const tool = BY_NAME.get(name);
  const done = (result: ToolResult, extra: Record<string, unknown> = {}) => {
    deps.log({
      event: 'tool_call',
      tool: tool ? tool.name : 'unknown',
      grant: call.grant.kind,
      via: call.via ?? 'agent',
      status: result.status,
      ...(result.error ? { error: result.error } : {}),
      bytes: JSON.stringify(result.structuredContent ?? {}).length,
      ...extra,
    });
    return result;
  };
  if (!tool) return done(errorResult('unknown_tool', null));
  const card = tool.card;

  const allowed = checkGrant(call.grant, tool, deps.now());
  if (!allowed.ok) return done(errorResult(allowed.error, card));
  const owner = ownerOf(call);
  if (tool.needsOwner && !owner) return done(errorResult('owner_required', card));

  if (tool.mark === 'draft' && call.via === 'card' && call.confirmed !== true) {
    return done({
      status: 'confirmation_required',
      content: [{ type: 'text', text: `Confirm before Cofferdam runs ${tool.title.toLowerCase()}.` }],
      card,
    });
  }

  if (findIdentifier(args)) return done(errorResult('identifier_in_input', card));
  const bad = violation(tool.inputSchema, args ?? {});
  if (bad) return done(errorResult('bad_request', card, `The arguments do not fit the tool: ${bad}.`));

  if (call.grant.kind !== 'anonymous' && (await overLimit(env.WORK_RL, `tools:${subjectOf(call.grant)}`))) return done(errorResult('rate_limited', card));

  if (tool.budget === 'model') {
    // The plane-wide brake is for model work only, as `/v1/jobs` keeps `jobs:global`: every key on `WORK_RL` shares
    // its 30 a minute, too low to hold every cheap read of every caller (the connector limits those per IP and globally).
    if (await overLimit(env.WORK_RL, 'tools:global')) return done(errorResult('rate_limited', card));
    const refused = await modelRefusal(env, deps);
    if (refused) return done(errorResult(refused, card));
  }

  let outcome: ToolOutcome<unknown>;
  try {
    outcome = await tool.run({ env, deps, grant: call.grant, ...(owner ? { owner } : {}) }, (args ?? {}) as never);
  } catch (err) {
    deps.log({ event: 'tool_failed', tool: tool.name, reason: err instanceof Error ? err.name : 'error' });
    return done(errorResult('unavailable', card));
  }
  meter(env, deps, outcome);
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
  return done(result, { calls: outcome.calls?.length ?? 0 });
}
