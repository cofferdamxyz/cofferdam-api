// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The typing relay's limits (workspace decision 0121 rule 5), pure so the tests read them as the Worker does.
 */

/** A room id: 32 bytes of HKDF output from the conversation's typing key, as lowercase hex. */
export const ROOM_HEADER = 'x-cofferdam-room';
const ROOM = /^[0-9a-f]{64}$/;

/** At most this many bytes a frame: a version byte, the state, an inbox id, a time, a nonce and the GCM tag fit. */
export const MAX_FRAME_BYTES = 256;
/** Frames a socket may send per window; more are dropped, never relayed. */
export const FRAMES_PER_WINDOW = 2;
export const FRAME_WINDOW_MS = 1_000;
/** Sockets a room holds; one more is refused. */
export const MAX_SOCKETS = 64;
/** A socket that sent no frame and no ping for this long is closed. */
export const IDLE_MS = 10 * 60_000;
/** How often the room looks for idle sockets while it holds any. */
export const SWEEP_MS = 5 * 60_000;

export function roomOf(value: string | null): string | null {
  return value && ROOM.test(value) ? value : null;
}

/** What a socket keeps across hibernation: its frame window and when it last sent one. */
export interface SocketState {
  windowStart: number;
  inWindow: number;
  lastFrame: number;
}

export function newSocketState(now: number): SocketState {
  return { windowStart: now, inWindow: 0, lastFrame: now };
}

/** Whether a frame is relayed, and the socket's next state. */
export function admitFrame(state: SocketState, now: number, bytes: number): { relay: boolean; next: SocketState } {
  const fresh = now - state.windowStart >= FRAME_WINDOW_MS;
  const windowStart = fresh ? now : state.windowStart;
  const inWindow = (fresh ? 0 : state.inWindow) + 1;
  const next = { windowStart, inWindow, lastFrame: now };
  return { relay: bytes > 0 && bytes <= MAX_FRAME_BYTES && inWindow <= FRAMES_PER_WINDOW, next };
}

/** Whether a socket is idle: no frame and no ping (the auto-response's time) within `IDLE_MS`. */
export function isIdle(state: SocketState, lastPing: number | null, now: number): boolean {
  return now - Math.max(state.lastFrame, lastPing ?? 0) >= IDLE_MS;
}
