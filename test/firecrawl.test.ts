// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Firecrawl client (`services/web/firecrawl.ts`; the founder, 2026-12-15): the Work Engine's future data provider,
 * called by no tool. Its configuration, its two requests' shapes, its limits and its prices, against a fake `fetch`.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  FIRECRAWL_CREDIT_MICRO_USD,
  FIRECRAWL_SCRAPE_MICRO_USD,
  FIRECRAWL_SEARCH_MAX_BYTES,
  FIRECRAWL_SEARCH_MICRO_USD,
  firecrawlCallMicroUsd,
  firecrawlConfig,
  FirecrawlError,
  firecrawlScrape,
  firecrawlSearch,
} from '../src/services/web/firecrawl.js';

const CFG = { base: 'https://api.firecrawl.dev', key: 'fc-test' };

function fake(answer: () => Response) {
  const sent: { url: string; init: RequestInit }[] = [];
  const fn = (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), init: init ?? {} });
    return Promise.resolve(answer());
  };
  return { fetch: fn as typeof fetch, sent };
}

describe('the Firecrawl client', () => {
  it('needs a key and an https origin', () => {
    expect(firecrawlConfig({})).toBeNull();
    expect(firecrawlConfig({ FIRECRAWL_API_KEY: 'k' })).toEqual({ base: 'https://api.firecrawl.dev', key: 'k' });
    expect(firecrawlConfig({ FIRECRAWL_API_KEY: 'k', FIRECRAWL_BASE_URL: 'https://fc.example' })).toEqual({ base: 'https://fc.example', key: 'k' });
    for (const base of ['http://fc.example', 'https://u:p@fc.example', 'https://fc.example/v2', 'nope']) expect(firecrawlConfig({ FIRECRAWL_API_KEY: 'k', FIRECRAWL_BASE_URL: base })).toBeNull();
  });

  it('searches the web only, five results, with recency as tbs, no scraping, no redirect', async () => {
    const f = fake(() => new Response(JSON.stringify({ success: true, data: { web: [{ title: 'T', url: 'https://a.example/', description: 'D' }] }, creditsUsed: 2 })));
    const out = await firecrawlSearch(f.fetch, CFG, 'nurse pay porto alegre', 'week', 5);
    expect(out).toEqual({ results: [{ title: 'T', url: 'https://a.example/', description: 'D' }], credits: 2 });
    expect(f.sent[0]!.url).toBe('https://api.firecrawl.dev/v2/search');
    expect(f.sent[0]!.init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect((f.sent[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer fc-test');
    const body = JSON.parse(f.sent[0]!.init.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ query: 'nurse pay porto alegre', limit: 5, tbs: 'qdr:w', sources: [{ type: 'web' }], enrichment: false });
    expect(body).not.toHaveProperty('scrapeOptions');
    await firecrawlSearch(f.fetch, CFG, 'x', 'any', 5);
    expect(JSON.parse(f.sent[1]!.init.body as string)).not.toHaveProperty('tbs');
  });

  it('scrapes markdown only, the main content, no PDF parser', async () => {
    const f = fake(() => new Response(JSON.stringify({ success: true, data: { markdown: '# Hi', metadata: { title: 'Hi', url: 'https://a.example/x', statusCode: 200, creditsUsed: 1 } } })));
    const out = await firecrawlScrape(f.fetch, CFG, 'https://a.example/x');
    expect(out).toEqual({ page: { markdown: '# Hi', title: 'Hi', finalUrl: 'https://a.example/x', status: 200 }, credits: 1 });
    expect(JSON.parse(f.sent[0]!.init.body as string)).toMatchObject({ url: 'https://a.example/x', formats: ['markdown'], onlyMainContent: true, parsers: [] });
  });

  it('fails on a status, a body over its cap and an answer out of shape', async () => {
    await expect(firecrawlSearch(fake(() => new Response('{}', { status: 402 })).fetch, CFG, 'x', 'any', 5)).rejects.toMatchObject({ reason: 'http', status: 402 });
    const big = 'x'.repeat(FIRECRAWL_SEARCH_MAX_BYTES + 1);
    await expect(firecrawlSearch(fake(() => new Response(big)).fetch, CFG, 'x', 'any', 5)).rejects.toMatchObject({ reason: 'too_large' });
    await expect(firecrawlSearch(fake(() => new Response('{"success":true}')).fetch, CFG, 'x', 'any', 5)).rejects.toBeInstanceOf(FirecrawlError);
  });

  it('prices a search of five at 2 credits and a page at 1, at the Standard plan’s US$0.00099 a credit', () => {
    expect(FIRECRAWL_CREDIT_MICRO_USD).toBe(990);
    expect(FIRECRAWL_SEARCH_MICRO_USD).toBe(1_980);
    expect(FIRECRAWL_SCRAPE_MICRO_USD).toBe(990);
    expect(firecrawlCallMicroUsd(3, FIRECRAWL_SEARCH_MICRO_USD)).toBe(2_970);
    expect(firecrawlCallMicroUsd(null, FIRECRAWL_SEARCH_MICRO_USD)).toBe(1_980);
  });

  it('is called by no tool, the chat or the agents (the Work Engine’s, later)', () => {
    const src = join(__dirname, '..', 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(dir, e.name));
        else if (e.name.endsWith('.ts')) files.push(join(dir, e.name));
      }
    };
    walk(src);
    const importers = files.filter((f) => !f.endsWith(join('web', 'firecrawl.ts')) && /from '[^']*\/firecrawl\.js'/.test(readFileSync(f, 'utf8')));
    expect(importers).toEqual([]);
  });
});
