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
    const hit = await cache?.match(cacheKey).catch(() => undefined);
    if (hit) return hit;
    const limited = await publicLimit(c, 'voice');
    if (limited) return limited;
    if (!c.env.VOICE_PREVIEWS) return c.json({ ok: false, error: 'previews_unprovisioned' }, 503, { 'cache-control': 'no-store' });
    const object = await c.env.VOICE_PREVIEWS.get(key).catch(() => null);
    if (!object) return c.json({ ok: false, error: 'not_found' }, 404, { 'cache-control': 'no-store' });
    const res = new Response(await object.arrayBuffer(), {
      headers: {
        'content-type': 'audio/mp4',
        'cache-control': `public, max-age=${PREVIEW_TTL_S}`,
        'x-content-type-options': 'nosniff',
      },
    });
    if (cache) {
      const put = cache.put(cacheKey, res.clone()).catch(() => undefined);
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

export const voicePreviewRoutesDefault = voicePreviewRoutes();
