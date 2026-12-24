// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A job's pay as the hirer's words state it, with the coin the words name (workspace decision 0046, amendment of
 * 2026-12-24: a new job starts in the region's coin). Read in code, never by a model:
 *
 * - dollars or USDC named: the budget the intent read (`budgetUsd`), in USDC;
 * - reais named: the one amount the words write, in BRS (the intent reads no reais);
 * - a bare number: the budget the intent read, with no coin, so the phone gives it its region's;
 * - both coins, or another currency: neither, and the hirer sets the pay.
 *
 * `budgetUsd` stays as older apps read it: a bare number or dollars, never reais.
 */

import type { ChatLanguage } from '../chat/router.js';
import type { AmountCurrency } from '../chat/run.js';
import { amountsIn, foreignCoinBeside, namedCoin } from '../chat/written.js';

/** The most the intent reads as a budget (`INTENT_FIELDS.budget`), and the app's ceiling. */
const MAX_BUDGET = 1_000_000;

export interface JobBudget {
  /** Whole units of the coin; null when the words state no pay that reads for sure. */
  amount: number | null;
  /** The coin the words name; null when they name none, both, or another currency. */
  currency: AmountCurrency | null;
}

/** The one amount of money the words write; null for none, for two, and for one that does not read for sure. */
function onlyAmount(text: string, language: ChatLanguage): number | null {
  // A number of something else ("3 quartos") reads as strange: it is no pay.
  const values = new Set(amountsIn(text, language).filter((a) => !a.strange).map((a) => a.value));
  const [value] = values;
  return values.size === 1 && value != null && Number.isSafeInteger(value) && value > 0 && value <= MAX_BUDGET ? value : null;
}

export function jobBudget(sentence: string, language: ChatLanguage, budgetUsd: number | null): JobBudget {
  const { named, coin } = namedCoin(sentence, language);
  if ((named && coin === null) || foreignCoinBeside(sentence)) return { amount: null, currency: null };
  if (coin === 'BRS') return { amount: onlyAmount(sentence, language), currency: 'BRS' };
  return { amount: budgetUsd, currency: coin };
}
