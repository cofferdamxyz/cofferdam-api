// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `/v1/integrity/*`: App Integrity's enrolment (workspace decisions 0078 build
 * item 1 and 0080 build order step 2). A 404 unless it is on and set
 * (`services/integrity/config.ts`).
 *
 *   POST /v1/integrity/challenge   {}                                          { ok, challenge, expiresAt }
 *   POST /v1/integrity/attest      { platform, challenge, keyId, attestation } iOS
 *                                  { platform, challenge, chain }              Android
 *                                                                              { ok, certificate, expiresAt }
 *
 * No session and no account on either: the certificate says a genuine copy of
 * the app holds a key, and the routes that need it join it to a session
 * themselves. A log line carries the platform and a code, never a certificate,
 * a key, a chain or an IP.
 */

import { Hono } from 'hono';

import type { Env } from '../env.js';
import { integrityStatus } from '../services/integrity/assertion.js';
import { attest, MAX_ATTEST_BODY } from '../services/integrity/attest.js';
import { integrityConfigOf, type IntegrityConfig } from '../services/integrity/config.js';
import { IntegrityError } from '../services/integrity/errors.js';
import { revocationList, type RevocationList } from '../services/integrity/revocation.js';
import { issueChallenge } from '../services/integrity/token.js';

export interface IntegrityRouteDeps {
  now(): number;
  revocation: RevocationList;
}

async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    return !(await rl.limit({ key })).success;
  } catch {
    return false;
  }
}

/** The body's text up to `max` bytes, or null over it, whatever its content-length says. */
async function cappedText(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get('content-length') ?? 0) > max) return null;
  const reader = (req.body as ReadableStream<Uint8Array> | null)?.getReader();
  if (!reader) return '';
  let text = '';
  let size = 0;
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify({ kind: 'integrity', ...fields }));

export function createIntegrityRoutes(deps: IntegrityRouteDeps = { now: () => Date.now(), revocation: revocationList() }) {
  const routes = new Hono<{ Bindings: Env; Variables: { config: IntegrityConfig } }>();

  routes.use('*', async (c, next) => {
    const config = integrityConfigOf(c.env);
    if (!config) return c.notFound();
    c.set('config', config);
    const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
    if ((await overLimit(c.env.INTEGRITY_GLOBAL_RL, 'integrity:global')) || (await overLimit(c.env.INTEGRITY_IP_RL, `integrity:${ip}`))) {
      return c.json({ ok: false, error: 'rate_limited', retryAfterSeconds: 60 }, 429);
    }
    await next();
    return;
  });

  routes.post('/challenge', async (c) => c.json({ ok: true, ...(await issueChallenge(c.get('config').secret, deps.now())) }));

  routes.post('/attest', async (c) => {
    try {
      const text = await cappedText(c.req.raw, MAX_ATTEST_BODY);
      if (text === null) return c.json({ ok: false, error: 'too_large' }, 413);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return c.json({ ok: false, error: 'bad_request' }, 400);
      }
      const { platform, ...answer } = await attest(body, c.get('config'), deps.revocation, deps.now());
      log({ op: 'attest', platform, outcome: 'certified' });
      return c.json({ ok: true, ...answer });
    } catch (err) {
      log({ op: 'attest', outcome: err instanceof IntegrityError ? err.code : 'failed' });
      const { status, error } = integrityStatus(err);
      return c.json({ ok: false, error }, status);
    }
  });

  return routes;
}

export const integrityRoutes = createIntegrityRoutes();
