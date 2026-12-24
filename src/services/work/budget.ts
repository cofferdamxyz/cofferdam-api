// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A job's pay as the hirer's words state it, with the coin the words name (workspace decision 0046, amendment of
 * 2026-12-24: a new job starts in the region's coin). Read in code, never by a model:
 *
 * - dollars or USDC named: the budget the intent read (`budgetUsd`), in USDC. Where the words also hold another
 *   currency's name or code, which may be a weight, a language or a file format ("a 300 pound piano", "Libras", "3 CAD
 *   plans"), only when dollars stand beside that very figure;
 * - reais named: the one figure with reais beside it, in BRS (the intent reads no reais), and only when every other
 *   number of the text is plainly not money: a date, a time, a length, a size, a percentage, an NR norm or a count up to
 *   twelve. Any other number may be the pay ("800 total, 200 reais up front"), so the hirer types it;
 * - a bare number: the budget the intent read, with no coin, so the phone gives it its region's;
 * - both coins, or another currency: neither, and the hirer sets the pay.
 *
 * `budgetUsd` stays as older apps read it: a bare number or dollars, never reais.
 */

import type { ChatLanguage } from '../chat/router.js';
import type { AmountCurrency } from '../chat/run.js';
import { amountsIn, blanked, coinBeside, COUNT_WORD, foreignCoinBeside, LARGE_NUMBER_WORDS, namedCoin, writtenAt } from '../chat/written.js';

/** The most the intent reads as a budget (`INTENT_FIELDS.budget`), and the app's ceiling. */
const MAX_BUDGET = 1_000_000;

export interface JobBudget {
  /** Whole units of the coin; null when the words state no pay that reads for sure. */
  amount: number | null;
  /** The coin the words name; null when they name none, both, or another currency. */
  currency: AmountCurrency | null;
}

/** Names of other currencies, some of which are also a weight or a language. */
const OTHER_NAME = /[€£¥₹]|(?<!\p{L})(?:euros?|libras?|pounds?|pesos?|yen|rupees?|soles?)(?!\p{L})/giu;
/** Another country's dollars, named: "Canadian dollars", "dólares canadenses". */
const NATION_DOLLARS =
  /(?<!\p{L})(?:canad|austral|hong\s+kong|singap|new\s+zealand|mexic|jamaic|taiwan)\p{L}*\s+(?:dollars?|d[óo]lar(?:es)?)|(?<!\p{L})d[óo]lar(?:es)?\s+(?:canad|austral|neozeland|singap|jamaic|taiwan)/iu;
const MONTH =
  '(?:january|february|march|april|may|june|july|august|september|october|november|december|janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro|enero|febrero|marzo|mayo|junio|julio|septiembre|octubre|noviembre|diciembre)';
const NUMBER = '(?<![\\p{L}\\p{N}.,/])\\d+(?:[.,]\\d+)*';
/** A day of a month: "80" after "dia" or "março" is a rate. */
const DAY = '(?:0?[1-9]|[12]\\d|3[01])';
const harmless = (pattern: string) => new RegExp(`${pattern}(?![\\p{L}\\p{N}])`, 'giu');
/** Numbers that are plainly not money. Read once the pay is out of the text, so "em 2000 reais" is no year. */
const NOT_MONEY: readonly RegExp[] = [
  // Dates: 2027-01-15, 15/01/2027, 15 de janeiro de 2027, January 15th, março de 2027, dia 15, em 2027.
  harmless('(?<!\\p{N})20\\d\\d-\\d\\d-\\d\\d'),
  harmless(`(?<![\\p{N}/])${DAY}/${DAY}(?:/(?:20)?\\d\\d)?(?!/)`),
  harmless(`(?<!\\p{N})${DAY}(?:st|nd|rd|th|º)?\\s+(?:(?:de|of)\\s+)?${MONTH}(?:,?\\s+(?:(?:de|del|of)\\s+)?20\\d\\d)?`),
  harmless(`(?<!\\p{L})${MONTH}\\s+${DAY}(?:st|nd|rd|th)?(?:,?\\s+20\\d\\d)?`),
  harmless(`(?<!\\p{L})${MONTH}\\s+(?:(?:de|del|of)\\s+)?20\\d\\d`),
  // Never a rate's: "por dia 20".
  harmless(`(?<!\\p{L})(?<!(?<!\\p{L})(?:por|per|cada|each|every|al|ao)\\s+)(?:dia|día|day)\\s+${DAY}`),
  harmless('(?<!\\p{L})(?:em|in|en)\\s+20\\d\\d'),
  // Times: 14h30, 9:30, 9 am, às 17.
  harmless('(?<!\\p{N})\\d{1,2}(?:h(?:\\d\\d)?|:\\d\\d)'),
  harmless('(?<!\\p{N})\\d{1,2}\\s?(?:am|pm)'),
  harmless('(?<!\\p{L})(?:às|das|las)\\s+(?:1?\\d|2[0-4])'),
  // Lengths in the plural ("40 horas"; "200 dia" is a rate), sizes, percentages, and Brazil's safety norms (NR-35).
  harmless(`${NUMBER}\\s*(?:hours|hrs|horas|days|dias|días|weeks|semanas|months|meses|minutes|mins|minutos)`),
  harmless(`${NUMBER}\\s*(?:m²|m2|sqm|sq\\.?\\s*(?:ft|m)|metros?|met(?:er|re)s?|feet|ft|cm|mm|km|kg|lit(?:ros?|ers?|res?)|volts?|v|watts?|w)`),
  new RegExp(`${NUMBER}\\s?(?:%|percent|por\\s+ciento|por\\s+cento)`, 'giu'),
  harmless('(?<!\\p{L})nr\\s?-?\\s?\\d{1,2}'),
];
/** Where the pay stood, once it is out of the text. */
const PAY = '\u0001';
/**
 * A small number that is money all the same: one end of a range with the pay ("10 ou 60 reais"), a rate ("12 por hora",
 * "por dia 10"), or thousands ("2 grand", "3 k").
 */
