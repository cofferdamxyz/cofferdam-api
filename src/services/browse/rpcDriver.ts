// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The plane's `BrowserDriver` over `cofferdam-browser` (the founder, 2026-12-15; `remote.ts`): the executor is unchanged,
 * and the browser runs in a Worker that holds no secret and no data of the plane's.
 *
 *  - The remote driver is asked for on the first call that needs the browser (`newDriver()`), and the handlers the
 *    executor set are handed to it then, before anything opens. They cross as function stubs: every request the browser
 *    makes is called back here, so the guards run on the plane, where they always ran. Until a handler is set, every
 *    request is aborted.
 *  - A remote failure surfaces as its name only (`NavigationAborted` as the executor's own class); no message crosses.
 *  - `close()` closes the browser and disposes the remote target, so the browser Worker's invocation ends; it is safe to
 *    call twice, and a call after it fails with `BrowserClosed`.
 */

import { NavigationAborted, type BrowserDriver, type InterceptedRequest, type MainResponse, type PageSnapshot, type RequestVerdict } from './driver.js';
import { errorName, type BrowserRunBinding, type RemoteDriver, type RemoteResult } from './remote.js';

/** An error that carries a remote name and a fixed message. */
function remoteError(name: string): Error {
  if (name === 'NavigationAborted') return new NavigationAborted('navigation_aborted');
  const err = new Error('browser_error');
  err.name = name;
  return err;
}

function dispose(target: unknown): void {
  try {
    (target as Partial<Disposable> | null)?.[Symbol.dispose]?.();
  } catch {
    // a stub already disposed or broken
  }
}

class RpcDriver implements BrowserDriver {
  private remote: Promise<RemoteDriver> | null = null;
  private requestHandler: ((req: InterceptedRequest) => Promise<RequestVerdict>) | null = null;
  private responseHandler: ((res: MainResponse) => void) | null = null;
  private closed = false;

  constructor(private readonly binding: BrowserRunBinding) {}

  onRequest(handler: (req: InterceptedRequest) => Promise<RequestVerdict>): void {
    this.requestHandler = handler;
  }

  onMainResponse(handler: (res: MainResponse) => void): void {
    this.responseHandler = handler;
  }

  /** The remote driver, made once, with the handlers in place before it is used. */
  private target(): Promise<RemoteDriver> {
    if (this.closed) return Promise.reject(remoteError('BrowserClosed'));
    this.remote ??= (async () => {
      const remote = await this.binding.newDriver();
      try {
        await remote.onRequest(async (req) => {
          const handler = this.requestHandler;
          if (!handler) return 'abort';
          try {
            return (await handler(req)) === 'continue' ? 'continue' : 'abort';
          } catch {
            return 'abort';
          }
        });
        await remote.onMainResponse((res) => {
          try {
            this.responseHandler?.(res);
          } catch {
            // the executor's handler records; a throw there never reaches the browser
          }
        });
      } catch (err) {
        dispose(remote);
        throw err;
      }
      return remote;
    })();
    return this.remote;
  }

  private async call<T>(run: (remote: RemoteDriver) => Promise<RemoteResult<T>>): Promise<T> {
    let result: RemoteResult<T>;
    try {
      result = await run(await this.target());
    } catch (err) {
      throw remoteError(errorName(err));
    }
    if (result.ok) return result.value;
    throw remoteError(result.error);
  }

  async denyDownloads(): Promise<void> {
    await this.call((r) => r.denyDownloads());
  }

  async open(url: string): Promise<void> {
    await this.call((r) => r.open(url));
  }

  snapshot(): Promise<PageSnapshot> {
    return this.call((r) => r.snapshot());
  }

  async click(ref: string): Promise<void> {
    await this.call((r) => r.click(ref));
  }

  async type(ref: string, text: string): Promise<void> {
    await this.call((r) => r.type(ref, text));
  }

  async scroll(direction: 'up' | 'down'): Promise<void> {
    await this.call((r) => r.scroll(direction));
  }

  async back(): Promise<void> {
    await this.call((r) => r.back());
  }

  async wait(seconds: number): Promise<void> {
    await this.call((r) => r.wait(seconds));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending = this.remote;
    this.remote = null;
    if (!pending) return;
    let remote: RemoteDriver;
    try {
      remote = await pending;
    } catch {
      return; // it never opened
    }
    try {
      const result = await remote.close();
      if (!result.ok) throw remoteError(result.error);
    } catch (err) {
      throw remoteError(errorName(err));
    } finally {
      dispose(remote);
    }
  }
}

/** The factory `browserEnv.ts` hands a run: one driver over the `BROWSER_RUN` service binding. */
export function rpcDriver(binding: BrowserRunBinding): BrowserDriver {
  return new RpcDriver(binding);
}
