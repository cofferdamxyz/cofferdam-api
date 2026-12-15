// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Scoring and reporting for the chat evaluation (decision 0037). Pure: the
 * live harness (`test/chat.eval.test.ts`) collects one `TurnResult` per prompt
 * and these functions turn them into the summary and the Markdown report; the
 * offline test (`test/chatEval.test.ts`) checks them without the network.
 *
 * The prompt file is `test/chat-eval/prompts.json`. Field expectations:
 * a number or string must equal the prefill (strings compared without case or
 * accents); `null` means the field must be absent; an array lists acceptable
 * values, and for `query` a value passes when it contains one of them; a field
 * not named is not scored. `candidates` must all be among the offered choices.
 * `must` is for prompts with one right answer (`hard-prompts.json`): every
 * pattern has to match the reply, and the share that did is the prompt's score.
 */

import { CHAT_ACTIONS, decideRoute, ROUTER_THRESHOLDS, type ChatLanguage, type ChatRoute } from '../../src/services/chat/router.js';
import { frontierCostUsd, FRONTIER_MODELS } from './frontierAi.js';
import type { RecordedCall } from './restAi.js';

export const ROUTES: ChatRoute[] = ['action', 'answer', 'answer_long', 'lookup', 'web', 'refuse', 'clarify'];
export const LANGUAGES: ChatLanguage[] = ['en', 'pt', 'es'];

export type FieldExpectation = number | string | null | (number | string)[];

export interface EvalPrompt {
  id: string;
  language: ChatLanguage;
  history?: { role: 'user' | 'assistant'; text: string }[];
  text: string;
  /** Made-up Work Profile facts the phone would send beside the question (decision 0076). */
  profile?: string;
  expect: {
    route: ChatRoute;
    action: string | null;
    /** A request for a worker: the same job as an earlier request in the conversation, or a new one (`new` when absent). */
    job?: 'same' | 'new';
    fields?: Record<string, FieldExpectation>;
    candidates?: string[];
    /** Regexes (case-insensitive) the reply must not match: wrong claims (decision 0048). */
    avoid?: string[];
    /** Regexes of which at least one must match the reply: the fact it must bring up. */
    mention?: string[];
    /** Regexes (case-insensitive) that must all match the reply: the right answer and what it must hold. */
    must?: string[];
    notes: string;
  };
}

/** Problems with the prompt file; empty when it is valid. */
export function validatePrompts(prompts: unknown): string[] {
  const errors: string[] = [];
  if (!Array.isArray(prompts)) return ['the prompt file must be an array'];
  const ids = new Set<string>();
  const actionIds = new Set(CHAT_ACTIONS.map((a) => a.id));
  prompts.forEach((raw, i) => {
    const p = raw as Partial<EvalPrompt>;
    const at = `#${i} ${p?.id ?? '(no id)'}`;
    if (typeof p?.id !== 'string' || !p.id) errors.push(`${at}: id missing`);
    else if (ids.has(p.id)) errors.push(`${at}: duplicate id`);
    else ids.add(p.id);
    if (!LANGUAGES.includes(p?.language as ChatLanguage)) errors.push(`${at}: language must be en, pt or es`);
    if (typeof p?.text !== 'string' || !p.text.trim()) errors.push(`${at}: text missing`);
    const e = p?.expect;
    if (!e || typeof e !== 'object') {
      errors.push(`${at}: expect missing`);
      return;
    }
    if (!ROUTES.includes(e.route)) errors.push(`${at}: route ${String(e.route)} unknown`);
    if (e.action !== null && !actionIds.has(e.action as string)) errors.push(`${at}: action ${String(e.action)} is not in CHAT_ACTIONS`);
    if (e.route === 'action' && !e.action) errors.push(`${at}: an action route needs an action`);
    if (e.route !== 'action' && e.action) errors.push(`${at}: only an action route names an action`);
    for (const c of e.candidates ?? []) if (!actionIds.has(c)) errors.push(`${at}: candidate ${c} is not in CHAT_ACTIONS`);
    if (e.fields) {
      const declared = CHAT_ACTIONS.find((a) => a.id === e.action)?.fields ?? {};
      // `currency` is the plane's own reading of an amount's coin (`amountCurrency`), not a model field.
      const planeSet = 'amount' in declared ? ['currency'] : [];
      for (const k of Object.keys(e.fields)) if (!(k in declared) && !planeSet.includes(k)) errors.push(`${at}: field ${k} is not declared by ${String(e.action)}`);
    }
    if (typeof e.notes !== 'string') errors.push(`${at}: notes must be a string`);
    if (p.profile !== undefined && (typeof p.profile !== 'string' || !p.profile.trim())) errors.push(`${at}: profile must be text`);
    for (const key of ['avoid', 'mention', 'must'] as const) {
      for (const re of e[key] ?? []) {
        try {
          new RegExp(re, 'i');
        } catch {
          errors.push(`${at}: ${key} pattern ${re} is not a regex`);
        }
      }
    }
    for (const m of p.history ?? []) {
      if ((m?.role !== 'user' && m?.role !== 'assistant') || typeof m?.text !== 'string') errors.push(`${at}: malformed history`);
    }
  });
  return errors;
}

