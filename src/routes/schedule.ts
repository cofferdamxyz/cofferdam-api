// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * /v1/assignments — the worker's schedule and the hirer's offer (workspace docs/product/assignments.md §2, §3, §8;
 * decision 0133). Every route is a POST whose body names `account`, behind the Work gate without models
 * (`routes/workGate.ts`: the global brake, the body, the per-IP ceiling, a fast `csa1:` session pinned to the account
 * with an active High, then the account's bucket), on keys of its own (`schedule:`), so no other Work traffic uses up
 * a worker's schedule.
 *
 * Worker:
 *   POST /v1/assignments/list            { account, from, to }                → { ok, now, assignments: AssignmentView[] }
 *   POST /v1/assignments/self            { account, assignment, busy? }       → { ok, id, warnings }
 *   POST /v1/assignments/accept          { account, id }                      → { ok, id, state }   | 409 schedule_clash
 *   POST /v1/assignments/decline         { account, id }                      → { ok, id, state }
 *   POST /v1/assignments/change          { account, id, change }              → { ok, seq, head, pending }
 *   POST /v1/assignments/change/answer   { account, id, seq, accept }         → { ok, seq, head }
 * Issuer (a hirer, the Work job flow first):
 *   POST /v1/assignments/offer           { account, escrow, assignment }      → { ok, id }
 *
 * `from` and `to` are UTC milliseconds, at most `MAX_WINDOW_MS` apart. An `assignment` is the schedule rules of §2.1
 * (`pattern`, `zone`, `start`, `end` or `endEstimate`, `estimateMarginDays`, `preparationDays`, `restHours`,
 * `exclusive`, `timing`, `mode`, `place`) and `detail`, the sealed detail as base64, which the plane stores with its
 * SHA-256 and never opens. A `change` is one plan of §2.5 (`moveStart`, `moveEnd`, `cancelBlock`, `addBlock`, `leave`,
 * `absence`, `extendTerm`, `shortenTerm`).
 *
 * The plane derives the worker's schedule key on every request: the Work pseudonym of the account's root
 * (`services/work/pseudonym.ts`), then HMAC under `ASSIGNMENT_KEY` (`services/schedule/store.ts` `scheduleKeyOf`), so a
 * caller can neither choose a key nor reach another worker's schedule, and no key, pseudonym or account is answered or
 * logged. The issuer route offers to the worker the hirer's job chose (the job request of `escrow` on the session's
 * chain, read under the hirer's own tag, in its `chosen` window): the plane reads that offer's pseudonym and derives
 * the worker's key itself; the hirer learns nothing of the worker's schedule (§3.3), and an offer holds no time. An
 * offer is idempotent per job: while the hirer's Assignment for that job is live, a repeat answers its id; the worker's
 * object keeps the job only as an HMAC under `ASSIGNMENT_KEY` (`offerRefOf`).
 *
 * Refusals: `503 assignment_key_unprovisioned` without `ASSIGNMENT_KEY` (32+ characters), `pseudonym_key_unprovisioned`
 * without `WORK_PSEUDONYM_KEY`, `schedule_unprovisioned` while `WORKER_SCHEDULE_DO` is unbound, `work_db_unprovisioned`
 * for the offer without `WORK_DB`; `401 attestation_required` for a write that development admitted without a session;
 * `400 bad_request`, `400 bad_schedule`; `404 not_found` (also another worker's id, which this object never holds);
 * `404 job_not_chosen`; `409 schedule_clash` (with the worker's own Assignments it hits), `not_offered`, `not_pending`,
 * `own_entry`, `assignment_limit`, `log_limit`.
 */

import { Hono } from 'hono';

import type { Env } from '../env.js';
import { accountRootOf } from '../services/accountSuccession.js';
import type { DutyPattern, ScheduleInput, Weekday } from '../services/schedule/expand.js';
import {
  assignmentKey,
  checkSchedule,
  detailHashOf,
  MAX_DETAIL_CHARS,
  MAX_WINDOW_MS,
  newAssignmentId,
  offerRefOf,
  scheduleKeyOf,
  type AssignmentDraft,
  type PlanEffect,
  type ScheduleResult,
  type WorkerSchedule,
} from '../services/schedule/store.js';
import { hirerTag, jobIdOf } from '../services/work/jobRequests.js';
import { pseudonymKey, workPseudonym } from '../services/work/pseudonym.js';
import { createWorkGate, defaultWorkRouteDeps, workLog, type GateKeys, type WorkContext, type WorkRouteDeps } from './workGate.js';

export const SCHEDULE_KEYS: GateKeys = { global: 'schedule:global', account: 'schedule:', ip: 'schedule-ip:' };

export interface ScheduleRouteDeps extends WorkRouteDeps {
  /** The worker's schedule object, or null while unbound (default: `WORKER_SCHEDULE_DO`). */
  schedule?(env: Env, scheduleKey: string): WorkerSchedule | null;
  /** The chosen worker's pseudonym of the hirer's job, or null (default: D1 `WORK_DB`); throws `Unprovisioned` without it. */
  chosenWorker?(env: Env, hirerTag: string, jobId: string): Promise<string | null>;
  newId?(): string;
}

class Unprovisioned extends Error {}

export function envSchedule(env: Env, scheduleKey: string): WorkerSchedule | null {
  const ns = env.WORKER_SCHEDULE_DO;
  if (!ns) return null;
  return ns.get(ns.idFromName(scheduleKey)) as unknown as WorkerSchedule;
}

/** The pseudonym of the offer the hirer's job chose, read under the hirer's own tag. */
export async function d1ChosenWorker(env: Env, tag: string, jobId: string): Promise<string | null> {
  if (!env.WORK_DB) throw new Unprovisioned('WORK_DB');
  const row = await env.WORK_DB.prepare(
    `SELECT o.pseudonym AS pseudonym FROM job_offers o JOIN job_requests r ON r.job_id = o.job_id
      WHERE o.job_id = ?1 AND r.hirer_tag = ?2 AND r.state = 'chosen' AND o.state = 'chosen' LIMIT 1`,
  )
    .bind(jobId, tag)
    .first<{ pseudonym: string }>();
  return row?.pseudonym ?? null;
}

// ── Strict readers ────────────────────────────────────────────────────────────────────────────────────────────────

type Refusal = { error: 'bad_request' | 'bad_schedule'; message: string };
const refuse = (message: string, error: Refusal['error'] = 'bad_request'): Refusal => ({ error, message });
const isRefusal = (v: unknown): v is Refusal => !!v && typeof v === 'object' && 'error' in v && 'message' in v && !('pattern' in v);

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const SHORT = /^[0-9T:-]{5,16}$/;
const isShort = (v: unknown): v is string => typeof v === 'string' && SHORT.test(v);
const intIn = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], what: string): Refusal | null {
  const extra = Object.keys(o).find((k) => !allowed.includes(k));
  return extra ? refuse(`${what} has no field ${extra}`) : null;
}

function readPattern(v: unknown): DutyPattern | Refusal {
  if (!isObject(v)) return refuse('pattern must be an object');
  switch (v.kind) {
    case 'block':
    case 'term':
      return onlyKeys(v, ['kind'], 'pattern') ?? { kind: v.kind };
    case 'cycle': {
      const bad = onlyKeys(v, ['kind', 'onDays', 'offDays', 'cycleAnchor'], 'pattern');
      if (bad) return bad;
      if (!intIn(v.onDays, 1, 366) || !intIn(v.offDays, 0, 366) || !isShort(v.cycleAnchor)) return refuse('a cycle needs onDays 1–366, offDays 0–366 and cycleAnchor');
      return { kind: 'cycle', onDays: v.onDays, offDays: v.offDays, cycleAnchor: v.cycleAnchor };
    }
    case 'weekly': {
      const bad = onlyKeys(v, ['kind', 'shifts', 'fortnightPhase'], 'pattern');
      if (bad) return bad;
      if (!Array.isArray(v.shifts) || v.shifts.length < 1 || v.shifts.length > 21) return refuse('a weekly pattern needs 1 to 21 shifts');
      const shifts: { weekday: Weekday; start: string; end: string }[] = [];
      for (const s of v.shifts as unknown[]) {
        if (!isObject(s) || onlyKeys(s, ['weekday', 'start', 'end'], 'shift') || !intIn(s.weekday, 1, 7) || !isShort(s.start) || !isShort(s.end)) {
          return refuse('a shift is { weekday 1–7, start HH:MM, end HH:MM }');
        }
        shifts.push({ weekday: s.weekday as Weekday, start: s.start, end: s.end });
      }
      if (v.fortnightPhase !== undefined && !isShort(v.fortnightPhase)) return refuse('fortnightPhase must be a local date');
      return v.fortnightPhase === undefined ? { kind: 'weekly', shifts } : { kind: 'weekly', shifts, fortnightPhase: v.fortnightPhase as string };
    }
    default:
      return refuse('pattern.kind must be block, cycle, weekly or term');
  }
}

const ASSIGNMENT_FIELDS = [
  'pattern',
  'zone',
  'start',
  'end',
  'endEstimate',
  'estimateMarginDays',
  'preparationDays',
  'restHours',
  'exclusive',
  'timing',
  'mode',
  'place',
  'detail',
] as const;

/** An Assignment from the body: only §2.1's schedule fields, each of its shape, and a schedule that expands. */
export function readAssignment(v: unknown): AssignmentDraft | Refusal {
  if (!isObject(v)) return refuse('assignment must be an object');
  const bad = onlyKeys(v, ASSIGNMENT_FIELDS, 'assignment');
  if (bad) return bad;
  const pattern = readPattern(v.pattern);
  if (isRefusal(pattern)) return pattern;
  if (typeof v.zone !== 'string' || v.zone.length < 1 || v.zone.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(v.zone)) return refuse('zone must be an IANA time zone');
  if (!isShort(v.start)) return refuse('start must be a local date-time');
  const schedule: ScheduleInput = { pattern, zone: v.zone, start: v.start };
  if (v.end !== undefined) {
    if (!isShort(v.end)) return refuse('end must be a local date-time');
    schedule.end = v.end;
  }
  if (v.endEstimate !== undefined) {
    if (!isShort(v.endEstimate)) return refuse('endEstimate must be a local date-time');
    schedule.endEstimate = v.endEstimate;
  }
  if (v.estimateMarginDays !== undefined) {
    if (!intIn(v.estimateMarginDays, 0, 60)) return refuse('estimateMarginDays must be 0–60');
    schedule.estimateMarginDays = v.estimateMarginDays;
  }
  if (v.preparationDays !== undefined) {
    if (!intIn(v.preparationDays, 0, 14)) return refuse('preparationDays must be 0–14');
    schedule.preparationDays = v.preparationDays;
  }
  if (v.restHours !== undefined) {
    if (!intIn(v.restHours, 0, 168)) return refuse('restHours must be 0–168');
    schedule.restHours = v.restHours;
  }
  if (v.timing !== undefined) {
    if (v.timing !== 'exact' && v.timing !== 'flexible') return refuse('timing must be exact or flexible');
    schedule.timing = v.timing;
  }
  const mode = v.mode === undefined ? 'contractor' : v.mode;
  if (mode !== 'contractor' && mode !== 'employment') return refuse('mode must be contractor or employment');
  if (v.exclusive !== undefined) {
    if (typeof v.exclusive !== 'boolean') return refuse('exclusive must be a boolean');
    // §2.1 and §2.8: the whole term is committed in employment mode only.
    if (v.exclusive && mode !== 'employment') return refuse('exclusive is for employment mode only');
    schedule.exclusive = v.exclusive;
  }
  if (pattern.kind === 'term' && mode !== 'employment') return refuse('a term is for employment mode only');
  if (v.place !== 'remote' && v.place !== 'onsite') return refuse('place must be remote or onsite');
  const draft: AssignmentDraft = { schedule, mode, place: v.place };
  if (v.detail !== undefined) {
    if (typeof v.detail !== 'string' || v.detail.length > MAX_DETAIL_CHARS || !detailHashOf(v.detail)) {
      return refuse(`detail must be base64 of at most ${MAX_DETAIL_CHARS} characters`);
    }
    draft.detail = v.detail;
  }
  const unexpandable = checkSchedule(schedule);
  if (unexpandable) return refuse(unexpandable, 'bad_schedule');
  return draft;
}

const BLOCK_KEY = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|add:\d{1,6})$/;

