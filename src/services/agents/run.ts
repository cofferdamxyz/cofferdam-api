// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * One agent run (workspace decision 0133 rules 5 and 6 (a)): the instruction under a fixed system prompt, through the
 * inference seam on `agent-run` (today's Thinking model at low effort, the strict gateway), with the plane's read
 * tools offered. Each tool call the model makes passes the action gateway:
 *
 *  1. the grant: the agent's own grant (`agentGrant`: a signed-in person's read scope, no company, ten minutes),
 *     checked again by the registry's `callTool`;
 *  2. the plan: the run's reservation was taken before this function is called (`meter.ts`);
 *  3. the policy (`policy.ts` `decide`): `allow` runs it, `ask` puts it on the card as a step for the person, `block`
 *     tells the model it was refused; an unknown tool counts as a write, and a routine never writes;
 *  4. the audit: one `agent_tool` line, the tool, the policy, the outcome and the result's size;
 *  5. the outcome: a read's result goes back to the model, capped (`capResult`), and its card document, when it has
 *     one, onto the run's card.
 *
 * `LoopGuard` refuses a call repeated past five times; `TurnBudget` nudges and, past five minutes, takes the tools
 * away for the last step; the step cap (the plan's) ends the run as `needs_you`. The text of the instruction, the
 * answer and every tool result never reach a log.
 */

import type { Grant } from '../../tools/grants.js';
import type { ToolDescriptor, ToolResult } from '../../tools/types.js';
import type { Inference } from '../inference/index.js';
import { buildRunCard, isCardDocument, type AgentRunCard, type RunAsk, type RunTrigger } from './card.js';
import { capResult, LoopGuard, TurnBudget } from './guards.js';
import { decide } from './policy.js';

/** The most an agent step may write, its reasoning included: a short report, not an essay. */
export const AGENT_MAX_TOKENS = 1_200;
/** What one step's input is assumed to be at most, for the reservation (the prompt, the instruction, tool results). */
export const AGENT_STEP_INPUT_TOKENS = 6_000;
/** Tool calls one step may make; the rest are refused. */
export const MAX_CALLS_PER_STEP = 4;
export const INSTRUCTION_MAX_CHARS = 2_000;
export const NAME_MAX_CHARS = 60;

export const AGENT_SYSTEM = [
  'You are a Cofferdam agent: a scheduled helper that runs one instruction the person wrote and reports back on a card.',
  'You may call only the tools you are given. They read; none of them changes anything.',
  'You never send, pay, sign, accept, post or change anything yourself. When the instruction asks for that, say in one line what you would do and the person will decide.',
  'Never invent facts, figures, people or results. If a tool gave nothing, say so.',
  'Answer in at most eight short lines, plain text, no Markdown tables. Reply in the language of the instruction.',
].join('\n');

/** The grant an agent's tool calls carry: the person's read scope only, no company, never an address. */
export function agentGrant(agentId: string, now: number): Grant {
  return { kind: 'person', personId: `agent:${agentId}`, companyAnchor: null, role: null, scopes: ['read'], expiresAt: now + 10 * 60_000 };
}

export interface AgentTools {
  /** The tools the agent's grant may call, as the registry describes them. */
  list(): ToolDescriptor[];
  /** The registry's mark for any tool name, or null when there is no such tool. */
  markOf(name: string): 'read' | 'draft' | null;
  /** The registry's title for a tool, for the card's asks. */
  titleOf(name: string): string | null;
  call(name: string, args: unknown): Promise<ToolResult>;
}

export interface AgentRunDeps {
  inference: Pick<Inference, 'run' | 'model'>;
  tools: AgentTools;
  now(): number;
  log(fields: Record<string, unknown>): void;
}

export interface AgentRunInput {
  agentId: string;
  name: string;
  instruction: string;
  background: boolean;
  stepCap: number;
  trigger: RunTrigger;
}

export interface AgentRunUsage {
  model: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  /** Summed over every call when each reported neurons; null when any did not (then priced by tokens). */
  neurons: number | null;
}

export interface AgentRunOutcome {
  card: AgentRunCard;
  usage: AgentRunUsage;
}

interface ToolCallOut {
  id: string;
  name: string;
  args: unknown;
}

type Msg = Record<string, unknown>;

/** The tool calls of an OpenAI-style or legacy Workers AI answer. */
export function toolCallsOf(res: unknown): ToolCallOut[] {
  const r = (res ?? {}) as { choices?: { message?: { tool_calls?: unknown[] } }[]; tool_calls?: unknown[] };
  const raw = r.choices?.[0]?.message?.tool_calls ?? r.tool_calls ?? [];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((c, i) => {
    const call = (c ?? {}) as { id?: unknown; name?: unknown; arguments?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const name = call.function?.name ?? call.name;
    if (typeof name !== 'string' || !name) return [];
    const rawArgs = call.function?.arguments ?? call.arguments ?? {};
    let args: unknown = rawArgs;
    if (typeof rawArgs === 'string') {
      try {
        args = rawArgs.trim() ? JSON.parse(rawArgs) : {};
      } catch {
        args = { _unparsed: true };
      }
    }
    return [{ id: typeof call.id === 'string' ? call.id : `call_${i}`, name, args }];
  });
}

/** The text of an answer, OpenAI-style or legacy. */
export function textOf(res: unknown): string {
  const r = (res ?? {}) as { choices?: { message?: { content?: unknown } }[]; response?: unknown };
  const text = r.choices?.[0]?.message?.content ?? r.response;
  return typeof text === 'string' ? text : '';
}

function usageOf(res: unknown): { in: number; out: number; neurons: number | null } {
  const u = ((res ?? {}) as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; neurons?: unknown } }).usage ?? {};
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  return { in: n(u.prompt_tokens), out: n(u.completion_tokens), neurons: typeof u.neurons === 'number' && u.neurons >= 0 ? u.neurons : null };
}

