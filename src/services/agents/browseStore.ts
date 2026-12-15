// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The browse bookkeeping in the agents' objects (workspace decision 0136 C2.2, C2.4, C5.1 and C5.2, proposed), as SQL
 * for the Durable Objects and `node:sqlite` in the tests. None of these tables is written while `COMPUTER_USE` is off:
 * only a browsing run (`services/browse/agentBrowse.ts`) takes a slot or opens a handle, and the migration only makes
 * empty tables.
 *
 * `AgentHubDO` (the account's, and `plane:global`):
 *  - `browse_sessions`: one row per browser open now, its run id, the agent's object name (`<root>:<id>`, so the plane's
 *    hub can tell that object to close: the kill switch), when it opened and its deadline. A row past its deadline and
 *    `BROWSE_CLOSE_GRACE_MS` no longer counts, so a crash never holds a slot;
 *  - `browse_days`: the account's browse steps and browser seconds per day (`BROWSE_DAY_ZONE`), for the daily caps.
 *
 * `AgentDO`: `browse_handle`, the one browser its run has open: the run id and the deadline, for the close alarm.
 */

import { BROWSE_CLOSE_GRACE_MS } from '../browse/agentBrowse.js';
import type { AgentSql } from './store.js';

export function migrateBrowseHubTables(sql: AgentSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS browse_sessions (
       run_id TEXT PRIMARY KEY,
       agent TEXT NOT NULL,
       started_at INTEGER NOT NULL,
       deadline INTEGER NOT NULL
     )`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS browse_days (
       day TEXT PRIMARY KEY,
       steps INTEGER NOT NULL DEFAULT 0,
       seconds INTEGER NOT NULL DEFAULT 0
     )`,
  );
}