/** One plan change (§2.5) from the body. */
export function readChange(v: unknown): PlanEffect | Refusal {
  if (!isObject(v)) return refuse('change must be an object');
  const target = (): string | Refusal => (typeof v.target === 'string' && BLOCK_KEY.test(v.target) ? v.target : refuse('target must be a block key'));
  switch (v.kind) {
    case 'moveStart':
    case 'moveEnd': {
      const bad = onlyKeys(v, ['kind', 'target', 'to', 'carryForward'], 'change');
      const t = target();
      if (bad) return bad;
      if (isRefusal(t)) return t;
      if (!isShort(v.to)) return refuse('to must be a local date-time');
      if (v.carryForward !== undefined && typeof v.carryForward !== 'boolean') return refuse('carryForward must be a boolean');
      return v.carryForward === undefined ? { kind: v.kind, target: t, to: v.to } : { kind: v.kind, target: t, to: v.to, carryForward: v.carryForward };
    }
    case 'cancelBlock': {
      const bad = onlyKeys(v, ['kind', 'target'], 'change');
      const t = target();
      if (bad) return bad;
      return isRefusal(t) ? t : { kind: 'cancelBlock', target: t };
    }
    case 'addBlock': {
      const bad = onlyKeys(v, ['kind', 'start', 'end'], 'change');
      if (bad) return bad;
      if (!isShort(v.start) || !isShort(v.end)) return refuse('start and end must be local date-times');
      return { kind: 'addBlock', start: v.start, end: v.end };
    }
    case 'leave':
    case 'absence': {
      const bad = onlyKeys(v, ['kind', 'target', 'from', 'to', 'paid'], 'change');
      const t = target();
      if (bad) return bad;
      if (isRefusal(t)) return t;
      const out: PlanEffect = { kind: v.kind, target: t };
      if (v.from !== undefined) {
        if (!isShort(v.from)) return refuse('from must be a local date-time');
        out.from = v.from;
      }
      if (v.to !== undefined) {
        if (!isShort(v.to)) return refuse('to must be a local date-time');
        out.to = v.to;
      }
      if (v.paid !== undefined) {
        if (typeof v.paid !== 'boolean') return refuse('paid must be a boolean');
        out.paid = v.paid;
      }
      return out;
    }
    case 'extendTerm':
    case 'shortenTerm': {
      const bad = onlyKeys(v, ['kind', 'to'], 'change');
      if (bad) return bad;
      return isShort(v.to) ? { kind: v.kind, to: v.to } : refuse('to must be a local date-time');
    }
    default:
      return refuse('change.kind is not a plan of §2.5');
  }
}

