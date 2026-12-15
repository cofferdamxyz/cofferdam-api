// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Browsing in its own Worker (the founder, 2026-12-15): `cofferdam-browser` (`browser/`) holds the only `BROWSER`
 * binding, and the plane drives it over `BROWSER_RUN` (`src/services/browse/remote.ts`). Here: the plane's adapter
 * (`rpcDriver.ts`) against a fake RPC target, the browser Worker's `DriverTarget` and `BrowserEntrypoint` against a fake
 * driver and a fake `BROWSER`, and the executor's guards end to end through both, all without a network.
 */

import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  RpcTarget: class {},
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

import { BrowserEntrypoint, DriverTarget, type Env as BrowserEnv } from '../browser/src/index.js';
import { browserFor } from '../src/services/browse/browserEnv.js';
import { NavigationAborted, type InterceptedRequest, type MainResponse, type RequestVerdict } from '../src/services/browse/driver.js';
import { BrowseSession } from '../src/services/browse/executor.js';
import { PrivateHostCheck, type Resolver } from '../src/services/browse/privateHost.js';
import type { BrowserRunBinding, RemoteDriver, RemoteResult } from '../src/services/browse/remote.js';
import { rpcDriver } from '../src/services/browse/rpcDriver.js';
import { FakeBrowserDriver } from './fixtures/browse/fakeBrowserDriver.js';

const ok = { ok: true, value: null } as const;

/** A remote target as the plane sees it over RPC, recording what it was asked. */
class FakeRemote implements RemoteDriver {
  readonly calls: string[] = [];
  request: ((req: InterceptedRequest) => Promise<RequestVerdict>) | null = null;
  response: ((res: MainResponse) => unknown) | null = null;
  disposed = 0;
  answers: Partial<Record<keyof RemoteDriver, RemoteResult<unknown>>> = {};
  throwOn: string | null = null;

  private answer<T>(name: keyof RemoteDriver, value: T): Promise<RemoteResult<T>> {
    this.calls.push(name);
    if (this.throwOn === name) return Promise.reject(Object.assign(new Error('Navigation to https://ana.example/?e=ana@example.com failed'), { name: 'ProtocolError' }));
    return Promise.resolve((this.answers[name] as RemoteResult<T> | undefined) ?? { ok: true, value });
  }

  onRequest(handler: (req: InterceptedRequest) => Promise<RequestVerdict>): Promise<void> {
    this.calls.push('onRequest');
    this.request = handler;
    return Promise.resolve();
  }
  onMainResponse(handler: (res: MainResponse) => unknown): Promise<void> {
    this.calls.push('onMainResponse');
    this.response = handler;
    return Promise.resolve();
  }
  denyDownloads = () => this.answer('denyDownloads', null);
  open = (_url: string) => this.answer('open', null);
  snapshot = () => this.answer('snapshot', { url: 'https://shop.example/', title: 'Shop', nodes: [] });
  click = (_ref: string) => this.answer('click', null);
  type = (_ref: string, _text: string) => this.answer('type', null);
  scroll = (_d: 'up' | 'down') => this.answer('scroll', null);
  back = () => this.answer('back', null);
  wait = (_s: number) => this.answer('wait', null);
  close = () => this.answer('close', null);
  [Symbol.dispose]() {
    this.disposed += 1;
  }
}

function fakeBinding(remote = new FakeRemote()) {
  let made = 0;
  const binding: BrowserRunBinding = {
    newDriver: () => {
      made += 1;
      return Promise.resolve(remote);
    },
    markdown: () => Promise.reject(new Error('not used')),
  };
  return { binding, remote, made: () => made };
}

