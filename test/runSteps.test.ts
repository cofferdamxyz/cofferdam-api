// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import { steppedBrowse, steppedRunTools, type RunStep } from '../src/services/agents/execute.js';
import type { AgentTools } from '../src/services/agents/run.js';
import { stepHost, steppedTools } from '../src/services/chat/run.js';

const tools: AgentTools = {
  list: () => [],
  markOf: () => 'read',
  titleOf: () => null,
  call: async () => ({ status: 'ok', content: [{ type: 'text', text: 'x' }] }) as never,
};

describe('progress steps (the founder, 2026-12-15, after OpenBot)', () => {
  it('a chat turn tells each tool call before and after it, with a page’s host and nothing else', async () => {
    const sent: unknown[] = [];
    await steppedTools(tools, (ev) => sent.push(ev)).call('web_read', { url: 'https://www.TechCrunch.com/x?q=secret' });
    await steppedTools(tools, (ev) => sent.push(ev)).call('my_payments', { period: 'week' });
    expect(sent).toEqual([
      { type: 'step', id: 's1', tool: 'web_read', host: 'techcrunch.com', done: false },
      { type: 'step', id: 's1', tool: 'web_read', host: 'techcrunch.com', done: true },
      { type: 'step', id: 's1', tool: 'my_payments', done: false },
      { type: 'step', id: 's1', tool: 'my_payments', done: true },
    ]);
    expect(JSON.stringify(sent)).not.toContain('secret');
    expect(stepHost({ url: 'javascript:alert(1)' })).toBeNull();
  });

  it('a run tells its tool calls and browser actions, an action without a URL keeping the last host', async () => {
    const steps: RunStep[] = [];
    await steppedRunTools(tools, (s) => steps.push(s)).call('my_jobs', {});
    const browse = steppedBrowse({ step: async (_args: unknown) => ({ ok: true }) }, (s) => steps.push(s));
    await browse.step({ action: 'open', url: 'https://news.ycombinator.com/newest' });
    await browse.step({ action: 'click', ref: 'e12' });
    expect(steps).toEqual([
      { tool: 'my_jobs', done: false },
      { tool: 'my_jobs', done: true },
      { tool: 'browse', host: 'news.ycombinator.com', done: false },
      { tool: 'browse', host: 'news.ycombinator.com', done: true },
      { tool: 'browse', host: 'news.ycombinator.com', done: false },
      { tool: 'browse', host: 'news.ycombinator.com', done: true },
    ]);
  });
});
