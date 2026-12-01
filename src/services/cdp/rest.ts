// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * One call to a CDP REST endpoint under a Secret API key, for the adapters
 * that send a person's request on (`kyc/cdpCustomers.ts`, `onramp/client.ts`):
 * no redirect followed, one timeout over the answer and its body, and no
 * message of CDP's kept, since it may quote what was sent. The caller pins the
 * paths, decides what is tried again and reads the status.
 */

import { bearerJwt, importApiKeySecret } from './auth.js';
import { CdpApiError } from './client.js';

export type CdpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface CdpAnswer {
  status: number;
  /** The answer's JSON, or undefined when it is none. */
  parsed: unknown;
}

export interface CdpRestOptions {
  apiKeyId: string;
  apiKeySecret: string;
  baseUrl: string;
  timeoutMs: number;
  fetch?: typeof fetch;
  /** Milliseconds; the tests pin it. */
  now?: () => number;
}

/** Throws `CdpApiError` for no answer (status 0) or a redirect; any other answer is returned as it came. */
export function cdpRest(options: CdpRestOptions): (method: CdpMethod, path: string, body?: unknown, idempotencyKey?: string) => Promise<CdpAnswer> {
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const now = options.now ?? Date.now;
  let key: Promise<CryptoKey> | null = null;
  const keyOnce = () =>
    (key ??= importApiKeySecret(options.apiKeySecret).catch((err: unknown) => {
      key = null;
      throw err;
    }));

  return async (method, path, body, idempotencyKey) => {
    const url = new URL(`${options.baseUrl}${path}`);
    const jwt = await bearerJwt({ keyId: options.apiKeyId, key: await keyOnce(), method, url, now: Math.floor(now() / 1000) });
    let res: Response;
    let raw: string;
    try {
      res = await doFetch(url.toString(), {
        method,
        headers: {
          authorization: `Bearer ${jwt}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        // Workers has no redirect 'error': refuse a 3xx below instead of following it with a person's data.
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs),
      });
      raw = await res.text();
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new CdpApiError(0, timedOut ? 'timeout' : 'network_error', undefined, '');
    }
    if (res.status >= 300 && res.status < 400) throw new CdpApiError(res.status, 'redirect', undefined, '');
    let parsed: unknown;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      parsed = undefined;
    }
    return { status: res.status, parsed };
  };
}

/** The error an answer of 400 or more is, without CDP's message. */
export function cdpErrorOf({ status, parsed }: CdpAnswer): CdpApiError {
  const field = (k: string) => {
    const v = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[k] : undefined;
    return typeof v === 'string' ? v : undefined;
  };
  return new CdpApiError(status, field('errorType') ?? 'unexpected_error', field('correlationId'), '');
}
