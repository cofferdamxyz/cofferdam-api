// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The market rules, the fee arithmetic and the closed routes (workspace decisions 0142 rule 1, 0149, 0154, 0163 and 0190).
 * Every expected amount is written out by hand from the decision named beside it, in the coin's smallest unit.
 */

import { describe, expect, it } from 'vitest';

import {
  HIRER_CLASSES,
  MARKET_POLICY,
  oneOffTerms,
  type Coin,
  type CountryPair,
  type MarketPolicy,
  type OneOffJob,
  type OneOffTerms,
  type Place,
} from '../src/services/escrows/marketPolicy.js';
import { checkRates, fundingOf, QuoteMathError, reduceFee, settle, shareOf, type Reductions } from '../src/services/escrows/quoteMath.js';
import {
  decideRoute,
  EVIDENCE,
  SERVICES,
  type EvidenceItem,
  type RouteApproval,
  type RouteRequest,
  type Service,
} from '../src/services/escrows/serviceRoutes.js';

const USDC: Coin = { symbol: 'USDC', decimals: 6 };
const BRS: Coin = { symbol: 'BRS', decimals: 6 };
const TEST_BRS: Coin = { symbol: 'BRS', decimals: 18 };
const US: Place = { country: 'us' };
const BR: Place = { country: 'br' };
const MX: Place = { country: 'mx' };

const job = (over: Partial<OneOffJob>): OneOffJob => ({ hirer: US, work: US, hirerClass: 'external', coin: USDC, pay: 300_000_000n, lengthDays: 7, ...over });

function termsOf(over: Partial<OneOffJob>, policy?: MarketPolicy): OneOffTerms {
  const result = oneOffTerms(job(over), policy);
  if (!result.ok) throw new Error(result.refusal);
  return result.terms;
}
const refusalOf = (over: Partial<OneOffJob>, policy?: MarketPolicy) => {
  const result = oneOffTerms(job(over), policy);
  return result.ok ? null : result.refusal;
};

/**
 * A made-up policy: every pair with a deposit and a far higher limit. The arithmetic above the line runs against it,
 * since the policy of the plane takes no job there.
 */
const LARGER: MarketPolicy = {
  version: 'made-up-1',
  feeBps: 400n,
  depositBps: 300n,
  lineMinimums: 6n,
  relatedHirerRuling: false,
  lengthsDays: [1, 3, 7, 14, 30],
  markets: {
    'us-us': { coin: 'USDC', minimum: 50n, deposit: true, largest: 5_000n },
    'us-br': { coin: 'USDC', minimum: 50n, deposit: true, largest: 5_000n },
    'us-mx': { coin: 'USDC', minimum: 50n, deposit: true, largest: 5_000n },
    'br-us': { coin: 'USDC', minimum: 50n, deposit: true, largest: 5_000n },
    'br-br': { coin: 'BRS', minimum: 100n, deposit: true, largest: 5_000n },
    'br-mx': { coin: 'USDC', minimum: 50n, deposit: true, largest: 5_000n },
    'mx-us': { coin: 'USDC', minimum: 30n, deposit: true, largest: 5_000n },
    'mx-br': { coin: 'USDC', minimum: 30n, deposit: true, largest: 5_000n },
    'mx-mx': { coin: 'USDC', minimum: 30n, deposit: true, largest: 5_000n },
  },
};

/** A policy with one pair's rules changed. */
const withMarket = (policy: MarketPolicy, pair: CountryPair, change: Partial<MarketPolicy['markets'][CountryPair]>): MarketPolicy => ({
  ...policy,
  markets: { ...policy.markets, [pair]: { ...policy.markets[pair], ...change } },
});

