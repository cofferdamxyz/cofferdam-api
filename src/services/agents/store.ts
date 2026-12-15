// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The agents' SQL (workspace decision 0133 rules 6 (a) and 7), for the two Durable Object classes, as the plane's
 * other objects keep it: the classes import `cloudflare:workers` and hold no SQL; the tests run this on `node:sqlite`.
 *
 * `AgentHubDO`, one per account root (and one named `plane:global`): the agent list (ids, when made, whether its
 * routine is on, the template it came from; never a name or an instruction) against the plan's caps, the run
 * reservations, whether the person deleted Coffy (decision 0135: the app makes Coffy only while `hubCoffy` says
 * `absent`), and Free's routine trial (`routine_trial`: when it started and the routine runs it counted; `plans.ts`).
 * `template` came after `v13-agents` was deployed, so `migrateHubTables` adds it to a table made before it; an agent
 * made before it reads as made from no template. `routine_trial` came after it too and is made by the same migration.
 *
 * `AgentDO`, one per agent, named `<root>:<id>`: the agent's one row (its name, instruction and place, the person's
 * locale and time zone, sealed; its routine, the next run, the failures in a row, the step cap, the phone's sealed push
 * address, the template id it came from and `template_base`, the language and hash of the template text its
 * instruction follows, plain: fixed ids and the hash of a fixed text, never the person's) and its last `RESULTS_KEPT`
 * results, each card sealed, and its x402 ledger and limits (`x402/ledger.ts`). `place_sealed`, `template` and `template_base` came after `v13-agents` was deployed, so
 * `migrateAgentTables` adds them to a table made before them.
 */

import { migrateX402AgentTables } from '../x402/ledger.js';
import { RESERVATION_TTL_MS } from './meter.js';
import { ROUTINE_TRIAL_MS, ROUTINE_TRIAL_RUNS } from './plans.js';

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
       routine_on INTEGER NOT NULL DEFAULT 0,
       template TEXT
     )`,
  );
  const cols = sql.exec('PRAGMA table_info(agents)').toArray().map((r) => String(r.name));
  if (!cols.includes('template')) sql.exec('ALTER TABLE agents ADD COLUMN template TEXT');
  // One row per mark the hub keeps; today only `coffy_dismissed` (the person deleted Coffy).
  sql.exec(
    `CREATE TABLE IF NOT EXISTS marks (
       key TEXT PRIMARY KEY,
       at INTEGER NOT NULL
     )`,
  );
  // Free's routine trial (plans.ts `ROUTINE_TRIAL_RUNS`, `ROUTINE_TRIAL_MS`): one row, made by the first start.
  sql.exec(
    `CREATE TABLE IF NOT EXISTS routine_trial (
       one INTEGER PRIMARY KEY CHECK (one = 1),
       started_at INTEGER NOT NULL,
       runs INTEGER NOT NULL DEFAULT 0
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
  /** The template id the agent was made from, or null (made from scratch, or before templates were kept). */
  template: string | null;
}

/** The template that makes Coffy (`templates.ts`). */
export const COFFY_TEMPLATE = 'coffy';
const COFFY_DISMISSED = 'coffy_dismissed';

/** Whether an agent made from template `coffy` exists, was made and deleted by the person, or never was. */
export type CoffyState = 'present' | 'dismissed' | 'absent';

export function listHubAgents(sql: AgentSql): HubAgent[] {
  return sql
    .exec('SELECT id, created_at, routine_on, template FROM agents ORDER BY created_at, id')
    .toArray()
    .map((r) => ({
      id: String(r.id),
      createdAt: Number(r.created_at),
      routineOn: Number(r.routine_on) === 1,
      template: r.template == null ? null : String(r.template),
    }));
}

/** What `addHubAgent` answers: added, the hub is full, or (template `coffy`) the Coffy the hub already holds. */
export type HubAddResult = 'ok' | 'agent_limit' | { existing: string };

/**
 * Adds an agent unless the hub already holds `max`. One Coffy per hub: adding from template `coffy` while one is present
 * adds nothing and answers its id, in the hub's single thread, so two phones racing to make Coffy make one.
 */
export function addHubAgent(sql: AgentSql, id: string, now: number, max: number, template: string | null = null): HubAddResult {
  if (template === COFFY_TEMPLATE) {
    const present = sql.exec('SELECT id FROM agents WHERE template = ? ORDER BY created_at, id LIMIT 1', COFFY_TEMPLATE).toArray()[0];
    if (present) return { existing: String(present.id) };
  }
  const n = Number(sql.exec('SELECT COUNT(*) AS n FROM agents').toArray()[0]?.n ?? 0);
  if (n >= max) return 'agent_limit';
  sql.exec('INSERT INTO agents (id, created_at, routine_on, template) VALUES (?, ?, 0, ?)', id, now, template);
  return 'ok';
}

