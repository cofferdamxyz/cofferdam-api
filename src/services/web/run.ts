// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * What `web_read` does between the gateway and Browser Run (the founder, 2026-12-15): one public page as text through
 * the `markdown` quick action on the `BROWSER` binding (`env.BROWSER.quickAction('markdown', …)`, compatibility date
 * 2026-03-24 or later; no API token, no REST call). The gateway has already checked the session's grant, the
 * arguments' identifiers and schema and the person's tool bucket; here, in order, before anything leaves:
 *
 *  1. the session's owner (the meter keys on the account's root; a session without one is refused);
 *  2. the URL: https only, browse's shape (no user info, a port other than 443, an IP literal or a name without a dotted
 *     public form), `findIdentifier` and the phone gate's patterns on the whole URL, query and fragment included
 *     (`services/browse/redact.ts` `outboundHit`, the browse guard for outbound requests); then browse's host check
 *     (not Cofferdam's own, no private address by DNS, `services/browse/privateHost.ts`);
 *  3. the binding (`BROWSER` with `quickAction`, else `unavailable` with `web_read_unavailable`);
 *  4. the tool's own bucket on `WORK_RL` (`web-read:<root>`), the key to the limiter only;
 *  5. the meter (`meter.ts`): the plane's brake and the account's allowance with the read at its most.
 *
 * Then one quick action, no cookies, no credentials, no script or style added, images, media and fonts not loaded;
 * once it has run its browser time is recorded, whatever its outcome. The host it ended on, and every redirect on the
 * way, pass the same host check, or nothing of the page is answered. Its title and text are redacted in place
 * (`redactText`) before they reach the text a model reads or the card; the text keeps its top 12,000 characters. One
 * log line per read: the event, the outcome, the result count and the milliseconds, never a URL, a host or any text.
 */

import { browseHostOf } from '../browse/contract.js';
import { dohResolver, PrivateHostCheck, type HostVerdict } from '../browse/privateHost.js';
import { outboundHit, redactText } from '../browse/redact.js';
import { findIdentifier } from '../../tools/identifiers.js';
import type { ToolContext, ToolOutcome } from '../../tools/types.js';
import { BodyTooLarge, boundedText } from './body.js';
import { oneLine, WEB_READ_TEXT_MAX_CHARS, WEB_SOURCE_TITLE_MAX, WEB_URL_MAX_CHARS, webReadText, webSourcesCard, type WebToolValue } from './contract.js';
import { recordWebRead, WEB_READ_RESERVE_SECONDS, webAllowance, webReadMicroUsd, type WebMeterRefusal } from './meter.js';

type Outcome = ToolOutcome<WebToolValue>;

/** The quick action's navigation limit; the whole call is abandoned at `WEB_READ_RESERVE_SECONDS`. */
export const WEB_READ_GOTO_TIMEOUT_MS = 15_000;
/** The most of the quick action's answer read: a page's markdown is rarely past a few hundred kilobytes. */
export const WEB_READ_MAX_BYTES = 2 * 1024 * 1024;

const fail = (error: Extract<Outcome, { ok: false }>['error'], message: string, reason?: string): Outcome => ({
  ok: false,
  error,
  message,
  ...(reason ? { reason } : {}),
});

const PERSONAL =
  'Refused: the link held personal details (an email, a phone, card, account or ID number, or a long identifier). web_read never sends them; use a link without them.';

/** The part of the `BROWSER` binding this file uses (the plane's `Env` types the binding as a `Fetcher`). */
interface QuickActions {
  quickAction(action: 'markdown', options: Record<string, unknown>): Promise<Response>;
}

function quickActionsOf(binding: unknown): QuickActions | null {
  return binding && typeof (binding as Partial<QuickActions>).quickAction === 'function' ? (binding as QuickActions) : null;
}

async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    return !(await rl.limit({ key })).success;
  } catch {
    return false;
  }
}

