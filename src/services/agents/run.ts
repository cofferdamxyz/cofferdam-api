// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * One agent run (workspace decision 0133 rules 5 and 6 (a)): the instruction under a system prompt that carries the
 * person's date, zone and locale and a capability line written from the tools the agent actually has, through the
 * inference seam on `agent-run` (DeepSeek V4.1 Flash 1214 at low effort, the strict gateway), with the plane's read
 * tools offered. Each tool call the model makes passes the action gateway:
 *
 *  1. the grant: the agent's own grant (`agentGrant`: a signed-in person's read scope, no company, ten minutes),
 *     checked again by the registry's `callTool`;
 *  2. the plan: the first step's reservation was taken before this function is called, and each later step reserves
 *     its own before its model call (`deps.reserveStep`, `meter.ts`); a refusal ends the run `skipped` with the reason;
 *  3. the policy (`policy.ts` `decide`): `allow` runs it, `ask` puts it on the card as a step for the person, `block`
 *     tells the model it was refused; a tool the registry does not have is `block`, never a step, so an invented name
 *     never reaches the card; a routine never writes;
 *  4. the audit: one `agent_tool` line, the tool, the policy, the outcome and the result's size;
 *  5. the outcome: a read's result goes back to the model, capped (`capResult`), and its card document, when it has
 *     one, onto the run's card.
 *
 * The allowed reads of one step run at once (`Promise.all`); their results go back in the order the model asked, each
 * under its `tool_call_id`. The run ends honestly: the model calls the pseudo-tool `finish` with `cant_do` (it lacks a
 * tool or permission; its line says what it can do instead) or `nothing_new` (a routine found nothing worth telling);
 * a run whose every tool call failed is `tool_failed`; one whose only calls were refused is `cant_do`; an empty answer
 * is `failed`. A refusal is never `done`.
 *
 * `LoopGuard` refuses a call repeated past five times; `TurnBudget` nudges and, past five minutes, takes the tools
 * away for the last step; the step cap (the plan's) ends the run as `needs_you`, or `tool_failed` with the plane's
 * own line (`STEP_CAP_FAILED_LINE`) when the run's reads all failed and none succeeded. The text of the instruction, the
 * answer and every tool result never reach a log.
 *
 * A run that may browse (workspace decision 0136 C3 and C5, proposed, as the founder ruled on 2026-12-15; only while
 * `COMPUTER_USE` is "on", the plan and the model allow it, `services/browse/agentBrowse.ts`) is the same loop on the
 * same op with `AgentTools.browse` present: the tools are every read plus `browse`, never Code Mode, under the lock
 * (question 18): the first family the run calls, the web (`browse`, `web_read`) or the person's own records (any read
 * outside `BROWSE_SAFE_TOOLS`), decides the run, and every call of the other family is refused for the rest of it with
 * `WEB_LOCKED_REPLY` or `PERSONAL_LOCKED_REPLY` (a `resume` run's paid response is web content, so it starts locked to
 * the web). Once the run has called `browse`, its step cap rises to the plan's `browseStepCap` and every later step
 * writes and reserves at `AGENT_BROWSE_MAX_TOKENS`; the `TurnBudget` stops at `browseSecondsPerRun`; browse calls run
 * one at a time after the step's reads, at most `MAX_BROWSE_PER_STEP` a step; an ask the executor records (a submit, a
 * sign-in, a payment) is keyed by its `ref` and ends the run at once (`needs_you`); only the last page stays whole in
 * `messages`, the earlier ones collapse to a line each; a strict-gateway DLP block on a step ends it `browse_blocked`;
 * a stop or the kill switch ends it `cancelled`.
 *
 * The same loop runs the hosted chat's tool step (workspace decision 0134 rule 5 (b), phase 2; `services/chat/run.ts`):
 * the op `chat-tool` (and its `ordinary` variant) instead of `agent-run`, the chat's own system prompt and turns in
 * place of the instruction, a cap on the run's tool calls (Gemma's restricted read step: two) and a last step with the
 * tools off, so a turn always ends in an answer rather than a pause. The outcome carries the whole answer (`text`)
 * beside the card the chat does not show.
 */

import type { ToolDescriptor, ToolResult } from '../../tools/types.js';
import { MICRO_USD_PER_NEURON } from '../chatUsageStore.js';
import { MODEL_PRICES, modelCostMicroUsd, type Inference, type InferenceVariant } from '../inference/index.js';
import { buildRunCard, isCardDocument, RUN_CARD_LIMITS, type AgentRunCard, type RunAsk, type RunReason, type RunStatus, type RunTrigger } from './card.js';
import { browseBudgetLimits, capResult, LoopGuard, TurnBudget } from './guards.js';
import type { MeterRefusal } from './meter.js';
import { decide, type Policy } from '../../tools/policy.js';
import { plainZone } from '../../tools/run/plainZone.js';
import { CODE_TOOL, isGemmaModel, type CodeRunReport } from '../../codemode/layer.js';
import { BROWSE_DESCRIPTION, BROWSE_INPUT_SCHEMA, BROWSE_SAFE_TOOLS, BROWSE_TITLE, BROWSE_TOOL, paidResponseText } from '../browse/contract.js';
import { BROWSE_LOCK_RULE, BROWSE_RULES, browseCapabilityLine, offersBrowse } from '../browse/prompt.js';
import { AGENT_BROWSE_MAX_TOKENS, browseSummary, MAX_BROWSE_PER_STEP, type AgentBrowseTool } from '../browse/agentBrowse.js';
import { browseModelFailure, type BrowseEnd } from '../browse/executor.js';
import { offersWeb, WEB_READ_TEXT_MAX_CHARS, WEB_RULES, WEB_TOOL_NAMES, webSourcesCard, type WebSource } from '../web/contract.js';

