// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The chat gate's five-minute memory of a passed authority check.
 *
 * The check reads the account's authorities on Base one call at a time, which
 * cost about 2 s per turn on the public node (deployed plane, 2026-10-17). A
 * chat turn only spends Workers AI, so the chat remembers a passed check for
 * five minutes per account, scheme and key: a device revoked on chain keeps
 * chatting for at most that long. Its users are the chat, `/v1/work` (the
 * Work parser's cloud executor, about eight calls per CV, and the listing
 * toggle) and `/v1/jobs` (the hirer query), which share it through
 * `routes/workGate.ts` (2026-10-24): they spend Workers AI and read or write
 * only the Work plane's own D1 and Vectorize, never funds, so a revoked device
 * can also change its listings for at most five minutes. The Vault mirror
 * (`routes/vault.ts`, workspace decision 0081) uses it too: it moves sealed
 * bytes the plane cannot read, so a revoked device gains at most five minutes
 * over objects it already holds. So do the attachment tokens and KYC's and
 * the card ramp's fast routes (`routes/deviceGate.ts`: a status and which
 * fields are due, never a form or an order; their slow routes read Base live). Nothing else uses it: the bind-bundle pickup,
 * `verify-attestation` and anything that moves funds keep reading Base live.
 *
 * Two levels: this isolate's map, then the data centre's Cache API (shared by
 * the isolates there; a no-op on workers.dev). Keys are hashed, and the cache
 * URL sits under `/v1/`, where only this Worker answers public requests.
 */

import type { AuthorityCheck } from '../authorityCheck.js';
import type { PasskeySession } from '../sessionAttestation.js';

export const CHAT_AUTHORITY_TTL_MS = 5 * 60_000;

export interface AuthorityMemo {
  get(att: PasskeySession): Promise<AuthorityCheck | null>;
  put(att: PasskeySession, check: AuthorityCheck): Promise<void>;
}

/**
 * Chain, account, scheme and key: the same facts the on-chain check matches.
 * The chain is in it since the check reads the chain the attestation names
 * (workspace decision 0080): a pass on Base Sepolia never answers for mainnet.
 */
export function authorityKey(att: PasskeySession): string {
  return [att.chainId, att.accountAddress, att.alg, att.publicKey.qx, att.publicKey.qy].join(':').toLowerCase();
}

async function digest(key: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const MAX_LOCAL = 1_000;

interface Entry {
  check: AuthorityCheck;
  until: number;
}

export interface MemoOptions {
  now?: () => number;
  ttlMs?: number;
  /** The Cache API; defaults to `caches.default` where the runtime has it. */
  edge?: Cache | null;
  /** Origin of the synthetic cache URL. */
  origin?: string;
}

export function createAuthorityMemo(opts: MemoOptions = {}): AuthorityMemo {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? CHAT_AUTHORITY_TTL_MS;
  const edge =
    opts.edge !== undefined
      ? opts.edge
      : typeof caches !== 'undefined'
        ? ((caches as unknown as { default?: Cache }).default ?? null)
        : null;
  const origin = opts.origin ?? 'https://cofferdam.xyz';
  const local = new Map<string, Entry>();
  const url = async (key: string) => `${origin}/v1/__cache/chat-authority/${await digest(key)}`;

  return {
    async get(att) {
      const key = authorityKey(att);
      const hit = local.get(key);
      if (hit && hit.until > now()) return hit.check;
      if (hit) local.delete(key);
      if (!edge) return null;
      try {
        const res = await edge.match(await url(key));
        if (!res) return null;
        const entry = (await res.json()) as Entry;
        if (!(entry.until > now())) return null;
        local.set(key, entry);
        return entry.check;
      } catch {
        return null;
      }
    },
    async put(att, check) {
      const key = authorityKey(att);
      const entry: Entry = { check, until: now() + ttlMs };
      local.set(key, entry);
      if (local.size > MAX_LOCAL) local.delete(local.keys().next().value!);
      if (!edge) return;
      try {
        await edge.put(
          await url(key),
          new Response(JSON.stringify(entry), {
            headers: { 'content-type': 'application/json', 'cache-control': `max-age=${Math.ceil(ttlMs / 1000)}` },
          }),
        );
      } catch {
        // The isolate's map still holds it.
      }
    },
  };
}
