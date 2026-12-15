// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The browse executor (workspace decision 0136 C10 step 4): one browsing run's guards around a `BrowserDriver`. The run
 * loop (step 5) calls `step` once per browse call, one at a time, and reads back the page as the model may see it, a
 * block, or the end of the run with the ask the executor itself recorded. Every guard here is mechanical, never the
 * model's choice:
 *
 *  1. the kill switch: `COMPUTER_USE` is read before every action; anything but `"on"` closes the browser and ends the
 *     run `cancelled` (C2.4);
 *  2. the run's caps: steps and wall-clock seconds; past either the browser closes and the run ends `step_cap` (C5.3);
 *  3. the action reader: exactly its action's fields, no identifier (`contract.ts` `readBrowseAction`);
 *  4. the host checks before every navigation, redirect and subrequest: http(s) only, no user info, ports 80 and 443,
 *     no IP literal, Cofferdam's own hosts refused, the name resolved and refused when private (`privateHost.ts`, C3.9);
 *  5. the outbound check on every intercepted request, whatever made it: its URL and body pass `outboundHit` (the
 *     phone gate's patterns and `findIdentifier`'s shapes); a hit aborts it (C3.7, rule 6);
 *  6. no submit: a navigation that is not GET or HEAD, and any other non-GET/HEAD request carrying text the model typed,
 *     is aborted and the run ends `needs_you` with `write_wanted` and the executor's own ask (C3.6);
 *  7. the field refusal: no typing into a password, `cc-*`, one-time-code, card, IBAN or ID field, no click or typing on
 *     a file input (`fields.ts`, C3.5, C3.10); a page with a password field is a sign-in wall and ends the run
 *     `login_wanted` (C3.5); text typed into a search field passes the outbound check first;
 *  8. no files: downloads denied at the session's start, and a main response that is not HTML or text is reported as a
 *     file with nothing of it read (C3.10);
 *  9. x402: a 402 is a payment only when `X402_PAYMENTS` is `"on"` and the step-7 policy (`deps.payment`) accepts it;
 *     then the run ends `payment_wanted` with an ask carrying an opaque ref; otherwise it is a checkout the person
 *     finishes (`card`, rule 1, C3.8);
 * 10. redaction in place: the tree, the title and every ask's text pass `redactText`; input values never appear;
 *     the result is cut to 12,000 characters, keeping the top (C4.2, C5.3); the text form is the untrusted frame;
 * 11. logs: the action and an outcome code, and an error's `name` only, never a URL, host, page text or typed text (C4.4).
 *
 * `browseModelFailure` turns a strict-gateway DLP block on a browsing step into `browse_blocked` (C4.2).
 */

import { isStrictBlock } from '../chat/run.js';
import {
  BROWSE_RESULT_MAX_CHARS,
  browseHostOf,
  browseText,
  flagOn,
  readBrowseAction,
  type BrowseAction,
  type BrowseActionRefusal,
  type BrowseBlock,
  type BrowseOutput,
} from './contract.js';
import type { AxNode, BrowserDriver, InterceptedRequest, MainResponse, RequestVerdict } from './driver.js';
import { isLoginWall, refuseClick, refuseType } from './fields.js';
import type { PrivateHostCheck } from './privateHost.js';
import { outboundHit, redactText } from './redact.js';

/** Why a browsing run ends at a step (the run card's reasons, decision 0136 C7.1). */
export type BrowseEnd = 'write_wanted' | 'login_wanted' | 'payment_wanted' | 'cancelled' | 'step_cap';

/** An ask the executor recorded itself; the model never chooses it. Its title is redacted. */
export interface BrowseAsk {
  /** Opaque, 8 to 64 of `[A-Za-z0-9_-]`, bound to this run (C6.2); never shown to the model. */
  ref: string;
  kind: 'write' | 'login' | 'payment';
  /** The host the ask is about (the form's, the sign-in's, the payee's). */
  host: string;
  title: string;
  /** For a payment: the host of the page where the link was found (C6.3). */
  foundOn?: string;
}

export interface BrowseStep {
  output: BrowseOutput;
  /** What the model reads: `browseText(output)`. */
  text: string;
  end?: BrowseEnd;
  ask?: BrowseAsk;
}

export type BrowseStepResult = { ok: true; step: BrowseStep } | { ok: false; error: BrowseActionRefusal | 'unavailable' };

