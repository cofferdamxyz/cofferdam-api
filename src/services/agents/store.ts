// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The agents' SQL (workspace decision 0133 rules 6 (a) and 7), for the two Durable Object classes, as the plane's
 * other objects keep it: the classes import `cloudflare:workers` and hold no SQL; the tests run this on `node:sqlite`.
 *
 * `AgentHubDO`, one per account root (and one named `plane:global`): the agent list (ids, when made, whether its
 * routine is on; never a name or an instruction) against the plan's caps, and the run reservations.
 *
 * `AgentDO`, one per agent, named `<root>:<id>`: the agent's one row (its name, instruction and place, the person's
 * locale and time zone, sealed; its routine, the next run, the failures in a row, the step cap, the phone's sealed push
 * address) and its last `RESULTS_KEPT` results, each card sealed. `place_sealed` came after `v13-agents` was deployed,
 * so `migrateAgentTables` adds it to a table made before it.
 */

import { RESERVATION_TTL_MS } from './meter.js';

/** The slice of `ctx.storage.sql` these use; the tests pass `node:sqlite` behind the same shape. */
export interface AgentSql {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] };
}

export const RESULTS_KEPT = 20;

// ── Hub ──────────────────────────────────────────────────────────────────────

export function migrateHubTables(sql: AgentSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS agents (
       id TEXT PRIMARY KEY,
       created_at INTEGER NOT NULL,
       routine_on INTEGER NOT NULL DEFAULT 0
     )`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS reservations (
       scope TEXT NOT NULL,
       id TEXT NOT NULL,
       micro_usd INTEGER NOT NULL,
       at INTEGER NOT NULL,
       PRIMARY KEY (scope, id)
     )`,
  );
}

export interface HubAgent {
  id: string;
  createdAt: number;
  routineOn: boolean;
}

export function listHubAgents(sql: AgentSql): HubAgent[] {
  return sql
    .exec('SELECT id, created_at, routine_on FROM agents ORDER BY created_at, id')
    .toArray()
    .map((r) => ({ id: String(r.id), createdAt: Number(r.created_at), routineOn: Number(r.routine_on) === 1 }));
}

/** Adds an agent unless the hub already holds `max`. */
export function addHubAgent(sql: AgentSql, id: string, now: number, max: number): 'ok' | 'agent_limit' {
  const n = Number(sql.exec('SELECT COUNT(*) AS n FROM agents').toArray()[0]?.n ?? 0);
  if (n >= max) return 'agent_limit';
  sql.exec('INSERT INTO agents (id, created_at, routine_on) VALUES (?, ?, 0)', id, now);
  return 'ok';
}

export function hasHubAgent(sql: AgentSql, id: string): boolean {
  return sql.exec('SELECT 1 FROM agents WHERE id = ?', id).toArray().length > 0;
}

export function removeHubAgent(sql: AgentSql, id: string): boolean {
  const had = hasHubAgent(sql, id);
  sql.exec('DELETE FROM agents WHERE id = ?', id);
  return had;
}

/** Turns an agent's routine on, unless that would pass `max` routines on; off always succeeds. */
export function setHubRoutine(sql: AgentSql, id: string, on: boolean, max: number): 'ok' | 'routine_limit' | 'not_found' {
  if (!hasHubAgent(sql, id)) return 'not_found';
  if (on) {
    const others = Number(sql.exec('SELECT COUNT(*) AS n FROM agents WHERE routine_on = 1 AND id <> ?', id).toArray()[0]?.n ?? 0);
    if (others >= max) return 'routine_limit';
  }
  sql.exec('UPDATE agents SET routine_on = ? WHERE id = ?', on ? 1 : 0, id);
  return 'ok';
}

/** Check-and-insert, in the object's single thread: false when `used` + held + `microUsd` would pass `limit`. */
export function reserve(sql: AgentSql, scope: string, id: string, microUsd: number, limit: number | null, used: number, now: number): boolean {
  sql.exec('DELETE FROM reservations WHERE at < ?', now - RESERVATION_TTL_MS);
  if (limit != null) {
    const held = Number(sql.exec('SELECT COALESCE(SUM(micro_usd), 0) AS s FROM reservations WHERE scope = ?', scope).toArray()[0]?.s ?? 0);
    if (used + held + microUsd > limit) return false;
  }
  sql.exec(
    'INSERT INTO reservations (scope, id, micro_usd, at) VALUES (?, ?, ?, ?) ON CONFLICT (scope, id) DO UPDATE SET micro_usd = excluded.micro_usd, at = excluded.at',
    scope,
    id,
    Math.max(0, Math.round(microUsd)),
    now,
  );
  return true;
}

export function release(sql: AgentSql, scope: string, id: string): void {
  sql.exec('DELETE FROM reservations WHERE scope = ? AND id = ?', scope, id);
}

export function heldMicroUsd(sql: AgentSql, scope: string): number {
  return Number(sql.exec('SELECT COALESCE(SUM(micro_usd), 0) AS s FROM reservations WHERE scope = ?', scope).toArray()[0]?.s ?? 0);
}