describe('the plane’s driver over BROWSER_RUN (rpcDriver.ts)', () => {
  it('asks for the remote driver on first use, hands it the handlers first, and calls them back', async () => {
    const { binding, remote, made } = fakeBinding();
    const driver = rpcDriver(binding);
    const seen: MainResponse[] = [];
    driver.onRequest(async (req) => (req.url.startsWith('https://shop.example/') ? 'continue' : 'abort'));
    driver.onMainResponse((res) => seen.push(res));
    expect(made()).toBe(0);
    await driver.denyDownloads();
    await driver.open('https://shop.example/');
    expect(made()).toBe(1);
    expect(remote.calls).toEqual(['onRequest', 'onMainResponse', 'denyDownloads', 'open']);
    // The browser Worker calls back for every request; the plane's handler decides.
    expect(await remote.request!({ method: 'GET', url: 'https://shop.example/a.js', navigation: false })).toBe('continue');
    expect(await remote.request!({ method: 'GET', url: 'https://evil.example/', navigation: false })).toBe('abort');
    remote.response!({ status: 200, headers: {}, url: 'https://shop.example/' });
    expect(seen).toEqual([{ status: 200, headers: {}, url: 'https://shop.example/' }]);
    expect((await driver.snapshot()).title).toBe('Shop');
  });

  it('aborts every request when the handler is unset, throws or answers anything but continue', async () => {
    const { binding, remote } = fakeBinding();
    const driver = rpcDriver(binding);
    await driver.open('https://shop.example/');
    const req = { method: 'GET', url: 'https://shop.example/', navigation: true };
    expect(await remote.request!(req)).toBe('abort');
    driver.onRequest(() => Promise.reject(new Error('guard failed')));
    expect(await remote.request!(req)).toBe('abort');
    driver.onRequest(() => Promise.resolve('Continue' as RequestVerdict));
    expect(await remote.request!(req)).toBe('abort');
  });

  it('surfaces a remote failure by name only, NavigationAborted as the executor’s class', async () => {
    const { binding, remote } = fakeBinding();
    const driver = rpcDriver(binding);
    remote.answers.open = { ok: false, error: 'NavigationAborted' };
    await expect(driver.open('https://shop.example/')).rejects.toBeInstanceOf(NavigationAborted);
    remote.answers.click = { ok: false, error: 'TimeoutError' };
    const err = await driver.click('12').catch((e: Error) => e);
    expect(err).toMatchObject({ name: 'TimeoutError', message: 'browser_error' });
    remote.throwOn = 'scroll';
    const thrown = await driver.scroll('down').catch((e: Error) => e);
    expect(thrown).toMatchObject({ name: 'ProtocolError', message: 'browser_error' });
    expect(JSON.stringify(thrown) + String(thrown)).not.toContain('ana');
  });

  it('closes and disposes the remote target once, and refuses calls after', async () => {
    const { binding, remote } = fakeBinding();
    const driver = rpcDriver(binding);
    await driver.open('https://shop.example/');
    await driver.close();
    await driver.close();
    expect(remote.calls.filter((c) => c === 'close')).toHaveLength(1);
    expect(remote.disposed).toBe(1);
    await expect(driver.snapshot()).rejects.toMatchObject({ name: 'BrowserClosed' });
  });

  it('closes without asking for a browser it never opened, and disposes on a failed close', async () => {
    const never = fakeBinding();
    await rpcDriver(never.binding).close();
    expect(never.made()).toBe(0);
    const { binding, remote } = fakeBinding();
    const driver = rpcDriver(binding);
    await driver.open('https://shop.example/');
    remote.answers.close = { ok: false, error: 'TargetCloseError' };
    await expect(driver.close()).rejects.toMatchObject({ name: 'TargetCloseError' });
    expect(remote.disposed).toBe(1);
  });

  it('fails by name when the browser Worker cannot be reached', async () => {
    const binding: BrowserRunBinding = {
      newDriver: () => Promise.reject(Object.assign(new Error('Service binding cofferdam-browser not found'), { name: 'TypeError' })),
      markdown: () => Promise.reject(new Error('x')),
    };
    await expect(rpcDriver(binding).open('https://shop.example/')).rejects.toMatchObject({ name: 'TypeError', message: 'browser_error' });
  });
});

describe('the env shim over BROWSER_RUN', () => {
  it('is unbound without BROWSER_RUN, never reads it with the flag off, and builds the RPC driver', () => {
    expect(browserFor({ COMPUTER_USE: 'on' })).toEqual({ ok: false, reason: 'unbound' });
    expect(browserFor({ COMPUTER_USE: 'on', BROWSER_RUN: undefined })).toEqual({ ok: false, reason: 'unbound' });
    const touching = {
      COMPUTER_USE: 'off',
      get BROWSER_RUN(): BrowserRunBinding {
        throw new Error('read with the flag off');
      },
    };
    expect(browserFor(touching)).toEqual({ ok: false, reason: 'flag_off' });
    const { binding, made } = fakeBinding();
    expect(browserFor({ COMPUTER_USE: 'on', BROWSER_RUN: binding }).ok).toBe(true);
    expect(made()).toBe(0); // nothing is asked of the browser Worker until the first action
  });
});

