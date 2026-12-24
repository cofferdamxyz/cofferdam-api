// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * What the person wrote, read by code (workspace decision 0024): the amount, the coin and the recipient a model puts on
 * a screen are kept only when the person's own messages hold them. A model never decides money; whatever fails is left
 * empty and the person is asked. Pure; measured as the chat's tool evaluation of 2026-12-24.
 */

import { amountCurrency, mentionsOtherCurrency, type AmountCurrency, type ChatMessage } from './run.js';
import type { ChatLanguage } from './router.js';

/** Largest amount the app prefills; it drops anything above (cofferdam-app `src/lib/actions.ts`). */
export const MAX_AMOUNT = 1_000_000;

/** An amount written in a message: its value, or null when it cannot be read for sure. */
export interface WrittenAmount {
  value: number | null;
  at: number;
  /** Beside the number is a word or code that is neither coin nor a word an amount goes with: another currency, so far as code can tell. */
  strange?: boolean;
}

const L = '\\p{L}';
/** `\b` knows only ASCII, so "às" and "días" need their own edges. */
const word = (alternatives: string, flags = 'iu') => new RegExp(`^\\s*(?:${alternatives})(?![${L}\\p{N}])`, flags);

const COIN_AFTER = new RegExp(`^\\s*(?:(?:r|us?)?\\$|[€£¥₹]|(?:usdc?|dollars?|d[óo]lar(?:es)?|bucks?|reais|reales|reals?|brs|brl|contos?|euros?|libras?|pounds?|pesos?|yen|rupees?|soles?)(?![${L}\\p{N}]))`, 'iu');
const COIN_BEFORE = /(?:[€£¥₹$]|(?:^|[^\p{L}])(?:usdc?|brs|brl))\s*$/iu;
/**
 * The words that may follow a bare number and say nothing of its currency. An allowlist, so that a currency nobody
 * listed ("20 quid", "0.5 ETH", "20 canadian dollars") asks the person and never becomes the default coin.
 */
const PLAIN_AFTER: ReadonlySet<string> = new Set(
  ('to for from by on in via with and or of at now today tonight tomorrow please pls plz instead back over through each more only just again asap as thanks if when because so ' +
    'pra pro pras pros para por pelo pela a ao à aos às e ou de do da em no na com hoje amanhã amanha agora já ja mais só so cada via porque obrigado obrigada valeu aí ai logo ' +
    'al y o en con hoy mañana manana ahora ya más mas solo sólo porfa gracias porque lo le').split(' '),
);
const US_BEFORE_COIN = /^\s*(?:u\.?s\.?|american|americanos?|digital)\s+(?=dollars?|bucks?|d[óo]lar)/iu;
/** Dollars, or another shared name, of a country. */
const NATION = /(?<!\p{L})(?:canad|austral|hong|singap|zealand|zeland|zelând|mexic|jamaic|taiwan|namib|fiji|bermud|barbad|bahama|beliz)/iu;

/** Codes that are also words people write; only in capitals inside a mixed-case message do they mean the currency. */
const CODE_WORDS: ReadonlySet<string> = new Set('all try top cup mad pen gel ron sos mop bob lak ern bam ang sek nad gip'.split(' '));
const CODES: ReadonlySet<string> = new Set([
  ...Intl.supportedValuesOf('currency').map((c) => c.toLowerCase()).filter((c) => c !== 'usd' && c !== 'brl'),
  'eth', 'ether', 'btc', 'bitcoin', 'usdt', 'eurc',
]);

/**
 * Whether a text writes the code of a currency the chat has no coin for (ISO 4217's codes, and the common tokens').
 * `beside`: the text is the one word beside a figure, where capitals alone make a word a code ("400 MAD").
 */
function foreignCode(text: string, beside = false): boolean {
  const mixed = beside || /\p{Ll}/u.test(text);
  return [...blanked(text).matchAll(/(?<![\p{L}\p{N}_])\p{L}{3,7}(?![\p{L}\p{N}_])/gu)].some(([w]) => {
    const code = w.toLowerCase();
    return CODES.has(code) && (!CODE_WORDS.has(code) || (mixed && w === w.toUpperCase()));
  });
}

