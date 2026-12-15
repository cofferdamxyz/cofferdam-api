// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A web source's favicon, fetched by the plane (workspace decisions 0135 rule 9 and 0136; the founder, 2026-12-15):
 * the phone draws each cited site's icon in its own colours, and asks the plane for it, never the site, so a site
 * never sees the person's address and no third-party icon service sees what the person's bots read.
 *
 * `fetchFavicon` takes a bare host, checks it as the browser's requests are checked (`PrivateHostCheck`: no IP
 * literal, nothing that resolves to a private address, no Cofferdam host), then asks `https://<host>/favicon.ico`,
 * and when that is not an image, the `<link rel="icon">` (or `apple-touch-icon`) of the site's home page. Every hop
 * is https and checked again; redirects are followed by hand, at most `MAX_HOPS`. Only a raster image of at most
 * `FAVICON_MAX_BYTES` is answered (PNG, ICO, JPEG, GIF, WebP: never SVG, which can carry script and React Native does
 * not draw). Nothing is sent but a plain GET with no cookie, and nothing is kept but the route's cache.
 */

import type { PrivateHostCheck } from '../browse/privateHost.js';

export const FAVICON_MAX_BYTES = 64 * 1024;
export const FAVICON_HTML_MAX_BYTES = 128 * 1024;
export const FAVICON_TIMEOUT_MS = 4_000;
export const MAX_HOPS = 3;
/** Some sites refuse a request with no user agent (a Worker's fetch sends none): a plain, honest one. */
export const FAVICON_USER_AGENT = 'Mozilla/5.0 (compatible; CofferdamFavicon/1.0; +https://cofferdam.xyz)';

const HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
const RASTER = new Set(['image/png', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/ico', 'image/jpeg', 'image/gif', 'image/webp']);

export interface Favicon {
  bytes: Uint8Array;
  type: string;
}

/** The host as the cards carry it (lowercase, at least one dot, no port), or null. */
export function faviconHost(v: string): string | null {
  const h = v.trim().toLowerCase().replace(/\.$/, '');
  return HOST_NAME.test(h) ? h : null;
}

/** The type an image's first bytes say, or null: the server's header alone is never trusted. */
export function sniffImage(b: Uint8Array): string | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return 'image/x-icon';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

/** The icon links of a page's head, best first: a PNG icon with a size, then any icon, then the touch icon. */
export function iconLinks(html: string, base: string): string[] {
  const found: { href: string; rank: number }[] = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const rel = /\brel\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1]?.toLowerCase() ?? '';
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? /\bhref\s*=\s*([^\s>]+)/i.exec(tag)?.[1];
    if (!href) continue;
    const rels = rel.split(/\s+/);
    let rank: number;
    if (rels.includes('icon')) rank = /\.svg(\?|$)/i.test(href) || /image\/svg/i.test(tag) ? -1 : /\.png(\?|$)/i.test(href) ? 0 : 1;
    else if (rels.includes('apple-touch-icon')) rank = 2;
    else continue;
    if (rank < 0) continue;
    try {
      const u = new URL(href.replace(/&amp;/g, '&'), base);
      if (u.protocol === 'https:') found.push({ href: u.toString(), rank });
    } catch {
      // not a URL
    }
  }
  return found.sort((a, b) => a.rank - b.rank).map((f) => f.href);
}

/** The body up to `max` bytes: null past it, or with `truncate` the first `max` bytes. */
async function readCapped(res: Response, max: number, truncate = false): Promise<Uint8Array | null> {
  const len = Number(res.headers.get('content-length') ?? '0');
  if (len > max && !truncate) return null;
  if (!res.body) {
    const all = new Uint8Array(await res.arrayBuffer());
    return all.length > max ? (truncate ? all.slice(0, max) : null) : all;
  }
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > max) {
      await reader.cancel().catch(() => undefined);
      if (!truncate) return null;
      parts.push(value.subarray(0, max - total));
      total = max;
      break;
    }
    total += value.byteLength;
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** One GET that follows redirects by hand, each hop https and checked; the final response, or null. */
async function getChecked(url: string, hosts: PrivateHostCheck, fetchFn: typeof fetch, accept: string): Promise<Response | null> {
  let at = url;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    let u: URL;
    try {
      u = new URL(at);
    } catch {
      return null;
    }
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
    if ((await hosts.check(u.hostname)) !== 'ok') return null;
    const res = await fetchFn(u.toString(), { method: 'GET', redirect: 'manual', headers: { accept, 'user-agent': FAVICON_USER_AGENT }, signal: AbortSignal.timeout(FAVICON_TIMEOUT_MS) });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!next) return null;
      at = new URL(next, u).toString();
      continue;
    }
    return res;
  }
  return null;
}

async function imageAt(url: string, hosts: PrivateHostCheck, fetchFn: typeof fetch): Promise<Favicon | null> {
  const res = await getChecked(url, hosts, fetchFn, 'image/png,image/x-icon,image/*;q=0.8');
  if (!res) return null;
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const bytes = await readCapped(res, FAVICON_MAX_BYTES);
  if (!bytes || bytes.length === 0) return null;
  const type = sniffImage(bytes);
  return type && RASTER.has(type) ? { bytes, type } : null;
}

/** The icons the home page's head declares, best first; empty when it cannot be read. */
async function declaredIcons(host: string, hosts: PrivateHostCheck, fetchFn: typeof fetch): Promise<string[]> {
  const page = await getChecked(`https://${host}/`, hosts, fetchFn, 'text/html');
  if (!page) return [];
  if (!page.ok || !(page.headers.get('content-type') ?? '').includes('html')) {
    await page.body?.cancel().catch(() => undefined);
    return [];
  }
  const raw = await readCapped(page, FAVICON_HTML_MAX_BYTES, true);
  if (!raw) return [];
  const html = new TextDecoder().decode(raw);
  const end = html.search(/<\/head>/i);
  return iconLinks(end >= 0 ? html.slice(0, end) : html, page.url || `https://${host}/`);
}

/**
 * The host's favicon, or null when it has none the phone can draw. Never throws. The icon the site's own page
 * declares comes first: a `/favicon.ico` is often a legacy 16-pixel icon of one or two colours that a phone draws
 * as next to nothing (TechCrunch's, 2026-12-15).
 */
export async function fetchFavicon(host: string, hosts: PrivateHostCheck, fetchFn: typeof fetch = fetch): Promise<Favicon | null> {
  try {
    for (const link of (await declaredIcons(host, hosts, fetchFn)).slice(0, 3)) {
      const icon = await imageAt(link, hosts, fetchFn);
      if (icon) return icon;
    }
    return await imageAt(`https://${host}/favicon.ico`, hosts, fetchFn);
  } catch {
    return null;
  }
}
