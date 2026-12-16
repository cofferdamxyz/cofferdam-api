// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Gemini Live's half of a call, pure (workspace decision 0137 rules 5 to 10): the session's setup, the messages to and
 * from Google, the bot's tools as Gemini function declarations, and the call's price. `routes/live.ts` holds the
 * sockets; `test/live.test.ts` drives this.
 *
 *  - **Setup:** `gemini-4-live` (the model Google's Live docs name, proven 2026-12-16), the bot's voice, the spoken
 *    rules, the bot's brief, and its tools; audio answers with both sides transcribed.
 *  - **Up:** the phone's microphone, 16 kHz 16-bit mono PCM, goes as `realtimeInput.audio`.
 *  - **Down:** Google's events become the phone's: audio (24 kHz PCM), transcripts, the turn's end, an interruption,
 *    and tool calls for the plane to run.
 *  - **Price:** per second of audio each way, from the Live model's list prices (US$0.005 a minute in, US$0.018 out).
 */

/** The Live model (decision 0137 open question 1, the docs' current one). */
export const LIVE_MODEL = 'gemini-4-live';

export const LIVE_LIMITS = {
  /** A call ends after this, whatever the allowance (10 minutes). */
  maxSeconds: 600,
  /** The microphone's sample rate and Gemini's voice's. */
  micRate: 16_000,
  outRate: 24_000,
  /** What a tool's answer to Gemini may hold. */
  toolChars: 8_000,
} as const;

/** Micro-dollars a second of audio: US$0.005 a minute heard, US$0.018 a minute spoken (read 2026-12-16). */
export const LIVE_PRICE = { inPerSecond: 0.005 / 60 * 1e6, outPerSecond: 0.018 / 60 * 1e6 } as const;

/** The call's cost in micro-dollars from the audio bytes each way (16-bit mono). */
export function liveCostMicroUsd(inBytes: number, outBytes: number): number {
  const inSeconds = inBytes / (2 * LIVE_LIMITS.micRate);
  const outSeconds = outBytes / (2 * LIVE_LIMITS.outRate);
  return Math.ceil(inSeconds * LIVE_PRICE.inPerSecond + outSeconds * LIVE_PRICE.outPerSecond);
}

/** How the bot speaks on a call: short, spoken, never a written-out list, and nothing that moves money by voice. */
export const LIVE_SYSTEM = [
  'You are on a live voice call in Cofferdam, a work and payments app. Speak naturally and briefly: one or two short sentences at a time, no lists, no markdown, no links read out.',
  'Answer in the language the person speaks.',
  'Use the tools to read the person’s own schedule, jobs and payments whenever their question needs them; say in a few words what you are doing first.',
  'You never pay, send, sign, accept or change anything: anything like that becomes a card in the chat for the person to confirm with their passkey. Say so plainly when asked.',
  'Never say a wallet address, a key or an identifier aloud.',
].join(' ');

/** The browsing run Gemini may start, as the chat starts one (`startChatBrowse`): its result arrives as a card. */
/**
 * When to search and when to browse (the founder, 2026-12-16, after a news question waited minutes on a browsing
 * run): Google Search answers within the call; a browsing run is the slow path, for what only a browser can do.
 */
export const SEARCH_RULE =
  'For news, current events, facts, prices, weather, scores and anything else a web search can answer, use Google Search and answer aloud right away, in the call. Start a browsing run only when the task needs a particular site opened, signed in to, clicked through or read in full, or when the person asks for one; it takes minutes, so say that its result will come to the chat, and never start one for something a search answers.';
/** The same, with no search to use. */
export const BROWSE_ONLY_RULE =
  'To look something up on the web, start a browsing run: it takes minutes and its result comes to the chat as a card, so say so.';

export const BROWSE_DECLARATION = {
  name: 'browse',
  description:
    'Start a browsing run in a real web browser for a task that needs a site opened, searched or clicked through. It runs in the background and its result appears in the chat as a card; tell the person it has started.',
  parameters: {
    type: 'object',
    properties: { task: { type: 'string', description: 'What to do on the web, in one or two sentences.' } },
    required: ['task'],
  },
} as const;

const SCHEMA_KEYS = new Set(['type', 'description', 'properties', 'required', 'items', 'enum', 'format', 'minimum', 'maximum', 'nullable', 'minItems', 'maxItems']);

/** A JSON Schema cut to the OpenAPI subset Gemini's function declarations take. */
export function geminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'object', properties: {} };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (!SCHEMA_KEYS.has(k)) continue;
    if (k === 'type' && Array.isArray(v)) {
      const t = (v as unknown[]).find((x) => x !== 'null');
      if (t) out.type = t;
      if (v.includes('null')) out.nullable = true;
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object') {
      out.properties = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([p, s]) => [p, geminiSchema(s)]));
      continue;
    }
    if (k === 'items') {
      out.items = geminiSchema(v);
      continue;
    }
    out[k] = v;
  }
  if (out.type === 'object' && !out.properties) out.properties = {};
  return out;
}