/** `present` wins over a dismissal: a Coffy made again from the templates is Coffy. */
export function hubCoffy(sql: AgentSql): CoffyState {
  if (sql.exec('SELECT 1 FROM agents WHERE template = ? LIMIT 1', COFFY_TEMPLATE).toArray().length > 0) return 'present';
  if (sql.exec('SELECT 1 FROM marks WHERE key = ?', COFFY_DISMISSED).toArray().length > 0) return 'dismissed';
  return 'absent';
}

/** Forget this account: the hub keeps no dismissal, so a fresh start gets Coffy again. */
export function clearHubCoffy(sql: AgentSql): void {
  sql.exec('DELETE FROM marks WHERE key = ?', COFFY_DISMISSED);
}

export function hasHubAgent(sql: AgentSql, id: string): boolean {
  return sql.exec('SELECT 1 FROM agents WHERE id = ?', id).toArray().length > 0;
}

/**
 * Removes an agent. `dismiss` is the person's delete (`DELETE /v1/agents/:id`): removing an agent made from template
 * `coffy` then records the dismissal. A create rolled back, or Forget, removes without one.
 */
export function removeHubAgent(sql: AgentSql, id: string, dismiss = false, now = Date.now()): boolean {
  const r = sql.exec('SELECT template FROM agents WHERE id = ?', id).toArray()[0];
  if (!r) return false;
  sql.exec('DELETE FROM agents WHERE id = ?', id);
  if (dismiss && r.template === COFFY_TEMPLATE) {
    sql.exec('INSERT INTO marks (key, at) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET at = excluded.at', COFFY_DISMISSED, now);
  }
  return true;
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

/** Free's routine trial as the hub keeps it: when it started (null before) and the routine runs it has counted. */
export interface RoutineTrial {
  startedAt: number | null;
  runs: number;
}

/** What `GET /v1/agents` shows of the trial: the runs left, when it ends (null before it starts), and whether it is over. */
export interface RoutineTrialView {
  runsLeft: number;
  endsAt: number | null;
  over: boolean;
}

export function readTrial(sql: AgentSql): RoutineTrial {
  const r = sql.exec('SELECT started_at, runs FROM routine_trial WHERE one = 1').toArray()[0];
  return r ? { startedAt: Number(r.started_at), runs: Number(r.runs) } : { startedAt: null, runs: 0 };
}

const trialOver = (t: RoutineTrial, now: number) => t.startedAt != null && (t.runs >= ROUTINE_TRIAL_RUNS || now >= t.startedAt + ROUTINE_TRIAL_MS);

export function trialView(t: RoutineTrial, now: number): RoutineTrialView {
  return {
    runsLeft: Math.max(0, ROUTINE_TRIAL_RUNS - t.runs),
    endsAt: t.startedAt == null ? null : t.startedAt + ROUTINE_TRIAL_MS,
    over: trialOver(t, now),
  };
}

/** Enabling a routine on Free: starts the trial the first time; `over` once its runs or its days are used up. */
export function trialStart(sql: AgentSql, now: number): 'ok' | 'over' {
  sql.exec('INSERT INTO routine_trial (one, started_at, runs) VALUES (1, ?, 0) ON CONFLICT (one) DO NOTHING', now);
  return trialOver(readTrial(sql), now) ? 'over' : 'ok';
}

/**
 * A routine run on Free takes one of the trial's runs, in the hub's single thread so two agents' alarms cannot both take
 * the last; a routine enabled before the trial existed starts it here. `over` takes nothing.
 */
export function trialTake(sql: AgentSql, now: number): 'ok' | 'over' {
  if (trialStart(sql, now) === 'over') return 'over';
  sql.exec('UPDATE routine_trial SET runs = runs + 1 WHERE one = 1');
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
       place_sealed TEXT,
       template TEXT,
       template_base TEXT
     )`,
  );
  const cols = sql.exec('PRAGMA table_info(agent)').toArray().map((r) => String(r.name));
  if (!cols.includes('place_sealed')) sql.exec('ALTER TABLE agent ADD COLUMN place_sealed TEXT');
  if (!cols.includes('template')) sql.exec('ALTER TABLE agent ADD COLUMN template TEXT');
  if (!cols.includes('template_base')) sql.exec('ALTER TABLE agent ADD COLUMN template_base TEXT');
  // The per-bot computer-use opt-in (workspace decision 0136 C3.1 and C2.6, proposed): off until the person turns it on.
  if (!cols.includes('browse_on')) sql.exec('ALTER TABLE agent ADD COLUMN browse_on INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('browse_routines')) sql.exec('ALTER TABLE agent ADD COLUMN browse_routines INTEGER NOT NULL DEFAULT 0');
  sql.exec(
    `CREATE TABLE IF NOT EXISTS results (
       seq INTEGER PRIMARY KEY AUTOINCREMENT,
       at INTEGER NOT NULL,
       trigger TEXT NOT NULL,
       status TEXT NOT NULL,
       sealed TEXT NOT NULL
     )`,
  );
  // A task the person asked of the bot in the chat (the founder, 2026-12-15), waiting for the object's alarm to run it:
  // at most one, sealed, taken (deleted) when its run starts.
  sql.exec(
    `CREATE TABLE IF NOT EXISTS chat_task (
       one INTEGER PRIMARY KEY CHECK (one = 1),
       sealed TEXT NOT NULL,
       at INTEGER NOT NULL
     )`,
  );
  // The bot's x402 ledger and limits (workspace decision 0136 rule 3, C6.6): empty until a payment ask, which needs
  // `X402_PAYMENTS` "on" (`x402/ledger.ts`).
  migrateX402AgentTables(sql);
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
  /** The template id the agent was made from, plain (a fixed id, never the person's); null without one. */
  template?: string | null;
  /**
   * `<lang>:<sha256 hex>` of the template text the instruction was when it was set from the template (or set back to
   * it), plain: the hash of a fixed text, never the person's; null when the person wrote or edited the instruction, or
   * for an agent made before it was kept (`core.ts` `followedLang`).
   */
  templateBase?: string | null;
  /**
   * The retired per-bot opt-in (decision 0136 C3.1), kept in the row and never read for a run since the founder's
   * ruling of 2026-12-15 (every run may browse; `core.ts`). Nothing writes it any more.
   */
  browseOn?: boolean;
  /** The retired routines opt-in (C2.6); as `browseOn`. */
  browseRoutines?: boolean;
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
    template: strOrNull(r.template),
    templateBase: strOrNull(r.template_base),
    browseOn: Number(r.browse_on ?? 0) === 1,
    browseRoutines: Number(r.browse_routines ?? 0) === 1,
  };
}

export function writeAgentRow(sql: AgentSql, row: AgentRow): void {
  sql.exec(
    `INSERT INTO agent (one, id, owner, name_sealed, instruction_sealed, routine, next_run_at, failures, step_cap, push, running_since, created_at, updated_at, last_run_at, place_sealed, template, template_base, browse_on, browse_routines)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (one) DO UPDATE SET
       id = excluded.id, owner = excluded.owner, name_sealed = excluded.name_sealed,
       instruction_sealed = excluded.instruction_sealed, routine = excluded.routine, next_run_at = excluded.next_run_at,
       failures = excluded.failures, step_cap = excluded.step_cap, push = excluded.push,
       running_since = excluded.running_since, created_at = excluded.created_at, updated_at = excluded.updated_at,
       last_run_at = excluded.last_run_at, place_sealed = excluded.place_sealed, template = excluded.template,
       template_base = excluded.template_base, browse_on = excluded.browse_on, browse_routines = excluded.browse_routines`,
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
    row.template ?? null,
    row.templateBase ?? null,
    row.browseOn ? 1 : 0,
    row.browseRoutines ? 1 : 0,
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
  sql.exec('DELETE FROM chat_task');
}

// ── A chat's task ────────────────────────────────────────────────────────────

/** The waiting chat task: its sealed text and when it was accepted (the run's claim on the agent), or null. */
export function readChatTask(sql: AgentSql): { sealed: string; at: number } | null {
  const r = sql.exec('SELECT sealed, at FROM chat_task WHERE one = 1').toArray()[0];
  return r ? { sealed: String(r.sealed), at: Number(r.at) } : null;
}

export function writeChatTask(sql: AgentSql, sealed: string, at: number): void {
  sql.exec('INSERT INTO chat_task (one, sealed, at) VALUES (1, ?, ?) ON CONFLICT (one) DO UPDATE SET sealed = excluded.sealed, at = excluded.at', sealed, at);
}

export function clearChatTask(sql: AgentSql): void {
  sql.exec('DELETE FROM chat_task');
}