/** Whether an amount is in another country's dollars or carries a foreign code: "CA$400", "400 MXN"; never "PHP developer". */
export function foreignCoinBeside(text: string): boolean {
  if (FOREIGN_DOLLAR.test(text)) return true;
  const beside = blanked(text).matchAll(/(?<![\p{L}\p{N}_])(\p{L}{3,7})\s?(?=\d)|(?<=\d\s?)(\p{L}{3,7})(?![\p{L}\p{N}_])/gu);
  return [...beside].some((m) => foreignCode(m[1] ?? m[2]!, true));
}

/** Whether what follows a number names a currency the chat does not know. */
function strangeUnit(after: string, coinBefore: boolean): boolean {
  if (/^[\p{L}_]/u.test(after) && !COIN_AFTER.test(after)) return true;
  if (coinBefore || COIN_AFTER.test(after) || US_BEFORE_COIN.test(after)) return false;
  const next = /^\s+(\p{L}+)/u.exec(after);
  return next !== null && !PLAIN_AFTER.has(next[1]!.toLowerCase());
}

/** What a number counts when it is not money. */
const UNIT_AFTER = word(
  'hours?|hrs?|h|horas?|days?|dias?|días?|weeks?|semanas?|months?|m[eê]s(?:es)?|years?|anos?|años?|minutes?|mins?|minutos?|people|persons?|pessoas?|personas?|times|vezes|veces|am|pm|jobs?|trabalhos?|trabajos?|turnos?|shifts?|km|kg|percent|por\\s+cento|por\\s+ciento',
);
/** A time of day or a number of something, before it. */
const NOT_MONEY_BEFORE = /(?:^|[^\p{L}])(?:at|until|às|a\s+las|hasta\s+las|no\.|nº|n°|número|numero|number|invoice|order|room|sala|quarto|fatura|factura)\s*$|#\s*$/iu;
const THOUSAND_AFTER = new RegExp(`^(?:\\s?k|\\s*(?:mil|thousand|grand))(?![${L}\\p{N}])`, 'iu');
const LARGE_AFTER = new RegExp(`^(?:m|mm|bi|\\s*(?:millions?|milh(?:ão|ao|ões|oes)|mill[oó]n(?:es)?|billions?|bilh(?:ão|ao|ões|oes)))(?![${L}\\p{N}])`, 'iu');
/** What makes a figure another number than it looks: "2 hundred", "20 cents", "5 and a half". */
const NOT_THE_FIGURE_AFTER = word('hundreds?|dozens?|centos?|cientos?|dúzias?|docenas?|lakhs?|crores?|cents?|centavos?|c[ée]ntimos?|pence|and\\s+a\\s+half|e\\s+mei[oa]|y\\s+medi[oa]');
/** The same, before it: ".5", "half of 100". */
const NOT_THE_FIGURE_BEFORE = /(?:^|[^\p{N}\p{L}])[.,]$|(?:^|[^\p{L}])(?:half|metade|mitad|third|terço|tercio|quarter)\s+(?:of|de|do|da|del)\s+(?:the\s+|os\s+|los\s+)?(?:(?:r|us)?\$\s*)?$/iu;
/** A bound, not the amount itself. */
const BOUND_BEFORE = /(?:^|[^\p{L}])(?:até|hasta|up\s+to)\s*(?:(?:r|us)?\$\s*)?$/iu;
/** A figure from one number to another; a year and month is a date. */
const RANGE = /(?<![\p{L}\p{N}.,/:-])(?!(?:19|20)\d\d-\d\d(?!\d))(?:(?:r|us)?\$\s?)?\d+(?:[.,]\d+)*\s?[-–]\s?(?:(?:r|us)?\$\s?)?\d+(?:[.,]\d+)*(?!\p{N}|[-/:.,]\d)/giu;
/** An amount no figure states: "a dollar", "um real", "a few bucks"; "muda pra um"; "20 pra @bia e um pra @ana". */
const VAGUE = /(?<!\p{L})(?:an?|uma?|una?|uno|(?:an?\s+)?couple(?:\s+of)?|(?:an?\s+)?few|some|alguns|algunos|unos)\s+(?:dollars?|bucks?|d[óo]lar(?:es)?|pounds?|euros?|contos?|pesos?|libras?|reais|reales|real(?!\s+\p{L}))(?!\p{L})|(?<!\p{L})(?:pra|para|por|a)\s+(?:um|uno)\s*[.!]?$|(?<!\p{L})(?:e|y)\s+(?:uma?|uno|una)\s+(?:pra|para|pro|a)(?!\p{L})/giu;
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
/** Other words of a number: they make a longer one, and alone they are an amount this check does not read, so it asks. */
const NUMBER_PARTS: Record<ChatLanguage, ReadonlySet<string>> = {
  en: new Set(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'eleven', 'twelve', 'thirteen', 'fourteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'hundred', 'thousand', 'million']),
  pt: new Set(['dois', 'duas', 'três', 'tres', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'onze', 'doze', 'treze', 'catorze', 'quatorze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove', 'cento', 'trezentos', 'quatrocentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos', 'milhão', 'milhões']),
  es: new Set(['dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'once', 'doce', 'trece', 'catorce', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veintiuno', 'veintiún', 'veintidós', 'veintidos', 'veintitrés', 'veintitres', 'veinticuatro', 'veinticinco', 'veintiséis', 'veintiseis', 'veintisiete', 'veintiocho', 'veintinueve', 'ciento', 'trescientos', 'cuatrocientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos', 'millón', 'millones']),
};
/** A count's words, up to twelve. */
const COUNT_WORDS = 'one two three four five six seven eight nine ten eleven twelve dois duas três tres quatro cinco seis sete oito nove dez onze doze dos cuatro siete ocho nueve diez once doce'.split(' ');
/** Every language's words of a number over twelve, or of a part of one. */
export const LARGE_NUMBER_WORDS: ReadonlySet<string> = new Set(
  [...Object.values(NUMBER_WORDS).flatMap((w) => Object.keys(w)), ...Object.values(NUMBER_PARTS).flatMap((w) => [...w])].filter((w) => !COUNT_WORDS.includes(w)),
);
export const COUNT_WORD = `(?:${COUNT_WORDS.join('|')})`;
/** Before or after a small number that counts something or points at someone: "the two", "my three kids", "one of them". */
const COUNTS_BEFORE = /(?<!\p{L})(?:the|this|that|these|those|which|any|each|every|other|last|next|my|our|your|both|all|you|os|as|los|las|meus|minhas|mis|nossos|esses|essas|estos|estas|vocês|ustedes|nós|nosotros)\s+$/iu;
const COUNTS_AFTER = /^\s+(?:of|more|another|gracias|graças|desculpas|disculpas)(?!\p{L})/iu;
/** "one" is mostly a pronoun: a number only where an amount goes. */
const ONE_AS_AMOUNT = /(?:^|(?<!\p{L})(?:it|send|pay|make|just|only|to|add))\s*$/iu;
const JOINERS: ReadonlySet<string> = new Set(['e', 'y', 'and']);

/** The text with links, handles and the phone's placeholders blanked at the same length: their digits are no amount. */
export function blanked(text: string): string {
  // Full-width digits are digits: one character for one, so every place stays.
  return text.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0)).replace(/https?:\/\/\S+|\[[A-Z]+_\d+\]|@[\p{L}\p{N}._-]+|\S+@\S+/gu, (m) => ' '.repeat(m.length));
}

