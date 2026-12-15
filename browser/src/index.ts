// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * cofferdam-browser (the founder, 2026-12-15): the only Worker with a `BROWSER` binding. The plane reaches the named
 * entrypoint `BrowserEntrypoint` over its service binding `BROWSER_RUN`; the contract is the plane's
 * `src/services/browse/remote.ts`, and the browser is the plane's own `puppeteerDriver.ts`, bundled here.
 *
 *  - `newDriver()` answers a `DriverTarget`, an `RpcTarget` over one fresh driver. The plane's request and response
 *    handlers arrive as function stubs; the target keeps them (`dup()`) until it closes, and calls every intercepted
 *    request back to the plane, which decides. An action answers only after its main responses have reached the plane. The plane's dispose of the target, or the end of the plane's invocation,
 *    closes the browser.
 *  - `markdown(options)` runs Browser Run's `markdown` quick action and answers the status, `x-browser-ms-used` and the
 *    body read with a ceiling (`markdownAnswerOf`). The plane checks the URL and every hop before and after.
 *
 * Nothing is stored and nothing is logged: no console call anywhere, and an error leaves by its name only.
 */

import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';

import type { BrowserDriver, InterceptedRequest, MainResponse, PageSnapshot, RequestVerdict } from '../../src/services/browse/driver.js';
import { puppeteerDriver } from '../../src/services/browse/puppeteerDriver.js';
import { errorName, markdownAnswerOf, type BrowserRunBinding, type MarkdownAnswer, type RemoteDriver, type RemoteResult } from '../../src/services/browse/remote.js';

export interface Env {
  BROWSER: Fetcher;
}

/** The longest URL, ref and typed text the target passes to the browser. */
const MAX_URL = 4096;
const MAX_REF = 32;
const MAX_TEXT = 10_000;

type Handler<A, R> = (arg: A) => R;

/** A function stub kept beyond the call that passed it (`dup()`); a plain function (the tests') is kept as it is. */
function keep<F>(fn: F): F {
  const dup = (fn as { dup?: () => F }).dup;
  return typeof dup === 'function' ? dup.call(fn) : fn;
}

function release(fn: unknown): void {
  try {
    (fn as Partial<Disposable> | null)?.[Symbol.dispose]?.();
  } catch {
    // already disposed
  }
}

class BadArgument extends Error {
  override name = 'BadArgument';
}

/** One browser for one run, driven over RPC. Every method answers a `RemoteResult`; nothing throws to the caller. */
export class DriverTarget extends RpcTarget implements RemoteDriver {
  private requestHandler: Handler<InterceptedRequest, Promise<RequestVerdict>> | null = null;
  private responseHandler: Handler<MainResponse, unknown> | null = null;
  /** Main responses still crossing to the plane: an action answers only once they have arrived. */
  private readonly delivering = new Set<Promise<unknown>>();
  private closed = false;

  constructor(private readonly driver: BrowserDriver) {
    super();
    driver.onRequest(async (req) => {
      const handler = this.requestHandler;
      if (!handler || this.closed) return 'abort';
      try {
        return (await handler(req)) === 'continue' ? 'continue' : 'abort';
      } catch {
        return 'abort';
      }
    });
    driver.onMainResponse((res) => {
      const handler = this.responseHandler;
      if (!handler || this.closed) return;
      let delivery: Promise<unknown>;
      try {
        delivery = Promise.resolve(handler(res)).catch(() => undefined);
      } catch {
        return; // the plane's handler is gone; the response is not recorded
      }
      this.delivering.add(delivery);
      void delivery.finally(() => this.delivering.delete(delivery));
    });
  }

  onRequest(handler: Handler<InterceptedRequest, Promise<RequestVerdict>>): Promise<void> {
    release(this.requestHandler);
    this.requestHandler = typeof handler === 'function' ? keep(handler) : null;
    return Promise.resolve();
  }

  onMainResponse(handler: Handler<MainResponse, unknown>): Promise<void> {
    release(this.responseHandler);
    this.responseHandler = typeof handler === 'function' ? keep(handler) : null;
    return Promise.resolve();
  }

