// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * One agent's behaviour, behind `AgentDO` (workspace decision 0133 rule 6 (a)): its sealed row, its routine on the
 * object's alarm, its runs and its last results. Pure apart from the seams it is given, so the tests run it on
 * `node:sqlite` with a fake clock, alarm and executor.
 *
 *  - A run is refused while another runs (`busy`, at most `RUN_LEASE_MS`), so the alarm and Run now never overlap.
 *  - A routine's run that the alarm reaches more than ten minutes late is skipped and recorded `skipped` (`missed`);
 *    the next run is planned after now either way, never caught up.
 *  - A routine's run that meets a run already going (Run now) is recorded `skipped` (`busy`) and counts nothing.
 *  - A routine's run that fails (`failed`) or finds its tools failing (`tool_failed`) counts toward `MAX_FAILURES`;
 *    the tenth in a row turns the routine off. A run the model ends `cant_do` counts nothing and leaves the count as
 *    it was: the model chooses `cant_do`, and text a tool returned (a job's description, a counterparty's words) could
 *    talk it into that, so a refusal never switches a routine off. Such a routine still runs at most as often as its
 *    plan allows, each run metered. A meter refusal is recorded `skipped` and counts nothing: the allowance comes back
 *    at the month's turn. `done`, `needs_you` and `nothing_new` start the count afresh.
 *  - A run whose agent was deleted while it ran keeps nothing and writes nothing, so a deleted routine stays gone.
 *  - A routine run that is `done` or `needs_you` pushes `agent_result` to the phone's sealed address when it gave one;
 *    `nothing_new`, a refusal, a failure and a skip push nothing. The push carries the kind and the agent's id, never
 *    the result.
 *  - An agent made from a template whose instruction the person never edited follows the template as it is now: its run
 *    and its view read the template's current text in the language its instruction was (`followedLang`). The row
 *    keeps that language and the SHA-256 of the text it was set to (`templateBase`); an edit to any other text clears
 *    it, and setting the instruction back to the template's text (or sending the same text again) keeps it. An agent
 *    made before the base was kept follows its template when its instruction is a current or earlier template text
 *    (`templates.ts` `templateTextLang`).
 *  - On Free (`trialTake` given) a routine run first takes one run of the account's routine trial (`plans.ts`): once
 *    the trial is over the routine switches off as the failures path does, with no run and no card; a hub that cannot
 *    be asked skips the run (Free fails closed). A missed or busy skip takes none, and Run now never consults it.
 *  - A task the person asks in the chat (`startTask`, the founder, 2026-12-15) is accepted at once, sealed and run by
 *    the object's alarm (`runTask`) as a `manual` run whose instruction is one role line from the bot's name plus "The
 *    person asked in the chat:" and the task, never the bot's brief (`chatTaskInstruction`); it claims the agent from
 *    its acceptance, may browse as every run may, and is never offered the person's own reads (`ExecuteInput.chatTask`).
 *  - Every run may browse (the founder, 2026-12-15, replacing the per-bot opt-in of decision 0136 C3.1 and C2.6): the
 *    executor alone gates it (the flag, the plan's `computerUse`, the model); the row's `browse_on` and
 *    `browse_routines` columns stay, unread. Its card is recorded with the bot's results, a meter
 *    refusal's included.
 *  - The run's input carries the person's locale and IANA zone, kept with the agent as the phone sent them on create
 *    or update (sealed, like the instruction), for the system prompt's "today" and the tools' days; without a kept
 *    zone, the routine's.
 */

import { buildRunCard, type AgentRunCard, type RunStatus, type RunTrigger } from './card.js';
import type { MeterRefusal } from './meter.js';
import { alarmDecision, MAX_FAILURES, nextRun, parseCron, type Routine } from './routine.js';
import { open, seal, sealContext, type SealKey } from './seal.js';
import { agentTemplate, isTemplateId, isTemplateLang, sha256Hex, templateTextLang, type TemplateLang } from './templates.js';
import { findIdentifier } from '../../tools/identifiers.js';
import {
  addResult,
  clearAgent,
  clearChatTask,
  readChatTask,
  writeChatTask,
  listResults,
  readAgentRow,
  writeAgentRow,
  type AgentRow,
  type AgentSql,
} from './store.js';

/** How long a started run holds the agent before another may start (a run that crashed frees it after this). */
export const RUN_LEASE_MS = 10 * 60_000;

/** The most of a chat's task a run reads (the chat's own message cap). */
export const CHAT_TASK_MAX_CHARS = 4_000;
/** How a chat's task is put to the run (the founder, 2026-12-15). */
export const CHAT_TASK_LEAD = 'The person asked in the chat:';

/**
 * A chat's task's instruction (the founder, 2026-12-15, after the live test where Coffy answered its money brief beside
 * the request): one line of role from the bot's name, then the person's request alone. Never the bot's brief or its
 * routine's instruction.
 */
export function chatTaskInstruction(name: string, task: string): string {
  return `You are ${name}, running one task the person asked for in the chat; do only that task.\n\n${CHAT_TASK_LEAD} ${task}`;
}

/** What `startTask` answers: accepted (the run waits for the object's alarm), or why not. */
export type StartTaskResult = 'started' | 'identifier' | 'empty' | CoreError;

export type ExecuteResult = { ok: true; card: AgentRunCard } | { ok: false; refusal: MeterRefusal };

export interface ExecuteInput {
  agentId: string;
  name: string;
  instruction: string;
  background: boolean;
  stepCap: number;
  trigger: RunTrigger;
  /** The person's IANA zone, when known (the system prompt's "today", the tools' days); else UTC. */
  zone?: string | null;
  /** The person's locale, when known (the answer's language when the instruction leaves it open). */
  locale?: string | null;
  /** A `resume` run's paid response, redacted (decision 0136 C6.5); only with trigger `resume`. */
  resume?: { host: string; text: string };
  /**
   * A run the person started from the chat (`AgentCore.startTask`): its instruction is the request alone
   * (`chatTaskInstruction`), it may browse as every run may (the flag, the plan and the model gate, `browseAllowed`),
   * and it is never offered the person's own reads, browsing or not (`execute.ts` `chatTaskTools`).
   */
  chatTask?: true;
}

/** Routine statuses that count toward the failure streak: real failures only, never the model's own `cant_do`. */
const FAILING: readonly RunStatus[] = ['failed', 'tool_failed'];
/** Routine statuses that neither count toward the streak nor end it. */
const NEUTRAL: readonly RunStatus[] = ['cant_do'];
/** Routine statuses worth a push. */
const PUSHED: readonly RunStatus[] = ['done', 'needs_you'];

export interface AgentCoreDeps {
  sql: AgentSql;
  /** The object's name, `<root>:<id>`, bound into every sealed blob. */
  objectName: string;
  /** The sealing key, or the key ring when `AGENT_KEY` holds several (`seal.ts`). */
  key: SealKey | null;
  now(): number;
  /**
   * When this incarnation of the object began (the DO's constructor). A run lease taken before it is stale: a reset
   * (a deploy, Cloudflare's runtime update, an exceeded limit) kills every run in memory, and a dead run's lease must
   * not hold the agent busy for the rest of its ten minutes (the founder's stuck routine, 2026-12-15). Absent, every
   * lease counts until it lapses, as before.
   */
  bornAt?: number;
  setAlarm(at: number | null): Promise<void>;
  /** Meter, run and settle one run; throws when the run itself failed. */
  execute(input: ExecuteInput): Promise<ExecuteResult>;
  /** The hub's record of whether the routine is on, when the core turns it off. */
  routineOff(): Promise<void>;
  /**
   * Free's routine trial (`plans.ts` `routineTrial`): one trial run taken before a routine run, `over` once used up,
   * `unavailable` when the hub cannot be asked (the routine then skips this run: Free fails closed). Absent on a paid
   * plan, which never consults it.
   */
  trialTake?(): Promise<'ok' | 'over' | 'unavailable'>;
  notify?(push: string, agentId: string): Promise<void>;
  log(fields: Record<string, unknown>): void;
}

/** The person's locale (BCP 47) and IANA time zone, as the phone sent them; either may be unknown. */
export interface AgentPlace {
  locale: string | null;
  zone: string | null;
}

export interface AgentView {
  id: string;
  /** The template id the agent was made from (`coffy` is Coffy), or null. */
  template: string | null;
  name: string;
  instruction: string;
  locale: string | null;
  zone: string | null;
  routine: Routine | null;
  nextRunAt: string | null;
  failures: number;
  stepCap: number;
  pushOn: boolean;
  running: boolean;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
}

/**
 * The per-bot computer-use opt-in of decision 0136 C3.1 and C2.6, retired by the founder's ruling of 2026-12-15: every
 * run of a bot may browse while the flag is on and the plan has `computerUse`. `PATCH /v1/agents/:id` still accepts
 * `computerUse` (validated, then ignored) so older apps keep working; the view no longer carries it.
 */
export interface ComputerUseOptIn {
  on: boolean;
  /** Its routines browse too (read-only); only with `on`. */
  routines: boolean;
}

export interface AgentResult {
  at: string;
  trigger: string;
  status: string;
  card: AgentRunCard | null;
}

export type CoreError = 'not_found' | 'agent_key_unprovisioned' | 'unreadable' | 'busy';

export interface CreateInput {
  id: string;
  owner: string;
  name: string;
  instruction: string;
  routine: Routine | null;
  stepCap: number;
  push: string | null;
  place?: AgentPlace | null;
  /** The template id it was made from, kept plain; null or absent without one. */
  template?: string | null;
}

export interface UpdateInput {
  name?: string;
  instruction?: string;
  /** null removes the routine. */
  routine?: Routine | null;
  push?: string | null;
  stepCap?: number;
  /** null forgets both. */
  place?: AgentPlace | null;
}

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());