describe('the market table', () => {
  // Decision 0163's table: token, minimum and "deposit strictly above", one row for each pair. Last, 3% of one unit more.
  const rows: [Place, Place, Coin, bigint, bigint, bigint][] = [
    [US, US, USDC, 50_000_000n, 300_000_000n, 9_000_000n],
    [US, BR, USDC, 50_000_000n, 300_000_000n, 9_000_000n],
    [US, MX, USDC, 50_000_000n, 300_000_000n, 9_000_000n],
    [BR, US, USDC, 50_000_000n, 300_000_000n, 9_000_000n],
    [BR, BR, BRS, 100_000_000n, 600_000_000n, 18_000_000n],
    [BR, BR, TEST_BRS, 100_000_000_000_000_000_000n, 600_000_000_000_000_000_000n, 18_000_000_000_000_000_000n],
    [BR, MX, USDC, 50_000_000n, 300_000_000n, 9_000_000n],
    [MX, US, USDC, 30_000_000n, 180_000_000n, 5_400_000n],
    [MX, BR, USDC, 30_000_000n, 180_000_000n, 5_400_000n],
    [MX, MX, USDC, 30_000_000n, 180_000_000n, 5_400_000n],
  ];

  it.each(rows)('%o to %o in %o: its minimum and its line, one unit either side, and nothing above the line', (hirer, work, coin, minimum, line) => {
    const at = (pay: bigint) => oneOffTerms(job({ hirer, work, coin, pay }));
    expect(at(minimum - 1n)).toEqual({ ok: false, refusal: 'below_minimum' });
    expect(at(minimum)).toMatchObject({ ok: true, terms: { minimum, line, ruling: false, funding: { deposit: 0n } } });
    expect(at(minimum + 1n)).toMatchObject({ ok: true, terms: { ruling: false, funding: { deposit: 0n } } });
    expect(at(line - 1n)).toMatchObject({ ok: true, terms: { ruling: false, funding: { deposit: 0n } } });
    expect(at(line)).toMatchObject({ ok: true, terms: { ruling: false, funding: { deposit: 0n } } });
    expect(at(line + 1n)).toEqual({ ok: false, refusal: 'above_largest' });
  });

  it('gives a job of 300 USDC in the US the version of the rules, a fee of 12 and a total of 312', () => {
    expect(termsOf({ hirer: US, work: US, coin: USDC, pay: 300_000_000n })).toMatchObject({
      policyVersion: 'oneoff-2',
      funding: { grossFee: 12_000_000n, feeReserve: 12_000_000n, total: 312_000_000n },
    });
  });

  it('gives a job of 50 USDC that Cofferdam funds no fee, no deposit and no ruling', () => {
    expect(termsOf({ hirerClass: 'cofferdam', pay: 50_000_000n })).toMatchObject({
      ruling: false,
      funding: { feeBps: 0n, grossFee: 0n, feeReserve: 0n, deposit: 0n, total: 50_000_000n },
    });
  });

  it.each(rows)('%o to %o in %o, under the made-up higher limit: a deposit from one unit above the line', (hirer, work, coin, minimum, line, deposit) => {
    const at = (pay: bigint) => oneOffTerms(job({ hirer, work, coin, pay }), LARGER);
    expect(at(minimum - 1n)).toEqual({ ok: false, refusal: 'below_minimum' });
    expect(at(minimum)).toMatchObject({ ok: true, terms: { minimum, line, ruling: false, funding: { deposit: 0n } } });
    expect(at(minimum + 1n)).toMatchObject({ ok: true, terms: { ruling: false, funding: { deposit: 0n } } });
    expect(at(line - 1n)).toMatchObject({ ok: true, terms: { ruling: false, funding: { deposit: 0n } } });
    expect(at(line)).toMatchObject({ ok: true, terms: { ruling: false, funding: { deposit: 0n } } });
    expect(at(line + 1n)).toMatchObject({ ok: true, terms: { ruling: true, funding: { deposit } } });
  });

  it('charges the standard fee of decision 0149 on a job at the minimum', () => {
    expect(termsOf({ pay: 50_000_000n }).funding.grossFee).toBe(2_000_000n); // 2 USDC
    expect(termsOf({ hirer: MX, work: MX, pay: 30_000_000n }).funding.grossFee).toBe(1_200_000n); // 1.20 USDC
    expect(termsOf({ hirer: BR, work: BR, coin: BRS, pay: 100_000_000n }).funding.grossFee).toBe(4_000_000n); // 4 BRS
    expect(termsOf({ hirer: BR, work: BR, coin: TEST_BRS, pay: 100_000_000_000_000_000_000n }).funding.grossFee).toBe(4_000_000_000_000_000_000n);
  });

  it('takes the market from both countries, never from the hirer alone (decision 0163)', () => {
    expect(refusalOf({ hirer: BR, work: BR, coin: USDC })).toBe('wrong_coin');
    expect(refusalOf({ hirer: BR, work: US, coin: BRS })).toBe('wrong_coin');
    expect(refusalOf({ hirer: US, work: BR, coin: BRS })).toBe('wrong_coin');
    expect(refusalOf({ hirer: MX, work: BR, coin: BRS })).toBe('wrong_coin');
  });

  it('refuses decimals the coin does not have, and a missing coin', () => {
    for (const coin of [undefined, null]) expect(refusalOf({ coin: coin as unknown as Coin })).toBe('wrong_coin');
    for (const decimals of [0, 5, 7, 18]) expect(refusalOf({ coin: { symbol: 'USDC', decimals } })).toBe('wrong_decimals');
    for (const decimals of [5, 7, 17, 19]) {
      expect(refusalOf({ hirer: BR, work: BR, coin: { symbol: 'BRS', decimals }, pay: 100_000_000n })).toBe('wrong_decimals');
    }
  });

  it('takes a US state, and refuses an unknown place, state or class', () => {
    expect(termsOf({ hirer: { country: 'us', state: 'tx' }, work: { country: 'us', state: 'ny' } }).pair).toBe('us-us');
    const bad = (value: unknown) => value as Place;
    for (const place of [{ country: 'ca' }, { country: 'US' }, { country: 'constructor' }, { country: 'us', state: 'zz' }, { country: 'us', state: 'TX' }, { country: 'br', state: 'sp' }]) {
      expect(refusalOf({ hirer: bad(place) })).toBe('unknown_market');
      expect(refusalOf({ work: bad(place) })).toBe('unknown_market');
    }
    // The 50 states and DC, not the territories.
    expect(refusalOf({ hirer: { country: 'us', state: 'dc' }, work: { country: 'us', state: 'dc' } })).toBeNull();
    for (const state of ['pr', 'vi', 'gu', 'as', 'mp']) {
      expect(refusalOf({ hirer: { country: 'us', state } }), state).toBe('unknown_market');
      expect(refusalOf({ work: { country: 'us', state } }), state).toBe('unknown_market');
    }
    expect(refusalOf({ hirer: bad(null) })).toBe('unknown_market');
    expect(refusalOf({ work: bad(null) })).toBe('unknown_market');
    expect(refusalOf({ hirerClass: 'partner' as OneOffJob['hirerClass'] })).toBe('unknown_hirer_class');
  });
});