  private async run<T>(fn: () => Promise<T>): Promise<RemoteResult<T>> {
    try {
      if (this.closed) throw Object.assign(new Error('closed'), { name: 'BrowserClosed' });
      return { ok: true, value: await fn() };
    } catch (err) {
      return { ok: false, error: errorName(err) };
    } finally {
      // the executor reads the main response as soon as the action answers, so it must be there first
      if (this.delivering.size) await Promise.allSettled([...this.delivering]);
    }
  }

  private done = async (p: Promise<void>): Promise<null> => {
    await p;
    return null;
  };

  denyDownloads(): Promise<RemoteResult<null>> {
    return this.run(() => this.done(this.driver.denyDownloads()));
  }

  open(url: string): Promise<RemoteResult<null>> {
    return this.run(() => {
      if (typeof url !== 'string' || url.length > MAX_URL) throw new BadArgument('url');
      return this.done(this.driver.open(url));
    });
  }

  snapshot(): Promise<RemoteResult<PageSnapshot>> {
    return this.run(() => this.driver.snapshot());
  }

  click(ref: string): Promise<RemoteResult<null>> {
    return this.run(() => {
      if (typeof ref !== 'string' || ref.length > MAX_REF) throw new BadArgument('ref');
      return this.done(this.driver.click(ref));
    });
  }

  type(ref: string, text: string): Promise<RemoteResult<null>> {
    return this.run(() => {
      if (typeof ref !== 'string' || ref.length > MAX_REF || typeof text !== 'string' || text.length > MAX_TEXT) throw new BadArgument('type');
      return this.done(this.driver.type(ref, text));
    });
  }

  scroll(direction: 'up' | 'down'): Promise<RemoteResult<null>> {
    return this.run(() => {
      if (direction !== 'up' && direction !== 'down') throw new BadArgument('direction');
      return this.done(this.driver.scroll(direction));
    });
  }

  back(): Promise<RemoteResult<null>> {
    return this.run(() => this.done(this.driver.back()));
  }

  wait(seconds: number): Promise<RemoteResult<null>> {
    return this.run(() => {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds)) throw new BadArgument('seconds');
      return this.done(this.driver.wait(seconds));
    });
  }

  /** Closes the browser and lets the plane's handlers go; safe to call twice. */
  async close(): Promise<RemoteResult<null>> {
    if (this.closed) return { ok: true, value: null };
    this.closed = true;
    release(this.requestHandler);
    release(this.responseHandler);
    this.requestHandler = null;
    this.responseHandler = null;
    try {
      await this.driver.close();
      return { ok: true, value: null };
    } catch (err) {
      return { ok: false, error: errorName(err) };
    }
  }

  /** The plane disposed its stub (or its invocation ended): the browser closes. */
  [Symbol.dispose](): void {
    void this.close();
  }
}

/** The plane's door: `newDriver()` and `markdown()`, reachable only over a service binding. */
export class BrowserEntrypoint extends WorkerEntrypoint<Env> implements BrowserRunBinding {
  newDriver(): Promise<DriverTarget> {
    return Promise.resolve(new DriverTarget(puppeteerDriver(this.env.BROWSER)));
  }

  async markdown(options: Record<string, unknown>): Promise<MarkdownAnswer> {
    if (!options || typeof options !== 'object' || Array.isArray(options) || typeof options.url !== 'string' || !/^https:\/\//i.test(options.url)) {
      return { status: 400, headers: {}, body: '' };
    }
    const binding = this.env.BROWSER as unknown as { quickAction?: (action: 'markdown', o: Record<string, unknown>) => Promise<Response> };
    if (typeof binding.quickAction !== 'function') return { status: 503, headers: {}, body: '' };
    try {
      return await markdownAnswerOf(await binding.quickAction('markdown', options));
    } catch {
      // the binding's error message may carry the URL: the plane hears only that the read failed
      return { status: 502, headers: {}, body: '' };
    }
  }
}

export default {
  fetch(): Response {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