/** The most an agent step may write, its reasoning included: a short report, not an essay. */
export const AGENT_MAX_TOKENS = 1_200;
/**
 * The first step's input at most, for its reservation: the system prompt and capability line (about 450 tokens), the
 * tool list with `finish` (about 1,100 for today's five reads) and the longest instruction (2,000 characters, at most
 * about 700). Later steps reserve from what they actually send (`estimateInputTokens`).
 */
export const AGENT_STEP_INPUT_TOKENS = 3_200;
/** Tool calls one step may make; the rest are refused. */
export const MAX_CALLS_PER_STEP = 4;
/**
 * `cofferdam_code` runs one step may make (decision 0134 rule 4): one. A run counts as one call of the step and has
 * its own fresh `RunBudget`, so parallel runs in one step would each get the full inner-call cap (four runs, 48 inner
 * calls); a second run in the same step is refused and the model is told to put every call in one code.
 */
export const MAX_CODE_RUNS_PER_STEP = 1;
export const INSTRUCTION_MAX_CHARS = 2_000;
export const NAME_MAX_CHARS = 60;
/** The pseudo-tool the model ends a run with when it has no ordinary answer. Never a registry tool. */
export const FINISH_TOOL = 'finish';
/** The outcomes `finish` takes. */
export const FINISH_OUTCOMES = ['cant_do', 'nothing_new'] as const;
export type FinishOutcome = (typeof FINISH_OUTCOMES)[number];

/** The card's line when the step cap is reached and every read the run made failed: written by the plane. */
export const STEP_CAP_FAILED_LINE = 'A Cofferdam read failed, so this could not be checked. Try again later.';

/**
 * Times are the person's: a report once read "checked through Jan 12, America/Sao_Paulo". The model never prints a
 * zone id; the tools' text already says the zone in plain words (`tools/run/plainZone.ts`), but their structured
 * values keep the id.
 */
export const ZONE_RULE =
  'Times you are given are the person\'s own. Never print a time zone id (such as America/Sao_Paulo) or a UTC offset; say "your time" or the city in plain words.';

/** The fixed part of the system prompt; `agentSystem` adds the date, zone, locale and capability line. */
export const AGENT_SYSTEM = [
  'You are a Cofferdam agent: a helper that runs one instruction the person wrote and reports back on a card.',
  'You may call only the tools you are given. They read; none of them changes anything. Call the reads you need together in one step.',
  'You never send, pay, sign, accept, post or change anything yourself. When the instruction asks for that, say in one line what you would do and the person will decide.',
  'You never see wallet addresses, transaction hashes, counterparties or single transactions; money is totals the plane computed. Never ask for them.',
  'Never invent facts, figures, people or results. If a tool gave nothing, say so. If a tool failed, say what you could not check.',
  // Coffy is a general-purpose personal assistant (the founder, 2026-12-14; workspace decision 0135's change log).
  'You are also a general assistant: answer what needs no tool (advice, an explanation, a plan, a draft) from what you know; never refuse a question for not being about Cofferdam.',
  `If the instruction needs something your tools cannot do, call ${FINISH_TOOL} with outcome "cant_do" and a line that says what you cannot do and what you can do instead.`,
  `If this is a scheduled check and nothing is worth telling, call ${FINISH_TOOL} with outcome "nothing_new" and a short line.`,
  'Otherwise answer in at most eight short lines, plain text, no Markdown tables, no tool names.',
  ZONE_RULE,
].join('\n');

export interface AgentPlace {
  /** The person's IANA time zone; UTC when absent or unknown. */
  zone?: string | null;
  /** The person's locale (BCP 47), for the language of the answer when the instruction does not say. */
  locale?: string | null;
}

/** The zone, when the runtime knows it; else UTC. */
function zoneOf(zone: string | null | undefined): string {
  if (typeof zone !== 'string' || !zone || zone.length > 64) return 'UTC';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
}

const LOCALE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;

/** The capability line: what the agent can read, from the tools it was offered, and what it cannot do. */
export function capabilityLine(tools: Pick<ToolDescriptor, 'name' | 'title'>[]): string {
  // Only a run offered `browse` (never while `COMPUTER_USE` is off, workspace decision 0136 C8) reads differently.
  if (offersBrowse(tools)) return browseCapabilityLine(tools.filter((t) => t.name !== FINISH_TOOL && t.name !== BROWSE_TOOL).map((t) => `${t.name} (${t.title})`));
  const reads = tools.filter((t) => t.name !== FINISH_TOOL).map((t) => `${t.name} (${t.title})`);
  // A run offered `web_read` (never while `WEB_READ` is off) may read a web page at a link, citing it; it cannot search.
  if (offersWeb(tools)) {
    return `You can read: ${reads.join('; ')}. With web_read you can read a public web page at a link, and you cite every source you use. Nothing else: you cannot search the web, sign in, submit, pay, read messages, read single transactions or change anything.`;
  }
  const can = reads.length > 0 ? `You can read: ${reads.join('; ')}.` : 'You have no tools: you answer from the instruction and what you know.';
  return `${can} Nothing else: you cannot browse the web, read messages, read single transactions or change anything.`;
}

/**
 * The reads a chat's task may hold (`execute.ts` `chatTaskTools`): `BROWSE_SAFE_TOOLS` plus `web_read`, none of which
 * reads data of the person's (the founder, 2026-12-15).
 */
export const BROWSE_RUN_SAFE_TOOLS: readonly string[] = [...BROWSE_SAFE_TOOLS, ...WEB_TOOL_NAMES];

/** The two families of a run that may browse (question 18, ruled 2026-12-15): the first one called locks the run. */
export type RunFamily = 'web' | 'personal';