describe('cofferdam-browser (browser/src/index.ts)', () => {
  let spies: ReturnType<typeof vi.spyOn>[] = [];
  beforeEach(() => {
    spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
  });
  afterEach(() => {
    for (const s of spies) {
      expect(s).not.toHaveBeenCalled();
      s.mockRestore();
    }
  });

  /** A function stub as the target receives it: `dup()` gives a handle it must dispose. */
  function stub<A, R>(fn: (a: A) => R) {
    const counts = { dups: 0, disposed: 0 };
    const s = Object.assign((a: A) => fn(a), {
      dup: () => {
        counts.dups += 1;
        return Object.assign((a: A) => fn(a), { [Symbol.dispose]: () => (counts.disposed += 1) });
      },
    });
    return { s, counts };
  }

  it('keeps the plane’s handler stubs, calls them for every request and lets them go on close', async () => {
    const fake = new FakeBrowserDriver({
      'https://shop.example/': { title: 'Shop', nodes: [{ ref: 'e1', role: 'heading', name: 'Lamps' }], subrequests: [{ method: 'GET', url: 'https://evil.example/p' }] },
    });
    const target = new DriverTarget(fake);
    const asked: string[] = [];
    const req = stub(async (r: InterceptedRequest) => (asked.push(r.url), r.url.startsWith('https://shop.example/') ? 'continue' : 'abort') as RequestVerdict);
    const res = stub((_r: MainResponse) => undefined);
    await target.onRequest(req.s);
    await target.onMainResponse(res.s);
    expect(req.counts.dups).toBe(1);
    expect(await target.open('https://shop.example/')).toEqual(ok);
    expect(asked).toEqual(['https://shop.example/', 'https://evil.example/p']);
    expect(fake.aborted.map((r) => r.url)).toEqual(['https://evil.example/p']);
    const snap = await target.snapshot();
    expect(snap).toMatchObject({ ok: true, value: { title: 'Shop' } });
    expect(await target.close()).toEqual(ok);
    expect(await target.close()).toEqual(ok);
    expect(fake.closed).toBe(1);
    expect([req.counts.disposed, res.counts.disposed]).toEqual([1, 1]);
    expect(await target.open('https://shop.example/')).toEqual({ ok: false, error: 'BrowserClosed' });
  });

  it('aborts every request before a handler is set, and answers errors by name, never message', async () => {
    const fake = new FakeBrowserDriver({ 'https://shop.example/': { title: 'Shop', nodes: [] } });
    const target = new DriverTarget(fake);
    expect(await target.open('https://shop.example/')).toEqual({ ok: false, error: 'NavigationAborted' });
    fake.failNext = Object.assign(new Error('net::ERR at https://ana.example/?e=ana@example.com'), { name: 'Protocol Error: with spaces' });
    expect(await target.snapshot()).toEqual({ ok: false, error: 'Error' });
    fake.failNext = Object.assign(new Error('at https://ana.example/'), { name: 'TimeoutError' });
    expect(await target.click('e1')).toEqual({ ok: false, error: 'TimeoutError' });
    expect(await target.scroll('sideways' as 'up')).toEqual({ ok: false, error: 'BadArgument' });
    expect(await target.type('e1', 'x'.repeat(10_001))).toEqual({ ok: false, error: 'BadArgument' });
  });

  it('answers an action only once its main response has reached the plane', async () => {
    const fake = new FakeBrowserDriver({ 'https://shop.example/': { title: 'Shop', nodes: [] } });
    const target = new DriverTarget(fake);
    await target.onRequest(() => Promise.resolve('continue'));
    let arrived: MainResponse | null = null;
    // A slow crossing back to the plane.
    await target.onMainResponse((res) => new Promise((r) => setTimeout(() => r((arrived = res)), 20)));
    expect(await target.open('https://shop.example/')).toEqual(ok);
    expect(arrived).toMatchObject({ status: 200, url: 'https://shop.example/' });
  });

  it('closes the browser when the plane disposes its stub', async () => {
    const fake = new FakeBrowserDriver({});
    const target = new DriverTarget(fake);
    target[Symbol.dispose]();
    await Promise.resolve();
    expect(fake.closed).toBe(1);
  });

  it('answers newDriver with a target over Browser Run that opens nothing until asked', async () => {
    const BROWSER = new Proxy({}, { get: () => { throw new Error('the binding was used'); } }) as unknown as Fetcher;
    const entry = new BrowserEntrypoint({} as ExecutionContext, { BROWSER } as BrowserEnv);
    const target = await entry.newDriver();
    expect(target).toBeInstanceOf(DriverTarget);
    expect(await target.close()).toEqual(ok);
  });

  it('runs the markdown quick action and reduces its answer, with a ceiling and no message out', async () => {
    const calls: unknown[] = [];
    const quickAction = (action: string, options: Record<string, unknown>) => {
      calls.push([action, options]);
      return Promise.resolve(new Response(JSON.stringify({ success: true, result: '# Hi', meta: {} }), { headers: { 'x-browser-ms-used': '1200', 'set-cookie': 'a=b' } }));
    };
    const entry = new BrowserEntrypoint({} as ExecutionContext, { BROWSER: { quickAction } as unknown as Fetcher });
    const options = { url: 'https://weather.example/', bestAttempt: true };
    expect(await entry.markdown(options)).toEqual({ status: 200, headers: { 'x-browser-ms-used': '1200' }, body: JSON.stringify({ success: true, result: '# Hi', meta: {} }) });
    expect(calls).toEqual([['markdown', options]]);
    expect(await entry.markdown({ url: 'http://weather.example/' })).toEqual({ status: 400, headers: {}, body: '' });
    expect(calls).toHaveLength(1);
    const failing = new BrowserEntrypoint({} as ExecutionContext, {
      BROWSER: { quickAction: () => Promise.reject(new Error('failed for https://weather.example/?e=ana@example.com')) } as unknown as Fetcher,
    });
    expect(await failing.markdown(options)).toEqual({ status: 502, headers: {}, body: '' });
    const unbound = new BrowserEntrypoint({} as ExecutionContext, { BROWSER: {} as Fetcher });
    expect(await unbound.markdown(options)).toEqual({ status: 503, headers: {}, body: '' });
  });

  it('answers 404 to fetch, holds only the BROWSER binding and calls no console', async () => {
    const worker = (await import('../browser/src/index.js')).default;
    expect(worker.fetch().status).toBe(404);
    const raw = readFileSync(new URL('../browser/wrangler.jsonc', import.meta.url), 'utf8');
    const config = JSON.parse(raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')) as Record<string, unknown>;
    expect(config).toMatchObject({ name: 'cofferdam-browser', workers_dev: false, observability: { enabled: false }, logpush: false, browser: { binding: 'BROWSER' } });
    for (const k of ['routes', 'route', 'vars', 'kv_namespaces', 'd1_databases', 'r2_buckets', 'durable_objects', 'services', 'queues', 'analytics_engine_datasets', 'ai', 'hyperdrive', 'vectorize'])
      expect(config, k).not.toHaveProperty(k);
    for (const f of ['../browser/src/index.ts', '../src/services/browse/puppeteerDriver.ts', '../src/services/browse/remote.ts', '../src/services/browse/driver.ts', '../src/services/web/body.ts'])
      expect(readFileSync(new URL(f, import.meta.url), 'utf8'), f).not.toMatch(/\bconsole\./);
  });
});

describe('the executor’s guards through both sides', () => {
  const DNS: Record<string, string[]> = { 'shop.example': ['93.184.216.34'], 'cdn.example': ['93.184.216.36'], 'internal.example': ['10.0.0.5'] };
  const resolver: Resolver = async (host) => DNS[host] ?? [];

  it('runs the plane’s request guard for the browser Worker’s requests and records the main response', async () => {
    const fake = new FakeBrowserDriver({
      'https://shop.example/': {
        title: 'Shop',
        nodes: [{ ref: 'e1', role: 'heading', name: 'Lamps' }],
        subrequests: [
          { method: 'GET', url: 'https://cdn.example/app.js' },
          { method: 'GET', url: 'https://internal.example/x.png' },
          { method: 'GET', url: 'https://cdn.example/p?u=ana%40example.com' },
        ],
      },
      'https://shop.example/go': { title: '', nodes: [], redirect: 'https://internal.example/' },
    });
    let target: DriverTarget | null = null;
    const binding: BrowserRunBinding = {
      newDriver: () => Promise.resolve((target = new DriverTarget(fake))),
      markdown: () => Promise.reject(new Error('not used')),
    };
    const logs: Record<string, unknown>[] = [];
    const session = new BrowseSession({
      driver: rpcDriver(binding),
      hosts: new PrivateHostCheck(resolver),
      flags: () => ({ computerUse: 'on', x402Payments: 'off' }),
      log: (f) => logs.push(f),
      now: () => 1_000_000,
      newRef: () => 'ref_000001',
      limits: { steps: 20, seconds: 300 },
    });
    const opened = await session.step({ action: 'open', url: 'https://shop.example/' });
    expect(opened).toMatchObject({ ok: true, step: { output: { host: 'shop.example', title: 'Shop' } } });
    expect(fake.sent.map((r) => r.url)).toEqual(['https://shop.example/', 'https://cdn.example/app.js']);
    expect(fake.aborted.map((r) => r.url)).toEqual(['https://internal.example/x.png', 'https://cdn.example/p?u=ana%40example.com']);
    const redirected = await session.step({ action: 'open', url: 'https://shop.example/go' });
    expect(redirected).toMatchObject({ ok: true, step: { output: { blocked: 'private_host' } } });
    await session.close();
    expect(fake.closed).toBe(1);
    expect(target).not.toBeNull();
    expect(JSON.stringify(logs)).not.toContain('example');
  });
});