describe('the examples of decision 0149, under the made-up higher limit', () => {
  it('300 USDC in the US totals 312, with no deposit', () => {
    expect(termsOf({ pay: 300_000_000n }, LARGER)).toMatchObject({
      ruling: false,
      funding: { grossFee: 12_000_000n, feeReserve: 12_000_000n, deposit: 0n, total: 312_000_000n },
    });
  });

  it('one unit above 300 adds the deposit, rounded down', () => {
    // 300.000001: the fee is 12.00000004 and the deposit 9.00000003, both rounded down.
    expect(termsOf({ pay: 300_000_001n }, LARGER)).toMatchObject({
      ruling: true,
      funding: { feeReserve: 12_000_000n, deposit: 9_000_000n, total: 321_000_001n },
    });
  });

  it('500 totals 535: 20 of reserve and 15 of deposit', () => {
    expect(termsOf({ pay: 500_000_000n }, LARGER)).toMatchObject({
      policyVersion: 'made-up-1',
      ruling: true,
      funding: { pay: 500_000_000n, feeReserve: 20_000_000n, deposit: 15_000_000n, total: 535_000_000n },
    });
  });

  const { funding } = termsOf({ pay: 500_000_000n }, LARGER);

  it('full completion returns 15', () => {
    expect(settle(funding, [500_000_000n], false)).toMatchObject({ credited: 500_000_000n, feeCollected: 20_000_000n, toResolver: 0n, returned: 15_000_000n });
  });

  it('an agreed 75% split credits 375, collects 15 and returns 145', () => {
    expect(settle(funding, [375_000_000n], false)).toMatchObject({ credited: 375_000_000n, feeCollected: 15_000_000n, toResolver: 0n, returned: 145_000_000n });
  });

  it('a ruling for the same share gives the resolver 15 and returns 130', () => {
    expect(settle(funding, [375_000_000n], true)).toMatchObject({ credited: 375_000_000n, feeCollected: 15_000_000n, toResolver: 15_000_000n, returned: 130_000_000n });
  });

  it('a job that credits nothing collects nothing', () => {
    expect(settle(funding, [], false)).toMatchObject({ credited: 0n, feeCollected: 0n, toResolver: 0n, returned: 535_000_000n });
    expect(settle(funding, [0n], true)).toMatchObject({ credited: 0n, feeCollected: 0n, toResolver: 15_000_000n, returned: 520_000_000n });
  });
});

describe('who hires', () => {
  it('a job that Cofferdam funds has no fee, no deposit and no ruling, at any pay', () => {
    for (const pay of [50_000_000n, 300_000_001n, 500_000_000n]) {
      expect(termsOf({ hirerClass: 'cofferdam', pay }, LARGER)).toMatchObject({
        ruling: false,
        funding: { feeBps: 0n, grossFee: 0n, feeReserve: 0n, deposit: 0n, total: pay },
      });
    }
    const { funding } = termsOf({ hirerClass: 'cofferdam', pay: 500_000_000n }, LARGER);
    expect(settle(funding, [375_000_000n], false)).toMatchObject({ credited: 375_000_000n, feeCollected: 0n, returned: 125_000_000n });
    expect(() => settle(funding, [375_000_000n], true)).toThrow('a ruling on an escrow without a deposit');
    expect(refusalOf({ hirerClass: 'cofferdam', pay: 49_999_999n })).toBe('below_minimum');
  });

  it('uses no reduction where there is no fee', () => {
    const available = { introductory: 15_000_000n, matching: 10_000_000n };
    expect(termsOf({ hirerClass: 'cofferdam', pay: 500_000_000n, available }, LARGER).funding).toMatchObject({ reductions: { introductory: 0n, matching: 0n }, total: 500_000_000n });
  });

  it('a related hirer pays the fee, with no deposit and no ruling, until the setting changes', () => {
    expect(termsOf({ hirerClass: 'related', pay: 500_000_000n }, LARGER)).toMatchObject({ ruling: false, funding: { feeReserve: 20_000_000n, deposit: 0n, total: 520_000_000n } });
    const changed = { ...LARGER, relatedHirerRuling: true };
    expect(termsOf({ hirerClass: 'related', pay: 500_000_000n }, changed)).toMatchObject({ ruling: true, funding: { deposit: 15_000_000n, total: 535_000_000n } });
    expect(termsOf({ hirerClass: 'cofferdam', pay: 500_000_000n }, changed)).toMatchObject({ ruling: false, funding: { deposit: 0n, total: 500_000_000n } });
  });
});

