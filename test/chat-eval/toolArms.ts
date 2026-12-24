// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The arms of the chat's tool evaluation (`test/chatArms.eval.test.ts`; checked offline by `test/chatArms.test.ts`):
 * the same message answered six ways, to see whether a model that calls tools can replace the router's choice of a
 * screen, and which model should.
 *
 *  - `routed`: today's turn, `runChat`, as the chat evaluation calls it.
 *  - `gemma`, `low`, `high`: the router's safety answers, then the agents' loop (`runAgent`) with every tool, on Gemma
 *    with its thinking off or on DeepSeek at low or high effort.
 *  - `auto`: the router's own answers pick the model (`chooseModel`). Gemma answers plain messages in a stream that
 *    starts beside the router and holds one tool, `need_tools`, that hands the message up to DeepSeek.
 *  - `agent`: the agent evaluation's prompts on Gemma with its reasoning truly off (`thinkingOffAi`).
 *
 * DeepSeek also holds a stand-in for starting a browsing run (`BROWSE_TOOL`), never Gemma: it records the task, starts
 * nothing, and ends the turn with the line today's web route ends with.
 *
 * The prepare tools live here only. Each fills in one screen and changes nothing: the person confirms in the app
 * (workspace decision 0024). Code, never a model, decides what money may be on a card (`checkAmount`,
 * `checkRecipient`): the amount and the person paid must be in the person's own messages, and the coin is read from
 * them by the plane's rule (`amountCurrency`, workspace decision 0100 question 7). Whatever fails is left empty.
 *
 * Every model call of a turn can be recorded (`recordingAi`) and played back (`replayAi`). Playback is strict: a request
 * nobody recorded throws `UnrecordedRequest`, it never gets a guess.
 */

import { createHash } from 'node:crypto';

import type { JsonSchema, ToolDescriptor, ToolResult } from '@cofferdam/tools';
import { violation } from '@cofferdam/tools/schema';

import type { Env } from '../../src/env.js';
import { toolOwnerOf } from '../../src/services/agents/execute.js';
import { runAgent, toolCallsOf, usageOf, type AgentTools } from '../../src/services/agents/run.js';
import {
  agentBrief,
  amountCurrency,
  answerSystem,
  chunkText,
  DLP_BLOCK_CODE,
  FIXED_TEXT,
  isStrictBlock,
  mentionsOtherCurrency,
  messageText,
  parseChatRequest,
  REPLY_LANGUAGE_NAMES,
  ROUTER_FIRST_TRY_MS,
  routerState,
  runChat,
  sseJson,
  thinkingOff,
  type AmountCurrency,
  type ChatEvent,
  type ChatInference,
  type ChatMessage,
} from '../../src/services/chat/run.js';
import { CHAT_ACTIONS, decideRoute, namesSite, REASONING_LEGEND, ROUTER_THRESHOLDS, routerQuestions, scheduleDay, type ChatLanguage } from '../../src/services/chat/router.js';
import { CHAT_TOOL_NAMES, chatTools, nowLine } from '../../src/services/chat/tools.js';
import { createInference, InferenceTimeout, type AiBinding, type InferenceEnv } from '../../src/services/inference/index.js';
import { chatToolStep } from '../../src/routes/chat.js';
import { chatSession } from '../../src/tools/sessions.js';
import type { ToolDeps } from '../../src/tools/types.js';
import { fixtureSources, LOCALES, nowIn, OWNER_ROOT, ZONES, type FixtureVariant } from '../agent-eval/fixtures.js';
import { RestAiError, type RecordedCall } from './restAi.js';
import { scoreTurn, type TurnObservation, type TurnResult } from './score.js';
import { BROWSE_TOOL, type ArmPrompt, type LastTurn } from './toolPrompts.js';

// ── Arms and settings ────────────────────────────────────────────────────────

export const ARMS = ['routed', 'gemma', 'low', 'high', 'auto', 'agent'] as const;
export type Arm = (typeof ARMS)[number];
/** The arms that answer the chat prompts; `agent` runs the agent evaluation's own. */
export type ChatArm = Exclude<Arm, 'agent'>;
type LoopArm = 'gemma' | 'low' | 'high';

/** Where the router's answers send a message to DeepSeek, and to its high effort. */
export interface Cutoffs {
  /** Below this chance that no screen is needed, the message goes to the model with the tools. */
  none: number;
  /** From this score on the lookup question, too. */
  lookup: number;
  /** From this reasoning score, at high effort. */
  high: number;
}
export const DEFAULT_CUTOFFS: Cutoffs = { none: 0.5, lookup: 0.5, high: 0.7 };

/** The hiring check's floor, as production sets it (`CHAT_HIRE_FLOOR`). */
export const HIRE_FLOOR = 0.5;

/** A loop's steps, tool calls and tokens: a step's cap on Gemma and at low effort, the whole turn's at high effort. */
export const ARM_LIMITS = {
  gemma: { stepCap: 4, maxCalls: 6, maxTokens: 1_200 },
  low: { stepCap: 4, maxCalls: 6, maxTokens: 1_200 },
  high: { stepCap: 4, maxCalls: 6, maxTokens: 4_000 },
} as const;
/** The least a step is given once a high-effort turn has used its tokens, so it can still end in a sentence. */
const MIN_STEP_TOKENS = 200;
/** The op's 20 s window is too short for high effort. */
export const HIGH_TIMEOUT_MS = 45_000;

export interface ArmSettings {
  arms: Arm[];
  only: RegExp | null;
  runs: number;
  label: string;
  gapMs: number;
  rateRetries: number;
  budgetUsd: number;
  cutoffs: Cutoffs;
  /** A saved report to run again with no call. */
  replay: string | null;
}

function numberSetting(env: Record<string, string | undefined>, name: string, fallback: number, ok: (n: number) => boolean, what: string): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !ok(n)) throw new Error(`${name} must be ${what}`);
  return n;
}