/**
 * The step-7 seam (`x402/payments.ts` `PaymentsCore.paymentCheck`): whether a 402 is an x402 payment the bot may ask
 * the person to sign. True only once the ask is recorded under `ref` (the ask's own ref, the third argument) with its hold taken. Absent,
 * none is.
 */
export type PaymentCheck = (res: MainResponse, ctx: { host: string; foundOn: string | null }, ref?: string) => Promise<boolean>;

export interface BrowseDeps {
  driver: BrowserDriver;
  hosts: PrivateHostCheck;
  /** Read before every action: the kill switch and the payments flag. */
  flags: () => { computerUse: unknown; x402Payments: unknown };
  log: (fields: Record<string, unknown>) => void;
  now: () => number;
  /** A fresh opaque ref for an ask. */
  newRef: () => string;
  limits: { steps: number; seconds: number };
  payment?: PaymentCheck;
}

/** A ref of 32 hex characters from WebCrypto. */
export function randomRef(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

const TEXTUAL = /^(?:text\/|application\/(?:xhtml\+xml|xml|json)\b)/i;
const SAFE_SCHEMES = new Set(['data:', 'blob:', 'about:']);

type Pending = { kind: 'block'; block: BrowseBlock } | { kind: 'end'; end: BrowseEnd; ask: BrowseAsk; block: BrowseBlock };

/** The host of a URL for a check: http(s), no user info, port 80/443 or none, a name; null for anything else. */
function requestHost(url: string): { host: string } | { scheme: 'safe' } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (SAFE_SCHEMES.has(u.protocol)) return { scheme: 'safe' };
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null; // ws:, wss:, ftp:, file:, chrome: …
  if (u.username || u.password) return null;
  if (u.port && u.port !== '80' && u.port !== '443') return null;
  const host = browseHostOf(`${u.protocol}//${u.hostname}/`);
  return host ? { host } : null;
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
};

export class BrowseSession {
  private started = false;
  private closed = false;
  private steps = 0;
  private readonly startedAt: number;
  private readonly typed: string[] = [];
  private nodes = new Map<string, AxNode>();
  private host: string | null = null;
  private pending: Pending | null = null;
  private main: MainResponse | null = null;