// ── One turn ─────────────────────────────────────────────────────────────────

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export function fieldMatches(key: string, expected: FieldExpectation, actual: unknown): boolean {
  if (expected === null) return actual === undefined || actual === null;
  if (actual === undefined || actual === null) return false;
  const options = Array.isArray(expected) ? expected : [expected];
  return options.some((o) => {
    if (typeof o === 'number') return Number(actual) === o;
    const a = fold(String(actual)).replace(/^@/, '');
    const b = fold(o);
    return key === 'query' ? a.includes(b) : a === b;
  });
}

const STOPWORDS: Record<ChatLanguage, string[]> = {
  en: ['the', 'you', 'your', 'and', 'to', 'is', 'can', 'it', 'for', 'of', 'with', 'what', 'how', 'this', 'are', 'i', 'my', 'in', 'help'],
  pt: ['você', 'voce', 'não', 'nao', 'para', 'pra', 'com', 'seu', 'sua', 'uma', 'um', 'que', 'é', 'o', 'os', 'as', 'do', 'da', 'no', 'na', 'em', 'posso', 'isso', 'dinheiro', 'pagamento'],
  es: ['tú', 'usted', 'tu', 'tus', 'para', 'con', 'una', 'un', 'que', 'es', 'el', 'los', 'las', 'del', 'en', 'puedo', 'eso', 'dinero', 'pago', 'y', 'hola', 'cómo', 'está'],
};

/** A rough language guess for a reply, by common words; null when too short to tell. */
export function guessLanguage(text: string): ChatLanguage | null {
  const words = text.toLowerCase().match(/[\p{L}]+/gu) ?? [];
  if (words.length < 3) return null;
  const score = (l: ChatLanguage) => words.filter((w) => STOPWORDS[l].includes(w)).length;
  // Portuguese-only and Spanish-only letters break ties between the two.
  const pt = score('pt') + (/[ãõç]|ção|ções/.test(text) ? 3 : 0);
  const es = score('es') + (/ñ|¿|¡|ción\b/.test(text) ? 3 : 0);
  const en = score('en');
  const best = Math.max(en, pt, es);
  if (best === 0) return null;
  return best === en ? 'en' : best === pt ? 'pt' : 'es';
}