function routineOf(row: AgentRow): Routine | null {
  if (!row.routine) return null;
  try {
    const r = JSON.parse(row.routine) as Routine;
    return typeof r.cron === 'string' && typeof r.zone === 'string' ? { cron: r.cron, zone: r.zone, enabled: r.enabled === true } : null;
  } catch {
    return null;
  }
}

/** `<lang>:<sha256>` of `instruction` when it is a text, current or earlier, of the agent's template; else null. */
async function baseOf(template: string | null | undefined, instruction: string): Promise<string | null> {
  if (!isTemplateId(template)) return null;
  const lang = await templateTextLang(template, instruction);
  return lang ? `${lang}:${await sha256Hex(instruction)}` : null;
}

/**
 * The language in which the agent follows its template, or null when it does not (no template, or the person wrote or
 * edited the instruction): with a base, while the stored instruction is still the text the base names; without one (an
 * agent made before it was kept), while the instruction is a current or earlier text of its template.
 */
export async function followedLang(row: Pick<AgentRow, 'template' | 'templateBase'>, instruction: string): Promise<TemplateLang | null> {
  if (!isTemplateId(row.template)) return null;
  if (row.templateBase) {
    const [lang, hash] = row.templateBase.split(':');
    return isTemplateLang(lang) && hash === (await sha256Hex(instruction)) ? lang : null;
  }
  return templateTextLang(row.template, instruction);
}