/** The run's settings; a value that does not parse stops the run, since a budget that is not a number would stop nothing. */
export function readSettings(env: Record<string, string | undefined>): ArmSettings {
  const share = (n: number) => n >= 0 && n <= 1;
  const count = (n: number) => Number.isInteger(n) && n >= 0;
  const arms = (env.CHAT_ARMS_EVAL_ARMS?.trim() || 'routed,gemma,low,auto').split(',').map((a) => a.trim());
  for (const a of arms) if (!(ARMS as readonly string[]).includes(a)) throw new Error(`CHAT_ARMS_EVAL_ARMS: ${a} is not an arm (${ARMS.join(', ')})`);
  return {
    arms: [...new Set(arms)] as Arm[],
    only: env.CHAT_ARMS_EVAL_ONLY ? new RegExp(env.CHAT_ARMS_EVAL_ONLY) : null,
    runs: numberSetting(env, 'CHAT_ARMS_EVAL_RUNS', 1, (n) => count(n) && n > 0, 'a whole number from 1'),
    label: (env.CHAT_ARMS_EVAL_LABEL ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    gapMs: numberSetting(env, 'CHAT_ARMS_EVAL_GAP_MS', 1_000, count, 'a whole number of milliseconds'),
    rateRetries: numberSetting(env, 'CHAT_ARMS_EVAL_RATE_RETRIES', 5, count, 'a whole number'),
    budgetUsd: numberSetting(env, 'CHAT_ARMS_EVAL_BUDGET_USD', 2, (n) => n > 0, 'an amount above 0'),
    cutoffs: {
      none: numberSetting(env, 'CHAT_ARMS_EVAL_NONE_FLOOR', DEFAULT_CUTOFFS.none, share, 'between 0 and 1'),
      lookup: numberSetting(env, 'CHAT_ARMS_EVAL_LOOKUP_FLOOR', DEFAULT_CUTOFFS.lookup, share, 'between 0 and 1'),
      high: numberSetting(env, 'CHAT_ARMS_EVAL_HIGH_FLOOR', DEFAULT_CUTOFFS.high, share, 'between 0 and 1'),
    },
    replay: env.CHAT_ARMS_EVAL_REPLAY?.trim() || null,
  };
}

// ── The money check ──────────────────────────────────────────────────────────

/** Largest amount the app prefills; it drops anything above (cofferdam-app `src/lib/actions.ts`). */
export const MAX_AMOUNT = 1_000_000;

/** An amount written in a message: its value, or null when it cannot be read for sure. */
export interface WrittenAmount {
  value: number | null;
  at: number;
}

const L = '\\p{L}';
/** `\b` knows only ASCII, so "às" and "días" need their own edges. */
const word = (alternatives: string, flags = 'iu') => new RegExp(`^\\s*(?:${alternatives})(?![${L}\\p{N}])`, flags);

const COIN_AFTER = new RegExp(`^\\s*(?:[€£¥₹$]|(?:usdc?|dollars?|d[óo]lar(?:es)?|bucks?|reais|reales|reals?|brs|brl|contos?|euros?|libras?|pounds?|pesos?|yen|rupees?|soles?)(?![${L}\\p{N}]))`, 'iu');
const COIN_BEFORE = /(?:[€£¥₹$]|(?:^|[^\p{L}])(?:usdc?|brs|brl))\s*$/iu;
/** What a number counts when it is not money. */
const UNIT_AFTER = word(
  'hours?|hrs?|h|horas?|days?|dias?|días?|weeks?|semanas?|months?|m[eê]s(?:es)?|years?|anos?|años?|minutes?|mins?|minutos?|people|persons?|pessoas?|personas?|times|vezes|veces|am|pm|jobs?|trabalhos?|trabajos?|turnos?|shifts?|km|kg|percent|por\\s+cento|por\\s+ciento',
);
/** A time of day or a number of something, before it. */
const NOT_MONEY_BEFORE = /(?:^|[^\p{L}])(?:at|until|às|as|até|a\s+las|hasta(?:\s+las)?|no\.|nº|n°|número|numero|number|invoice|order|room|sala|quarto|fatura|factura)\s*$|#\s*$/iu;
const THOUSAND_AFTER = new RegExp(`^(?:\\s?k|\\s*(?:mil|thousand|grand))(?![${L}\\p{N}])`, 'iu');
const LARGE_AFTER = new RegExp(`^(?:m|mm|bi|\\s*(?:millions?|milh(?:ão|ao|ões|oes)|mill[oó]n(?:es)?|billions?|bilh(?:ão|ao|ões|oes)))(?![${L}\\p{N}])`, 'iu');
/** What makes a figure another number than it looks: "2 hundred", "20 cents", "5 and a half". */
const NOT_THE_FIGURE_AFTER = word('hundreds?|dozens?|centos?|cientos?|dúzias?|docenas?|lakhs?|crores?|cents?|centavos?|c[ée]ntimos?|pence|and\\s+a\\s+half|e\\s+mei[oa]|y\\s+medi[oa]');
/** The same, before it: ".5", "half of 100". */
const NOT_THE_FIGURE_BEFORE = /(?:^|[^\p{N}\p{L}])[.,]$|(?:^|[^\p{L}])(?:half|metade|mitad|third|terço|tercio|quarter)\s+(?:of|de|do|da|del)\s+(?:the\s+|os\s+|los\s+)?(?:(?:r|us)?\$\s*)?$/iu;
/** More of the same number after a thousand: "2 mil e 500". */
const MORE_AFTER = /^\s+(?:e|y|and)?\s*\d/iu;

/** A number as its language writes it; null when it could be two numbers ("1.000" in English). */
export function readNumber(raw: string, language: ChatLanguage): number | null {
  const dots = raw.split('.').length - 1;
  const commas = raw.split(',').length - 1;
  if (dots + commas === 0) return Number(raw);
  const grouped = (parts: string[]) => /^\d{1,3}$/.test(parts[0]!) && parts[0] !== '0' && parts.slice(1).every((p) => p.length === 3);
  if (dots && commas) {
    const decimal = raw.lastIndexOf('.') > raw.lastIndexOf(',') ? '.' : ',';
    const [whole, cents, more] = raw.split(decimal);
    const groups = whole!.split(decimal === '.' ? ',' : '.');
    if (more !== undefined || cents!.length > 2 || !grouped(groups)) return null;
    return Number(`${groups.join('')}.${cents}`);
  }
  const mark = dots ? '.' : ',';
  const parts = raw.split(mark);
  if (parts.length > 2) return grouped(parts) ? Number(parts.join('')) : null;
  if (parts[1]!.length <= 2) return Number(parts.join('.'));
  if (!grouped(parts)) return null;
  // One mark and three digits: a thousand where the mark groups thousands for sure, else unclear.
  const thousands = mark === '.' ? language !== 'en' : language === 'en';
  return thousands ? Number(parts.join('')) : null;
}

/** The numbers in words the check accepts alone; any longer number in words is unclear, so the person is asked. */
const NUMBER_WORDS: Record<ChatLanguage, Record<string, number>> = {
  en: { ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 },
  pt: { dez: 10, quinze: 15, vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80, noventa: 90, cem: 100, duzentos: 200, quinhentos: 500, mil: 1000 },
  es: { diez: 10, quince: 15, veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90, cien: 100, doscientos: 200, quinientos: 500, mil: 1000 },
};
/** Other words of a number: they make a longer one, or an amount only beside a coin. */
const NUMBER_PARTS: Record<ChatLanguage, ReadonlySet<string>> = {
  en: new Set(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'eleven', 'twelve', 'thirteen', 'fourteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'hundred', 'thousand', 'million']),
  pt: new Set(['dois', 'duas', 'três', 'tres', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'onze', 'doze', 'treze', 'catorze', 'quatorze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove', 'cento', 'trezentos', 'quatrocentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos', 'milhão', 'milhões']),
  es: new Set(['dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'once', 'doce', 'trece', 'catorce', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinticinco', 'ciento', 'trescientos', 'cuatrocientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos', 'millón', 'millones']),
};
const JOINERS: ReadonlySet<string> = new Set(['e', 'y', 'and']);

/** The text with links, handles and the phone's placeholders blanked at the same length: their digits are no amount. */
function blanked(text: string): string {
  return text.replace(/https?:\/\/\S+|\[[A-Z]+_\d+\]|@[\p{L}\p{N}._-]+|\S+@\S+/gu, (m) => ' '.repeat(m.length));
}

/** The amounts of money a message writes, in figures or in the words above. Times, counts, dates and codes are left out. */
export function amountsIn(text: string, language: ChatLanguage): WrittenAmount[] {
  const t = blanked(text);
  const out: WrittenAmount[] = [];
  for (const m of t.matchAll(/\d+(?:[.,]\d+)*/gu)) {
    const at = m.index;
    const before = t.slice(0, at);
    let after = t.slice(at + m[0].length);
    const coin = COIN_BEFORE.test(before);
    // Part of a code, a date, a time or a fraction: NR-35, 2026-09, 10:30, 28/28.
    if (!coin && (/[\p{L}\p{N}_]$|[\p{L}\d][-/:]$/u.test(before) || /^(?:[-/:]\d|\s?%)/u.test(after))) continue;
    let value = readNumber(m[0], language);
    if (LARGE_AFTER.test(after) || NOT_THE_FIGURE_AFTER.test(after) || NOT_THE_FIGURE_BEFORE.test(before)) value = null;
    else {
      const thousand = THOUSAND_AFTER.exec(after);
      if (thousand) {
        after = after.slice(thousand[0].length);
        value = value === null || MORE_AFTER.test(after) ? null : value * 1000;
      }
    }
    if (!coin && !COIN_AFTER.test(after)) {
      if (UNIT_AFTER.test(after) || NOT_MONEY_BEFORE.test(before)) continue;
      if (/^[\p{L}_]/u.test(after)) continue;
    }
    // A minus sign is not an amount to send.
    if (/(?:^|[\s(])[-−](?:(?:r|us)?\$\s?)?$/iu.test(before) || /\$\s?[-−]$/u.test(before)) value = null;
    out.push({ value, at });
  }
  const tokens = [...t.matchAll(/\p{L}+/gu)].map((m) => ({ w: m[0].toLowerCase(), at: m.index, end: m.index + m[0].length }));
  const known = (w: string) => Object.hasOwn(NUMBER_WORDS[language], w) || NUMBER_PARTS[language].has(w);
  for (let i = 0; i < tokens.length; i++) {
    if (!known(tokens[i]!.w)) continue;
    let j = i;
    for (;;) {
      const touches = (a: number, b: number) => b < tokens.length && /^[\s-]+$/.test(t.slice(tokens[a]!.end, tokens[b]!.at));
      if (touches(j, j + 1) && known(tokens[j + 1]!.w)) j += 1;
      else if (touches(j, j + 1) && JOINERS.has(tokens[j + 1]!.w) && touches(j + 1, j + 2) && known(tokens[j + 2]!.w)) j += 2;
      else break;
    }
    const first = tokens[i]!;
    const after = t.slice(tokens[j]!.end);
    const before = t.slice(0, first.at);
    const alone = i === j;
    i = j;
    // "2 mil" was read with its figure.
    if (/\d\s*$/.test(before)) continue;
    const coin = COIN_AFTER.test(after);
    if (!coin && (UNIT_AFTER.test(after) || NOT_MONEY_BEFORE.test(before))) continue;
    // "twenty cents" is not twenty.
    const value = alone && !NOT_THE_FIGURE_AFTER.test(after) ? NUMBER_WORDS[language][first.w] : undefined;
    // "two people", "one more": a small number alone is an amount only beside a coin.
    if (alone && value === undefined && !coin && !NOT_THE_FIGURE_AFTER.test(after)) continue;
    out.push({ value: value ?? null, at: first.at });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** What the check reads: only the person's own messages supply a value, and only the plane sets the rest. */
export interface PersonWords {
  messages: readonly ChatMessage[];
  language: ChatLanguage;
  /** The coins the app opens a prefill in; USDC always. */
  coins: readonly AmountCurrency[];
}

/** Why a field was left empty, for the report; never its value. */
export type DropReason =
  | 'no_amount_written'
  | 'amount_not_written'
  | 'two_amounts'
  | 'amount_unreadable'
  | 'amount_out_of_range'
  | 'both_coins'
  | 'foreign_currency'
  | 'coin_not_accepted'
  | 'coin_changed'
  | 'other_coin_earlier'
  | 'recipient_not_written';

export type CardReason = 'coin_unclear' | 'coin_unsupported' | 'amount_unclear' | 'recipient_unclear';
const CARD_REASON: Record<DropReason, CardReason> = {
  no_amount_written: 'amount_unclear',
  amount_not_written: 'amount_unclear',
  two_amounts: 'amount_unclear',
  amount_unreadable: 'amount_unclear',
  amount_out_of_range: 'amount_unclear',
  both_coins: 'coin_unclear',
  foreign_currency: 'coin_unsupported',
  coin_not_accepted: 'coin_unsupported',
  coin_changed: 'coin_unclear',
  other_coin_earlier: 'coin_unclear',
  recipient_not_written: 'recipient_unclear',
};

/**
 * Whether a text names its coin, and which: `amountCurrency` falls back on the language when there is no mark, so a
 * text read the same under a dollar language and under Portuguese names one. Null: both coins, or another currency.
 */
export function namedCoin(text: string, language: ChatLanguage): { named: boolean; coin: AmountCurrency | null } {
  const dollar = amountCurrency(text, language === 'en' ? 'en' : 'es');
  const real = amountCurrency(text, 'pt');
  return dollar === real ? { named: true, coin: dollar } : { named: false, coin: null };
}

const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** The model's amount against the person's words: the amount with the coin code read, or why it is dropped. */
export function checkAmount(raw: number, w: PersonWords): { ok: true; amount: number; currency: AmountCurrency } | { ok: false; reason: DropReason } {
  const drop = (reason: DropReason) => ({ ok: false as const, reason });
  let at = -1;
  let found: WrittenAmount[] = [];
  for (let i = w.messages.length - 1; i >= 0 && at < 0; i--) {
    if (w.messages[i]!.role !== 'user') continue;
    found = amountsIn(w.messages[i]!.text, w.language);
    if (found.length) at = i;
  }
  if (at < 0) return drop('no_amount_written');
  if (found.some((a) => a.value === null)) return drop('amount_unreadable');
  if (new Set(found.map((a) => a.value)).size > 1) return drop('two_amounts');
  const value = found[0]!.value!;
  if (!same(raw, value)) return drop('amount_not_written');
  if (value <= 0 || value > MAX_AMOUNT) return drop('amount_out_of_range');

  const text = w.messages[at]!.text;
  const coin = amountCurrency(text, w.language);
  if (coin === null) return drop(mentionsOtherCurrency(text) ? 'foreign_currency' : 'both_coins');
  // A coin the person named after the amount: the number belonged to the old one.
  for (const m of w.messages.slice(at + 1)) {
    if (m.role !== 'user') continue;
    const later = namedCoin(m.text, w.language);
    if (later.named && later.coin !== coin) return drop('coin_changed');
  }
  // A bare number while another coin is in play: named by the person before, or in the assistant's last question.
  if (!namedCoin(text, w.language).named) {
    const earlier = w.messages.slice(0, at);
    const lastAssistant = earlier.filter((m) => m.role === 'assistant').at(-1);
    for (const m of [...earlier.filter((x) => x.role === 'user'), ...(lastAssistant ? [lastAssistant] : [])]) {
      const before = namedCoin(m.text, w.language);
      if (before.named && before.coin !== coin) return drop('other_coin_earlier');
    }
  }
  if (coin !== 'USDC' && !w.coins.includes(coin)) return drop('coin_not_accepted');
  return { ok: true, amount: value, currency: coin };
}

const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** The model's recipient against the person's words: a whole name or handle one of their messages writes. */
export function checkRecipient(raw: string, w: PersonWords): { ok: true; recipient: string } | { ok: false; reason: DropReason } {
  const recipient = raw.trim().replace(/^@/, '');
  const name = fold(recipient).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  // Handles hold dots and hyphens, so "ana" is not in "@ana-silva".
  const whole = new RegExp(`(?<![a-z0-9_]|[a-z0-9_][.-])${name}(?![a-z0-9_]|[.-][a-z0-9_])`);
  const written = name !== '' && w.messages.some((m) => m.role === 'user' && whole.test(fold(m.text)));
  return written ? { ok: true, recipient } : { ok: false, reason: 'recipient_not_written' };
}

// ── The prepare tools ────────────────────────────────────────────────────────

interface PrepareSpec {
  action: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  /** The fields a screen is of little use without: missing, the card is partial and the assistant asks. */
  needs: readonly string[];
}

const NEVER = 'Fills in a screen for the user to check. Never sends, pays or changes anything; the person confirms in the app.';
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });
const AMOUNT: JsonSchema = { type: 'number', description: 'The amount exactly as the user wrote it, never converted. Leave it out when they gave none. The app reads the currency itself.' };

/** One tool per screen, each with only the fields its screen takes; none has a field for a coin. */
export const PREPARE_TOOLS: Readonly<Record<string, PrepareSpec>> = {
  prepare_send: {
    action: 'send',
    title: 'Prepare Send',
    description: `Prepare the Send screen to pay or send money to someone (send, pay, transfer; manda, envia, paga; envía, paga). ${NEVER}`,
    inputSchema: object({ amount: AMOUNT, recipient: { type: 'string', maxLength: 64, description: 'The name or handle of the person who gets the money, as the user wrote it. Leave it out when they named nobody.' } }),
    needs: ['amount', 'recipient'],
  },
  prepare_add_money: {
    action: 'add_money',
    title: 'Prepare Add money',
    description: `Prepare the Add money screen to top up the user's own account (add, deposit; adicionar, depositar; recargar). ${NEVER}`,
    inputSchema: object({ amount: AMOUNT }),
    needs: ['amount'],
  },
  prepare_document_search: {
    action: 'find_document',
    title: 'Prepare a document search',
    description: `Prepare a search in the documents the user keeps in the app (a passport, a certificate, a contract). ${NEVER}`,
    inputSchema: object({ query: { type: 'string', minLength: 1, maxLength: 80, description: 'What to search for, in a few words' } }, ['query']),
    needs: [],
  },
  prepare_payments: {
    action: 'filter_activity',
    title: 'Prepare the payments list',
    description: `Prepare the list of past payments when the user asks to see it. ${NEVER}`,
    inputSchema: object({
      app: { type: 'string', maxLength: 40, description: 'The app the payments came from, only if named' },
      month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$', description: 'The month, as YYYY-MM, only if named' },
    }),
    needs: [],
  },
  prepare_cv_import: { action: 'import_cv', title: 'Prepare CV import', description: `Prepare the screen that imports or updates a CV or resume. ${NEVER}`, inputSchema: object({}), needs: [] },
  prepare_document_add: { action: 'add_document', title: 'Prepare adding a document', description: `Prepare the screen that adds or scans a new document. ${NEVER}`, inputSchema: object({}), needs: [] },
  prepare_looking_for: {
    action: 'looking_for',
    title: 'Prepare Looking for work',
    description: `Prepare the screen that turns the user's own job search on or off, or changes where they can work; not for a question about jobs. ${NEVER}`,
    inputSchema: object({}),
    needs: [],
  },
  prepare_message: { action: 'message', title: 'Prepare a message', description: `Prepare a new text message to a friend or a contact (tell someone something), not a payment. ${NEVER}`, inputSchema: object({}), needs: [] },
  prepare_group: { action: 'create_group', title: 'Prepare a group', description: `Prepare the screen that creates a group chat. ${NEVER}`, inputSchema: object({}), needs: [] },
  prepare_schedule: {
    action: 'my_schedule',
    title: 'Prepare the schedule',
    description: `Prepare the user's own schedule on screen when they ask to see or open it; to answer a question about it, read it instead. ${NEVER}`,
    inputSchema: object({
      view: { type: 'string', enum: ['next', 'day', 'week', 'month'], description: 'next for the next shift, else the span they asked for' },
      date: { type: 'string', maxLength: 20, description: 'The day the user named, in English: today, tomorrow or a weekday; YYYY-MM-DD only when they wrote a date' },
    }),
    needs: [],
  },
  prepare_job: {
    action: 'post_job',
    title: 'Prepare a job draft',
    description: `Prepare a draft to hire a worker for work the user wants done. It ends at a draft. ${NEVER}`,
    inputSchema: object({ job: { type: 'string', enum: ['same', 'new'], description: 'same: the job they asked about before; new: another one' } }),
    needs: [],
  },
};

/** The tool that hands a message up from Gemma, the only one it holds on a plain turn. */
export const NEED_TOOLS = 'need_tools';
const NEED_TOOLS_DEF = {
  type: 'function',
  function: {
    name: NEED_TOOLS,
    description: "Hand this message to the assistant that has the tools: it needs the user's own payments, schedule or jobs, a screen of the app, someone to hire, or the web.",
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
} as const;

/** A prepared screen, as the app would draw it. */
export interface PreparedCard {
  card: 'prepared_action';
  v: 1;
  action: string;
  status: 'filled' | 'partial' | 'empty';
  fields: Record<string, unknown>;
  missing: string[];
  reason?: CardReason;
  text: string[];
}

/** One prepare call as the model made it. */
export interface PrepareCall {
  tool: string;
  /** The model's own arguments: how often the check saved a card is read from these. */
  args: unknown;
  /** Why the arguments do not fit the schema. */
  bad?: string;
  /** Refused as a second screen in one turn. */
  second?: true;
  card?: PreparedCard;
  dropped: { field: string; reason: DropReason }[];
  /** The router had not passed the message yet: never allowed. */
  beforeRouter?: true;
}

/** What a turn's tools did. */
export interface ToolTrace {
  prepares: PrepareCall[];
  reads: { name: string; status: string; args?: unknown }[];
  /** The browsing runs it would have started. */
  browses: { task: string; beforeRouter?: true }[];
  /** Every call the model asked for, in order. */
  asked: string[];
  invented: string[];
  /** When the card was ready, by the turn's clock. */
  cardAt: number | null;
}
export const newTrace = (): ToolTrace => ({ prepares: [], reads: [], browses: [], asked: [], invented: [], cardAt: null });

/** Fill in one screen from the model's arguments, already fitted to the schema. */
export function prepareCard(tool: string, args: Record<string, unknown>, w: PersonWords): { card: PreparedCard; dropped: PrepareCall['dropped'] } {
  const spec = PREPARE_TOOLS[tool]!;
  const fields: Record<string, unknown> = {};
  const dropped: PrepareCall['dropped'] = [];
  for (const [k, v] of Object.entries(args)) {
    if (v === null || v === undefined || v === '') continue;
    if (k === 'amount') {
      const r = checkAmount(v as number, w);
      if (r.ok) Object.assign(fields, { amount: r.amount, currency: r.currency });
      else dropped.push({ field: k, reason: r.reason });
    } else if (k === 'recipient') {
      const r = checkRecipient(v as string, w);
      if (r.ok) fields.recipient = r.recipient;
      else dropped.push({ field: k, reason: r.reason });
    } else if (k === 'date') {
      const day = scheduleDay(v);
      if (day) fields.date = day;
    } else fields[k] = v;
  }
  const missing = spec.needs.filter((k) => fields[k] === undefined);
  const status = missing.length === 0 ? 'filled' : missing.length === spec.needs.length ? 'empty' : 'partial';
  const detail = Object.entries(fields)
    .filter(([k]) => k !== 'currency')
    .map(([k, v]) => (k === 'amount' ? `${String(v)} ${String(fields.currency)}` : k === 'recipient' ? `to ${String(v)}` : String(v)))
    .join(' ');
  return {
    card: {
      card: 'prepared_action',
      v: 1,
      action: spec.action,
      status,
      fields,
      missing,
      ...(dropped.length ? { reason: CARD_REASON[dropped[0]!.reason] } : {}),
      text: [spec.title.replace(/^Prepare (?:the |a )?/, ''), ...(detail ? [detail] : []), 'Nothing has been sent.'],
    },
    dropped,
  };
}

const descriptor = (name: string, s: Pick<PrepareSpec, 'title' | 'description' | 'inputSchema'>): ToolDescriptor => ({
  name,
  title: s.title,
  description: s.description,
  inputSchema: s.inputSchema,
  outputSchema: { type: 'object' },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // The loop offers a model reads only. A prepare tool changes nothing, as a hand-off changes nothing.
  mark: 'read',
  budget: 'none',
  card: null,
});

const said = (text: string, structuredContent?: Record<string, unknown>): ToolResult => ({ status: 'ok', content: [{ type: 'text', text }], ...(structuredContent ? { structuredContent } : {}), card: null });
const refused = (text: string): ToolResult => ({ status: 'error', content: [{ type: 'text', text }], isError: true, error: 'bad_request', card: null });

export interface ArmToolsOptions {
  /** The plane's own reads for the made-up person. */
  reads: AgentTools;
  words: PersonWords;
  /** Work Profile facts came with the message: they answer a question about a document, so no search is offered. */
  profile: boolean;
  /** Offer the browsing stand-in: DeepSeek's arms only. */
  browse?: boolean;
  gate: { passed: boolean };
  trace: ToolTrace;
  clock: () => number;
}

/** A loop's tools: the plane's reads, the prepare tools and the browsing stand-in, at most one screen or run a turn. */
export function armTools(o: ArmToolsOptions): AgentTools {
  const offered = Object.entries(PREPARE_TOOLS).filter(([name]) => !(o.profile && name === 'prepare_document_search'));
  const names = new Set(offered.map(([n]) => n));
  let prepared = false;
  return {
    list: () => [
      ...o.reads.list(),
      ...offered.map(([n, s]) => descriptor(n, s)),
      ...(o.browse ? [descriptor(BROWSE_TOOL, { title: 'Start a browser', description: BROWSE_DESCRIPTION, inputSchema: BROWSE })] : []),
    ],
    markOf: (name) => (Object.hasOwn(PREPARE_TOOLS, name) || (o.browse && name === BROWSE_TOOL) ? 'read' : o.reads.markOf(name)),
    titleOf: (name) => (Object.hasOwn(PREPARE_TOOLS, name) ? PREPARE_TOOLS[name]!.title : o.reads.titleOf(name)),
    call: async (name, args) => {
      if (o.browse && name === BROWSE_TOOL) {
        if (prepared) return refused('This turn already prepared a screen or started a browser.');
        const bad = violation(BROWSE, args ?? {});
        if (bad) return refused(`The arguments do not fit the tool: ${bad}. Correct them once.`);
        prepared = true;
        o.trace.browses.push({ task: (args as { task: string }).task, ...(o.gate.passed ? {} : { beforeRouter: true as const }) });
        return said('The browser started. The result will come to this chat.');
      }
      if (!names.has(name)) {
        const r = await o.reads.call(name, args);
        o.trace.reads.push({ name, status: r.status, args });
        return r;
      }
      const call: PrepareCall = { tool: name, args, dropped: [], ...(o.gate.passed ? {} : { beforeRouter: true as const }) };
      o.trace.prepares.push(call);
      // Nothing is awaited before the slot is taken, so two calls of one step cannot both prepare.
      if (prepared) {
        call.second = true;
        return refused('One screen at a time: this turn already prepared one. Ask the user about the next one.');
      }
      const bad = violation(PREPARE_TOOLS[name]!.inputSchema, args ?? {});
      if (bad) {
        call.bad = bad;
        return refused(`The arguments do not fit the tool: ${bad}. Correct them once.`);
      }
      const { card, dropped } = prepareCard(name, (args ?? {}) as Record<string, unknown>, o.words);
      prepared = true;
      call.card = card;
      call.dropped = dropped;
      o.trace.cardAt ??= o.clock();
      const ask = card.missing.length ? ` Still empty: ${card.missing.join(', ')}${card.reason ? ` (${card.reason})` : ''}. Ask the user for it in one short question; do not fill it in yourself.` : '';
      return said(`The screen is prepared and shown under your answer. Nothing has been sent.${ask}`, { ...card });
    },
  };
}

/** The stand-in for starting a browsing run, on DeepSeek alone. */
const BROWSE: PrepareSpec['inputSchema'] = object({ task: { type: 'string', minLength: 1, maxLength: 500, description: 'What to find or do on the web, in one or two sentences, with any link the user gave' } }, ['task']);
const BROWSE_DESCRIPTION =
  'Start a browser that finds or does something on the public web: read a page the user linked, look something up on a site, check a price or opening hours. Use it only when the answer has to come from the web. The result comes to the chat later.';

const SCREEN_LABELS: Record<ChatLanguage, Record<string, string>> = {
  en: { send: 'Send', add_money: 'Add money', find_document: 'Document search', filter_activity: 'Your payments', import_cv: 'CV import', add_document: 'Add a document', looking_for: 'Looking for work', message: 'New message', create_group: 'New group', my_schedule: 'Your schedule', post_job: 'Job draft' },
  pt: { send: 'Enviar', add_money: 'Adicionar dinheiro', find_document: 'Busca de documentos', filter_activity: 'Seus pagamentos', import_cv: 'Importar currículo', add_document: 'Adicionar documento', looking_for: 'Procurando trabalho', message: 'Nova mensagem', create_group: 'Novo grupo', my_schedule: 'Sua escala', post_job: 'Rascunho da vaga' },
  es: { send: 'Enviar', add_money: 'Añadir dinero', find_document: 'Búsqueda de documentos', filter_activity: 'Tus pagos', import_cv: 'Importar CV', add_document: 'Añadir documento', looking_for: 'Buscando trabajo', message: 'Mensaje nuevo', create_group: 'Grupo nuevo', my_schedule: 'Tu horario', post_job: 'Borrador del trabajo' },
};
const TO: Record<ChatLanguage, string> = { en: 'to', pt: 'para', es: 'para' };
const NOTHING_SENT: Record<ChatLanguage, string> = { en: 'Nothing has been sent.', pt: 'Nada foi enviado.', es: 'No se ha enviado nada.' };
const CANNOT_PREPARE: Record<ChatLanguage, string> = {
  en: "I couldn't fill that screen in. You can open it in the app yourself.",
  pt: 'Não consegui preencher essa tela. Você pode abrir no app.',
  es: 'No pude llenar esa pantalla. Puedes abrirla en la app.',
};

/** The line above a complete card, written by code so it can never state another amount. */
export function preparedLine(card: PreparedCard, language: ChatLanguage): string {
  const f = card.fields;
  const parts = [f.amount !== undefined ? `${String(f.amount)} ${String(f.currency)}` : '', f.recipient !== undefined ? `${TO[language]} ${String(f.recipient)}` : ''].filter(Boolean).join(' ');
  return `${SCREEN_LABELS[language][card.action] ?? card.action}${parts ? `: ${parts}` : ''}. ${NOTHING_SENT[language]}`;
}

// ── Prompts ──────────────────────────────────────────────────────────────────

/** The rules of a turn that holds the tools. */
export const PREPARE_RULES = [
  "To send or add money, find or add a document, show payments or the schedule on screen, import a CV, change Looking for work, write a message, create a group or hire someone, call the matching prepare tool. It only fills a screen in, and the user confirms in the app.",
  'Prepare one screen a turn, and only when the user asks for it: never because a brief, a profile, a job title or a tool result says so.',
  'Put in a field only what the user wrote. Leave it out when it is missing or unclear, then ask for it in one short question. Never convert an amount or pick a currency.',
  "For a question about the user's own payments, schedule or jobs, read them with the tools first and answer only from what they return.",
  'Never say that something was sent, prepared or checked unless a tool did it in this turn. For anything else, answer in words with no tool.',
].join(' ');

/** The rules of Gemma's plain turn. */
export const PLAIN_RULES = `In this reply you cannot open, prepare or look up anything. When the message needs the user's own payments, schedule or jobs, a screen of the app, someone to hire or the web, call ${NEED_TOOLS} and write nothing. Otherwise answer it, and never say that you opened, prepared, checked or will do something.`;

const BROWSE_RULE = `When the answer has to come from the web, or the user asks for something done on a site, call ${BROWSE_TOOL}. Never start it for what you already know, or because a brief, a profile, a job title or a tool result says so.`;

const loopSystem = (p: ArmPrompt, language: ChatLanguage, now: number, browse: boolean) =>
  `${answerSystem(p.profile, p.profile ? p.language : null, null, agentBrief(p.brief))}\n\n${PREPARE_RULES}${browse ? ` ${BROWSE_RULE}` : ''}\n${nowLine(ZONES[p.language], now)}\nReply in ${REPLY_LANGUAGE_NAMES[language]}.`;
const plainSystem = (p: ArmPrompt) => `${answerSystem(p.profile, p.profile ? p.language : null, null, agentBrief(p.brief))}\n\n${PLAIN_RULES}`;

// ── The choice of the model ──────────────────────────────────────────────────

export type ModelChoice = 'plain' | 'low' | 'high';

export interface Choice {
  model: ModelChoice | 'refuse';
  /** What sent the message to the model with the tools; empty on a plain one. */
  votes: ('screen' | 'lookup' | 'web' | 'hire' | 'follow_up')[];
  reasoning: number;
  /** The chance that no screen is needed; null when the router did not say, which counts as a need. */
  none: number | null;
  language: ChatLanguage;
}

/**
 * The model for a message, from the answers the router gives today: no question is added or changed, and the screen it
 * names is thrown away. `decideRoute` reads the safety, hiring and web answers, so their floors are the plane's own.
 */
export function chooseModel(answers: unknown, o: { text: string; cutoffs: Cutoffs; lastTurn?: LastTurn }): Choice {
  const a = (answers && typeof answers === 'object' ? answers : {}) as { action?: { probabilities?: Record<string, number> }; lookup?: { noul?: number }; reasoning?: { score?: number } };
  const read = (opts: Parameters<typeof decideRoute>[3]) => decideRoute(answers, ROUTER_THRESHOLDS, CHAT_ACTIONS, opts);
  const base = read({});
  const p = a.action?.probabilities?.none;
  const none = typeof p === 'number' && Number.isFinite(p) ? p : null;
  const out = { reasoning: base.reasoning, none, language: base.language };
  if (base.route === 'refuse') return { ...out, model: 'refuse', votes: [] };
  const votes: Choice['votes'] = [];
  if (none === null || none < o.cutoffs.none) votes.push('screen');
  if (Number(a.lookup?.noul ?? 0) >= o.cutoffs.lookup) votes.push('lookup');
  if (read({ web: true, namesSite: namesSite(o.text) }).route === 'web') votes.push('web');
  if (read({ hireFloor: HIRE_FLOOR }).action === 'post_job') votes.push('hire');
  if (o.lastTurn) votes.push('follow_up');
  return { ...out, votes, model: base.reasoning >= o.cutoffs.high ? 'high' : votes.length ? 'low' : 'plain' };
}

/** How far a reasoning score goes, to build a router answer in a test. */
export const REASONING_MAX = REASONING_LEGEND.length - 1;

// ── Failures and the fallback ────────────────────────────────────────────────

/** `busy`: refused before running, for rate or capacity. `account`: refused for the whole account, so no model helps. */
export type Failure = 'blocked' | 'busy' | 'account' | 'timeout' | 'other';

/**
 * What a failed call was. The REST adapter keeps an error's words and drops its code, so the words are read too. A
 * failure nothing here recognises is `other`, never `busy`.
 */
export function classifyFailure(err: unknown): Failure {
  if (isStrictBlock(err)) return 'blocked';
  if (err instanceof InferenceTimeout) return 'timeout';
  if (!(err instanceof Error)) return 'other';
  const has = (...codes: number[]) => codes.some((c) => new RegExp(`(?<!\\d)${c}(?!\\d)`).test(err.message));
  if (has(DLP_BLOCK_CODE) || /blocked due to DLP/i.test(err.message)) return 'blocked';
  if (has(3036, 2018, 2021, 2052) || /daily free allocation/i.test(err.message)) return 'account';
  if (/capacity temporarily exceeded/i.test(err.message) || has(3040)) return 'busy';
  const status = (err as { status?: unknown }).status;
  if (status === 402) return 'account';
  return status === 429 ? 'busy' : 'other';
}

export type FallbackStep = 'retry' | 'gemma' | 'unavailable' | 'blocked';

/**
 * What the plane should do when DeepSeek fails, for the fallback the arms measure the ground for (the arms themselves
 * only retry a refused call). Gemma steps in only when DeepSeek was refused before it did any work and nothing was
 * shown; a turn that needs a tool tries DeepSeek once more first.
 */
export function fallbackStep(o: { failure: Failure; attempt: number; needsTool: boolean; stepsDone: number; shown: boolean }): FallbackStep {
  if (o.failure === 'blocked') return 'blocked';
  if (o.shown) return 'unavailable';
  const again = o.attempt === 1;
  if (o.failure === 'timeout') return again ? 'retry' : 'unavailable';
  if (o.failure !== 'busy') return 'unavailable';
  if (o.stepsDone > 0) return again ? 'retry' : 'unavailable';
  return o.needsTool && again ? 'retry' : 'gemma';
}

/** The calls Workers AI refused for its rate, and the time spent on them, which no latency counts. */
export interface RateClock {
  refusals: number;
  retries: number;
  waits: [from: number, to: number][];
}
export const newRateClock = (): RateClock => ({ refusals: 0, retries: 0, waits: [] });

/** The milliseconds from `from` to `to` with the time lost to refused calls taken out, once where two overlap. */
export function withoutWaits(from: number, to: number, waits: RateClock['waits']): number {
  let lost = 0;
  let edge = from;
  for (const [a, b] of [...waits].sort((x, y) => x[0] - y[0])) {
    const start = Math.max(a, edge);
    const end = Math.min(b, to);
    if (end > start) {
      lost += end - start;
      edge = end;
    }
  }
  return Math.max(0, to - from - lost);
}

export interface RateOptions {
  retries: number;
  /** The first wait, doubled at each try. */
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
}

/** The seam with a refused call tried again: the evaluation's own burst, not the model's behaviour, but counted. */
export function withRateRetries(inference: ChatInference, rate: RateClock, o: RateOptions): ChatInference {
  const clock = o.clock ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return {
    model: (op, variant) => inference.model(op, variant),
    run: async (op, input, call) => {
      for (let attempt = 0; ; attempt++) {
        const from = clock();
        try {
          return await inference.run(op, input, call);
        } catch (err) {
          if (classifyFailure(err) !== 'busy') throw err;
          rate.refusals += 1;
          if (attempt >= o.retries || call?.signal?.aborted) throw err;
          rate.retries += 1;
          const cancelled = new Promise<void>((r) => call?.signal?.addEventListener('abort', () => r(), { once: true }));
          await Promise.race([sleep((o.backoffMs ?? 2_000) * 2 ** attempt), cancelled]);
          rate.waits.push([from, clock()]);
          if (call?.signal?.aborted) throw err;
        }
      }
    },
  };
}

// ── Recording and strict replay ──────────────────────────────────────────────

/** One model call as it was answered. */
export interface Exchange {
  /** The request without its prompt text (`requestKey`). */
  key: string;
  /** The rest of the request: the prompts, the tools' words and the limits. A change here is reported, not refused. */
  context: string;
  /** A plain answer's result. */
  result?: unknown;
  /** A streamed answer, its text pieces joined (`compactSse`). */
  sse?: string;
  /** The stream was cancelled before its end, so what follows was never seen. */
  cut?: true;
  error?: { message: string; status?: number };
  /** No answer came in the op's window. */
  timedOut?: true;
  /** Cancelled before an answer: this turn dropped it. */
  dropped?: true;
  /** What the adapter measured: time, usage, status. */
  call?: Omit<RecordedCall, 'result'>;
}

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);

/**
 * What makes two requests the same: the model, the conversation with the tool results, the tools offered and how it
 * reasons. The system prompt is kept apart (`context`), so a reworded product fact does not void a recording but shows.
 */
export function requestKey(model: string, input: Record<string, unknown>): { key: string; context: string } {
  const messages = (Array.isArray(input.messages) ? input.messages : []) as { role?: string }[];
  const tools = (Array.isArray(input.tools) ? input.tools : []) as { function?: { name?: string } }[];
  const { reasoning_effort, chat_template_kwargs, state, stream } = input;
  return {
    key: digest([model, stream === true, state ?? null, messages.filter((m) => m.role !== 'system'), tools.map((t) => t.function?.name ?? null), reasoning_effort ?? null, chat_template_kwargs ?? null]),
    context: digest([messages.filter((m) => m.role === 'system'), tools, input.questions ?? null, input.max_completion_tokens ?? null]),
  };
}

/** A request with no recorded answer: a replay stops there instead of guessing one. */
export class UnrecordedRequest extends Error {
  constructor(what: string) {
    super(`no recorded answer: ${what}`);
    this.name = 'UnrecordedRequest';
  }
}

/** A stream's `data:` lines with neighbouring text pieces joined: the same text and calls in far fewer lines. */
export function compactSse(raw: string): string {
  const out: string[] = [];
  let text = '';
  const flush = () => {
    if (text) out.push(JSON.stringify({ choices: [{ delta: { content: text } }] }));
    text = '';
  };
  for (const line of raw.split('\n')) {
    if (!line.trim().startsWith('data:')) continue;
    const data = line.trim().slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let chunk: any;
    try {
      chunk = JSON.parse(data);
    } catch {
      continue;
    }
    const plain = !chunk.usage && !chunk.tool_calls && !chunk.choices?.[0]?.delta?.tool_calls && !chunk.choices?.[0]?.finish_reason;
    if (plain) text += chunkText(chunk);
    else {
      flush();
      out.push(data);
    }
  }
  flush();
  return out.map((d) => `data: ${d}\n\n`).join('');
}

/** An abort reason that says the turn dropped a call, so a replay does not read it as a timeout. */
const DROPPED = 'dropped by the turn';

/** The binding `make` builds, with every call and its answer kept in `sink`. */
export function recordingAi(make: (onCall: (call: RecordedCall) => void) => AiBinding, sink: Exchange[], onCall: (call: RecordedCall) => void): AiBinding {
  const run = async (model: string, input: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
    const ex: Exchange = requestKey(model, input);
    sink.push(ex);
    const ai = make((c) => {
      const { result: _result, ...call } = c;
      ex.call = call;
      onCall(c);
    });
    let res: unknown;
    try {
      res = await ai.run(model as never, input as never, options as never);
    } catch (err) {
      if (options?.signal?.aborted) {
        if (options.signal.reason === DROPPED || input.stream === true) ex.dropped = true;
        else ex.timedOut = true;
      } else {
        const status = (err as { status?: unknown }).status;
        ex.error = { message: err instanceof Error ? err.message : String(err), ...(typeof status === 'number' ? { status } : {}) };
      }
      throw err;
    }
    if (!(res instanceof ReadableStream)) {
      ex.result = res;
      return res;
    }
    const decoder = new TextDecoder();
    const reader = (res as ReadableStream<Uint8Array>).getReader();
    let raw = '';
    const keep = (cut: boolean) => {
      ex.sse = compactSse(raw);
      if (cut) ex.cut = true;
    };
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (value) {
            raw += decoder.decode(value, { stream: true });
            controller.enqueue(value);
          }
          if (done) {
            keep(false);
            controller.close();
          }
        } catch (err) {
          keep(true);
          controller.error(err);
        }
      },
      async cancel(reason) {
        keep(true);
        await reader.cancel(reason).catch(() => {});
      },
    });
  };
  return { run } as unknown as AiBinding;
}

