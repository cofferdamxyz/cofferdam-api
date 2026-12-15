// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The real browser driver over Browser Run (`@cloudflare/puppeteer`; workspace decision 0136 C10 step 9, wired
 * 2026-12-15 for the founder's measurements on the development Pro accounts). It satisfies `driver.ts`'s contract:
 *
 *  - one fresh browser per run (`launch`, never `connect`), session recording off, `keep_alive` 60 s, no profile;
 *  - every request intercepted (Puppeteer request interception) and handed to `onRequest`, aborted unless it answers
 *    `continue`; service workers bypassed; `ws://` and `wss://` blocked by URL and WebRTC removed from every page;
 *  - downloads denied; `window.open` refused and any new tab closed at once (C3.11);
 *  - the main frame's document response handed to `onMainResponse`;
 *  - the snapshot read from CDP's full accessibility tree, ignored and unnamed generic nodes dropped, refs being the
 *    nodes' backend DOM ids, input values never read (only an input's `type`, `autocomplete` and `name`, for the
 *    field refusal).
 *
 * It runs in the Worker `cofferdam-browser` (`browser/`), the only one with a `BROWSER` binding (the founder, 2026-12-15);
 * the plane drives it over RPC (`remote.ts`, `rpcDriver.ts`) and never bundles it.
 *
 * What it does not close (C9): the browser resolves names itself after the plane's host check (DNS rebinding), and
 * whether Browser Run reaches private ranges is Cloudflare's to answer. The executor logs only `err.name`.
 */

import puppeteer, { type Browser, type BrowserWorker, type CDPSession, type HTTPRequest, type Page } from '@cloudflare/puppeteer';
import type { AxNode, BrowserDriver, InterceptedRequest, MainResponse, PageSnapshot, RequestVerdict } from './driver.js';
import { NavigationAborted } from './driver.js';

const KEEP_ALIVE_MS = 60_000;
const NAVIGATION_MS = 20_000;
const ACTION_MS = 10_000;
/** At most this many nodes reach the model; the executor caps the text again (12,000 characters). */
const MAX_NODES = 600;
/** Roles worth showing with no name of their own only when they hold something to act on. */
const INPUT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'checkbox', 'radio', 'switch', 'slider']);
const SKIP_ROLES = new Set(['none', 'presentation', 'generic', 'InlineTextBox', 'LineBreak', 'RootWebArea', 'StaticText']);
const STATE_PROPS = new Set(['checked', 'disabled', 'expanded', 'pressed', 'selected', 'required', 'readonly', 'focused']);

/** The pieces of CDP's `Accessibility.AXNode` this driver reads. */
export interface CdpAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  properties?: { name: string; value?: { value?: unknown } }[];
  parentId?: string;
  childIds?: string[];
  backendDOMNodeId?: number;
}

/** An input's attributes, read for the field refusal only. */
export interface InputAttrs {
  type?: string;
  autocomplete?: string;
  name?: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

/**
 * CDP's accessibility tree as the executor reads it: pure, so the tests hold it. A node is kept when it is not
 * ignored, has a backend DOM id, and is not a nameless structural node; depth counts kept ancestors only.
 */
export function axNodesFrom(raw: readonly CdpAxNode[], attrs: ReadonlyMap<number, InputAttrs>, max = MAX_NODES): AxNode[] {
  const byId = new Map(raw.map((n) => [n.nodeId, n]));
  const kept = new Set<string>();
  const out: AxNode[] = [];
  const depthOf = (n: CdpAxNode): number => {
    let d = 0;
    let p = n.parentId ? byId.get(n.parentId) : undefined;
    while (p) {
      if (kept.has(p.nodeId)) d++;
      p = p.parentId ? byId.get(p.parentId) : undefined;
    }
    return d;
  };
  for (const n of raw) {
    if (out.length >= max) break;
    if (n.ignored || n.backendDOMNodeId == null) continue;
    const role = str(n.role?.value);
    const name = str(n.name?.value).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!role || SKIP_ROLES.has(role)) continue;
    if (!name && !INPUT_ROLES.has(role) && role !== 'link' && role !== 'button') continue;
    kept.add(n.nodeId);
    const states = (n.properties ?? []).filter((p) => STATE_PROPS.has(p.name) && p.value?.value === true).map((p) => p.name);
    const node: AxNode = { ref: String(n.backendDOMNodeId), role, name, depth: depthOf(n) };
    if (states.length) node.states = states;
    const a = attrs.get(n.backendDOMNodeId);
    if (a) {
      if (a.type) node.inputType = a.type.toLowerCase();
      if (a.autocomplete) node.autocomplete = a.autocomplete.toLowerCase();
      if (a.name) node.fieldName = a.name;
      if (name) node.label = name;
    }
    out.push(node);
  }
  return out;
}