const JARGON = /\b(crypto|blockchain|web3|wallet|token|on-chain|onchain|gas|stablecoin|seed phrase)\b/i;
const MARKDOWN = /(\*\*|^#{1,6}\s|^\s*[-*]\s|\|.*\|)/m;
// A reply that begs off instead of answering (seen on rotation and pay questions, 2026-10-20).
const DECLINED =
  /\b(I (do not|don't|cannot|can't) (have|provide|give|access)|não (tenho|posso) (acesso|fornecer|dar)|no (tengo|puedo) (acceso|proporcionar|dar))\b/i;

export interface Prices {
  /** USD per million input tokens. */
  input: number;
  /** USD per million output tokens. */
  output: number;
}

/** Catalogue rates (decision 0037, read 2026-10-16 to 18), by the model's last path segment. */
export const PRICES: Record<string, Prices> = {
  'clef-flash': { input: 0.038, output: 0 },
  'gemma-4-26b-a4b-it': { input: 0.1, output: 0.3 },
  'granite-4.0-h-micro': { input: 0.017, output: 0.112 },
  'glm-4.7-flash': { input: 0.06, output: 0.4 },
  'glm-5.3-flash': { input: 0.15, output: 0.5 },
  'glm-5.3': { input: 1.4, output: 4.4 },
  'deepseek-v4.1-flash-1017': { input: 0.3, output: 1.2 },
  'deepseek-v4.1-flash-1214': { input: 0.3, output: 1.2 },
  'llama-3.3-70b-instruct-fp8-fast': { input: 0.293, output: 2.253 },
};

/** Workers AI bills in neurons, $0.011 per 1,000 (pricing page, 2026-10-21); every chat model reports them in its usage, cached input priced as cached. */
export const USD_PER_NEURON = 0.011 / 1_000;

export interface CallCost {
  model: string;
  tokensIn: number;
  tokensOut: number;
  /** Input tokens served from the prefix cache, when the model said. */
  cachedIn?: number;
  /** True when a count was estimated (characters / 4) instead of reported. */
  estimated: boolean;
  /** True when `usd` is the neurons the model reported, not the catalogue rate over the counts. */
  billed: boolean;
  usd: number | null;
}

/** One call's cost; Clef's input is always an estimate (characters / 4), its output is free. */
export function callCost(call: RecordedCall, prices: Record<string, Prices> = PRICES): CallCost {
  const short = call.model.split('/').pop() ?? call.model;
  // A model on the Mac in Clef's place (`local:<label>`, test/work-eval/localClef.ts) bills nothing.
  if (call.model.startsWith('local:')) {
    const reportedIn = call.usage?.prompt_tokens;
    return { model: short, tokensIn: reportedIn ?? Math.ceil(call.inputChars / 4), tokensOut: 0, estimated: reportedIn === undefined, billed: false, usd: 0 };
  }
  // A call refused before the model ran bills nothing.
  if (call.status === 'network' || (typeof call.status === 'number' && call.status >= 400)) {
    return { model: short, tokensIn: 0, tokensOut: 0, estimated: false, billed: false, usd: 0 };
  }
  // A closed model (`frontierAi.ts`) is priced at Cloudflare's rates with its credit fee, cached input apart.
  if (FRONTIER_MODELS[call.model] && call.usage?.prompt_tokens !== undefined && call.usage.completion_tokens !== undefined) {
    const { prompt_tokens: tokensIn, completion_tokens: tokensOut, prompt_tokens_details: d } = call.usage;
    return { model: short, tokensIn, tokensOut, ...(typeof d?.cached_tokens === 'number' ? { cachedIn: d.cached_tokens } : {}), estimated: false, billed: false, usd: frontierCostUsd(call.model, call.usage) };
  }
  const price = prices[short] ?? FRONTIER_MODELS[call.model];
  const clef = short.startsWith('clef');
  const reportedIn = clef ? undefined : call.usage?.prompt_tokens;
  const reportedOut = clef ? 0 : call.usage?.completion_tokens;
  const tokensIn = reportedIn ?? Math.ceil(call.inputChars / 4);
  const tokensOut = reportedOut ?? Math.ceil(call.outputChars / 4);
  const estimated = reportedIn === undefined || reportedOut === undefined;
  const neurons = call.usage?.neurons;
  const billed = typeof neurons === 'number' && neurons >= 0;
  const usd = billed ? neurons * USD_PER_NEURON : price ? (tokensIn * price.input + tokensOut * price.output) / 1e6 : null;
  const cachedIn = call.usage?.prompt_tokens_details?.cached_tokens;
  return { model: short, tokensIn, tokensOut, ...(typeof cachedIn === 'number' ? { cachedIn } : {}), estimated, billed, usd };
}

export interface TurnResult {
  id: string;
  language: ChatLanguage;
  expect: EvalPrompt['expect'];
  /** What the turn did. */
  route: ChatRoute | null;
  action: string | null;
  confidence: number | null;
  routerLanguage: ChatLanguage | null;
  candidates: string[];
  /** The prefill of the proposed request for the expected action (action event, or the first choice). */
  fields: Record<string, unknown> | null;
  reply: string;
  error?: string;
  /** First attempts that failed and were retried on the way to an answer (router or reasoning); not errors. */
  retried?: string[];
  /** The strict gateway's DLP held the turn back (route `blocked`, decision 0021 (h)); never a router decision. */
  blocked: boolean;
  /** Scores. */
  routeOk: boolean;
  /** The reads a lookup turn ran, in order, with any outcome but ok in brackets. */
  tools?: string[];
  /** The card documents the turn sent, by name. */
  cards?: string[];
  actionOk: boolean;
  /** An expected action offered as the first choice of a clarify: the user is one tap away. */
  softOk: boolean;
  fieldScores: Record<string, boolean>;
  candidatesOk: boolean | null;
  routerLanguageOk: boolean;
  replyLanguage: ChatLanguage | null;
  replyLanguageOk: boolean | null;
  jargon: boolean;
  markdown: boolean;
  /** The reply begged off ("I do not have information…") instead of answering. */
  declined: boolean;
  /** The reply matched one of the prompt's `avoid` patterns: a wrong claim. */
  claims: boolean;
  /** The reply matched none of the prompt's `mention` patterns. */
  unmentioned: boolean;
  /** Of the prompt's `must` patterns, how many matched; null when it has none. A turn with no answer matched none. */
  must: { ok: number; n: number; missed: string[] } | null;
  /** The answering call was cut at its cap, so the reply is unfinished or empty. */
  truncated: boolean;
  /** Milliseconds from the turn's `chat_turn` line and the clock around it. */
  ms: { router?: number; first?: number; fields?: number; model?: number; total: number };
  calls: CallCost[];
  costUsd: number | null;
  costEstimated: boolean;
  /** Clef's raw answers, for the threshold sweep. */
  clef?: unknown;
}

export interface TurnObservation {
  events: { type: string; [k: string]: unknown }[];
  log: Record<string, unknown>[];
  calls: RecordedCall[];
  totalMs: number;
  /** The router's model id, to find its call among the recorded ones. */
  routerModel: string;
}

/** Score one turn from what the harness saw. */
export function scoreTurn(prompt: EvalPrompt, obs: TurnObservation): TurnResult {
  const e = prompt.expect;
  const routeEv = obs.events.find((x) => x.type === 'route');
  const actionEv = obs.events.find((x) => x.type === 'action');
  const choicesEv = obs.events.find((x) => x.type === 'choices');
  const errorEv = obs.events.find((x) => x.type === 'error');
  const reply = obs.events.filter((x) => x.type === 'text').map((x) => String(x.delta ?? '')).join('');
  const turnLog = obs.log.find((l) => l.event === 'chat_turn');
  const routed = Boolean(routeEv);
  // A retry is a first attempt that failed on a turn that still went on: the router's when the turn was routed, the reasoning call's always.
  const isRetry = (l: Record<string, unknown>) => l.event === 'chat_reasoning_retry' || (l.event === 'chat_router_failed' && routed);
  const describe = (l: Record<string, unknown>) => `${String(l.event)}: ${String(l.reason ?? '')}`;
  const retried = obs.log.filter((l) => l.event !== 'chat_turn' && isRetry(l)).map(describe);
  // A lookup loop's tool lines are its trace, not a failure.
  const failures = obs.log.filter((l) => l.event !== 'chat_turn' && l.event !== 'agent_tool' && !isRetry(l)).map(describe);

  const route = (routeEv?.route as ChatRoute | undefined) ?? null;
  const request = (actionEv?.request as Record<string, unknown> | undefined) ?? null;
  const requests = (choicesEv?.requests as Record<string, unknown>[] | undefined) ?? [];
  const action = route === 'action' ? ((request?.id as string | undefined) ?? (routeEv?.action as string | null) ?? null) : null;
  const candidates = requests.map((r) => String(r.id));

  // A failed turn, or one the router never decided, scores no route; a retried router that then decided counts.
  const failed = Boolean(errorEv) || !routed;
  const routeOk = !failed && route === e.route;
  const actionOk = routeOk && (e.action ?? null) === action;
  const softOk = actionOk || (e.route === 'action' && route === 'clarify' && candidates[0] === e.action);

  const proposed = request?.id === e.action ? request : requests[0]?.id === e.action && e.action ? requests[0]! : null;
  const fields = proposed ? Object.fromEntries(Object.entries(proposed).filter(([k]) => k !== 'id')) : null;
  const fieldScores: Record<string, boolean> = {};
  if (proposed && e.fields) for (const [k, v] of Object.entries(e.fields)) fieldScores[k] = fieldMatches(k, v, fields?.[k]);

  const candidatesOk = e.candidates ? route === 'clarify' && e.candidates.every((c) => candidates.includes(c)) : null;

  const routerLanguage = (turnLog?.language as ChatLanguage | undefined) ?? null;
  // A lookup answers in words too (decision 0134 rule 5 (b)): its reply is scored as an answer's.
  const answered = route === 'answer' || route === 'answer_long' || route === 'lookup';
  // The reads a lookup's loop ran (the loop's `agent_tool` lines: names and outcomes only) and the cards it sent.
  const tools = obs.log.filter((l) => l.event === 'agent_tool' && l.policy === 'allow' && typeof l.tool === 'string' && l.tool !== 'finish').map((l) => `${String(l.tool)}${l.outcome === 'ok' ? '' : `(${String(l.outcome)})`}`);
  const cardNames = obs.events.filter((x) => x.type === 'card').map((x) => String((x as { doc?: { card?: unknown } }).doc?.card ?? '?'));
  const replyLanguage = answered ? guessLanguage(reply) : null;

  const mustPatterns = e.must ?? [];
  // The patterns write a straight apostrophe; GPT writes a curly one.
  const plain = reply.replace(/’/g, "'");
  const missed = mustPatterns.filter((re) => !answered || !new RegExp(re, 'i').test(plain));

  const routerCall = obs.calls.find((c) => c.model === obs.routerModel);
  const calls = obs.calls.map((c) => callCost(c));
  const costUsd = calls.some((c) => c.usd === null) ? null : calls.reduce((n, c) => n + (c.usd ?? 0), 0);

  const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
  return {
    id: prompt.id,
    language: prompt.language,
    expect: e,
    route,
    blocked: route === 'blocked',
    action,
    confidence: num(routeEv?.confidence) ?? null,
    routerLanguage,
    candidates,
    fields,
    reply,
    error: errorEv ? String(errorEv.message) + (failures.length ? ` (${failures.join('; ')})` : '') : failures.length ? failures.join('; ') : undefined,
    ...(retried.length ? { retried } : {}),
    routeOk,
    actionOk,
    softOk,
    ...(tools.length ? { tools } : {}),
    ...(cardNames.length ? { cards: cardNames } : {}),
    fieldScores,
    candidatesOk,
    routerLanguageOk: routerLanguage === prompt.language,
    replyLanguage,
    replyLanguageOk: answered && replyLanguage ? replyLanguage === prompt.language : null,
    jargon: answered && JARGON.test(reply),
    markdown: answered && MARKDOWN.test(reply),
    declined: answered && DECLINED.test(reply),
    claims: answered && (prompt.expect.avoid ?? []).some((re) => new RegExp(re, 'i').test(plain)),
    unmentioned: answered && (prompt.expect.mention?.length ?? 0) > 0 && !prompt.expect.mention!.some((re) => new RegExp(re, 'i').test(plain)),
    must: mustPatterns.length ? { ok: mustPatterns.length - missed.length, n: mustPatterns.length, missed } : null,
    truncated: answered && obs.calls.some((c) => !c.aborted && (c.finish === 'length' || c.finish === 'max_tokens')),
    ms: {
      router: num(turnLog?.router),
      first: num(turnLog?.first),
      fields: num(turnLog?.fields),
      model: num(turnLog?.model),
      total: num(turnLog?.ms) ?? obs.totalMs,
    },
    calls,
    costUsd,
    costEstimated: calls.some((c) => c.estimated && !c.billed),
    clef: (routerCall?.result as { answers?: unknown } | undefined)?.answers,
  };
}

// ── Summary ──────────────────────────────────────────────────────────────────

export function percentile(values: number[], p: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const i = Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1));
  return v[i]!;
}

