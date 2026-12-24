// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A job's pay as the hirer's words state it, with the coin the words name (workspace decision 0046, amendment of
 * 2026-12-24: a new job starts in the region's coin). Read in code, never by a model:
 *
 * - dollars or USDC named: the budget the intent read (`budgetUsd`), in USDC. Where the words also hold another
 *   currency's name or code, which may be a weight, a language or a file format ("a 300 pound piano", "Libras", "3 CAD
 *   plans"), only when dollars stand beside that very figure;
 * - reais named: the one figure with reais beside it, in BRS (the intent reads no reais), and none when another figure
 *   could be the pay ("800 total, 200 reais up front"). A figure of its own is never the pay: it may be a day, a year or a flat;
 * - a bare number: the budget the intent read, with no coin, so the phone gives it its region's;
 * - both coins, or another currency: neither, and the hirer sets the pay.
 *
 * `budgetUsd` stays as older apps read it: a bare number or dollars, never reais.
 */

import type { ChatLanguage } from '../chat/router.js';
import type { AmountCurrency } from '../chat/run.js';
import { amountsIn, coinBeside, foreignCoinBeside, namedCoin } from '../chat/written.js';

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
/** A figure under this beside a pay in reais is a day, an hour or a count, not another pay. */
const POSSIBLE_PAY = 50;
const MEASURE_AFTER = /^\s*(?:m²|m2|sqm|sq\.?\s*(?:ft|m)|metros?|met(?:er|re)s?|feet|ft|cm|mm|lit(?:ros?|ers?|res?)|v|volts?|w|watts?)(?![\p{L}\p{N}])/iu;
const YEAR = /(?:^|[^\p{L}])(?:em|in|en|de|del|of)\s+$/iu;

/** The one figure the words write reais beside; null for none, for two, and when another figure could be the pay. */
function reaisWritten(sentence: string, language: ChatLanguage): number | null {
  // One mark and three digits is a thousand in every language here: nobody writes a pay to a thousandth.
  const text = sentence.replace(/(?<![\d.,])([1-9]\d{0,2})[.,](\d{3})(?![\d.,]*\d)/gu, '$1$2');
  const pays = new Set<number>();
  for (const a of amountsIn(text, language)) {
    const coin = coinBeside(text, a.at, language);
    if (coin === 'BRS') {
      if (a.value === null) return null;
      pays.add(a.value);
      continue;
    }
    if (coin !== null) continue;
    // A number in words of something ("dois pintores") reads as strange and unreadable: a count.
    if (a.value === null) {
      if (a.strange) continue;
      return null;
    }
    const figure = /^\d+(?:[.,]\d+)*/u.exec(text.slice(a.at))?.[0] ?? '';
    const year = a.value >= 2000 && a.value < 2100 && YEAR.test(text.slice(0, a.at));
    if (a.value >= POSSIBLE_PAY && !year && !MEASURE_AFTER.test(text.slice(a.at + figure.length))) return null;
  }
  const [value] = pays;
  return pays.size === 1 && value !== undefined && Number.isSafeInteger(value) && value > 0 && value <= MAX_BUDGET ? value : null;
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