  constructor(private readonly deps: BrowseDeps) {
    this.startedAt = deps.now();
    deps.driver.onRequest((req) => this.intercept(req));
    deps.driver.onMainResponse((res) => {
      this.main = res;
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Close the browser, for any reason the run ends; safe to call twice. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.deps.driver.close();
    } catch (err) {
      this.deps.log({ event: 'browse_close_failed', reason: err instanceof Error ? err.name : 'error' });
    }
  }

  private left() {
    const secondsLeft = Math.max(0, this.deps.limits.seconds - Math.floor((this.deps.now() - this.startedAt) / 1000));
    return { stepsLeft: Math.max(0, this.deps.limits.steps - this.steps), secondsLeft };
  }

  private finish(output: BrowseOutput, extra: { end?: BrowseEnd; ask?: BrowseAsk } = {}): BrowseStepResult {
    return { ok: true, step: { output, text: browseText(output), ...extra } };
  }

  private async ending(block: BrowseBlock, end: BrowseEnd, ask?: BrowseAsk): Promise<BrowseStepResult> {
    await this.close();
    return this.finish({ blocked: block, ...this.left() }, { end, ...(ask ? { ask } : {}) });
  }

  private ask(kind: BrowseAsk['kind'], host: string, title: string, foundOn?: string, ref?: string): BrowseAsk {
    return { ref: ref ?? this.deps.newRef(), kind, host: redactText(host), title: redactText(title), ...(foundOn ? { foundOn: redactText(foundOn) } : {}) };
  }

  /** Whether a body carries text the model typed, as sent or form-encoded. */
  private carriesTyped(body: string | undefined): boolean {
    if (!body || this.typed.length === 0) return false;
    const plain = decode(body);
    return this.typed.some((t) => body.includes(t) || plain.includes(t));
  }

  /** Every request the page or the model makes passes here before it leaves. */
  private async intercept(req: InterceptedRequest): Promise<RequestVerdict> {
    const verdict = await this.judge(req);
    if (verdict !== 'continue') this.deps.log({ event: 'browse_request_blocked', navigation: req.navigation, outcome: verdict });
    return verdict === 'continue' ? 'continue' : 'abort';
  }

  private async judge(req: InterceptedRequest): Promise<'continue' | BrowseBlock | 'write' | 'scheme'> {
    const target = requestHost(req.url);
    if (!target) {
      if (req.navigation) this.pending ??= { kind: 'block', block: 'private_host' };
      return 'scheme';
    }
    if ('scheme' in target) return req.navigation ? 'scheme' : 'continue';
    const hostVerdict = await this.deps.hosts.check(target.host);
    if (hostVerdict !== 'ok') {
      if (req.navigation) this.pending ??= { kind: 'block', block: hostVerdict };
      return hostVerdict;
    }
    const method = req.method.toUpperCase();
    const reading = method === 'GET' || method === 'HEAD';
    if (!reading && (req.navigation || this.carriesTyped(req.body))) {
      if (this.pending?.kind !== 'end') {
        this.pending = {
          kind: 'end',
          end: 'write_wanted',
          block: 'submit_needs_you',
          ask: this.ask('write', target.host, `Finish on ${target.host}: the page wants to send what was filled in. Nothing was sent.`),
        };
      }
      return 'write';
    }
    if (outboundHit(req.url, req.body)) {
      if (req.navigation) this.pending ??= { kind: 'block', block: 'personal_data' };
      return 'personal_data';
    }
    return 'continue';
  }

  /** One browse call. Never throws. */
  async step(input: unknown): Promise<BrowseStepResult> {
    if (this.closed) return { ok: false, error: 'unavailable' };
    const flags = this.deps.flags();
    if (!flagOn(flags.computerUse)) {
      this.deps.log({ event: 'browse_action', outcome: 'cancelled' });
      return this.ending('cap', 'cancelled');
    }
    const { stepsLeft, secondsLeft } = this.left();
    if (stepsLeft <= 0 || secondsLeft <= 0) {
      this.deps.log({ event: 'browse_action', outcome: 'step_cap' });
      return this.ending('cap', 'step_cap');
    }
    const read = readBrowseAction(input);
    if (!read.ok) {
      this.deps.log({ event: 'browse_action', outcome: read.reason });
      return { ok: false, error: read.reason };
    }
    const action = read.action;
    // A submission the page's own script tried between two steps ends the run at the next one: it never left.
    const between = this.pending as Pending | null;
    if (between?.kind === 'end') return this.done(action, await this.ending(between.block, between.end, between.ask));
    this.steps += 1;
    this.pending = null;
    this.main = null;
    const foundOn = this.host;
    try {
      if (!this.started) {
        this.started = true;
        await this.deps.driver.denyDownloads();
      }
      const refused = await this.act(action);
      if (refused) return this.done(action, refused);
    } catch (err) {
      if (!this.pending) {
        this.deps.log({ event: 'browse_failed', action: action.action, reason: err instanceof Error ? err.name : 'error' });
        return { ok: false, error: 'unavailable' };
      }
    }
    return this.after(action, foundOn);
  }

  private done(action: BrowseAction, result: BrowseStepResult): BrowseStepResult {
    const outcome = result.ok ? (result.step.end ?? ('blocked' in result.step.output ? result.step.output.blocked : 'ok')) : result.error;
    this.deps.log({ event: 'browse_action', action: action.action, outcome });
    return result;
  }

  /** Runs the action on the driver, or answers the refusal that stops it before the driver is asked. */
  private async act(action: BrowseAction): Promise<BrowseStepResult | null> {
    const d = this.deps.driver;
    switch (action.action) {
      case 'open': {
        const verdict = await this.deps.hosts.check(action.host);
        if (verdict !== 'ok') return this.finish({ blocked: verdict, ...this.left() });
        await d.open(action.url);
        return null;
      }
      case 'click': {
        const node = this.nodes.get(action.ref);
        if (!node) return { ok: false, error: 'bad_request' };
        const no = refuseClick(node);
        if (no) return this.finish({ blocked: no, ...this.left() });
        await d.click(action.ref);
        return null;
      }
      case 'type': {
        const node = this.nodes.get(action.ref);
        if (!node) return { ok: false, error: 'bad_request' };
        const no = refuseType(node);
        if (no === 'login') return this.ending('login', 'login_wanted', this.ask('login', this.host ?? 'the site', `Sign in on ${this.host ?? 'the site'} yourself: the bot cannot sign in for you.`));
        if (no) return this.finish({ blocked: no, ...this.left() });
        if (outboundHit(action.text, action.text)) return this.finish({ blocked: 'personal_data', ...this.left() });
        this.typed.push(action.text);
        await d.type(action.ref, action.text);
        return null;
      }
      case 'scroll':
        await d.scroll(action.direction);
        return null;
      case 'back':
        await d.back();
        return null;
      case 'wait':
        await d.wait(action.seconds);
        return null;
      case 'snapshot':
        return null;
    }
  }

  /** After the driver acted: what interception recorded, then the main response, then the page. */
  private async after(action: BrowseAction, foundOn: string | null): Promise<BrowseStepResult> {
    const pending = this.pending as Pending | null;
    if (pending?.kind === 'end') return this.done(action, await this.ending(pending.block, pending.end, pending.ask));
    if (pending?.kind === 'block') return this.done(action, this.finish({ blocked: pending.block, ...this.left() }));

    const main = this.main as MainResponse | null;
    if (main) {
      const host = requestHost(main.url);
      const mainHost = host && 'host' in host ? host.host : (this.host ?? '');
      if (main.status === 402) {
        // The ask's ref is drawn first, so the ledger row the payment check records and the run card's ask share it.
        const ref = this.deps.newRef();
        const pay = flagOn(this.deps.flags().x402Payments) && this.deps.payment ? await this.deps.payment(main, { host: mainHost, foundOn }, ref) : false;
        if (pay) {
          const ask = this.ask('payment', mainHost, `Pay on ${mainHost}: the bot reached a page that asks for an x402 payment.`, foundOn ?? undefined, ref);
          return this.done(action, await this.ending('card', 'payment_wanted', ask));
        }
        return this.done(action, this.finish({ blocked: 'card', ...this.left() }));
      }
      if (main.status === 401) {
        return this.done(action, await this.ending('login', 'login_wanted', this.ask('login', mainHost, `Sign in on ${mainHost} yourself: the bot cannot sign in for you.`)));
      }
      const type = main.headers['content-type'] ?? '';
      const disposition = main.headers['content-disposition'] ?? '';
      if ((type && !TEXTUAL.test(type)) || /attachment/i.test(disposition)) {
        return this.done(action, this.finish({ blocked: 'file', ...this.left() }));
      }
    }

    let page;
    try {
      page = await this.deps.driver.snapshot();
    } catch (err) {
      this.deps.log({ event: 'browse_failed', action: action.action, reason: err instanceof Error ? err.name : 'error' });
      return { ok: false, error: 'unavailable' };
    }
    this.nodes = new Map(page.nodes.map((n) => [n.ref, n]));
    const shown = requestHost(page.url);
    this.host = shown && 'host' in shown ? shown.host : this.host;
    const host = this.host ?? '';
    if (isLoginWall(page.nodes)) {
      return this.done(action, await this.ending('login', 'login_wanted', this.ask('login', host, `Sign in on ${host} yourself: the bot cannot sign in for you.`)));
    }
    const { tree, truncated } = renderTree(page.nodes);
    return this.done(action, this.finish({ host, title: redactText(page.title).slice(0, 300), tree, truncated, ...this.left() }));
  }
}

/** One node as the model reads it: ref, role, redacted name, the input's type, states. Never a value. */
function line(n: AxNode): string {
  const indent = '  '.repeat(Math.min(Math.max(n.depth ?? 0, 0), 12));
  const name = redactText(n.name.replace(/\s+/g, ' ').trim()).slice(0, 300);
  const input = n.inputType ? ` (input ${n.inputType.replace(/[^a-z-]/gi, '').slice(0, 20)})` : '';
  const states = n.states?.length ? ` [${n.states.map((s) => s.replace(/[^a-z-]/gi, '')).join(', ')}]` : '';
  const ref = n.ref.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16);
  return `${indent}[${ref}] ${n.role.replace(/[^a-z-]/gi, '').slice(0, 30)}${name ? ` "${name.replace(/"/g, "'")}"` : ''}${input}${states}`;
}

/** The redacted tree, cut to `BROWSE_RESULT_MAX_CHARS` at a line, keeping the top (C5.3). */
export function renderTree(nodes: readonly AxNode[]): { tree: string; truncated: boolean } {
  const out: string[] = [];
  let size = 0;
  for (const n of nodes) {
    const l = line(n);
    if (size + l.length + 1 > BROWSE_RESULT_MAX_CHARS) return { tree: out.join('\n'), truncated: true };
    out.push(l);
    size += l.length + 1;
  }
  return { tree: out.join('\n'), truncated: false };
}

/** A browsing step's model call failed: a strict-gateway DLP block is `browse_blocked` (C4.2), anything else null. */
export function browseModelFailure(err: unknown): 'browse_blocked' | null {
  return isStrictBlock(err) ? 'browse_blocked' : null;
}
