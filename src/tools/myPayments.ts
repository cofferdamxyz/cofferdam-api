// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `my_payments({ period, direction? })`: how much money came in and went out over a period, per token (workspace
 * decisions 0032 and 0133; the agents review of 2026-12-14, item 1). "How much money did we make this week" is
 * `my_payments({ period: 'week', direction: 'in' })`.
 *
 * The plane computes it from its own activity record (`ActivityDO`, fed by the CDP webhook) for every account of the
 * agent owner's succession chain, resolved server-side (`person.ts`): totals and counts only. It never answers an
 * address, a transaction hash, a counterparty or a row per payment, and the model never sees one. Where the plane keeps
 * no record (a chain it does not index, the store unbound) it says so in `note` with null counts, never a zero it does
 * not know; a total that may be short (more transfers than the read pages through, a period that may start before the
 * plane's record does, a chain served but not recorded) says that too, never as a complete total. Stored rows below
 * `ACTIVITY_INDEX_FROM_BLOCK` are not read, as the activity routes do not read them. Read only; an agent's own call
 * only (`needsOwner`).
 */

import { formatUnits, PAYMENT_PERIODS, periodWindow, personSourcesOf, zoneOr, type PaymentPeriod, type PaymentRow } from './person.js';
import type { JsonSchema } from './schema.js';
import type { ToolDef } from './types.js';

export const PAYMENT_DIRECTIONS = ['in', 'out', 'both'] as const;
export type PaymentDirection = (typeof PAYMENT_DIRECTIONS)[number];

export interface TokenTotal {
  token: string;
  total: string;
}

export interface MyPayments {
  period: PaymentPeriod;
  /** The first local day of the period. */
  from: string;
  /** The last local day of the period, inclusive. */
  to: string;
  zone: string;
  received: TokenTotal[];
  sent: TokenTotal[];
  /** Payments in; null when not asked for or not known. */
  countIn: number | null;
  /** Payments out; null when not asked for or not known. */
  countOut: number | null;
  note?: string;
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

const PERIOD_WORDS: Record<PaymentPeriod, string> = {
  today: 'Today',
  week: 'This week',
  month: 'This month',
  last_week: 'Last week',
  last_month: 'Last month',
};

const list = (t: readonly TokenTotal[]) => (t.length ? t.map((x) => `${x.total} ${x.token}`).join(', ') : 'nothing');

function textOf(v: MyPayments, direction: PaymentDirection): string {
  const head = `${PERIOD_WORDS[v.period]} (${v.from} to ${v.to}, ${v.zone}):`;
  if (v.countIn === null && v.countOut === null && v.note) return `${head} ${v.note}`;
  const lines = [head];
  if (direction !== 'out') lines.push(`- Received: ${list(v.received)} (${v.countIn ?? 0} payment${v.countIn === 1 ? '' : 's'})`);
  if (direction !== 'in') lines.push(`- Sent: ${list(v.sent)} (${v.countOut ?? 0} payment${v.countOut === 1 ? '' : 's'})`);
  if (v.note) lines.push(v.note);
  return lines.join('\n');
}

const INPUT: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['period'],
  properties: {
    period: { type: 'string', enum: [...PAYMENT_PERIODS], description: 'today, week (this week, Monday to Sunday), month (this calendar month), last_week or last_month.' },
    direction: { type: 'string', enum: [...PAYMENT_DIRECTIONS], description: 'in (money received), out (money sent) or both (the default).' },
  },
};

const TOTAL: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['token', 'total'],
  properties: { token: { type: 'string' }, total: { type: 'string' } },
};

export const MY_PAYMENTS_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['period', 'from', 'to', 'zone', 'received', 'sent', 'countIn', 'countOut'],
  properties: {
    period: { type: 'string', enum: [...PAYMENT_PERIODS] },
    from: { type: 'string' },
    to: { type: 'string' },
    zone: { type: 'string' },
    received: { type: 'array', items: TOTAL },
    sent: { type: 'array', items: TOTAL },
    countIn: { type: ['integer', 'null'] },
    countOut: { type: ['integer', 'null'] },
    note: { type: 'string' },
  },
};

export const NO_RECORD_NOTE = 'Cofferdam keeps no record of payments for this account yet, so it cannot say what came in or went out.';
export const TRUNCATED_NOTE = 'There were more payments than one read covers, so these totals may be low.';
export const BEFORE_RECORD_NOTE = 'Cofferdam’s record of payments may begin after the start of this period, so these totals may be low.';

export const myPayments: ToolDef<{ period: PaymentPeriod; direction?: PaymentDirection }, MyPayments> = {
  name: 'my_payments',
  title: 'My payments',
  description:
    'Reads how much money the person received and sent over a period (today, this week, this month, last week, last month) in their time zone: a total per token and how many payments, computed by Cofferdam from its own records. Use it for questions such as "how much money did we make this week" (period week, direction in). It never shows an address, a transaction, who paid or was paid, or a list of payments, never invents a total it does not have, and never moves any money.',
  mark: 'read',
  budget: 'none',
  card: null,
  audience: 'signed_in',
  needsOwner: true,
  inputSchema: INPUT,
  outputSchema: MY_PAYMENTS_SCHEMA,
  async run(ctx, input) {
    if (!ctx.owner) return { ok: false, error: 'owner_required', message: 'This reads the person’s own payments; it runs only inside their agent.' };
    const direction = input.direction ?? 'both';
    const zone = zoneOr(ctx.owner.zone);
    const window = periodWindow(input.period, ctx.deps.now(), zone);
    const base = { period: input.period, from: window.fromDay, to: window.toDay, zone };
    const read = await personSourcesOf(ctx).payments(ctx.owner.root, Math.floor(window.from / 1000), Math.floor(window.to / 1000));
    if (!read.ok) {
      if (read.reason === 'unavailable') return { ok: false, error: 'unavailable', message: 'Payments could not be read just now.' };
      const value: MyPayments = { ...base, received: [], sent: [], countIn: null, countOut: null, note: NO_RECORD_NOTE };
      return { ok: true, value, text: textOf(value, direction) };
    }
    const inn = totals(read.rows, 'in');
    const out = totals(read.rows, 'out');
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
      ...(notes.length ? { note: notes.join(' ') } : {}),
    };
    return { ok: true, value, text: textOf(value, direction) };
  },
};
