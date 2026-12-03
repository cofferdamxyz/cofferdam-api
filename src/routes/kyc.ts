// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `/v1/kyc/*`: identity checks for escrow funding and award (workspace
 * decision 0103 rules 2 and 9, Proposed). Provider-neutral: the tax id's
 * country picks the adapter, and the answer's `next` says whether the app
 * opens a hosted page, shows our form, or does nothing. The whole surface is a
 * 404 unless `KYC_ENABLED` is exactly `"true"` (off in `wrangler.jsonc`).
 *
 *   POST /v1/kyc/start    fast   { account, taxIdCountry, subject?, locale?, form? }   slow with a form, for a provider that needs one to start
 *   POST /v1/kyc/status   fast   { account }
 *   POST /v1/kyc/reset    fast   { account, locale? }
 *   POST /v1/kyc/submit   slow   { account, form }       the form passes through and is never kept
 *   POST /v1/kyc/forget   slow   { account }             on account deletion; a blocked record stays
 *   POST /v1/kyc/webhooks/:source   the provider's, signed (`cdp`); GET and HEAD answer 200
 *
 *   Authorization: DPoP csa1:…  + DPoP: <proof>     device-bound (v2) only: no v1 bearer token
 *
 * Order: the flag, the global brake, the per-IP ceiling, the body, the session
 * pinned to the body's account (never the path, so no request line names it)
 * and to the chain the environment serves,
 * the on-chain High check (live on a slow route, remembered five minutes on a
 * fast one), the per-account bucket (account addresses are public), then
 * `KycDO`. The end user's IP is `CF-Connecting-IP`, passed to the provider
 * that asks for it and kept nowhere.
 *
 * Answers: `{ ok, status, adapter, taxIdCountry, updatedAt, next }`, `status`
 * one of none, pending, approved, retry, blocked. Never the provider's profile
 * id, a reason for a block, or a value from the form. A log line carries the
 * operation and a code, never an account, an identity or a field's value.
 */

import { rootRefusal } from '../services/accountSuccession.js';
import { Hono, type Context } from 'hono';

import type { Env } from '../env.js';
import { checkOnChainAuthority } from '../services/authorityCheck.js';
import { createAuthorityMemo } from '../services/chat/authorityMemo.js';
import { kycAdaptersOf, kycEnabled, kycIdentityOf, kycPortOf, WEBHOOK_ADAPTERS } from '../services/kyc/config.js';
import { kycFailureOf, type KycFailure, type KycPort, type KycReply } from '../services/kyc/engine.js';
import type { KycAdapter, KycRequestContext } from '../services/kyc/types.js';
import type { SessionTier } from '../services/sessionAttestation.js';
import { admitDevice, cappedText, isLocale, overLimit, rateLimited, type DeviceGateDeps } from './deviceGate.js';

export interface KycRouteDeps extends DeviceGateDeps {
  port(env: Env): KycPort | null;
  adapters(env: Env): KycAdapter[];
}

export const defaultKycRouteDeps: KycRouteDeps = {
  now: () => Date.now(),
  authorityCheck: (env, att) => checkOnChainAuthority(att, env),
  authorityMemo: createAuthorityMemo(),
  port: kycPortOf,
  adapters: kycAdaptersOf,
};

type KycContext = Context<{ Bindings: Env }>;

/** A form is under 2 KB; a webhook a few hundred bytes. */
export const KYC_MAX_BODY = 8 * 1024;
export const KYC_MAX_WEBHOOK = 64 * 1024;

/** Our own faults, not the request's. */
const SERVER_FAULTS = new Set(['unknown_adapter', 'bad_identity', 'bad_profile']);

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify({ kind: 'kyc', ...fields }));
const errorName = (err: unknown) => (err instanceof Error ? err.name : typeof err);

const isForm = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const INPUT_STATUS: Record<string, 400 | 409 | 422> = {
  already_started: 409,
  already_verified: 409,
  not_started: 409,
  not_supported: 409,
  tax_id_in_use: 409,
  no_provider: 422,
  provider_refused: 422,
};

