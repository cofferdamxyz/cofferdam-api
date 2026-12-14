// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `AgentDO`: one SQLite-backed Durable Object per agent (Coworkers' BotAgent; workspace decision 0133), named
 * `<root>:<id>`, so a request can reach only the agents of the root its session resolved to. It holds the agent's
 * sealed row and last results and runs its routine on the object's alarm. The behaviour is `AgentCore` (`core.ts`);
 * the SQL is in `store.ts`; this class wires the env: the sealing key ring, the executor, the hub and the push notifier.
 * With `AGENTS_ENABLED` off it runs nothing, its alarm included, which looks again every fifteen minutes.
 */

import { DurableObject, RpcTarget } from 'cloudflare:workers';

import type { Env } from '../../env.js';
import { codeModeOn } from '../../codemode/layer.js';
import { envNotifier } from '../notify.js';
import type { RunTrigger } from './card.js';
import { AgentCore, type CreateInput, type UpdateInput } from './core.js';
import { envExecutor } from './execute.js';
import { planFor } from './plans.js';
import { agentKeyring } from './seal.js';
import { migrateAgentTables, readAgentRow } from './store.js';

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify(fields));

/** While `AGENTS_ENABLED` is off, how often a routine's alarm looks again. */
export const DISABLED_RETRY_MS = 15 * 60_000;

export class AgentDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrateAgentTables(this.ctx.storage.sql);
    });
  }

  /** The core, its identity read from the row, or given by a create, the first write. */
  private async core(identity?: { owner: string; id: string }): Promise<AgentCore> {
    const sql = this.ctx.storage.sql;
    const row = readAgentRow(sql);
    const owner = identity?.owner ?? row?.owner ?? '';
    const id = identity?.id ?? row?.id ?? '';
    const keyP = agentKeyring(this.env.AGENT_KEY);
    const notifier = envNotifier(this.env);
    return new AgentCore({
      sql,
      objectName: `${owner}:${id}`,
      key: keyP ? await keyP : null,
      now: () => Date.now(),
      setAlarm: async (at) => {
        if (at == null) await this.ctx.storage.deleteAlarm();
        else await this.ctx.storage.setAlarm(at);
      },
      // The runtime's RpcTarget for Code Mode's dispatcher, read only when the op is on (0134 rule 4).
      execute: (input) =>
        envExecutor(this.env, owner, id, (p) => this.ctx.waitUntil(p), log, codeModeOn(this.env, 'agent-run') ? RpcTarget : null)(input),
      routineOff: async () => {
        if (!this.env.AGENT_HUB_DO || !owner) return;
        await this.env.AGENT_HUB_DO.getByName(owner).setRoutine(id, false, planFor(owner).maxRoutines);
      },
      notify: notifier
        ? async (push, agentId) => {
            const outcome = await notifier(push, 'agent_result', agentId);
            // The relay says no key opens the address: forget it, as the job events do.
            if (outcome === 'gone') this.ctx.storage.sql.exec('UPDATE agent SET push = NULL WHERE one = 1');
          }
        : undefined,
      log,
    });
  }

  /** The object's name is `<root>:<id>`; a create names both, and every later call reads them from the row. */
  async create(input: CreateInput) {
    return (await this.core({ owner: input.owner, id: input.id })).create(input);
  }

  async get() {
    return (await this.core()).get();
  }

  async update(patch: UpdateInput) {
    return (await this.core()).update(patch);
  }

  async remove() {
    return (await this.core()).remove();
  }

  async results(limit?: number) {
    return (await this.core()).results(limit);
  }

  private enabled(): boolean {
    return this.env.AGENTS_ENABLED === 'true';
  }

  /** Switched off, nothing runs: the routes are a 404 then, and so is a run reaching the object directly. */
  async run(trigger: RunTrigger) {
    if (!this.enabled()) return 'not_found' as const;
    return (await this.core()).run(trigger);
  }

  override async alarm(): Promise<void> {
    const core = await this.core();
    if (!this.enabled()) return core.alarmPaused(DISABLED_RETRY_MS);
    await core.alarm();
  }
}