describe("a pair's settings", () => {
  it('are pinned to the version: change a rule here only together with the version', () => {
    // Approvals name the version (decision 0163), so a rule that changes under an old version would keep them open.
    expect(MARKET_POLICY).toEqual({
      version: 'oneoff-2',
      feeBps: 400n,
      depositBps: 300n,
      lineMinimums: 6n,
      relatedHirerRuling: false,
      lengthsDays: [1, 3, 7, 14, 30],
      markets: {
        'us-us': { coin: 'USDC', minimum: 50n, deposit: true, largest: 300n },
        'us-br': { coin: 'USDC', minimum: 50n, deposit: false, largest: 300n },
        'us-mx': { coin: 'USDC', minimum: 50n, deposit: true, largest: 300n },
        'br-us': { coin: 'USDC', minimum: 50n, deposit: false, largest: 300n },
        'br-br': { coin: 'BRS', minimum: 100n, deposit: false, largest: 600n },
        'br-mx': { coin: 'USDC', minimum: 50n, deposit: false, largest: 300n },
        'mx-us': { coin: 'USDC', minimum: 30n, deposit: true, largest: 180n },
        'mx-br': { coin: 'USDC', minimum: 30n, deposit: false, largest: 180n },
        'mx-mx': { coin: 'USDC', minimum: 30n, deposit: true, largest: 180n },
      },
    });
  });

  it('promise no ruling where the deposit rate is zero', () => {
    expect(termsOf({ pay: 500_000_000n }, { ...LARGER, depositBps: 0n })).toMatchObject({ ruling: false, funding: { deposit: 0n, total: 520_000_000n } });
  });

  it('give no job with Brazil on either side a deposit or a ruling, also with a higher limit', () => {
    const cases: [CountryPair, Place, Place, Coin][] = [
      ['us-br', US, BR, USDC],
      ['br-us', BR, US, USDC],
      ['br-br', BR, BR, BRS],
      ['br-br', BR, BR, TEST_BRS],
      ['br-mx', BR, MX, USDC],
      ['mx-br', MX, BR, USDC],
    ];
    for (const [pair, hirer, work, coin] of cases) {
      // 700 whole coins: above the line of every pair.
      const pay = coin === TEST_BRS ? 700_000_000_000_000_000_000n : 700_000_000n;
      const higher = { ...withMarket(MARKET_POLICY, pair, { largest: 5_000n }), relatedHirerRuling: true };
      for (const hirerClass of HIRER_CLASSES) {
        expect(refusalOf({ hirer, work, coin, pay, hirerClass }), `${pair} ${hirerClass}`).toBe('above_largest');
        expect(termsOf({ hirer, work, coin, pay, hirerClass }, higher), `${pair} ${hirerClass}`).toMatchObject({ ruling: false, funding: { deposit: 0n } });
      }
    }
  });

  it('give the other pairs their deposit back with a higher limit', () => {
    const cases: [CountryPair, Place, Place][] = [['us-us', US, US], ['us-mx', US, MX], ['mx-us', MX, US], ['mx-mx', MX, MX]];
    for (const [pair, hirer, work] of cases) {
      const higher = withMarket(MARKET_POLICY, pair, { largest: 5_000n });
      expect(termsOf({ hirer, work, pay: 700_000_000n }, higher), pair).toMatchObject({ ruling: true, funding: { deposit: 21_000_000n } });
    }
  });

  it('refuse a job above the line whoever hires', () => {
    for (const hirerClass of HIRER_CLASSES) {
      expect(refusalOf({ hirerClass, pay: 300_000_000n }), hirerClass).toBeNull();
      expect(refusalOf({ hirerClass, pay: 300_000_001n }), hirerClass).toBe('above_largest');
    }
  });

  it('take a job of any size where a policy has no largest amount', () => {
    const open = withMarket(LARGER, 'us-us', { largest: null });
    expect(termsOf({ pay: 1_000_000_000_000_000n }, open).funding.deposit).toBe(30_000_000_000_000n);
  });

  it('with the deposit off, a job above the line has no deposit and no ruling, and other pairs keep theirs', () => {
    const off = withMarket(LARGER, 'us-us', { deposit: false });
    expect(termsOf({ pay: 500_000_000n }, off)).toMatchObject({ ruling: false, funding: { feeReserve: 20_000_000n, deposit: 0n, total: 520_000_000n } });
    expect(termsOf({ work: BR, pay: 500_000_000n }, off)).toMatchObject({ ruling: true, funding: { deposit: 15_000_000n } });
  });

  it('a largest amount holds to the unit, in whole coins of either decimals', () => {
    const capped = withMarket(LARGER, 'us-us', { largest: 2_000n });
    expect(refusalOf({ pay: 1_999_999_999n }, capped)).toBeNull();
    expect(refusalOf({ pay: 2_000_000_000n }, capped)).toBeNull();
    expect(refusalOf({ pay: 2_000_000_001n }, capped)).toBe('above_largest');
    expect(refusalOf({ work: BR, pay: 2_000_000_001n }, capped)).toBeNull();
    const cappedBr = withMarket(LARGER, 'br-br', { largest: 2_000n });
    const test = { hirer: BR, work: BR, coin: TEST_BRS };
    expect(refusalOf({ ...test, pay: 1_999_999_999_999_999_999_999n }, cappedBr)).toBeNull();
    expect(refusalOf({ ...test, pay: 2_000_000_000_000_000_000_000n }, cappedBr)).toBeNull();
    expect(refusalOf({ ...test, pay: 2_000_000_000_000_000_000_001n }, cappedBr)).toBe('above_largest');
  });
});

describe('the length of a job (decision 0190)', () => {
  it('is 1, 3, 7, 14 or 30 days, and the terms repeat it', () => {
    for (const lengthDays of [1, 3, 7, 14, 30]) expect(termsOf({ lengthDays }).lengthDays, `${lengthDays}`).toBe(lengthDays);
  });

  it('is refused for every other number, and for what is not a number', () => {
    for (const lengthDays of [0, 2, 4, 6, 8, 13, 15, 29, 31, -1, 1.5, NaN, Infinity]) {
      expect(refusalOf({ lengthDays }), `${lengthDays}`).toBe('unknown_length');
    }
    for (const value of [undefined, null, '7', 7n, [7]]) {
      expect(refusalOf({ lengthDays: value as unknown as number }), typeof value).toBe('unknown_length');
    }
  });

  it('holds in every pair and for every hirer, and follows the policy handed in', () => {
    const sides: [Place, Place, Coin][] = [[US, US, USDC], [US, BR, USDC], [US, MX, USDC], [BR, US, USDC], [BR, BR, BRS], [BR, MX, USDC], [MX, US, USDC], [MX, BR, USDC], [MX, MX, USDC]];
    for (const [hirer, work, coin] of sides) {
      for (const hirerClass of HIRER_CLASSES) {
        const own = { hirer, work, coin, hirerClass, pay: 150_000_000n };
        expect(refusalOf({ ...own, lengthDays: 30 })).toBeNull();
        expect(refusalOf({ ...own, lengthDays: 2 })).toBe('unknown_length');
      }
    }
    const two = { ...MARKET_POLICY, lengthsDays: [2] };
    expect(refusalOf({ lengthDays: 2 }, two)).toBeNull();
    expect(refusalOf({ lengthDays: 7 }, two)).toBe('unknown_length');
  });
});