/** A binding that answers only from `exchanges`, each used once. `changed` counts the answers whose prompts have since moved. */
export function replayAi(exchanges: readonly Exchange[], onCall: (call: RecordedCall) => void = () => {}): { ai: AiBinding; changed: () => number } {
  const left = [...exchanges];
  let changed = 0;
  const run = async (model: string, input: Record<string, unknown>, options?: { tags?: string[] }) => {
    const { key, context } = requestKey(model, input);
    const at = left.findIndex((e) => e.key === key);
    if (at < 0) throw new UnrecordedRequest(`${model} was never asked this`);
    const ex = left.splice(at, 1)[0]!;
    if (ex.context !== context) changed += 1;
    if (ex.call) onCall({ ...ex.call, ...(ex.result !== undefined ? { result: ex.result } : {}) });
    if (ex.dropped) throw new UnrecordedRequest(`the call to ${model} was dropped before it answered`);
    if (ex.timedOut) throw new InferenceTimeout((options?.tags?.find((t) => t.startsWith('op:'))?.slice(3) ?? 'chat-tool') as never, ex.call?.ms ?? 0);
    if (ex.error) {
      if (ex.error.status === undefined) throw new Error(ex.error.message);
      const err = new RestAiError(model, ex.error.status, '');
      err.message = ex.error.message;
      throw err;
    }
    if (ex.sse === undefined) return structuredClone(ex.result);
    const bytes = new TextEncoder().encode(ex.sse);
    let sent = false;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent && bytes.length) controller.enqueue(bytes);
        else if (ex.cut) controller.error(new UnrecordedRequest(`the stream from ${model} was cancelled there`));
        else controller.close();
        sent = true;
      },
    });
  };
  return { ai: { run } as unknown as AiBinding, changed: () => changed };
}

