// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /v1/jobs/escrow`: the plane creates a job's `CofferdamSpotEscrow` for the hirer (`docs/product/work-wallet.md`,
 * Matching and award step 3; workspace decisions 0087 question 23 and 0103 question 3; `services/escrows/create.ts`).
 * A 404 unless `ESCROW_CREATE_ENABLED` is exactly `"true"`.
 *
 * In order: the device gate (`deviceGate.ts`: the brake, the per-IP ceiling, the body with strict keys, a fast
 * device-bound session pinned to the body's `account` on a chain with a factory, an active High, then `ESCROW_RL`);
 * the account not moved to a successor (`rootRefusal`, decision 0114); the request read strictly; the chain, the
 * creator and the arbiter configured; the escrow already at the job's address, answered before anything that could
 * refuse a new one; then a start not yet past, KYC's funding checkpoint (`enforceKyc(env, 'funding', account)`,
 * decision 0103 rule 2, off while `KYC_ENFORCEMENT` is), the account's creates for the day (`ESCROW_DAILY_CREATES`,
 * `429 escrow_daily_limit`; `503 escrow_quota_unprovisioned` with `ATTACHMENT_QUOTA_DO` unbound outside development),
 * and the create. A retry with the same terms finds the same address only while the request and `ESCROW_DEFAULTS`
 * are the same: another policy is another address.
 *
 * Answers `{ ok, state, escrow, salt, chainId, factory, token, policy, txHash? }`: `created` or `exists` (201 and 200),
 * `pending` (202, the receipt not read within `RECEIPT_WAIT_MS`; the phone reads the address's code, and the same
 * request again answers `exists` once it is there), or `422 escrow_create_reverted`. The hirer's phone checks the
 * policy against its own terms before it funds. The log line names the outcome and the chain, never the account, the
 * terms' hash or the escrow.
 */

import { Hono, type Context } from 'hono';
import type { Address } from 'viem';

import { admitDevice, sessionChain, type DeviceGateDeps } from './deviceGate.js';
import type { Env } from '../env.js';
import { rootRefusal } from '../services/accountSuccession.js';
import { checkOnChainAuthority } from '../services/authorityCheck.js';
import { createAuthorityMemo } from '../services/chat/authorityMemo.js';
import { EscrowBudgetStop, EscrowCreateRefused, EscrowSendUncertain, escrowTokenAddress, rpcEscrowChain, type EscrowChainResult } from '../services/escrows/chain.js';
import { arbiterFor, createEscrow, NO_ARBITER, ESCROW_BODY_KEYS, escrowPolicy, escrowSalt, findEscrow, readEscrowRequest, startPassed, type SpotPolicy } from '../services/escrows/create.js';
import { takeCreate } from '../services/escrows/quota.js';
import { recordEscrow } from '../services/escrows/watch.js';
import { durablePepperCounter, type PepperCounter } from '../services/pepper/quota.js';
import { enforceKyc, type KycGate } from '../services/kyc/checkpoints.js';

export const ESCROW_MAX_BODY = 1024;
/** How long the route waits for the create's receipt before answering `pending`. */
export const RECEIPT_WAIT_MS = 20_000;

export interface EscrowRouteDeps extends DeviceGateDeps {
  chain(env: Env, chainId: number): EscrowChainResult;
  kyc(env: Env, account: Address): Promise<KycGate>;
  moved(env: Env, account: Address): ReturnType<typeof rootRefusal>;
  /** Each account's creates in a day (`services/escrows/quota.ts`); null while `ATTACHMENT_QUOTA_DO` is unbound. */
  counter(env: Env): PepperCounter | null;
}

export const defaultEscrowRouteDeps: EscrowRouteDeps = {
  now: () => Date.now(),
  authorityCheck: (env, att) => checkOnChainAuthority(att, env),
  authorityMemo: createAuthorityMemo(),
  chain: rpcEscrowChain,
  kyc: (env, account) => enforceKyc(env, 'funding', account),
  moved: rootRefusal,
  counter: (env) => (env.ATTACHMENT_QUOTA_DO ? durablePepperCounter(env.ATTACHMENT_QUOTA_DO) : null),
};

type EscrowContext = Context<{ Bindings: Env }>;

const log = (outcome: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ event: 'jobs_escrow', outcome, ...fields }));

/** The policy as JSON, its numbers as strings where they may exceed 2^53. */
const policyJson = (p: SpotPolicy) => ({
  ...p,
  amount: p.amount.toString(),
  jobStartTime: p.jobStartTime.toString(),
});

