// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The seam between the browse executor and a browser (workspace decision 0136 C10 step 3). The real driver over
 * Browser Run (`@cloudflare/puppeteer`, `puppeteerDriver.ts`, build step 9) runs in the Worker `cofferdam-browser`
 * (`browser/`); the plane's implementation is `rpcDriver.ts`, over the service binding `BROWSER_RUN` (`remote.ts`), and
 * the tests' is `test/fixtures/browse/fakeBrowserDriver.ts`.
 *
 * What a real driver must do to satisfy this contract (C2, C3):
 *  - one fresh browser per run, no cookies, no profile, session recording off, `keepAlive` 60 s;
 *  - every request intercepted (CDP `Fetch` or Puppeteer request interception), service workers bypassed, each one
 *    handed to `onRequest` and aborted unless it answers `continue`; WebSockets and WebRTC denied (C9 gate 2);
 *  - downloads denied (`Browser.setDownloadBehavior: deny`), popups followed in the same tab or refused;
 *  - the main document's response handed to `onMainResponse` before the page is snapshotted;
 *  - the snapshot as an `interestingOnly` accessibility tree with refs, input values never included.
 *
 * Every method may throw; the executor logs only `err.name` (C4.4), since a CDP or Puppeteer message carries URLs.
 */

/** One intercepted request, whatever made it (the model's action, the page's script, a beacon, a redirect). */
export interface InterceptedRequest {
  method: string;
  url: string;
  /** The request body as text, when it has one. */
  body?: string;
  /** A top-level navigation or form submission of the main frame, a redirect of one included. */
  navigation: boolean;
}

export type RequestVerdict = 'continue' | 'abort';

/** The main document's response, before its page is read. */
export interface MainResponse {
  status: number;
  /** Header names lower-cased. */
  headers: Record<string, string>;
  url: string;
}

/** One node of the accessibility tree. Input values never appear: a driver drops them. */
export interface AxNode {
  ref: string;
  role: string;
  name: string;
  /** For an input: its `type` attribute, lower-cased (`password`, `file`, `search`, …). */
  inputType?: string;
  /** For an input: its `autocomplete` attribute, lower-cased. */
  autocomplete?: string;
  /** For an input: its `name` attribute and its label, read for the field refusal only, never shown. */
  fieldName?: string;
  label?: string;
  /** States such as `checked`, `disabled`, `expanded`. */
  states?: string[];
  /** Depth in the tree, for indentation. */
  depth?: number;
}

export interface PageSnapshot {
  url: string;
  title: string;
  nodes: AxNode[];
}

export interface BrowserDriver {
  /** Called for every request before it leaves; anything but `continue` aborts it. Set once, before `open`. */
  onRequest(handler: (req: InterceptedRequest) => Promise<RequestVerdict>): void;
  /** Called with the main document's response of each navigation. */
  onMainResponse(handler: (res: MainResponse) => void): void;
  /** Deny every download for the session (C3.10). */
  denyDownloads(): Promise<void>;
  open(url: string): Promise<void>;
  snapshot(): Promise<PageSnapshot>;
  click(ref: string): Promise<void>;
  type(ref: string, text: string): Promise<void>;
  scroll(direction: 'up' | 'down'): Promise<void>;
  back(): Promise<void>;
  wait(seconds: number): Promise<void>;
  /** Close the browser; safe to call twice. */
  close(): Promise<void>;
}

/** Thrown by a driver whose navigation was aborted by `onRequest`; the executor turns it into the block it recorded. */
export class NavigationAborted extends Error {
  override name = 'NavigationAborted';
}
