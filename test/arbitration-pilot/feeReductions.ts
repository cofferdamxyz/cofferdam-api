// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
// Decision 0154. Private offline reconciliation in settlement base units.
// Replay the complete, canonical history. This function never posts a transfer.
import { floorBps } from './marketQuote.ts';

type Scope = { readonly escrow: string; readonly asset: 'USDC' | 'BRS' };
type Allocation = { readonly amount: bigint; readonly expires: number };
type Funded = Scope & {
  readonly bps: number;
  readonly fundedAt: number;
  readonly components: ReadonlyMap<string, bigint>;
  readonly intro: Allocation;
  readonly matching: Allocation;
};
type Credit = Scope & {
  readonly sequence: number;
  readonly event: string;
  readonly component: string;
  readonly amount: bigint;
  readonly kind: 'credit' | 'held-earned' | 'held-release';
};

const min = (a: bigint, b: bigint) => a < b ? a : b;

export function reconcileFees(q: Funded, history: readonly Credit[], closedAt: number) {
  if (!q.escrow || !Number.isInteger(q.bps) || q.bps < 0 || q.bps > 500 ||
      !Number.isSafeInteger(q.fundedAt) || !Number.isSafeInteger(closedAt) || closedAt < q.fundedAt ||
      [q.intro, q.matching].some(a => a.amount < 0n || !Number.isSafeInteger(a.expires) ||
        (a.amount > 0n && a.expires < q.fundedAt))) throw new Error('invalid_terms');
  const remaining = new Map(q.components);
  const held = new Map<string, bigint>();
  const seen = new Set<string>();
  let maximum = 0n;
  for (const amount of remaining.values()) maximum += floorBps(amount, q.bps);
  let intro = q.intro.amount;
  let matching = q.matching.amount;
  const reserve = maximum - intro - matching;
  if (reserve < 0n) throw new Error('excess_allocation');
  let collected = 0n;
  const rows = history.map((c, index) => {
    if (c.escrow !== q.escrow || c.asset !== q.asset || !c.event || seen.has(c.event) ||
        c.sequence !== index || c.amount < 0n || !remaining.has(c.component)) throw new Error('invalid_history');
    seen.add(c.event);
    if (c.kind === 'held-release') {
      const accrued = held.get(c.component) ?? 0n;
      if (c.amount > accrued) throw new Error('unearned_release');
      held.set(c.component, accrued - c.amount);
      return { gross: 0n, allowance: 0n, credit: 0n, fee: 0n };
    }
    const left = remaining.get(c.component)! - c.amount;
    if (left < 0n) throw new Error('excess_pay');
    remaining.set(c.component, left);
    if (c.kind === 'held-earned') held.set(c.component, (held.get(c.component) ?? 0n) + c.amount);
    const gross = floorBps(c.amount, q.bps);
    const allowance = min(gross, intro);
    const credit = min(gross - allowance, matching);
    intro -= allowance;
    matching -= credit;
    const fee = gross - allowance - credit;
    collected += fee;
    return { gross, allowance, credit, fee };
  });
  if (collected > reserve || [...held.values()].some(v => v !== 0n)) throw new Error('unreconciled');
  return { rows, reserve, collected, reserveRefund: reserve - collected,
    restoreIntro: closedAt <= q.intro.expires ? intro : 0n,
    restoreMatching: closedAt <= q.matching.expires ? matching : 0n };
}
