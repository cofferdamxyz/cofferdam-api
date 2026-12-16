// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createLiveRoutes } from '../src/routes/live.js';
import { defaultChatRouteDeps } from '../src/routes/chat.js';
import {
  BROWSE_DECLARATION,
  geminiSchema,
  LIVE_LIMITS,
  LIVE_MODEL,
  SEARCH_RULE,
  liveCostMicroUsd,
  frameBytes,
  frameText,
  liveSetup,
  micMessage,
  serverEvents,
  toolResponseMessage,
} from '../src/services/live/session.js';

const b64 = (bytes: number[]) => Buffer.from(bytes).toString('base64');

describe('Live session (decision 0137)', () => {
  it('sets up gemini-4-live with the voice, rules, brief, tools and browse', () => {
    const setup = JSON.parse(
      liveSetup({
        voice: 'Achird',
        brief: 'Read me the news.',
        tools: [{ name: 'my_schedule', description: 'Your schedule.', inputSchema: { type: 'object', properties: { view: { type: 'string', const: 'day' } }, additionalProperties: false } }],
        browse: true,
      }),
    ) as { setup: Record<string, any> };
    expect(setup.setup.model).toBe(`models/${LIVE_MODEL}`);
    expect(setup.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe('Achird');
    expect(setup.setup.systemInstruction.parts[0].text).toContain('Read me the news.');
    const decls = setup.setup.tools[0].functionDeclarations as { name: string; parameters: Record<string, unknown> }[];
    expect(decls.map((d) => d.name)).toEqual(['my_schedule', BROWSE_DECLARATION.name]);
    // Gemini's subset: no additionalProperties, no const.
    expect(decls[0]!.parameters).toEqual({ type: 'object', properties: { view: { type: 'string' } } });
    expect(setup.setup.outputAudioTranscription).toEqual({});
  });

  it('cuts a schema to the OpenAPI subset, nullable from a type list', () => {
    expect(geminiSchema({ type: ['string', 'null'], description: 'x', $schema: 'y' })).toEqual({ type: 'string', nullable: true, description: 'x' });
    expect(geminiSchema(null)).toEqual({ type: 'object', properties: {} });
  });

  it('wraps the microphone and tool answers as Google takes them', () => {
    const mic = JSON.parse(micMessage(new Uint8Array([1, 2, 3, 4]))) as { realtimeInput: { audio: { data: string; mimeType: string } } };
    expect(mic.realtimeInput.audio).toEqual({ data: b64([1, 2, 3, 4]), mimeType: 'audio/pcm;rate=16000' });
    const tr = JSON.parse(toolResponseMessage([{ id: 'a', name: 'my_jobs', output: 'x'.repeat(LIVE_LIMITS.toolChars + 10) }])) as {
      toolResponse: { functionResponses: { response: { output: string } }[] };
    };
    expect(tr.toolResponse.functionResponses[0]!.response.output).toHaveLength(LIVE_LIMITS.toolChars);
  });

  it("reads Google's events: ready, audio, transcripts, turns, interruptions and tool calls", () => {
    expect(serverEvents('{"setupComplete":{}}')).toEqual([{ kind: 'ready' }]);
    const ev = serverEvents(
      JSON.stringify({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: b64([9, 8]) } }] },
          outputTranscription: { text: 'Hi' },
          turnComplete: true,
        },
      }),
    );
    expect(ev.map((e) => e.kind)).toEqual(['audio', 'transcript', 'turn_complete']);
    expect([...(ev[0] as { pcm: Uint8Array }).pcm]).toEqual([9, 8]);
    expect(serverEvents(JSON.stringify({ toolCall: { functionCalls: [{ id: '1', name: 'my_jobs', args: { status: 'open' } }] } }))).toEqual([
      { kind: 'tool_calls', calls: [{ id: '1', name: 'my_jobs', args: { status: 'open' } }] },
    ]);
    expect(serverEvents('{"serverContent":{"interrupted":true}}')).toEqual([{ kind: 'interrupted' }]);
    expect(serverEvents('not json')).toEqual([]);
  });

  it('prices a minute each way at the list prices', () => {
    expect(liveCostMicroUsd(60 * 2 * 16_000, 0)).toBe(5_000);
    expect(liveCostMicroUsd(0, 60 * 2 * 24_000)).toBe(18_000);
  });
});

