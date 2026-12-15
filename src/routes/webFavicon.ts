// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /v1/web/favicon/:host`: a cited site's icon for the app's source chips (`services/web/favicon.ts`; workspace
 * decisions 0135 rule 9 and 0136, the founder's ruling of 2026-12-15). Public, as the icons are: no session, so the
 * phone's image loader can ask it directly. The edge cache answers first; a miss passes the per-IP ceiling and the
 * brake (`publicLimit`, family `favicon`), then the plane fetches the icon. An icon is cached for a week, a host with
 * none for a day (`404 no_favicon`, which the app draws as the site's first letter). The host never reaches a log.
 */

import { Hono } from 'hono';

import type { Env } from '../env.js';
import { dohResolver, PrivateHostCheck } from '../services/browse/privateHost.js';
import { publicLimit } from '../services/handles/limits.js';
import { fetchFavicon, faviconHost, type Favicon } from '../services/web/favicon.js';

export const FAVICON_TTL_S = 7 * 24 * 3600;
export const FAVICON_MISS_TTL_S = 24 * 3600;
const CACHE_ORIGIN = 'https://favicon.cache.cofferdam.internal/v2/';

export interface FaviconDeps {
  cache: () => Cache | null;
  fetchIcon: (host: string) => Promise<Favicon | null>;
}

export const defaultFaviconDeps: FaviconDeps = {
  cache: () => (typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null),
  fetchIcon: (host) => fetchFavicon(host, new PrivateHostCheck(dohResolver(fetch)), fetch),
};

export function faviconRoutes(deps: FaviconDeps = defaultFaviconDeps) {
  const app = new Hono<{ Bindings: Env }>();
  app.get('/favicon/:host', async (c) => {
    const host = faviconHost(c.req.param('host'));
    if (!host) return c.json({ ok: false, error: 'bad_host' }, 400, { 'cache-control': 'no-store' });
    const cache = deps.cache();
    const key = new Request(`${CACHE_ORIGIN}${host}`);
    const hit = await cache?.match(key).catch(() => undefined);
    if (hit) return hit;
    const limited = await publicLimit(c, 'favicon');
    if (limited) return limited;
    const icon = await deps.fetchIcon(host);
    const res = icon
      ? new Response(icon.bytes, {
          status: 200,
          headers: { 'content-type': icon.type, 'cache-control': `public, max-age=${FAVICON_TTL_S}`, 'x-content-type-options': 'nosniff' },
        })
      : new Response(JSON.stringify({ ok: false, error: 'no_favicon' }), {
          status: 404,
          headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${FAVICON_MISS_TTL_S}` },
        });
    console.log(JSON.stringify({ event: 'web_favicon', outcome: icon ? 'ok' : 'none' }));
    if (cache) {
      const put = cache.put(key, res.clone()).catch(() => undefined);
      try {
        c.executionCtx.waitUntil(put);
      } catch {
        // no execution context (tests): the put runs on its own
      }
    }
    return res;
  });
  return app;
}

export const webFaviconRoutes = faviconRoutes();
