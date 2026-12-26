// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The arithmetic of a one-off job's quote and of its end (workspace decisions 0149 and 0154). Pure: no market, no
 * store, no clock, no signature. Every amount is a whole number of the coin's smallest unit, as a `bigint`, and every
 * division rounds down.
 *
 * - The hirer funds the pay, the service fee's reserve less the reductions, and the deposit where there is one.
 * - The fee is taken on each actual worker credit, never on the pay as a whole. There is no minimum fee and the worker
 *   pays none.
 * - Two reductions, introductory first and converted matching credit second, each at most the fee still unpaid. They
 *   never touch the pay or the deposit, and never become cash.
 * - What is not credited, collected or given to the resolver goes back to the hirer.
 */

export const BPS = 10_000n;

/** The highest rates a quote may carry (decision 0149): 5% service, 5% deposit, 10% together. */
export const MAX_FEE_BPS = 500n;
export const MAX_DEPOSIT_BPS = 500n;
export const MAX_COMBINED_BPS = 1_000n;

/** A caller's mistake, never a person's: an amount or a rate that no quote can carry. */
export class QuoteMathError extends Error {
  override readonly name = 'QuoteMathError';
}

/** The value itself, or a throw unless it is a `bigint` of zero or more. */
export function amount(value: bigint, what: string): bigint {
  // The types say bigint; a number that slips through JSON would otherwise mix or round.
  if (typeof value !== 'bigint') throw new QuoteMathError(`${what} is not a bigint`);
  if (value < 0n) throw new QuoteMathError(`${what} is negative`);
  return value;
}

/** Throws unless both rates, and the two together, are inside the limits. */
export function checkRates(feeBps: bigint, depositBps: bigint): void {
  amount(feeBps, 'fee rate');
  amount(depositBps, 'deposit rate');
  if (feeBps + depositBps > MAX_COMBINED_BPS) throw new QuoteMathError('combined rate over the limit');
  if (feeBps > MAX_FEE_BPS) throw new QuoteMathError('fee rate over the limit');
  if (depositBps > MAX_DEPOSIT_BPS) throw new QuoteMathError('deposit rate over the limit');
}

/** `floor(value × bps / 10,000)`. */
export function shareOf(value: bigint, bps: bigint): bigint {
  return (amount(value, 'amount') * amount(bps, 'rate')) / BPS;
}

/** What is available of each reduction, already authorized and converted to the escrow's coin. */
export interface Reductions {
  introductory: bigint;
  matching: bigint;
}

export const NO_REDUCTIONS: Readonly<Reductions> = { introductory: 0n, matching: 0n };

/** One gross fee after the reductions: what each of them covers, and what is left to pay. */
export interface ReducedFee extends Reductions {
  net: bigint;
}

const least = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** Introductory first, matching second, each at most the fee still unpaid (decision 0154 A to E). */
export function reduceFee(gross: bigint, available: Readonly<Reductions>): ReducedFee {
  amount(gross, 'fee');
  const introductory = least(amount(available.introductory, 'introductory reduction'), gross);
  const matching = least(amount(available.matching, 'matching reduction'), gross - introductory);
  return { introductory, matching, net: gross - introductory - matching };
}

/** What a hirer funds, fixed for the life of the escrow. */
export interface Funding {
  pay: bigint;
  feeBps: bigint;
  /** The fee on the full pay before reductions. */
  grossFee: bigint;
  /** The most that each reduction may cover in this escrow. */
  reductions: Readonly<Reductions>;
  /** The part of the fee's reserve the hirer funds: `grossFee` less both reductions. */
  feeReserve: bigint;
  deposit: bigint;
  total: bigint;
}

export interface FundingInput {
  pay: bigint;
  feeBps: bigint;
  /** 0 where the job carries no deposit. */
  depositBps: bigint;
  available?: Readonly<Reductions>;
}

export function fundingOf({ pay, feeBps, depositBps, available = NO_REDUCTIONS }: FundingInput): Funding {
  if (amount(pay, 'pay') === 0n) throw new QuoteMathError('pay is zero');
  checkRates(feeBps, depositBps);
  const grossFee = shareOf(pay, feeBps);
  const { introductory, matching, net } = reduceFee(grossFee, available);
  const deposit = shareOf(pay, depositBps);
  return { pay, feeBps, grossFee, reductions: { introductory, matching }, feeReserve: net, deposit, total: pay + net + deposit };
}

/** Where every unit of a funded escrow went. `credited + feeCollected + toResolver + returned` is the funded total. */
export interface Settlement {
  credited: bigint;
  feeCollected: bigint;
  toResolver: bigint;
  /** Unused pay, unused fee reserve with its rounding dust, and the deposit unless a ruling was executed. */
  returned: bigint;
  used: Reductions;
  /** For the plane to restore, each under its own expiry (decision 0154 J). */
  unused: Reductions;
}

/**
 * Throws unless the record adds up as `fundingOf` made it, so that no end can pay out more than was funded. The rates'
 * limits are not checked here: they hold where the money goes in, and an escrow funded before a limit was lowered must
 * still be able to end.
 */
function checkFunding({ pay, feeBps, grossFee, reductions, feeReserve, deposit, total }: Readonly<Funding>): void {
  if (amount(pay, 'pay') === 0n) throw new QuoteMathError('pay is zero');
  amount(deposit, 'deposit');
  if (typeof reductions !== 'object' || reductions === null) throw new QuoteMathError('the funding has no reductions');
  const fee = reduceFee(shareOf(pay, feeBps), reductions);
  const adds =
    grossFee === shareOf(pay, feeBps) &&
    reductions.introductory === fee.introductory &&
    reductions.matching === fee.matching &&
    feeReserve === fee.net &&
    total === pay + feeReserve + deposit;
  if (!adds) throw new QuoteMathError('the funding does not add up');
}

/**
 * The end of one escrow: the worker's credits in their authoritative order, and whether a ruling was executed. Only an
 * executed ruling spends the deposit; a filing, an agreement and a timeout do not (decision 0149).
 */
export function settle(funding: Readonly<Funding>, credits: readonly bigint[], rulingExecuted: boolean): Settlement {
  checkFunding(funding);
  if (rulingExecuted && funding.deposit === 0n) throw new QuoteMathError('a ruling on an escrow without a deposit');
  let credited = 0n;
  let feeCollected = 0n;
  const used: Reductions = { introductory: 0n, matching: 0n };
  for (const credit of credits) {
    credited += amount(credit, 'credit');
    if (credited > funding.pay) throw new QuoteMathError('credits over the pay');
    const fee = reduceFee(shareOf(credit, funding.feeBps), {
      introductory: funding.reductions.introductory - used.introductory,
      matching: funding.reductions.matching - used.matching,
    });
    used.introductory += fee.introductory;
    used.matching += fee.matching;
    feeCollected += fee.net;
  }
  const toResolver = rulingExecuted ? funding.deposit : 0n;
  return {
    credited,
    feeCollected,
    toResolver,
    returned: funding.total - credited - feeCollected - toResolver,
    used,
    unused: {
      introductory: funding.reductions.introductory - used.introductory,
      matching: funding.reductions.matching - used.matching,
    },
  };
}