// ── Agent ────────────────────────────────────────────────────────────────────

export function migrateAgentTables(sql: AgentSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS agent (
       one INTEGER PRIMARY KEY CHECK (one = 1),
       id TEXT NOT NULL,
       owner TEXT NOT NULL,
       name_sealed TEXT NOT NULL,
       instruction_sealed TEXT NOT NULL,
       routine TEXT,
       next_run_at INTEGER,
       failures INTEGER NOT NULL DEFAULT 0,
       step_cap INTEGER NOT NULL,
       push TEXT,
       running_since INTEGER,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       last_run_at INTEGER,
       place_sealed TEXT
     )`,
  );
  const cols = sql.exec('PRAGMA table_info(agent)').toArray().map((r) => String(r.name));
  if (!cols.includes('place_sealed')) sql.exec('ALTER TABLE agent ADD COLUMN place_sealed TEXT');
  sql.exec(
    `CREATE TABLE IF NOT EXISTS results (
       seq INTEGER PRIMARY KEY AUTOINCREMENT,
       at INTEGER NOT NULL,
       trigger TEXT NOT NULL,
       status TEXT NOT NULL,
       sealed TEXT NOT NULL
     )`,
  );
}

export interface AgentRow {
  id: string;
  /** The account root, lower-cased. */
  owner: string;
  nameSealed: string;
  instructionSealed: string;
  /** JSON of `Routine`, or null. */
  routine: string | null;
  nextRunAt: number | null;
  failures: number;
  stepCap: number;
  push: string | null;
  /** When a run started and has not finished; a second run is refused meanwhile. */
  runningSince: number | null;
  createdAt: number;
  updatedAt: number;
  lastRunAt: number | null;
  /** JSON of `{ locale, zone }`, sealed; null when the phone never sent them. */
  placeSealed: string | null;
}

const numOrNull = (v: unknown) => (v == null ? null : Number(v));
const strOrNull = (v: unknown) => (v == null ? null : String(v));

export function readAgentRow(sql: AgentSql): AgentRow | null {
  const r = sql.exec('SELECT * FROM agent WHERE one = 1').toArray()[0];
  if (!r) return null;
  return {
    id: String(r.id),
    owner: String(r.owner),
    nameSealed: String(r.name_sealed),
    instructionSealed: String(r.instruction_sealed),
    routine: strOrNull(r.routine),
    nextRunAt: numOrNull(r.next_run_at),
    failures: Number(r.failures),
    stepCap: Number(r.step_cap),
    push: strOrNull(r.push),
    runningSince: numOrNull(r.running_since),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    lastRunAt: numOrNull(r.last_run_at),
    placeSealed: strOrNull(r.place_sealed),
  };
}

export function writeAgentRow(sql: AgentSql, row: AgentRow): void {
  sql.exec(
    `INSERT INTO agent (one, id, owner, name_sealed, instruction_sealed, routine, next_run_at, failures, step_cap, push, running_since, created_at, updated_at, last_run_at, place_sealed)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (one) DO UPDATE SET
       id = excluded.id, owner = excluded.owner, name_sealed = excluded.name_sealed,
       instruction_sealed = excluded.instruction_sealed, routine = excluded.routine, next_run_at = excluded.next_run_at,
       failures = excluded.failures, step_cap = excluded.step_cap, push = excluded.push,
       running_since = excluded.running_since, created_at = excluded.created_at, updated_at = excluded.updated_at,
       last_run_at = excluded.last_run_at, place_sealed = excluded.place_sealed`,
    row.id,
    row.owner,
    row.nameSealed,
    row.instructionSealed,
    row.routine,
    row.nextRunAt,
    row.failures,
    row.stepCap,
    row.push,
    row.runningSince,
    row.createdAt,
    row.updatedAt,
    row.lastRunAt,
    row.placeSealed ?? null,
  );
}

export interface ResultRow {
  seq: number;
  at: number;
  trigger: string;
  status: string;
  sealed: string;
}

/** Adds a result and keeps the last `RESULTS_KEPT`. */
export function addResult(sql: AgentSql, r: Omit<ResultRow, 'seq'>): void {
  sql.exec('INSERT INTO results (at, trigger, status, sealed) VALUES (?, ?, ?, ?)', r.at, r.trigger, r.status, r.sealed);
  sql.exec('DELETE FROM results WHERE seq NOT IN (SELECT seq FROM results ORDER BY seq DESC LIMIT ?)', RESULTS_KEPT);
}

/** Newest first. */
export function listResults(sql: AgentSql, limit = RESULTS_KEPT): ResultRow[] {
  return sql
    .exec('SELECT seq, at, trigger, status, sealed FROM results ORDER BY seq DESC LIMIT ?', Math.min(limit, RESULTS_KEPT))
    .toArray()
    .map((r) => ({ seq: Number(r.seq), at: Number(r.at), trigger: String(r.trigger), status: String(r.status), sealed: String(r.sealed) }));
}

export function clearAgent(sql: AgentSql): void {
  sql.exec('DELETE FROM agent');
  sql.exec('DELETE FROM results');
}