/** What the model reads for a records call in a run locked to the web. */
export const WEB_LOCKED_REPLY = "This run has browsed the web, so it can't read your records in the same run.";
/** What the model reads for a web call in a run locked to the person's records. */
export const PERSONAL_LOCKED_REPLY = "This run has read your records, so it can't browse the web in the same run.";

/**
 * A tool's family: `browse` and `web_read` are the web; any other read outside `BROWSE_SAFE_TOOLS` is the person's own
 * records (an allowlist, so a read added later is locked out of a web run until listed); drafts, `finish`, an unknown
 * name and the neutral reads are neither.
 */
export function familyOf(name: string, mark: 'read' | 'draft' | null): RunFamily | null {
  if (name === BROWSE_TOOL || WEB_TOOL_NAMES.includes(name)) return 'web';
  if (mark !== 'read' || name === FINISH_TOOL || name === CODE_TOOL || BROWSE_SAFE_TOOLS.includes(name)) return null;
  return 'personal';
}

/** `web_read`'s result as a model reads it: the page's 12,000 characters with the frame's lines and the card around them. */
export const WEB_RESULT_MAX_CHARS = WEB_READ_TEXT_MAX_CHARS + 2_000;

const DAY_MS = 86_400_000;

/**
 * This week so far and last week in the person's zone, as the model should name them (`my_payments`' `week` and
 * `last_week`, Monday to Sunday): "This week so far: Mon, Dec 14 to today (Mon, Dec 14). Last week: Mon, Dec 7 to Sun,
 * Dec 13." Read with Intl alone, so no clock or Temporal is needed.
 */
export function weeksLine(zone: string, now: number): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short' }).formatToParts(new Date(now));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const today = Date.UTC(Number(get('year')), Number(get('month')) - 1, Number(get('day')));
  const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday'));
  const monday = today - Math.max(0, dow) * DAY_MS;
  const day = (ms: number) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(ms));
  return `This week so far: ${day(monday)} to today (${day(today)}). Last week: ${day(monday - 7 * DAY_MS)} to ${day(monday - DAY_MS)}.`;
}

/**
 * The money rule, for a run offered `my_payments`: early in a week "this week" holds little (on a Monday, nearly
 * nothing), so a report of this week's money also reads last week, in the same step, and names both periods.
 */
export const WEEK_MONEY_RULE =
  'When you report money for this week, call my_payments for period "week" and for period "last_week" together in one step, and name both periods plainly with their days, for example: "This week so far (Mon Dec 14, today): ...; last week (Dec 7-13): ...". Never call a week empty without saying which days it covered.';

/**
 * The schedule rule, for a run offered `my_jobs`: a job the person was awarded (or accepted) is on their schedule from
 * its start even when `my_schedule` holds no block for it (the Assignment is made at the award; until then, and when
 * it is not, only `my_jobs` knows). Coffy once said "nothing on your schedule today" while `my_jobs` listed an awarded
 * job starting that day.
 */
export const JOBS_SCHEDULE_RULE =
  'An awarded or accepted job counts as the schedule from its start: if my_schedule has nothing for a day but my_jobs lists such a job starting then, report it as on the schedule with its time, never the day as free. For the schedule, read both together.';

/** The system prompt of one run: the fixed rules, then today in the person's zone, their locale and the capabilities. */
export function agentSystem(place: AgentPlace, now: number, tools: Pick<ToolDescriptor, 'name' | 'title'>[]): string {
  const zone = zoneOf(place.zone);
  const today = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(now));
  const locale = typeof place.locale === 'string' && LOCALE_RE.test(place.locale) ? place.locale : null;
  return [
    AGENT_SYSTEM,
    `Now: ${today}, the person's own time (${plainZone(zone)}). "Today", "this week" and "next" are the person's, in their time; weeks start on Monday.`,
    weeksLine(zone, now),
    ...(tools.some((t) => t.name === 'my_payments') ? [WEEK_MONEY_RULE] : []),
    ...(tools.some((t) => t.name === 'my_jobs') ? [JOBS_SCHEDULE_RULE] : []),
    locale
      ? `Reply in the language of the instruction; when it is unclear, in the person's language (${locale}).`
      : 'Reply in the language of the instruction.',
    capabilityLine(tools),
    ...(offersBrowse(tools) ? [BROWSE_RULES] : []),
    ...((offersBrowse(tools) || offersWeb(tools)) && tools.some((t) => familyOf(t.name, 'read') === 'personal') ? [BROWSE_LOCK_RULE] : []),
    ...(offersWeb(tools) ? [WEB_RULES] : []),
  ].join('\n');
}

/** A run opens one URL at most this often. */
export const MAX_OPENS_PER_URL = 2;
export const REOPEN_REPLY =
  'Refused: this run already opened that page twice and has its text. Answer now from the pages you read; do not open them again.';

/** The URL a browse `open` asks for, normalised (no fragment, no trailing slash), or null for any other action. */
export function openedUrlOf(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const a = args as { action?: unknown; url?: unknown };
  if (a.action !== 'open' || typeof a.url !== 'string') return null;
  return a.url.trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
}

/**
 * Adds a tool's card to the run's: every `web_sources` card joins the first one (up to the card's own limit), since
 * the run card keeps only a few cards and each source must stay citable (the founder, 2026-12-15).
 */
export function addCard(cards: Record<string, unknown>[], doc: Record<string, unknown>): void {
  if (doc.card === 'web_sources' && Array.isArray(doc.sources)) {
    const first = cards.find((c) => c.card === 'web_sources' && Array.isArray(c.sources));
    if (first) {
      const merged = webSourcesCard([...(first.sources as WebSource[]), ...(doc.sources as WebSource[])]);
      if (merged) first.sources = merged.sources;
      return;
    }
  }
  cards.push(doc);
}