/** The instruction an agent runs and shows: its template's current text when it follows it, else its own. */
export async function effectiveInstruction(row: Pick<AgentRow, 'template' | 'templateBase'>, instruction: string): Promise<string> {
  const lang = await followedLang(row, instruction);
  return lang && isTemplateId(row.template) ? agentTemplate(row.template, lang).instruction : instruction;
}

function placeOf(text: string | null): AgentPlace {
  if (!text) return { locale: null, zone: null };
  try {
    const p = JSON.parse(text) as Partial<AgentPlace>;
    return { locale: typeof p.locale === 'string' ? p.locale : null, zone: typeof p.zone === 'string' ? p.zone : null };
  } catch {
    return { locale: null, zone: null };
  }
}

export class AgentCore {
  constructor(private readonly deps: AgentCoreDeps) {}

  private ctx(field: 'name' | 'instruction' | 'place' | 'result' | 'paid' | 'task') {
    return sealContext(this.deps.objectName, field);
  }

  /** The place sealed for the row, or null when there is nothing to keep. */
  private async sealPlace(key: SealKey, place: AgentPlace | null | undefined): Promise<string | null> {
    if (!place || (place.locale == null && place.zone == null)) return null;
    return seal(key, JSON.stringify({ locale: place.locale, zone: place.zone }), this.ctx('place'));
  }

  /** The kept place; a blob that does not open reads as unknown, never as a failed agent. */
  private async openPlace(key: SealKey, row: AgentRow): Promise<AgentPlace> {
    return placeOf(row.placeSealed ? await open(key, row.placeSealed, this.ctx('place')) : null);
  }

