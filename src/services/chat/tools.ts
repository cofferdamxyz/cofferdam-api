// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The hosted chat's tool step (workspace decision 0134 rule 5 (b), phase 2): what a `lookup` turn is offered and how
 * its model is told to use it. The loop is the agents' (`services/agents/run.ts` `runAgent`, on the op `chat-tool`);
 * the tools are the gateway's, in the chat's own session (`tools/sessions.ts` `chatSession`: a person grant, the owner
 * `accountRootOf(account)` as the route resolved it, the zone and locale the request carries), each call passing the
 * Code Mode layer as one direct gateway call (`CODEMODE` stays off for `chat-tool`, so no sandbox is built).
 *
 *  - **Thinking** (DeepSeek V4.1 Flash): the read tools `my_payments`, `my_schedule`, `my_jobs`, `explain` and
 *    `hand_off`, up to `CHAT_TOOL_LIMITS.thinking`.
 *  - **Ordinary** (Gemma 4 26B): a restricted read step (ruled, question 5): the three `my_*` reads only and at most two
 *    calls a turn, never Code Mode.
 *  - **Both**, with `WEB_READ` on and a plan with `webSearch` (`services/web/gate.ts`): also `web_read`, which the
 *    session is opened with (`ToolSession.gated`), and the lookup prompt's web rules.
 *
 * The owner never leaves the host: it is on the session, never in an argument, the prompt or a log line. Each read's
 * rows are reduced on the plane before the model sees them (no address, hash, counterparty or single transaction), and
 * the gateway withholds any result that still holds an identifier.
 */

import type { ToolResult } from '@cofferdam/tools';

import { codeLayer } from '../../codemode/layer.js';
import type { Env } from '../../env.js';
import { list, toolOf } from '../../tools/gateway.js';
import type { ToolSession } from '../../tools/sessions.js';
import type { ToolDeps } from '../../tools/types.js';
import { capabilityLine, JOBS_SCHEDULE_RULE, ZONE_RULE, type AgentTools } from '../agents/run.js';
import { plainZone } from '../../tools/run/plainZone.js';
import { offersWeb, WEB_RULES } from '../web/contract.js';

/** The reads a Thinking turn is offered. */
export const CHAT_TOOL_NAMES = ['my_payments', 'my_schedule', 'my_jobs', 'explain', 'hand_off'] as const;
/** Gemma's restricted read step: the person's own records only (question 5). */
export const ORDINARY_TOOL_NAMES = ['my_payments', 'my_schedule', 'my_jobs'] as const;

/**
 * Per tier, until the eval's cost measurement sets them (decision 0134 rule 9): the loop's steps (the last one answers
 * with the tools off), the tool calls of the whole turn, and the most a step may write.
 */
export const CHAT_TOOL_LIMITS = {
  thinking: { stepCap: 4, maxCalls: 6, maxTokens: 1_200 },
  ordinary: { stepCap: 3, maxCalls: 2, maxTokens: 600 },
} as const;

const REFUSED: ToolResult = {
  status: 'error',
  content: [{ type: 'text', text: 'This chat was not given that tool.' }],
  isError: true,
  error: 'not_allowed',
  card: null,
};

/**
 * The gateway's tools as a chat turn sees them: the session's list cut to `names` (reads only), every call through
 * the Code Mode layer's direct path in the chat's session. A name outside `names` is refused here as well as by the
 * loop's policy, so nothing the model invents reaches a runner.
 */
export function chatTools(env: Env, deps: ToolDeps, session: () => ToolSession, names: readonly string[]): AgentTools {
  const allowed = new Set(names);
  const offered = (name: string) => allowed.has(name) && toolOf(name)?.mark === 'read';
  const layer = codeLayer({ env, deps, op: 'chat-tool', session, codeMode: false, executor: null, filter: (s) => offered(s.name) });
  return {
    list: () => list(session(), deps.now()).tools.filter((t) => offered(t.name)),
    markOf: (name) => toolOf(name)?.mark ?? null,
    titleOf: (name) => toolOf(name)?.title ?? null,
    call: async (name, args) => (offered(name) ? layer.direct(name, args) : REFUSED),
  };
}

/** The rules a lookup turn's model follows, after the chat's own system prompt. */
export const LOOKUP_RULES = [
  "This question is about the user's own records. Read them with the tools you were given before you answer, and call the reads you need together in one step.",
  'Answer only from what the tools returned: never invent a figure, a shift, a job or a person. If a read gave nothing, say so plainly; if it failed, say you could not check it right now.',
  'You never see addresses, transaction hashes or counterparties; money comes as totals and per-payment amounts and local times the plane computed. When answering about payments, list each payment with its amount and time when helpful. Never ask for addresses or hashes.',
  'The tools only read; none of them changes anything. When the user wants something done, say which screen of the app does it.',
  'When a read returns a card, the app shows it under your answer: give the answer in a few sentences rather than repeating every row.',
].join(' ');

/**
 * The rules a `web` turn's inline read follows (the founder, 2026-12-15): the person named links and asked only to read
 * them, so the model is offered `web_read` alone, never the person's own reads.
 */
export const WEB_READ_RULES = [
  'The user asked you to read one or more web pages. Read each link they gave with the tool before you answer, the links together in one step.',
  'Answer only from what the pages say; if a page could not be read, say so plainly and never guess what it says.',
  'You cannot click, sign in, fill in forms or change anything on a site; you only read.',
].join(' ');

/** The zone, when the runtime knows it; else UTC. */
function zoneOf(zone: string | null | undefined): string {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return 'UTC';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
}

/** Today in the person's zone, for "this week" and "Saturday": the tools read in the same zone (`ToolOwner.zone`). */
export function nowLine(zone: string | null | undefined, now: number): string {
  const z = zoneOf(zone);
  const today = new Intl.DateTimeFormat('en-US', {
    timeZone: z,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(now));
  return `Now: ${today}, the user's own time (${plainZone(z)}). "Today", "this week" and "Saturday" are the user's, in their time; weeks start on Monday.`;
}

/** A lookup turn's system prompt: the chat's own (rules, facts, profile), the lookup rules, today and the capabilities. */
export function lookupSystem(base: string, zone: string | null | undefined, now: number, offered: { name: string; title: string }[]): string {
  const jobs = offered.some((t) => t.name === 'my_jobs') ? `\n${JOBS_SCHEDULE_RULE}` : '';
  // With `web_read` (`WEB_READ` on and the plan's `webSearch`): read a page and cite; otherwise unchanged.
  const web = offersWeb(offered) ? `\n${WEB_RULES}` : '';
  return `${base}\n\n${LOOKUP_RULES}\n${nowLine(zone, now)}\n${ZONE_RULE}${jobs}\n${capabilityLine(offered)}${web}`;
}

/** A `web` turn's inline read: the chat's own prompt, the read rules, today, the capabilities and `web_read`'s rules. */
export function webReadSystem(base: string, zone: string | null | undefined, now: number, offered: { name: string; title: string }[]): string {
  return `${base}\n\n${WEB_READ_RULES}\n${nowLine(zone, now)}\n${ZONE_RULE}\n${capabilityLine(offered)}\n${WEB_RULES}`;
}
