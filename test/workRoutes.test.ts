// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Work gate (`routes/workGate.ts`) as `/v1/work` serves it, through `POST /v1/work/document`: the body first, a
 * session pinned to the account and a High authority, the per-account bucket only after the gate behind the brake and
 * the per-IP ceiling, and the account's cap and the plane's budget before any model call. The document route's own
 * reading is `workDocumentRoute.test.ts`; the parse's, `workParseRoute.test.ts`.
 *
 * The block protocol's `/v1/work/classify` and `/v1/work/extract` were retired on 2026-12-11 (the founder; CVs no
 * longer took them, and nothing called them): both answer 404.
 */

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createWorkRoutes, type WorkRouteDeps } from '../src/routes/work.js';
import type { AuthorityCheck } from '../src/services/authorityCheck.js';
import { createAuthorityMemo } from '../src/services/chat/authorityMemo.js';
import { GLOBAL_USAGE_NAME, monthOf } from '../src/services/chatUsageStore.js';
import { fakeInference, memoryUsageStore, type FakeCall, type FakeResponses } from './fixtures/work/fakes.js';
import fixtures from './fixtures/sdk-attestations.json';

const fxAccount = fixtures.fields.accountAddress as string;
const issuedAt = fixtures.fields.issuedAt as number;
const now = issuedAt + 5_000;
const month = monthOf(now);
const bearer = { authorization: `Bearer ${fixtures.p256.token}` };
const HIGH: AuthorityCheck = { status: 'active', authorityId: 0, module: fxAccount as `0x${string}`, tier: 3 };
const STAGING = { ENVIRONMENT: 'staging', AI_GATEWAY_ID: 'cofferdam-strict', AI_GATEWAY_DOCUMENTS_ID: 'cofferdam-documents' };
const BODY = { account: fxAccount, text: 'CERTIFICADO DE CONCLUSÃO\nNR-35 Trabalho em Altura\nCarga horária: 8 horas' };

function limiter(deny: (key: string) => boolean = () => false) {
  const keys: string[] = [];
  return { keys, limit: async ({ key }: { key: string }) => (keys.push(key), { success: !deny(key) }) };
}

