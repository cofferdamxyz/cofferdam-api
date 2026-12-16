// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { byteRange, previewKey, voicePreviewRoutes } from '../src/routes/voicePreviews.js';
import { GEMINI_VOICE_GENDER, GEMINI_VOICES } from '../src/services/inference/vertexSpeech.js';

function app(objects: Record<string, Uint8Array>) {
  const h = new Hono();
  h.route('/v1/voice', voicePreviewRoutes({ cache: () => null }));
  const bucket = { get: async (k: string) => (objects[k] ? { arrayBuffer: async () => objects[k]!.buffer } : null) };
  return (path: string, env: Record<string, unknown> = { VOICE_PREVIEWS: bucket }) => h.request(path, {}, env as never);
}

describe('voice previews (decision 0137)', () => {
  it('offers six male and six female voices', () => {
    const genders = GEMINI_VOICES.map((v) => GEMINI_VOICE_GENDER[v]);
    expect(genders.filter((g) => g === 'male')).toHaveLength(6);
    expect(genders.filter((g) => g === 'female')).toHaveLength(6);
  });

  it('lists the voices and languages', async () => {
    const res = await app({})('/v1/voice/previews');
    const body = (await res.json()) as { voices: { name: string; gender: string }[]; languages: string[] };
    expect(body.voices).toHaveLength(12);
    expect(body.languages).toEqual(['en', 'pt', 'es']);
    expect(res.headers.get('cache-control')).toContain('public');
  });

  it('serves a clip from R2 under its version, any letter case for the voice', async () => {
    const clip = new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]);
    const res = await app({ [previewKey('Achird', 'pt')]: clip })('/v1/voice/previews/achird/pt');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/mp4');
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([...clip]);
  });

  it('answers a byte range with 206, as the iOS player asks for an MP4', async () => {
    const clip = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const h = new Hono();
    h.route('/v1/voice', voicePreviewRoutes({ cache: () => null }));
    const bucket = { get: async () => ({ arrayBuffer: async () => clip.buffer }) };
    const res = await h.request('/v1/voice/previews/achird/en', { headers: { range: 'bytes=0-1' } }, { VOICE_PREVIEWS: bucket } as never);
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-1/8');
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2]);
    expect(byteRange('bytes=-3', 8)).toEqual([5, 7]);
    expect(byteRange('bytes=6-', 8)).toEqual([6, 7]);
    expect(byteRange('bytes=9-10', 8)).toBe('unsatisfiable');
    expect(byteRange(undefined, 8)).toBeNull();
  });

  it('refuses a voice or language not offered, and answers 503 unbound', async () => {
    expect((await app({})('/v1/voice/previews/Someone/en')).status).toBe(404);
    expect((await app({})('/v1/voice/previews/Achird/fr')).status).toBe(404);
    expect((await app({})('/v1/voice/previews/Achird/en', {})).status).toBe(503);
  });
});
