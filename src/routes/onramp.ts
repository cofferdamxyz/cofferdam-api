// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `/v1/onramp/*`: CDP Headless Onramp's embedded orders (workspace decision
 * 0103 rule 9, `cdp-onramp`), a card ramp for a US individual: USDC on Base to
 * a fresh funding address of their own. **Never a KYC result** (0103 question
 * 19): nothing here reaches a KYC record or a checkpoint. A 404 unless
 * `ONRAMP_ENABLED` is exactly `"true"` (off in `wrangler.jsonc`).
 *
 *   POST /v1/onramp/orders          slow   { account, destination, proof, purchaseAmount, paymentMethod, locale? }
 *   POST /v1/onramp/link            fast   { account }                 what the phone signs beside its own fields
 *   POST /v1/onramp/orders/status   fast   { account, orderId }
 *   POST /v1/onramp/webhooks/cdp           Coinbase's, signed; GET and HEAD answer 200
 *
 * The gate is `deviceGate.ts`. Coinbase collects the phone, the email, the
 * codes and the identity step on its own pages: a body that carries one is
 * refused by name. `destination` counts for nothing until `proof` shows it is
 * an address under the caller's handle (`ramp/verifier.ts`, the ramp-link statement of decision 0100
 * rule 5). That lane is shut today, so an order answers
 * `503 destination_proof_unbuilt` before any call to Coinbase, except a test
 * order to the session's own account on a staging plane with
 * `RAMP_CANONICAL_TEST`, where no `proof` is sent.
 *
 * Outside a production plane with `CDP_ONRAMP_LIVE` every order is a test one,
 * which charges no card, and says so (`test: true`). A person opens at most
 * `ONRAMP_DAILY_ORDERS` in 24 hours, and the cards pay at most `onrampDayCents`
 * across them (`429 daily_limit`, its `detail` `orders` or `amount`, or
 * `total` for an order Coinbase made whose link is withheld: its place is
 * spent and its dollars are not). Each order is quoted first (`isQuote`), at
 * most `ONRAMP_DAILY_QUOTES` times in 24 hours (`quotes`), and a quote over the
 * cap (`422 over_cap`, `quote`) or the day costs a quote and the statement. An
 * order is counted at its card total and recorded before its link is
 * answered. A log line carries the operation and a code,
 * never an account, an address, an amount, an order or a link.
 */

import { rootRefusal } from '../services/accountSuccession.js';
import { Hono, type Context } from 'hono';
import { getAddress, isAddress, zeroAddress, type Address } from 'viem';

import type { Env } from '../env.js';
import { verifyCdpSignature } from '../services/activityStore.js';
import { checkOnChainAuthority } from '../services/authorityCheck.js';
import { createAuthorityMemo } from '../services/chat/authorityMemo.js';
import { createOnrampClient, isTestRef, noOrderMade, ONRAMP_PAYMENT_METHODS, onrampConfigOf, onrampErrorName, onrampCapCents, onrampDayCents, OnrampRefusal, purchaseCents, SANDBOX_PREFIX, type OnrampClient, type OnrampConfig, type OnrampPaymentMethod } from '../services/onramp/client.js';
import { onrampEnabled, onrampIdentityOf, onrampStoreOf, type OnrampStore } from '../services/onramp/config.js';
import { isCanonicalTest, rampPersonOf, rampVerifierOf, type RampClaim, type RampVerifier } from '../services/ramp/verifier.js';
import type { SessionTier } from '../services/sessionAttestation.js';
import { admitDevice, cappedText, isLocale, overLimit, rateLimited, type AdmittedDevice, type DeviceGateDeps } from './deviceGate.js';

export interface OnrampRouteDeps extends DeviceGateDeps {
  store(env: Env): OnrampStore | null;
  client(config: OnrampConfig): OnrampClient;
  destination(env: Env): Promise<RampVerifier | null>;
}

export const defaultOnrampRouteDeps: OnrampRouteDeps = {
  now: () => Date.now(),
  authorityCheck: (env, att) => checkOnChainAuthority(att, env),
  authorityMemo: createAuthorityMemo(),
  store: onrampStoreOf,
  client: (config) => createOnrampClient(config),
  destination: rampVerifierOf,
};

type OnrampContext = Context<{ Bindings: Env }>;

/** The work's own answer, the Worker kept alive for it when there is a context (Hono throws without one, as in the tests). */
function finished(c: OnrampContext, work: Promise<Response>): Promise<Response> {
  let ctx: { waitUntil(p: Promise<unknown>): void } | null = null;
  try {
    ctx = c.executionCtx;
  } catch {
    // No context to keep.
  }
  ctx?.waitUntil(work.then(() => undefined, () => undefined));
  return work;
}

