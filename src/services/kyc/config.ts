// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * KYC's switches, adapters and identity key, from the env (workspace decision
 * 0103 rules 2 and 9). A new provider is an adapter here, with its id in
 * `KYC_ADAPTER_IDS` and its webhook's name in `WEBHOOK_ADAPTERS` when it has
 * one. No route or column changes for a hosted page, a provider that needs a
 * tax id to start (`/start` takes a `form`), or an API form.
 */

import { accountRootOf, type SuccessionEnv } from '../accountSuccession.js';
import type { Env } from '../../env.js';
import { cdpCustomersAdapter, cdpCustomersConfigOf } from './cdpCustomers.js';
import { KycConfigError, kycRouter, uniquenessOf, type KycDeps } from './core.js';
import type { KycPort } from './engine.js';
import type { KycStore } from './store.js';
import type { KycAdapter, KycAdapterId } from './types.js';

/** The whole surface: `/v1/kyc/*` is a 404 unless this is exactly `"true"`. */
export function kycEnabled(env: Pick<Env, 'KYC_ENABLED'>): boolean {
  return env.KYC_ENABLED === 'true';
}

/** `POST /v1/kyc/webhooks/:source` by name. */
export const WEBHOOK_ADAPTERS: Readonly<Record<string, KycAdapterId>> = { cdp: 'cdp-customers' };

/** Every adapter this deployment has credentials for, in order of preference. Throws `KycConfigError` on a refused setting. */
export function kycAdaptersOf(env: Env): KycAdapter[] {
  const adapters: KycAdapter[] = [];
  const cdp = cdpCustomersConfigOf(env);
  if (cdp) adapters.push(cdpCustomersAdapter(cdp));
  return adapters;
}

export async function kycDepsOf(env: Env, store: KycStore): Promise<KycDeps> {
  const adapters = kycAdaptersOf(env);
  if (adapters.length === 0) throw new KycConfigError('no KYC adapter is configured');
  return { store, router: kycRouter(adapters), uniqueness: await uniquenessOf(env) };
}

/** The one object that holds every record, or null while `KYC_DO` is unbound. */
export function kycPortOf(env: Pick<Env, 'KYC_DO' | 'ENVIRONMENT'>): KycPort | null {
  const ns = env.KYC_DO;
  if (!ns) return null;
  // Named by environment, so no Sandbox row outlives the production cut.
  const stub = () => ns.get(ns.idFromName(`kyc:${env.ENVIRONMENT}`));
  return {
    start: (identity, input, ctx) => stub().start(identity, input, ctx),
    submit: (identity, form, ctx) => stub().submit(identity, form, ctx),
    status: (identity) => stub().status(identity),
    reset: (identity, ctx) => stub().reset(identity, ctx),
    forget: (identity) => stub().forget(identity),
    hint: (adapter, profileId) => stub().hint(adapter, profileId),
    check: (point, identity) => stub().check(point, identity),
  };
}

const IDENTITY_DOMAIN = 'cofferdam-kyc-identity-v1';
const enc = new TextEncoder();

/**
 * The identity's keyed hash (rule 2): HMAC-SHA-256 of the account under
 * `KYC_IDENTITY_KEY`, a key of its own so no other table's tag of the account
 * joins to a KYC record. Null while the key is unset or under 32 characters.
 * Rotating it strands every record, blocked ones included: never a routine step.
 */
export async function kycIdentityOf(
  env: Pick<Env, 'KYC_IDENTITY_KEY'> & SuccessionEnv,
  accountIn: string,
): Promise<string | null> {
  const secret = env.KYC_IDENTITY_KEY?.trim();
  if (!secret || secret.length < 32) return null;
  // The account's root (workspace decision 0114): a moved account keeps its record, a block included.
  return kycRawIdentityOf(env, await accountRootOf(env, accountIn));
}

/** The keyed hash of `account` itself, not its root: what the succession checks a successor against. */
export async function kycRawIdentityOf(env: Pick<Env, 'KYC_IDENTITY_KEY'>, account: string): Promise<string | null> {
  const secret = env.KYC_IDENTITY_KEY?.trim();
  if (!secret || secret.length < 32) return null;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${IDENTITY_DOMAIN}\u0000${account.toLowerCase()}`)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}
