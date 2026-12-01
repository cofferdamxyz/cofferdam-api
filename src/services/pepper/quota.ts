// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * How many evaluations of the pepper an account and its passkey may have
 * (workspace decision 0080, build order step 3; the founder's ruling of
 * 2026-11-30: per account and passkey, an attestation anchors nothing).
 *
 * An honest bind needs one. The limit leaves room for a wrong passport, a
 * failed proof and a second phone, and bounds what one account can probe with
 * chip data it holds.
 *
 * Counted in `AttachmentQuotaDO`'s per-day table (a count per UTC day and
 * nothing else) under names of their own, keyed hashes of the account and of
 * the passkey's public key, so no object of the plane names an account that
 * asked. A count is dropped once its day leaves the window, at that name's next
 * request. Rotating `INTEGRITY_KEY` changes every name, and so begins every count
 * again.
 */

import type { AttachmentQuotaDO } from '../attachmentQuotaDO.js';
import { dayOf } from '../attachments/classes.js';
import type { Reservation } from '../attachments/quotaStore.js';
import { keyedName } from '../integrity/token.js';

/** Proposed 2026-12-01, to be ruled. */
export const PEPPER_LIMIT = 10;
export const PEPPER_WINDOW_DAYS = 7;

const DOMAIN = 'cofferdam.pepper.quota:v1';

/** One counted name: take one of `limit` on `day`, or give it back. */
export interface PepperCounter {
  reserve(name: string, day: string, limit: number, windowDays: number): Promise<Reservation>;
  release(name: string, day: string): Promise<void>;
}

export function durablePepperCounter(namespace: DurableObjectNamespace<AttachmentQuotaDO>): PepperCounter {
  return {
    reserve: async (name, day, limit, windowDays) => (await namespace.getByName(name).reserve(day, 1, limit, windowDays)) as Reservation,
    release: (name, day) => namespace.getByName(name).release(day, 1),
  };
}

export interface PepperSubject {
  chainId: number;
  /** The account's address. */
  account: string;
  /** The passkey's public key, as the session names it. */
  publicKey: { qx: string; qy: string };
}

export type PepperTaken = { ok: true; release(): Promise<void> } | { ok: false; over: 'account' | 'passkey' | 'plane' };

const text = (s: string) => new TextEncoder().encode(s.toLowerCase());

/**
 * Takes one evaluation from the plane's day (when it has a ceiling), the
 * account and the passkey, all or none. What was taken is given back when the
 * evaluation was not made.
 */
export async function takeEvaluation(counter: PepperCounter, secret: string, subject: PepperSubject, planeCap: number | null, now: number): Promise<PepperTaken> {
  const day = dayOf(now);
  const names: { over: 'plane' | 'account' | 'passkey'; name: string; limit: number; windowDays: number }[] = [
    ...(planeCap === null ? [] : [{ over: 'plane' as const, name: 'pepper:plane', limit: planeCap, windowDays: 1 }]),
    // The passkey is the same one on every chain; the account is one on its chain.
    { over: 'account', name: `pepper:account:${await keyedName(secret, DOMAIN, text(`account:${subject.chainId}:${subject.account}`))}`, limit: PEPPER_LIMIT, windowDays: PEPPER_WINDOW_DAYS },
    { over: 'passkey', name: `pepper:passkey:${await keyedName(secret, DOMAIN, text(`passkey:${subject.publicKey.qx}:${subject.publicKey.qy}`))}`, limit: PEPPER_LIMIT, windowDays: PEPPER_WINDOW_DAYS },
  ];
  const taken: string[] = [];
  const release = async (): Promise<void> => {
    await Promise.all(taken.map((name) => counter.release(name, day).catch(() => undefined)));
  };
  try {
    for (const { over, name, limit, windowDays } of names) {
      const { ok } = await counter.reserve(name, day, limit, windowDays);
      if (!ok) {
        await release();
        return { ok: false, over };
      }
      taken.push(name);
    }
  } catch (err) {
    await release();
    throw err;
  }
  return { ok: true, release };
}