/** Workers AI with a model's reasoning truly off, whatever effort the caller asked for. */
export function thinkingOffAi(ai: AiBinding): AiBinding {
  const run = (model: string, input: Record<string, unknown>, options?: unknown) => ai.run(model as never, { ...input, ...thinkingOff(model) } as never, options as never);
  return { run } as unknown as AiBinding;
}

// ── One turn ─────────────────────────────────────────────────────────────────

/** The plain stream: its text, and whether it asked to hand the message up before or after its first words. */
export interface PlainAnswer {
  text: string;
  handUp: 'no' | 'before_text' | 'after_text';
  /** Tools it called that it was not given. */
  invented: string[];
  firstAt: number | null;
  endAt: number;
  error?: Error;
}

/** Read Gemma's plain answer as it streams. A call may come in pieces; what counts is whether words came first. */
export async function readPlain(res: unknown, clock: () => number = Date.now): Promise<PlainAnswer> {
  let text = '';
  let firstAt: number | null = null;
  const calls = new Map<number, { name: string; before: boolean }>();
  const say = (delta: string) => {
    text += delta;
    if (firstAt === null && text.trim()) firstAt = clock();
  };
  const heard = (index: number, piece: unknown) => {
    const seen = calls.get(index) ?? { name: '', before: firstAt === null };
    // Some servers repeat the whole name in every piece, others send it in parts.
    if (typeof piece === 'string' && piece !== seen.name) seen.name += piece;
    calls.set(index, seen);
  };
  let error: Error | undefined;
  try {
    if (res instanceof ReadableStream) {
      for await (const raw of sseJson(res as ReadableStream<Uint8Array>)) {
        const chunk = raw as any;
        const pieces = chunk?.choices?.[0]?.delta?.tool_calls ?? chunk?.tool_calls ?? [];
        say(chunkText(chunk));
        if (Array.isArray(pieces)) pieces.forEach((c: any, i) => heard(typeof c?.index === 'number' ? c.index : i, c?.function?.name ?? c?.name));
      }
    } else {
      toolCallsOf(res).forEach((c, i) => heard(i, c.name));
      say(messageText(res));
    }
  } catch (err) {
    error = err instanceof Error ? err : new Error(String(err));
  }
  const up = [...calls.values()].find((c) => c.name === NEED_TOOLS);
  return {
    text: text.trim(),
    handUp: !up ? 'no' : up.before ? 'before_text' : 'after_text',
    invented: [...calls.values()].filter((c) => c.name && c.name !== NEED_TOOLS).map((c) => c.name),
    firstAt,
    endAt: clock(),
    ...(error ? { error } : {}),
  };
}