describe('the rates and their limits (decision 0149)', () => {
  it('takes 5%, 5% and 10% together, and nothing one point past', () => {
    expect(() => checkRates(499n, 499n)).not.toThrow();
    expect(() => checkRates(500n, 500n)).not.toThrow();
    expect(() => checkRates(501n, 0n)).toThrow('fee rate over the limit');
    expect(() => checkRates(0n, 501n)).toThrow('deposit rate over the limit');
    expect(() => checkRates(501n, 500n)).toThrow('combined rate over the limit');
    expect(() => checkRates(500n, 501n)).toThrow('combined rate over the limit');
    expect(() => checkRates(-1n, 0n)).toThrow('fee rate is negative');
    expect(() => checkRates(0n, -1n)).toThrow('deposit rate is negative');
  });

  it('holds a policy to them', () => {
    expect(() => oneOffTerms(job({}), { ...MARKET_POLICY, feeBps: 501n })).toThrow(QuoteMathError);
    expect(() => oneOffTerms(job({}), { ...MARKET_POLICY, depositBps: 501n })).toThrow(QuoteMathError);
    // Also on a job that would not use the rate: no deposit at 300, no fee where Cofferdam pays.
    expect(() => oneOffTerms(job({ pay: 300_000_000n }), { ...MARKET_POLICY, depositBps: 501n })).toThrow('deposit rate over the limit');
    expect(() => oneOffTerms(job({ hirerClass: 'cofferdam' }), { ...MARKET_POLICY, feeBps: 501n })).toThrow('fee rate over the limit');
  });

  it('rounds down, with no minimum fee', () => {
    expect(shareOf(24n, 400n)).toBe(0n); // 0.96
    expect(shareOf(25n, 400n)).toBe(1n); // 1.00
    expect(shareOf(49n, 400n)).toBe(1n); // 1.96
    expect(shareOf(50n, 400n)).toBe(2n); // 2.00
    expect(shareOf(33n, 300n)).toBe(0n); // 0.99
    expect(shareOf(34n, 300n)).toBe(1n); // 1.02
  });

  it('stays exact above what a floating-point number holds', () => {
    // 1,000,000.000000000000000025 of the 18-decimal coin: 4% is 40,000.000000000000000001.
    expect(shareOf(1_000_000_000_000_000_000_000_025n, 400n)).toBe(40_000_000_000_000_000_000_001n);
  });

  it('refuses amounts that are not whole, positive bigints', () => {
    expect(() => fundingOf({ pay: 0n, feeBps: 400n, depositBps: 0n })).toThrow('pay is zero');
    expect(() => fundingOf({ pay: -1n, feeBps: 400n, depositBps: 0n })).toThrow('pay is negative');
    expect(() => fundingOf({ pay: 500 as unknown as bigint, feeBps: 400n, depositBps: 0n })).toThrow('pay is not a bigint');
    expect(() => oneOffTerms(job({ pay: 5 as unknown as bigint }))).toThrow('pay is not a bigint');
    expect(() => oneOffTerms(job({ pay: -1n }))).toThrow('pay is negative');
    expect(() => reduceFee(10n, null as unknown as Reductions)).toThrow(QuoteMathError);
    expect(() => reduceFee(10n, { introductory: -1n, matching: 0n })).toThrow('introductory reduction is negative');
    expect(() => reduceFee(10n, { introductory: 0n, matching: -1n })).toThrow('matching reduction is negative');
  });
});

describe('the fee reductions (decision 0154)', () => {
  const thousand = (introductory: bigint, matching: bigint) => termsOf({ pay: 1_000_000_000n, available: { introductory, matching } }, LARGER).funding;

  it('1,000 with 15 and 10 off funds 1,045, and a full credit collects 15', () => {
    const funding = thousand(15_000_000n, 10_000_000n);
    expect(funding).toEqual({
      pay: 1_000_000_000n,
      feeBps: 400n,
      grossFee: 40_000_000n,
      reductions: { introductory: 15_000_000n, matching: 10_000_000n },
      feeReserve: 15_000_000n,
      deposit: 30_000_000n,
      total: 1_045_000_000n,
    });
    expect(settle(funding, [1_000_000_000n], false)).toEqual({
      credited: 1_000_000_000n,
      feeCollected: 15_000_000n,
      toResolver: 0n,
      returned: 30_000_000n,
      used: { introductory: 15_000_000n, matching: 10_000_000n },
      unused: { introductory: 0n, matching: 0n },
    });
  });

  it('a credit of 250 uses 10 introductory alone, returns the whole reserve and restores 5 and 10', () => {
    expect(settle(thousand(15_000_000n, 10_000_000n), [250_000_000n], false)).toEqual({
      credited: 250_000_000n,
      feeCollected: 0n,
      toResolver: 0n,
      returned: 795_000_000n, // 750 of pay, 15 of reserve, 30 of deposit
      used: { introductory: 10_000_000n, matching: 0n },
      unused: { introductory: 5_000_000n, matching: 10_000_000n },
    });
  });

  it('spends introductory before matching across credits, then collects', () => {
    // Three credits of 250: 10 gross each. 10 introductory; 5 introductory and 5 matching; 5 matching and 5 paid.
    expect(settle(thousand(15_000_000n, 10_000_000n), [250_000_000n, 250_000_000n, 250_000_000n], false)).toMatchObject({
      credited: 750_000_000n,
      feeCollected: 5_000_000n,
      returned: 290_000_000n, // 250 of pay, 10 of reserve, 30 of deposit
      used: { introductory: 15_000_000n, matching: 10_000_000n },
    });
  });

  it('never goes past the unpaid fee, to the unit', () => {
    expect(reduceFee(40n, { introductory: 39n, matching: 0n })).toEqual({ introductory: 39n, matching: 0n, net: 1n });
    expect(reduceFee(40n, { introductory: 40n, matching: 1n })).toEqual({ introductory: 40n, matching: 0n, net: 0n });
    expect(reduceFee(40n, { introductory: 41n, matching: 5n })).toEqual({ introductory: 40n, matching: 0n, net: 0n });
    expect(reduceFee(40n, { introductory: 30n, matching: 10n })).toEqual({ introductory: 30n, matching: 10n, net: 0n });
    expect(reduceFee(40n, { introductory: 30n, matching: 11n })).toEqual({ introductory: 30n, matching: 10n, net: 0n });
  });

  it('leaves the pay and the deposit alone when it covers the whole fee', () => {
    expect(thousand(100_000_000n, 100_000_000n)).toMatchObject({
      feeBps: 400n,
      reductions: { introductory: 40_000_000n, matching: 0n },
      feeReserve: 0n,
      deposit: 30_000_000n,
      total: 1_030_000_000n,
    });
  });
});

