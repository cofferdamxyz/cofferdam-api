// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The market rules of a remote one-off job (workspace decisions 0142 rule 1, 0149, 0163 and 0190): the coin, the least
 * and the most pay, the line above which a job carries a deposit and may be ruled on where its pair has deposits, the
 * lengths a job may have, and the rates. No pair takes a job above its line. Pure, and used by no route yet. It
 * calculates and nothing more: terms for a pair of countries do not say that the pair is open (`serviceRoutes.ts`
 * says that), and nothing here is a signed quote.
 *
 * The market is the pair of the contracting hirer's country and the country where the work is done, both verified by
 * the caller. It is never a hirer's default, a phone's location or a passport (decision 0163).
 */

import { MIN_PAY, type JobCoin } from '@cofferdam/tools/constants';

import { amount, checkRates, fundingOf, type Funding, type Reductions } from './quoteMath.js';

export const COUNTRIES = ['us', 'br', 'mx'] as const;
export type Country = (typeof COUNTRIES)[number];
/** Hirer, then work. */
export type CountryPair = `${Country}-${Country}`;

const US_STATES: ReadonlySet<string> = new Set(
  (
    'al ak az ar ca co ct de dc fl ga hi id il in ia ks ky la me md ma mi mn ms mo mt ne nv nh nj nm ny nc nd oh ok or ' +
    'pa ri sc sd tn tx ut vt va wa wv wi wy'
  ).split(' '),
);

/** A country, with its state only in the US, both in lower case (`us` and `tx`). */
export interface Place {
  country: Country;
  state?: string;
}

/** Checked at run time too: a country that came through JSON is only a string. */
export function isPlace(place: Readonly<Place>): boolean {
  if (!COUNTRIES.includes(place?.country)) return false;
  return place.state === undefined || (place.country === 'us' && US_STATES.has(place.state));
}

export const pairOf = (hirer: Readonly<Place>, work: Readonly<Place>): CountryPair => `${hirer.country}-${work.country}`;

/** The coin with its decimals on the chain in question: BRS has 6 on Base and its test coin has 18 on Base Sepolia. */
export interface Coin {
  symbol: JobCoin;
  decimals: number;
}

const COIN_DECIMALS: Readonly<Record<JobCoin, readonly number[]>> = { USDC: [6], BRS: [6, 18] };

/** One pair's rules, its amounts in whole units of the coin. */
export interface MarketRules {
  coin: JobCoin;
  minimum: bigint;
  /** Off: no job of the pair carries a deposit, so none can be ruled on. */
  deposit: boolean;
  /** The most a job of the pair may pay; `null` for no limit. */
  largest: bigint | null;
}

export interface MarketPolicy {
  /**
   * Changes with any rule or rate below: an approval of a route holds only for the version it names.
   * `test/marketPolicy.test.ts` pins the version beside the whole policy.
   */
  version: string;
  feeBps: bigint;
  depositBps: bigint;
  /** The deposit's line, in minimums: strictly above it. */
  lineMinimums: bigint;
  /**
   * Off: a related hirer's job has no ruling by the company, so no deposit. A setting, so that it can change without
   * touching the arithmetic.
   */
  relatedHirerRuling: boolean;
  /** The lengths a job may have, in days (decision 0190): see `OneOffJob.lengthDays`. */
  lengthsDays: readonly number[];
  markets: Readonly<Record<CountryPair, Readonly<MarketRules>>>;
}

/** The deposit's line and the most a job may pay are the same six minimums. */
const LINE_MINIMUMS = 6n;
/** No job of the pair may pay more than its line. */
const upToTheLine = (coin: JobCoin, minimum: bigint, deposit: boolean): MarketRules => ({ coin, minimum, deposit, largest: LINE_MINIMUMS * minimum });
const US_MINIMUM = BigInt(MIN_PAY.USDC);
/** A hirer in Mexico, wherever the work is done (decisions 0149 and 0163). */
const MX_MINIMUM = 30n;

