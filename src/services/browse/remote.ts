// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The contract between the plane and `cofferdam-browser` (the founder, 2026-12-15): browsing runs in its own Worker,
 * which holds the only `BROWSER` binding and nothing else, so the code that visits arbitrary websites runs where none of
 * the plane's secrets or data are. The plane reaches it over the service binding `BROWSER_RUN` to the named entrypoint
 * `BrowserEntrypoint` (`browser/src/index.ts`). Both sides import this file; it imports nothing of the plane's.
 *
 *  - `newDriver()` answers an `RpcTarget` over one fresh `PuppeteerDriver`: `driver.ts`'s methods, each answering a
 *    `RemoteResult` so an error crosses as its name only (a CDP or Puppeteer message carries URLs, C4.4). The plane's
 *    `onRequest` and `onMainResponse` handlers cross as function stubs and are called back for every request, so the
 *    guards run on the plane, where they ran before. The target lives until the plane disposes it (`rpcDriver.ts`
 *    `close`) or the plane's invocation ends.
 *  - `markdown(options)` is Browser Run's `markdown` quick action for `web_read`, its answer reduced to the status, the
 *    browser time and the body read with a ceiling.
 */

import type { InterceptedRequest, MainResponse, PageSnapshot, RequestVerdict } from './driver.js';
import { BodyTooLarge, boundedText } from '../web/body.js';

/** A driver call's outcome: the value, or the error's name and nothing of its message. */
export type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** `driver.ts`'s `BrowserDriver` as it crosses Workers RPC: every method async, every outcome a `RemoteResult`. */
export interface RemoteDriver {
  onRequest(handler: (req: InterceptedRequest) => Promise<RequestVerdict>): Promise<void>;
  onMainResponse(handler: (res: MainResponse) => unknown): Promise<void>;
  denyDownloads(): Promise<RemoteResult<null>>;
  open(url: string): Promise<RemoteResult<null>>;
  snapshot(): Promise<RemoteResult<PageSnapshot>>;
  click(ref: string): Promise<RemoteResult<null>>;
  type(ref: string, text: string): Promise<RemoteResult<null>>;
  scroll(direction: 'up' | 'down'): Promise<RemoteResult<null>>;
  back(): Promise<RemoteResult<null>>;
  wait(seconds: number): Promise<RemoteResult<null>>;
  close(): Promise<RemoteResult<null>>;
}

/** The most of a quick action's answer read; past it the answer is `tooLarge` with no body. */
export const MARKDOWN_MAX_BYTES = 2 * 1024 * 1024;

/** Browser Run's `markdown` quick action, reduced to what `web_read` reads. */
export interface MarkdownAnswer {
  status: number;
  /** Only `x-browser-ms-used`, when Browser Run sent it. */
  headers: { 'x-browser-ms-used'?: string };
  /** The body as text when the status is 2xx and it fits, else empty. */
  body: string;
  tooLarge?: boolean;
}

/** The `BROWSER_RUN` service binding: `cofferdam-browser`'s `BrowserEntrypoint`. */
export interface BrowserRunBinding {
  newDriver(): Promise<RemoteDriver>;
  markdown(options: Record<string, unknown>): Promise<MarkdownAnswer>;
}

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** An error's name when it is a plain identifier, else `Error`; never its message. */
export function errorName(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err === 'object' && err && 'name' in err ? (err as { name: unknown }).name : null;
  return typeof name === 'string' && NAME.test(name) ? name : 'Error';
}

/** A quick action's `Response` reduced to a `MarkdownAnswer`: the body read only when 2xx, never past the ceiling. */
export async function markdownAnswerOf(res: Response, max = MARKDOWN_MAX_BYTES): Promise<MarkdownAnswer> {
  const ms = res.headers.get('x-browser-ms-used');
  const headers = ms != null ? { 'x-browser-ms-used': ms } : {};
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, headers, body: '' };
  }
  try {
    return { status: res.status, headers, body: await boundedText(res, max) };
  } catch (err) {
    if (err instanceof BodyTooLarge) return { status: res.status, headers, body: '', tooLarge: true };
    throw err;
  }
}
