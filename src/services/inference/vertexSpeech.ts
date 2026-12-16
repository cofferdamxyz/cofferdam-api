// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Spoken replies on Google's Gemini TTS (workspace decision 0137, rulings of 2026-12-16): one sentence through the
 * strict AI Gateway to Vertex AI, streamed back as raw audio.
 *
 *  - **The call** goes through the Workers AI binding's gateway (`env.AI.gateway(id).run`, the universal endpoint), so
 *    it is pre-authenticated in the account and the plane holds no gateway token and no Google credential: the gateway
 *    signs it with the Vertex key stored as a provider key under `VERTEX_BYOK_ALIAS` (`vertex-ai-key`, the founder's,
 *    2026-12-16).
 *  - **Nothing kept:** every request sends `cf-aig-skip-cache` and `cf-aig-collect-log: false`. The strict gateway's
 *    settings read `cache_ttl 0`, yet it served a repeated Vertex request from its cache on 2026-12-15 until the header
 *    was sent (decision 0137 rule 3).
 *  - **No gateway, no call:** without `AI_GATEWAY_ID` there is no path at all (Google is reached only through the
 *    gateway), so the route answers 503 and the phone speaks.
 *  - **The answer** is Vertex's `streamGenerateContent` as server-sent events; `pcmFromSse` turns it into the audio's
 *    bytes, 16-bit little-endian mono PCM at 24 kHz (`audio/l16; rate=24000`), as each event arrives.
 *
 * Measured from the Mac on 2026-12-16 through `cofferdam-strict`: the first audio of a sentence in 1.3 to 1.8 s,
 * Flash-Lite making speech about two and a half times faster than it is spoken.
 */

import type { InferenceEnv } from './index.js';

export interface VertexSpeechEnv extends InferenceEnv {
  /** `aura` (the default) or `gemini`: which voice speaks the replies. */
  SPEAK_PROVIDER?: string;
  /** The Google project (`cofferdam-vertex-ai`). */
  VERTEX_PROJECT?: string;
  /** Vertex's location; the 3.8 TTS models answer only at `global` (2026-12-15). */
  VERTEX_LOCATION?: string;
  /** The TTS model; default `gemini-3.8-flash-lite-tts` (ruling 1). */
  VERTEX_TTS_MODEL?: string;
  /** The gateway's provider-key alias for Vertex. */
  VERTEX_BYOK_ALIAS?: string;
  /** The prebuilt voice; default `Kore` (ruling 1). */
  SPEAK_GEMINI_VOICE?: string;
}

export const VERTEX_DEFAULTS = {
  location: 'global',
  model: 'gemini-3.8-flash-lite-tts',
  voice: 'Kore',
} as const;

/**
 * The voices a person may pick for a bot (decision 0137, the founder 2026-12-16): six male and six female of Google's
 * prebuilt Gemini TTS voices, each speaking every language, chosen in Bot settings from prebuilt previews
 * (`routes/voicePreviews.ts`); a request naming any other is refused.
 */
export const GEMINI_VOICES = [
  'Achird',
  'Charon',
  'Puck',
  'Orus',
  'Iapetus',
  'Algieba',
  'Kore',
  'Aoede',
  'Leda',
  'Zephyr',
  'Autonoe',
  'Callirrhoe',
] as const;
export type GeminiVoice = (typeof GEMINI_VOICES)[number];

/** Each voice's register, for the picker's two groups. */
export const GEMINI_VOICE_GENDER: Record<GeminiVoice, 'male' | 'female'> = {
  Achird: 'male',
  Charon: 'male',
  Puck: 'male',
  Orus: 'male',
  Iapetus: 'male',
  Algieba: 'male',
  Kore: 'female',
  Aoede: 'female',
  Leda: 'female',
  Zephyr: 'female',
  Autonoe: 'female',
  Callirrhoe: 'female',
};

export function isGeminiVoice(v: unknown): v is GeminiVoice {
  return typeof v === 'string' && (GEMINI_VOICES as readonly string[]).includes(v);
}

/** The sample rate and format of Gemini TTS's audio, as the phone plays it. */
export const GEMINI_AUDIO = { sampleRate: 24_000, contentType: 'audio/l16; rate=24000; channels=1' } as const;

/** Whether this plane speaks with Gemini: the switch is on and the project and the gateway are set. */
export function geminiSpeechReady(env: VertexSpeechEnv): boolean {
  return env.SPEAK_PROVIDER === 'gemini' && !!env.VERTEX_PROJECT && !!env.AI_GATEWAY_ID && !!env.AI;
}