const ID = /^asg_[A-Za-z0-9_-]{22}$/;
const ESCROW = /^0x[0-9a-fA-F]{40}$/;

// ── Routes ────────────────────────────────────────────────────────────────────────────────────────────────────────

const STATUS: Record<string, 400 | 404 | 409> = {
  bad_schedule: 400,
  not_found: 404,
  not_offered: 409,
  schedule_clash: 409,
  not_pending: 409,
  own_entry: 409,
  assignment_limit: 409,
  log_limit: 409,
};

export function createScheduleRoutes(deps: ScheduleRouteDeps = defaultWorkRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();
  const gate = createWorkGate(deps, SCHEDULE_KEYS);
  const scheduleOf = (env: Env, key: string) => (deps.schedule ?? envSchedule)(env, key);
  const newId = () => (deps.newId ?? newAssignmentId)();

  /** The body reader: the route's fields, refusals as 400 before the session is checked. */
  function reader<T>(c: WorkContext, read: (b: Record<string, unknown>) => T | Refusal, allowed: readonly string[]) {
    return (b: Record<string, unknown>): T | Response => {
      const extra = Object.keys(b).find((k) => k !== 'account' && !allowed.includes(k));
      if (extra) return c.json({ ok: false, error: 'bad_request', message: `no field ${extra}` }, 400);
      const v = read(b);
      if (isRefusal(v)) return c.json({ ok: false, ...v }, 400);
      return v;
    };
  }

  /** The admission, the keys and the object: everything a route needs before it touches the schedule. */
  async function open<T>(c: WorkContext, read: (b: Record<string, unknown>) => T | Refusal, allowed: readonly string[], write: boolean) {
    const admitted = await gate.admitWithoutModels<T>(c, reader(c, read, allowed));
    if (admitted instanceof Response) return admitted;
    // Development admits a request with no session for any account the body names: never a write on its behalf.
    if (write && !admitted.verified) return c.json({ ok: false, error: 'attestation_required' }, 401);
    const aKey = assignmentKey(c.env.ASSIGNMENT_KEY);
    if (!aKey) return c.json({ ok: false, error: 'assignment_key_unprovisioned' }, 503);
    const pKey = pseudonymKey(c.env.WORK_PSEUDONYM_KEY);
    if (!pKey) return c.json({ ok: false, error: 'pseudonym_key_unprovisioned' }, 503);
    const root = await accountRootOf(c.env, admitted.account);
    const own = await scheduleKeyOf(aKey, await workPseudonym(pKey, root));
    const schedule = scheduleOf(c.env, own);
    if (!schedule) return c.json({ ok: false, error: 'schedule_unprovisioned' }, 503);
    return { ...admitted, aKey, pKey, root, own, schedule };
  }

  function answer<T extends object>(c: WorkContext, event: string, r: ScheduleResult<T>) {
    if (r.ok) {
      workLog({ event, outcome: 'ok' });
      return c.json(r);
    }
    workLog({ event, outcome: r.error, ...(r.clashes ? { clashes: r.clashes.length } : {}) });
    return c.json(r, STATUS[r.error] ?? 409);
  }

  routes.post('/list', async (c) => {
    const o = await open(
      c,
      (b) => {
        if (typeof b.from !== 'number' || typeof b.to !== 'number' || !Number.isSafeInteger(b.from) || !Number.isSafeInteger(b.to)) {
          return refuse('from and to must be UTC milliseconds');
        }
        if (b.to <= b.from || b.to - b.from > MAX_WINDOW_MS) return refuse(`the window must be under ${MAX_WINDOW_MS / 86_400_000} days`);
        return { from: b.from, to: b.to };
      },
      ['from', 'to'],
      false,
    );
    if (o instanceof Response) return o;
    const now = deps.now();
    const assignments = await o.schedule.list(o.input, now);
    workLog({ event: 'schedule_list', outcome: 'ok', assignments: assignments.length, blocks: assignments.reduce((n, a) => n + a.blocks.length, 0) });
    c.header('cache-control', 'no-store');
    return c.json({ ok: true, now, assignments });
  });

  routes.post('/self', async (c) => {
    const o = await open(
      c,
      (b) => {
        const draft = readAssignment(b.assignment);
        if (isRefusal(draft)) return draft;
        if (b.busy !== undefined && typeof b.busy !== 'boolean') return refuse('busy must be a boolean');
        return { ...draft, busy: b.busy === true };
      },
      ['assignment', 'busy'],
      true,
    );
    if (o instanceof Response) return o;
    return answer(c, 'schedule_self', await o.schedule.addSelf(o.input, newId(), deps.now()));
  });

  const byId = (b: Record<string, unknown>) => (typeof b.id === 'string' && ID.test(b.id) ? { id: b.id } : refuse('id must be an Assignment id'));

  routes.post('/accept', async (c) => {
    const o = await open(c, byId, ['id'], true);
    if (o instanceof Response) return o;
    return answer(c, 'schedule_accept', await o.schedule.accept(o.input.id, deps.now()));
  });

  routes.post('/decline', async (c) => {
    const o = await open(c, byId, ['id'], true);
    if (o instanceof Response) return o;
    return answer(c, 'schedule_decline', await o.schedule.decline(o.input.id, deps.now()));
  });

  routes.post('/change', async (c) => {
    const o = await open(
      c,
      (b) => {
        const id = byId(b);
        if (isRefusal(id)) return id;
        const change = readChange(b.change);
        return isRefusal(change) ? change : { id: id.id, change };
      },
      ['id', 'change'],
      true,
    );
    if (o instanceof Response) return o;
    return answer(c, 'schedule_change', await o.schedule.propose(o.input.id, 'worker', o.input.change, deps.now()));
  });

  routes.post('/change/answer', async (c) => {
    const o = await open(
      c,
      (b) => {
        const id = byId(b);
        if (isRefusal(id)) return id;
        if (!intIn(b.seq, 1, 1_000_000) || typeof b.accept !== 'boolean') return refuse('seq must be an entry and accept a boolean');
        return { id: id.id, seq: b.seq, accept: b.accept };
      },
      ['id', 'seq', 'accept'],
      true,
    );
    if (o instanceof Response) return o;
    return answer(c, 'schedule_answer', await o.schedule.answer(o.input.id, o.input.seq, 'worker', o.input.accept, deps.now()));
  });

  routes.post('/offer', async (c) => {
    const o = await open(
      c,
      (b) => {
        if (typeof b.escrow !== 'string' || !ESCROW.test(b.escrow)) return refuse('escrow must be the job escrow address');
        const draft = readAssignment(b.assignment);
        return isRefusal(draft) ? draft : { escrow: b.escrow, draft };
      },
      ['escrow', 'assignment'],
      true,
    );
    if (o instanceof Response) return o;
    let pseudonym: string | null;
    let jobId: string;
    try {
      jobId = jobIdOf(o.chainId, o.input.escrow);
    pseudonym = await (deps.chosenWorker ?? d1ChosenWorker)(c.env, await hirerTag(o.pKey, o.root), jobId);
    } catch (err) {
      if (err instanceof Unprovisioned) return c.json({ ok: false, error: 'work_db_unprovisioned' }, 503);
      workLog({ event: 'schedule_offer', outcome: 'store_unavailable' });
      return c.json({ ok: false, error: 'work_store_unavailable' }, 503);
    }
    if (!pseudonym) {
      workLog({ event: 'schedule_offer', outcome: 'job_not_chosen' });
      return c.json({ ok: false, error: 'job_not_chosen' }, 404);
    }
    const workerKey = await scheduleKeyOf(o.aKey, pseudonym);
    if (workerKey === o.own) return c.json({ ok: false, error: 'bad_request', message: 'a hirer offers to another worker' }, 400);
    const worker = scheduleOf(c.env, workerKey);
    if (!worker) return c.json({ ok: false, error: 'schedule_unprovisioned' }, 503);
    // One live Assignment per hirer and job: a repeat answers the open one (`store.ts` `addOffer`), keyed by an HMAC.
    const ref = await offerRefOf(o.aKey, jobId);
    return answer(c, 'schedule_offer', await worker.offer(o.input.draft, { kind: 'hirer', key: o.own, ref }, newId(), deps.now()));
  });

  return routes;
}

export const scheduleRoutes = createScheduleRoutes();