describe('the end of an escrow', () => {
  const { funding } = termsOf({ pay: 500_000_000n }, LARGER);

  it('takes credits up to the pay and not one unit more', () => {
    expect(settle(funding, [499_999_999n, 1n], false).credited).toBe(500_000_000n);
    expect(() => settle(funding, [500_000_001n], false)).toThrow('credits over the pay');
    expect(() => settle(funding, [499_999_999n, 2n], false)).toThrow('credits over the pay');
    expect(() => settle(funding, [-1n], false)).toThrow('credit is negative');
  });

  it('refuses a funding record that does not add up, with or without credits', () => {
    // 500 USDC with 5 and 3 off: 20 gross, 12 of reserve, 15 of deposit, 527 in all.
    const good = {
      pay: 500_000_000n,
      feeBps: 400n,
      grossFee: 20_000_000n,
      reductions: { introductory: 5_000_000n, matching: 3_000_000n },
      feeReserve: 12_000_000n,
      deposit: 15_000_000n,
      total: 527_000_000n,
    };
    expect(settle(good, [], false).returned).toBe(527_000_000n);
    const broken: [Partial<typeof good>, string][] = [
      [{ pay: 0n, grossFee: 0n, reductions: { introductory: 0n, matching: 0n }, feeReserve: 0n, total: 15_000_000n }, 'pay is zero'],
      [{ pay: -1n }, 'pay is negative'],
      [{ feeBps: -1n }, 'rate is negative'],
      [{ deposit: -1n, total: 511_999_999n }, 'deposit is negative'],
      [{ reductions: { introductory: -1n, matching: 3_000_000n } }, 'introductory reduction is negative'],
      [{ reductions: { introductory: 5_000_000n, matching: -1n } }, 'matching reduction is negative'],
      [{ reductions: undefined }, 'the reductions are missing'],
      [{ reductions: null as unknown as undefined }, 'the reductions are missing'],
      [{ grossFee: 20_000_001n }, 'the funding does not add up'],
      [{ grossFee: 19_999_999n }, 'the funding does not add up'],
      // More introductory than the fee, then more matching than what is left of it, with no reserve.
      [{ reductions: { introductory: 20_000_001n, matching: 0n }, feeReserve: 0n, total: 515_000_000n }, 'the funding does not add up'],
      [{ reductions: { introductory: 5_000_000n, matching: 15_000_001n }, feeReserve: 0n, total: 515_000_000n }, 'the funding does not add up'],
      [{ feeReserve: 11_999_999n, total: 526_999_999n }, 'the funding does not add up'],
      [{ feeReserve: 12_000_001n, total: 527_000_001n }, 'the funding does not add up'],
      [{ total: 526_999_999n }, 'the funding does not add up'],
      [{ total: 527_000_001n }, 'the funding does not add up'],
    ];
    for (const [change, message] of broken) {
      for (const credits of [[], [500_000_000n]]) expect(() => settle({ ...good, ...change } as typeof good, credits, false), message).toThrow(message);
    }
  });

  it('ends an escrow funded at a rate above a limit of today', () => {
    // 100 at 6%: 6 of reserve. Half credited owes 3 and returns 50 of pay and 3 of reserve.
    const old = { pay: 100n, feeBps: 600n, grossFee: 6n, reductions: { introductory: 0n, matching: 0n }, feeReserve: 6n, deposit: 0n, total: 106n };
    expect(settle(old, [50n], false)).toMatchObject({ credited: 50n, feeCollected: 3n, returned: 53n });
  });

  it('charges each credit on its own and returns the dust', () => {
    // 100 units at 4% reserve 4. Four credits of 25 owe 1 each; 24 and 76 owe 0 and 3.
    const small = fundingOf({ pay: 100n, feeBps: 400n, depositBps: 0n });
    expect(small.total).toBe(104n);
    expect(settle(small, [25n, 25n, 25n, 25n], false)).toMatchObject({ feeCollected: 4n, returned: 0n });
    expect(settle(small, [24n, 76n], false)).toMatchObject({ feeCollected: 3n, returned: 1n });
  });

  it('accounts for every unit and returns nothing negative, whatever the split', () => {
    for (let pay = 1n; pay <= 120n; pay += 7n) {
      for (const [introductory, matching] of [[0n, 0n], [1n, 1n], [2n, 0n], [0n, 9n]] as const) {
        const f = fundingOf({ pay, feeBps: 500n, depositBps: 500n, available: { introductory, matching } });
        for (let first = 0n; first <= pay; first++) {
          for (const credits of [[first], [first, pay - first]]) {
            for (const ruled of f.deposit > 0n ? [false, true] : [false]) {
              const s = settle(f, credits, ruled);
              expect(s.credited + s.feeCollected + s.toResolver + s.returned).toBe(f.total);
              expect(s.returned >= 0n && s.feeCollected <= f.feeReserve).toBe(true);
              expect(s.used.introductory + s.unused.introductory).toBe(f.reductions.introductory);
              expect(s.used.matching + s.unused.matching).toBe(f.reductions.matching);
            }
          }
        }
      }
    }
  });
});

