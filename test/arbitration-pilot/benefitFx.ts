// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
// 0156 offline reference. No live quotes, asset movement or settlement authority.
// Synthetic pairs are route identifiers, never token symbols used for routing.
type Pair = 'BRS/USDC' | 'approved-peso/USDC';
type Observation = {
  pair: Pair;
  at: number;
  // Local token base units and USDC base units, regardless of trade direction.
  local: bigint;
  usdc: bigint;
};
export interface PairCheck {
  sellLocal: Observation;
  buyLocal: Observation;
  independentLiquidityOk: boolean;
  routeApproved: boolean;
}
export const PROVISIONAL_REFERENCE_AGE_MS = 60_000;
const WORK_QUOTE_MS = 900_000;

// Arithmetic midpoint is a test fixture, not a selected production price formula.
// Inputs already use allowlisted contract units and prevalidated fiat mapping.
function localPerUsdc(pair: Pair | 'USDC', checks: Partial<Record<Pair, PairCheck>>, now: number, age: number) {
  if (pair === 'USDC') return [1n, 1n] as const;
  const check = checks[pair];
  if (!check?.routeApproved || !check.independentLiquidityOk) throw new Error('route_unavailable');
  const { sellLocal: a, buyLocal: b } = check;
  for (const point of [a, b]) {
    if (!point || point.pair !== pair || point.local <= 0n || point.usdc <= 0n ||
        !Number.isSafeInteger(point.at) || point.at > now || now - point.at > age) {
      throw new Error('invalid_reference');
    }
  }
  return [a.local * b.usdc + b.local * a.usdc, 2n * a.usdc * b.usdc] as const;
}

export function previewBenefitFx(
  source: Pair | 'USDC', destination: 'BRS/USDC' | 'USDC', sourceUnits: bigint,
  checks: Partial<Record<Pair, PairCheck>>, issued: number, age = PROVISIONAL_REFERENCE_AGE_MS,
) {
  if (!Number.isSafeInteger(issued) || !Number.isSafeInteger(issued + WORK_QUOTE_MS) ||
      !Number.isSafeInteger(age) || age < 0 || sourceUnits < 0n) throw new Error('invalid_terms');
  const [sn, sd] = localPerUsdc(source, checks, issued, age);
  const [dn, dd] = localPerUsdc(destination, checks, issued, age);
  const n = dn * sd;
  const d = dd * sn;
  const reduction = sourceUnits * n / d;
  return Object.freeze({
    reduction, expires: issued + WORK_QUOTE_MS,
    lock(fundedAt: number) {
      if (!Number.isSafeInteger(fundedAt) || fundedAt < issued || fundedAt > issued + WORK_QUOTE_MS) {
        throw new Error('requote');
      }
      // Pure reconciliation of total consumption, not a series of incremental refunds.
      // Retain the exact fraction for subsequent source-ledger and expiry checks.
      return (used: bigint) => {
        if (used < 0n || used > reduction) throw new Error('invalid_usage');
        return { source, unusedNumerator: sourceUnits * n - used * d, denominator: n };
      };
    },
  });
}
