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
 * connector never hands the plane a grant to trust. The connector builds its
 * tool list per request from `listTools` and adds only its cards' `_meta.ui`
 * (workspace decision 0134 rule 2, served, not copied). `runCode` is never
 * offered here or over HTTP (rule 1).
 */

import { catalogueHash, CONTRACT_VERSION, describeSurface as surfaceOf, type Surface, type ToolList } from '@cofferdam/tools';
import { WorkerEntrypoint } from 'cloudflare:workers';

import type { Env } from '../env.js';
import { call, defaultToolDeps, list, offeredSpecs } from './gateway.js';
import { resolveGrant } from './grants.js';
import { connectorSession } from './sessions.js';
import type { CallOrigin, ToolResult } from './types.js';

export interface CallOptions {
  via?: CallOrigin;
  confirmed?: boolean;
}

function refused(error: 'grant_unverified' | 'bad_request'): ToolResult {
  const text = error === 'grant_unverified' ? 'Signing in through the connector is not open yet.' : 'The request could not be read.';
  return { status: 'error', content: [{ type: 'text', text }], isError: true, error, card: null };
}

export class ToolsEntrypoint extends WorkerEntrypoint<Env> {
  /**
   * `list` (workspace decision 0134 rules 1 and 7): the tools the claim's grant may call, with the contract's version
   * and their hash; an unresolved claim sees none, under the same version.
   */
  listTools(claim: unknown): ToolList {
    const resolved = resolveGrant(claim);
    if (!resolved.ok) return { version: CONTRACT_VERSION, hash: catalogueHash([]), tools: [] };
    return list(connectorSession(resolved.grant), Date.now());
  }

  /**
   * `describeSurface` (rule 1): the exact text a model sees of the surface, filtered to the claim's grant: the
   * contract's version, the hash of the specs described, the `cofferdam.*` declarations and the prompt. An unresolved
   * claim is described with no tools.
   */
  describeSurface(claim: unknown): Surface {
    const resolved = resolveGrant(claim);
    return surfaceOf(resolved.ok ? offeredSpecs(connectorSession(resolved.grant), Date.now()) : []);
  }

  /** One tool call (`gateway.ts` `call`): a card's call when `via` is exactly "card", else the connector's own. */
  async callTool(claim: unknown, name: unknown, args: unknown, options: CallOptions = {}): Promise<ToolResult> {
    const resolved = resolveGrant(claim);
    if (!resolved.ok) return refused(resolved.error);
    if (typeof name !== 'string') return refused('bad_request');
    const deps = defaultToolDeps((p) => this.ctx.waitUntil(p));
    return call(this.env, deps, connectorSession(resolved.grant, { via: options?.via, confirmed: options?.confirmed }), name, args);
  }
}