describe('the 27 routes', () => {
  const NOW = 1_800_000_000_000;
  const TX: Place = { country: 'us', state: 'tx' };
  const NY: Place = { country: 'us', state: 'ny' };

  // The nine pairs: the hirer, the place of work and the coin.
  const PAIRS: [CountryPair, Place, Place, 'USDC' | 'BRS'][] = [
    ['us-us', TX, NY, 'USDC'],
    ['us-br', TX, BR, 'USDC'],
    ['us-mx', TX, MX, 'USDC'],
    ['br-us', BR, NY, 'USDC'],
    ['br-br', BR, BR, 'BRS'],
    ['br-mx', BR, MX, 'USDC'],
    ['mx-us', MX, NY, 'USDC'],
    ['mx-br', MX, BR, 'USDC'],
    ['mx-mx', MX, MX, 'USDC'],
  ];
  const services: Service[] = ['match_only', 'direct_escrow', 'matched_escrow'];
  const routes = PAIRS.flatMap(([pair, hirer, work, coin]) =>
    services.map((service) => ({ pair, request: { hirer, work, service, coin } satisfies RouteRequest })),
  );

  const item: EvidenceItem = { ref: 'made-up/1', checkedAt: NOW - 1_000 };
  const evidence: RouteApproval['evidence'] = {
    operator_approval: item,
    counsel_clearance: item,
    kyc_kyt: item,
    provider_coverage: item,
    asset_coverage: item,
    eligibility: item,
    localized_notices: item,
    assent: item,
    fee_check: item,
    signer_check: item,
    complaints: item,
    recovery: item,
    outage: item,
    migration_tests: item,
    base_ledgers: item,
    company_safe: item,
    activation: item,
  };
  const approval = (over: Partial<RouteApproval> = {}): RouteApproval => ({
    pair: 'us-us',
    service: 'direct_escrow',
    coin: 'USDC',
    policyVersion: 'oneoff-2',
    states: [{ hirer: 'tx', work: 'ny' }],
    validFrom: NOW - 1_000,
    validUntil: NOW + 1_000,
    evidence,
    ...over,
  });
  const request: RouteRequest = { hirer: TX, work: NY, service: 'direct_escrow', coin: 'USDC' };
  const refusal = (r: RouteRequest, approvals: RouteApproval[], now = NOW) => {
    const decision = decideRoute(r, approvals, now);
    return decision.open ? null : decision.refusal;
  };

  it('are all refused without an approval', () => {
    expect(SERVICES).toEqual(services);
    expect(new Set(routes.map((r) => `${r.pair} ${r.request.service}`)).size).toBe(27);
    for (const { pair, request: r } of routes) expect(refusal(r, []), `${pair} ${r.service}`).toBe('not_approved');
  });

  it("are not opened by another route's approval", () => {
    for (const { pair, request: r } of routes) {
      const others = routes
        .filter((o) => o.pair !== pair || o.request.service !== r.service)
        .map((o) => approval({ pair: o.pair, service: o.request.service, coin: o.request.coin, states: [{ hirer: r.hirer.state ?? null, work: r.work.state ?? null }] }));
      expect(others).toHaveLength(26);
      expect(decideRoute(r, others, NOW).open).toBe(false);
    }
  });

  it('open one by one, each on its own complete approval', () => {
    for (const { pair, request: r } of routes) {
      const states = [{ hirer: r.hirer.state ?? null, work: r.work.state ?? null }];
      expect(refusal(r, [approval({ pair, service: r.service, coin: r.coin, states })]), `${pair} ${r.service}`).toBeNull();
    }
  });

  it('need every item of evidence for every service, with a reference and a date that has passed', () => {
    expect(EVIDENCE).toHaveLength(17);
    for (const [service, name] of services.flatMap((s) => EVIDENCE.map((e) => [s, e] as const))) {
      const r = { ...request, service };
      for (const broken of [undefined, { ref: ' ', checkedAt: NOW }, { ref: 'made-up/1', checkedAt: NOW + 1 }, { ref: 'made-up/1', checkedAt: NaN }, { ref: 'made-up/1', checkedAt: null }, { ref: 'made-up/1', checkedAt: -Infinity }, { ref: 5, checkedAt: NOW }, { checkedAt: NOW }, null]) {
        expect(refusal(r, [approval({ service, evidence: { ...evidence, [name]: broken as EvidenceItem } })]), `${service} ${name}`).toBe('evidence_missing');
      }
      expect(refusal(r, [approval({ service, evidence: { ...evidence, [name]: { ref: 'made-up/1', checkedAt: NOW } } })]), `${service} ${name}`).toBeNull();
    }
  });

  it('are open from the first moment to the one before the last', () => {
    const own = [approval({ validFrom: NOW, validUntil: NOW + 10 })];
    expect(refusal(request, own, NOW - 1)).toBe('outside_dates');
    expect(refusal(request, own, NOW)).toBeNull();
    expect(refusal(request, own, NOW + 9)).toBeNull();
    expect(refusal(request, own, NOW + 10)).toBe('outside_dates');
    expect(refusal(request, own, NaN)).toBe('outside_dates');
    expect(refusal(request, [approval({ validUntil: NaN })])).toBe('outside_dates');
  });

  it('need both dates as finite numbers', () => {
    for (const date of [Infinity, -Infinity, NaN, null as unknown as number, undefined as unknown as number]) {
      expect(refusal(request, [approval({ validFrom: date })]), `from ${date}`).toBe('outside_dates');
      expect(refusal(request, [approval({ validUntil: date })]), `until ${date}`).toBe('outside_dates');
      expect(decideRoute(request, [approval()], date), `now ${date}`).toEqual({ open: false, refusal: 'outside_dates' });
    }
    expect(refusal(request, [approval({ validFrom: null as unknown as number, validUntil: 1 })], null as unknown as number)).toBe('outside_dates');
  });

  it('count the exact combination of US states', () => {
    expect(refusal({ ...request, hirer: NY, work: TX }, [approval()])).toBe('state_not_approved');
    expect(refusal({ ...request, work: TX }, [approval()])).toBe('state_not_approved');
    expect(refusal({ ...request, hirer: NY }, [approval()])).toBe('state_not_approved');
    expect(refusal(request, [approval({ states: [] })])).toBe('state_not_approved');
    expect(refusal({ ...request, hirer: US }, [approval({ states: [{ hirer: null, work: 'ny' }] })])).toBe('state_missing');
    expect(refusal({ ...request, work: US }, [approval({ states: [{ hirer: 'tx', work: null }] })])).toBe('state_missing');
    // One side in the US: its state still counts, and the other side has none.
    const out: RouteRequest = { ...request, hirer: NY, work: BR };
    const outOf = (hirer: string | null, work: string | null) => refusal(out, [approval({ pair: 'us-br', states: [{ hirer, work }] })]);
    expect(outOf('ny', null)).toBeNull();
    expect(outOf('tx', null)).toBe('state_not_approved');
    expect(outOf('ny', 'tx')).toBe('state_not_approved');
    const into: RouteRequest = { ...request, hirer: BR, work: TX };
    expect(refusal(into, [approval({ pair: 'br-us', states: [{ hirer: null, work: 'tx' }] })])).toBeNull();
    expect(refusal(into, [approval({ pair: 'br-us', states: [{ hirer: null, work: 'ny' }] })])).toBe('state_not_approved');
    // Outside the US there is no state to approve.
    expect(refusal({ hirer: BR, work: BR, service: 'match_only', coin: 'BRS' }, [approval({ pair: 'br-br', service: 'match_only', coin: 'BRS', states: [] })])).toBeNull();
  });

  it('refuse another coin, another version of the rules and an unknown place or service', () => {
    expect(refusal({ ...request, coin: 'BRS' }, [approval({ coin: 'BRS' })])).toBe('wrong_coin');
    expect(refusal(request, [approval({ coin: 'BRS' })])).toBe('not_approved');
    expect(refusal(request, [approval({ policyVersion: 'oneoff-1' })])).toBe('other_policy_version');
    expect(refusal({ ...request, hirer: { country: 'ca' } as unknown as Place }, [approval()])).toBe('unknown_route');
    expect(refusal({ ...request, work: { country: 'us', state: 'zz' } }, [approval()])).toBe('unknown_route');
    expect(refusal({ ...request, service: 'recurring' as Service }, [approval()])).toBe('unknown_route');
  });

  it('take DC as a US place, and no territory', () => {
    const dc: Place = { country: 'us', state: 'dc' };
    expect(refusal({ ...request, hirer: dc, work: dc }, [approval({ states: [{ hirer: 'dc', work: 'dc' }] })])).toBeNull();
    for (const state of ['pr', 'vi', 'gu', 'as', 'mp']) {
      const place: Place = { country: 'us', state };
      expect(refusal({ ...request, hirer: place }, [approval({ states: [{ hirer: state, work: 'ny' }] })]), state).toBe('unknown_route');
      expect(refusal({ ...request, work: place }, [approval({ states: [{ hirer: 'tx', work: state }] })]), state).toBe('unknown_route');
    }
    expect(refusal({ ...request, hirer: null as unknown as Place }, [approval()])).toBe('unknown_route');
  });

  it('follow the version of the rules handed in', () => {
    const next = { ...MARKET_POLICY, version: 'oneoff-3' };
    const good = approval({ policyVersion: 'oneoff-3' });
    expect(decideRoute(request, [approval()], NOW, next)).toEqual({ open: false, refusal: 'other_policy_version' });
    expect(decideRoute(request, [good], NOW, next)).toEqual({ open: true, approval: good });
  });

  it('say that a US state is missing also without any approval', () => {
    expect(refusal({ ...request, hirer: US }, [])).toBe('state_missing');
    expect(refusal({ ...request, work: US }, [])).toBe('state_missing');
  });

  it('with several approvals, give the reason of the one that got furthest, in any order', () => {
    const version = approval({ policyVersion: 'oneoff-0' });
    const dates = approval({ validUntil: NOW });
    const state = approval({ states: [] });
    const proof = approval({ evidence: {} });
    const cases: [RouteApproval, RouteApproval, string][] = [
      [version, dates, 'outside_dates'],
      [dates, state, 'state_not_approved'],
      [state, proof, 'evidence_missing'],
      [version, proof, 'evidence_missing'],
    ];
    for (const [near, far, reason] of cases) {
      expect(refusal(request, [near, far])).toBe(reason);
      expect(refusal(request, [far, near])).toBe(reason);
    }
  });

  it('refuse a faulty record and go on to the next approval', () => {
    const br: RouteRequest = { hirer: BR, work: BR, service: 'match_only', coin: 'BRS' };
    const inBr = (over: object) => approval({ pair: 'br-br', service: 'match_only', coin: 'BRS', states: [], ...over });
    const faulty: [unknown, string][] = [
      [null, 'not_approved'],
      [undefined, 'not_approved'],
      ['us-us', 'not_approved'],
      [{ ...approval(), states: undefined }, 'state_not_approved'],
      [{ ...approval(), states: 'tx' }, 'state_not_approved'],
      [{ ...approval(), states: [null, { hirer: 'tx', work: 'ny' }] }, 'state_not_approved'],
      [{ ...approval(), states: [{ hirer: 'tx', work: 'ny' }, null] }, 'state_not_approved'],
      [{ ...approval(), evidence: undefined }, 'evidence_missing'],
      [{ ...approval(), evidence: null }, 'evidence_missing'],
    ];
    const good = approval();
    for (const [record, reason] of faulty) {
      expect(refusal(request, [record as RouteApproval])).toBe(reason);
      expect(decideRoute(request, [record as RouteApproval, good], NOW)).toEqual({ open: true, approval: good });
    }
    // Also where neither side is in the US.
    expect(refusal(br, [inBr({ states: undefined })])).toBe('state_not_approved');
    expect(refusal(br, [inBr({ states: [null] })])).toBe('state_not_approved');
  });

  it('open on a good approval beside a bad one, in either order', () => {
    const old = approval({ validUntil: NOW });
    const good = approval();
    expect(decideRoute(request, [old, good], NOW)).toEqual({ open: true, approval: good });
    expect(decideRoute(request, [good, old], NOW)).toEqual({ open: true, approval: good });
    expect(refusal(request, [old])).toBe('outside_dates');
  });
});

describe('the classes of hirer', () => {
  it('are the three the decisions name', () => expect(HIRER_CLASSES).toEqual(['external', 'related', 'cofferdam']));
});