describe('GET /v1/live refusals before any socket', () => {
  const app = () => {
    const h = new Hono();
    h.route('/v1/live', createLiveRoutes({ ...defaultChatRouteDeps, now: () => Date.now() }));
    return h;
  };
  const env = { ENVIRONMENT: 'staging', LIVE_VOICE: 'on', GEMINI_LIVE_API_KEY: 'k', AI_GATEWAY_VOICE_TOKEN: 't', AI_GATEWAY_VOICE_ID: 'cofferdam-voice' };
  const up = { upgrade: 'websocket' };
  const account = '0x' + '1'.repeat(40);

  it('is off unless LIVE_VOICE is on, wants an upgrade, and needs its secrets', async () => {
    expect((await app().request(`/v1/live?account=${account}`, { headers: up }, { ...env, LIVE_VOICE: 'off' } as never)).status).toBe(404);
    expect((await app().request(`/v1/live?account=${account}`, {}, env as never)).status).toBe(426);
    expect((await app().request(`/v1/live?account=${account}`, { headers: up }, { ...env, GEMINI_LIVE_API_KEY: undefined } as never)).status).toBe(503);
  });

  it('refuses a bad account or a voice not offered, and a request with no session', async () => {
    expect((await app().request('/v1/live?account=nope', { headers: up }, env as never)).status).toBe(400);
    expect((await app().request(`/v1/live?account=${account}&voice=Someone`, { headers: up }, env as never)).status).toBe(400);
    expect((await app().request(`/v1/live?account=${account}`, { headers: up }, env as never)).status).toBe(401);
  });
});

describe('frameText', () => {
  it('reads a frame as text, bytes or a Blob, as a Worker hands Google frames over', async () => {
    const json = '{"setupComplete":{}}';
    expect(await frameText(json)).toBe(json);
    expect(await frameText(new TextEncoder().encode(json).buffer)).toBe(json);
    expect(await frameText(new Blob([json]))).toBe(json);
  });
});

describe('frameBytes', () => {
  it('reads the mic audio as an ArrayBuffer, a view or a Blob', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    expect([...(await frameBytes(bytes.buffer))]).toEqual([1, 2, 3, 4]);
    expect([...(await frameBytes(bytes.subarray(1, 3)))]).toEqual([2, 3]);
    expect([...(await frameBytes(new Blob([bytes])))]).toEqual([1, 2, 3, 4]);
    expect((await frameBytes('text')).length).toBe(0);
  });
});

describe('search in the call', () => {
  const base = { voice: 'Achird', brief: null, tools: [], browse: true } as const;
  it('adds Google Search beside the function declarations, with the rule for when to browse', () => {
    const setup = JSON.parse(liveSetup({ ...base, search: true })) as { setup: Record<string, any> };
    expect(setup.setup.tools).toHaveLength(2);
    expect(setup.setup.tools[0].functionDeclarations.map((d: { name: string }) => d.name)).toEqual(['browse']);
    expect(setup.setup.tools[1]).toEqual({ googleSearch: {} });
    expect(setup.setup.systemInstruction.parts[0].text).toContain(SEARCH_RULE);
  });
  it('leaves it out when off', () => {
    const setup = JSON.parse(liveSetup(base)) as { setup: Record<string, any> };
    expect(setup.setup.tools).toHaveLength(1);
    expect(setup.setup.systemInstruction.parts[0].text).not.toContain('Google Search');
  });
});