function meterRefusal(r: WebMeterRefusal): Outcome {
  if (r === 'fair_use_cap') return fail('refused', 'The person’s AI allowance for this month is used up; answer without the page.', 'fair_use_cap');
  if (r === 'ai_budget_reached') return fail('ai_budget_reached', 'Cofferdam’s AI is at its limit for now; answer without the page.');
  return fail('unavailable', 'The page could not be read just now.', 'meter_unavailable');
}

export type UrlRefusal = 'bad_url' | 'personal_data' | 'identifier';

/** `web_read`'s URL rule before any lookup: https, browse's shape, port 443 only, no personal value anywhere in it. */
export function readableUrl(url: unknown): { ok: true; url: string; host: string } | { ok: false; reason: UrlRefusal } {
  if (typeof url !== 'string' || url.length > WEB_URL_MAX_CHARS || !/^https:\/\//i.test(url)) return { ok: false, reason: 'bad_url' };
  if (findIdentifier(url)) return { ok: false, reason: 'identifier' };
  if (outboundHit(url)) return { ok: false, reason: 'personal_data' };
  const host = browseHostOf(url);
  if (!host) return { ok: false, reason: 'bad_url' };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'bad_url' };
  }
  if (parsed.protocol !== 'https:' || parsed.port !== '' || parsed.username || parsed.password) return { ok: false, reason: 'bad_url' };
  return { ok: true, url, host };
}

const HOST_REFUSED: Record<Exclude<HostVerdict, 'ok'>, string> = {
  private_host: 'Refused: that address is not on the public web. Do not try it again.',
  cofferdam_host: "Refused: Cofferdam's own sites are not read. Do not try them again.",
};

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');

interface ReadPage {
  markdown: string;
  title: string;
  /** The URLs the browser went through: each redirect, then where it ended. */
  hops: string[];
}

class ReadFailed extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'ReadFailed';
  }
}

/** The browser time a response reports (`X-Browser-Ms-Used`), in seconds, or null. */
function msUsed(res: Response): number | null {
  const v = Number(res.headers.get('x-browser-ms-used'));
  return res.headers.has('x-browser-ms-used') && Number.isFinite(v) && v >= 0 ? v / 1000 : null;
}

/** The quick action, bounded in time and size; `seconds` is filled with the browser time it reported. */
async function markdownOf(browser: QuickActions, url: string, used: { seconds: number | null }): Promise<ReadPage> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadFailed('timeout')), WEB_READ_RESERVE_SECONDS * 1000);
  });
  try {
    const res = await Promise.race([
      browser.quickAction('markdown', {
        url,
        gotoOptions: { waitUntil: 'networkidle2', timeout: WEB_READ_GOTO_TIMEOUT_MS },
        bestAttempt: true,
        rejectResourceTypes: ['image', 'media', 'font'],
      }),
      deadline,
    ]);
    used.seconds = msUsed(res);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ReadFailed(`http_${res.status}`);
    }
    let text: string;
    try {
      text = await Promise.race([boundedText(res, WEB_READ_MAX_BYTES), deadline]);
    } catch (err) {
      throw err instanceof BodyTooLarge ? new ReadFailed('too_large') : err;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ReadFailed('shape');
    }
    if (!isRecord(body) || body.success !== true || typeof body.result !== 'string') throw new ReadFailed('shape');
    const meta = isRecord(body.meta) ? body.meta : {};
    const hops = [
      ...(Array.isArray(meta.redirectChain) ? meta.redirectChain.filter(isRecord).map((h) => str(h.url)) : []),
      str(meta.finalUrl),
    ].filter(Boolean);
    return { markdown: body.result, title: str(meta.title), hops };
  } finally {
    clearTimeout(timer);
  }
}