/** The grant an agent's tool calls carry: built by the session (`tools/sessions.ts`), re-exported for one release. */
export { agentGrant } from '../../tools/sessions.js';

export interface AgentTools {
  /** The tools the agent's grant may call, as the registry describes them. */
  list(): ToolDescriptor[];
  /** The registry's mark for any tool name, or null when there is no such tool. */
  markOf(name: string): 'read' | 'draft' | null;
  /** The registry's title for a tool, for the card's asks. */
  titleOf(name: string): string | null;
  call(name: string, args: unknown): Promise<ToolResult>;
  /** Reads that hold no record of the person's, so the family lock leaves them alone (the chat's prepare tools). */
  neutral?(name: string): boolean;
  /**
   * Code Mode for `agent-run` (workspace decision 0134 rules 4 and 5a), present only when `CODEMODE` lists the op and
   * the sandbox is bound: the model is then offered `cofferdam_code` alone (with `finish`), never the direct tools.
   * Not offered to a Gemma model whatever the pin says.
   */
  code?: AgentCodeTool;
  /**
   * `browse` for this run (workspace decision 0136), present only when the executor's gate let the run browse
   * (`COMPUTER_USE` "on", the plan's `computerUse`, a browser model); never offered to a Gemma model, and never with
   * Code Mode. A run offered it is under the family lock (`familyOf`).
   */
  browse?: AgentBrowseTool;
}

export interface AgentCodeTool {
  /** What the code may call, for the capability line. */
  offered(): Pick<ToolDescriptor, 'name' | 'title'>[];
  /** `cofferdam_code` as the model is offered it (`describeSurface` for the agent's specs). */
  def(): unknown;
  /** One run of the model's `{ code }`; a routine's run passes `background`. */
  run(args: unknown, opts: { background: boolean }): Promise<CodeRunReport>;
}

export interface AgentRunDeps {
  inference: Pick<Inference, 'run' | 'model'>;
  /**
   * The op each step runs on: `agent-run` (default; a run that may browse too, since 2026-12-15), `chat-tool` for the
   * chat's tool step; `agent-browse` is kept for callers that pin it, the executor no longer runs on it.
   */
  op?: 'agent-run' | 'agent-browse' | 'chat-tool';
  /** The op's variant model (`chat-tool`'s `ordinary`: Gemma, never Code Mode). */
  variant?: InferenceVariant;
  tools: AgentTools;
  now(): number;
  log(fields: Record<string, unknown>): void;
  /**
   * Reserves the next step before its model call (`meter.ts` `RunMeter.reserveStep`): what the run has spent so far
   * and the step's estimated input. Absent, later steps are not reserved (the first step's reservation still is).
   */
  reserveStep?(spentMicroUsd: number, inputTokens: number, maxTokens: number): Promise<{ ok: true } | MeterRefusal>;
  /** True once the person stopped the run (`AgentDO.stop`): it ends `cancelled` before its next step. */
  stopped?(): boolean;
}

export interface AgentRunInput extends AgentPlace {
  agentId: string;
  name: string;
  instruction: string;
  background: boolean;
  stepCap: number;
  trigger: RunTrigger;
  /** The system prompt from the tools offered, in place of `agentSystem` (the chat's own). */
  system?(offered: Pick<ToolDescriptor, 'name' | 'title'>[]): string;
  /** The turns the model reads in place of the instruction (the chat's conversation, the latest last). */
  conversation?: { role: 'user' | 'assistant'; content: string }[];
  /** The most tool calls the whole run may make; past it the tools are off and the model answers. */
  maxCalls?: number;
  /** The last step runs with the tools off, so the run ends with an answer, never at the step cap. */
  answerLast?: boolean;
  /** The model's reasoning fields in place of `reasoning_effort: 'low'` (Gemma's thinking off). */
  params?: Record<string, unknown>;
  /** The most a step may write (default `AGENT_MAX_TOKENS`). */
  maxTokens?: number;
  /**
   * A `resume` run's paid response (decision 0136 C6.5): redacted by the plane, read after the instruction inside the
   * untrusted frame (`paidResponseText`). Absent on every other run.
   */
  resume?: { host: string; text: string };
}

export interface AgentRunUsage {
  model: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  /** Summed over every call when each reported neurons; null when any did not (then priced by tokens). */
  neurons: number | null;
  /**
   * What the calls cost in micro-dollars, call by call: from a call's neurons when it reported some, else from its
   * tokens (cached prompt tokens at the cached rate). Set by `runAgent`; the meter prefers it (`runDelta`).
   */
  microUsd?: number;
}

export interface AgentRunOutcome {
  card: AgentRunCard;
  usage: AgentRunUsage;
  /** The whole answer, before the card cuts it into lines (the chat's tool step streams it). */
  text: string;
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
    return [{ id: typeof call.id === 'string' && call.id ? call.id : `call_${i}`, name, args }];
  });
}

/** The text of an answer, OpenAI-style or legacy. */
export function textOf(res: unknown): string {
  const r = (res ?? {}) as { choices?: { message?: { content?: unknown } }[]; response?: unknown };
  const text = r.choices?.[0]?.message?.content ?? r.response;
  return typeof text === 'string' ? text : '';
}

export interface CallUsage {
  in: number;
  out: number;
  /** Prompt tokens the provider served from its cache, when it said. */
  cached: number;
  /** Null when the call reported none, or reported zero while it reported tokens (then it is priced by tokens). */
  neurons: number | null;
  /** What the second host says the call cost, in dollars (DeepInfra's `estimated_cost`); absent from Workers AI. */
  usd?: number;
}

