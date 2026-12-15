// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A `BrowserDriver` over fixture pages (workspace decision 0136 C10 step 3), for the executor's tests: every request a
 * real browser would make (the navigation, a redirect, a form's submission, the page's own script and beacons) goes
 * through the executor's `onRequest` first, and only what it lets through is recorded as sent.
 */

import { NavigationAborted, type AxNode, type BrowserDriver, type InterceptedRequest, type MainResponse, type PageSnapshot, type RequestVerdict } from '../../../src/services/browse/driver.js';

export interface FixturePage {
  status?: number;
  headers?: Record<string, string>;
  title: string;
  nodes: AxNode[];
  /** ref → URL a click opens with GET. */
  links?: Record<string, string>;
  /** ref → the form a click submits, with every typed field as `ref=value`. */
  forms?: Record<string, { method: string; action: string }>;
  /** Requests the page's script makes once it loads. */
  subrequests?: { method: string; url: string; body?: string }[];
  /** A 3xx to this URL. */
  redirect?: string;
}

export class FakeBrowserDriver implements BrowserDriver {
  readonly sent: InterceptedRequest[] = [];
  readonly aborted: InterceptedRequest[] = [];
  readonly calls: string[] = [];
  closed = 0;
  downloadsDenied = false;
  /** Makes the next driver call throw this error. */
  failNext: Error | null = null;
  private url: string | null = null;
  private readonly history: string[] = [];
  private readonly typed = new Map<string, string>();
  private requestHandler: (req: InterceptedRequest) => Promise<RequestVerdict> = async () => 'continue';
  private mainHandler: (res: MainResponse) => void = () => {};

  constructor(private readonly pages: Record<string, FixturePage>) {}

  onRequest(handler: (req: InterceptedRequest) => Promise<RequestVerdict>): void {
    this.requestHandler = handler;
  }

  onMainResponse(handler: (res: MainResponse) => void): void {
    this.mainHandler = handler;
  }

  private check(name: string) {
    this.calls.push(name);
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = null;
      throw e;
    }
  }

  private page(url: string): FixturePage {
    return this.pages[url] ?? { status: 404, title: 'Not found', nodes: [{ ref: 'e1', role: 'heading', name: 'Not found' }] };
  }

  private async request(req: InterceptedRequest): Promise<boolean> {
    const verdict = await this.requestHandler(req);
    (verdict === 'continue' ? this.sent : this.aborted).push(req);
    return verdict === 'continue';
  }

  private async navigate(req: InterceptedRequest, hops = 0): Promise<void> {
    if (!(await this.request(req))) throw new NavigationAborted('navigation aborted');
    const page = this.page(req.url);
    if (page.redirect && hops < 5) return this.navigate({ method: 'GET', url: page.redirect, navigation: true }, hops + 1);
    this.mainHandler({ status: page.status ?? 200, headers: { 'content-type': 'text/html; charset=utf-8', ...(page.headers ?? {}) }, url: req.url });
    if (this.url) this.history.push(this.url);
    this.url = req.url;
    this.typed.clear();
    for (const sub of page.subrequests ?? []) await this.request({ ...sub, navigation: false });
  }

  async denyDownloads(): Promise<void> {
    this.check('denyDownloads');
    this.downloadsDenied = true;
  }

  async open(url: string): Promise<void> {
    this.check('open');
    await this.navigate({ method: 'GET', url, navigation: true });
  }

  async snapshot(): Promise<PageSnapshot> {
    this.check('snapshot');
    const page = this.url ? this.page(this.url) : { title: '', nodes: [] };
    return { url: this.url ?? 'about:blank', title: page.title, nodes: page.nodes };
  }

  async click(ref: string): Promise<void> {
    this.check('click');
    const page = this.url ? this.page(this.url) : null;
    const link = page?.links?.[ref];
    if (link) return this.navigate({ method: 'GET', url: link, navigation: true });
    const form = page?.forms?.[ref];
    if (form) {
      const body = [...this.typed].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
      if (form.method.toUpperCase() === 'GET') return this.navigate({ method: 'GET', url: `${form.action}?${body}`, navigation: true });
      return this.navigate({ method: form.method, url: form.action, body, navigation: true });
    }
  }

  async type(ref: string, text: string): Promise<void> {
    this.check('type');
    this.typed.set(ref, text);
  }

  async scroll(_direction: 'up' | 'down'): Promise<void> {
    this.check('scroll');
  }

  async back(): Promise<void> {
    this.check('back');
    const prev = this.history.pop();
    if (prev) {
      this.url = null;
      await this.navigate({ method: 'GET', url: prev, navigation: true });
    }
  }

  async wait(_seconds: number): Promise<void> {
    this.check('wait');
  }

  async close(): Promise<void> {
    this.calls.push('close');
    this.closed += 1;
  }

  /** Lets a test run a request as the page's script would, at any moment. */
  pageScript(req: { method: string; url: string; body?: string }): Promise<boolean> {
    return this.request({ ...req, navigation: false });
  }
}
