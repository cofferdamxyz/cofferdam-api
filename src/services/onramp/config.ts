// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** The card ramp's switch, identity key and object, from the env (workspace decision 0103 rule 9, `cdp-onramp`). */

import type { Env } from '../../env.js';
import { accountRootOf, type SuccessionEnv } from '../accountSuccession.js';
import type { OnrampStatus } from './client.js';
import type { OnrampNoRoom, OnrampPlace, OnrampRow, OnrampSettled } from './store.js';

/** The whole surface: `/v1/onramp/*` is a 404 unless this is exactly `"true"`. */
export function onrampEnabled(env: Pick<Env, 'ONRAMP_ENABLED'>): boolean {
  return env.ONRAMP_ENABLED === 'true';
}

const IDENTITY_DOMAIN = 'cofferdam-onramp-identity-v1';
const enc = new TextEncoder();

/**
 * The identity's keyed hash: HMAC-SHA-256 of the account under
 * `ONRAMP_IDENTITY_KEY`, a key of the ramp's own, so a row here joins to no
 * KYC record and no handle row. **The day's limit counts under it, and it is
 * the account's:** two accounts of one person count apart, since nothing on the
 * plane says they are one (`identity_accounts` mints an identity per account).
 * Counting per person is a gate before live cards; it changes here. Null while it is unset or under 32 characters.
 * Keyed on the account's root (workspace decision 0114), so a move to a new account generation keeps the counts.
 */
export async function onrampIdentityOf(
  env: Pick<Env, 'ONRAMP_IDENTITY_KEY'> & SuccessionEnv,
  accountIn: string,
): Promise<string | null> {
  const secret = env.ONRAMP_IDENTITY_KEY?.trim();
  if (!secret || secret.length < 32) return null;
  const account = await accountRootOf(env, accountIn);
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${IDENTITY_DOMAIN}\u0000${account.toLowerCase()}`)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The records as the Worker reaches them, through the object or directly in the tests. */
export interface OnrampStore {
  ref(identity: string): Promise<string>;
  /** Which of the day's limits an order of these cents passes now, its quote included, or null. Holds nothing. */
  noRoom(identity: string, cents: number, dayCents: number): Promise<OnrampNoRoom | null>;
  /** One of the day's quotes, counted before Coinbase is asked and never given back; or which limit an order of these cents passes now. */
  takeQuote(identity: string, cents: number, dayCents: number): Promise<OnrampNoRoom | null>;
  /** A place among the identity's orders of the day, its quoted total reserved, or which limit it passes. */
  take(identity: string, cents: number, dayCents: number): Promise<OnrampPlace>;
  /** The place's dollars become the card's total, never under the quote, and its day starts now; or the link is withheld and they are none. */
  settle(slot: string, totalCents: number, dayCents: number): Promise<OnrampSettled>;
  /** The place kept, its dollars none: an order whose link never leaves. */
  withhold(slot: string): Promise<void>;
  free(slot: string): Promise<void>;
  /** `ref` is the reference as sent. */
  record(orderId: string, identity: string, ref: string, status: OnrampStatus): Promise<void>;
  row(orderId: string): Promise<OnrampRow | null>;
  follow(orderId: string, status: OnrampStatus): Promise<OnrampStatus | null>;
}

/** One object per environment, or null while `ONRAMP_DO` is unbound. */
export function onrampStoreOf(env: Pick<Env, 'ONRAMP_DO' | 'ENVIRONMENT'>): OnrampStore | null {
  const ns = env.ONRAMP_DO;
  if (!ns) return null;
  const stub = () => ns.get(ns.idFromName(`onramp:${env.ENVIRONMENT}`));
  return {
    ref: (identity) => stub().ref(identity),
    noRoom: (identity, cents, dayCents) => stub().noRoom(identity, cents, dayCents),
    takeQuote: (identity, cents, dayCents) => stub().takeQuote(identity, cents, dayCents),
    take: (identity, cents, dayCents) => stub().take(identity, cents, dayCents),
    settle: (slot, totalCents, dayCents) => stub().settle(slot, totalCents, dayCents),
    withhold: (slot) => stub().withhold(slot),
    free: (slot) => stub().free(slot),
    record: (orderId, identity, ref, status) => stub().record(orderId, identity, ref, status),
    row: (orderId) => stub().row(orderId),
    follow: (orderId, status) => stub().follow(orderId, status),
  };
}