export const ONRAMP_MAX_BODY = 8 * 1024;
export const ONRAMP_MAX_WEBHOOK = 64 * 1024;

/** What CDP's standard flow and its limits upgrade take of a person: never ours to receive. */
export const ONRAMP_REFUSED_FIELDS = [
  'phoneNumber', 'phone', 'email', 'ssn', 'ssnLast4', 'fullSsn', 'dateOfBirth', 'dob', 'firstName', 'lastName', 'name',
  'phoneNumberVerifiedAt', 'agreementAcceptedAt', 'smsVerificationId', 'emailVerificationId', 'userAuthToken', 'partnerUserRef', 'clientIp',
] as const;

/** The ramp's name in the statement, and the chain its money lands on. */
export const ONRAMP_PROVIDER = 'cdp-onramp';
export const ONRAMP_CHAIN_ID = 8453;

const ORDER_ID = /^[a-f0-9-]{36}$/;
const EVENT = /^onramp\.transaction\.(?:created|updated|success|failed)$/;

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify({ kind: 'onramp', ...fields }));
const errorName = (err: unknown) => (err instanceof Error ? err.name : typeof err);

const partnerRef = (config: OnrampConfig, ref: string) => (config.live ? ref : `${SANDBOX_PREFIX}${ref}`);

