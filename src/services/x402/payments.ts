// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * One bot's x402 payments (workspace decision 0136 rules 2, 3 and 6, C6; build step 7, proposed; nothing of it runs
 * while `X402_PAYMENTS` is anything but `"on"`). Pure apart from the seams it is given, so the tests run it on
 * `node:sqlite` with a fake forwarder, watcher and account hub. `AgentDO` builds it from the env.
 *
 *  1. The executor's payment ask (`paymentCheck`): a 402 the browsing run met, on https, whose `PAYMENT-REQUIRED`
 *     passes the policy (`policy.ts`) for at most what is left of the bot's limits and the account's cap, is recorded
 *     as a ledger row under the executor's opaque ref (bound to this bot, its object, and this run) with the hold
 *     taken atomically; the run then ends `payment_wanted`. The model sees none of it.
 *  2. The card (`card`): the `x402_payment@1` document while the ask is open, the `x402_receipt@1` once signed (none
 *     while a signed row's paid retry was refused or failed by the merchant, until the watcher settles or expires it).
 *  3. The re-quote at Pay (`quote`, C6.4): the resource fetched again by the forwarder (https, the C3.9 host checks,
 *     no redirect, a timeout and a size cap), the same host required, the policy and both holds run again; a changed
 *     amount, payee or network answers the new card with `changed: true`, for the app to show before it signs.
 *  4. The payment (`pay`, C6.5): the ref must be this bot's, quoted and unexpired, and the phone's
 *     `PAYMENT-SIGNATURE` must match the quote (`checkSignedPayment`: same requirement, amount, payee, the person's own
 *     account as payer, a short window); the row turns `signed` once (the ref is used), counting as spent from now,
 *     and the plane retries the same GET with the header unchanged. A re-quote whose account hold is refused puts the
 *     row back only while it is still that re-quote (`restoreAsk`), so a pay or decline in the await is never undone.
 *     The paid response is untrusted: redacted, cut,
 *     sealed into the row and handed to a `resume` run (`resumeInput`), never shown as it came.
 *  5. Decline (`decline`) releases the hold. The sweep (`sweep`) expires holds whose ref lapsed and asks the watcher
 *     about signed rows: used is `settled` (the receipt's "settled"), unused past `valid_before` is `expired`.
 *  6. The limits (`limits`, `setLimits`): per bot, 10 and 50 USDC by default (rule 3), what is left, and the account's.
 *
 * Logs carry an event, an outcome code and an error's name only: never a URL, host, amount, address, nonce or header.
 */

import type { Address, Hex } from 'viem';

import type { AgentSql } from '../agents/store.js';
import type { MainResponse } from '../browse/driver.js';
import type { PaymentCheck } from '../browse/executor.js';
import type { X402Forwarder } from '../browse/forwarder.js';
import { redactText } from '../browse/redact.js';
import { PAYMENT_REQUIRED_HEADER } from '../browse/forwarder.js';
import { forwardHostOf } from './http.js';
import {
  botSpent,
  clearPaid,
  declineAsk,
  deleteAsk,
  expireHolds,
  insertAsk,
  leftOf,
  listLedger,
  markExpired,
  markMerchantFailed,
  markSettled,
  markSigned,
  paidHostBefore,
  readLedgerRow,
  readLimits,
  requoteAsk,
  restoreAsk,
  setReported,
  signedRows,
  validLimits,
  writeLimits,
  X402_ACCOUNT_LIMITS,
  X402_REF_TTL_MS,
  type LedgerRow,
  type LedgerState,
  type Limits,
} from './ledger.js';
import {
  checkSignedPayment,
  choosePayment,
  decodeBase64Text,
  decodePaymentRequired,
  PINNED_USDC,
  quotedOf,
  usdcText,
  X402_NETWORK,
  type PaymentRequirements,
  type QuotedRequirement,
  type ResourceInfo,
  type SignedRefusal,
} from './policy.js';
import type { AuthorizationWatcher } from './watcher.js';

/**
 * Where the payee's host came from (C6.3): until the per-bot sites field exists (question 11) the plane cannot tell
 * a host the person named, so every payee is `found` and the card carries the warning. A single constant to change.
 */
export const PAYEE_SOURCE_DEFAULT: 'named' | 'sites' | 'found' = 'found';
/** Question 17 (C6.3), proposed default: `warn` (the card warns); `refuse` and no ask is made for a found payee. */
export const UNFAMILIAR_PAYEE: 'warn' | 'refuse' = 'warn';
/** The paid response a `resume` run reads, cut here after redaction (the browse result's cap, C5.3). */
export const PAID_TEXT_MAX_CHARS = 12_000;
/** A ref as the cards read it (`readRunRef`). */
export const PAYMENT_REF = /^[A-Za-z0-9_-]{8,64}$/;

export interface AccountCapPort {
  /** Check-and-hold against the account's cap (`ledger.ts` `holdAccount`); also a re-hold at a re-quote. */
  hold(h: { ref: string; agent: string; amount: number; now: number; expiresAt: number; zone: string | null }): Promise<boolean>;
  mark(ref: string, state: LedgerState, signedAt?: number | null): Promise<void>;
  /** What is left of the account's cap, leaving out `except`'s own hold (an ask's ceiling must not count itself). */
  left(now: number, zone: string | null, except?: string): Promise<{ today: number; week: number } | null>;
}

export interface PaymentsDeps {
  sql: AgentSql;
  agentId: string;
  /** The agent's object name, `<root>:<id>`, kept on the account's rows. */
  agentName: string;
  now(): number;
  /** The person's IANA zone, for the days and weeks (rule 3); null is UTC. */
  zone(): Promise<string | null>;
  /** The account's hub, or null (unbound, or `X402_ACCOUNT_LIMITS` null): no account-wide cap then. */
  account: AccountCapPort | null;
  forwarder: X402Forwarder | null;
  watcher: AuthorizationWatcher | null;
  seal(text: string): Promise<string>;
  open(sealed: string): Promise<string | null>;
  log(fields: Record<string, unknown>): void;
}

export interface X402PaymentCardDoc {
  card: 'x402_payment';
  v: 1;
  agentId: string;
  ref: string;
  task: string | null;
  host: string;
  foundOn: string | null;
  payee: 'named' | 'sites' | 'found';
  amount: string;
  token: 'USDC';
  network: 'eip155:84532' | 'eip155:8453';
  left: { today: string; week: string };
  firstToMerchant: boolean;
  expiresAt: string;
}

export interface X402ReceiptCardDoc {
  card: 'x402_receipt';
  v: 1;
  agentId: string;
  ref: string;
  host: string;
  amount: string;
  token: 'USDC';
  network: 'eip155:84532' | 'eip155:8453';
  state: 'settled' | 'reported';
  at: string;
}

export type PaymentError =
  | 'ref_unknown'
  | 'ref_used'
  | 'ref_expired'
  | 'declined'
  | 'x402_unavailable'
  | 'quote_refused'
  | 'not_402'
  | 'host_changed'
  | 'policy_refused'
  | 'over_limit'
  | 'over_account_limit'
  | 'not_quoted'
  | 'payment_mismatch'
  | 'payment_refused'
  | 'merchant_failed';

export type PaymentView = { state: LedgerState; card: X402PaymentCardDoc | X402ReceiptCardDoc | null; resumable: boolean };

export interface QuoteAnswer {
  ok: true;
  card: X402PaymentCardDoc;
  /** The amount, payee or network differ from the card shown before: the app shows this card again before it signs. */
  changed: boolean;
  /** The merchant's `PAYMENT-REQUIRED` as fetched now, for the phone to decode and run its own policy on. */
  paymentRequired: string;
  /** The one requirement the plane quoted: the phone signs it and echoes it unchanged as the payload's `accepted`. */
  accepted: PaymentRequirements;
  resource: ResourceInfo | null;
}

export interface PayAnswer {
  ok: true;
  receipt: X402ReceiptCardDoc;
  /** Whether the paid response was kept for a `resume` run. */
  resumable: boolean;
  /** The merchant's status on the paid retry. */
  status: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const TX = /^0x[0-9a-fA-F]{64}$/;
const networkOf = (n: string): 'eip155:84532' | 'eip155:8453' => (n === 'eip155:8453' ? 'eip155:8453' : 'eip155:84532');

/** The merchant's reported settlement transaction from `PAYMENT-RESPONSE` (x402 v2 `SettleResponse`), or null. */
export function reportedTxOf(header: string | undefined): string | null {
  if (!header) return null;
  const text = decodeBase64Text(header);
  if (!text) return null;
  try {
    const o = JSON.parse(text) as { success?: unknown; transaction?: unknown };
    return o.success === true && typeof o.transaction === 'string' && TX.test(o.transaction) ? o.transaction.toLowerCase() : null;
  } catch {
    return null;
  }
}

export class PaymentsCore {
  constructor(private readonly deps: PaymentsDeps) {}

  private quoteOf(row: LedgerRow): QuotedRequirement | null {
    try {
      return row.quote ? (JSON.parse(row.quote) as QuotedRequirement) : null;
    } catch {
      return null;
    }
  }

  /** What is left now for an ask (the bot's and the account's, the smaller), excluding `except`'s own hold. */
  private async leftFor(now: number, zone: string | null, except?: string): Promise<{ today: number; week: number }> {
    const bot = leftOf(readLimits(this.deps.sql), botSpent(this.deps.sql, now, zone, except));
    const acct = this.deps.account ? await this.deps.account.left(now, zone, except).catch(() => ({ today: 0, week: 0 })) : null;
    return acct ? { today: Math.min(bot.today, acct.today), week: Math.min(bot.week, acct.week) } : bot;
  }

  /** The executor's step-7 seam for one run (C6.1): true only once the ask is recorded and its hold taken. */
  paymentCheck(runId: string): PaymentCheck {
    return async (res: MainResponse, ctx: { host: string; foundOn: string | null }, ref?: string) => {
      try {
        return await this.recordAsk(runId, res, { ...ctx, ref });
      } catch (err) {
        this.deps.log({ event: 'x402_ask', outcome: 'error', reason: err instanceof Error ? err.name : 'error' });
        return false;
      }
    };
  }

  private async recordAsk(runId: string, res: MainResponse, ctx: { host: string; foundOn: string | null; ref?: string }): Promise<boolean> {
    const d = this.deps;
    if (res.status !== 402 || !ctx.ref || !PAYMENT_REF.test(ctx.ref)) return false;
    const host = forwardHostOf(res.url);
    if (!host) return this.refuse('not_https');
    if (UNFAMILIAR_PAYEE === 'refuse' && PAYEE_SOURCE_DEFAULT === 'found') return this.refuse('unfamiliar_payee');
    const decoded = decodePaymentRequired(res.headers[PAYMENT_REQUIRED_HEADER]);
    if (!decoded.ok) return this.refuse(decoded.reason);
    const now = d.now();
    const zone = await d.zone();
    const left = await this.leftFor(now, zone);
    const max = Math.min(left.today, left.week);
    const chosen = choosePayment(decoded.value, { network: X402_NETWORK, maxAmount: BigInt(max) });
    if (!chosen.ok) return this.refuse(chosen.reason);
    const amount = Number(chosen.choice.amount);
    const ask = { ref: ctx.ref, runId, url: res.url, host, foundOn: ctx.foundOn && ctx.foundOn !== host ? ctx.foundOn : null, network: chosen.choice.requirement.network, amount, quote: JSON.stringify(quotedOf(chosen.choice)), now };
    if (!insertAsk(d.sql, ask, zone)) return this.refuse('over_limit');
    if (d.account && !(await d.account.hold({ ref: ask.ref, agent: d.agentName, amount, now, expiresAt: now + X402_REF_TTL_MS, zone }).catch(() => false))) {
      deleteAsk(d.sql, ask.ref);
      return this.refuse('over_account_limit');
    }
    d.log({ event: 'x402_ask', outcome: 'recorded' });
    return true;
  }

  private refuse(outcome: string): false {
    this.deps.log({ event: 'x402_ask', outcome });
    return false;
  }

  private paymentCard(row: LedgerRow, left: { today: number; week: number }): X402PaymentCardDoc {
    return {
      card: 'x402_payment',
      v: 1,
      agentId: this.deps.agentId,
      ref: row.ref,
      task: null,
      host: row.host,
      foundOn: row.foundOn && row.foundOn !== row.host ? row.foundOn : null,
      payee: PAYEE_SOURCE_DEFAULT,
      amount: usdcText(row.amount),
      token: 'USDC',
      network: networkOf(row.network),
      left: { today: usdcText(left.today), week: usdcText(left.week) },
      firstToMerchant: !paidHostBefore(this.deps.sql, row.host, row.ref),
      expiresAt: iso(row.expiresAt),
    };
  }

  private receiptCard(row: LedgerRow): X402ReceiptCardDoc {
    return {
      card: 'x402_receipt',
      v: 1,
      agentId: this.deps.agentId,
      ref: row.ref,
      host: row.host,
      amount: usdcText(row.amount),
      token: 'USDC',
      network: networkOf(row.network),
      state: row.state === 'settled' ? 'settled' : 'reported',
      at: iso(row.signedAt ?? row.shownAt),
    };
  }

  /** The receipt, or none for a signed row whose paid retry the merchant refused or failed (until the watcher decides). */
  private receiptOrNone(row: LedgerRow): X402ReceiptCardDoc | null {
    return row.state === 'signed' && row.merchantFailed ? null : this.receiptCard(row);
  }

  /** Why an ask cannot be quoted, paid or declined now, or null when it is open. */
  private closed(row: LedgerRow | null, now: number): PaymentError | null {
    if (!row) return 'ref_unknown';
    if (row.state === 'declined') return 'declined';
    if (row.state === 'signed' || row.state === 'settled') return 'ref_used';
    if (row.state === 'expired' || row.expiresAt <= now) return 'ref_expired';
    return null;
  }

  /** The ask's card now: the payment card while open, the receipt once signed, none once declined or expired. */
  async card(ref: string): Promise<PaymentView | PaymentError> {
    await this.sweep();
    const row = readLedgerRow(this.deps.sql, ref);
    if (!row) return 'ref_unknown';
    const now = this.deps.now();
    if (row.state === 'shown' || row.state === 'quoted') {
      const left = await this.leftFor(now, await this.deps.zone(), row.ref);
      return { state: row.state, card: this.paymentCard(row, left), resumable: false };
    }
    if (row.state === 'signed' || row.state === 'settled') return { state: row.state, card: this.receiptOrNone(row), resumable: row.paidSealed != null };
    return { state: row.state, card: null, resumable: false };
  }

  /** The re-quote at Pay (C6.4). */
  async quote(ref: string): Promise<QuoteAnswer | PaymentError> {
    const d = this.deps;
    await this.sweep();
    const now = d.now();
    const row = readLedgerRow(d.sql, ref);
    const no = this.closed(row, now);
    if (no || !row) return no ?? 'ref_unknown';
    if (!d.forwarder) return 'x402_unavailable';
    if (forwardHostOf(row.url) !== row.host) return 'quote_refused';
    const q = await d.forwarder.quote(row.url);
    if (!q.ok) {
      d.log({ event: 'x402_quote', outcome: q.reason });
      return q.reason === 'not_402' ? 'not_402' : q.reason === 'unavailable' ? 'x402_unavailable' : 'quote_refused';
    }
    if (q.host !== row.host) return 'host_changed';
    const decoded = decodePaymentRequired(q.paymentRequired);
    if (!decoded.ok) return 'policy_refused';
    const zone = await d.zone();
    const left = await this.leftFor(now, zone, ref);
    const chosen = choosePayment(decoded.value, { network: X402_NETWORK, maxAmount: BigInt(Math.min(left.today, left.week)) });
    if (!chosen.ok) {
      d.log({ event: 'x402_quote', outcome: chosen.reason });
      return chosen.reason === 'amount_over_limit' ? 'over_limit' : 'policy_refused';
    }
    const fresh = quotedOf(chosen.choice);
    const before = this.quoteOf(row);
    const changed = !before || before.amount !== fresh.amount || before.payTo !== fresh.payTo || before.network !== fresh.network || before.asset !== fresh.asset;
    const amount = Number(chosen.choice.amount);
    const freshJson = JSON.stringify(fresh);
    if (!requoteAsk(d.sql, ref, amount, freshJson, now, zone)) return 'over_limit';
    if (d.account && !(await d.account.hold({ ref, agent: d.agentName, amount, now, expiresAt: row.expiresAt, zone }).catch(() => false))) {
      // Conditional: a pay() or decline() that ran during the hold's await is never undone (C6.2).
      restoreAsk(d.sql, row, freshJson);
      return 'over_account_limit';
    }
    const updated = readLedgerRow(d.sql, ref)!;
    // A pay() or decline() that ran during the hold's await: this re-quote is no longer the row's.
    if (updated.state !== 'quoted' || updated.quote !== freshJson) return this.closed(updated, now) ?? 'not_quoted';
    d.log({ event: 'x402_quote', outcome: 'ok', changed });
    return {
      ok: true,
      card: this.paymentCard(updated, left),
      changed,
      paymentRequired: q.paymentRequired,
      accepted: chosen.choice.requirement,
      resource: decoded.value.resource ?? null,
    };
  }

  /** The payment the phone signed (C6.5). `account` is the session's account: the payer must be it. */
  async pay(ref: string, account: string, paymentSignature: string): Promise<PayAnswer | { error: PaymentError; reason?: SignedRefusal }> {
    const d = this.deps;
    const now = d.now();
    const row = readLedgerRow(d.sql, ref);
    const no = this.closed(row, now);
    if (no || !row) return { error: no ?? 'ref_unknown' };
    if (row.state !== 'quoted' || row.quotedAt == null) return { error: 'not_quoted' };
    if (!d.forwarder) return { error: 'x402_unavailable' };
    const quote = this.quoteOf(row);
    if (!quote) return { error: 'not_quoted' };
    const checked = checkSignedPayment(paymentSignature, quote, account, Math.floor(now / 1000));
    if (!checked.ok) {
      d.log({ event: 'x402_pay', outcome: 'mismatch', reason: checked.reason });
      return { error: 'payment_mismatch', reason: checked.reason };
    }
    if (forwardHostOf(row.url) !== row.host) return { error: 'quote_refused' };
    // Used once: from here the authorization counts as spent until it lapses unused or is seen used (rule 3).
    if (!markSigned(d.sql, ref, { now, validBefore: checked.payment.validBefore, nonce: checked.payment.nonce, payer: checked.payment.from })) return { error: 'ref_used' };
    await d.account?.mark(ref, 'signed', now).catch(() => undefined);
    const r = await d.forwarder.retry(row.url, paymentSignature);
    // A refusal or failure after signing: still spent until the watcher decides (rule 3), but no "reported" receipt.
    if (!r.ok) {
      markMerchantFailed(d.sql, ref);
      d.log({ event: 'x402_pay', outcome: r.reason });
      return { error: r.reason === 'payment_refused' ? 'payment_refused' : 'merchant_failed' };
    }
    if (r.status < 200 || r.status >= 300) {
      markMerchantFailed(d.sql, ref);
      d.log({ event: 'x402_pay', outcome: 'merchant_status', status: r.status });
      return { error: 'merchant_failed' };
    }
    const text = redactText(r.body).slice(0, PAID_TEXT_MAX_CHARS);
    const sealed = text.trim() ? await d.seal(JSON.stringify({ host: row.host, text })) : null;
    setReported(d.sql, ref, reportedTxOf(r.paymentResponse), sealed);
    d.log({ event: 'x402_pay', outcome: 'paid' });
    return { ok: true, receipt: this.receiptCard(readLedgerRow(d.sql, ref)!), resumable: sealed != null, status: r.status };
  }

  async decline(ref: string): Promise<true | PaymentError> {
    const now = this.deps.now();
    const row = readLedgerRow(this.deps.sql, ref);
    const no = this.closed(row, now);
    if (no) return no;
    declineAsk(this.deps.sql, ref, now);
    await this.deps.account?.mark(ref, 'declined').catch(() => undefined);
    this.deps.log({ event: 'x402_decline' });
    return true;
  }

  /** The paid response for a `resume` run, redacted when it was kept; null when there is none. */
  async resumeInput(ref: string): Promise<{ host: string; text: string } | null> {
    const row = readLedgerRow(this.deps.sql, ref);
    if (!row?.paidSealed || (row.state !== 'signed' && row.state !== 'settled')) return null;
    const opened = await this.deps.open(row.paidSealed);
    if (!opened) return null;
    try {
      const o = JSON.parse(opened) as { host?: unknown; text?: unknown };
      return typeof o.host === 'string' && typeof o.text === 'string' ? { host: o.host, text: o.text } : null;
    } catch {
      return null;
    }
  }

  /** A `resume` run read the paid response: it is not kept after. */
  consumeResume(ref: string): void {
    clearPaid(this.deps.sql, ref);
  }

  /** Expire lapsed holds; ask the watcher about signed rows (C6.7). Never throws. */
  async sweep(): Promise<void> {
    const d = this.deps;
    const now = d.now();
    for (const ref of expireHolds(d.sql, now)) await d.account?.mark(ref, 'expired').catch(() => undefined);
    if (!d.watcher) return;
    for (const row of signedRows(d.sql)) {
      if (!row.nonce || !row.payer) continue;
      const token = PINNED_USDC[row.network];
      if (!token) continue;
      const seen = await d.watcher.used(token.asset, row.payer as Address, row.nonce as Hex).catch(() => null);
      if (!seen) continue;
      if (seen.used) {
        markSettled(d.sql, row.ref, seen.tx ?? row.reportedTx);
        await d.account?.mark(row.ref, 'settled').catch(() => undefined);
      } else if (row.validBefore != null && row.validBefore * 1000 < now) {
        markExpired(d.sql, row.ref);
        await d.account?.mark(row.ref, 'expired').catch(() => undefined);
      }
    }
  }

  /** The bot's limits and what is left, as decimal USDC strings, and the account's cap when there is one. */
  async limits(): Promise<LimitsView> {
    await this.sweep();
    const now = this.deps.now();
    const zone = await this.deps.zone();
    const l = readLimits(this.deps.sql);
    const left = leftOf(l, botSpent(this.deps.sql, now, zone));
    const acct = this.deps.account ? await this.deps.account.left(now, zone).catch(() => null) : null;
    return {
      daily: usdcText(l.daily),
      weekly: usdcText(l.weekly),
      left: { today: usdcText(left.today), week: usdcText(left.week) },
      account:
        X402_ACCOUNT_LIMITS && acct
          ? { daily: usdcText(X402_ACCOUNT_LIMITS.daily), weekly: usdcText(X402_ACCOUNT_LIMITS.weekly), left: { today: usdcText(acct.today), week: usdcText(acct.week) } }
          : null,
    };
  }

  async setLimits(l: Limits): Promise<LimitsView | 'bad_limits'> {
    if (!validLimits(l)) return 'bad_limits';
    writeLimits(this.deps.sql, l, this.deps.now());
    this.deps.log({ event: 'x402_limits_set' });
    return this.limits();
  }

  /** The bot's recent asks as their cards, newest first (declined and expired ones without a card). */
  async list(limit = 20): Promise<{ ref: string; state: LedgerState; card: X402PaymentCardDoc | X402ReceiptCardDoc | null }[]> {
    await this.sweep();
    const now = this.deps.now();
    const zone = await this.deps.zone();
    const out = [];
    for (const row of listLedger(this.deps.sql, limit)) {
      const card =
        row.state === 'shown' || row.state === 'quoted'
          ? this.paymentCard(row, await this.leftFor(now, zone, row.ref))
          : row.state === 'signed' || row.state === 'settled'
            ? this.receiptOrNone(row)
            : null;
      out.push({ ref: row.ref, state: row.state, card });
    }
    return out;
  }
}

export interface LimitsView {
  daily: string;
  weekly: string;
  left: { today: string; week: string };
  account: { daily: string; weekly: string; left: { today: string; week: string } } | null;
}