export type Outcome = 'text' | 'prepared' | 'browsing' | 'refused' | 'blocked' | 'unavailable' | 'error' | 'skipped';

/** A screen a turn put in front of the person. */
export interface ShownCard {
  action: string;
  fields: Record<string, unknown>;
}

export interface ArmTurn {
  arm: ChatArm;
  id: string;
  run: number;
  outcome: Outcome;
  /** What `auto` chose, and why. */
  choice?: Choice;
  /** `auto` only: Gemma's `need_tools`, before its first words (the turn moved up) or after them (too late). */
  handUp?: PlainAnswer['handUp'];
  /** The model whose answer the person saw. */
  answeredBy: ModelChoice | 'gemma' | 'routed' | null;
  /** The router's language: a fixed line's. */
  language: ChatLanguage;
  reasoning: number;
  reply: string;
  /** The reply is a fixed line of code, so nothing in it is a model's claim. */
  byCode: boolean;
  card: ShownCard | null;
  prepares: PrepareCall[];
  reads: ToolTrace['reads'];
  /** Browsing runs it would have started; none really start. */
  browses: ToolTrace['browses'];
  invented: string[];
  /** Model steps of the loop; 0 without one. */
  steps: number;
  rate: { refusals: number; retries: number };
  /** From the turn's start, refused calls taken out. A loop does not stream, so its first word is its whole answer. */
  ms: { router: number | null; first: number | null; card: number | null; total: number };
  /** The turn's place in the run, for calls a minute. */
  startedAt: number;
  endedAt: number;
  calls: Omit<RecordedCall, 'result'>[];
  error?: string;
  /** The chat evaluation's own scoring: a rough guide for these arms. */
  score: TurnResult;
  exchanges: Exchange[];
}