export function migrateBrowseAgentTables(sql: AgentSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS browse_handle (
       one INTEGER PRIMARY KEY CHECK (one = 1),
       run_id TEXT NOT NULL,
       deadline INTEGER NOT NULL
     )`,
  );
}

/** The day a time counts in for the daily caps (`plans.ts` `BROWSE_DAY_ZONE`, UTC). */
export function browseDayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The day's use, nothing before its first browser. */
export function browseDay(sql: AgentSql, day: string): { steps: number; seconds: number } {
  const r = sql.exec('SELECT steps, seconds FROM browse_days WHERE day = ?', day).toArray()[0];
  return { steps: Number(r?.steps ?? 0), seconds: Number(r?.seconds ?? 0) };
}

export interface SlotRequest {
  runId: string;
  /** The agent's object name, `<root>:<id>`. */
  agent: string;
  now: number;
  deadline: number;
  /** Browsers this hub allows at once. */
  max: number;
  /** The account's day (its hub only): the caps, and the run's own limits to clamp; null for the plane's hub. */
  daily: { stepsPerDay: number; secondsPerDay: number; steps: number; seconds: number } | null;
}

export type SlotAnswer = { ok: true; steps: number; seconds: number } | { ok: false; reason: 'busy' | 'daily_cap' };

/**
 * Check-and-insert, in the object's single thread (the caller's transaction): expired rows go first, then the count
 * against `max`, then the day. A run already holding its slot gets it again (a retry). The answer clamps the run's
 * limits to what is left of the day.
 */
export function acquireBrowseSlot(sql: AgentSql, r: SlotRequest): SlotAnswer {
  sql.exec('DELETE FROM browse_sessions WHERE deadline < ?', r.now - BROWSE_CLOSE_GRACE_MS);
  const mine = sql.exec('SELECT 1 FROM browse_sessions WHERE run_id = ?', r.runId).toArray().length > 0;
  if (!mine) {
    const n = Number(sql.exec('SELECT COUNT(*) AS n FROM browse_sessions').toArray()[0]?.n ?? 0);
    if (n >= r.max) return { ok: false, reason: 'busy' };
  }
  let steps = r.daily?.steps ?? Number.MAX_SAFE_INTEGER;
  let seconds = r.daily?.seconds ?? Number.MAX_SAFE_INTEGER;
  if (r.daily) {
    const used = browseDay(sql, browseDayOf(r.now));
    steps = Math.min(steps, r.daily.stepsPerDay - used.steps);
    seconds = Math.min(seconds, r.daily.secondsPerDay - used.seconds);
    if (steps <= 0 || seconds <= 0) return { ok: false, reason: 'daily_cap' };
  }
  sql.exec(
    'INSERT INTO browse_sessions (run_id, agent, started_at, deadline) VALUES (?, ?, ?, ?) ON CONFLICT (run_id) DO UPDATE SET deadline = excluded.deadline',
    r.runId,
    r.agent,
    r.now,
    r.deadline,
  );
  return { ok: true, steps, seconds };
}

/** Gives the slot back; on the account's hub, adds what the run used to the day it opened on. */
export function releaseBrowseSlot(sql: AgentSql, runId: string, used: { steps: number; seconds: number } | null, now: number): void {
  const row = sql.exec('SELECT started_at FROM browse_sessions WHERE run_id = ?', runId).toArray()[0];
  sql.exec('DELETE FROM browse_sessions WHERE run_id = ?', runId);
  if (!used || (used.steps <= 0 && used.seconds <= 0)) return;
  const day = browseDayOf(row ? Number(row.started_at) : now);
  sql.exec(
    `INSERT INTO browse_days (day, steps, seconds) VALUES (?, ?, ?)
     ON CONFLICT (day) DO UPDATE SET steps = steps + excluded.steps, seconds = seconds + excluded.seconds`,
    day,
    Math.max(0, Math.round(used.steps)),
    Math.max(0, Math.round(used.seconds)),
  );
  // A week of days is enough for any cap; older rows go.
  sql.exec('DELETE FROM browse_days WHERE day < ?', browseDayOf(now - 7 * 86_400_000));
}

export interface OpenBrowser {
  runId: string;
  agent: string;
  deadline: number;
}

export function listBrowseSlots(sql: AgentSql): OpenBrowser[] {
  return sql
    .exec('SELECT run_id, agent, deadline FROM browse_sessions ORDER BY started_at, run_id')
    .toArray()
    .map((r) => ({ runId: String(r.run_id), agent: String(r.agent), deadline: Number(r.deadline) }));
}

/** How often the plane's hub looks at its open browsers while any is open (the kill switch, C2.4). */
export const BROWSE_SWEEP_MS = 60_000;

/**
 * The plane's hub's alarm (C2.4): with `COMPUTER_USE` off, every agent with an open browser is told to close it and its
 * row goes; with it on, rows past their deadline and the grace go. Answers when to look again, or null when nothing is
 * open. `close` failing leaves the row for the next sweep, which Browser Run's own idle timeout backs.
 */
export async function sweepBrowseSlots(sql: AgentSql, now: number, on: boolean, close: (agent: string, runId: string) => Promise<void>): Promise<number | null> {
  for (const s of listBrowseSlots(sql)) {
    const expired = s.deadline < now - BROWSE_CLOSE_GRACE_MS;
    if (on && !expired) continue;
    try {
      await close(s.agent, s.runId);
      sql.exec('DELETE FROM browse_sessions WHERE run_id = ?', s.runId);
    } catch {
      if (expired) sql.exec('DELETE FROM browse_sessions WHERE run_id = ?', s.runId);
    }
  }
  return listBrowseSlots(sql).length > 0 ? now + BROWSE_SWEEP_MS : null;
}

// ── The agent's session handle ───────────────────────────────────────────────

export function readBrowseHandle(sql: AgentSql): { runId: string; deadline: number } | null {
  const r = sql.exec('SELECT run_id, deadline FROM browse_handle WHERE one = 1').toArray()[0];
  return r ? { runId: String(r.run_id), deadline: Number(r.deadline) } : null;
}

export function writeBrowseHandle(sql: AgentSql, runId: string, deadline: number): void {
  sql.exec(
    'INSERT INTO browse_handle (one, run_id, deadline) VALUES (1, ?, ?) ON CONFLICT (one) DO UPDATE SET run_id = excluded.run_id, deadline = excluded.deadline',
    runId,
    deadline,
  );
}

/** Clears the handle; with a run id, only that run's. */
export function clearBrowseHandle(sql: AgentSql, runId?: string): void {
  if (runId) sql.exec('DELETE FROM browse_handle WHERE run_id = ?', runId);
  else sql.exec('DELETE FROM browse_handle');
}

/** When the close alarm is due for a handle: its deadline plus the grace. */
export function handleDueAt(h: { deadline: number } | null): number | null {
  return h ? h.deadline + BROWSE_CLOSE_GRACE_MS : null;
}

/** The object's one alarm serves the routine and the close alarm: the earlier of the two, or none. */
export function alarmAt(routineAt: number | null, handleAt: number | null): number | null {
  if (routineAt == null) return handleAt;
  if (handleAt == null) return routineAt;
  return Math.min(routineAt, handleAt);
}