  /** The person's IANA zone as kept (else the routine's), for x402's days and weeks (decision 0136 rule 3); null is UTC. */
  async zone(): Promise<string | null> {
    const key = this.deps.key;
    const row = readAgentRow(this.deps.sql);
    if (!key || !row) return null;
    return (await this.openPlace(key, row)).zone ?? routineOf(row)?.zone ?? null;
  }

  /** Seals a paid x402 response for the ledger (decision 0136 C6.5), bound to this agent and the field `paid`. */
  async sealPaid(text: string): Promise<string> {
    if (!this.deps.key) throw new Error('agent_key_unprovisioned');
    return seal(this.deps.key, text, this.ctx('paid'));
  }

  async openPaid(sealed: string): Promise<string | null> {
    return this.deps.key ? open(this.deps.key, sealed, this.ctx('paid')) : null;
  }

  /** The next run of an enabled routine after `after`, or null. */
  /** Whether a run holds the agent: a lease under ten minutes old, taken in this incarnation (`bornAt`). */
  leaseHeld(row: { runningSince: number | null }, now: number): boolean {
    if (row.runningSince == null || now - row.runningSince >= RUN_LEASE_MS) return false;
    return this.deps.bornAt == null || row.runningSince >= this.deps.bornAt;
  }

  /** Clears a lease no run in this incarnation holds; true when one was cleared. */
  clearStaleLease(): boolean {
    const row = readAgentRow(this.deps.sql);
    if (!row || row.runningSince == null || this.leaseHeld(row, this.deps.now())) return false;
    writeAgentRow(this.deps.sql, { ...row, runningSince: null });
    return true;
  }

  private planNext(routine: Routine | null, after: number): number | null {
    if (!routine?.enabled) return null;
    return nextRun(parseCron(routine.cron), routine.zone, after);
  }

  private async view(row: AgentRow): Promise<AgentView | CoreError> {
    const key = this.deps.key;
    if (!key) return 'agent_key_unprovisioned';
    const [name, instruction] = await Promise.all([open(key, row.nameSealed, this.ctx('name')), open(key, row.instructionSealed, this.ctx('instruction'))]);
    if (name == null || instruction == null) return 'unreadable';
    const place = await this.openPlace(key, row);
    const now = this.deps.now();
    return {
      id: row.id,
      template: row.template ?? null,
      name,
      instruction: await effectiveInstruction(row, instruction),
      locale: place.locale,
      zone: place.zone,
      routine: routineOf(row),
      nextRunAt: iso(row.nextRunAt),
      failures: row.failures,
      stepCap: row.stepCap,
      pushOn: row.push != null,
      running: this.leaseHeld(row, now),
      createdAt: iso(row.createdAt)!,
      updatedAt: iso(row.updatedAt)!,
      lastRunAt: iso(row.lastRunAt),
    };
  }

  async create(input: CreateInput): Promise<AgentView | CoreError> {
    const key = this.deps.key;
    if (!key) return 'agent_key_unprovisioned';
    const now = this.deps.now();
    const nextRunAt = this.planNext(input.routine, now);
    const row: AgentRow = {
      id: input.id,
      owner: input.owner,
      nameSealed: await seal(key, input.name, this.ctx('name')),
      instructionSealed: await seal(key, input.instruction, this.ctx('instruction')),
      routine: input.routine ? JSON.stringify(input.routine) : null,
      nextRunAt,
      failures: 0,
      stepCap: input.stepCap,
      push: input.push,
      runningSince: null,
      createdAt: now,
      updatedAt: now,
      lastRunAt: null,
      placeSealed: await this.sealPlace(key, input.place),
      template: input.template ?? null,
      templateBase: await baseOf(input.template, input.instruction),
    };
    writeAgentRow(this.deps.sql, row);
    await this.deps.setAlarm(nextRunAt);
    return this.view(row);
  }

  async get(): Promise<AgentView | CoreError> {
    const row = readAgentRow(this.deps.sql);
    return row ? this.view(row) : 'not_found';
  }