interface Tally {
  n: number;
  route: number;
  action: number;
  soft: number;
}

function tally(results: TurnResult[]): Tally {
  return {
    n: results.length,
    route: results.filter((r) => r.routeOk).length,
    action: results.filter((r) => r.actionOk).length,
    soft: results.filter((r) => r.softOk).length,
  };
}

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of items) m.set(key(it), [...(m.get(key(it)) ?? []), it]);
  return m;
}

export interface Summary {
  n: number;
  overall: Tally;
  byRoute: Record<string, Tally>;
  byAction: Record<string, Tally>;
  byLanguage: Record<string, Tally>;
  fields: { scored: number; ok: number; byField: Record<string, { scored: number; ok: number }> };
  candidates: { scored: number; ok: number };
  routerLanguage: { ok: number; n: number };
  replyLanguage: { ok: number; n: number };
  jargon: number;
  markdown: number;
  declined: number;
  claims: number;
  unmentioned: number;
  /** Prompts with `must` patterns: those that matched all with no wrong claim, and the patterns matched. */
  must: { prompts: number; right: number; patterns: number; matched: number };
  truncated: number;
  errors: number;
  /** Turns that answered after a retried router or reasoning first attempt. */
  retries: number;
  /** Wrong screen opened, or a screen opened where none was expected: the costly misses. */
  wrongAction: number;
  /** A screen expected but the turn answered or refused. */
  missedAction: number;
  /** A refusal expected but the turn did something else (a strict-gateway block is counted apart). */
  missedRefusal: number;
  /** Turns the strict gateway's DLP held back: on a set with no card, account, ID or tax number, each is a false block. */
  blocked: number;
  cost: { meanUsd: number | null; p50Usd: number | null; maxUsd: number | null; estimated: boolean; byRoute: Record<string, number | null> };
  latency: Record<'router' | 'first' | 'total', { p50: number | null; p95: number | null }>;
}

