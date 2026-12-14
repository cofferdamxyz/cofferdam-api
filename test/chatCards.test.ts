// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's `card` events (workspace decision 0133 rule 2): a tool result's card document reaches the app's stream
 * after the text, at most four a reply, each at most 32,000 characters of JSON and free of any address or nullifier,
 * the caps the app's `cardPart.ts` holds too.
 */

import { describe, expect, it } from 'vitest';

import { CHAT_CARD_LIMITS, chatCards, runChat, type ChatEvent, type ChatInference } from '../src/services/chat/run.js';
import { OPS, type InferenceOp } from '../src/services/inference/index.js';

const ADDRESS = '0x52908400098527886E0F7030069857D2E4169EE7';

function clef(action: string, actionP: number) {
  return {
    answers: {
      action: { type: 'choice', choice: action, probabilities: { [action]: actionP } },
      depth: { type: 'choice', choice: 'short', probabilities: { short: 0.9 } },
      harmful: { type: 'noul', noul: 0.01 },
      injection: { type: 'noul', noul: 0.01 },
    },
  };
}

function fakeInference(responses: Partial<Record<InferenceOp, unknown>>): ChatInference {
  return {
    async model(op) {
      return OPS[op].model;
    },
    async run(op) {
      const r = responses[op];
      return typeof r === 'function' ? await (r as () => unknown)() : r;
    },
  };
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<ChatEvent[]> {
  const text = await new Response(stream).text();
  return text.split('\n\n').filter(Boolean).map((l) => JSON.parse(l.replace(/^data: /, '')) as ChatEvent);
}

const user = (text: string) => [{ role: 'user' as const, text }];
const card = (n: number) => ({ card: 'next_up', v: 1, title: `Shift ${n}` });

describe('chatCards', () => {
  it('keeps card documents only, in order, at most four', () => {
    const docs = chatCards([null, 'x', [], { v: 1 }, { card: 'Bad Name', v: 1 }, { card: 'next_up', v: 0 }, card(1), card(2), card(3), card(4), card(5)]);
    expect(docs).toEqual([card(1), card(2), card(3), card(4)]);
    expect(CHAT_CARD_LIMITS.perReply).toBe(4);
  });

  it('drops a document over 32,000 characters or carrying an address or a nullifier', () => {
    expect(chatCards([{ card: 'schedule', v: 1, text: 'x'.repeat(CHAT_CARD_LIMITS.chars) }])).toEqual([]);
    expect(chatCards([{ card: 'schedule', v: 1, nested: [{ who: ADDRESS }] }])).toEqual([]);
    expect(chatCards([{ card: 'schedule', v: 1, id: '1'.repeat(77) }])).toEqual([]);
    expect(chatCards([{ card: 'schedule', v: 1, text: 'x'.repeat(1_000) }])).toHaveLength(1);
  });
});

describe('runChat card events', () => {
  const action = {
    'chat-router': clef('my_schedule', 0.97),
    'chat-answer': { choices: [{ message: { content: 'never shown' } }] },
    'chat-action': { choices: [{ message: { tool_calls: [{ function: { arguments: '{"view":"week"}' } }] } }] },
  };

  it('sends the cards after the text and before done, capped, and tells the seam the turn', async () => {
    const seen: unknown[] = [];
    const events = await collect(
      runChat({
        inference: fakeInference(action),
        messages: user("what's my week?"),
        cards: async (turn) => {
          seen.push(turn);
          return [card(1), { card: 'schedule', v: 1, who: ADDRESS }, card(2), card(3), card(4), card(5)];
        },
      }),
    );
    expect(seen).toEqual([{ route: 'action', action: 'my_schedule' }]);
    const types = events.map((e) => e.type);
    expect(types.slice(-5)).toEqual(['card', 'card', 'card', 'card', 'done']);
    expect(types.lastIndexOf('text')).toBeLessThan(types.indexOf('card'));
    expect(events.filter((e) => e.type === 'card').map((e) => (e as { doc: unknown }).doc)).toEqual([card(1), card(2), card(3), card(4)]);
  });

  it('sends no card without the seam, and drops the cards, never the turn, when the seam fails', async () => {
    const plain = await collect(runChat({ inference: fakeInference(action), messages: user("what's my week?") }));
    expect(plain.some((e) => e.type === 'card')).toBe(false);
    const logs: Record<string, unknown>[] = [];
    const failed = await collect(
      runChat({
        inference: fakeInference(action),
        messages: user("what's my week?"),
        log: (f) => logs.push(f),
        cards: async () => {
          throw new Error('tool failed');
        },
      }),
    );
    expect(failed.some((e) => e.type === 'card')).toBe(false);
    expect(failed[failed.length - 1]).toEqual({ type: 'done' });
    expect(logs.some((l) => l.event === 'chat_cards_failed')).toBe(true);
  });
});