  async update(patch: UpdateInput): Promise<AgentView | CoreError> {
    const key = this.deps.key;
    if (!key) return 'agent_key_unprovisioned';
    const row = readAgentRow(this.deps.sql);
    if (!row) return 'not_found';
    const now = this.deps.now();
    const next: AgentRow = { ...row, updatedAt: now };
    if (patch.name !== undefined) next.nameSealed = await seal(key, patch.name, this.ctx('name'));
    if (patch.instruction !== undefined) {
      // The same text sent back keeps whatever the agent followed; a template text (current or earlier) follows it;
      // anything else is the person's own and follows nothing.
      const stored = await open(key, row.instructionSealed, this.ctx('instruction'));
      const kept = stored === patch.instruction && (await followedLang(row, stored)) != null;
      next.templateBase = kept ? (row.templateBase ?? (await baseOf(row.template, patch.instruction))) : await baseOf(row.template, patch.instruction);
      next.instructionSealed = await seal(key, patch.instruction, this.ctx('instruction'));
    }
    if (patch.push !== undefined) next.push = patch.push;
    if (patch.stepCap !== undefined) next.stepCap = patch.stepCap;
    if (patch.place !== undefined) next.placeSealed = await this.sealPlace(key, patch.place);
    if (patch.routine !== undefined) {
      next.routine = patch.routine ? JSON.stringify(patch.routine) : null;
      // A routine turned on again starts its count of failures afresh.
      if (patch.routine?.enabled) next.failures = 0;
      next.nextRunAt = this.planNext(patch.routine, now);
      await this.deps.setAlarm(next.nextRunAt);
    }
    writeAgentRow(this.deps.sql, next);
    return this.view(next);
  }

  async remove(): Promise<boolean> {
    const had = readAgentRow(this.deps.sql) != null;
    clearAgent(this.deps.sql);
    await this.deps.setAlarm(null);
    return had;
  }

  async results(limit?: number): Promise<AgentResult[] | CoreError> {
    const key = this.deps.key;
    if (!key) return 'agent_key_unprovisioned';
    if (!readAgentRow(this.deps.sql)) return 'not_found';
    return Promise.all(
      listResults(this.deps.sql, limit).map(async (r) => {
        const text = await open(key, r.sealed, this.ctx('result'));
        let card: AgentRunCard | null;
        try {
          card = text ? (JSON.parse(text) as AgentRunCard) : null;
        } catch {
          card = null;
        }
        return { at: iso(r.at)!, trigger: r.trigger, status: r.status, card };
      }),
    );
  }

  private async record(card: AgentRunCard): Promise<void> {
    const key = this.deps.key!;
    addResult(this.deps.sql, {
      at: Date.parse(card.at),
      trigger: card.trigger,
      status: card.status,
      sealed: await seal(key, JSON.stringify(card), this.ctx('result')),
    });
  }

