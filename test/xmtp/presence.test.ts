/**
 * The typing relay (workspace decision 0121 rule 5): the app key and the room header before any room, the limits per
 * socket, frames relayed to the room's other sockets only, idle sockets closed, and nothing logged or stored.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {} }));

import { handle, PresenceDO, type Env } from '../../xmtp/presence/src/index.js';
import {
  admitFrame,
  FRAME_WINDOW_MS,
  IDLE_MS,
  isIdle,
  MAX_FRAME_BYTES,
  MAX_SOCKETS,
  newSocketState,
  roomOf,
} from '../../xmtp/presence/src/rules.js';

const ROOM = 'ab'.repeat(32);
const KEY = 'app-key-1';

function request(headers: Record<string, string>, path = '/v1/room') {
  return new Request(`https://presence.test${path}`, { headers: { upgrade: 'websocket', ...headers } });
}

function env(over: Partial<Env> = {}) {
  const reached: { name: string; request: Request }[] = [];
  const rooms = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      fetch: async (r: Request) => {
        reached.push({ name: id.name, request: r });
        return new Response('room', { status: 200 });
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { env: { ROOMS: rooms, PRESENCE_APP_KEYS: KEY, ...over } as Env, reached };
}

describe('the room gate', () => {
  it('reaches the room named by the header with the app key, and forwards neither', async () => {
    const { env: e, reached } = env();
    const res = await handle(request({ authorization: `Bearer ${KEY}`, 'x-cofferdam-room': ROOM }), e);
    expect(res.status).toBe(200);
    expect(reached).toHaveLength(1);
    expect(reached[0]!.name).toBe(ROOM);
    expect(reached[0]!.request.headers.get('authorization')).toBeNull();
    expect(reached[0]!.request.headers.get('x-cofferdam-room')).toBeNull();
  });

  it('refuses a wrong or missing key, a bad room, a query, another path and a plain request', async () => {
    const { env: e, reached } = env();
    const cases: [Request, number][] = [
      [request({ authorization: 'Bearer nope', 'x-cofferdam-room': ROOM }), 401],
      [request({ 'x-cofferdam-room': ROOM }), 401],
      [request({ authorization: `Bearer ${KEY}`, 'x-cofferdam-room': 'AB'.repeat(32) }), 400],
      [request({ authorization: `Bearer ${KEY}` }), 400],
      [request({ authorization: `Bearer ${KEY}`, 'x-cofferdam-room': ROOM }, `/v1/room?room=${ROOM}`), 404],
      [request({ authorization: `Bearer ${KEY}`, 'x-cofferdam-room': ROOM }, '/v1/other'), 404],
      [new Request('https://presence.test/v1/room', { headers: { authorization: `Bearer ${KEY}`, 'x-cofferdam-room': ROOM } }), 426],
    ];
    for (const [r, status] of cases) expect((await handle(r, e)).status).toBe(status);
    expect(reached).toHaveLength(0);
  });

  it('refuses every socket while no app key is set, and past either limit', async () => {
    const unset = env({ PRESENCE_APP_KEYS: '' });
    expect((await handle(request({ authorization: `Bearer ${KEY}`, 'x-cofferdam-room': ROOM }), unset.env)).status).toBe(503);
    const keys: string[] = [];
    const busy = env({
      PRESENCE_IP_RL: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) } as unknown as RateLimit,
    });
    const res = await handle(request({ authorization: `Bearer ${KEY}`, 'x-cofferdam-room': ROOM, 'cf-connecting-ip': '203.0.113.9' }), busy.env);
    expect(res.status).toBe(429);
    expect(keys[0]).toMatch(/^presence-ip:[0-9a-f]{32}$/);
    expect(keys[0]).not.toContain('203.0.113.9');
    const global = env({ PRESENCE_GLOBAL_RL: { limit: async () => ({ success: false }) } as unknown as RateLimit });
    expect((await handle(request({ authorization: `Bearer ${KEY}`, 'x-cofferdam-room': ROOM }), global.env)).status).toBe(429);
  });
});

describe('the limits', () => {
  it('reads a room id as 64 lowercase hex digits only', () => {
    expect(roomOf(ROOM)).toBe(ROOM);
    expect(roomOf(null)).toBeNull();
    expect(roomOf('ab')).toBeNull();
    expect(roomOf(`${ROOM}0`)).toBeNull();
  });

  it('relays two frames a second, nothing empty or over 256 bytes', () => {
    let s = newSocketState(0);
    const sent: boolean[] = [];
    for (const at of [0, 10, 20]) {
      const r = admitFrame(s, at, 40);
      sent.push(r.relay);
      s = r.next;
    }
    expect(sent).toEqual([true, true, false]);
    expect(admitFrame(s, FRAME_WINDOW_MS, 40).relay).toBe(true);
    expect(admitFrame(newSocketState(0), 0, MAX_FRAME_BYTES + 1).relay).toBe(false);
    expect(admitFrame(newSocketState(0), 0, 0).relay).toBe(false);
  });

  it('calls a socket idle after ten minutes with no frame and no ping', () => {
    const s = newSocketState(0);
    expect(isIdle(s, null, IDLE_MS - 1)).toBe(false);
    expect(isIdle(s, null, IDLE_MS)).toBe(true);
    expect(isIdle(s, IDLE_MS - 10, IDLE_MS)).toBe(false);
  });
});

/** A socket as the hibernation API hands it to the object. */
class Socket {
  attachment: unknown = null;
  sent: ArrayBuffer[] = [];
  closed: [number, string] | null = null;
  serializeAttachment(v: unknown) {
    this.attachment = structuredClone(v);
  }
  deserializeAttachment() {
    return this.attachment;
  }
  send(m: ArrayBuffer) {
    this.sent.push(m);
  }
  close(code: number, reason: string) {
    this.closed = [code, reason];
  }
}