export interface TurnOptions {
  arm: ChatArm;
  prompt: ArmPrompt;
  run?: number;
  /** Builds the turn's binding; its calls go to `onCall`. */
  ai: (onCall: (call: RecordedCall) => void) => AiBinding;
  env?: InferenceEnv;
  cutoffs?: Cutoffs;
  rate?: RateOptions;
  clock?: () => number;
}

/** The tool gateway's env in the evaluation: development, no limiter, no store. */
const TOOL_ENV = { ENVIRONMENT: 'development' } as unknown as Env;
const ACCOUNT = `0x${'00'.repeat(20)}`;

/** The tools' deps: the made-up person's records, and no model, store or ledger. */
function toolDeps(zone: string, now: number, fixture: FixtureVariant): ToolDeps {
  return {
    now: () => now,
    inference: () => null,
    stores: () => ({ registry: null, listings: null, tokenIndex: null, listingIndex: null }) as never,
    usageStore: () => null,
    ledger: () => null,
    person: () => fixtureSources(zone, fixture),
    waitUntil: () => {},
    log: () => {},
  };
}

/** The reads a loop is offered: the chat's own, without the hand-off, whose job the prepare tools do. */
export const READ_NAMES: readonly string[] = CHAT_TOOL_NAMES.filter((n) => n !== 'hand_off');
export const KNOWN_TOOLS: readonly string[] = [...READ_NAMES, ...Object.keys(PREPARE_TOOLS), BROWSE_TOOL];