const COUNT = `(?<![\\p{L}\\p{N}])(?:\\d{1,2}|${COUNT_WORD})`;
const SMALL_MONEY = new RegExp(
  `${COUNT}(?:\\s*[-–]\\s*|\\s+(?:a|à|e|y|o|u|ou|or|and|to|até|hasta)\\s+)(?:r\\s*\\$|brs|brl)?\\s*${PAY}|${COUNT}\\s*(?:/|(?:por|per|an?|al|la)\\s)\\s*(?:hora|hour|hr|h|dia|día|day|semana|week|m[eê]s|month|visita|visit)(?![\\p{L}\\p{N}])|(?<!\\p{L})(?:por|per|al)\\s+(?:dia|día|day)[\\s:]+${COUNT}(?![\\p{L}\\p{N}])|${COUNT}(?:\\s?k|\\s*(?:mil|thousand|grand))(?![\\p{L}\\p{N}])`,
  'iu',
);
const MAX_COUNT = 12;

/** Whether a number of the text, with the pay out of it, could be money. */
function anotherAmount(rest: string): boolean {
  const text = NOT_MONEY.reduce((t, pattern) => t.replace(pattern, ' '), rest);
  if (SMALL_MONEY.test(text)) return true;
  if ([...text.matchAll(/\p{L}+/gu)].some(([w]) => LARGE_NUMBER_WORDS.has(w.toLowerCase()))) return true;
  // A letter after a figure makes it another number ("3k"), but for an ordinal's.
  return [...text.matchAll(/\d+(?:[.,]\d+)*(?!\d)(\p{L}*)/gu)].some(([m, tail]) => !/^\d+(?:st|nd|rd|th|º|ª)?$/iu.test(m) || Number(m.slice(0, m.length - tail!.length)) > MAX_COUNT);
}

/** The one figure the words write reais beside; null for none, for two, and when another number could be the pay. */
function reaisWritten(sentence: string, language: ChatLanguage): number | null {
  // One mark and three digits is a thousand in every language here: nobody writes a pay to a thousandth.
  const text = blanked(sentence).replace(/(?<![\d.,])([1-9]\d{0,2})[.,](\d{3})(?![\d.,]*\d)/gu, '$1$2');
  const pays = amountsIn(text, language).filter((a) => coinBeside(text, a.at, language) === 'BRS');
  const [value] = pays.map((a) => a.value);
  if (value == null || pays.some((a) => a.value !== value)) return null;
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_BUDGET) return null;
  let rest = text;
  // From the last, so that the places before stay.
  for (const { at } of pays.reverse()) rest = rest.slice(0, at) + PAY + rest.slice(at + writtenAt(text, at).length);
  return anotherAmount(rest) ? null : value;
}

export function jobBudget(sentence: string, language: ChatLanguage, budgetUsd: number | null): JobBudget {
  const nothing: JobBudget = { amount: null, currency: null };
  if (NATION_DOLLARS.test(sentence)) return nothing;
  const own = sentence.replace(OTHER_NAME, ' ');
  const { named, coin } = namedCoin(own, language);
  if (named && coin === null) return nothing;
  if (coin === 'BRS') return { amount: reaisWritten(sentence, language), currency: 'BRS' };
  // Another currency's name with no coin of ours is the pay's.
  if (own !== sentence && coin === null) return nothing;
  const written = amountsIn(sentence, language).map((a) => ({ value: a.value, coin: coinBeside(sentence, a.at, language) }));
  if (own !== sentence || foreignCoinBeside(sentence) || written.some((a) => a.coin === 'other')) {
    if (budgetUsd === null || !written.some((a) => a.value === budgetUsd && a.coin === coin)) return nothing;
  }
  return { amount: budgetUsd, currency: coin };
}