interface Admitted {
  identity: string;
  port: KycPort;
  body: Record<string, unknown>;
  ctx: KycRequestContext;
}

export function createKycRoutes(deps: KycRouteDeps = defaultKycRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();

  routes.use('*', async (c, next) => {
    if (!kycEnabled(c.env)) return c.json({ ok: false, error: 'not_found' }, 404);
    c.header('cache-control', 'no-store');
    return next();
  });

  // A handler's error may hold what it was given: its name alone is logged, nothing answered.
  routes.onError((err, c) => {
    log({ op: 'unhandled', error: errorName(err) });
    return c.json({ ok: false, error: 'internal_error' }, 500);
  });

  async function admit(c: KycContext, tier: SessionTier | ((body: Record<string, unknown>) => SessionTier), keys: readonly string[], write: boolean): Promise<Admitted | Response> {
    const admitted = await admitDevice(c, deps, {
      family: 'kyc',
      globalLimit: c.env.KYC_GLOBAL_RL,
      ipLimit: c.env.KYC_IP_RL,
      accountLimit: write ? c.env.KYC_WRITE_RL : c.env.KYC_RL,
      accountKey: write ? 'kyc-write' : 'kyc',
      maxBody: KYC_MAX_BODY,
      keys,
      tier,
    });
    if (admitted instanceof Response) return admitted;
    const { account, body, ip } = admitted;
    // The identity keys on the account's root (workspace decision 0114).
    const moved = await rootRefusal(c.env, account);
    if (moved) return c.json(moved.body, moved.status);

    const port = deps.port(c.env);
    const identity = await kycIdentityOf(c.env, account);
    if (!port || !identity) return c.json({ ok: false, error: port ? 'kyc_unconfigured' : 'kyc_unprovisioned' }, 503);
    if (body.locale !== undefined && !isLocale(body.locale)) return c.json({ ok: false, error: 'bad_request' }, 400);
    return { identity, port, body, ctx: { ...(ip ? { requesterIp: ip } : {}), ...(typeof body.locale === 'string' ? { locale: body.locale } : {}) } };
  }

  function failure(c: KycContext, op: string, failed: KycFailure): Response {
    const f: KycFailure = failed.error === 'input' && SERVER_FAULTS.has(failed.code) ? { ok: false, error: 'unavailable', name: failed.code } : failed;
    if (f.error === 'input') {
      log({ op, refused: f.code, ...(f.detail ? { detail: f.detail } : {}) });
      return c.json({ ok: false, error: f.code, ...(f.fields.length ? { fields: f.fields } : {}), ...(f.detail ? { detail: f.detail } : {}) }, INPUT_STATUS[f.code] ?? 400);
    }
    log({ op, error: f.error, name: f.name });
    return c.json({ ok: false, error: f.error === 'unconfigured' ? 'kyc_unconfigured' : 'kyc_unavailable' }, 503);
  }

  function reply(c: KycContext, op: string, r: KycReply): Response {
    if (!r.ok) return failure(c, op, r);
    log({ op, status: r.answer.status, next: r.answer.next.kind });
    return c.json({ ok: true, ...r.answer });
  }

  /** The object's answer, given the Worker's time to finish if the phone hangs up (a start cut short is found again by the next). */
  async function call<T>(c: KycContext, op: string, p: Promise<T>): Promise<T | KycFailure> {
    const settled = p.catch((err: unknown) => {
      // The object did not answer (an RPC error): its name only.
      log({ op, rpc: errorName(err) });
      return { ok: false, error: 'unavailable', name: 'rpc' } as KycFailure;
    });
    try {
      c.executionCtx.waitUntil(settled);
    } catch {
      // No execution context (the tests).
    }
    return settled;
  }

  routes.post('/start', async (c) => {
    // A form carries what a submit does, so it steps up as a submit does.
    const a = await admit(c, (body) => (body.form === undefined ? 'fast' : 'slow'), ['taxIdCountry', 'subject', 'locale', 'form'], true);
    if (a instanceof Response) return a;
    const { taxIdCountry, subject = 'individual', form } = a.body;
    if (typeof taxIdCountry !== 'string' || (subject !== 'individual' && subject !== 'company') || (form !== undefined && !isForm(form))) {
      return c.json({ ok: false, error: 'bad_request' }, 400);
    }
    return reply(c, 'start', await call(c, 'start', a.port.start(a.identity, { subject, taxIdCountry, ...(form === undefined ? {} : { form: JSON.stringify(form) }) }, a.ctx)));
  });

  routes.post('/status', async (c) => {
    const a = await admit(c, 'fast', [], false);
    if (a instanceof Response) return a;
    return reply(c, 'status', await call(c, 'status', a.port.status(a.identity)));
  });

  routes.post('/reset', async (c) => {
    const a = await admit(c, 'fast', ['locale'], true);
    if (a instanceof Response) return a;
    return reply(c, 'reset', await call(c, 'reset', a.port.reset(a.identity, a.ctx)));
  });

  routes.post('/submit', async (c) => {
    const a = await admit(c, 'slow', ['form', 'locale'], true);
    if (a instanceof Response) return a;
    const { form } = a.body;
    if (!isForm(form)) return c.json({ ok: false, error: 'bad_request' }, 400);
    return reply(c, 'submit', await call(c, 'submit', a.port.submit(a.identity, JSON.stringify(form), a.ctx)));
  });

  routes.post('/forget', async (c) => {
    const a = await admit(c, 'slow', [], true);
    if (a instanceof Response) return a;
    const r = await call(c, 'forget', a.port.forget(a.identity));
    if (!r.ok) return failure(c, 'forget', r);
    log({ op: 'forget', removed: r.removed });
    return c.json({ ok: true, removed: r.removed });
  });

  /** A provider checks that its target answers GET or HEAD with 200 before it takes a subscription (Hono serves HEAD here). */
  routes.get('/webhooks/:source', (c) => (Object.hasOwn(WEBHOOK_ADAPTERS, c.req.param('source')) ? c.body(null, 200) : c.json({ ok: false, error: 'not_found' }, 404)));

  routes.post('/webhooks/:source', async (c) => {
    const source = c.req.param('source');
    const id = Object.hasOwn(WEBHOOK_ADAPTERS, source) ? WEBHOOK_ADAPTERS[source] : undefined;
    if (!id) return c.json({ ok: false, error: 'not_found' }, 404);
    // Buckets of their own, so a flood of deliveries takes nothing from the people's.
    const ip = c.req.header('cf-connecting-ip');
    if (ip && (await overLimit(c.env.KYC_IP_RL, `kyc-webhook-ip:${ip}`))) return rateLimited(c);
    if (await overLimit(c.env.KYC_GLOBAL_RL, 'kyc-webhook:global')) return rateLimited(c);
    const port = deps.port(c.env);
    let adapter: KycAdapter | undefined;
    try {
      adapter = deps.adapters(c.env).find((x) => x.id === id);
    } catch (err) {
      return failure(c, 'webhook', kycFailureOf(err));
    }
    if (!port || !adapter) return c.json({ ok: false, error: 'kyc_unconfigured' }, 503);
    const rawBody = await cappedText(c.req.raw, KYC_MAX_WEBHOOK);
    if (rawBody === null) return c.json({ ok: false, error: 'body_too_large' }, 413);
    // Verified here, so nothing unsigned reaches the one object.
    const hint = await adapter.verifyWebhook({ rawBody, header: (name) => c.req.header(name) });
    if (!hint) return c.json({ ok: false, error: 'invalid_signature' }, 401);
    const r = await call(c, 'webhook', port.hint(id, hint.profileId));
    // A failure answers 503, so the provider delivers again.
    if (!r.ok) return failure(c, 'webhook', r.error === 'input' ? { ok: false, error: 'unavailable', name: r.code } : r);
    log({ op: 'webhook', event: hint.event, applied: r.applied });
    return c.json({ ok: true, applied: r.applied });
  });

  return routes;
}

export const kycRoutes = createKycRoutes();