const toolDefs = (tools: ToolDescriptor[]) =>
  tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));

/**
 * `acc`, when given, is the caller's accumulator, counted in place call by call, so the caller can settle what a run
 * that threw had already used.
 */
export async function runAgent(deps: AgentRunDeps, input: AgentRunInput, acc?: AgentRunUsage): Promise<AgentRunOutcome> {
  const model = await deps.inference.model('agent-run');
  const offered = deps.tools.list().filter((t) => t.mark === 'read');
  const usage: AgentRunUsage = acc ?? { model, calls: 0, tokensIn: 0, tokensOut: 0, neurons: 0 };
  usage.model = model;
  const loop = new LoopGuard();
  const budget = new TurnBudget();
  budget.start(deps.now());
  const asks: RunAsk[] = [];
  const cards: Record<string, unknown>[] = [];
  const messages: Msg[] = [
    { role: 'system', content: AGENT_SYSTEM },
    { role: 'user', content: input.instruction },
  ];
  const finish = (text: string, status: AgentRunCard['status'], reason: AgentRunCard['reason'] = null) => ({
    card: buildRunCard({ agentId: input.agentId, title: input.name, text, status, reason, asks, cards, trigger: input.trigger, at: deps.now() }),
    usage,
  });

  for (let step = 0; step < input.stepCap; step++) {
    const nudge = budget.check(deps.now());
    if (nudge) messages.push({ role: 'user', content: nudge.note });
    const toolsOff = nudge?.kind === 'stop' || offered.length === 0;
    const res = await deps.inference.run('agent-run', {
      messages,
      ...(toolsOff ? {} : { tools: toolDefs(offered) }),
      max_completion_tokens: AGENT_MAX_TOKENS,
      reasoning_effort: 'low',
    });
    const u = usageOf(res);
    usage.calls += 1;
    usage.tokensIn += u.in;
    usage.tokensOut += u.out;
    usage.neurons = usage.neurons == null || u.neurons == null ? null : usage.neurons + u.neurons;

    const calls = toolsOff ? [] : toolCallsOf(res);
    const text = textOf(res).trim();
    if (calls.length === 0) {
      return asks.length > 0 ? finish(text, 'needs_you', 'write_wanted') : finish(text, 'done');
    }
    if (text) budget.spoke(deps.now());
    messages.push({
      role: 'assistant',
      content: text,
      tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })),
    });
    for (const [i, call] of calls.entries()) {
      const reply = (content: string) => messages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content });
      if (i >= MAX_CALLS_PER_STEP) {
        reply('Refused: too many tool calls in one step.');
        continue;
      }
      const looping = loop.check(call.name, call.args);
      if (looping) {
        reply(looping);
        continue;
      }
      const mark = deps.tools.markOf(call.name);
      const policy = decide({ mark, background: input.background });
      if (policy !== 'allow') {
        if (policy === 'ask' && !asks.some((a) => a.tool === call.name)) {
          asks.push({ tool: call.name, title: deps.tools.titleOf(call.name) ?? call.name });
        }
        deps.log({ event: 'agent_tool', tool: mark ? call.name : 'unknown', policy, outcome: 'not_run' });
        reply(
          policy === 'ask'
            ? 'Not done: this changes something, so the person decides. Say in one line what you would do.'
            : 'Refused: a scheduled run never changes anything.',
        );
        continue;
      }
      let result: ToolResult;
      try {
        result = await deps.tools.call(call.name, call.args);
      } catch {
        result = { status: 'error', content: [{ type: 'text', text: 'The tool failed.' }], isError: true, error: 'unavailable', card: null };
      }
      const resultText = result.content.map((c) => c.text).join('\n');
      deps.log({ event: 'agent_tool', tool: call.name, policy, outcome: result.status, ...(result.error ? { error: result.error } : {}), bytes: resultText.length });
      if (result.status === 'ok' && isCardDocument(result.structuredContent)) cards.push(result.structuredContent);
      reply(capResult(result.status === 'ok' && result.structuredContent ? `${resultText}\n${JSON.stringify(result.structuredContent)}` : resultText));
    }
  }
  // The step cap: the run pauses and asks, with what the model said last.
  const last = [...messages].reverse().find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content);
  return finish(typeof last?.content === 'string' ? last.content : '', 'needs_you', 'step_cap');
}