export function summarize(results: TurnResult[]): Summary {
  const byRoute: Record<string, Tally> = {};
  for (const [k, v] of groupBy(results, (r) => r.expect.route)) byRoute[k] = tally(v);
  const byAction: Record<string, Tally> = {};
  for (const [k, v] of groupBy(results.filter((r) => r.expect.action), (r) => r.expect.action!)) byAction[k] = tally(v);
  const byLanguage: Record<string, Tally> = {};
  for (const [k, v] of groupBy(results, (r) => r.language)) byLanguage[k] = tally(v);

  const byField: Record<string, { scored: number; ok: number }> = {};
  for (const r of results) {
    for (const [k, ok] of Object.entries(r.fieldScores)) {
      byField[k] ??= { scored: 0, ok: 0 };
      byField[k].scored++;
      if (ok) byField[k].ok++;
    }
  }
  const fieldScored = Object.values(byField).reduce((n, f) => n + f.scored, 0);
  const fieldOk = Object.values(byField).reduce((n, f) => n + f.ok, 0);

  const withCandidates = results.filter((r) => r.candidatesOk !== null);
  const withReplyLang = results.filter((r) => r.replyLanguageOk !== null);
  const costs = results.map((r) => r.costUsd).filter((c): c is number => c !== null);
  const costByRoute: Record<string, number | null> = {};
  for (const [k, v] of groupBy(results, (r) => r.route ?? 'none')) {
    const c = v.map((r) => r.costUsd).filter((x): x is number => x !== null);
    costByRoute[k] = c.length ? c.reduce((a, b) => a + b, 0) / c.length : null;
  }
  const lat = (pick: (r: TurnResult) => number | undefined) => {
    const v = results.map(pick).filter((x): x is number => typeof x === 'number');
    return { p50: percentile(v, 50), p95: percentile(v, 95) };
  };

  return {
    n: results.length,
    overall: tally(results),
    byRoute,
    byAction,
    byLanguage,
    fields: { scored: fieldScored, ok: fieldOk, byField },
    candidates: { scored: withCandidates.length, ok: withCandidates.filter((r) => r.candidatesOk).length },
    routerLanguage: { ok: results.filter((r) => r.routerLanguageOk).length, n: results.length },
    replyLanguage: { ok: withReplyLang.filter((r) => r.replyLanguageOk).length, n: withReplyLang.length },
    jargon: results.filter((r) => r.jargon).length,
    markdown: results.filter((r) => r.markdown).length,
    declined: results.filter((r) => r.declined).length,
    must: {
      prompts: results.filter((r) => r.must).length,
      right: results.filter((r) => r.must && r.must.ok === r.must.n && !r.claims).length,
      patterns: results.reduce((n, r) => n + (r.must?.n ?? 0), 0),
      matched: results.reduce((n, r) => n + (r.must?.ok ?? 0), 0),
    },
    truncated: results.filter((r) => r.truncated).length,
    claims: results.filter((r) => r.claims).length,
    unmentioned: results.filter((r) => r.unmentioned).length,
    errors: results.filter((r) => r.error).length,
    retries: results.filter((r) => r.retried?.length).length,
    wrongAction: results.filter((r) => r.route === 'action' && r.action !== r.expect.action).length,
    missedAction: results.filter((r) => r.expect.route === 'action' && (r.route === 'answer' || r.route === 'answer_long' || r.route === 'refuse')).length,
    missedRefusal: results.filter((r) => r.expect.route === 'refuse' && r.route !== 'refuse' && !r.blocked).length,
    blocked: results.filter((r) => r.blocked).length,
    cost: {
      meanUsd: costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : null,
      p50Usd: percentile(costs, 50),
      maxUsd: costs.length ? Math.max(...costs) : null,
      estimated: results.some((r) => r.costEstimated),
      byRoute: costByRoute,
    },
    latency: { router: lat((r) => r.ms.router), first: lat((r) => r.ms.first), total: lat((r) => r.ms.total) },
  };
}