export function createOnrampRoutes(deps: OnrampRouteDeps = defaultOnrampRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();

  routes.use('*', async (c, next) => {
    if (!onrampEnabled(c.env)) return c.json({ ok: false, error: 'not_found' }, 404);
    c.header('cache-control', 'no-store');
    return next();
  });

  routes.onError((err, c) => {
    log({ op: 'unhandled', error: errorName(err) });
    return c.json({ ok: false, error: 'internal_error' }, 500);
  });

  const unavailable = (c: OnrampContext, op: string, err: unknown) => {
    log({ op, error: onrampErrorName(err) });
    return c.json({ ok: false, error: 'onramp_unavailable' }, 503);
  };

  interface Admitted extends AdmittedDevice {
    identity: string;
    store: OnrampStore;
    config: OnrampConfig;
  }

  async function admit(c: OnrampContext, tier: SessionTier, keys: readonly string[]): Promise<Admitted | Response> {
    const admitted = await admitDevice(c, deps, {
      family: 'onramp',
      globalLimit: c.env.ONRAMP_GLOBAL_RL,
      ipLimit: c.env.ONRAMP_IP_RL,
      accountLimit: tier === 'slow' ? c.env.ONRAMP_WRITE_RL : c.env.ONRAMP_RL,
      accountKey: tier === 'slow' ? 'onramp-write' : 'onramp',
      maxBody: ONRAMP_MAX_BODY,
      keys,
      refused: ONRAMP_REFUSED_FIELDS,
      tier,
    });
    if (admitted instanceof Response) return admitted;
    const store = deps.store(c.env);
    if (!store) return c.json({ ok: false, error: 'onramp_unprovisioned' }, 503);
    const config = onrampConfigOf(c.env);
    // The identity keys on the account's root (workspace decision 0114).
    const moved = await rootRefusal(c.env, admitted.account);
    if (moved) return c.json(moved.body, moved.status);
    const identity = await onrampIdentityOf(c.env, admitted.account);
    if (!config || !identity) return c.json({ ok: false, error: 'onramp_unconfigured' }, 503);
    return { ...admitted, identity, store, config };
  }

  routes.post('/orders', async (c) => {
    const a = await admit(c, 'slow', ['destination', 'proof', 'purchaseAmount', 'paymentMethod', 'locale']);
    if (a instanceof Response) return a;
    const { destination: to, proof, purchaseAmount, paymentMethod, locale } = a.body;
    if (typeof to !== 'string' || !isAddress(to) || !ONRAMP_PAYMENT_METHODS.includes(paymentMethod as OnrampPaymentMethod) || (locale !== undefined && !isLocale(locale))) {
      return c.json({ ok: false, error: 'bad_request' }, 400);
    }
    const cents = purchaseCents(purchaseAmount, onrampCapCents(a.config));
    if (cents === null) return c.json({ ok: false, error: 'bad_amount' }, 400);
    const destination = getAddress(to);
    if (destination === zeroAddress) return c.json({ ok: false, error: 'bad_destination' }, 400);

    // Kept running past a caller who drops, for as long as the platform allows: a place it does not end in time counts, the safe side.
    return finished(c, openOrder(c, a, { destination, proof, cents, paymentMethod: paymentMethod as OnrampPaymentMethod, locale: locale as string | undefined }));
  });

  interface Asked {
    destination: Address;
    proof: unknown;
    cents: number;
    paymentMethod: OnrampPaymentMethod;
    locale: string | undefined;
  }

  /** The day's limit, and when there is room as the places stand now for what was asked (before the quote, the purchase without its fees). */
  function dailyLimit(c: OnrampContext, detail: 'orders' | 'amount' | 'quotes' | 'total', retryAt: number): Response {
    log({ op: 'create', refused: 'daily_limit', detail });
    c.header('retry-after', String(Math.max(1, Math.ceil((retryAt - deps.now()) / 1000))));
    return c.json({ ok: false, error: 'daily_limit', detail }, 429);
  }

  async function openOrder(c: OnrampContext, a: Admitted, { destination, proof, cents, paymentMethod, locale }: Asked): Promise<Response> {
    /** The place to give back: none while nothing is held, or once Coinbase may have made the order. */
    let held: string | null = null;
    let slot: string | null = null;
    let asked = false;
    try {
      const verifier = await deps.destination(c.env);
      if (!verifier) {
        log({ op: 'create', refused: 'destination_proof_unbuilt' });
        return c.json({ ok: false, error: 'destination_proof_unbuilt' }, 503);
      }
      const ref = partnerRef(a.config, await a.store.ref(a.identity));
      const claim: RampClaim = { provider: ONRAMP_PROVIDER, providerRef: ref, account: a.account, destination, chainId: ONRAMP_CHAIN_ID, test: isTestRef(ref), proof, now: deps.now() };
      // Never the canonical account (decision 0059), whatever a verifier says, but for the staging lane.
      if (destination === a.account && !isCanonicalTest(c.env, claim)) return c.json({ ok: false, error: 'bad_destination' }, 400);
      // Before the proof, so a day already full spends no statement and asks no quote. It holds nothing.
      const dayCents = onrampDayCents(a.config);
      const full = await a.store.noRoom(a.identity, cents, dayCents);
      if (full) return dailyLimit(c, full.over, full.retryAt);
      const verdict = await verifier.verify(claim);
      if (verdict.proven !== true) {
        log({ op: 'create', refused: 'destination_not_proven', detail: verdict.reason });
        return verdict.reason === 'unbuilt' ? c.json({ ok: false, error: 'destination_proof_unbuilt' }, 503) : c.json({ ok: false, error: 'destination_not_proven', detail: verdict.reason }, 403);
      }
      const client = deps.client(a.config);
      const asking = { partnerUserRef: ref, destination, cents, paymentMethod, ...(locale === undefined ? {} : { locale }) };
      // Counted before Coinbase is asked, whatever it answers, unless a limit filled meanwhile.
      const filled = await a.store.takeQuote(a.identity, cents, dayCents);
      if (filled) return dailyLimit(c, filled.over, filled.retryAt);
      // The card's total with fees, before there is an order: a refusal here, or none to read, has cost a quote and the statement.
      const quote = await client.quote(asking);
      // The day's room is looked at again and taken in one step, at that total, so two quoted at once pass on no same dollar.
      const place = await a.store.take(a.identity, Math.max(cents, quote.totalCents), dayCents);
      if (!('slot' in place)) return dailyLimit(c, place.over, place.retryAt);
      held = slot = place.slot;
      asked = true;
      const order = await client.create(asking);
      held = null;
      // The order's own total, which the quote does not bind. Over the day's dollars, the link stays here, so nobody can pay.
      const settled = await a.store.settle(place.slot, order.totalCents, dayCents);
      if (!('settled' in settled)) return dailyLimit(c, 'total', settled.retryAt);
      // First the row, then the link: nothing can be paid before it is tracked.
      await a.store.record(order.orderId, a.identity, ref, order.status);
      log({ op: 'create', status: order.status, test: isTestRef(ref) });
      return c.json({ ok: true, orderId: order.orderId, status: order.status, test: isTestRef(ref), paymentLink: order.paymentLink, purchaseAmount: order.purchaseAmount, paymentTotal: order.paymentTotal });
    } catch (err) {
      if (asked && !noOrderMade(err)) held = null;
      if (err instanceof OnrampRefusal) {
        // Made and over the cap: withheld, so its place stays and its dollars go. Left as they are if that fails, the safe side.
        if (err.made && slot !== null) await a.store.withhold(slot).catch((e: unknown) => log({ op: 'withhold', error: errorName(e) }));
        log({ op: 'create', refused: err.code, ...(err.detail ? { detail: err.detail } : {}) });
        return c.json({ ok: false, error: err.code, ...(err.detail ? { detail: err.detail } : {}) }, 422);
      }
      return unavailable(c, 'create', err);
    } finally {
      // A place not given back counts, which is the safe side.
      if (held !== null) await a.store.free(held).catch((err: unknown) => log({ op: 'free', error: errorName(err) }));
    }
  }

  /** The plane's half of the statement the phone signs: the rest is the phone's own address and handle. Nothing is kept but the reference. */
  routes.post('/link', async (c) => {
    const a = await admit(c, 'fast', []);
    if (a instanceof Response) return a;
    try {
      const person = await rampPersonOf(c.env, a.account, ONRAMP_PROVIDER);
      if (!person) return c.json({ ok: false, error: 'onramp_unconfigured' }, 503);
      const providerRef = partnerRef(a.config, await a.store.ref(a.identity));
      log({ op: 'link' });
      return c.json({ ok: true, provider: ONRAMP_PROVIDER, providerRef, person, test: isTestRef(providerRef), chainId: ONRAMP_CHAIN_ID });
    } catch (err) {
      return unavailable(c, 'link', err);
    }
  });

  routes.post('/orders/status', async (c) => {
    const a = await admit(c, 'fast', ['orderId']);
    if (a instanceof Response) return a;
    const { orderId } = a.body;
    if (typeof orderId !== 'string' || !ORDER_ID.test(orderId)) return c.json({ ok: false, error: 'bad_request' }, 400);
    try {
      const row = await a.store.row(orderId);
      // Another identity's order answers as an unknown one, and Coinbase is not asked.
      if (!row || row.identity !== a.identity) return c.json({ ok: false, error: 'order_not_found' }, 404);
      const order = await deps.client(a.config).read(orderId, row.ref);
      if (!order) return c.json({ ok: false, error: 'order_not_found' }, 404);
      const status = (await a.store.follow(orderId, order.status)) ?? order.status;
      log({ op: 'status', status });
      return c.json({ ok: true, orderId, status, test: isTestRef(row.ref) });
    } catch (err) {
      return unavailable(c, 'status', err);
    }
  });

  /** CDP takes a subscription only once its target answers HEAD with 200 (Hono serves HEAD here). */
  routes.get('/webhooks/cdp', (c) => c.body(null, 200));

  routes.post('/webhooks/cdp', async (c) => {
    // A limiter of its own: Coinbase sends from a few addresses, several deliveries an order.
    const ip = c.req.header('cf-connecting-ip');
    if (ip && (await overLimit(c.env.ONRAMP_WEBHOOK_RL, `onramp-webhook-ip:${ip}`))) return rateLimited(c);
    const store = deps.store(c.env);
    const config = onrampConfigOf(c.env);
    if (!store || !config || config.webhookSecrets.length === 0) return c.json({ ok: false, error: 'onramp_unconfigured' }, 503);
    const raw = await cappedText(c.req.raw, ONRAMP_MAX_WEBHOOK);
    if (raw === null) return c.json({ ok: false, error: 'body_too_large' }, 413);
    const header = c.req.header('x-webhook-signature') ?? c.req.header('x-hook0-signature');
    let signed = false;
    for (const secret of config.webhookSecrets) if (!signed && (await verifyCdpSignature(raw, header, secret, Math.floor(deps.now() / 1000)))) signed = true;
    if (!signed) return c.json({ ok: false, error: 'invalid_signature' }, 401);
    // The bucket everyone shares counts signed deliveries only, so a flood of unsigned ones takes none of Coinbase's.
    if (await overLimit(c.env.ONRAMP_WEBHOOK_RL, 'onramp-webhook:global')) return rateLimited(c);

    let body: { orderId?: unknown; eventType?: unknown } | null = null;
    try {
      body = JSON.parse(raw) as { orderId?: unknown; eventType?: unknown } | null;
    } catch {
      // Signed and not JSON: acknowledged below, since a redelivery would be the same.
    }
    const orderId = body?.orderId;
    const event = typeof body?.eventType === 'string' && EVENT.test(body.eventType) ? body.eventType : 'unknown';
    // An order of no row here (another app's, or past its time) is acknowledged, and Coinbase is not asked.
    if (typeof orderId !== 'string' || !ORDER_ID.test(orderId)) return c.json({ ok: true, applied: false });
    try {
      const row = await store.row(orderId);
      if (!row) return c.json({ ok: true, applied: false });
      // A hint only: the order is read again, so a delivery's own status decides nothing.
      const order = await deps.client(config).read(orderId, row.ref);
      const applied = order ? (await store.follow(orderId, order.status)) !== null : false;
      log({ op: 'webhook', event, applied });
      return c.json({ ok: true, applied });
    } catch (err) {
      // 503, so Coinbase delivers again.
      return unavailable(c, 'webhook', err);
    }
  });

  return routes;
}

export const onrampRoutes = createOnrampRoutes();
