// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The voice picker's previews (workspace decision 0137, the founder 2026-12-16): six male and six female Gemini voices,
 * each reading one fixed test line in English, Portuguese and Spanish, made once (`scripts/voice/make-previews.mjs`)
 * and kept in the R2 bucket `cofferdam-voice-previews` (`VOICE_PREVIEWS`), so a preview never calls Google and costs
 * the person nothing.
 *
 *  - `GET /v1/voice/previews`: the voices and their register (`male`, `female`), and the languages each has.
 *  - `GET /v1/voice/previews/:voice/:lang`: one clip, `audio/mp4` (AAC), the object `<version>/<voice>-<lang>.m4a`.
 *
 * Public, as the clips are: no session, so the phone's player can ask directly. The edge cache answers first; a miss
 * passes the public limiter (family `voice`) and reads R2. A clip is cached for a week under its version, so new
 * previews take a new `PREVIEWS_VERSION`. Unbound, `503 previews_unprovisioned`.
 */

import { Hono } from 'hono';

import type { Env } from '../env.js';
import { publicLimit } from '../services/handles/limits.js';
import { GEMINI_VOICE_GENDER, GEMINI_VOICES, isGeminiVoice } from '../services/inference/vertexSpeech.js';

/** The previews' generation: the R2 prefix and the cache key's. */
export const PREVIEWS_VERSION = 'v1';
export const PREVIEW_LANGS = ['en', 'pt', 'es'] as const;
export const PREVIEW_TTL_S = 7 * 24 * 3600;
const CACHE_ORIGIN = 'https://voice-previews.cache.cofferdam.internal/';

export function previewKey(voice: string, lang: string): string {
  return `${PREVIEWS_VERSION}/${voice.toLowerCase()}-${lang}.m4a`;
}

function clipHeaders(length: number): Record<string, string> {
  return {
    'content-type': 'audio/mp4',
    'content-length': String(length),
    'accept-ranges': 'bytes',
    'cache-control': `public, max-age=${PREVIEW_TTL_S}`,
    'x-content-type-options': 'nosniff',
  };
}

/** One `bytes=a-b`, `bytes=a-` or `bytes=-n` range within `size`: its inclusive ends, `unsatisfiable`, or null for none. */
export function byteRange(header: string | undefined, size: number): [number, number] | 'unsatisfiable' | null {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'unsatisfiable';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'unsatisfiable';
  return [start, end];
}

export interface VoicePreviewDeps {
  cache: () => Cache | null;
}

export const defaultVoicePreviewDeps: VoicePreviewDeps = {
  cache: () => (typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null),
};

export function voicePreviewRoutes(deps: VoicePreviewDeps = defaultVoicePreviewDeps) {
  const app = new Hono<{ Bindings: Env }>();

  app.get('/previews', (c) =>
    c.json(
      {
        ok: true,
        version: PREVIEWS_VERSION,
        languages: PREVIEW_LANGS,
        voices: GEMINI_VOICES.map((name) => ({ name, gender: GEMINI_VOICE_GENDER[name] })),
      },
      200,
      { 'cache-control': `public, max-age=${PREVIEW_TTL_S}` },
    ),
  );

  app.get('/previews/:voice/:lang', async (c) => {
    const voice = c.req.param('voice');
    const lang = c.req.param('lang');
    const named = GEMINI_VOICES.find((v) => v.toLowerCase() === voice.toLowerCase());
    if (!named || !isGeminiVoice(named) || !(PREVIEW_LANGS as readonly string[]).includes(lang)) {
      return c.json({ ok: false, error: 'not_found' }, 404, { 'cache-control': 'no-store' });
    }
    const key = previewKey(named, lang);
    const cache = deps.cache();
    const cacheKey = new Request(`${CACHE_ORIGIN}${key}`);
    let bytes: Uint8Array;
    const hit = await cache?.match(cacheKey).catch(() => undefined);
    if (hit) bytes = new Uint8Array(await hit.arrayBuffer());
    else {
      const limited = await publicLimit(c, 'voice');
      if (limited) return limited;
      if (!c.env.VOICE_PREVIEWS) return c.json({ ok: false, error: 'previews_unprovisioned' }, 503, { 'cache-control': 'no-store' });
      const object = await c.env.VOICE_PREVIEWS.get(key).catch(() => null);
      if (!object) return c.json({ ok: false, error: 'not_found' }, 404, { 'cache-control': 'no-store' });
      bytes = new Uint8Array(await object.arrayBuffer());
      if (cache) {
        const put = cache.put(cacheKey, new Response(bytes, { headers: clipHeaders(bytes.length) })).catch(() => undefined);
        try {
          c.executionCtx.waitUntil(put);
        } catch {
          // no execution context (tests): the put runs on its own
        }
      }
    }
    // iOS's player asks for byte ranges of an MP4 and refuses the whole file in answer (2026-12-16): honour one range.
    const range = byteRange(c.req.header('range'), bytes.length);
    if (range === 'unsatisfiable') {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${bytes.length}`, 'cache-control': 'no-store' } });
    }
    if (range) {
      const [start, end] = range;
      return new Response(bytes.slice(start, end + 1), {
        status: 206,
        headers: { ...clipHeaders(end - start + 1), 'content-range': `bytes ${start}-${end}/${bytes.length}` },
      });
    }
    return new Response(bytes, { headers: clipHeaders(bytes.length) });
  });

  return app;
}

export const voicePreviewRoutesDefault = voicePreviewRoutes();