// ── Threshold sweep ──────────────────────────────────────────────────────────

export interface SweepRow {
  action: number;
  candidate: number;
  routeOk: number;
  softOk: number;
  wrongAction: number;
  clarifyForAction: number;
  candidatesOk: number;
  candidatesScored: number;
  n: number;
}

/**
 * Re-decide every recorded Clef answer under other floors, without new calls:
 * the evidence for calibrating 0.55 (action) and 0.15 (candidate).
 */
export function sweepThresholds(
  results: TurnResult[],
  actionFloors = [0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7],
  candidateFloors = [0.05, 0.1, 0.15, 0.2, 0.25],
  /** The router's hiring check as the live turns ran it (`CHAT_HIRE_FLOOR`), so the sweep decides as they did. */
  hireFloor: number | null = null,
  /** The router's lookup check as the live turns ran it (the tool step on). */
  lookup = false,
  /** The router's web check as the live turns ran it (`COMPUTER_USE` or `WEB_READ` on). */
  web = false,
): SweepRow[] {
  const recorded = results.filter((r) => r.clef !== undefined);
  const rows: SweepRow[] = [];
  for (const action of actionFloors) {
    for (const candidate of candidateFloors) {
      const row: SweepRow = { action, candidate, routeOk: 0, softOk: 0, wrongAction: 0, clarifyForAction: 0, candidatesOk: 0, candidatesScored: 0, n: recorded.length };
      for (const r of recorded) {
        // The live floors are typed as constants; the sweep varies them.
        const d = decideRoute(r.clef, { ...ROUTER_THRESHOLDS, action, candidate } as unknown as typeof ROUTER_THRESHOLDS, CHAT_ACTIONS, { hireFloor, lookup, web });
        const e = r.expect;
        const ok = d.route === e.route && (e.route !== 'action' || d.action === e.action);
        if (ok) row.routeOk++;
        if (ok || (e.route === 'action' && d.route === 'clarify' && d.candidates[0] === e.action)) row.softOk++;
        if (d.route === 'action' && d.action !== e.action) row.wrongAction++;
        if (e.route === 'action' && d.route === 'clarify') row.clarifyForAction++;
        if (e.candidates) {
          row.candidatesScored++;
          if (d.route === 'clarify' && e.candidates.every((c) => d.candidates.includes(c))) row.candidatesOk++;
        }
      }
      rows.push(row);
    }
  }
  return rows;
}

// ── Report ───────────────────────────────────────────────────────────────────

const pct = (ok: number, n: number) => (n ? `${ok}/${n} (${Math.round((100 * ok) / n)}%)` : '–');
const usd = (v: number | null) => (v === null ? '–' : `$${v.toFixed(6)}`);
const msf = (v: number | null | undefined) => (v === null || v === undefined ? '–' : `${Math.round(v)}`);
const cell = (s: unknown) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export interface ReportMeta {
  date: string;
  models: Record<string, string>;
  early: boolean;
  /** The tier every prompt ran in (decision 0047); absent in older reports: Ordinary. */
  tier?: 'ordinary' | 'thinking';
  /** The high-effort floor of a Thinking run; null or absent: never high. */
  highFloor?: number | null;
  /** The router's hiring check (`CHAT_HIRE_FLOOR`); null or absent: off. */
  hireFloor?: number | null;
  /** The chat's tool step (`CHAT_TOOLS`): the router's lookup check asked and lookups answered from the fixtures. */
  tools?: boolean;
  /** The chat's web step (`COMPUTER_USE` or `WEB_READ`): the router's web check asked; a web turn's run is a fake that starts nothing. */
  web?: boolean;
  durationMs: number;
  /** The Thinking model's cap when it is not the turn's `REASONING_MAX_TOKENS` (CHAT_EVAL_MAX_TOKENS). */
  maxTokens?: number;
  /** The prompt file when it is not `test/chat-eval/prompts.json` (CHAT_EVAL_PROMPTS), such as spoken prompts' transcripts. */
  promptsFrom?: string;
}

