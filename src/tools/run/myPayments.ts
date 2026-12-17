// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `my_payments({ period, direction? })`'s runner (spec: `@cofferdam/tools` `catalogue/myPayments.ts`; workspace decision
 * 0134 rule 3): how much money came in and went out over a period, per token (workspace
 * decisions 0032 and 0133; the agents review of 2026-12-14, item 1). "How much money did we make this week" is
 * `my_payments({ period: 'week', direction: 'in' })`.
 *
 * The plane computes it from its own activity record (`ActivityDO`, fed by the CDP webhook) for every account of the
 * session owner's succession chain, resolved server-side (`personSources.ts`), and from the chain's logs for what the
 * record lacks (blocks before it, a token no webhook feeds, the store off), as the Activity route reads them, within
 * the same per-request call budget: totals and counts only. It never answers an
 * address, a transaction hash, a counterparty or a row per payment, and the model never sees one. Where the plane keeps
 * no record (a chain it does not index, the store unbound) it says so in `note` with null counts, never a zero it does
 * not know; a total that may be short (more transfers than the read pages through, a scan that ran out of its call
 * budget, a period that may start before the plane's record does and whose earlier blocks could not all be read, a
 * chain served but not recorded) says that too, never as a complete total. Stored rows below
 * `ACTIVITY_INDEX_FROM_BLOCK` are not read, as the activity routes do not read them. Read only; a session with an owner
 * only (`needsOwner`).
 */

import {
  BEFORE_RECORD_NOTE,
  NO_RECORD_NOTE,
  paymentsText,
  TRUNCATED_NOTE,
  type MyPayments,
  type PaymentDirection,
  type PaymentItem,
  type TokenTotal,
} from '@cofferdam/tools/catalogue/myPayments';
import { periodWindow, zoneOr, type PaymentPeriod, type PaymentRow } from '@cofferdam/tools/time';

import type { ToolRunner } from '../types.js';
import { formatUnits, personSourcesOf } from './personSources.js';
import { withPlainZone } from './plainZone.js';

/** Most individual payment items returned alongside totals (newest first). */
export const MAX_PAYMENT_ITEMS = 20;

/** Format a unix timestamp (seconds) as `YYYY-MM-DD HH:mm` in the person's local zone. */
function formatLocalAt(atSeconds: number, zone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(atSeconds * 1000));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

/** Reduced per-payment items (newest first, capped): direction, amount, token, and local time only. */
export function paymentItems(rows: readonly PaymentRow[], direction: PaymentDirection, zone: string): PaymentItem[] {
  return [...rows]
    .filter((r) => direction === 'both' || r.direction === direction)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_PAYMENT_ITEMS)
    .map((r) => ({
      direction: r.direction,
      amount: formatUnits(r.value, r.decimals),
      token: r.token,
      at: formatLocalAt(r.at, zone),
    }));
}

/** Totals per token, in first-seen order, as whole-unit decimal strings. */
export function totals(rows: readonly PaymentRow[], direction: 'in' | 'out'): { totals: TokenTotal[]; count: number } {
  const sums = new Map<string, { value: bigint; decimals: number }>();
  let count = 0;
  for (const r of rows) {
    if (r.direction !== direction) continue;
    count++;
    const cur = sums.get(r.token);
    sums.set(r.token, { value: (cur?.value ?? 0n) + r.value, decimals: r.decimals });
  }
  return { totals: [...sums].map(([token, s]) => ({ token, total: formatUnits(s.value, s.decimals) })), count };
}

export const runMyPayments: ToolRunner<{ period: PaymentPeriod; direction?: PaymentDirection }, MyPayments> = async (ctx, input) => {
  if (!ctx.owner) return { ok: false, error: 'owner_required', message: 'This reads the person’s own payments; it runs only inside their agent.' };
  const direction = input.direction ?? 'both';
  const zone = zoneOr(ctx.owner.zone);
  const window = periodWindow(input.period, ctx.deps.now(), zone);
  const base = { period: input.period, from: window.fromDay, to: window.toDay, zone };
  const read = await personSourcesOf(ctx).payments(
    ctx.owner.root,
    Math.floor(window.from / 1000),
    Math.floor(window.to / 1000),
    ctx.owner.extraAccounts,
  );
  if (!read.ok) {
    if (read.reason === 'unavailable') return { ok: false, error: 'unavailable', message: 'Payments could not be read just now.' };
    const value: MyPayments = { ...base, received: [], sent: [], countIn: null, countOut: null, note: NO_RECORD_NOTE };
    return { ok: true, value, text: withPlainZone(paymentsText(value, direction), zone) };
  }
  const inn = totals(read.rows, 'in');
  const out = totals(read.rows, 'out');
  const items = paymentItems(read.rows, direction, zone);
  const notes = [
    ...(read.truncated ? [TRUNCATED_NOTE] : []),
    ...(read.beforeRecord ? [BEFORE_RECORD_NOTE] : []),
    ...(read.uncovered.length ? [`Payments on ${read.uncovered.join(' and ')} are not in Cofferdam’s records yet; these totals leave them out.`] : []),
  ];
  const value: MyPayments = {
    ...base,
    received: direction === 'out' ? [] : inn.totals,
    sent: direction === 'in' ? [] : out.totals,
    countIn: direction === 'out' ? null : inn.count,
    countOut: direction === 'in' ? null : out.count,
    ...(items.length ? { items } : {}),
    ...(notes.length ? { note: notes.join(' ') } : {}),
  };
  return { ok: true, value, text: withPlainZone(paymentsText(value, direction), zone) };
};
