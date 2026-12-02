// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `AttachmentKeysEntrypoint`: the attachments gate's own way to the class keys (workspace decision 0093, rule 4), a
 * named `WorkerEntrypoint` reachable only over a service binding (the gate's `PLANE`), never from the internet. It
 * answers what the public `GET /v1/messages/attachments/keys` answers, without that route's per-IP ceiling and global
 * brake: those count everyone who calls the public route, so a flood of it would otherwise starve the gate of a new
 * epoch's keys and turn valid tokens away (the gate's review of 2026-12-02). The gate asks at most once a minute per
 * isolate on a miss and every ten minutes otherwise (`xmtp/attachments-gate/src/keys.ts`).
 */

import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Hono } from 'hono';

import type { Env } from '../env.js';
import { attachmentRoutes } from './attachments.js';

/** The public route's answer for the gate: the same handler, with the public limiters left out of its env. */
export async function gateKeys(routes: Hono<{ Bindings: Env }>, env: Env, ctx: ExecutionContext): Promise<unknown> {
  const inner: Env = { ...env, ATTACHMENT_IP_RL: undefined, ATTACHMENT_GLOBAL_RL: undefined };
  const res = await routes.request('https://plane.internal/keys', { headers: { accept: 'application/json' } }, inner, ctx);
  if (!res.ok) throw new Error(`keys answered ${res.status}`);
  return res.json();
}

export class AttachmentKeysEntrypoint extends WorkerEntrypoint<Env> {
  /** The live epochs' class keys, as `GET /v1/messages/attachments/keys` answers them. */
  async keys(): Promise<unknown> {
    return gateKeys(attachmentRoutes, this.env, this.ctx);
  }
}