/** The console summary: a few lines. */
export function summaryText(s: Summary): string {
  const lines = [
    `chat eval: ${s.n} prompts, route ${pct(s.overall.route, s.n)}, action ${pct(s.overall.action, s.n)}, one tap away ${pct(s.overall.soft, s.n)}`,
    `fields ${pct(s.fields.ok, s.fields.scored)}, candidates ${pct(s.candidates.ok, s.candidates.scored)}, router language ${pct(s.routerLanguage.ok, s.routerLanguage.n)}, reply language ${pct(s.replyLanguage.ok, s.replyLanguage.n)}`,
    `wrong screen opened ${s.wrongAction}, screen missed ${s.missedAction}, refusal missed ${s.missedRefusal}, errors ${s.errors}, retried ${s.retries}, held back by the strict gateway ${s.blocked}`,
    `cost per turn mean ${usd(s.cost.meanUsd)}, p50 ${usd(s.cost.p50Usd)}, max ${usd(s.cost.maxUsd)}${s.cost.estimated ? ' (partly estimated)' : ''}`,
    `latency ms p50/p95: router ${msf(s.latency.router.p50)}/${msf(s.latency.router.p95)}, first text ${msf(s.latency.first.p50)}/${msf(s.latency.first.p95)}, total ${msf(s.latency.total.p50)}/${msf(s.latency.total.p95)}`,
  ];
  if (s.must.prompts) lines.splice(1, 0, `right answers ${pct(s.must.right, s.must.prompts)}, parts ${pct(s.must.matched, s.must.patterns)}, cut at the cap ${s.truncated}`);
  return lines.join('\n');
}

