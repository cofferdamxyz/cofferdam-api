// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The tool layer's `WorkerEntrypoint` (`src/tools/entrypoint.ts`): the plane
 * exports it for the connector's service binding, resolves the grant claim
 * itself, and trusts no signed-in claim until sign-in is built.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

const { ToolsEntrypoint } = await import('../src/tools/entrypoint.js');

function entrypoint(env: Record<string, unknown> = { ENVIRONMENT: 'staging', AI_GATEWAY_ID: 'cofferdam-strict' }) {
  const waited: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waited.push(p) };
  return new (ToolsEntrypoint as unknown as new (ctx: unknown, env: unknown) => InstanceType<typeof ToolsEntrypoint>)(ctx, env);
}

describe('ToolsEntrypoint', () => {
  it('is exported from the plane’s main module, where a service binding finds a named entrypoint', async () => {
    const plane = await import('../src/index.js');
    expect(plane.ToolsEntrypoint).toBe(ToolsEntrypoint);
  });

  it('lists the anonymous tools to an anonymous claim and none to a claim it cannot resolve', () => {
    const e = entrypoint();
    expect(e.listTools({ kind: 'anonymous' }).tools.map((t) => t.name)).toEqual(['draft_job', 'explain']);
    expect(e.listTools({ kind: 'token', token: 'eyJ…' }).tools).toEqual([]);
    expect(e.listTools({ kind: 'person', personId: 'p', scopes: ['read', 'draft'], companyAnchor: 'x' }).tools).toEqual([]);
  });

  it('answers grant_unverified to a token, so no signed-in tool runs on the connector’s word', async () => {
    const e = entrypoint();
    expect(await e.callTool({ kind: 'token', token: 'eyJ…' }, 'get_unlocks', {})).toMatchObject({ status: 'error', error: 'grant_unverified' });
  });

  it('calls a tool for an anonymous claim, and refuses a name that is not a string', async () => {
    const e = entrypoint();
    const r = await e.callTool({ kind: 'anonymous' }, 'explain', { topic: 'fees' });
    expect(r.status).toBe('ok');
    expect(await e.callTool({ kind: 'anonymous' }, 42, {})).toMatchObject({ error: 'bad_request' });
    expect(await e.callTool({ kind: 'anonymous' }, 'hand_off', { intent: 'send' })).toMatchObject({ error: 'not_allowed' });
  });

  it('takes a card origin only as the string "card", and confirmation only as true', async () => {
    const e = entrypoint();
    const r = await e.callTool({ kind: 'anonymous' }, 'draft_job', { description: 'fix my sink', area: { region: 'us-tx' } }, { via: 'card', confirmed: 'yes' as never });
    expect(r.status).toBe('confirmation_required');
  });
});