/** Removes WebRTC and refuses `window.open` in every page before its scripts run. */
const PAGE_GUARD = `(() => {
  for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) {
    try { Object.defineProperty(window, k, { value: undefined, configurable: false }); } catch {}
  }
  try { window.open = () => null; } catch {}
})();`;

class PuppeteerDriver implements BrowserDriver {
  private browser: Browser | null = null;
  private page: Page | null = null;
  private cdp: CDPSession | null = null;
  private requestHandler: ((req: InterceptedRequest) => Promise<RequestVerdict>) | null = null;
  private responseHandler: ((res: MainResponse) => void) | null = null;
  private aborted = false;
  private closed = false;

  constructor(private readonly binding: BrowserWorker) {}

  onRequest(handler: (req: InterceptedRequest) => Promise<RequestVerdict>): void {
    this.requestHandler = handler;
  }

  onMainResponse(handler: (res: MainResponse) => void): void {
    this.responseHandler = handler;
  }

  async denyDownloads(): Promise<void> {
    const cdp = (await this.ready()).cdp;
    try {
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' });
    } catch {
      await cdp.send('Page.setDownloadBehavior', { behavior: 'deny' });
    }
  }

  /** The browser and its one page, made on first use with every guard in place before any navigation. */
  private async ready(): Promise<{ page: Page; cdp: CDPSession }> {
    if (this.closed) throw new Error('browser_closed');
    if (this.page && this.cdp) return { page: this.page, cdp: this.cdp };
    const browser = await puppeteer.launch(this.binding, { keep_alive: KEEP_ALIVE_MS, recording: false });
    this.browser = browser;
    const page = await browser.newPage();
    // C3.11: a popup or new tab is refused, never followed into a page the guards were not set on. Registered after
    // the run's own page exists and compared with it: registered before, the event for that page fired while
    // `this.page` was still unset, and the run's own page was closed (TargetCloseError on the first open, 2026-12-15).
    browser.on('targetcreated', (target) => {
      void target
        .page()
        .then((p) => (p && p !== page ? p.close() : undefined))
        .catch(() => undefined);
    });
    page.setDefaultTimeout(ACTION_MS);
    page.setDefaultNavigationTimeout(NAVIGATION_MS);
    const cdp = await page.createCDPSession();
    await cdp.send('Network.enable');
    await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    await cdp.send('Network.setBlockedURLs', { urls: ['ws://*', 'wss://*'] });
    await page.evaluateOnNewDocument(PAGE_GUARD);
    await page.setRequestInterception(true);
    page.on('request', (req) => void this.intercept(page, req));
    page.on('response', (res) => {
      const req = res.request();
      if (!req.isNavigationRequest() || req.frame() !== page.mainFrame()) return;
      this.responseHandler?.({ status: res.status(), headers: lowerHeaders(res.headers()), url: res.url() });
    });
    this.page = page;
    this.cdp = cdp;
    return { page, cdp };
  }

  private async intercept(page: Page, req: HTTPRequest): Promise<void> {
    if (req.isInterceptResolutionHandled()) return;
    const navigation = req.isNavigationRequest() && req.frame() === page.mainFrame();
    let verdict: RequestVerdict = 'abort';
    try {
      if (this.requestHandler) {
        const body = req.postData();
        verdict = await this.requestHandler({ method: req.method(), url: req.url(), navigation, ...(body != null ? { body } : {}) });
      }
    } catch {
      verdict = 'abort';
    }
    try {
      if (verdict === 'continue') await req.continue();
      else {
        if (navigation) this.aborted = true;
        await req.abort('blockedbyclient');
      }
    } catch {
      // the request was already handled or the page went away
    }
  }

