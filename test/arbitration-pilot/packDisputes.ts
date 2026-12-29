// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
// 0157. Offline, pure projection of a reconciled purchase. Never initiates a
// refund, posts a credit or moves funds. Re-read authoritative state on retries.
type Outcome = 'open' | 'upheld-payment' | 'reversed';
interface Unit {
  readonly id: string;
  readonly originalMinor: bigint;
  readonly benefit: 'unused' | 'unused-conversion' | 'spent' | 'quote';
  readonly funding: 'none' | 'pending' | 'unfunded' | 'funded' | 'completed';
  readonly expires: number;
}
export interface PackSnapshot {
  readonly currency: 'BRL' | 'MXN' | 'USD';
  readonly totalMinor: bigint;
  readonly confirmed: boolean;
  readonly everReserved: boolean;
  readonly insideVoluntaryWindow: boolean;
  readonly units: readonly Unit[];
  readonly affected: readonly string[];
  readonly outcome: Outcome;
  readonly now: number;
  readonly priorRelief: readonly { id: string; unit: string; minor: bigint }[];
}

export function reviewPack(p: PackSnapshot) {
  const units = new Map(p.units.map(u => [u.id, u]));
  if (!p.units.length || units.size !== p.units.length || !Number.isSafeInteger(p.now) ||
      p.units.some(u => !u.id || u.originalMinor <= 0n || !Number.isSafeInteger(u.expires)) ||
      p.units.reduce((s, u) => s + u.originalMinor, 0n) !== p.totalMinor) throw new Error('allocation');
  const relief = new Map<string, bigint>();
  const seen = new Map<string, PackSnapshot['priorRelief'][number]>();
  for (const item of p.priorRelief) {
    const old = seen.get(item.id);
    if (old && (old.unit !== item.unit || old.minor !== item.minor)) throw new Error('conflicting_remedy');
    if (old) continue;
    if (!item.id || !units.has(item.unit) || item.minor <= 0n) throw new Error('invalid_remedy');
    seen.set(item.id, item);
    const sum = (relief.get(item.unit) ?? 0n) + item.minor;
    if (sum > units.get(item.unit)!.originalMinor) throw new Error('duplicate_recovery');
    relief.set(item.unit, sum);
  }
  const affected = new Set(p.affected);
  if ([...affected].some(id => !units.has(id))) throw new Error('unknown_unit');
  const voluntaryEligible = p.outcome === 'upheld-payment' && p.confirmed && p.insideVoluntaryWindow && !p.everReserved &&
    !seen.size && p.units.every(u => u.benefit === 'unused' && u.funding === 'none');
  const actions = [...affected].map(id => {
    const u = units.get(id)!;
    const remainingMinor = u.originalMinor - (relief.get(id) ?? 0n);
    const row = (action: string) => ({ id, action, remainingMinor });
    if (u.funding === 'funded' || u.funding === 'completed') return row('preserve');
    if (u.funding === 'pending') return row('reconcile-funding');
    if (!p.confirmed) return row('await-confirmation');
    if (u.benefit === 'spent') return row('separate-review');
    if (u.benefit === 'quote' && u.funding !== 'unfunded') return row('reconcile-funding');
    if (remainingMinor === 0n) return row('cancel-unused');
    if (remainingMinor < u.originalMinor) return row('review-partial-unit');
    if (p.outcome === 'reversed') return row('cancel-unused');
    if (p.outcome === 'open') return row('suspend');
    if (p.now >= u.expires) return row('review-lost-time');
    return row(u.benefit === 'quote' ? 'fresh-approval' : 'restore');
  });
  return { currency: p.currency, voluntaryEligible, actions };
}