function room(sockets: Socket[]) {
  let alarm: number | null = null;
  const storageCalls: string[] = [];
  const ctx = {
    getWebSockets: () => sockets.filter((s) => !s.closed),
    acceptWebSocket: (s: Socket) => sockets.push(s),
    setWebSocketAutoResponse: () => undefined,
    getWebSocketAutoResponseTimestamp: () => null,
    storage: {
      getAlarm: async () => (storageCalls.push('getAlarm'), alarm),
      setAlarm: async (t: number) => {
        storageCalls.push('setAlarm');
        alarm = t;
      },
    },
  };
  const object = Object.create(PresenceDO.prototype) as PresenceDO;
  Object.defineProperty(object, 'ctx', { value: ctx });
  return { object, storageCalls };
}

describe('the room', () => {
  it("relays a frame to the room's other sockets, never back to its sender", async () => {
    const [a, b, c] = [new Socket(), new Socket(), new Socket()];
    for (const s of [a, b, c]) s.serializeAttachment(newSocketState(Date.now()));
    const { object } = room([a, b, c]);
    const frame = new Uint8Array(40).buffer;
    await object.webSocketMessage(a as unknown as WebSocket, frame);
    expect(a.sent).toHaveLength(0);
    expect(b.sent).toEqual([frame]);
    expect(c.sent).toEqual([frame]);
    await object.webSocketMessage(a as unknown as WebSocket, 'text is never relayed');
    expect(b.sent).toHaveLength(1);
  });

  it('refuses a socket past the room size', async () => {
    const full = Array.from({ length: MAX_SOCKETS }, () => new Socket());
    const { object } = room(full);
    const res = await object.fetch(new Request('https://presence/room', { headers: { upgrade: 'websocket' } }));
    expect(res.status).toBe(429);
  });

  it('closes idle sockets at the sweep and stores nothing but the alarm', async () => {
    const [idle, live] = [new Socket(), new Socket()];
    idle.serializeAttachment(newSocketState(Date.now() - IDLE_MS - 1));
    live.serializeAttachment(newSocketState(Date.now()));
    const { object, storageCalls } = room([idle, live]);
    await object.alarm();
    expect(idle.closed).toEqual([1000, 'idle']);
    expect(live.closed).toBeNull();
    expect(storageCalls.every((c) => c === 'getAlarm' || c === 'setAlarm')).toBe(true);
  });
});

describe('what it keeps', () => {
  const dir = join(__dirname, '../../xmtp/presence');

  it('has no console call and no storage beyond the alarm in its source', () => {
    for (const f of readdirSync(join(dir, 'src'))) {
      const src = readFileSync(join(dir, 'src', f), 'utf8');
      expect(src, f).not.toMatch(/console\./);
      expect(src, f).not.toMatch(/storage\.(put|get|delete|sql|list)\b/);
    }
  });

  it('runs with observability and Logpush off, and no store bound', () => {
    const config = readFileSync(join(dir, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    const parsed = JSON.parse(config) as Record<string, unknown>;
    expect(parsed.observability).toEqual({ enabled: false });
    expect(parsed.logpush).toBe(false);
    for (const k of ['kv_namespaces', 'd1_databases', 'r2_buckets', 'analytics_engine_datasets', 'queues']) expect(parsed[k], k).toBeUndefined();
  });
});