  /** Runs a navigation; a main-frame navigation the handler refused is `NavigationAborted`. */
  private async navigate(run: () => Promise<unknown>): Promise<void> {
    this.aborted = false;
    try {
      await run();
    } catch (err) {
      if (this.aborted) throw new NavigationAborted('navigation_aborted');
      throw err;
    }
    if (this.aborted) throw new NavigationAborted('navigation_aborted');
  }

  async open(url: string): Promise<void> {
    const { page } = await this.ready();
    await this.navigate(() => page.goto(url, { waitUntil: 'domcontentloaded' }));
  }

  async snapshot(): Promise<PageSnapshot> {
    const { page, cdp } = await this.ready();
    const { nodes } = (await cdp.send('Accessibility.getFullAXTree')) as { nodes: CdpAxNode[] };
    const attrs = new Map<number, InputAttrs>();
    for (const n of nodes) {
      if (attrs.size >= 100) break;
      if (n.ignored || n.backendDOMNodeId == null || !INPUT_ROLES.has(str(n.role?.value))) continue;
      try {
        const { node } = (await cdp.send('DOM.describeNode', { backendNodeId: n.backendDOMNodeId })) as { node: { attributes?: string[] } };
        attrs.set(n.backendDOMNodeId, attributesOf(node.attributes ?? []));
      } catch {
        // a node that went away is shown without its attributes; the executor refuses an unknown field kind on type
      }
    }
    return { url: page.url(), title: (await page.title()).slice(0, 200), nodes: axNodesFrom(nodes, attrs) };
  }

  /** The element behind a ref (a backend DOM id), scrolled into view. */
  private async element(ref: string): Promise<{ page: Page; cdp: CDPSession; objectId: string }> {
    const { page, cdp } = await this.ready();
    const backendNodeId = Number(ref);
    if (!Number.isSafeInteger(backendNodeId) || backendNodeId <= 0) throw new Error('bad_ref');
    const { object } = (await cdp.send('DOM.resolveNode', { backendNodeId })) as { object: { objectId?: string } };
    if (!object.objectId) throw new Error('ref_gone');
    await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    return { page, cdp, objectId: object.objectId };
  }

  async click(ref: string): Promise<void> {
    const { page, cdp } = await this.element(ref);
    const { model } = (await cdp.send('DOM.getBoxModel', { backendNodeId: Number(ref) })) as { model: { content: number[] } };
    const [x1, y1, , , x3, y3] = model.content as [number, number, number, number, number, number];
    await this.navigate(async () => {
      await page.mouse.click((x1 + x3) / 2, (y1 + y3) / 2);
      // a click that starts a navigation settles here; one that does not ends at the timeout, which is not an error
      await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 3_000 }).catch(() => undefined);
    });
  }

  async type(ref: string, text: string): Promise<void> {
    const { page, cdp, objectId } = await this.element(ref);
    await cdp.send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { this.focus(); }' });
    await page.keyboard.type(text, { delay: 10 });
  }

  async scroll(direction: 'up' | 'down'): Promise<void> {
    const { page } = await this.ready();
    await page.mouse.wheel({ deltaY: direction === 'down' ? 700 : -700 });
  }

  async back(): Promise<void> {
    const { page } = await this.ready();
    await this.navigate(() => page.goBack({ waitUntil: 'domcontentloaded' }));
  }

  async wait(seconds: number): Promise<void> {
    await new Promise((r) => setTimeout(r, Math.min(Math.max(seconds, 0), 5) * 1000));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const browser = this.browser;
    this.browser = null;
    this.page = null;
    this.cdp = null;
    if (browser) await browser.close().catch(() => undefined);
  }
}

function lowerHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
}

/** CDP's flat attribute list (`[name, value, name, value, …]`) to the three the field refusal reads. */
export function attributesOf(flat: readonly string[]): InputAttrs {
  const a: InputAttrs = {};
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const k = flat[i]?.toLowerCase();
    const v = flat[i + 1] ?? '';
    if (k === 'type') a.type = v;
    else if (k === 'autocomplete') a.autocomplete = v;
    else if (k === 'name') a.name = v;
  }
  return a;
}

/** One fresh driver over the `BROWSER` binding; called only by `cofferdam-browser` (`browser/src/index.ts`), never the plane. */
export function puppeteerDriver(binding: Fetcher): BrowserDriver {
  return new PuppeteerDriver(binding as unknown as BrowserWorker);
}
