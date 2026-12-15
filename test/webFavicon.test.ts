// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import { faviconRoutes } from '../src/routes/webFavicon.js';
import { PrivateHostCheck } from '../src/services/browse/privateHost.js';
import { faviconHost, fetchFavicon, iconLinks, sniffImage } from '../src/services/web/favicon.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const ICO = new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16]);
const publicHosts = new PrivateHostCheck(async () => ['93.184.216.34']);

function site(routes: Record<string, () => Response>): { fetchFn: typeof fetch; asked: string[] } {
  const asked: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const make = routes[url];
    return make ? make() : new Response('nope', { status: 404 });
  }) as typeof fetch;
  return { fetchFn, asked };
}

describe('favicon fetch', () => {
  it('prefers the icon the home page declares over /favicon.ico', async () => {
    const { fetchFn } = site({
      'https://example.com/': () => new Response('<head><link rel="icon" href="/i.png?w=32"></head>', { headers: { 'content-type': 'text/html' } }),
      'https://example.com/i.png?w=32': () => new Response(PNG),
      'https://example.com/favicon.ico': () => new Response(ICO),
    });
    expect((await fetchFavicon('example.com', publicHosts, fetchFn))?.type).toBe('image/png');
  });

  it('answers /favicon.ico when it is a raster image, by its bytes, not its header', async () => {
    const { fetchFn } = site({ 'https://example.com/favicon.ico': () => new Response(ICO, { headers: { 'content-type': 'text/html' } }) });
    const icon = await fetchFavicon('example.com', publicHosts, fetchFn);
    expect(icon?.type).toBe('image/x-icon');
  });

  it('falls back to the home page head, skipping an SVG icon', async () => {
    const html = '<html><head><link rel="icon" href="/i.svg" type="image/svg+xml"><link rel="icon" href="/i.png"></head><body><link rel="icon" href="/late.png"></body></html>';
    const { fetchFn, asked } = site({
      'https://example.com/': () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
      'https://example.com/i.png': () => new Response(PNG),
    });
    const icon = await fetchFavicon('example.com', publicHosts, fetchFn);
    expect(icon?.type).toBe('image/png');
    expect(asked).not.toContain('https://example.com/i.svg');
  });

  it('refuses a redirect to a private host, plain http, an SVG body and an oversized icon', async () => {
    const hosts = new PrivateHostCheck(async (h) => (h === 'inside.example' ? ['10.0.0.1'] : ['93.184.216.34']));
    const toPrivate = site({ 'https://example.com/favicon.ico': () => new Response(null, { status: 302, headers: { location: 'https://inside.example/x.png' } }) });
    expect(await fetchFavicon('example.com', hosts, toPrivate.fetchFn)).toBeNull();
    expect(toPrivate.asked).not.toContain('https://inside.example/x.png');
    const toHttp = site({ 'https://example.com/favicon.ico': () => new Response(null, { status: 301, headers: { location: 'http://example.com/f.png' } }) });
    expect(await fetchFavicon('example.com', hosts, toHttp.fetchFn)).toBeNull();
    const svg = site({ 'https://example.com/favicon.ico': () => new Response('<svg onload="x()"/>', { headers: { 'content-type': 'image/svg+xml' } }) });
    expect(await fetchFavicon('example.com', hosts, svg.fetchFn)).toBeNull();
    const big = new Uint8Array(70 * 1024);
    big.set(PNG);
    const huge = site({ 'https://example.com/favicon.ico': () => new Response(big) });
    expect(await fetchFavicon('example.com', hosts, huge.fetchFn)).toBeNull();
  });

  it('reads hosts, icon links and image types strictly', () => {
    expect(faviconHost('TechCrunch.com.')).toBe('techcrunch.com');
    for (const bad of ['localhost', '10.0.0.1', 'a b.com', 'x.com:8080', 'x.com/path']) expect(faviconHost(bad)).toBeNull();
    expect(iconLinks('<link rel="apple-touch-icon" href="/t.png"><link rel="shortcut icon" href="/f.ico">', 'https://a.com/')).toEqual(['https://a.com/f.ico', 'https://a.com/t.png']);
    expect(iconLinks('<link rel="icon" href="http://a.com/f.png">', 'https://a.com/')).toEqual([]);
    expect(sniffImage(new TextEncoder().encode('<svg'))).toBeNull();
  });
});

describe('GET /v1/web/favicon/:host', () => {
  const env = {} as never;
  it('answers the icon, then the cache; a bad host and a host with none', async () => {
    const store = new Map<string, Response>();
    const cache = { match: async (r: Request) => store.get(r.url)?.clone(), put: async (r: Request, res: Response) => void store.set(r.url, res) } as unknown as Cache;
    let fetched = 0;
    const app = faviconRoutes({ cache: () => cache, fetchIcon: async (h) => (fetched++, h === 'example.com' ? { bytes: PNG, type: 'image/png' } : null) });
    const first = await app.request('/favicon/example.com', {}, env);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('image/png');
    await new Promise((r) => setTimeout(r, 0));
    expect((await app.request('/favicon/example.com', {}, env)).status).toBe(200);
    expect(fetched).toBe(1);
    expect((await app.request('/favicon/127.0.0.1', {}, env)).status).toBe(400);
    expect((await app.request('/favicon/none.example', {}, env)).status).toBe(404);
  });
});