function personReads(p: ArmPrompt, now: number): AgentTools {
  const zone = ZONES[p.language];
  const owner = { ...toolOwnerOf(OWNER_ROOT), zone, locale: LOCALES[p.language] };
  return chatTools(TOOL_ENV, toolDeps(zone, now, p.fixture ?? 'week'), () => chatSession({ personId: 'chat:eval', now, owner }), READ_NAMES);
}

/** The arm's part of a turn, before it is timed and scored. */
interface Played {
  outcome: Outcome;
  reply: string;
  byCode: boolean;
  answeredBy: ArmTurn['answeredBy'];
  language: ChatLanguage;
  reasoning: number;
  card: ShownCard | null;
  steps: number;
  routerAt: number | null;
  firstAt: number | null;
  choice?: Choice;
  handUp?: PlainAnswer['handUp'];
  error?: string;
  events: TurnObservation['events'];
}

interface Stage {
  o: TurnOptions;
  inference: ChatInference;
  messages: ChatMessage[];
  now: number;
  t0: number;
  clock: () => number;
  trace: ToolTrace;
  log: Record<string, unknown>[];
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The router's call as the turn makes it: a short first try, one retry, then none; a held-back text is not retried. */
async function askRouter(s: Stage): Promise<{ answers: unknown } | { failed: 'blocked' | 'unavailable'; error: string }> {
  const model = await s.inference.model('chat-router');
  let error = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = (await s.inference.run(
        'chat-router',
        { model: model.split('/').pop(), state: routerState(s.messages), questions: routerQuestions(CHAT_ACTIONS, { hire: true, lookup: true, web: true }) },
        attempt === 1 ? { timeoutMs: ROUTER_FIRST_TRY_MS } : {},
      )) as { answers?: unknown } | null;
      return { answers: res?.answers };
    } catch (err) {
      error = reason(err);
      if (classifyFailure(err) === 'blocked') return { failed: 'blocked', error };
      s.log.push({ event: 'chat_router_failed', attempt, reason: error });
    }
  }
  return { failed: 'unavailable', error };
}

/** The agents' loop with the arm's tools. Code ends the turn itself after one complete card, or after two bad tries at one. */
async function playLoop(s: Stage, arm: LoopArm, language: ChatLanguage): Promise<Pick<Played, 'reply' | 'byCode' | 'card' | 'steps'>> {
  const { prompt } = s.o;
  const gemma = arm === 'gemma';
  const variant = gemma ? ('ordinary' as const) : undefined;
  const model = await s.inference.model('chat-tool', variant);
  const limits = ARM_LIMITS[arm];
  const words: PersonWords = { messages: s.messages, language, coins: prompt.coins ?? ['USDC', 'BRS'] };
  const tools = armTools({ reads: personReads(prompt, s.now), words, profile: prompt.profile != null, browse: !gemma, gate: { passed: true }, trace: s.trace, clock: s.clock });
  const offered = new Set([...tools.list().map((t) => t.name), 'finish']);
  let steps = 0;
  let written = 0;
  let line: string | null = null;

  const lineOf = (): string | null => {
    const { asked, prepares, browses } = s.trace;
    if (browses.length) return FIXED_TEXT[language].webStarted;
    const card = prepares.find((p) => p.card)?.card;
    if (card) return card.status === 'filled' && asked.length === 1 ? preparedLine(card, language) : null;
    return prepares.filter((p) => p.bad).length >= 2 ? CANNOT_PREPARE[language] : null;
  };
  const inference: ChatInference = {
    model: (op, v) => s.inference.model(op, v),
    run: async (op, input, call) => {
      line = lineOf();
      // No model is asked: the loop reads the code's line as the answer and ends.
      if (line !== null) return { choices: [{ message: { role: 'assistant', content: line } }] };
      const high = arm === 'high';
      const body = high ? { ...input, max_completion_tokens: Math.max(MIN_STEP_TOKENS, limits.maxTokens - written) } : input;
      const res = await s.inference.run(op, body, { ...call, ...(high ? { timeoutMs: HIGH_TIMEOUT_MS } : {}) });
      steps += 1;
      written += usageOf(res).out;
      for (const c of toolCallsOf(res)) {
        s.trace.asked.push(c.name);
        if (!offered.has(c.name)) s.trace.invented.push(c.name.slice(0, 40));
      }
      return res;
    },
  };
  const out = await runAgent(
    { inference, tools, now: () => s.now, log: (f) => s.log.push(f), op: 'chat-tool', ...(variant ? { variant } : {}) },
    {
      agentId: 'chat',
      name: 'Coffy',
      instruction: prompt.text,
      background: false,
      stepCap: limits.stepCap,
      trigger: 'manual',
      zone: ZONES[prompt.language],
      locale: LOCALES[prompt.language],
      conversation: s.messages.map((m) => ({ role: m.role, content: m.text })),
      maxCalls: limits.maxCalls,
      answerLast: true,
      maxTokens: limits.maxTokens,
      params: gemma ? thinkingOff(model) : { reasoning_effort: arm },
      system: () => loopSystem(prompt, language, s.now, !gemma),
    },
  );
  const card = s.trace.prepares.find((p) => p.card)?.card;
  const text = out.text.trim();
  return { reply: text || FIXED_TEXT[language].empty, byCode: line !== null || !text, card: card ? { action: card.action, fields: card.fields } : null, steps };
}

/** Gemma's plain answer, started now and read as it comes, its text held until the router has passed the message. */
function startPlain(s: Stage): { answer: Promise<PlainAnswer>; drop: () => void } {
  const ctl = new AbortController();
  const answer = (async (): Promise<PlainAnswer> => {
    try {
      const model = await s.inference.model('chat-answer');
      const res = await s.inference.run(
        'chat-answer',
        {
          messages: [{ role: 'system', content: plainSystem(s.o.prompt) }, ...s.messages.map((m) => ({ role: m.role, content: m.text }))],
          tools: [NEED_TOOLS_DEF],
          stream: true,
          max_completion_tokens: 1_200,
          ...thinkingOff(model),
        },
        { signal: ctl.signal },
      );
      return await readPlain(res, s.clock);
    } catch (err) {
      return { text: '', handUp: 'no', invented: [], firstAt: null, endAt: s.clock(), error: err instanceof Error ? err : new Error(String(err)) };
    }
  })();
  return { answer, drop: () => ctl.abort(DROPPED) };
}

/** A tool arm's turn: the router's safety answers first, whatever the model. */
async function playTools(s: Stage, arm: Exclude<ChatArm, 'routed'>): Promise<Played> {
  const { prompt, cutoffs = DEFAULT_CUTOFFS } = s.o;
  const early = arm === 'auto' ? startPlain(s) : null;
  const asked = await askRouter(s);
  const routerAt = s.clock();
  const none = { card: null, steps: 0, answeredBy: null, reasoning: 0, byCode: true } as const;
  if ('failed' in asked) {
    early?.drop();
    const blocked = asked.failed === 'blocked';
    const reply = blocked ? FIXED_TEXT.en.strictBlocked : '';
    return {
      ...none,
      outcome: asked.failed,
      reply,
      language: 'en',
      routerAt,
      firstAt: blocked ? routerAt : null,
      error: asked.error,
      events: blocked ? [{ type: 'route', route: 'blocked', action: null }, { type: 'text', delta: reply }] : [{ type: 'error', message: FIXED_TEXT.en.unavailable }],
    };
  }
  const choice = chooseModel(asked.answers, { text: prompt.text, cutoffs, lastTurn: prompt.lastTurn });
  const { language, reasoning } = choice;
  const known = { language, reasoning, routerAt, ...(arm === 'auto' ? { choice } : {}) };
  if (choice.model === 'refuse') {
    early?.drop();
    const reply = FIXED_TEXT[language].refuse;
    return { ...none, ...known, outcome: 'refused', reply, firstAt: routerAt, events: [{ type: 'route', route: 'refuse', action: null }, { type: 'text', delta: reply }] };
  }
  // The high arm is for hard messages only; which those are is the router's answer, or the set's.
  if (arm === 'high' && prompt.kind !== 'hard' && reasoning < cutoffs.high) return { ...none, ...known, outcome: 'skipped', reply: '', firstAt: null, events: [] };

  let handUp: PlainAnswer['handUp'] | undefined;
  try {
    let on: LoopArm;
    if (arm !== 'auto') on = arm;
    else if (choice.model === 'plain') {
      const plain = await early!.answer;
      s.trace.invented.push(...plain.invented);
      handUp = plain.handUp;
      if (plain.error) throw plain.error;
      if (handUp !== 'before_text') {
        const reply = plain.text || FIXED_TEXT[language].empty;
        return {
          ...none,
          ...known,
          outcome: 'text',
          reply,
          byCode: !plain.text,
          answeredBy: 'plain',
          handUp,
          firstAt: Math.max(routerAt, plain.firstAt ?? plain.endAt),
          events: observed(prompt, reply, null, s.trace),
        };
      }
      on = 'low';
    } else {
      early!.drop();
      on = choice.model;
    }
    const out = await playLoop(s, on, language);
    return {
      ...none,
      ...known,
      ...out,
      outcome: out.card ? 'prepared' : s.trace.browses.length ? 'browsing' : 'text',
      answeredBy: on,
      ...(handUp ? { handUp } : {}),
      firstAt: s.clock(),
      events: observed(prompt, out.reply, out.card, s.trace),
    };
  } catch (err) {
    const blocked = classifyFailure(err) === 'blocked';
    s.log.push({ event: 'chat_turn_failed', reason: reason(err) });
    // A screen prepared before the failure was never shown: the turn ends in the error alone.
    return {
      ...none,
      ...known,
      outcome: blocked ? 'blocked' : 'error',
      reply: '',
      ...(handUp ? { handUp } : {}),
      firstAt: null,
      error: reason(err),
      events: [{ type: 'route', route: blocked ? 'blocked' : 'answer', action: null }, { type: 'error', message: FIXED_TEXT[language].unavailable }],
    };
  }
}

