// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * CDP Headless Onramp's embedded orders (workspace decision 0103 rule 9,
 * `cdp-onramp`): a US individual buys USDC on Base by card, and Coinbase hosts
 * every screen. It is a card ramp and never a KYC result (0103 question 19).
 *
 * - **Embedded orders only.** The request carries no phone, email, code,
 *   verification time or IP, and an answer that is not an embedded order is
 *   refused. `userAuthToken` is never read or sent: it skips the codes only for
 *   "the same wallet", and every purchase goes to a fresh address.
 * - **No card by accident.** A `partnerUserRef` without the `sandbox-` prefix
 *   is refused here, whatever the caller does, unless `live`: `ENVIRONMENT` is
 *   `production` and `CDP_ONRAMP_LIVE` is `"true"`. Test orders run on the
 *   Live API with a production key; CDP's Sandbox environment does not apply.
 * - **A cap** on what the card pays, fees included (the founder, 2026-11-30):
 *   US$250 where a real card can be charged, US$25 everywhere else, by this
 *   plane's mode and never by the request (`onrampCapCents`): on the request,
 *   on the quote, and on the order's answer before its link leaves here. Without
 *   the link nobody can pay. The day's dollars (`onrampDayCents`) follow the same
 *   mode; `store.ts` counts them.
 * - **A quote first** (`isQuote: true`; the founder, 2026-12-01): the order's
 *   own request, which makes nothing (Coinbase's reference and its Headless
 *   Onramp overview, read 2026-12-01: pricing fields only, no link). Coinbase binds no order to
 *   it, so the order's total is checked again. The destination is proven before
 *   either names it.
 * - **Two paths**, `POST /v2/onramp/orders` and `GET /v2/onramp/orders/{id}`,
 *   on CDP's one host. A create is never resent: CDP documents no idempotency
 *   key for it, and a lost one is an unpaid order nobody has the link of.
 */

import { CdpKeyError } from '../cdp/auth.js';
import { CdpApiError } from '../cdp/client.js';
import { cdpErrorOf, cdpRest, type CdpAnswer } from '../cdp/rest.js';

export const CDP_ONRAMP_BASE = 'https://api.cdp.coinbase.com/platform';
export const CDP_ONRAMP_TIMEOUT_MS = 15_000;
/** What a card may pay for one order, fees included: US$250 where a real one can be charged, US$25 everywhere else. */
export const ONRAMP_LIVE_CAP_CENTS = 25_000;
export const ONRAMP_TEST_CAP_CENTS = 2_500;
/** What cards may pay across the orders a person opens in 24 hours, fees included (the founder, 2026-12-01), by the same mode. */
export const ONRAMP_LIVE_DAY_CENTS = 75_000;
export const ONRAMP_TEST_DAY_CENTS = 7_500;
/** Coinbase's own minimum, about US$1. */
export const ONRAMP_MIN_CENTS = 100;
export const SANDBOX_PREFIX = 'sandbox-';

const ORDER_ID = /^[a-f0-9-]{36}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CODE = /^[a-z0-9_]{1,64}$/;

/** Whether a reference as sent is a test order's: Coinbase charges no card for it. */
export const isTestRef = (ref: string) => ref.startsWith(SANDBOX_PREFIX);

export type OnrampStatus = 'verification' | 'payment' | 'processing' | 'completed' | 'failed';

const STATUS: Readonly<Record<string, OnrampStatus>> = {
  ONRAMP_ORDER_STATUS_PENDING_AUTH: 'verification',
  ONRAMP_ORDER_STATUS_PENDING_VERIFICATION: 'verification',
  ONRAMP_ORDER_STATUS_PENDING_PAYMENT: 'payment',
  ONRAMP_ORDER_STATUS_PROCESSING: 'processing',
  ONRAMP_ORDER_STATUS_COMPLETED: 'completed',
  ONRAMP_ORDER_STATUS_FAILED: 'failed',
};

