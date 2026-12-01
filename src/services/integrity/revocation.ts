// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Google's list of revoked attestation certificates
 * (https://android.googleapis.com/attestation/status), kept for six hours in
 * the isolate and used for two days while Google does not answer. With no list
 * an attestation is refused (`revocation_unavailable`): a leaked vendor key is
 * the common way a software emulator passes.
 */

import { refuse } from './errors.js';

const URL_STATUS = 'https://android.googleapis.com/attestation/status';
const FRESH_MS = 6 * 3600 * 1000;
const STALE_MS = 48 * 3600 * 1000;
const RETRY_MS = 60 * 1000;
const MAX_BYTES = 8 * 1024 * 1024;

export interface RevocationList {
  isRevoked(now: number): Promise<(serial: string) => boolean>;
}

export function revocationList(fetcher: typeof fetch = (...a) => fetch(...a)): RevocationList {
  // Values only: a promise started by one request must not be awaited by another
  // (workerd ties it to the request that made it, and the others would hang).
  let held: { serials: ReadonlySet<string>; at: number } | null = null;
  let triedAt = -Infinity;
  const load = async (now: number): Promise<void> => {
    triedAt = now;
    // Workers takes only `follow` and `manual`; a redirect is then no 2xx and is refused.
    const res = await fetcher(URL_STATUS, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_BYTES) throw new Error('too long');
    const entries = (JSON.parse(text) as { entries?: unknown }).entries;
    // An empty list is never right: it has held thousands for years.
    if (!entries || typeof entries !== 'object' || Object.keys(entries).length === 0) throw new Error('no entries');
    // Every entry counts, REVOKED and SUSPENDED alike.
    held = { serials: new Set(Object.keys(entries).map((s) => s.toLowerCase().replace(/^0+(?=.)/, ''))), at: now };
  };
  return {
    async isRevoked(now) {
      const stale = !held || now - held.at > FRESH_MS;
      // With an older list in hand, Google is asked again once a minute, not by every request.
      if (stale && (!held || now - triedAt > RETRY_MS)) await load(now).catch(() => undefined);
      if (!held || now - held.at > STALE_MS) return refuse('revocation_unavailable');
      const { serials } = held;
      return (serial) => serials.has(serial);
    },
  };
}
