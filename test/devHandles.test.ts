// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
import { encodeAbiParameters, parseAbiParameters, sha256, stringToHex, zeroHash } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.js';
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
import worker, { matchesDev } from '../src/dev/handles.js';

const call = (path: string, method = 'GET', env = {} as Env) =>
  worker.fetch(new Request('http://127.0.0.1:18085/v1/handles/' + path, { method }), env);

describe('private handle boundary', () => {
  it('rejects unrelated routes, query strings and wrong verbs', async () => {
    expect((await call('search')).status).toBe(404);
    expect((await call('rename', 'POST')).status).toBe(404);
    expect((await call('hold')).status).toBe(404);
    expect((await call('sample/available?q=x')).status).toBe(403);
  });
  it('allows the full label length and refuses unsigned writes before touching storage', async () => {
    expect((await call('a'.repeat(64) + '/available')).status).toBe(503);
    expect((await call('a'.repeat(65) + '/available')).status).toBe(404);
    const env = {
      ENVIRONMENT: 'development', HANDLE_ANCHOR_ADDRESS: '0xbFc41E4C82A08719c0EE1f89b1358075d31F7993',
      BASE_SEPOLIA_RPC_URL: 'https://sepolia.base.org', CSA1_V1_ACCEPTED: 'false',
      HANDLES_DB: {}, HANDLE_REGISTRAR_KEY: 'test', HANDLES_MAP_KEY: 'test',
      KEY_BUDGET_DO: {}, ACCOUNT_SUCCESSION_DO: {}, POP_REPLAY_DO: {},
    } as unknown as Env;
    for (const path of ['mine', 'hold', 'claim']) expect((await call(path, 'POST', env)).status).toBe(401);
  });
  it('refuses unconfigured and production environments', async () => {
    expect((await call('sample/available')).status).toBe(503);
    expect((await call('claim', 'POST', { ENVIRONMENT: 'production' } as Env)).status).toBe(503);
  });
});

describe('the signer the handle service accepts', () => {
  const android = 'android:apk-key-hash:uvsZNIb_HP1Wi60eixsjaegt7bMJTGhO9JOhVjxU104';
  const iphone = 'https://cofferdam-dev.pages.dev';
  const assertion = (origin: unknown, rp = 'cofferdam-dev.pages.dev', flags = '05', extra = {}) =>
    encodeAbiParameters(parseAbiParameters('bytes32,bytes32,uint256,uint256,bytes,string'), [
      zeroHash, zeroHash, 0n, 0n, `${sha256(stringToHex(rp))}${flags}00000000`,
      JSON.stringify({ type: 'webauthn.get', origin, ...extra }),
    ]);
  it('takes the Dev app on Android and on iPhone', () => {
    expect(matchesDev(assertion(android))).toBe(true);
    expect(matchesDev(assertion(iphone))).toBe(true);
    expect(matchesDev(assertion(iphone, undefined, '1d', { crossOrigin: false }))).toBe(true);
  });
  it('refuses another origin, RP, missing verification and an embedded page', () => {
    for (const origin of ['https://cofferdam.xyz', 'http://cofferdam-dev.pages.dev', iphone + '.example.org', [iphone], undefined]) {
      expect(matchesDev(assertion(origin))).toBe(false);
    }
    expect(matchesDev(assertion(iphone, 'cofferdam.xyz'))).toBe(false);
    expect(matchesDev(assertion(iphone, undefined, '01'))).toBe(false);
    expect(matchesDev(assertion(iphone, undefined, undefined, { crossOrigin: true }))).toBe(false);
    expect(matchesDev(assertion(iphone, undefined, undefined, { topOrigin: iphone }))).toBe(false);
  });
});
