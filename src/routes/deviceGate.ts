// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The gate `/v1/kyc`, `/v1/onramp` and `/v1/pepper` share: routes that hand a
 * person to a provider, or evaluate the pepper. In order: the family's global brake, its per-IP ceiling, the body
 * (capped, strict keys), a device-bound session pinned to the body's `account`
 * (never the path, so no request line names it) and to the chain the
 * environment serves, the on-chain High check (live on a slow route, the
 * five-minute memo on a fast one), then the account's own bucket, only now,
 * since account addresses are public.
 *
 * A v1 bearer token is refused: no client of these routes predates
 * device-bound sessions.
 */

import type { Context } from 'hono';
import { getAddress, isAddress, type Address } from 'viem';

import { BASE_SEPOLIA_CHAIN_ID } from '../chain/deployments.js';
import type { Env } from '../env.js';
import type { AuthorityCheck } from '../services/authorityCheck.js';
import { TIER } from '../services/ceremony.js';
import type { AuthorityMemo } from '../services/chat/authorityMemo.js';
import { envReplayStore, type ReplayStore } from '../services/popReplayStore.js';
import type { PasskeySession, SessionTier } from '../services/sessionAttestation.js';
import { checkSession, isRefusal, sessionToken } from '../services/sessionGate.js';

type GateContext = Context<{ Bindings: Env }>;

export interface DeviceGateDeps {
  now(): number;
  authorityCheck(env: Env, att: PasskeySession): Promise<AuthorityCheck>;
  authorityMemo: AuthorityMemo;
  replayStore?(env: Env): ReplayStore | null;
}

export interface DeviceGateOptions {
  /** The limiter keys' prefix: `<family>:global`, `<family>-ip:<ip>`. */
  family: string;
  globalLimit: RateLimit | undefined;
  ipLimit: RateLimit | undefined;
  /** The account's bucket and its key's prefix. */
  accountLimit: RateLimit | undefined;
  accountKey: string;
  maxBody: number;
  /** The body's keys beside `account`. */
  keys: readonly string[];
  tier: SessionTier | ((body: Record<string, unknown>) => SessionTier);
  /** Keys refused by name, so a client that sends a person's data learns it at once. */
  refused?: readonly string[];
  /** The chains a session may be for, in place of the one the environment serves. */
  chains?: readonly number[];
}

export interface AdmittedDevice {
  account: Address;
  body: Record<string, unknown>;
  /** The end user's IP as the edge saw it. */
  ip: string | undefined;
  /** The body as it came, the session, and the token that carried it. */
  text: string;
  session: PasskeySession;
  token: string;
}

/** Base mainnet, unless the environment is development or staging: a testnet key never opens a production record. */
export const sessionChain = (env: Pick<Env, 'ENVIRONMENT'>) => (env.ENVIRONMENT === 'development' || env.ENVIRONMENT === 'staging' ? BASE_SEPOLIA_CHAIN_ID : 8453);

export const rateLimited = (c: GateContext) => c.json({ ok: false, error: 'rate_limited', retryAfterSeconds: 60 }, 429);

export async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    return !(await rl.limit({ key })).success;
  } catch {
    return false;
  }
}

/** The body's text up to `max` bytes, or null over it; a missing or false content-length is caught by the read itself. */
export async function cappedText(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get('content-length') ?? 0) > max) return null;
  if (!req.body) return '';
  const reader = (req.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(all);
}

/** BCP 47, as both families take it. */
export const isLocale = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(v);

async function authority(deps: DeviceGateDeps, env: Env, att: PasskeySession, live: boolean): Promise<AuthorityCheck> {
  const remembered = live ? null : await deps.authorityMemo.get(att);
  if (remembered) return remembered;
  const check = await deps.authorityCheck(env, att);
  if (check.status === 'active' && check.tier === TIER.High) await deps.authorityMemo.put(att, check);
  return check;
}

export async function admitDevice(c: GateContext, deps: DeviceGateDeps, opts: DeviceGateOptions): Promise<AdmittedDevice | Response> {
  if (await overLimit(opts.globalLimit, `${opts.family}:global`)) return rateLimited(c);
  const ip = c.req.header('cf-connecting-ip');
  if (ip && (await overLimit(opts.ipLimit, `${opts.family}-ip:${ip}`))) return rateLimited(c);

  const text = await cappedText(c.req.raw, opts.maxBody);
  if (text === null) return c.json({ ok: false, error: 'body_too_large' }, 413);
  let body: Record<string, unknown> | null = null;
  try {
    const raw: unknown = JSON.parse(text);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) body = raw as Record<string, unknown>;
  } catch {
    // Answered below, without the parser's message, which quotes the body.
  }
  if (body) {
    const sent = Object.keys(body);
    const named = opts.refused?.find((k) => sent.includes(k));
    if (named) return c.json({ ok: false, error: 'field_not_accepted', field: named }, 400);
  }
  if (!body || typeof body.account !== 'string' || !isAddress(body.account) || Object.keys(body).some((k) => k !== 'account' && !opts.keys.includes(k))) {
    return c.json({ ok: false, error: 'bad_request' }, 400);
  }
  const account = getAddress(body.account);
  const tier = typeof opts.tier === 'function' ? opts.tier(body) : opts.tier;

  const result = await checkSession(
    { env: c.env, authorization: c.req.header('authorization'), proof: c.req.header('dpop'), method: c.req.method, url: c.req.url },
    { account, requiredTier: tier, v1MaxAgeMs: 0, now: deps.now(), replay: (deps.replayStore ?? envReplayStore)(c.env) },
  );
  if (isRefusal(result)) return c.json(result.body, result.status);
  if (result.tier === 'legacy') return c.json({ ok: false, error: 'attestation_rejected', message: 'a device-bound session is required' }, 401);
  if (!(opts.chains ?? [sessionChain(c.env)]).includes(result.session.chainId)) return c.json({ ok: false, error: 'attestation_rejected', reason: 'chain' }, 401);
  const check = await authority(deps, c.env, result.session, tier === 'slow');
  if (check.status === 'check_failed') return c.json({ ok: false, error: 'authority_check_unavailable' }, 503);
  if (check.status !== 'active' || check.tier !== TIER.High) return c.json({ ok: false, error: 'attestation_rejected', reason: 'authority' }, 401);

  if (await overLimit(opts.accountLimit, `${opts.accountKey}:${account.toLowerCase()}`)) return rateLimited(c);
  return { account, body, ip, text, session: result.session, token: sessionToken(c.req.header('authorization')) ?? '' };
}