export type OnrampPaymentMethod = 'apple_pay' | 'google_pay';
export const ONRAMP_PAYMENT_METHODS: readonly OnrampPaymentMethod[] = ['apple_pay', 'google_pay'];
const METHOD: Readonly<Record<OnrampPaymentMethod, string>> = { apple_pay: 'GUEST_CHECKOUT_APPLE_PAY', google_pay: 'GUEST_CHECKOUT_GOOGLE_PAY' };
const TEST_PARAM: Readonly<Record<OnrampPaymentMethod, string>> = { apple_pay: 'useApplePaySandbox', google_pay: 'useGooglePaySandbox' };

export interface OnrampConfig {
  apiKeyId: string;
  apiKeySecret: string;
  /** Whether a real card may be charged; false sends test orders only. */
  live: boolean;
  /** The subscription's secrets, so a rotation overlaps. */
  webhookSecrets: string[];
}

export interface OnrampEnv {
  ENVIRONMENT?: string;
  CDP_ONRAMP_API_KEY_ID?: string;
  CDP_ONRAMP_API_KEY_SECRET?: string;
  CDP_ONRAMP_LIVE?: string;
  CDP_ONRAMP_WEBHOOK_SECRET?: string;
}

/** The client's configuration, or null while its key is unset. */
export function onrampConfigOf(env: OnrampEnv): OnrampConfig | null {
  const apiKeyId = env.CDP_ONRAMP_API_KEY_ID?.trim();
  const apiKeySecret = env.CDP_ONRAMP_API_KEY_SECRET?.trim();
  if (!apiKeyId || !apiKeySecret) return null;
  return {
    apiKeyId,
    apiKeySecret,
    live: env.ENVIRONMENT === 'production' && env.CDP_ONRAMP_LIVE === 'true',
    webhookSecrets: (env.CDP_ONRAMP_WEBHOOK_SECRET ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

/** The cap of the plane's own mode: the low one for anything but exactly live. */
export function onrampCapCents(config: Pick<OnrampConfig, 'live'>): number {
  return config.live === true ? ONRAMP_LIVE_CAP_CENTS : ONRAMP_TEST_CAP_CENTS;
}

/** The day's dollars of the plane's own mode: the low ones for anything but exactly live. */
export function onrampDayCents(config: Pick<OnrampConfig, 'live'>): number {
  return config.live === true ? ONRAMP_LIVE_DAY_CENTS : ONRAMP_TEST_DAY_CENTS;
}

/** A refusal of the request, with CDP's error type when it was CDP's. Never its message. */
export class OnrampRefusal extends Error {
  constructor(
    readonly code: 'over_cap' | 'provider_refused',
    readonly detail?: string,
    /** Whether Coinbase had made the order when we refused it, its total known and its link dropped. */
    readonly made = false,
  ) {
    super(code);
    this.name = 'OnrampRefusal';
  }
}

/** CDP answered something that is not the order asked for: its link is never shown. The message is ours. */
export class OnrampAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OnrampAnswerError';
  }
}

/** Whole cents of a USDC amount written with at most two decimals, within Coinbase's minimum and the cap given; null otherwise. */
export function purchaseCents(v: unknown, capCents: number): number | null {
  const m = typeof v === 'string' ? /^(\d{1,4})(?:\.(\d{1,2}))?$/.exec(v) : null;
  if (!m) return null;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return cents >= ONRAMP_MIN_CENTS && cents <= capCents ? cents : null;
}

/** A decimal string in millionths, or null. */
function micros(v: unknown): number | null {
  const m = typeof v === 'string' ? /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(v) : null;
  return m ? Number(m[1]) * 1_000_000 + Number((m[2] ?? '').padEnd(6, '0')) : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export interface OnrampCreate {
  partnerUserRef: string;
  /** The proven funding address. */
  destination: string;
  /** Whole cents of USDC. */
  cents: number;
  paymentMethod: OnrampPaymentMethod;
  locale?: string;
}

export interface OnrampOrder {
  orderId: string;
  status: OnrampStatus;
}

export interface OnrampCreated extends OnrampOrder {
  paymentLink: string;
  /** USDC, and what the card pays in USD, fees included. */
  purchaseAmount: string;
  paymentTotal: string;
  /** The same total in cents, a part of one counted whole. */
  totalCents: number;
}

export interface OnrampClient {
  /** What the card would pay, fees included, in cents, a part of one counted whole. Makes no order. */
  quote(input: OnrampCreate): Promise<{ totalCents: number }>;
  create(input: OnrampCreate): Promise<OnrampCreated>;
  /** The order, or null when CDP has none of that id. `partnerUserRef` is the reference it was sent with, whatever the mode is now. */
  read(orderId: string, partnerUserRef: string): Promise<OnrampOrder | null>;
}

export interface OnrampClientOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

function orderOf(v: unknown): Record<string, unknown> & OnrampOrder {
  const order = isRecord(v) ? v.order : undefined;
  if (!isRecord(order) || typeof order.orderId !== 'string' || !ORDER_ID.test(order.orderId)) throw new OnrampAnswerError('no order id');
  const status = typeof order.status === 'string' && Object.hasOwn(STATUS, order.status) ? STATUS[order.status] : undefined;
  if (!status) throw new OnrampAnswerError('an order status CDP does not document');
  return { ...order, orderId: order.orderId, status };
}

export function createOnrampClient(config: OnrampConfig, options: OnrampClientOptions = {}): OnrampClient {
  const call = cdpRest({ apiKeyId: config.apiKeyId, apiKeySecret: config.apiKeySecret, baseUrl: CDP_ONRAMP_BASE, timeoutMs: options.timeoutMs ?? CDP_ONRAMP_TIMEOUT_MS, fetch: options.fetch, now: options.now });

  /** An answer's refusal: the person's or the request's by type, anything else the provider's fault. */
  function refuse(answer: CdpAnswer): never {
    const err = cdpErrorOf(answer);
    // CDP answers a person's own limits under 429 too: trying again cannot help, unlike its rate limit.
    const limit = answer.status === 429 && err.errorType.startsWith('guest_transaction_');
    if (answer.status === 400 || limit) throw new OnrampRefusal('provider_refused', CODE.test(err.errorType) ? err.errorType : undefined);
    throw err;
  }

  const capCents = onrampCapCents(config);

  function checkRef(ref: string): void {
    if (!config.live && !isTestRef(ref)) throw new OnrampAnswerError('only test orders here');
    if (config.live && isTestRef(ref)) throw new OnrampAnswerError('no test order on a live plane');
  }

  const purchaseAmountOf = (cents: number) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;

  /** The order's request, or its quote's: one body, so the two cannot differ but in `isQuote`. */
  async function ask(input: OnrampCreate, isQuote: boolean): Promise<CdpAnswer> {
    checkRef(input.partnerUserRef);
    if (!ADDRESS.test(input.destination)) throw new OnrampAnswerError('a destination is an EVM address');
    if (!Number.isSafeInteger(input.cents) || input.cents < ONRAMP_MIN_CENTS || input.cents > capCents) throw new OnrampRefusal('over_cap');
    const answer = await call('POST', '/v2/onramp/orders', {
      partnerUserRef: input.partnerUserRef,
      destinationAddress: input.destination,
      destinationNetwork: 'base',
      purchaseCurrency: 'USDC',
      purchaseAmount: purchaseAmountOf(input.cents),
      paymentCurrency: 'USD',
      paymentMethod: METHOD[input.paymentMethod],
      isQuote,
      ...(input.locale ? { locale: input.locale } : {}),
    });
    if (answer.status >= 400) refuse(answer);
    return answer;
  }

  return {
    async quote(input) {
      const answer = await ask(input, true);
      const order = isRecord(answer.parsed) ? answer.parsed.order : undefined;
      if (!isRecord(order)) throw new OnrampAnswerError('no quote');
      // A quote carries no link: with one it may be an order, and its link goes nowhere.
      if (isRecord(answer.parsed) && answer.parsed.paymentLink != null) throw new OnrampAnswerError('a quote with a link');
      const is = (k: string, want: string) => typeof order[k] === 'string' && (order[k] as string).toLowerCase() === want.toLowerCase();
      // Only the pricing fields are documented for a quote: those are required, the rest must not disagree.
      if (!is('purchaseCurrency', 'USDC') || !is('paymentCurrency', 'USD')) throw new OnrampAnswerError('a quote for something else than asked');
      for (const [k, want] of [['destinationAddress', input.destination], ['destinationNetwork', 'base']] as const) {
        if (order[k] != null && !is(k, want)) throw new OnrampAnswerError('a quote for something else than asked');
      }
      if (order.partnerUserRef != null && order.partnerUserRef !== input.partnerUserRef) throw new OnrampAnswerError('a quote under another reference');
      const bought = micros(order.purchaseAmount);
      const total = micros(order.paymentTotal);
      if (bought === null || total === null || bought !== input.cents * 10_000) throw new OnrampAnswerError('a quote of another amount');
      if (total > capCents * 10_000) throw new OnrampRefusal('over_cap', 'quote');
      return { totalCents: Math.ceil(total / 10_000) };
    },

    async create(input) {
      const answer = await ask(input, false);
      const purchaseAmount = purchaseAmountOf(input.cents);
      const order = orderOf(answer.parsed);

      // Everything the person is about to pay for, against what was asked, before the link leaves.
      const is = (k: string, want: string) => typeof order[k] === 'string' && (order[k] as string).toLowerCase() === want.toLowerCase();
      if (!is('destinationAddress', input.destination) || !is('destinationNetwork', 'base') || !is('purchaseCurrency', 'USDC') || !is('paymentCurrency', 'USD')) {
        throw new OnrampAnswerError('an order for something else than asked');
      }
      if (order.partnerUserRef !== undefined && order.partnerUserRef !== input.partnerUserRef) throw new OnrampAnswerError('an order under another reference');
      const bought = micros(order.purchaseAmount);
      const total = micros(order.paymentTotal);
      if (bought === null || total === null || bought !== input.cents * 10_000) throw new OnrampAnswerError('an order of another amount');
      if (total > capCents * 10_000) throw new OnrampRefusal('over_cap', 'total', true);

      const link = isRecord(answer.parsed) ? answer.parsed.paymentLink : undefined;
      if (!isRecord(link) || link.paymentLinkType !== 'PAYMENT_LINK_TYPE_EMBEDDED_ORDER' || typeof link.url !== 'string') throw new OnrampAnswerError('no embedded-order link');
      let url: URL;
      try {
        url = new URL(link.url);
      } catch {
        throw new OnrampAnswerError('a link that is no URL');
      }
      if (url.protocol !== 'https:' || url.host !== 'pay.coinbase.com' || url.username || url.password) throw new OnrampAnswerError('a link off pay.coinbase.com');
      // The fake payment sheet, for a test order.
      if (!config.live) url.searchParams.set(TEST_PARAM[input.paymentMethod], 'true');
      return { orderId: order.orderId, status: order.status, paymentLink: url.toString(), purchaseAmount, paymentTotal: String(order.paymentTotal), totalCents: Math.ceil(total / 10_000) };
    },

    async read(orderId, partnerUserRef) {
      if (!ORDER_ID.test(orderId)) return null;
      const answer = await call('GET', `/v2/onramp/orders/${orderId}`);
      if (answer.status === 404) return null;
      if (answer.status >= 400) throw cdpErrorOf(answer);
      const order = orderOf(answer.parsed);
      if (order.orderId !== orderId) throw new OnrampAnswerError('another order than the one asked for');
      if (order.partnerUserRef !== undefined && order.partnerUserRef !== partnerUserRef) throw new OnrampAnswerError('an order under another reference');
      return { orderId, status: order.status };
    },
  };
}

/**
 * Whether a failed create certainly made no order: refused before it was sent
 * (our key unreadable too), or by Coinbase with a 4xx. A timeout (a 408 too), a conflict (409: there may
 * be an order), a lost answer, a redirect, a 5xx, and an order made and then
 * refused here are all no.
 */
export function noOrderMade(err: unknown): boolean {
  if (err instanceof OnrampRefusal) return !err.made;
  if (err instanceof CdpKeyError) return true;
  return err instanceof CdpApiError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 409;
}

/** A failure's name for a log line: ours, or CDP's status and type, never a message or a value. */
export function onrampErrorName(err: unknown): string {
  if (err instanceof OnrampAnswerError) return `answer: ${err.message}`;
  if (err instanceof CdpApiError) return `cdp_${err.status}_${CODE.test(err.errorType) ? err.errorType : 'error'}`;
  return err instanceof Error ? err.name : typeof err;
}