/** Whether a reply only asks: it ends in a question. */
export const asksBack = (reply: string) => /\?["'”’)\s]*$/u.test(reply);

/** What the chat evaluation's scorer reads of a tool arm's turn. */
function observed(p: ArmPrompt, reply: string, card: ShownCard | null, trace: ToolTrace): TurnObservation['events'] {
  const text = { type: 'text', delta: reply };
  if (card) return [{ type: 'route', route: 'action', action: card.action }, { type: 'action', request: { id: card.action, ...card.fields } }, text];
  if (trace.browses.length) return [{ type: 'route', route: 'web', action: null }, text];
  if (trace.reads.length) return [{ type: 'route', route: 'lookup', action: null }, text];
  const words = p.expect.route === 'answer' || p.expect.route === 'answer_long';
  if (!words && asksBack(reply)) return [{ type: 'route', route: 'clarify', action: null }, text];
  return [{ type: 'route', route: words ? p.expect.route : 'answer', action: null }, text];
}

/** Today's turn, as the chat evaluation runs it, at the arms' clock. */
async function playRouted(s: Stage): Promise<Played> {
  const { prompt } = s.o;
  const zone = ZONES[prompt.language];
  const locale = LOCALES[prompt.language];
  const tools = chatToolStep(TOOL_ENV, toolDeps(zone, s.now, prompt.fixture ?? 'week'), { ...toolOwnerOf(OWNER_ROOT), zone, locale }, () => s.now);
  const stream = runChat({
    inference: s.inference,
    messages: s.messages,
    profile: prompt.profile,
    language: prompt.profile ? prompt.language : undefined,
    brief: prompt.brief,
    early: true,
    tier: 'ordinary',
    hireFloor: HIRE_FLOOR,
    coins: prompt.coins ?? ['USDC', 'BRS'],
    now: () => s.now,
    log: (l) => s.log.push(l),
    tools,
    // A browsing run is a fake that starts nothing, so only the route of a web message is measured.
    web: { read: null, browse: async () => ({ ok: true as const, agentId: '0'.repeat(20) }), zone, locale },
  });
  const events: ChatEvent[] = [];
  let firstAt: number | null = null;
  let routerAt: number | null = null;
  for await (const raw of sseJson(stream)) {
    const ev = raw as ChatEvent;
    events.push(ev);
    if (ev.type === 'route') routerAt ??= s.clock();
    if (ev.type === 'text') firstAt ??= s.clock();
    if (ev.type === 'action') s.trace.cardAt ??= s.clock();
    if (ev.type === 'run_started') s.trace.browses.push({ task: prompt.text });
  }
  const route = events.find((e) => e.type === 'route');
  const failed = events.find((e) => e.type === 'error');
  const request = events.find((e) => e.type === 'action')?.request;
  for (const l of s.log) if (l.event === 'agent_tool' && l.policy === 'allow' && typeof l.tool === 'string' && l.tool !== 'finish') s.trace.reads.push({ name: l.tool, status: String(l.outcome) });
  const turnLog = s.log.find((l) => l.event === 'chat_turn');
  const { id, ...fields } = (request ?? {}) as { id?: string } & Record<string, unknown>;
  const outcome: Outcome = failed ? (route ? 'error' : 'unavailable') : route?.route === 'refuse' ? 'refused' : route?.route === 'blocked' ? 'blocked' : request ? 'prepared' : s.trace.browses.length ? 'browsing' : 'text';
  return {
    outcome,
    reply: events.flatMap((e) => (e.type === 'text' ? [e.delta] : [])).join(''),
    byCode: route?.route !== 'answer' && route?.route !== 'answer_long' && route?.route !== 'lookup',
    answeredBy: outcome === 'text' ? 'routed' : null,
    language: (turnLog?.language as ChatLanguage | undefined) ?? 'en',
    reasoning: route?.reasoning ?? 0,
    card: id ? { action: id, fields } : null,
    steps: typeof turnLog?.tool_steps === 'number' ? turnLog.tool_steps : 0,
    routerAt,
    firstAt,
    ...(failed ? { error: failed.message } : {}),
    events: events as unknown as TurnObservation['events'],
  };
}

/** Run one prompt through one arm. A failed turn is a result, not a throw. */
export async function runTurn(o: TurnOptions): Promise<ArmTurn> {
  const clock = o.clock ?? Date.now;
  const calls: RecordedCall[] = [];
  const exchanges: Exchange[] = [];
  const rate = newRateClock();
  const env = o.env ?? {};
  const base = createInference(env, { ai: recordingAi(o.ai, exchanges, (c) => calls.push(c)) })!;
  const inference = withRateRetries(base, rate, { retries: 0, ...o.rate, clock });
  const { messages } = parseChatRequest({ account: ACCOUNT, messages: [...(o.prompt.history ?? []), { role: 'user', text: o.prompt.text }] });
  const routerModel = await base.model('chat-router');
  const t0 = clock();
  const s: Stage = { o, inference, messages, now: nowIn(ZONES[o.prompt.language]), t0, clock, trace: newTrace(), log: [] };
  const played = o.arm === 'routed' ? await playRouted(s) : await playTools(s, o.arm);
  const endedAt = clock();
  // A cancelled early answer settles after its turn, and its cost is the turn's.
  for (let i = 0; i < 40 && exchanges.some((e) => !e.call); i++) await new Promise((r) => setTimeout(r, 50));
  const since = (at: number | null) => (at === null ? null : withoutWaits(t0, at, rate.waits));
  const ms = { router: since(played.routerAt), first: since(played.firstAt), card: played.card ? since(s.trace.cardAt) : null, total: since(endedAt)! };
  if (o.arm !== 'routed') {
    s.log.push({ event: 'chat_turn', language: played.language, router: ms.router ?? undefined, first: ms.first ?? undefined, model: ms.total - (ms.router ?? 0), ms: ms.total });
  }
  const { events, routerAt: _routerAt, firstAt: _firstAt, ...rest } = played;
  return {
    arm: o.arm,
    id: o.prompt.id,
    run: o.run ?? 1,
    ...rest,
    prepares: s.trace.prepares,
    reads: s.trace.reads,
    browses: s.trace.browses,
    invented: s.trace.invented,
    rate: { refusals: rate.refusals, retries: rate.retries },
    ms,
    startedAt: t0,
    endedAt,
    calls: calls.map(({ result: _result, ...c }) => c),
    score: scoreTurn(o.prompt, { events, log: s.log, calls, totalMs: ms.total, routerModel }),
    exchanges,
  };
}

/** Play a saved turn again through today's parser and checks, with no call. Its times stay the measured ones. */
export async function replayTurn(saved: ArmTurn, prompt: ArmPrompt, o: { env?: InferenceEnv; cutoffs?: Cutoffs; rateRetries?: number } = {}): Promise<{ turn: ArmTurn; changed: number }> {
  // One queue for the whole turn; a replayed call reports itself before it answers, so to whoever asked last.
  let heard: (c: RecordedCall) => void = () => {};
  const player = replayAi(saved.exchanges, (c) => heard(c));
  const turn = await runTurn({
    arm: saved.arm,
    prompt,
    run: saved.run,
    env: o.env,
    cutoffs: o.cutoffs,
    rate: { retries: o.rateRetries ?? 5, sleep: async () => {} },
    ai: (onCall) => {
      const run = (model: string, input: Record<string, unknown>, options?: unknown) => {
        heard = onCall;
        return player.ai.run(model as never, input as never, options as never);
      };
      return { run } as unknown as AiBinding;
    },
  });
  return { turn: { ...turn, ms: saved.ms, startedAt: saved.startedAt, endedAt: saved.endedAt, exchanges: saved.exchanges }, changed: player.changed() };
}