export const MARKET_POLICY: Readonly<MarketPolicy> = {
  version: 'oneoff-2',
  feeBps: 400n,
  depositBps: 300n,
  lineMinimums: LINE_MINIMUMS,
  relatedHirerRuling: false,
  lengthsDays: [1, 3, 7, 14, 30],
  markets: {
    'us-us': upToTheLine('USDC', US_MINIMUM, true),
    'us-mx': upToTheLine('USDC', US_MINIMUM, true),
    'mx-us': upToTheLine('USDC', MX_MINIMUM, true),
    'mx-mx': upToTheLine('USDC', MX_MINIMUM, true),
    // With Brazil on either side: no deposit, so no ruling, whatever the limit.
    'us-br': upToTheLine('USDC', US_MINIMUM, false),
    'br-us': upToTheLine('USDC', US_MINIMUM, false),
    'br-br': upToTheLine('BRS', BigInt(MIN_PAY.BRS), false),
    'br-mx': upToTheLine('USDC', US_MINIMUM, false),
    'mx-br': upToTheLine('USDC', MX_MINIMUM, false),
  },
};

/**
 * Who pays, as the plane verified it: `cofferdam` for a job Cofferdam funds, `related` for a separate hirer that
 * Cofferdam controls or is controlled with, `external` for everyone else.
 */
export const HIRER_CLASSES = ['external', 'related', 'cofferdam'] as const;
export type HirerClass = (typeof HIRER_CLASSES)[number];

export interface OneOffJob {
  hirer: Readonly<Place>;
  work: Readonly<Place>;
  hirerClass: HirerClass;
  coin: Readonly<Coin>;
  /** In the coin's smallest unit. */
  pay: bigint;
  /** Whole days from the check-in until the worker can take the pay: one of the policy's `lengthsDays`. */
  lengthDays: number;
  /** Fee reductions already authorized for this job, in the same unit. */
  available?: Readonly<Reductions>;
}

export type TermsRefusal =
  | 'unknown_market'
  | 'unknown_hirer_class'
  | 'wrong_coin'
  | 'wrong_decimals'
  | 'unknown_length'
  | 'below_minimum'
  | 'above_largest';

export interface OneOffTerms {
  policyVersion: string;
  pair: CountryPair;
  coin: Coin;
  lengthDays: number;
  /** Both in the coin's smallest unit. */
  minimum: bigint;
  line: bigint;
  /** Whether a dispute of this job can end in a ruling. True exactly when it carries a deposit. */
  ruling: boolean;
  funding: Funding;
}

export type TermsResult = { ok: true; terms: OneOffTerms } | { ok: false; refusal: TermsRefusal };

const refuse = (refusal: TermsRefusal): TermsResult => ({ ok: false, refusal });

/**
 * The terms of one job under the policy, or why it has none. A policy with a rate over
 * the limits, or a pay that is negative or not a `bigint`, throws for every job, whatever its size or hirer.
 */
export function oneOffTerms(job: Readonly<OneOffJob>, policy: Readonly<MarketPolicy> = MARKET_POLICY): TermsResult {
  checkRates(policy.feeBps, policy.depositBps);
  amount(job.pay, 'pay');
  if (!isPlace(job.hirer) || !isPlace(job.work)) return refuse('unknown_market');
  if (!HIRER_CLASSES.includes(job.hirerClass)) return refuse('unknown_hirer_class');
  const pair = pairOf(job.hirer, job.work);
  const market = policy.markets[pair];
  if (job.coin?.symbol !== market.coin) return refuse('wrong_coin');
  if (!COIN_DECIMALS[market.coin].includes(job.coin.decimals)) return refuse('wrong_decimals');
  if (!policy.lengthsDays.includes(job.lengthDays)) return refuse('unknown_length');

  const unit = 10n ** BigInt(job.coin.decimals);
  const minimum = market.minimum * unit;
  const line = minimum * policy.lineMinimums;
  if (job.pay < minimum) return refuse('below_minimum');
  if (market.largest !== null && job.pay > market.largest * unit) return refuse('above_largest');

  const mayBeRuledOn = job.hirerClass === 'external' || (job.hirerClass === 'related' && policy.relatedHirerRuling);
  const carriesDeposit = mayBeRuledOn && market.deposit && job.pay > line;
  const funding = fundingOf({
    pay: job.pay,
    feeBps: job.hirerClass === 'cofferdam' ? 0n : policy.feeBps,
    depositBps: carriesDeposit ? policy.depositBps : 0n,
    available: job.available,
  });
  return {
    ok: true,
    terms: {
      policyVersion: policy.version,
      pair,
      coin: { symbol: market.coin, decimals: job.coin.decimals },
      lengthDays: job.lengthDays,
      minimum,
      line,
      ruling: funding.deposit > 0n,
      funding,
    },
  };
}
