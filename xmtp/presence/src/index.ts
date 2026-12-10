// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * cofferdam-presence: the typing relay (workspace decision 0121 rule 5).
 *
 *   GET /v1/room   a WebSocket upgrade. `Authorization: Bearer <key>` carries the
 *                  app key every binary holds (the backend's `[auth.api_keys]`
 *                  value: "a Cofferdam app", never "user X"), and
 *                  `X-Cofferdam-Room` the room id, never the URL. A per-IP and a
 *                  global limit come first.
 *
 * The room's PresenceDO relays each binary frame of 256 bytes or less to the
 * room's other sockets, at most two a second per socket, and drops anything else.
 * It never reads a frame (they are sealed under a key only the conversation's
 * members hold), and stores nothing: each socket's counters ride its hibernation
 * attachment. Pings are answered without waking the object. A socket with no
 * frame and no ping for ten minutes is closed.
 *
 * It logs nothing: no console call, Workers Logs and Logpush off.
 */

import { DurableObject } from 'cloudflare:workers';

import { admitFrame, isIdle, MAX_SOCKETS, newSocketState, ROOM_HEADER, roomOf, SWEEP_MS, type SocketState } from './rules.js';

export interface Env {
  ROOMS: DurableObjectNamespace;
  /** Secret. The app keys a socket may carry, comma-separated; unset, every socket is refused (503). */
  PRESENCE_APP_KEYS?: string;
  /** Socket opens per caller, keyed by a hash of the connecting IP (never kept). */
  PRESENCE_IP_RL?: RateLimit;
  /** Socket opens across every caller. */
  PRESENCE_GLOBAL_RL?: RateLimit;
}

const plain = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json' } });

const utf8 = new TextEncoder();
async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time over the digests, so a wrong key's length or prefix tells nothing. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

/** The app key, then the per-IP limit, then the global one. null lets the socket through. */
async function gate(request: Request, env: Env): Promise<Response | null> {
  const keys = (env.PRESENCE_APP_KEYS ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
  if (keys.length === 0) return plain(503, 'unconfigured');
  const m = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '');
  let known = false;
  for (const k of keys) if (m && (await sameSecret(m[1]!.trim(), k))) known = true;
  if (!known) return plain(401, 'app_key');
  if (env.PRESENCE_IP_RL) {
    const ip = request.headers.get('cf-connecting-ip') ?? '';
    const key = `presence-ip:${(await sha256Hex(`cofferdam-presence-ip:${ip}`)).slice(0, 32)}`;
    if (!(await env.PRESENCE_IP_RL.limit({ key })).success) return plain(429, 'busy');
  }
  if (env.PRESENCE_GLOBAL_RL && !(await env.PRESENCE_GLOBAL_RL.limit({ key: 'presence' })).success) {
    return plain(429, 'busy');
  }
  return null;
}

export async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== '/v1/room' || url.search !== '') return plain(404, 'not_found');
  if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return plain(426, 'websocket');
  }
  const room = roomOf(request.headers.get(ROOM_HEADER));
  if (!room) return plain(400, 'room');
  const refused = await gate(request, env);
  if (refused) return refused;
  // Only the upgrade reaches the room: no key, no address.
  const forward = new Request('https://presence/room', { headers: { upgrade: 'websocket' } });
  return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(forward);
}

export default { fetch: handle } satisfies ExportedHandler<Env>;

/** One room: relays frames between its sockets and keeps nothing. */
export class PresenceDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return plain(426, 'websocket');
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS) return plain(429, 'room_full');
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(newSocketState(Date.now()));
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + SWEEP_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const now = Date.now();
    const state = (ws.deserializeAttachment() as SocketState | null) ?? newSocketState(now);
    const bytes = typeof message === 'string' ? 0 : message.byteLength;
    const { relay, next } = admitFrame(state, now, bytes);
    ws.serializeAttachment(next);
    if (!relay || typeof message === 'string') return;
    for (const other of this.ctx.getWebSockets()) {
      if (other === ws) continue;
      try {
        other.send(message);
      } catch {
        // A socket closing meanwhile: the next sweep or its close event takes it.
      }
    }
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, 'closed');
    } catch {
      // Already closed.
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'error');
    } catch {
      // Already closed.
    }
  }

  /** Closes idle sockets, and looks again while any remain. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const state = (ws.deserializeAttachment() as SocketState | null) ?? newSocketState(now);
      const ping = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      if (isIdle(state, ping ? ping.getTime() : null, now)) {
        try {
          ws.close(1000, 'idle');
        } catch {
          // Already closed.
        }
      }
    }
    if (this.ctx.getWebSockets().length > 0) await this.ctx.storage.setAlarm(now + SWEEP_MS);
  }
}
