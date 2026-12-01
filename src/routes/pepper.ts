// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /v1/pepper/evaluate`: salts a passport's identifier under the
 * generation's pepper key (workspace decision 0080, P1 and build order step 3).
 * A 404 unless `PEPPER_ENABLED` is exactly `"true"` (off in `wrangler.jsonc`).
 *
 *   slow   { account, salt, blindedQuery: { x, y } }    { ok, pk, response_blinded, dlog_e, dlog_s }
 *
 *   Authorization: DPoP csa1:…  + DPoP: <proof>   device-bound (v2) only
 *   Cofferdam-Integrity: <header>                 an attested key signed this request (App Integrity)
 *
 * Order: the flag, the global brake, the per-IP ceiling, the body, a slow
 * session pinned to the body's account and to the chain the environment
 * serves, the on-chain High check read live, the per-account bucket, the
 * attested key's signature over this request and this session, the account's
 * own origin (our factory's, at `salt`), the session token's one use, the quota
 * of the account and of its passkey, then the attester, which evaluates a
 * blinded point and sees nothing else.
 *
 * The plane learns that an account asked and when, and a blinded point that
 * reveals nothing; never a passport, an identifier or a salt. A log line is an
 * outcome and nothing more: no account, no point, no answer.
 *
 * Every flow of today's registry that needs a salt (bind, relink, re-bind) is
 * made by an account with a session. The attestation-only lane for recovery
 * and the reserved lane for a contest's answer (P4) come with the production
 * registry that has them.
 */

import { Hono, type Context } from 'hono';
import type { Address, Hex } from 'viem';

import { admitDevice, sessionChain, type DeviceGateDeps } from './deviceGate.js';
import { BASE_SEPOLIA_CHAIN_ID } from '../chain/deployments.js';
import type { Env } from '../env.js';
import type { EvaluatePepperResponse, PepperPoint } from '../services/attester.js';
import { checkOnChainAuthority } from '../services/authorityCheck.js';
import { createAuthorityMemo } from '../services/chat/authorityMemo.js';
import { integrityStatus, verifySignedRequest } from '../services/integrity/assertion.js';
import { utf8 } from '../services/integrity/bytes.js';
import { acceptedOf, integrityConfigOf } from '../services/integrity/config.js';
import { IntegrityError } from '../services/integrity/errors.js';
import { durablePepperCounter, takeEvaluation, type PepperCounter } from '../services/pepper/quota.js';
import { accountProvenance, isSalt, type Provenance } from '../services/pepper/provenance.js';
import { envReplayStore } from '../services/popReplayStore.js';
import { popAth, SESSION_TIER_MAX_LIFETIME_MS } from '../services/sessionAttestation.js';
import { forkTables } from '../services/testRelay.js';
import { attesterErrorCode } from './self.js';

export const PEPPER_MAX_BODY = 1024;
/** Past a slow token's life, with its clock's slack. */
const TOKEN_KEPT_MS = SESSION_TIER_MAX_LIFETIME_MS.slow + 5 * 60 * 1000;

export interface PepperRouteDeps extends DeviceGateDeps {
  counter(env: Env): PepperCounter | null;
  provenance(env: Env, account: Address, chainId: number, salt: Hex): Promise<Provenance>;
}

export const defaultPepperRouteDeps: PepperRouteDeps = {
  now: () => Date.now(),
  authorityCheck: (env, att) => checkOnChainAuthority(att, env, forkTables(env)),
  authorityMemo: createAuthorityMemo(),
  counter: (env) => (env.ATTACHMENT_QUOTA_DO ? durablePepperCounter(env.ATTACHMENT_QUOTA_DO) : null),
  provenance: (env, account, chainId, salt) => accountProvenance(env, account, chainId, salt, forkTables(env)),
};

type PepperContext = Context<{ Bindings: Env }>;

const log = (outcome: string) => console.log(JSON.stringify({ kind: 'pepper', outcome }));

const HEX = /^0x[0-9a-fA-F]{1,64}$/;
function isPoint(v: unknown): v is PepperPoint {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const { x, y } = v as Record<string, unknown>;
  return typeof x === 'string' && typeof y === 'string' && HEX.test(x) && HEX.test(y) && Object.keys(v).length === 2;
}

/** The attester's answer, field by field, or null when it is not one. */
function answerOf(v: EvaluatePepperResponse): EvaluatePepperResponse | null {
  const { pk, response_blinded, dlog_e, dlog_s } = v;
  if (!isPoint(pk) || !isPoint(response_blinded) || !HEX.test(dlog_e) || !HEX.test(dlog_s)) return null;
  return { pk: { x: pk.x, y: pk.y }, response_blinded: { x: response_blinded.x, y: response_blinded.y }, dlog_e, dlog_s };
}

/** A ceiling on the whole plane's evaluations a day, an emergency brake: none unless set, and a malformed one is none at all. */
function planeCapOf(env: Env): number | null | 'malformed' {
  const raw = env.PEPPER_DAILY_CAP?.trim();
  if (!raw) return null;
  return /^\d{1,6}$/.test(raw) ? Number(raw) : 'malformed';
}

/**
 * Production takes Base alone, where an account costs its deployment;
 * development and staging also take Base, for a fork of it (ZKPassport's
 * verifiers are there and nowhere else).
 */
export function chainsOf(env: Pick<Env, 'ENVIRONMENT'>): number[] {
  const chain = sessionChain(env);
  return chain === BASE_SEPOLIA_CHAIN_ID ? [BASE_SEPOLIA_CHAIN_ID, 8453] : [chain];
}

export function createPepperRoutes(deps: PepperRouteDeps = defaultPepperRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();

  const refuse = (c: PepperContext, status: 400 | 401 | 429 | 503, error: string, outcome = error) => {
    log(outcome);
    return c.json({ ok: false, error }, status);
  };

  routes.use('*', async (c, next) => {
    if (c.env.PEPPER_ENABLED !== 'true') return c.json({ ok: false, error: 'not_found' }, 404);
    await next();
    return;
  });

  routes.post('/evaluate', async (c) => {
    const admitted = await admitDevice(c, deps, {
      family: 'pepper',
      globalLimit: c.env.PEPPER_GLOBAL_RL,
      ipLimit: c.env.PEPPER_IP_RL,
      accountLimit: c.env.PEPPER_RL,
      accountKey: 'pepper',
      maxBody: PEPPER_MAX_BODY,
      keys: ['blindedQuery', 'salt'],
      tier: 'slow',
      chains: chainsOf(c.env),
    });
    if (admitted instanceof Response) return admitted;
    const { account, body, session, text, token } = admitted;
    const { blindedQuery, salt } = body;
    if (!isPoint(blindedQuery) || !isSalt(salt)) return refuse(c, 400, 'bad_request');

    // Not set is refused, never skipped: there is no evaluation without the gate.
    const config = integrityConfigOf(c.env);
    const replay = (deps.replayStore ?? envReplayStore)(c.env);
    const counter = deps.counter(c.env);
    const planeCap = planeCapOf(c.env);
    if (!config || !replay || !counter || planeCap === 'malformed') return refuse(c, 503, 'pepper_unconfigured');

    try {
      await verifySignedRequest(
        { header: c.req.header('Cofferdam-Integrity'), method: c.req.method, url: c.req.url, body: utf8(text), sessionToken: token },
        { secret: config.secret, ...acceptedOf(config), replay, now: deps.now() },
      );
    } catch (err) {
      const { status, error } = integrityStatus(err);
      return refuse(c, status, error, err instanceof IntegrityError ? `integrity_${err.code}` : error);
    }

    const origin = await deps.provenance(c.env, account, session.chainId, salt);
    if (origin === 'unavailable') return refuse(c, 503, 'pepper_unavailable', 'origin_unavailable');
    if (origin !== 'ours') return refuse(c, 401, 'attestation_rejected', 'origin');

    let taken;
    try {
      // One passkey prompt, one evaluation: the slow token is spent here, whatever comes of it.
      const ath = popAth(token);
      if (!(await replay.claim(`pepper:${ath}`, `tok:${ath}`, deps.now() + TOKEN_KEPT_MS, deps.now()))) return refuse(c, 401, 'step_up_required', 'token_spent');
      taken = await takeEvaluation(counter, config.secret, { chainId: session.chainId, account, publicKey: session.publicKey }, planeCap, deps.now());
    } catch {
      return refuse(c, 503, 'pepper_unavailable', 'quota_unavailable');
    }
    if (!taken.ok) {
      return taken.over === 'plane' ? refuse(c, 503, 'pepper_unavailable', 'plane_cap') : refuse(c, 429, 'pepper_quota', `quota_${taken.over}`);
    }

    try {
      const answer = answerOf(await c.env.ATTESTER.evaluatePepper({ blindedQuery: { x: blindedQuery.x, y: blindedQuery.y } }));
      if (!answer) throw new Error('not an answer');
      log('answered');
      return c.json({ ok: true, ...answer });
    } catch (err) {
      await taken.release();
      const code = attesterErrorCode(err);
      if (code === 'BAD_BLINDED_QUERY') return refuse(c, 400, 'bad_request', code);
      return refuse(c, 503, 'pepper_unavailable', code);
    }
  });

  return routes;
}

export const pepperRoutes = createPepperRoutes();
