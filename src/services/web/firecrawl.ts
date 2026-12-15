// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Firecrawl's v2 API as a plane service (the founder, 2026-12-15): the Work Engine's future data provider for the job
 * market data the plane curates (pay per occupation and location, and the like; a later build). No tool, chat or bot
 * calls it: Firecrawl is not a tool for the bots or the chat. `firecrawlSearch` is `POST /v2/search` (web results only,
 * no scraping, no enrichment) and `firecrawlScrape` `POST /v2/scrape` (markdown only, the main content, no screenshot,
 * no action, no PDF or image parser). Shapes read from Firecrawl's API reference on 2026-12-15
 * (https://docs.firecrawl.dev/api-reference/endpoint/search and .../scrape).
 *
 * Every request carries the key (`FIRECRAWL_API_KEY`) as a Bearer token to the configured origin only, follows no
 * redirect, has its own timeout and reads at most a fixed number of bytes of the answer; nothing of the request or the
 * answer is logged here. A caller meters each call that left with the prices below.
 */

import type { Env } from '../../env.js';
import { boundedText, BodyTooLarge } from './body.js';

/**
 * Prices, read from https://www.firecrawl.dev/pricing on 2026-12-15 ("Effective September 4, 2026. Prices in USD."):
 * Search costs 2 credits per 10 results (a search of at most five results, without scraping, is 2 credits); Scrape 1
 * credit per page (the base scrape: markdown, no JSON, Question or Highlight format, which add 4). The Standard plan,
 * billed monthly, is US$99 for 100,000 credits: US$0.00099 a credit, 990 micro-dollars. (Hobby's monthly price would be
 * US$0.0038 a credit and its pay-as-you-go top-up US$0.005; re-read when the plan bought changes.)
 */
export const FIRECRAWL_CREDIT_MICRO_USD = 990;
/** One search of at most five results, no scraping: 2 credits. */
export const FIRECRAWL_SEARCH_CREDITS = 2;
export const FIRECRAWL_SEARCH_MICRO_USD = FIRECRAWL_SEARCH_CREDITS * FIRECRAWL_CREDIT_MICRO_USD;
/** One page scraped as markdown: 1 credit. */
export const FIRECRAWL_SCRAPE_CREDITS = 1;
export const FIRECRAWL_SCRAPE_MICRO_USD = FIRECRAWL_SCRAPE_CREDITS * FIRECRAWL_CREDIT_MICRO_USD;

/** A call's price: Firecrawl's own credit count when it reported one, else the constant. */
export function firecrawlCallMicroUsd(credits: number | null, fallback: number): number {
  return credits != null ? Math.round(credits * FIRECRAWL_CREDIT_MICRO_USD) : fallback;
}

export const FIRECRAWL_RECENCY = ['any', 'day', 'week', 'month'] as const;
export type FirecrawlRecency = (typeof FIRECRAWL_RECENCY)[number];

export const FIRECRAWL_DEFAULT_BASE = 'https://api.firecrawl.dev';
export const FIRECRAWL_SEARCH_TIMEOUT_MS = 10_000;
export const FIRECRAWL_SCRAPE_TIMEOUT_MS = 20_000;
/** The most of an answer read: a search of five results is a few kilobytes; a scraped page's markdown can be large. */
export const FIRECRAWL_SEARCH_MAX_BYTES = 256 * 1024;
export const FIRECRAWL_SCRAPE_MAX_BYTES = 2 * 1024 * 1024;

/** `recency` as Firecrawl's `tbs` (its predefined ranges `qdr:d`, `qdr:w`, `qdr:m`); `any` sends none. */
export const RECENCY_TBS: Record<FirecrawlRecency, string | null> = { any: null, day: 'qdr:d', week: 'qdr:w', month: 'qdr:m' };

export type FirecrawlFailure = 'unconfigured' | 'timeout' | 'http' | 'too_large' | 'shape' | 'network';

export class FirecrawlError extends Error {
  constructor(
    readonly reason: FirecrawlFailure,
    /** Whether the request left for Firecrawl (so it may have been billed). */
    readonly sent: boolean,
    readonly status?: number,
  ) {
    super(`firecrawl_${reason}`);
    this.name = 'FirecrawlError';
  }
}

export interface FirecrawlConfig {
  base: string;
  key: string;
}

/** The key and the base URL, or null: no key, or a base that is not an `https://` origin. */
export function firecrawlConfig(env: Pick<Env, 'FIRECRAWL_API_KEY' | 'FIRECRAWL_BASE_URL'>): FirecrawlConfig | null {
  const key = env.FIRECRAWL_API_KEY?.trim();
  if (!key) return null;
  const raw = env.FIRECRAWL_BASE_URL?.trim() || FIRECRAWL_DEFAULT_BASE;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return null;
  return { base: url.origin, key };
}

async function post(fetchFn: typeof fetch, cfg: FirecrawlConfig, path: string, body: unknown, timeoutMs: number, maxBytes: number): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchFn(`${cfg.base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.key}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new FirecrawlError(timeout ? 'timeout' : 'network', true);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new FirecrawlError('http', true, res.status);
  }
  let text: string;
  try {
    text = await boundedText(res, maxBytes);
  } catch (err) {
    throw err instanceof BodyTooLarge ? new FirecrawlError('too_large', true) : new FirecrawlError('network', true);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new FirecrawlError('shape', true);
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
/** Firecrawl's own count of the credits a request used, when it says. */
const creditsOf = (o: Record<string, unknown>): number | null => {
  const c = o.creditsUsed;
  return typeof c === 'number' && Number.isFinite(c) && c >= 0 ? c : null;
};

export interface RawSearchResult {
  title: string;
  url: string;
  description: string;
}

/** One web search: at most `limit` results, as Firecrawl answered them (not yet checked or redacted). */
export async function firecrawlSearch(
  fetchFn: typeof fetch,
  cfg: FirecrawlConfig,
  query: string,
  recency: FirecrawlRecency,
  limit: number,
): Promise<{ results: RawSearchResult[]; credits: number | null }> {
  const tbs = RECENCY_TBS[recency];
  const body = {
    query,
    limit,
    sources: [{ type: 'web' }],
    ...(tbs ? { tbs } : {}),
    // Results only: no scraping of each one (no `scrapeOptions`), no supplemental enrichment, no matched tools.
    enrichment: false,
    domainTools: false,
    ignoreInvalidURLs: true,
    timeout: FIRECRAWL_SEARCH_TIMEOUT_MS - 1_000,
  };
  const out = await post(fetchFn, cfg, '/v2/search', body, FIRECRAWL_SEARCH_TIMEOUT_MS, FIRECRAWL_SEARCH_MAX_BYTES);
  if (!isRecord(out) || out.success === false) throw new FirecrawlError('shape', true);
  const data = out.data;
  const web = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.web) ? data.web : null;
  if (!web) throw new FirecrawlError('shape', true);
  const results = web.filter(isRecord).map((r) => ({ title: str(r.title), url: str(r.url), description: str(r.description) }));
  return { results, credits: creditsOf(out) };
}

export interface RawPage {
  markdown: string;
  title: string;
  /** The URL Firecrawl ended on after the page's own redirects, when it says. */
  finalUrl: string;
  status: number | null;
}

/** One page scraped as markdown (not yet checked or redacted). */
export async function firecrawlScrape(fetchFn: typeof fetch, cfg: FirecrawlConfig, url: string): Promise<{ page: RawPage; credits: number | null }> {
  const body = {
    url,
    formats: ['markdown'],
    onlyMainContent: true,
    // No PDF or image parser: a PDF is a flat credit and no text, never billed per page; images are not read.
    parsers: [],
    blockAds: true,
    removeBase64Images: true,
    timeout: FIRECRAWL_SCRAPE_TIMEOUT_MS - 2_000,
  };
  const out = await post(fetchFn, cfg, '/v2/scrape', body, FIRECRAWL_SCRAPE_TIMEOUT_MS, FIRECRAWL_SCRAPE_MAX_BYTES);
  if (!isRecord(out) || out.success === false || !isRecord(out.data)) throw new FirecrawlError('shape', true);
  const data = out.data;
  const meta = isRecord(data.metadata) ? data.metadata : {};
  const status = typeof meta.statusCode === 'number' ? meta.statusCode : null;
  const credits = creditsOf(out) ?? (typeof meta.creditsUsed === 'number' && meta.creditsUsed >= 0 ? meta.creditsUsed : null);
  return { page: { markdown: str(data.markdown), title: str(meta.title), finalUrl: str(meta.url) || str(meta.sourceURL), status }, credits };
}
