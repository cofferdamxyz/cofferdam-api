// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { previewBenefitFx, type PairCheck } from './benefitFx.ts';

const br = 'BRS/USDC';
const mx = 'approved-peso/USDC';
const now = 100_000;
function pair(id: typeof br | typeof mx, local: bigint): PairCheck {
  return {
    sellLocal: { pair: id, at: now, local: local - 1n, usdc: 100n },
    buyLocal: { pair: id, at: now, local: local + 1n, usdc: 100n },
    independentLiquidityOk: true, routeApproved: true,
  };
}

it('0156 checks both timestamps at issuance and locks the Work quote separately', () => {
  const checks = { [br]: pair(br, 550n) };
  checks[br].buyLocal.at -= 60_000;
  const quote = previewBenefitFx(br, 'USDC', 25000000n, checks, now);
  expect(quote.reduction).toBe(4545454n);
  checks[br].buyLocal.at--;
  expect(() => previewBenefitFx(br, 'USDC', 25000000n, checks, now)).toThrow('invalid_reference');
  expect(() => quote.lock(now + 900001)).toThrow('requote');
  const restore = quote.lock(now + 900000);
  checks[br] = pair(br, 600n);
  const result = restore(3000000n);
  expect(result.unusedNumerator).toBe(8500000n * result.denominator);
  expect(restore(0n).unusedNumerator).toBe(25000000n * result.denominator);
  expect(() => restore(quote.reduction + 1n)).toThrow('invalid_usage');
});

it('0156 keeps exact residues through the USDC cross and floors only the output', () => {
  const checks = { [br]: pair(br, 550n), [mx]: pair(mx, 1800n) };
  const q = previewBenefitFx(mx, br, 150000000n, checks, now);
  expect(q.reduction).toBe(45833333n);
  const residual = q.lock(now)(q.reduction);
  expect(residual.source).toBe(mx);
  expect(residual.unusedNumerator * 11n).toBe(12n * residual.denominator);
  expect(previewBenefitFx('USDC', br, 1000000n, checks, now).reduction).toBe(5500000n);
  expect(previewBenefitFx(br, br, 123n, checks, now).reduction).toBe(123n);
});

it('0156 blocks missing, abnormal, mismatched and unapproved references', () => {
  const check = pair(mx, 1800n);
  const value = () => previewBenefitFx(mx, 'USDC', 1n, { [mx]: check }, now);
  expect(() => previewBenefitFx(mx, br, 1n, {}, now)).toThrow('route_unavailable');
  check.routeApproved = false;
  expect(value).toThrow('route_unavailable');
  check.routeApproved = true;
  check.independentLiquidityOk = false;
  expect(value).toThrow('route_unavailable');
  check.independentLiquidityOk = true;
  check.sellLocal.pair = br;
  expect(value).toThrow('invalid_reference');
  check.sellLocal.pair = mx;
  check.sellLocal.at++;
  expect(value).toThrow('invalid_reference');
});

it('0156 handles 18 to 6 decimals without floating point loss', () => {
  const checks = { [br]: pair(br, 550n * 10n ** 12n) };
  expect(previewBenefitFx(br, 'USDC', 11n * 10n ** 18n, checks, now).reduction).toBe(2000000n);
});
