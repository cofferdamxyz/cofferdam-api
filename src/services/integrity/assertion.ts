// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A request signed by an attested key (workspace decisions 0078 build item 1
 * and 0080 build order step 2):
 *
 *   Cofferdam-Integrity: <certificate>~<client data>~<signature>
 *
 * The client data is the phone's JSON `{ htm, htu, bh, ath, iat, jti }`: the
 * method, the URL (a gated route takes no query, and one is refused), SHA-256 of the body, SHA-256 of the session token (the empty
 * string on the lane that has none), the time and a random id. The key signs
 * those exact bytes after a prefix of its own, so a signature made for one
 * request, session or purpose serves no other, and each is claimed once.
 *
 * It proves a genuine copy of the app asked. Which account asked is the
 * session's to say; the quota that holds is the account's and the passkey's
 * (the founder's ruling, 2026-11-30: a key's is reset by a reinstall, or by
 * attesting another).
 */

import { verifyAppAssertion } from './appAttest.js';
import { concat, fromBase64Url, sha256, toBase64Url, utf8, type Bytes } from './bytes.js';
import { IntegrityError, refuse } from './errors.js';
import { anchorOf, openCertificate } from './token.js';
import { verifyP256 } from './x509.js';
import { popHtu } from '../sessionAttestation.js';
import type { ReplayStore } from '../popReplayStore.js';

export const REQUEST_PREFIX = 'cofferdam.integrity.request:v1\0';
export const ATTEST_PREFIX = 'cofferdam.integrity.attest:v1\0';
const MAX_SKEW_S = 60;
const MAX_HEADER = 4096;
const JTI = /^[A-Za-z0-9_-]{16,64}$/;

/** What a phone attests a key for: one challenge, hashed under its own prefix. */
export const attestHash = (challenge: Bytes): Promise<Bytes> => sha256(utf8(ATTEST_PREFIX), challenge);

/** SHA-256 in base64url, as `bh` and `ath` carry it. */
export const digestText = async (data: Uint8Array): Promise<string> => toBase64Url(await sha256(data));

export interface SignedRequest {
  readonly header: string | undefined;
  readonly method: string;
  readonly url: string;
  readonly body: Uint8Array;
  /** The `csa1:` token, or null on the attestation-only lane. */
  readonly sessionToken: string | null;
}

export interface Attested {
  readonly platform: 'ios' | 'android';
  /** The attested key's keyed hash, for a limiter's key only. */
  readonly anchor: string;
}

export interface AssertionDeps {
  readonly secret: string;
  /** Apps a certificate may still name: an app or an Android signer taken off the list stops at once. */
  readonly apps: readonly string[];
  /** Levels a certificate may still name (Apple's environment, or the Android key's level). */
  readonly levels: readonly string[];
  readonly replay: ReplayStore;
  readonly now: number;
}

export async function verifySignedRequest(req: SignedRequest, deps: AssertionDeps): Promise<Attested> {
  if (!req.header) return refuse('integrity_required');
  const parts = req.header.length <= MAX_HEADER ? req.header.split('~') : [];
  const clientData = fromBase64Url(parts[1], 1024);
  const signature = fromBase64Url(parts[2], 1024);
  if (parts.length !== 3 || !clientData || !signature) return refuse('integrity_malformed');
  const cert = await openCertificate(deps.secret, parts[0], deps.now);
  if (!deps.apps.includes(cert.app) || !deps.levels.includes(cert.level)) refuse('certificate');

  const signed = concat(utf8(REQUEST_PREFIX), clientData);
  if (cert.platform === 'ios') await verifyAppAssertion(signature, cert.point, await sha256(signed), cert.app);
  else if (!(await verifyP256(cert.point, signature, signed))) refuse('signature');

  const claims = claimsOf(clientData);
  if (claims.htm !== req.method.toUpperCase() || claims.htu !== popHtu(req.url) || new URL(req.url).search !== '') refuse('request');
  if (claims.bh !== (await digestText(req.body))) refuse('request');
  if (claims.ath !== (await digestText(utf8(req.sessionToken ?? '')))) refuse('request');
  if (Math.abs(Math.floor(deps.now / 1000) - claims.iat) > MAX_SKEW_S) refuse('request_time');

  const anchor = await anchorOf(deps.secret, cert.point);
  // One second over the window: `iat` is compared in whole seconds.
  const fresh = await deps.replay.claim(`integrity:${anchor}`, `jti:${claims.jti}`, deps.now + (2 * MAX_SKEW_S + 1) * 1000, deps.now);
  if (!fresh) refuse('replayed');
  return { platform: cert.platform, anchor };
}

function claimsOf(clientData: Bytes): { htm: string; htu: string; bh: string; ath: string; iat: number; jti: string } {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(clientData)) as Record<string, unknown>;
  } catch {
    return refuse('request');
  }
  if (!v || typeof v !== 'object') return refuse('request');
  const { htm, htu, bh, ath, iat, jti } = v;
  if (typeof htm !== 'string' || typeof htu !== 'string' || typeof bh !== 'string' || typeof ath !== 'string') return refuse('request');
  if (typeof iat !== 'number' || !Number.isInteger(iat) || typeof jti !== 'string' || !JTI.test(jti)) return refuse('request');
  return { htm, htu, bh, ath, iat, jti };
}

/** The answer to a refusal: our own faults and missing lists are 503, everything else is the request's. */
export function integrityStatus(err: unknown): { status: 401 | 503; error: string } {
  if (!(err instanceof IntegrityError)) return { status: 503, error: 'integrity_failed' };
  if (err.code === 'revocation_unavailable') return { status: 503, error: err.code };
  if (err.code === 'integrity_required') return { status: 401, error: err.code };
  return { status: 401, error: 'integrity_rejected' };
}