  /**
   * One run. Answers the card, a meter refusal (recorded as a skipped card when a routine made it), or a core error.
   */
  async run(
    trigger: RunTrigger,
    resume?: { host: string; text: string },
    chat?: { task: string; claimedAt: number },
  ): Promise<{ ok: true; card: AgentRunCard } | { ok: false; refusal: MeterRefusal } | CoreError> {
    const key = this.deps.key;
    if (!key) return 'agent_key_unprovisioned';
    const row = readAgentRow(this.deps.sql);
    if (!row) return 'not_found';
    const now = this.deps.now();
    // A chat's task holds the agent from its acceptance (`startTask`); its own claim is not another run.
    const claimed = chat != null && row.runningSince === chat.claimedAt;
    if (this.leaseHeld(row, now) && !claimed) return 'busy';
    const background = trigger === 'routine';
    const [name, instruction] = await Promise.all([open(key, row.nameSealed, this.ctx('name')), open(key, row.instructionSealed, this.ctx('instruction'))]);
    if (name == null || instruction == null) {
      const card = buildRunCard({ agentId: row.id, title: 'Agent', text: '', status: 'failed', reason: 'unreadable', trigger, at: now });
      await this.record(card);
      if (claimed) writeAgentRow(this.deps.sql, { ...row, runningSince: null });
      return 'unreadable';
    }
    writeAgentRow(this.deps.sql, { ...row, runningSince: now });
    let card: AgentRunCard;
    let failed = false;
    let refusal: MeterRefusal | null = null;
    try {
      const place = await this.openPlace(key, row);
      const zone = place.zone ?? routineOf(row)?.zone ?? null;
      const out = await this.deps.execute({
        agentId: row.id,
        name,
        instruction: chat ? chatTaskInstruction(name, chat.task) : await effectiveInstruction(row, instruction),
        background,
        stepCap: row.stepCap,
        trigger,
        zone,
        locale: place.locale,
        ...(chat ? { chatTask: true as const } : {}),
        ...(trigger === 'resume' && resume ? { resume } : {}),
      });
      if (out.ok) {
        card = out.card;
      } else {
        refusal = out.refusal;
        const reason = refusal.error === 'fair_use_cap' || refusal.error === 'ai_budget_reached' ? refusal.error : null;
        card = buildRunCard({ agentId: row.id, title: name, text: '', status: 'skipped', reason, trigger, at: this.deps.now() });
      }
    } catch (err) {
      failed = true;
      this.deps.log({ event: 'agent_run_failed', trigger, reason: err instanceof Error ? err.name : 'error' });
      card = buildRunCard({ agentId: row.id, title: name, text: '', status: 'failed', reason: 'model_failed', trigger, at: this.deps.now() });
    }
    // Deleted while the model ran: keep nothing and write nothing, or the row (and its routine) would come back.
    const after = readAgentRow(this.deps.sql);
    if (!after) {
      this.deps.log({ event: 'agent_run_orphaned', trigger, status: card.status });
      return 'not_found';
    }
    // A refused manual run is the route's answer, not a result; a routine's is kept so the person sees why, and so is a
    // chat's task's, whose chat answered before the run.
    if (!(refusal && !background && !chat)) await this.record(card);
    const counted = background && !refusal && card.status !== 'skipped';
    const failures =
      !counted || (!failed && NEUTRAL.includes(card.status)) ? after.failures : failed || FAILING.includes(card.status) ? after.failures + 1 : 0;
    writeAgentRow(this.deps.sql, { ...after, runningSince: null, lastRunAt: refusal ? after.lastRunAt : this.deps.now(), failures });
    this.deps.log({ event: 'agent_run', trigger, status: card.status, ...(card.reason ? { reason: card.reason } : {}), cards: card.cards.length, asks: card.asks.length });
    if (background && !refusal && PUSHED.includes(card.status) && after.push && this.deps.notify) {
      try {
        await this.deps.notify(after.push, row.id);
      } catch {
        // a push never fails the run
      }
    }
    return refusal ? { ok: false, refusal } : { ok: true, card };
  }

  /**
   * A task the person asked in the chat (the founder, 2026-12-15): accepted at once and run later by the object's alarm
   * (`runTask`), so the chat's request never waits on it. Refused while a run goes or another task waits (`busy`), and
   * for a task holding an address or another long identifier (`identifier`; the phone's privacy gate passed it, and this
   * holds it on the way to a hosted model). On acceptance the task is sealed and the agent is claimed (`runningSince`),
   * so Run now and the routine meet `busy` until the task's run ends.
   */
  async startTask(task: string): Promise<StartTaskResult> {
    const key = this.deps.key;
    if (!key) return 'agent_key_unprovisioned';
    const row = readAgentRow(this.deps.sql);
    if (!row) return 'not_found';
    const now = this.deps.now();
    if (this.leaseHeld(row, now) || readChatTask(this.deps.sql)) return 'busy';
    const text = task.trim().slice(0, CHAT_TASK_MAX_CHARS);
    if (!text) return 'empty';
    if (findIdentifier(text) !== null) return 'identifier';
    writeChatTask(this.deps.sql, await seal(key, text, this.ctx('task')), now);
    writeAgentRow(this.deps.sql, { ...row, runningSince: now });
    this.deps.log({ event: 'agent_task', outcome: 'accepted' });
    return 'started';
  }

  /** Whether a chat's task waits for the alarm. */
  hasTask(): boolean {
    return readChatTask(this.deps.sql) != null;
  }

