// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The tool layer's door for the connector (workspace build plan B3 and E1;
 * decision 0106 rule 18): a named `WorkerEntrypoint` the connector Worker
 * (`cofferdam-web/apps/mcp`) binds to over a service binding, so the tools are
 * reached by RPC and never from the internet. The binding the connector will
 * declare, once the founder deploys both:
 *
 *   "services": [{ "binding": "PLANE_TOOLS", "service": "cofferdam-api", "entrypoint": "ToolsEntrypoint" }]
 *
 * Each method takes the caller's grant claim, which the plane resolves itself
 * (`grants.ts` `resolveGrant`): today the anonymous claim only, so a signed-in
 * tool answers `grant_unverified` until sign-in (build plan E2) exists. The
 * connector never hands the plane a grant to trust.
 */

import { WorkerEntrypoint } from 'cloudflare:workers';

import type { Env } from '../env.js';
import { resolveGrant } from './grants.js';
import { callTool, defaultToolDeps, listTools } from './registry.js';
import type { CallOrigin, ToolDescriptor, ToolResult } from './types.js';

export interface CallOptions {
  via?: CallOrigin;
  confirmed?: boolean;
}

function refused(error: 'grant_unverified' | 'bad_request'): ToolResult {
  const text = error === 'grant_unverified' ? 'Signing in through the connector is not open yet.' : 'The request could not be read.';
  return { status: 'error', content: [{ type: 'text', text }], isError: true, error, card: null };
}

export class ToolsEntrypoint extends WorkerEntrypoint<Env> {
  /** The tools the claim's grant may call; an unresolved claim sees none. */
  listTools(claim: unknown): ToolDescriptor[] {
    const resolved = resolveGrant(claim);
    if (!resolved.ok) return [];
    return listTools({ grant: resolved.grant }, Date.now());
  }

  /** One tool call (`registry.ts` `callTool`). */
  async callTool(claim: unknown, name: unknown, args: unknown, options: CallOptions = {}): Promise<ToolResult> {
    const resolved = resolveGrant(claim);
    if (!resolved.ok) return refused(resolved.error);
    if (typeof name !== 'string') return refused('bad_request');
    const deps = defaultToolDeps((p) => this.ctx.waitUntil(p));
    const via: CallOrigin = options?.via === 'card' ? 'card' : 'agent';
    return callTool(this.env, deps, name, args, { grant: resolved.grant, via, confirmed: options?.confirmed === true });
  }
}
