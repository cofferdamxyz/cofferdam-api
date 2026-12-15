// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The session a tool call runs in (workspace decision 0134 rule 3): who called (`via`), for which consumer, with which
 * grant, for whose data (`owner`), in the foreground or a background run, and under which per-run budget. Only plane
 * code builds a session, one builder per consumer; the owner comes from the plane's own records (an agent's object, the
 * signed-in account's root, a connection record after E2), never from a claim, the arguments, a model or generated
 * code. A session is a host-side value: nothing of it but the tools it may call reaches a model or a sandbox.
 */

import type { CallOrigin, Grant } from '@cofferdam/tools';

import type { ToolCall, ToolOwner } from './types.js';

/** The plane's consumers of the one tool surface (rule 1); a routine is an `agent` session with `background: true`. */
export const TOOL_CONSUMERS = ['agent', 'chat', 'connector', 'console'] as const;
export type ToolConsumer = (typeof TOOL_CONSUMERS)[number];

/**
 * Per-run caps (rule 4), enforced in the gateway on every call made in the session: calls, model-tool calls and the
 * total characters of the results that leave. Each slot is taken before the call awaits anything, so calls made in
 * parallel cannot pass a cap together; past a cap the call answers `run_limit` and nothing runs. The counts live on the
 * object, so one budget is one run: build a fresh one for each run.
 */
export interface RunBudget {
  readonly maxCalls: number;
  readonly maxModelCalls: number;
  readonly maxOutputChars: number;
  calls: number;
  modelCalls: number;
  outputChars: number;
}

export interface RunLimits {
  maxCalls: number;
  maxModelCalls: number;
  maxOutputChars: number;
}

/**
 * Development's caps until the agent eval's DeepSeek cost measurement sets them (decision 0134 rule 4, question 4: 12
 * inner calls and 1 model tool per run).
 */
export const DEFAULT_RUN_LIMITS: RunLimits = { maxCalls: 12, maxModelCalls: 1, maxOutputChars: 48_000 };

export function newRunBudget(limits: RunLimits = DEFAULT_RUN_LIMITS): RunBudget {
  return { ...limits, calls: 0, modelCalls: 0, outputChars: 0 };
}

export interface ToolSession {
  grant: Grant;
  /** Whose data a person-scoped tool reads; absent, such a tool is neither listed nor run. Never on a card's call. */
  owner?: ToolOwner;
  via: CallOrigin;
  /** A routine's run: nobody to ask, so no draft is listed or run. */
  background: boolean;
  consumer: ToolConsumer;
  /**
   * The run's caps, or null when the caller caps the run itself: an agent's direct tool calls are bounded by its
   * loop (the step cap, `MAX_CALLS_PER_STEP`, the loop guard); a Code Mode run always carries one.
   */
  budget: RunBudget | null;
  /** True when the person confirmed a draft called from a card (0106 rule 19); read only for `via: 'card'`. */
  confirmed?: boolean;
  /**
   * The gated tools this session was opened with (`gateway.ts` `GATED_TOOLS`: `web_read` while `WEB_READ` is on and
   * the person's plan has `webSearch`); absent or empty, none is listed or run. Only the plane's
   * builders set it, from the flag and the plan, never from a model, an argument or a claim.
   */
  gated?: readonly string[];
}

/** The ten-minute grant an agent's calls carry (decision 0133): the person's read scope, no company, never an address. */
const AGENT_GRANT_MS = 10 * 60_000;

/**
 * The grant an agent's tool calls carry: the person's read scope only, no company, never an address. Its `personId`
 * names the agent, not the person: whose data a person-scoped tool reads is the session's owner, never the grant, so
 * no grant or log line carries the account root.
 */
export function agentGrant(agentId: string, now: number): Grant {
  return { kind: 'person', personId: `agent:${agentId}`, companyAnchor: null, role: null, scopes: ['read'], expiresAt: now + AGENT_GRANT_MS };
}

/** A plane agent's session (Coffy, a template, a routine): its owner from the agent's own object (`execute.ts`). */
export function agentSession(o: {
  agentId: string;
  now: number;
  owner: ToolOwner | null;
  background?: boolean;
  budget?: RunBudget | null;
  gated?: readonly string[];
}): ToolSession {
  return {
    grant: agentGrant(o.agentId, o.now),
    ...(o.owner?.root ? { owner: { ...o.owner } } : {}),
    via: 'agent',
    background: o.background === true,
    consumer: 'agent',
    budget: o.budget ?? null,
    ...(o.gated?.length ? { gated: [...o.gated] } : {}),
  };
}

/**
 * The hosted chat's session (decision 0134 rule 5b, phase 2): a person grant with read and draft, ten minutes, the
 * owner `accountRootOf(account)` as the route resolved it, and the zone and locale the request carries. The person's
 * pseudonym on the grant is the caller's to give (never an address).
 */
export function chatSession(o: { personId: string; now: number; owner: ToolOwner; budget?: RunBudget | null; gated?: readonly string[] }): ToolSession {
  return {
    grant: { kind: 'person', personId: o.personId, companyAnchor: null, role: null, scopes: ['read', 'draft'], expiresAt: o.now + AGENT_GRANT_MS },
    owner: { ...o.owner },
    via: 'chat',
    background: false,
    consumer: 'chat',
    budget: o.budget ?? null,
    ...(o.gated?.length ? { gated: [...o.gated] } : {}),
  };
}

/**
 * The connector's session (`entrypoint.ts`): the grant the plane resolved from the claim, a card's call (`via:
 * 'card'`, confirmed only when it says exactly true) or the connector's own. No owner until E2 resolves one from the
 * connection record.
 */
export function connectorSession(grant: Grant, options: { via?: unknown; confirmed?: unknown } = {}): ToolSession {
  const card = options.via === 'card';
  return {
    grant,
    via: card ? 'card' : 'connector',
    background: false,
    consumer: 'connector',
    budget: null,
    ...(card && options.confirmed === true ? { confirmed: true } : {}),
  };
}

/** The session a loose `ToolCall` stands for: via `agent` when it names none, foreground, no run budget. */
export function sessionOf(call: ToolCall | ToolSession): ToolSession {
  if ('consumer' in call) return call;
  const via = call.via ?? 'agent';
  return {
    grant: call.grant,
    ...(call.owner ? { owner: call.owner } : {}),
    via,
    background: call.background === true,
    consumer: via === 'chat' ? 'chat' : via === 'card' ? 'connector' : 'agent',
    budget: null,
    ...(call.confirmed === true ? { confirmed: true } : {}),
  };
}