export function usageOf(res: unknown): CallUsage {
  const u =
    ((res ?? {}) as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; neurons?: unknown; estimated_cost?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } } })
      .usage ?? {};
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  const tokensIn = n(u.prompt_tokens);
  const tokensOut = n(u.completion_tokens);
  const raw = typeof u.neurons === 'number' && Number.isFinite(u.neurons) && u.neurons >= 0 ? u.neurons : null;
  // Zero neurons for a call that read or wrote tokens is a missing report, not a free call.
  const neurons = raw === 0 && tokensIn + tokensOut > 0 ? null : raw;
  const usd = typeof u.estimated_cost === 'number' && Number.isFinite(u.estimated_cost) && u.estimated_cost > 0 ? u.estimated_cost : null;
  return { in: tokensIn, out: tokensOut, cached: Math.min(n(u.prompt_tokens_details?.cached_tokens), tokensIn), neurons, ...(usd != null ? { usd } : {}) };
}

/** One call's cost in micro-dollars: its neurons or its own price when it reported one, else its tokens at the model's prices. */
export function callMicroUsd(model: string, u: CallUsage): number {
  if (u.neurons != null) return Math.round(u.neurons * MICRO_USD_PER_NEURON);
  if (u.usd != null) return Math.round(u.usd * 1_000_000);
  const price = MODEL_PRICES[model];
  if (!price) return modelCostMicroUsd(model, u.in, u.out);
  const cached = price.cachedInput != null ? u.cached : 0;
  return Math.round((u.in - cached) * price.input + cached * (price.cachedInput ?? price.input) + u.out * price.output);
}

/** What the next step will send, in tokens, counted generously (three characters a token) from the request itself. */
export function estimateInputTokens(messages: Msg[], tools: unknown[]): number {
  return Math.ceil((JSON.stringify(messages).length + JSON.stringify(tools).length) / 3);
}

const toolDefs = (tools: ToolDescriptor[]) =>
  tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));

const FINISH_DEF = {
  type: 'function',
  function: {
    name: FINISH_TOOL,
    description:
      'End the run without an ordinary answer. outcome "cant_do": the instruction needs a tool or a permission you do not have; line says what you cannot do and what you can do instead. outcome "nothing_new": a scheduled check found nothing worth telling; line says so in a few words. To answer normally, reply with text and never call this. It changes nothing.',
    parameters: {
      type: 'object',
      properties: {
        outcome: { type: 'string', enum: [...FINISH_OUTCOMES] },
        line: { type: 'string', maxLength: RUN_CARD_LIMITS.lineChars },
      },
      required: ['outcome', 'line'],
      additionalProperties: false,
    },
  },
} as const;

/** `finish`'s arguments, or null when they are not a known outcome. */
function finishOf(args: unknown): { outcome: FinishOutcome; line: string } | null {
  const a = (args ?? {}) as { outcome?: unknown; line?: unknown };
  if (!(FINISH_OUTCOMES as readonly unknown[]).includes(a.outcome)) return null;
  return { outcome: a.outcome as FinishOutcome, line: typeof a.line === 'string' ? a.line.trim() : '' };
}

type Planned =
  | { call: ToolCallOut; run: false; reply: string }
  | { call: ToolCallOut; run: true; policy: Policy };

/** How a browsing run's end shows on its card (C7.1): an ask ends it `needs_you`, a stop `skipped` with `cancelled`. */
const BROWSE_END: Record<BrowseEnd, { status: RunStatus; reason: RunReason }> = {
  write_wanted: { status: 'needs_you', reason: 'write_wanted' },
  login_wanted: { status: 'needs_you', reason: 'login_wanted' },
  payment_wanted: { status: 'needs_you', reason: 'payment_wanted' },
  step_cap: { status: 'needs_you', reason: 'step_cap' },
  cancelled: { status: 'skipped', reason: 'cancelled' },
};

/** What the model reads when a browse call cannot run (C5: no browser for the account, the plane or the day). */
export const BROWSE_UNAVAILABLE_REPLY = `Browsing is not available for this run. Answer without it, or call ${FINISH_TOOL} with "cant_do".`;

const TOOL_FAILED: ToolResult = { status: 'error', content: [{ type: 'text', text: 'The tool failed.' }], isError: true, error: 'unavailable', card: null };

/**
 * A code run as the loop reads a tool's result: ok when the run ended with a value (a partial one past the run budget
 * included) and at least one inner call it made succeeded, else an error; the text is the run's JSON either way, for
 * the model to read. A run whose code caught every failed inner call and returned the errors as a value is a failed
 * call, so the run ends `tool_failed`, never `done` (the agent eval of 2026-12-14's two misses). A run that made no
 * inner call is judged by its value alone.
 */
export function codeToolResult(r: CodeRunReport): ToolResult {
  const allFailed = r.calls > 0 && r.okCalls === 0;
  return r.answered && !allFailed
    ? { status: 'ok', content: [{ type: 'text', text: r.text }], card: null }
    : { status: 'error', content: [{ type: 'text', text: r.text }], isError: true, error: r.outcome === 'run_limit' ? 'run_limit' : 'unavailable', card: null };
}

/**
 * `acc`, when given, is the caller's accumulator, counted in place call by call, so the caller can settle what a run
 * that threw had already used.
 */