export interface LiveTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

/** The setup message: model, voice, rules, brief, tools; audio out with both sides transcribed. */
export function liveSetup(o: { voice: string; brief: string | null; tools: readonly LiveTool[]; browse: boolean; search?: boolean; nowLine?: string }): string {
  const system = [LIVE_SYSTEM, o.search ? SEARCH_RULE : o.browse ? BROWSE_ONLY_RULE : '', o.nowLine ?? '', o.brief ? `The person set up this bot with this brief; follow it within the rules above: ${o.brief}` : '']
    .filter(Boolean)
    .join('\n\n');
  const declarations = [
    ...o.tools.map((t) => ({ name: t.name, description: t.description, parameters: geminiSchema(t.inputSchema) })),
    ...(o.browse ? [BROWSE_DECLARATION] : []),
  ];
  return JSON.stringify({
    setup: {
      model: `models/${LIVE_MODEL}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: o.voice } } },
      },
      systemInstruction: { parts: [{ text: system }] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      // Google Search runs on Google's side, inside the call: no tool call reaches the plane for it.
      ...(declarations.length || o.search
        ? { tools: [...(declarations.length ? [{ functionDeclarations: declarations }] : []), ...(o.search ? [{ googleSearch: {} }] : [])] }
        : {}),
    },
  });
}

function base64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** One chunk of the phone's microphone as Google takes it. */
export function micMessage(pcm: Uint8Array): string {
  return JSON.stringify({ realtimeInput: { audio: { data: base64(pcm), mimeType: `audio/pcm;rate=${LIVE_LIMITS.micRate}` } } });
}

/** Text the person typed during the call. */
export function textMessage(text: string): string {
  return JSON.stringify({ realtimeInput: { text } });
}

/** The answers to Gemini's tool calls. */
export function toolResponseMessage(responses: { id: string; name: string; output: string }[]): string {
  return JSON.stringify({
    toolResponse: {
      functionResponses: responses.map((r) => ({ id: r.id, name: r.name, response: { output: r.output.slice(0, LIVE_LIMITS.toolChars) } })),
    },
  });
}

export type LiveEvent =
  | { kind: 'ready' }
  | { kind: 'audio'; pcm: Uint8Array }
  | { kind: 'transcript'; role: 'user' | 'model'; text: string }
  | { kind: 'turn_complete' }
  | { kind: 'interrupted' }
  | { kind: 'tool_calls'; calls: { id: string; name: string; args: Record<string, unknown> }[] }
  | { kind: 'go_away' };

/** One message from Google as the events it carries, in order; an unreadable one carries none. */
export function serverEvents(raw: string): LiveEvent[] {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return [];
  }
  const out: LiveEvent[] = [];
  if (m.setupComplete) out.push({ kind: 'ready' });
  const sc = m.serverContent as Record<string, unknown> | undefined;
  if (sc) {
    const parts = ((sc.modelTurn as { parts?: unknown[] } | undefined)?.parts ?? []) as { inlineData?: { data?: unknown } }[];
    for (const p of parts) if (typeof p?.inlineData?.data === 'string') out.push({ kind: 'audio', pcm: fromBase64(p.inlineData.data) });
    const inT = (sc.inputTranscription as { text?: unknown } | undefined)?.text;
    if (typeof inT === 'string' && inT) out.push({ kind: 'transcript', role: 'user', text: inT });
    const outT = (sc.outputTranscription as { text?: unknown } | undefined)?.text;
    if (typeof outT === 'string' && outT) out.push({ kind: 'transcript', role: 'model', text: outT });
    if (sc.interrupted) out.push({ kind: 'interrupted' });
    if (sc.turnComplete) out.push({ kind: 'turn_complete' });
  }
  const tc = m.toolCall as { functionCalls?: { id?: unknown; name?: unknown; args?: unknown }[] } | undefined;
  if (tc?.functionCalls?.length) {
    const calls = tc.functionCalls
      .filter((c) => typeof c.id === 'string' && typeof c.name === 'string')
      .map((c) => ({ id: c.id as string, name: c.name as string, args: c.args && typeof c.args === 'object' ? (c.args as Record<string, unknown>) : {} }));
    if (calls.length) out.push({ kind: 'tool_calls', calls });
  }
  if (m.goAway) out.push({ kind: 'go_away' });
  return out;
}

/** A frame from Google as text: it arrives as text, bytes or, in a Worker, a Blob. */
export async function frameText(data: unknown): Promise<string> {
  if (typeof data === 'string') return data;
  if (data instanceof Blob) return data.text();
  return new TextDecoder().decode(data as ArrayBuffer);
}

/** A binary frame from the phone as bytes: it arrives as an ArrayBuffer, a view or, in a Worker, a Blob. */
export async function frameBytes(data: unknown): Promise<Uint8Array> {
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(0);
}