function app(env: Record<string, unknown>, deps: Partial<WorkRouteDeps> = {}, responses: FakeResponses = {}, calls: FakeCall[] = []) {
  const h = new Hono();
  h.route(
    '/v1/work',
    createWorkRoutes({
      attestationMaxAgeMs: 3_600_000,
      now: () => now,
      authorityCheck: async () => HIGH,
      authorityMemo: createAuthorityMemo({ edge: null }),
      // The model's answer is not what these tests read: a failed reading answers 502 after the gate let it through.
      inference: () => fakeInference({ 'work-document': new Error('down'), ...responses }, calls),
      ...deps,
    }),
  );
  return (path: string, body: unknown, headers: Record<string, string> = bearer) =>
    h.request(`/v1/work/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }, env as never);
}

describe('the Work gate, through POST /v1/work/document', () => {
  it('rejects a bad body before anything else', async () => {
    const post = app(STAGING);
    expect((await post('document', { account: 'x', text: 'a' })).status).toBe(400);
    expect((await post('document', [1, 2])).status).toBe(400);
  });

  it('requires a session pinned to the account and a High authority on it', async () => {
    expect(await (await app(STAGING)('document', BODY, {})).json()).toMatchObject({ error: 'attestation_required' });
    expect((await app(STAGING, { authorityCheck: async () => ({ ...HIGH, tier: 1 }) })('document', BODY)).status).toBe(401);
    expect((await app(STAGING)('document', { ...BODY, account: '0x' + '12'.repeat(20) })).status).toBe(401);
  });

  it('counts the per-account bucket only after the gate, behind the brake and the per-IP ceiling', async () => {
    const rl = limiter();
    await app({ ...STAGING, WORK_RL: rl }, { authorityCheck: async () => ({ status: 'not_found' }) })('document', BODY);
    expect(rl.keys).toEqual(['work:global']);
    await app({ ...STAGING, WORK_RL: rl })('document', BODY);
    expect(rl.keys).toEqual(['work:global', 'work:global', `work:${fxAccount.toLowerCase()}`]);

    const ip = limiter(() => true);
    const res = await app({ ...STAGING, WORK_IP_RL: ip })('document', BODY, { ...bearer, 'cf-connecting-ip': '203.0.113.7' });
    expect(res.status).toBe(429);
    expect(ip.keys).toEqual(['work-ip:203.0.113.7']);
  });

  it('refuses past the account’s cap or the plane’s budget before any model call', async () => {
    const calls: FakeCall[] = [];
    const full = new Map([[`${fxAccount.toLowerCase()}:${month}`, { month, turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd: 60_000, lastTurnAt: 0, models: [] }]]);
    const capped = await app({ ...STAGING, CHAT_MONTHLY_USD_CAP: '0.06' }, { usageStore: () => memoryUsageStore(full).store }, {}, calls)('document', BODY);
    expect(capped.status).toBe(429);
    expect(await capped.json()).toMatchObject({ error: 'fair_use_cap' });

    const spent = new Map([[`${GLOBAL_USAGE_NAME}:${month}`, { month, turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd: 500_000_000, lastTurnAt: 0, models: [] }]]);
    const braked = await app({ ...STAGING, AI_MONTHLY_BUDGET_USD: '500' }, { usageStore: () => memoryUsageStore(spent).store }, {}, calls)('document', BODY);
    expect(braked.status).toBe(503);
    expect(await braked.json()).toMatchObject({ error: 'ai_budget_reached' });
    expect(calls).toEqual([]);
  });

  it('counts and stops free and paid use apart once paid use has an amount, and together until then', async () => {
    const row = (estimatedMicroUsd: number) => ({ month, turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd, lastTurnAt: 0, models: [] });
    const PAID = { DEV_PRO_ROOTS: fxAccount.toLowerCase() };
    const read = async (env: Record<string, unknown>, free: number, paid: number) => {
      const usage = memoryUsageStore(new Map([[`plane:global:${month}`, row(free)], [`plane:global:paid:${month}`, row(paid)]]));
      const res = await app({ ...STAGING, AI_MONTHLY_BUDGET_USD: '500', ...env }, { usageStore: () => usage.store })('document', BODY);
      return { braked: res.status === 503, sides: [...new Set(usage.recorded.flatMap((r) => r.side ?? []))] };
    };
    const both = { AI_MONTHLY_PAID_BUDGET_USD: '7' };
    expect(await read(both, 500_000_000, 0)).toEqual({ braked: true, sides: [] });
    expect(await read({ ...both, ...PAID }, 500_000_000, 0)).toEqual({ braked: false, sides: ['paid'] });
    expect(await read(both, 0, 7_000_000)).toEqual({ braked: false, sides: ['free'] });
    expect(await read({ ...both, ...PAID }, 0, 7_000_000)).toEqual({ braked: true, sides: [] });
    // No paid amount: 300 + 200 reach the one total for both.
    expect((await read({}, 300_000_000, 200_000_000)).braked).toBe(true);
    expect((await read(PAID, 300_000_000, 200_000_000)).braked).toBe(true);
    expect(await read(PAID, 300_000_000, 199_999_999)).toEqual({ braked: false, sides: ['paid'] });
  });

  it('never answers one side with the other’s last read: one route instance, two requests at the same time', async () => {
    const row = (estimatedMicroUsd: number) => ({ month, turns: 0, tokensIn: 0, tokensOut: 0, routerCalls: 0, estimatedMicroUsd, lastTurnAt: 0, models: [] });
    const ask = async (free: number, paid: number, order: ('free' | 'paid')[]) => {
      const usage = memoryUsageStore(new Map([[`plane:global:${month}`, row(free)], [`plane:global:paid:${month}`, row(paid)]]));
      const env: Record<string, unknown> = { ...STAGING, AI_MONTHLY_BUDGET_USD: '500', AI_MONTHLY_PAID_BUDGET_USD: '7' };
      const post = app(env, { usageStore: () => usage.store });
      const out: string[] = [];
      for (const side of order) {
        // The same routes and account; only the account's plan differs.
        env.DEV_PRO_ROOTS = side === 'paid' ? fxAccount.toLowerCase() : '';
        const res = await post('document', BODY);
        const { error } = (await res.json()) as { error: string };
        out.push(`${side} ${error === 'ai_budget_reached' ? `${res.status} ${error}` : 'went on'}`);
      }
      return { out, sides: [...new Set(usage.recorded.flatMap((r) => r.side ?? []))] };
    };
    expect(await ask(500_000_000, 0, ['free', 'paid'])).toEqual({ out: ['free 503 ai_budget_reached', 'paid went on'], sides: ['paid'] });
    expect(await ask(0, 7_000_000, ['paid', 'free'])).toEqual({ out: ['paid 503 ai_budget_reached', 'free went on'], sides: ['free'] });
    // And the side that goes on first.
    expect(await ask(500_000_000, 0, ['paid', 'free'])).toEqual({ out: ['paid went on', 'free 503 ai_budget_reached'], sides: ['paid'] });
    expect(await ask(0, 7_000_000, ['free', 'paid'])).toEqual({ out: ['free went on', 'paid 503 ai_budget_reached'], sides: ['free'] });
  });

  it('answers 503 without Workers AI', async () => {
    expect((await app(STAGING, { inference: () => null })('document', BODY)).status).toBe(503);
  });
});

describe('the retired block protocol', () => {
  it('answers 404 on /v1/work/classify and /v1/work/extract, calling no model', async () => {
    const calls: FakeCall[] = [];
    const post = app(STAGING, {}, {}, calls);
    const block = { kind: 'experience', lang: 'en', text: 'Service Plumber\nJan 2018 – Present' };
    expect((await post('extract', { account: fxAccount, block })).status).toBe(404);
    expect((await post('classify', { account: fxAccount, blocks: [block] })).status).toBe(404);
    expect(calls).toEqual([]);
  });
});