export function createEscrowRoutes(deps: EscrowRouteDeps = defaultEscrowRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();

  const refuse = (c: EscrowContext, status: 400 | 403 | 422 | 429 | 503, error: string, extra: Record<string, unknown> = {}) => {
    log(error);
    return c.json({ ok: false, error, ...extra }, status);
  };

  routes.use('/escrow', async (c, next) => {
    if (c.env.ESCROW_CREATE_ENABLED !== 'true') return c.json({ ok: false, error: 'not_found' }, 404);
    await next();
    return;
  });

  routes.post('/escrow', async (c) => {
    const admitted = await admitDevice(c, deps, {
      family: 'escrow',
      globalLimit: c.env.ESCROW_GLOBAL_RL,
      ipLimit: c.env.ESCROW_IP_RL,
      accountLimit: c.env.ESCROW_RL,
      accountKey: 'escrow',
      maxBody: ESCROW_MAX_BODY,
      keys: ESCROW_BODY_KEYS,
      tier: 'fast',
      // The chain the environment serves (a testnet key never opens a production record); a chain without an
      // `EscrowFactory` in the plane's deployments then answers `chain_unsupported`: Base mainnet today.
      chains: [sessionChain(c.env)],
    });
    if (admitted instanceof Response) return admitted;
    const { account, body, session } = admitted;

    const moved = await deps.moved(c.env, account);
    if (moved) return c.json(moved.body, moved.status);

    const nowS = Math.floor(deps.now() / 1000);
    const req = readEscrowRequest(body, nowS, 'allow');
    if ('field' in req) return refuse(c, 400, 'bad_request', { field: req.field });

    const chainId = session.chainId;
    const chain = deps.chain(c.env, chainId);
    if (!chain.ok) return refuse(c, 503, chain.error);
    const token = escrowTokenAddress(chainId, req.token);
    if (!token) return refuse(c, 400, 'bad_request', { field: 'token' });
    // No arbiter configured for the chain: the escrow names none (`NO_ARBITER`), until arbitration plugs in.
    const arbiter = arbiterFor(c.env.ESCROW_ARBITERS, chainId) ?? NO_ARBITER;
    // The contract refuses an arbiter that is the funder; the plane says so first, by name.
    if (arbiter.toLowerCase() === account.toLowerCase()) return refuse(c, 503, 'escrow_arbiter_invalid');

    const policy = escrowPolicy(req, account, arbiter);
    const salt = escrowSalt(req.termsHash);
    const answer = (state: string, escrow: string, txHash?: string) => ({
      state,
      escrow,
      salt,
      chainId,
      factory: chain.chain.factory,
      token,
      policy: policyJson(policy),
      ...(txHash ? { txHash } : {}),
    });

    // The dispute watch keeps every escrow the plane created or found for a job (decision 0130 rule 12); a failed write
    // never fails the request, and asking again records it then.
    const watch = async (escrow: Address) => {
      if (!c.env.WORK_DB) return;
      try {
        await recordEscrow(c.env.WORK_DB, chainId, escrow, deps.now());
      } catch {
        log('escrow_watch_unrecorded', { chainId });
      }
    };

    try {
      // An earlier request's escrow is answered before anything that could refuse a new one (a start now past, KYC,
      // the day's creates): a lost answer is always safe to ask again.
      const found = await findEscrow(chain.chain, token, policy, salt);
      if (found.exists) {
        await watch(found.escrow);
        log('exists', { chainId });
        return c.json({ ok: true, ...answer('exists', found.escrow) }, 200);
      }
      if (startPassed(req, nowS)) return refuse(c, 400, 'bad_request', { field: 'start' });

      const kyc = await deps.kyc(c.env, account);
      // A person sees a generic refusal for a block (decision 0103 rule 9); the reason stays on the plane.
      if (!kyc.allowed) return refuse(c, kyc.reason === 'unavailable' ? 503 : 403, kyc.reason === 'unavailable' ? 'kyc_unavailable' : 'kyc_required');

      const counter = deps.counter(c.env);
      if (!counter && c.env.ENVIRONMENT !== 'development') return refuse(c, 503, 'escrow_quota_unprovisioned');
      const taken = counter ? await takeCreate(counter, chainId, account, deps.now()) : null;
      if (taken && !taken.ok) return refuse(c, 429, 'escrow_daily_limit');
      try {
        const outcome = await createEscrow(chain.chain, token, policy, salt, RECEIPT_WAIT_MS, found);
        if (outcome.state !== 'reverted') await watch(outcome.escrow);
        log(outcome.state, { chainId });
        if (outcome.state === 'reverted') return c.json({ ok: false, error: 'escrow_create_reverted', ...answer('reverted', outcome.escrow, outcome.txHash) }, 422);
        const status = outcome.state === 'created' ? 201 : outcome.state === 'pending' ? 202 : 200;
        return c.json({ ok: true, ...answer(outcome.state, outcome.escrow, outcome.txHash) }, status);
      } catch (err) {
        // Nothing went out: the day's create is given back. An uncertain send keeps it.
        if (taken?.ok && !(err instanceof EscrowSendUncertain)) await taken.release();
        throw err;
      }
    } catch (err) {
      if (err instanceof EscrowCreateRefused) return refuse(c, 422, 'escrow_create_refused', { reason: err.reason });
      if (err instanceof EscrowBudgetStop) return refuse(c, 503, 'escrow_budget_exhausted');
      // Unknown whether it went out: the same request again finds the escrow at its address, or creates it.
      if (err instanceof EscrowSendUncertain) return refuse(c, 503, 'escrow_create_uncertain');
      log('escrow_create_unavailable', { error: err instanceof Error ? err.name : 'error' });
      return c.json({ ok: false, error: 'escrow_create_unavailable' }, 503);
    }
  });

  return routes;
}

export const escrowRoutes = createEscrowRoutes();