  /**
   * The waiting chat task's run, from the object's alarm: the task is taken (deleted) first, so a crash never runs it
   * twice; one whose claim lapsed (`RUN_LEASE_MS`) or another run took over is dropped. Answers what happened.
   */
  async runTask(): Promise<'ran' | 'none' | 'stale' | CoreError> {
    const pending = readChatTask(this.deps.sql);
    if (!pending) return 'none';
    clearChatTask(this.deps.sql);
    const row = readAgentRow(this.deps.sql);
    if (!row) return 'not_found';
    const now = this.deps.now();
    const free = () => {
      if (row.runningSince === pending.at) writeAgentRow(this.deps.sql, { ...row, runningSince: null });
    };
    if (row.runningSince !== pending.at || now - pending.at >= RUN_LEASE_MS) {
      free();
      this.deps.log({ event: 'agent_task', outcome: 'stale' });
      return 'stale';
    }
    const task = this.deps.key ? await open(this.deps.key, pending.sealed, this.ctx('task')) : null;
    if (task == null) {
      free();
      this.deps.log({ event: 'agent_task', outcome: 'unreadable' });
      return 'unreadable';
    }
    const out = await this.run('manual', undefined, { task, claimedAt: pending.at });
    return typeof out === 'string' ? out : 'ran';
  }

  /** Agents switched off with a task waiting: drop it and free the agent. */
  dropTask(): void {
    const pending = readChatTask(this.deps.sql);
    if (!pending) return;
    clearChatTask(this.deps.sql);
    const row = readAgentRow(this.deps.sql);
    if (row && row.runningSince === pending.at) writeAgentRow(this.deps.sql, { ...row, runningSince: null });
    this.deps.log({ event: 'agent_task', outcome: 'dropped' });
  }

  /**
   * The alarm while agents are switched off (`AGENTS_ENABLED`): run nothing, and look again after `retryMs` while the
   * routine is on, so it resumes when they are back (a run missed by then is recorded `skipped`).
   */
  async alarmPaused(retryMs: number): Promise<void> {
    const row = readAgentRow(this.deps.sql);
    if (!row || !routineOf(row)?.enabled || row.nextRunAt == null) return;
    this.deps.log({ event: 'agent_run', trigger: 'routine', status: 'skipped', reason: 'agents_disabled' });
    await this.deps.setAlarm(this.deps.now() + retryMs);
  }

  /**
   * The routine's alarm: run (or skip a missed run), then plan the next one; off after the tenth failure in a row, or
   * when Free's routine trial is over.
   */
  async alarm(): Promise<void> {
    const row = readAgentRow(this.deps.sql);
    if (!row) return;
    const routine = routineOf(row);
    if (!routine?.enabled || row.nextRunAt == null) return;
    const now = this.deps.now();
    if (row.nextRunAt > now) {
      await this.deps.setAlarm(row.nextRunAt);
      return;
    }
    const skipped = async (reason: 'missed' | 'busy') => {
      this.deps.log({ event: 'agent_run', trigger: 'routine', status: 'skipped', reason });
      if (this.deps.key) {
        const name = (await open(this.deps.key, row.nameSealed, this.ctx('name'))) ?? 'Agent';
        await this.record(buildRunCard({ agentId: row.id, title: name, text: '', status: 'skipped', reason, trigger: 'routine', at: now }));
      }
    };
    let trialOver = false;
    if (alarmDecision(row.nextRunAt, now) === 'missed') {
      await skipped('missed');
    } else if (this.leaseHeld(row, now)) {
      // Run now is going: this run is not made, and not caught up; the person sees why. Seen before the trial is asked,
      // so a busy skip takes no trial run.
      await skipped('busy');
    } else {
      const trial = this.deps.trialTake ? await this.deps.trialTake() : 'ok';
      if (trial === 'over') {
        trialOver = true;
      } else if (trial === 'unavailable') {
        // Free fails closed: no run without the trial's count. No card: its reasons are a public contract.
        this.deps.log({ event: 'agent_run', trigger: 'routine', status: 'skipped', reason: 'trial_unavailable' });
      } else if ((await this.run('routine')) === 'busy') {
        await skipped('busy');
      }
    }
    const after = readAgentRow(this.deps.sql);
    if (!after) return;
    const current = routineOf(after);
    if (current?.enabled && (trialOver || after.failures >= MAX_FAILURES)) {
      writeAgentRow(this.deps.sql, { ...after, routine: JSON.stringify({ ...current, enabled: false }), nextRunAt: null });
      await this.deps.setAlarm(null);
      this.deps.log({ event: 'agent_routine_off', reason: trialOver ? 'trial_over' : 'failures' });
      await this.deps.routineOff();
      return;
    }
    const nextRunAt = this.planNext(current, Math.max(now, this.deps.now()));
    writeAgentRow(this.deps.sql, { ...after, nextRunAt });
    await this.deps.setAlarm(nextRunAt);
  }
}