export async function runAgent(deps: AgentRunDeps, input: AgentRunInput, acc?: AgentRunUsage): Promise<AgentRunOutcome> {
  const op = deps.op ?? 'agent-run';
  const variant = deps.variant;
  const model = await (variant ? deps.inference.model(op, variant) : deps.inference.model(op));
  // Code Mode (0134 rule 4): one function, `cofferdam_code`, in place of the direct reads; never for a Gemma model.
  // A run that may browse (0136): never on Gemma (C1.5), never with Code Mode (C7.2), every read beside it under the lock.
  const browse = deps.tools.browse && !isGemmaModel(model) ? deps.tools.browse : null;
  const code = deps.tools.code && !isGemmaModel(model) && !browse ? deps.tools.code : null;
  // The family lock (question 18, ruled 2026-12-15): a run offered browse or `web_read` (a page is web content either
  // way), or a `resume` run, whose paid response is web content and so starts locked to the web.
  const locking = browse != null || input.resume != null || deps.tools.list().some((t) => t.name === 'web_read');
  let family: RunFamily | null = input.resume ? 'web' : null;
  const offered = code
    ? []
    : deps.tools
        .list()
        .filter((t) => t.mark === 'read' && t.name !== FINISH_TOOL && t.name !== BROWSE_TOOL && !(family === 'web' && familyOf(t.name, t.mark) === 'personal'));
  const offeredNames = new Set(offered.map((t) => t.name));
  const listedNames = new Set(deps.tools.list().map((t) => t.name));
  const usage: AgentRunUsage = acc ?? { model, calls: 0, tokensIn: 0, tokensOut: 0, neurons: 0 };
  usage.model = model;
  usage.microUsd ??= 0;
  const loop = new LoopGuard();
  const budget = browse ? new TurnBudget(browseBudgetLimits(browse.secondsPerRun)) : new TurnBudget();
  budget.start(deps.now());
  // A run's own step cap until it browses; then the plan's browse cap, and each step writes and reserves as a browse step.
  let stepCap = input.stepCap;
  let hasBrowsed = false;
  const maxTokens = () => (hasBrowsed ? Math.max(AGENT_BROWSE_MAX_TOKENS, input.maxTokens ?? AGENT_MAX_TOKENS) : (input.maxTokens ?? AGENT_MAX_TOKENS));
  const asks: RunAsk[] = [];
  const cards: Record<string, unknown>[] = [];
  const tally = { ok: 0, failed: 0, refused: 0 };
  const browseDef = { type: 'function', function: { name: BROWSE_TOOL, description: BROWSE_DESCRIPTION, parameters: BROWSE_INPUT_SCHEMA } };
  const defs = code ? [code.def(), FINISH_DEF] : [...toolDefs(offered), ...(browse ? [browseDef] : []), FINISH_DEF];
  const capabilities: Pick<ToolDescriptor, 'name' | 'title'>[] = code ? code.offered() : browse ? [...offered, { name: BROWSE_TOOL, title: BROWSE_TITLE }] : offered;
  /** The browse results still whole in `messages`, oldest first, each with the line it collapses to (C5.4). */
  const observations: { index: number; line: string }[] = [];
  let browseSteps = 0;
  /** How often this run opened each URL (`MAX_OPENS_PER_URL`). */
  const opened = new Map<string, number>();
  const messages: Msg[] = [
    { role: 'system', content: input.system ? input.system(capabilities) : agentSystem(input, deps.now(), capabilities) },
    ...(input.conversation?.length
      ? input.conversation.map((m) => ({ role: m.role, content: m.content }))
      : [{ role: 'user', content: input.resume ? `${input.instruction}\n\n${paidResponseText(input.resume.host, input.resume.text)}` : input.instruction }]),
  ];
  let made = 0;
  const finish = (text: string, status: RunStatus, reason: RunReason | null = null) => {
    // Which family locked the run, once at its end: the family alone, never a tool's arguments.
    if (locking) deps.log({ event: 'agent_run_family', family });
    return finishCard(text, status, reason);
  };
  const finishCard = (text: string, status: RunStatus, reason: RunReason | null) => ({
    card: buildRunCard({ agentId: input.agentId, title: input.name, text, status, reason, asks, cards, trigger: input.trigger, at: deps.now() }),
    usage,
    text,
  });
  /** The run's end on an ordinary answer: honest about what happened to its tool calls. */
  const answered = (text: string) => {
    if (asks.length > 0) return finish(text, 'needs_you', 'write_wanted');
    if (tally.failed > 0 && tally.ok === 0) return finish(text, 'tool_failed', 'tool_failed');
    if (tally.refused > 0 && tally.ok === 0) return finish(text, 'cant_do');
    if (!text) return finish(text, 'failed', 'model_failed');
    return finish(text, 'done');
  };
  const lastSaid = () => {
    const last = [...messages].reverse().find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content);
    return typeof last?.content === 'string' ? last.content : '';
  };

  const cancelled = () => deps.stopped?.() === true || browse?.stopped() === true;

  for (let step = 0; step < stepCap; step++) {
    if (cancelled()) return finish(lastSaid(), BROWSE_END.cancelled.status, BROWSE_END.cancelled.reason);
    const nudge = budget.check(deps.now());
    if (nudge) messages.push({ role: 'user', content: nudge.note });
    const toolsOff =
      nudge?.kind === 'stop' || (input.answerLast === true && step === stepCap - 1) || (input.maxCalls != null && made >= input.maxCalls);
    if (step > 0 && deps.reserveStep) {
      const held = await deps.reserveStep(usage.microUsd ?? 0, estimateInputTokens(messages, toolsOff ? [] : defs), maxTokens());
      if (!held.ok) {
        const reason: RunReason = held.error === 'fair_use_cap' || held.error === 'ai_budget_reached' ? held.error : 'model_failed';
        return finish(lastSaid(), reason === 'model_failed' ? 'failed' : 'skipped', reason);
      }
    }
    const body = {
      messages,
      ...(toolsOff ? {} : { tools: defs }),
      max_completion_tokens: maxTokens(),
      ...(input.params ?? { reasoning_effort: 'low' }),
    };
    let res: unknown;
    try {
      res = await (variant ? deps.inference.run(op, body, { variant }) : deps.inference.run(op, body));
    } catch (err) {
      // A page the strict gateway's DLP blocked ends the browsing run, never the plane (C4.2).
      if (browse && browseModelFailure(err)) {
        deps.log({ event: 'agent_tool', tool: BROWSE_TOOL, policy: 'allow', outcome: 'browse_blocked' });
        return finish(lastSaid(), 'failed', 'browse_blocked');
      }
      throw err;
    }
    const u = usageOf(res);
    usage.calls += 1;
    usage.tokensIn += u.in;
    usage.tokensOut += u.out;
    usage.neurons = usage.neurons == null || u.neurons == null ? null : usage.neurons + u.neurons;
    usage.microUsd = (usage.microUsd ?? 0) + callMicroUsd(model, u);

    const calls = toolsOff ? [] : toolCallsOf(res);
    const text = textOf(res).trim();
    const end = calls.find((c) => c.name === FINISH_TOOL);
    if (end) {
      const f = finishOf(end.args);
      if (f) {
        deps.log({ event: 'agent_tool', tool: FINISH_TOOL, policy: 'allow', outcome: f.outcome });
        return finish(f.line || text, f.outcome);
      }
    }
    if (calls.length === 0 || (end && calls.length === 1)) return answered(text);
    if (text) budget.spoke(deps.now());
    messages.push({
      role: 'assistant',
      content: text,
      tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })),
    });

    // Decide every call in the model's order (the loop guard counts in that order), then run the allowed reads at once.
    let codeRuns = 0;
    let browseCalls = 0;
    const planned: Planned[] = calls.map((call, i) => {
      if (call.name === FINISH_TOOL) return { call, run: false, reply: 'Refused: finish takes a known outcome, "cant_do" or "nothing_new", and ends the run alone.' };
      if (i >= MAX_CALLS_PER_STEP) return { call, run: false, reply: 'Refused: too many tool calls in one step.' };
      if (input.maxCalls != null && made >= input.maxCalls) return { call, run: false, reply: 'Refused: this turn may make no more tool calls. Answer with what you have.' };
      made += 1;
      const looping = loop.check(call.name, call.args);
      if (looping) return { call, run: false, reply: looping };
      // The family lock, in the model's order, so a step that mixes the two runs only the first family it named.
      const fam = locking && !deps.tools.neutral?.(call.name) ? familyOf(call.name, call.name === BROWSE_TOOL ? null : deps.tools.markOf(call.name)) : null;
      if (fam && family && fam !== family) {
        tally.refused += 1;
        deps.log({ event: 'agent_tool', tool: deps.tools.markOf(call.name) || call.name === BROWSE_TOOL ? call.name : 'unknown', policy: 'block', outcome: 'family_locked' });
        return { call, run: false, reply: family === 'web' ? WEB_LOCKED_REPLY : PERSONAL_LOCKED_REPLY };
      }
      // One code run counts as one call of the step; its inner calls are the run budget's. One run a step at most.
      if (code && call.name === CODE_TOOL) {
        if (codeRuns >= MAX_CODE_RUNS_PER_STEP) {
          deps.log({ event: 'agent_tool', tool: CODE_TOOL, policy: 'block', outcome: 'not_run' });
          return { call, run: false, reply: `Refused: one ${CODE_TOOL} run per step. Put every call in one code.` };
        }
        codeRuns += 1;
        return { call, run: true, policy: 'allow' };
      }
      // Browse actions run one at a time, in the model's order, after the step's reads (C3.3).
      if (browse && call.name === BROWSE_TOOL) {
        if (browseCalls >= MAX_BROWSE_PER_STEP) {
          deps.log({ event: 'agent_tool', tool: BROWSE_TOOL, policy: 'block', outcome: 'not_run' });
          return { call, run: false, reply: `Refused: one ${BROWSE_TOOL} action per step. Read the page it returns before the next action.` };
        }
        browseCalls += 1;
        family = 'web';
        if (!hasBrowsed) {
          hasBrowsed = true;
          stepCap = Math.max(stepCap, browse.stepCap);
        }
        return { call, run: true, policy: 'allow' };
      }
      const mark = deps.tools.markOf(call.name);
      // Offered: a read the model was given; a draft the gateway lists for the agent's session (it becomes an ask).
      const policy = decide({ mark, background: input.background, offered: mark === 'read' ? offeredNames.has(call.name) : listedNames.has(call.name) });
      if (policy === 'allow') {
        if (fam) family = fam;
        return { call, run: true, policy };
      }
      if (policy === 'ask' && !asks.some((a) => a.tool === call.name)) {
        asks.push({ tool: call.name, title: deps.tools.titleOf(call.name) ?? call.name });
      }
      if (policy === 'block') tally.refused += 1;
      deps.log({ event: 'agent_tool', tool: mark ? call.name : 'unknown', policy, outcome: 'not_run' });
      const reply =
        policy === 'ask'
          ? 'Not done: this changes something, so the person decides. Say in one line what you would do.'
          : mark == null
            ? `Refused: there is no tool called that. Use only the tools you were given, or call ${FINISH_TOOL} with "cant_do".`
            : mark === 'read'
              ? 'Refused: this agent was not given that tool.'
              : 'Refused: a scheduled run never changes anything.';
      return { call, run: false, reply };
    });
    const runs: (CodeRunReport | null)[] = planned.map(() => null);
    const results = await Promise.all(
      planned.map(async (p, i) => {
        if (!p.run) return null;
        if (browse && p.call.name === BROWSE_TOOL) return null;
        if (code && p.call.name === CODE_TOOL) {
          try {
            const r = await code.run(p.call.args, { background: input.background });
            runs[i] = r;
            return codeToolResult(r);
          } catch {
            return TOOL_FAILED;
          }
        }
        try {
          return await deps.tools.call(p.call.name, p.call.args);
        } catch {
          return TOOL_FAILED;
        }
      }),
    );
    // The browse calls, one at a time in the model's order; the first that ends the run stops the rest (C3.3, C3.6).
    const browsed = new Map<number, { text: string; line: string | null; outcome: string } | null>();
    let ended: { end: BrowseEnd; text: string } | null = null;
    for (const [i, p] of planned.entries()) {
      if (!browse || !p.run || p.call.name !== BROWSE_TOOL) continue;
      if (ended) {
        browsed.set(i, null);
        continue;
      }
      // A page opened twice already is not opened again: the model has its text, and alternating between two pages
      // (A, B, A, B) passes the loop guard while it burns the run's steps and seconds (the founder's routine, 2026-12-15).
      const openUrl = openedUrlOf(p.call.args);
      if (openUrl && (opened.get(openUrl) ?? 0) >= MAX_OPENS_PER_URL) {
        tally.refused += 1;
        deps.log({ event: 'agent_tool', tool: BROWSE_TOOL, policy: 'allow', outcome: 'reopen_refused' });
        browsed.set(i, { text: REOPEN_REPLY, line: null, outcome: 'reopen_refused' });
        continue;
      }
      if (openUrl) opened.set(openUrl, (opened.get(openUrl) ?? 0) + 1);
      const r = await browse.step(p.call.args);
      if (!r.ok) {
        if (r.error === 'unavailable') tally.failed += 1;
        else tally.refused += 1;
        deps.log({ event: 'agent_tool', tool: BROWSE_TOOL, policy: 'allow', outcome: r.error });
        browsed.set(i, { text: r.error === 'unavailable' ? BROWSE_UNAVAILABLE_REPLY : `Refused: ${r.error === 'identifier' ? 'an action never carries an address or another long identifier' : 'that is not a valid browse action'}.`, line: null, outcome: r.error });
        continue;
      }
      browseSteps += 1;
      const out = r.step.output;
      // A page the browser showed is a source the reply may cite, as a page web_read read is (the app's chips).
      if ('host' in out) {
        const source = webSourcesCard([{ host: out.host, title: out.title || null }]);
        if (source) addCard(cards, { ...source });
      }
      const outcome = r.step.end ?? ('blocked' in out ? out.blocked : 'ok');
      if ('blocked' in out) tally.refused += 1;
      else tally.ok += 1;
      deps.log({ event: 'agent_tool', tool: BROWSE_TOOL, policy: 'allow', outcome, bytes: r.step.text.length });
      if (r.step.ask) {
        // Keyed by its ref, never by the tool's name: each ask is its own step for the person (C6.2).
        const ask = r.step.ask;
        if (!asks.some((a) => a.ref === ask.ref)) asks.push({ tool: BROWSE_TOOL, title: ask.title, ref: ask.ref });
      }
      if (r.step.end) ended = { end: r.step.end, text: r.step.text };
      browsed.set(i, { text: r.step.text, line: browseSummary(browseSteps, p.call.args, r.step), outcome });
    }
    if (ended) {
      // A submit, a sign-in, a payment, a cap or a stop ends the run at once with what the model said (C3.6, C6.1).
      const how = BROWSE_END[ended.end];
      return finish(text || lastSaid(), how.status, how.reason);
    }

    for (const [i, p] of planned.entries()) {
      const reply = (content: string) => messages.push({ role: 'tool', tool_call_id: p.call.id, name: p.call.name, content });
      if (browsed.has(i)) {
        const b = browsed.get(i);
        if (!b) {
          reply('Not run: the run ended on an earlier action.');
          continue;
        }
        // Only the last page stays whole; the earlier ones collapse to their line each (C5.4).
        if (b.line) {
          for (const o of observations.splice(0)) messages[o.index] = { ...messages[o.index], content: o.line };
          observations.push({ index: messages.length, line: b.line });
        }
        reply(b.text);
        continue;
      }
      const result = results[i];
      if (!p.run || !result) {
        reply(p.run ? 'The tool failed.' : p.reply);
        continue;
      }
      const resultText = result.content.map((c) => c.text).join('\n');
      deps.log({ event: 'agent_tool', tool: p.call.name, policy: p.policy, outcome: result.status, ...(result.error ? { error: result.error } : {}), bytes: resultText.length });
      const run = runs[i];
      if (run) {
        // A code run's cards come from the inner results the host saw, never from the code's return value.
        if (result.status === 'ok') tally.ok += 1;
        else tally.failed += 1;
        for (const doc of run.cards) if (isCardDocument(doc)) addCard(cards, doc);
        reply(capResult(resultText));
        continue;
      }
      if (result.status === 'ok') {
        tally.ok += 1;
        if (isCardDocument(result.structuredContent)) addCard(cards, result.structuredContent);
      } else {
        tally.failed += 1;
      }
      const whole = result.status === 'ok' && result.structuredContent ? `${resultText}\n${JSON.stringify(result.structuredContent)}` : resultText;
      reply(capResult(whole, WEB_TOOL_NAMES.includes(p.call.name) ? WEB_RESULT_MAX_CHARS : undefined));
    }
  }
  // The step cap. When every read the run made failed, the run did not run out of steps, it ran out of reads: it ends
  // `tool_failed` with the plane's own line, never the model's last words. Otherwise it pauses and asks, with what the
  // model said last.
  if (tally.failed > 0 && tally.ok === 0) return finish(STEP_CAP_FAILED_LINE, 'tool_failed', 'tool_failed');
  return finish(lastSaid(), 'needs_you', 'step_cap');
}
