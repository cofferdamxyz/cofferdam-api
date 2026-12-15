// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import { decideRoute, namesSite, ROUTER_THRESHOLDS } from '../src/services/chat/router.js';
import { answerSystem, WEB_ANSWER_RULE } from '../src/services/chat/run.js';

const answers = (web: number) => ({ language: { choice: 'en' }, web: { noul: web }, action: { choice: 'none', probabilities: { none: 1 } } });

describe('the web route without a named site (the founder’s walk-through, 2026-12-15)', () => {
  it('needs the higher floor when the message names no site', () => {
    expect(decideRoute(answers(0.62), ROUTER_THRESHOLDS, undefined, { web: true, namesSite: false }).route).not.toBe('web');
    expect(decideRoute(answers(0.88), ROUTER_THRESHOLDS, undefined, { web: true, namesSite: false }).route).toBe('web');
    expect(decideRoute(answers(0.62), ROUTER_THRESHOLDS, undefined, { web: true, namesSite: true }).route).toBe('web');
  });

  it('reads a link or a bare domain as a named site, never an email', () => {
    expect(namesSite('Open https://example.com and read it')).toBe(true);
    expect(namesSite('Abra o site news.ycombinator.com')).toBe(true);
    expect(namesSite('waiting')).toBe(false);
    expect(namesSite("What's new on Hacker News right now?")).toBe(false);
    expect(namesSite('mail me at ana@example.com')).toBe(false);
  });
});

describe('the answer model while the chat can use the web', () => {
  it('is told it can browse, and only then', () => {
    expect(answerSystem(null, null, null, null, true)).toContain(WEB_ANSWER_RULE);
    expect(answerSystem()).not.toContain(WEB_ANSWER_RULE);
  });
});