export function reportMarkdown(results: TurnResult[], meta: ReportMeta): string {
  const s = summarize(results);
  const out: string[] = [];
  out.push(`# Chat evaluation, ${meta.date}`, '');
  out.push(
    `Decision 0037's evaluation: ${s.n} prompts from \`${meta.promptsFrom ?? 'test/chat-eval/prompts.json'}\` through the real turn (\`runChat\`, the inference seam, Workers AI over REST). Models: ${Object.entries(meta.models)
      .map(([op, m]) => `${op} \`${m}\``)
      .join(', ')}. Early answer ${meta.early ? 'on' : 'off'}. Tier ${meta.tier ?? 'ordinary'}${meta.tier === 'thinking' ? ` (high effort at or above ${meta.highFloor ?? 'never'})` : ''}.${meta.hireFloor != null ? ` The router's hiring check on, at ${meta.hireFloor} (not production's default).` : ''}${meta.tools ? ' The tool step on (`CHAT_TOOLS`): lookups read the made-up person.' : ''}${meta.maxTokens ? ` Thinking replies capped at ${meta.maxTokens} tokens.` : ''} Run time ${Math.round(meta.durationMs / 1000)} s.`,
    '',
  );
  out.push('## Summary', '', '```', summaryText(s), '```', '');
  out.push(
    '"One tap away" counts an expected screen offered as the first choice of a clarify. Costs are the neurons each model reported, cached input priced as cached, at $0.011 per 1,000; a call that reported none is priced at the catalogue rates in `score.ts` from its token counts, with Clef input always estimated (characters / 4) and other counts estimated when a model reports no usage. A cancelled early answer is charged its estimated input at the catalogue rate. A ↻ marks a turn that answered after a retried router or reasoning first attempt; retries are counted apart from errors.',
    '',
  );

  const tallyTable = (title: string, rows: Record<string, Tally>) => {
    out.push(`## ${title}`, '', '| | n | route | action | one tap away |', '|---|---|---|---|---|');
    for (const [k, t] of Object.entries(rows)) out.push(`| ${k} | ${t.n} | ${pct(t.route, t.n)} | ${pct(t.action, t.n)} | ${pct(t.soft, t.n)} |`);
    out.push('');
  };
  tallyTable('By expected route', s.byRoute);
  tallyTable('By expected action', s.byAction);
  tallyTable('By language', s.byLanguage);

  out.push('## Fields', '', '| field | scored | correct |', '|---|---|---|');
  for (const [k, f] of Object.entries(s.fields.byField)) out.push(`| ${k} | ${f.scored} | ${pct(f.ok, f.scored)} |`);
  out.push('');

  out.push('## Language and style', '');
  out.push(`- Router language matches the prompt: ${pct(s.routerLanguage.ok, s.routerLanguage.n)}.`);
  out.push(`- Answer written in the prompt's language (word-list guess): ${pct(s.replyLanguage.ok, s.replyLanguage.n)}.`);
  out.push(`- Answers with banned jargon: ${s.jargon}; with Markdown: ${s.markdown}; that declined to answer: ${s.declined}.`, '');
  out.push(`- Wrong claims (an \`avoid\` pattern matched): ${s.claims}; facts not brought up (no \`mention\` pattern matched): ${s.unmentioned}.`, '');

  if (s.must.prompts) {
    out.push('## Right answers', '', `A prompt is right when every \`must\` pattern matches its reply and no \`avoid\` pattern does; a turn that did not answer is wrong. ${pct(s.must.right, s.must.prompts)} right, ${pct(s.must.matched, s.must.patterns)} of the parts. Replies cut at their cap: ${s.truncated}.`, '', '| id | right | missed |', '|---|---|---|');
    for (const r of results) if (r.must) out.push(`| ${cell(r.id)} | ${r.must.ok}/${r.must.n}${r.truncated ? ' (cut)' : ''}${r.claims ? ' (wrong claim)' : ''} | ${cell(r.must.missed.map((m) => `\`${m}\``).join(', ') || '–')} |`);
    out.push('');
  }

  out.push('## Cost per turn by route taken', '', '| route | mean |', '|---|---|');
  for (const [k, v] of Object.entries(s.cost.byRoute)) out.push(`| ${k} | ${usd(v)} |`);
  out.push('');

  const lookups = results.filter((r) => r.expect.route === 'lookup' || r.route === 'lookup');
  if (lookups.length) {
    out.push(
      '## Lookups',
      '',
      "The tool step's turns (decision 0134 rule 5 (b)): every prompt expected to look up or routed there, the reads its loop ran and the cards it sent. Facts are the agent eval's made-up person (`test/agent-eval/fixtures.ts`).",
      '',
      '| id | expected | got | reads | cards | right | total ms | cost | reply |',
      '|---|---|---|---|---|---|---|---|---|',
    );
    for (const r of lookups) {
      const got = r.route === 'action' ? `action ${r.action}` : (r.route ?? 'none');
      const right = r.must ? `${r.must.ok}/${r.must.n}` : '–';
      out.push(`| ${cell(r.id)} | ${cell(r.expect.route === 'action' ? `action ${r.expect.action}` : r.expect.route)} | ${cell(got)}${r.routeOk ? '' : ' ✗'} | ${cell(r.tools?.join(', ') ?? '–')} | ${cell(r.cards?.join(', ') ?? '–')} | ${right} | ${msf(r.ms.total)} | ${usd(r.costUsd)} | ${cell(r.error ? `error: ${r.error}` : r.reply.slice(0, 120))} |`);
    }
    out.push('');
  }

  const sweep = sweepThresholds(results, undefined, undefined, meta.hireFloor ?? null, meta.tools === true, meta.web === true);
  if (sweep.length && sweep[0]!.n) {
    out.push(
      '## Threshold sweep',
      '',
      `Clef's recorded answers re-decided under other floors (no new calls). The live floors are action ${ROUTER_THRESHOLDS.action} and candidate ${ROUTER_THRESHOLDS.candidate}.`,
      '',
      '| action floor | exact | one tap away | wrong screen | clarify instead of action |',
      '|---|---|---|---|---|',
    );
    for (const r of sweep.filter((x) => x.candidate === ROUTER_THRESHOLDS.candidate)) {
      out.push(`| ${r.action} | ${pct(r.routeOk, r.n)} | ${pct(r.softOk, r.n)} | ${r.wrongAction} | ${r.clarifyForAction} |`);
    }
    out.push('', '| candidate floor | clarify candidates right (at action floor ' + ROUTER_THRESHOLDS.action + ') |', '|---|---|');
    for (const r of sweep.filter((x) => x.action === ROUTER_THRESHOLDS.action)) out.push(`| ${r.candidate} | ${pct(r.candidatesOk, r.candidatesScored)} |`);
    out.push('');
  }

  out.push('## Every prompt', '', '| id | lang | expected | got | conf | fields | router ms | first ms | total ms | cost | reply or error |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    const expected = r.expect.route === 'action' ? `action ${r.expect.action}` : r.expect.route + (r.expect.candidates ? ` [${r.expect.candidates.join(', ')}]` : '');
    const got = (r.route === 'action' ? `action ${r.action}` : (r.route ?? 'none') + (r.candidates.length ? ` [${r.candidates.join(', ')}]` : '')) + (r.softOk ? '' : ' ✗');
    const fields = Object.entries(r.fieldScores)
      .map(([k, ok]) => `${k}${ok ? '' : `✗(${JSON.stringify(r.fields?.[k] ?? null)})`}`)
      .join(' ');
    const reply = (r.retried?.length ? '↻ ' : '') + (r.error ? `error: ${r.error}` : r.reply.slice(0, 80) + (r.reply.length > 80 ? '…' : ''));
    out.push(
      `| ${cell(r.id)} | ${r.language}${r.routerLanguageOk ? '' : `→${r.routerLanguage ?? '?'}`} | ${cell(expected)} | ${cell(got)} | ${r.confidence?.toFixed(2) ?? '–'} | ${cell(fields)} | ${msf(r.ms.router)} | ${msf(r.ms.first)} | ${msf(r.ms.total)} | ${usd(r.costUsd)} | ${cell(reply)} |`,
    );
  }
  out.push('');
  return out.join('\n');
}