/** The model the meter prices a Gemini sentence at. */
export function geminiSpeechModel(env: VertexSpeechEnv): string {
  return `google/${env.VERTEX_TTS_MODEL || VERTEX_DEFAULTS.model}`;
}

/** The Vertex request for one sentence: the text alone, spoken in the configured voice. */
export function speechRequest(env: VertexSpeechEnv, text: string, voice?: GeminiVoice) {
  const project = env.VERTEX_PROJECT!;
  const location = env.VERTEX_LOCATION || VERTEX_DEFAULTS.location;
  const model = env.VERTEX_TTS_MODEL || VERTEX_DEFAULTS.model;
  return {
    provider: 'google-vertex-ai',
    endpoint: `v1/projects/${project}/locations/${location}/publishers/google/models/${model}:streamGenerateContent?alt=sse`,
    headers: {
      'Content-Type': 'application/json',
      'cf-aig-skip-cache': 'true',
      'cf-aig-collect-log': 'false',
      'cf-aig-metadata': JSON.stringify({ op: 'chat-speak' }),
      ...(env.VERTEX_BYOK_ALIAS ? { 'cf-aig-byok-alias': env.VERTEX_BYOK_ALIAS } : {}),
    },
    query: {
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice ?? (env.SPEAK_GEMINI_VOICE || VERTEX_DEFAULTS.voice) } } },
      },
    },
  };
}

/** The gateway's run, as the binding gives it (the tests pass a fake). */
export type GatewayRun = (request: unknown, options: { signal?: AbortSignal }) => Promise<Response>;

/** The binding's gateway for the strict gateway, or null when either is missing. */
export function strictGatewayRun(env: VertexSpeechEnv): GatewayRun | null {
  if (!env.AI || !env.AI_GATEWAY_ID) return null;
  const gateway = (env.AI as unknown as { gateway(id: string): { run: GatewayRun } }).gateway(env.AI_GATEWAY_ID);
  return (request, options) => gateway.run(request, options);
}

/** Asks Vertex for one sentence and answers its response (the stream of events), whatever its status. */
export async function streamGeminiSpeech(
  run: GatewayRun,
  env: VertexSpeechEnv,
  text: string,
  signal?: AbortSignal,
  voice?: GeminiVoice,
): Promise<Response> {
  return run([speechRequest(env, text, voice)], { signal });
}

function base64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The audio bytes one event carries (`candidates[0].content.parts[].inlineData.data`), or none. */
export function audioOfEvent(json: string): Uint8Array[] {
  let event: unknown;
  try {
    event = JSON.parse(json);
  } catch {
    return [];
  }
  const parts = (event as { candidates?: { content?: { parts?: { inlineData?: { data?: unknown } }[] } }[] })?.candidates?.[0]
    ?.content?.parts;
  if (!Array.isArray(parts)) return [];
  const out: Uint8Array[] = [];
  for (const p of parts) {
    const data = p?.inlineData?.data;
    if (typeof data === 'string' && data) out.push(base64Bytes(data));
  }
  return out;
}

/**
 * Vertex's events as the audio's bytes, passed on as each event completes. Events split across reads are joined; a
 * line that is not an event's data is skipped. PCM samples are two bytes, so an odd byte is carried to the next chunk
 * and the stream never hands the phone half a sample.
 */
export function pcmFromSse(events: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let text = '';
  let carry: Uint8Array | null = null;
  const emit = (controller: TransformStreamDefaultController<Uint8Array>, bytes: Uint8Array) => {
    let chunk = bytes;
    if (carry) {
      chunk = new Uint8Array(carry.length + bytes.length);
      chunk.set(carry);
      chunk.set(bytes, carry.length);
      carry = null;
    }
    if (chunk.length % 2 === 1) {
      carry = chunk.slice(chunk.length - 1);
      chunk = chunk.slice(0, chunk.length - 1);
    }
    if (chunk.length) controller.enqueue(chunk);
  };
  const lines = (controller: TransformStreamDefaultController<Uint8Array>, flush: boolean) => {
    let at: number;
    while ((at = text.indexOf('\n')) >= 0 || (flush && text.length)) {
      const line = at >= 0 ? text.slice(0, at) : text;
      text = at >= 0 ? text.slice(at + 1) : '';
      const trimmed = line.trim();
      if (trimmed.startsWith('data:')) for (const bytes of audioOfEvent(trimmed.slice(5).trim())) emit(controller, bytes);
    }
  };
  return events.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        text += decoder.decode(chunk, { stream: true });
        lines(controller, false);
      },
      flush(controller) {
        text += decoder.decode();
        lines(controller, true);
      },
    }),
  );
}