/** The amounts of money a message writes, in figures or in the words above. Times, counts, dates and codes are left out. */
export function amountsIn(text: string, language: ChatLanguage): WrittenAmount[] {
  const out: WrittenAmount[] = [];
  const clean = blanked(text);
  const t = clean.replace(RANGE, (m: string, at: number) => {
    // "2-3 hours" is a time; "20-30" is money nobody can settle on.
    if (!UNIT_AFTER.test(clean.slice(at + m.length))) out.push({ value: null, at });
    return ' '.repeat(m.length);
  });
  for (const m of t.matchAll(VAGUE)) out.push({ value: null, at: m.index });
  for (const m of t.matchAll(/\d+(?:[.,]\d+)*/gu)) {
    const at = m.index;
    const before = t.slice(0, at);
    let after = t.slice(at + m[0].length);
    const coin = COIN_BEFORE.test(before);
    // Part of a code, a date, a time or a fraction: NR-35, 2026-09, 10:30, 28/28.
    if (/^\s?%/.test(after)) continue;
    if (!coin && (/[\p{L}\p{N}_]$|[\p{L}\d][-/:]$/u.test(before) || /^[-/:]\d/u.test(after))) {
      // Beside a coin it is money all the same ("1e3 dollars", "20/30 reais"), only not readable.
      if (COIN_AFTER.test(after)) out.push({ value: null, at });
      continue;
    }
    let value = readNumber(m[0], language);
    if (/^\s?[¼½¾]/u.test(after) || LARGE_AFTER.test(after) || NOT_THE_FIGURE_AFTER.test(after) || NOT_THE_FIGURE_BEFORE.test(before)) value = null;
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
    if (BOUND_BEFORE.test(before)) value = null;
    // A minus sign is not an amount to send.
    if (/(?:^|[\s(])[-−](?:(?:r|us)?\$\s?)?$/iu.test(before) || /\$\s?[-−]$/u.test(before)) value = null;
    out.push({ value, at, strange: strangeUnit(after, coin) });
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
    // "twenty cents" is not twenty, nor is "up to twenty" or "half of twenty".
    const whole = !NOT_THE_FIGURE_AFTER.test(after) && !NOT_THE_FIGURE_BEFORE.test(before) && !BOUND_BEFORE.test(before);
    const value = alone && whole ? NUMBER_WORDS[language][first.w] : undefined;
    // Not counted as money only where it plainly is not. Left out for any other reason, "make it five" would fall back
    // on an amount of an earlier message.
    if (alone && !coin && whole) {
      if (COUNTS_AFTER.test(after) || (value === undefined && COUNTS_BEFORE.test(before))) continue;
      if (first.w === 'one' && !ONE_AS_AMOUNT.test(before)) continue;
    }
    out.push({ value: value ?? null, at: first.at, strange: strangeUnit(after, false) });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** An amount as it is written, from its first character: the figure or the word, and its thousand. */
export const writtenAt = (text: string, at: number): string => {
  const figure = /^(?:\d+(?:[.,]\d+)*|\p{L}+)/u.exec(text.slice(at))?.[0] ?? '';
  return figure + (THOUSAND_AFTER.exec(text.slice(at + figure.length))?.[0] ?? '');
};

/** The coin written beside the figure at `at` of `amountsIn`; 'other' for another currency, null for a bare figure. */
export function coinBeside(text: string, at: number, language: ChatLanguage): AmountCurrency | 'other' | null {
  const t = blanked(text);
  const before = t.slice(0, at);
  // "23:30 R$250": the mark belongs to the figure after it.
  const after = t.slice(at + writtenAt(t, at).length).replace(/^\s*(?:r\s?|us?)?\$\s*(?=\d)/iu, ' ; ');
  const next = /^\s?(\p{L}{3,7})(?![\p{L}\p{N}_])/u.exec(after);
  if (new RegExp(`${FOREIGN_DOLLAR.source}\\s*$`, 'iu').test(before) || /[€£¥₹]\s*$/u.test(before)) return 'other';
  if ((next && foreignCode(next[1]!, true)) || new RegExp(`^\\s*${NATION.source}`, 'iu').test(after)) return 'other';
  const real = language === 'en' ? 'reals' : 'reals?';
  const brs = new RegExp(`^\\s*(?:r\\s?\\$|(?:reais|reales|${real}|brs|brl|contos?)(?![${L}\\p{N}]))`, 'iu');
  if (/(?:(?<!\p{L})r\s*\$|(?<!\p{L})(?:brs|brl))\s*$/iu.test(before) || brs.test(after)) return 'BRS';
  const usd = new RegExp(`^\\s*(?:(?:us?)?\\$|(?:usdc?|dollars?|d[óo]lar(?:es)?|bucks?)(?![${L}\\p{N}]))`, 'iu');
  if (usd.test(after) || US_BEFORE_COIN.test(after)) return 'USDC';
  const unit = new RegExp(`^\\s*real(?![${L}\\p{N}])`, 'iu');
  if (COIN_AFTER.test(after) && !unit.test(after)) return 'other';
  return COIN_BEFORE.test(before) ? 'USDC' : null;
}

/** What the check reads: only the person's own messages supply a value, and only the plane sets the rest. */
export interface PersonWords {
  messages: readonly ChatMessage[];
  language: ChatLanguage;
  /** Whether the person's words say the language (`language.ts`); unsure, it settles neither a coin nor a figure. */
  languageSure: boolean;
  /** The coins the app opens a prefill in. */
  coins: readonly AmountCurrency[];
  /** The region in force on the phone: a bare number's coin, whatever the language; null from an older app. */
  region?: string | null;
}

/** Why a field was left empty; never its value. */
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
  | 'amount_changed'
  | 'language_unsure'
  | 'other_coin_earlier'
  | 'recipient_not_written';

/**
 * Whether a text names its coin, and which: `amountCurrency` falls back on the region when there is no mark, so a text
 * read the same in a dollar region and in Brazil names one. Null: both coins, or another currency.
 */
export function namedCoin(text: string, language: ChatLanguage): { named: boolean; coin: AmountCurrency | null } {
  const dollar = amountCurrency(text, language, 'US');
  const real = amountCurrency(text, language, 'BR');
  return dollar === real ? { named: true, coin: dollar } : { named: false, coin: null };
}

const LANGUAGES: readonly ChatLanguage[] = ['en', 'pt', 'es'];

/**
 * The amounts of a message as its language writes them; when that is not certain, only what every language agrees on. A
 * word that is a number in one of them alone ("dos", "once") is then unreadable, so the person is asked.
 */
function amountsOf(text: string, w: PersonWords): WrittenAmount[] {
  if (w.languageSure) return amountsIn(text, w.language);
  const seen = new Map<number, Set<number | null>>();
  const strange = new Set<number>();
  for (const l of LANGUAGES) {
    for (const a of amountsIn(text, l)) {
      seen.set(a.at, (seen.get(a.at) ?? new Set()).add(a.value));
      if (a.strange) strange.add(a.at);
    }
  }
  return [...seen].sort((a, b) => a[0] - b[0]).map(([at, v]) => ({ at, value: v.size === 1 ? [...v][0]! : null, strange: strange.has(at) }));
}

/** A later message that changes the amount without writing one: "double it", "metade disso", "50% of that". */
const CHANGES_AMOUNT = /(?<!\p{L})(?:double|twice|half|triple|dobro|metade|triplo|doble|mitad|percent|por\s+cento|por\s+ciento)(?!\p{L})|\d\s?%/iu;
/** A coin named alone, after the amount: "in francs", "em ienes". */
const IN_COIN = /(?<!\p{L})(?:in|em|en|make\s+it)\s+(\p{L}+)\s*[.!?]*$/iu;
/** Dollars of another country: `amountCurrency` reads their sign as US dollars. */
const FOREIGN_DOLLAR = /(?<!\p{L})(?:ca|c|au|a|hk|mx|nz|sg|s)\$/iu;

const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** The model's amount against the person's words: the amount with the coin code read, or why it is dropped. */
export function checkAmount(raw: number, w: PersonWords): { ok: true; amount: number; currency: AmountCurrency } | { ok: false; reason: DropReason } {
  const drop = (reason: DropReason) => ({ ok: false as const, reason });
  let at = -1;
  let found: WrittenAmount[] = [];
  for (let i = w.messages.length - 1; i >= 0 && at < 0; i--) {
    if (w.messages[i]!.role !== 'user') continue;
    found = amountsOf(w.messages[i]!.text, w);
    if (found.length) at = i;
  }
  if (at < 0) return drop('no_amount_written');
  if (found.some((a) => a.value === null)) return drop('amount_unreadable');
  if (new Set(found.map((a) => a.value)).size > 1) return drop('two_amounts');
  const value = found[0]!.value!;
  if (!same(raw, value)) return drop('amount_not_written');
  if (value <= 0 || value > MAX_AMOUNT) return drop('amount_out_of_range');

  const text = w.messages[at]!.text;
  if (w.messages.slice(at + 1).some((m) => m.role === 'user' && CHANGES_AMOUNT.test(m.text))) return drop('amount_changed');
  if (w.messages.slice(at).some((m) => m.role === 'user' && (FOREIGN_DOLLAR.test(m.text) || foreignCode(m.text) || NATION.test(m.text)))) return drop('foreign_currency');
  if (found.some((a) => a.strange)) return drop('foreign_currency');
  for (const m of w.messages.slice(at + 1)) {
    const unit = m.role === 'user' ? IN_COIN.exec(m.text) : null;
    if (unit && !COIN_AFTER.test(unit[1]!)) return drop('foreign_currency');
  }
  const coin = amountCurrency(text, w.language, w.region);
  if (coin === null) return drop(mentionsOtherCurrency(text) ? 'foreign_currency' : 'both_coins');
  // A coin named after the amount: the number belonged to the old one. A bare number has the coin the assistant then
  // told the person, whatever language the turn is in now; a question that names both coins tells none.
  const bareNumber = !namedCoin(text, w.language).named;
  for (const m of w.messages.slice(at + 1)) {
    const later = namedCoin(m.text, w.language);
    if (m.role !== 'user' && !(bareNumber && later.coin)) continue;
    if (later.named && later.coin !== coin) return drop('coin_changed');
  }
  // A bare number while another coin is in play: named by the person before, or in the assistant's last question.
  if (bareNumber) {
    if (!w.languageSure && !w.region) return drop('language_unsure');
    const earlier = w.messages.slice(0, at);
    const lastAssistant = earlier.filter((m) => m.role === 'assistant').at(-1);
    for (const m of [...earlier.filter((x) => x.role === 'user'), ...(lastAssistant ? [lastAssistant] : [])]) {
      const before = namedCoin(m.text, w.language);
      if (before.named && before.coin !== coin) return drop('other_coin_earlier');
    }
  }
  if (!w.coins.includes(coin)) return drop('coin_not_accepted');
  return { ok: true, amount: value, currency: coin };
}

const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

/** Words that name nobody: a model that writes "sending money" or "her" for a recipient has none. */
const NOBODY: ReadonlySet<string> = new Set(
  'money cash funds payment dollar dollars usd usdc buck bucks real reais reales brs brl dinheiro grana pagamento conto contos dinero plata pago dolar dolares send sending pay paying transfer transferring enviar enviando mandar mandando pagar pagando transferir me you him her them it someone somebody to for of the a an mim ele ela eles elas alguem para pra de o os as el ella ellos ellas alguien le les la lo los'.split(' '),
);

/** The model's recipient against the person's words: a whole name or handle one of their messages writes. */
export function checkRecipient(raw: string, w: Pick<PersonWords, 'messages'>): { ok: true; recipient: string } | { ok: false; reason: DropReason } {
  const recipient = raw.trim().replace(/^@/, '');
  const folded = fold(recipient);
  const name = folded.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  // Handles hold dots and hyphens, so "ana" is not in "@ana-silva"; and letters no accent-folding turns into ASCII.
  const whole = new RegExp(`(?<![\\p{L}\\p{N}_]|[\\p{L}\\p{N}_][.-])${name}(?![\\p{L}\\p{N}_]|[.-][\\p{L}\\p{N}_])`, 'u');
  const someone = folded.split(/\s+/).some((x) => /\p{L}/u.test(x) && !NOBODY.has(x));
  // A handle may be any word: "@real" is somebody.
  const named = someone || (name !== '' && w.messages.some((m) => m.role === 'user' && fold(m.text).includes(`@${folded}`)));
  const written = named && w.messages.some((m) => m.role === 'user' && whole.test(fold(m.text)));
  return written ? { ok: true, recipient } : { ok: false, reason: 'recipient_not_written' };
}