/** `web_read({ url })`. */
export async function runWebRead(ctx: ToolContext, input: { url: string }): Promise<Outcome> {
  const started = Date.now();
  const log = (outcome: string, fields: Record<string, unknown> = {}) => ctx.deps.log({ event: 'web_read', outcome, results: 0, ms: Date.now() - started, ...fields });

  const root = ctx.owner?.root;
  if (!root) {
    log('owner_required');
    return fail('owner_required', 'web_read runs only in the person’s own chat or bot.');
  }
  const checked = readableUrl(input.url);
  if (!checked.ok) {
    log(checked.reason);
    if (checked.reason === 'identifier') return fail('identifier_in_input', PERSONAL);
    if (checked.reason === 'personal_data') return fail('text_refused', PERSONAL, 'personal_data');
    return fail('refused', 'Refused: web_read takes one public https link (no address with a user, a port or an IP).', 'bad_url');
  }
  const hosts = new PrivateHostCheck(dohResolver(ctx.deps.fetch ?? fetch));
  const verdict = await hosts.check(checked.host);
  if (verdict !== 'ok') {
    log(verdict);
    return fail('refused', HOST_REFUSED[verdict], verdict);
  }
  const browser = quickActionsOf(ctx.env.BROWSER);
  if (!browser) {
    log('web_read_unavailable');
    return fail('unavailable', 'Reading web pages is not available here.', 'web_read_unavailable');
  }
  if (await overLimit(ctx.env.WORK_RL, `web-read:${root.toLowerCase()}`)) {
    log('rate_limited');
    return fail('rate_limited', 'Too many pages read; wait a moment.');
  }
  const refused = await webAllowance(ctx.env, ctx.deps, root, webReadMicroUsd(WEB_READ_RESERVE_SECONDS));
  if (refused) {
    log(refused);
    return meterRefusal(refused);
  }

  const used: { seconds: number | null } = { seconds: null };
  const began = Date.now();
  let page: ReadPage;
  try {
    page = await markdownOf(browser, checked.url, used);
  } catch (err) {
    const reason = err instanceof ReadFailed ? err.reason : 'error';
    // Browser Run's refusals before any browser ran (a bad request, its rate limit) used no time.
    // Otherwise, without Browser Run's own count, the wall time, at least a second.
    const seconds = used.seconds ?? (reason === 'http_400' || reason === 'http_429' ? 0 : Math.max(1, (Date.now() - began) / 1000));
    if (seconds > 0) recordWebRead(ctx.env, ctx.deps, root, seconds);
    log(`failed_${reason}`);
    return fail('unavailable', 'The page could not be read; answer without it or try another link.', 'web_read_failed');
  }
  recordWebRead(ctx.env, ctx.deps, root, used.seconds ?? (Date.now() - began) / 1000);

  // Every host the browser went through passes the same checks, or nothing of the page is answered.
  let host = checked.host;
  for (const hop of page.hops) {
    const h = browseHostOf(hop);
    if (!h) {
      log('bad_url');
      return fail('refused', 'Refused: the page redirected to an address that is not read.', 'bad_url');
    }
    const v = await hosts.check(h);
    if (v !== 'ok') {
      log(v);
      return fail('refused', HOST_REFUSED[v], v);
    }
    host = h;
  }

  // Redact a little more than the cap, then keep the top.
  const body = redactText(page.markdown.slice(0, WEB_READ_TEXT_MAX_CHARS * 2)).trim();
  const truncated = body.length > WEB_READ_TEXT_MAX_CHARS || page.markdown.length > WEB_READ_TEXT_MAX_CHARS * 2;
  const text = body.slice(0, WEB_READ_TEXT_MAX_CHARS);
  const title = redactText(oneLine(page.title, WEB_SOURCE_TITLE_MAX * 2)).slice(0, WEB_SOURCE_TITLE_MAX);
  const card = webSourcesCard([{ host, title: title || null }]);
  log('ok', { results: 1, truncated });
  return { ok: true, value: card ?? { sources: [] }, text: webReadText({ host, title, text, truncated }) };
}
