// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The plane's x402 forwarder over `fetch` (workspace decision 0136 C6.4 and C6.5): the re-quote when the person taps
 * Pay and the retry with the payment the phone signed, both the same GET of the resource the browsing run met. Built
 * and tested against a fake `fetch`; nothing calls it while `X402_PAYMENTS` is off, and it reaches a merchant only
 * through `payments.ts`, which has already checked the ref, the host and the policy.
 *
 * Every request: https only, no user info, ports 443 or none, no IP literal (`browseHostOf`); the host passes the C3.9
 * check (`PrivateHostCheck`: not private, not Cofferdam's own); `redirect: 'manual'` (a redirect is refused, so the
 * policy always runs on the host that answers, rule 2.2); the URL passes the rule 6 identifier check (`outboundHit`);
 * `FORWARD_TIMEOUT_MS` (10 s) and an answer cut at `FORWARD_MAX_BYTES`. The `PAYMENT-SIGNATURE` value is carried
 * unchanged and never logged. The paid body is returned as text for the caller to redact and seal.
 */

import { browseHostOf } from '../browse/contract.js';
import { PAYMENT_REQUIRED_HEADER, PAYMENT_RESPONSE_HEADER, PAYMENT_SIGNATURE_HEADER, type QuoteResult, type RetryResult, type X402Forwarder } from '../browse/forwarder.js';
import type { PrivateHostCheck } from '../browse/privateHost.js';
import { outboundHit } from '../browse/redact.js';

export const FORWARD_TIMEOUT_MS = 10_000;
/** The largest answer read: a 402 is small, and a paid answer is cut here before anything reads it. */
export const FORWARD_MAX_BYTES = 256 * 1024;
const TEXTUAL = /^(?:text\/|application\/(?:json|xml|xhtml\+xml)\b)/i;

/** The host of an https URL a forward may reach, or null. */
export function forwardHostOf(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
  return browseHostOf(url);
}

async function readCapped(res: Response, max: number): Promise<string | null> {
  if (!res.body) return '';
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk: ReadableStreamReadResult<Uint8Array> = await reader.read();
    if (chunk.done) break;
    const value = chunk.value;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function httpForwarder(deps: { fetch: typeof fetch; hosts: PrivateHostCheck; log?: (f: Record<string, unknown>) => void; timeoutMs?: number }): X402Forwarder {
  const log = deps.log ?? (() => undefined);
  async function get(url: string, headers: Record<string, string>): Promise<{ ok: true; res: Response; host: string } | { ok: false; reason: 'refused' | 'unavailable' }> {
    const host = forwardHostOf(url);
    if (!host || outboundHit(url)) return { ok: false, reason: 'refused' };
    if ((await deps.hosts.check(host)) !== 'ok') return { ok: false, reason: 'refused' };
    try {
      const res = await deps.fetch(url, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(deps.timeoutMs ?? FORWARD_TIMEOUT_MS) });
      return { ok: true, res, host };
    } catch (err) {
      log({ event: 'x402_forward_failed', reason: err instanceof Error ? err.name : 'error' });
      return { ok: false, reason: 'unavailable' };
    }
  }
  return {
    async quote(url) {
      const r = await get(url, { accept: 'application/json, text/plain;q=0.9, */*;q=0.1' });
      if (!r.ok) return r;
      const res = r.res;
      if (res.status >= 300 && res.status < 400) return { ok: false, reason: 'refused' };
      if (res.status !== 402) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, reason: 'not_402' };
      }
      const header = res.headers.get(PAYMENT_REQUIRED_HEADER);
      await res.body?.cancel().catch(() => undefined);
      if (!header || header.length > 16_384) return { ok: false, reason: 'not_402' };
      return { ok: true, host: r.host, paymentRequired: header } satisfies QuoteResult;
    },
    async retry(url, paymentSignature) {
      const r = await get(url, { [PAYMENT_SIGNATURE_HEADER]: paymentSignature, accept: 'application/json, text/plain;q=0.9, */*;q=0.1' });
      if (!r.ok) return r;
      const res = r.res;
      if (res.status >= 300 && res.status < 400) return { ok: false, reason: 'refused' };
      if (res.status === 402) {
        await res.body?.cancel().catch(() => undefined);
        return { ok: false, reason: 'payment_refused' };
      }
      const contentType = res.headers.get('content-type') ?? '';
      const paymentResponse = res.headers.get(PAYMENT_RESPONSE_HEADER) ?? undefined;
      let body = '';
      if (TEXTUAL.test(contentType)) {
        const text = await readCapped(res, FORWARD_MAX_BYTES);
        body = text ?? '';
      } else {
        await res.body?.cancel().catch(() => undefined);
      }
      return { ok: true, status: res.status, contentType: contentType.slice(0, 100), body, ...(paymentResponse ? { paymentResponse } : {}) } satisfies RetryResult;
    },
  };
}
