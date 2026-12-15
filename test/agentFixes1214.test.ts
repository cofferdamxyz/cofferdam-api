// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The agents' fixes of 2026-12-14 (after Coffy's runs on the phones):
 *
 *  - P1: a report never prints an IANA zone id: the prompts say so (`ZONE_RULE`), the "Now" line names the zone in
 *    plain words, and the person tools' text says "Sao Paulo time" where the id was (`tools/run/plainZone.ts`).
 *  - P2: an agent made from a template and never edited follows the template as it is now, in its language; an edit
 *    stops that, and setting the template's text back starts it again (`core.ts` `followedLang`).
 *  - P3: Coffy is a general-purpose personal assistant whose run is a short brief, and no prompt refuses a general
 *    question.
 *  - P4: an awarded job's start counts as the schedule when `my_schedule` has nothing for that day
 *    (`JOBS_SCHEDULE_RULE`), held on a fake run.
 */

import 'temporal-polyfill/global';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import { buildRunCard } from '../src/services/agents/card.js';
import { AgentCore, effectiveInstruction, followedLang, type ExecuteInput } from '../src/services/agents/core.js';
import { AGENT_SYSTEM, agentSystem, JOBS_SCHEDULE_RULE, runAgent, ZONE_RULE, type AgentTools } from '../src/services/agents/run.js';
import { agentKey, seal, sealContext } from '../src/services/agents/seal.js';
import { migrateAgentTables, readAgentRow, writeAgentRow, type AgentSql } from '../src/services/agents/store.js';
import { agentTemplate, sha256Hex, TEMPLATE_IDS, TEMPLATE_LANGS, templateTextLang } from '../src/services/agents/templates.js';
import { BRIEF_RULE, SYSTEM_PROMPT } from '../src/services/chat/run.js';
import { LOOKUP_RULES, lookupSystem, nowLine } from '../src/services/chat/tools.js';
import type { InferenceOp } from '../src/services/inference/index.js';
import { plainZone, withPlainZone } from '../src/tools/run/plainZone.js';
import type { ToolDescriptor, ToolResult } from '../src/tools/types.js';

const SECRET = 'a-test-secret-that-is-long-enough-1234';
const ROOT = '0x' + 'cd'.repeat(20);
const NAME = `${ROOT}:a1`;
const IANA = /\b(?:Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)\/[A-Za-z_]+/;

/** Coffy's English and Portuguese texts as they were before 2026-12-14 (efd8f86): what existing Coffys hold. */
const OLD_COFFY_EN = "Give me a short update on three things. Money: what came in and what went out this week so far and last week, as totals per token, read together and each named with its days (this week so far, from Monday to today; last week, Monday to Sunday); if a total is not known, say so plainly. Next: what is next on my schedule today and in the coming days, with local times. Needs me: offers I have to answer, jobs where I have to choose someone or award, and anything else waiting on me. A few lines, most urgent first. If nothing changed and nothing needs me, say that in one line.";
const OLD_COFFY_PT = "Me dê um resumo curto de três coisas. Dinheiro: o que entrou e o que saiu nesta semana até agora e na semana passada, em totais por token, lidos juntos e cada um com seus dias (esta semana até agora, de segunda a hoje; a semana passada, de segunda a domingo); se um total não for conhecido, diga isso com clareza. Próximo: o que vem a seguir na minha agenda hoje e nos próximos dias, no horário local. Precisa de mim: ofertas que eu preciso responder, trabalhos em que preciso escolher alguém ou confirmar a contratação, e qualquer outra coisa esperando por mim. Poucas linhas, o mais urgente primeiro. Se nada mudou e nada precisa de mim, diga isso em uma linha.";

function sqlite(): AgentSql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

async function makeCore() {
  const sql = sqlite();
  migrateAgentTables(sql);
  const runs: ExecuteInput[] = [];
  const key = (await agentKey(SECRET))!;
  const core = new AgentCore({
    sql,
    objectName: NAME,
    key,
    now: () => Date.UTC(2026, 11, 14, 12),
    setAlarm: async () => {},
    execute: async (i) => {
      runs.push(i);
      return { ok: true, card: buildRunCard({ agentId: i.agentId, title: i.name, text: 'Ok.', status: 'done', trigger: i.trigger, at: 0 }) };
    },
    routineOff: async () => {},
    log: () => {},
  });
  return { core, sql, runs, key };
}

const base = { id: 'a1', owner: ROOT, name: 'Coffy', routine: null, stepCap: 3, push: null } as const;

// ── P1 ───────────────────────────────────────────────────────────────────────

describe('no zone id in a report (P1)', () => {
  it('says a zone in plain words', () => {
    expect(plainZone('America/Sao_Paulo')).toBe('Sao Paulo time');
    expect(plainZone('America/Argentina/Buenos_Aires')).toBe('Buenos Aires time');
    expect(plainZone('Asia/Tokyo')).toBe('Tokyo time');
    expect(plainZone('UTC')).toBe('UTC');
    expect(plainZone('Etc/UTC')).toBe('UTC');
    expect(plainZone('Etc/GMT+3')).toBe('GMT+3');
    expect(withPlainZone('Schedule from 2026-12-14 to 2026-12-20 (America/Sao_Paulo):', 'America/Sao_Paulo')).toBe(
      'Schedule from 2026-12-14 to 2026-12-20 (Sao Paulo time):',
    );
    expect(withPlainZone('Times in America/Sao_Paulo. America/Sao_Paulo', 'America/Sao_Paulo')).toBe('Times in Sao Paulo time. Sao Paulo time');
    expect(withPlainZone('Nothing (UTC).', 'UTC')).toBe('Nothing (UTC).');
  });

  it('tells the agent and the chat never to print a zone id, and names the zone in plain words', () => {
    const now = Date.UTC(2026, 11, 14, 12);
    const system = agentSystem({ zone: 'America/Sao_Paulo', locale: 'pt-BR' }, now, []);
    expect(AGENT_SYSTEM).toContain(ZONE_RULE);
    expect(ZONE_RULE).toMatch(/Never print a time zone id/);
    const nowLines = system.split('\n').filter((l) => l.startsWith('Now:'));
    expect(nowLines).toHaveLength(1);
    expect(nowLines[0]).toContain('(Sao Paulo time)');
    expect(nowLines[0]).not.toMatch(IANA);
    expect(nowLine('America/Sao_Paulo', now)).toContain('(Sao Paulo time)');
    expect(nowLine('America/Sao_Paulo', now)).not.toMatch(IANA);
    expect(lookupSystem('Base.', 'America/Sao_Paulo', now, [])).toContain(ZONE_RULE);
  });
});

// ── P2 ───────────────────────────────────────────────────────────────────────

describe('an unedited template agent follows the template (P2)', () => {
  it('knows every current text and Coffy’s earlier texts by language, and nothing else', async () => {
    for (const id of TEMPLATE_IDS) for (const lang of TEMPLATE_LANGS) expect(await templateTextLang(id, agentTemplate(id, lang).instruction)).toBe(lang);
    expect(await templateTextLang('coffy', OLD_COFFY_EN)).toBe('en');
    expect(await templateTextLang('coffy', OLD_COFFY_PT)).toBe('pt');
    expect(await templateTextLang('coffy', `${OLD_COFFY_EN} `)).toBeNull();
    expect(await templateTextLang('needs_me', OLD_COFFY_EN)).toBeNull();
  });

  it('keeps the template’s language and text hash at create, and runs and shows the current text', async () => {
    const { core, sql, runs } = await makeCore();
    const current = agentTemplate('coffy', 'pt').instruction;
    const view = await core.create({ ...base, instruction: current, template: 'coffy', place: { locale: 'pt-BR', zone: 'America/Sao_Paulo' } });
    expect(view).toMatchObject({ instruction: current, template: 'coffy' });
    expect(readAgentRow(sql)!.templateBase).toBe(`pt:${await sha256Hex(current)}`);
    await core.run('manual');
    expect(runs[0]!.instruction).toBe(current);
  });

  it('moves an existing Coffy holding the old text to the current text, in its own language', async () => {
    for (const [old, lang] of [
      [OLD_COFFY_EN, 'en'],
      [OLD_COFFY_PT, 'pt'],
    ] as const) {
      const { core, sql, runs, key } = await makeCore();
      // A row as an earlier plane wrote it: no base kept.
      await core.create({ ...base, instruction: 'x', template: 'coffy' });
      const row = readAgentRow(sql)!;
      writeAgentRow(sql, { ...row, instructionSealed: await seal(key, old, sealContext(NAME, 'instruction')), templateBase: null });
      expect(await core.get()).toMatchObject({ instruction: agentTemplate('coffy', lang).instruction });
      await core.run('manual');
      expect(runs.at(-1)!.instruction).toBe(agentTemplate('coffy', lang).instruction);
      expect(runs.at(-1)!.instruction).not.toBe(old);
      // The app sends the old text back unchanged (a name edit with the whole form): still following.
      await core.update({ name: 'My Coffy', instruction: old });
      expect(readAgentRow(sql)!.templateBase).toBe(`${lang}:${await sha256Hex(old)}`);
      expect(await core.get()).toMatchObject({ name: 'My Coffy', instruction: agentTemplate('coffy', lang).instruction });
    }
  });

  it('stops following once the person edits the instruction, and follows again when it is set back', async () => {
    const { core, sql, runs } = await makeCore();
    const current = agentTemplate('coffy', 'en').instruction;
    await core.create({ ...base, instruction: current, template: 'coffy' });
    const mine = 'Tell me only what came in this week.';
    expect(await core.update({ instruction: mine })).toMatchObject({ instruction: mine });
    expect(readAgentRow(sql)!.templateBase).toBeNull();
    await core.run('manual');
    expect(runs.at(-1)!.instruction).toBe(mine);
    // The same edited text sent again stays the person's.
    await core.update({ instruction: mine });
    expect(readAgentRow(sql)!.templateBase).toBeNull();
    // Set back to the template's text (as the view showed it): following again.
    await core.update({ instruction: current });
    expect(readAgentRow(sql)!.templateBase).toBe(`en:${await sha256Hex(current)}`);
    // An edit that only differs by a space is an edit.
    await core.update({ instruction: `${current} ` });
    expect(await core.get()).toMatchObject({ instruction: `${current} ` });
  });

  it('follows nothing without a template, or when the person changed the text at create', async () => {
    const { core, sql, runs } = await makeCore();
    await core.create({ ...base, instruction: OLD_COFFY_EN, template: null });
    expect(readAgentRow(sql)!.templateBase).toBeNull();
    await core.run('manual');
    expect(runs[0]!.instruction).toBe(OLD_COFFY_EN);
    expect(await followedLang({ template: 'coffy', templateBase: null }, 'Mine.')).toBeNull();
    expect(await followedLang({ template: 'nope', templateBase: null }, OLD_COFFY_EN)).toBeNull();
    // A base whose hash no longer matches the stored text (edited by an earlier plane) is not followed.
    expect(await effectiveInstruction({ template: 'coffy', templateBase: `en:${'0'.repeat(64)}` }, 'Mine.')).toBe('Mine.');
  });
});

// ── P3 ───────────────────────────────────────────────────────────────────────

describe('Coffy, a general-purpose personal assistant (P3)', () => {
  it('asks for a short brief and help as a general assistant, in three languages', () => {
    const en = agentTemplate('coffy', 'en').instruction;
    expect(en).toMatch(/personal assistant/);
    expect(en).toMatch(/short brief/);
    expect(en).toMatch(/this week so far and last week/);
    expect(en).toMatch(/awarded or accepted/);
    expect(en).toMatch(/general assistant/);
    expect(agentTemplate('coffy', 'pt').instruction).toMatch(/assistente pessoal.*assistente geral/);
    expect(agentTemplate('coffy', 'es').instruction).toMatch(/asistente personal.*asistente general/);
  });

  it('refuses no general question in the agents’ or the chat’s prompts', () => {
    expect(AGENT_SYSTEM).toMatch(/never refuse a question for not being about Cofferdam/);
    expect(agentSystem({}, 0, [])).toMatch(/you answer from the instruction and what you know/);
    expect(SYSTEM_PROMPT).toMatch(/never refuse a question because it is not about Cofferdam/);
    expect(BRIEF_RULE).toMatch(/a question outside the brief you still answer as a general assistant would/);
    expect(BRIEF_RULE).not.toMatch(/within the brief/);
    expect(LOOKUP_RULES).not.toMatch(/only (?:answer|help) (?:about|with) Cofferdam/i);
  });
});

// ── P4 ───────────────────────────────────────────────────────────────────────

const descriptor = (name: string, title: string): ToolDescriptor => ({
  name,
  title,
  description: 'd',
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  mark: 'read',
  budget: 'none',
  card: null,
});

const ok = (text: string): ToolResult => ({ status: 'ok', content: [{ type: 'text', text }], card: null });

describe('an awarded job is on the schedule (P4)', () => {
  it('tells a run offered my_jobs, and the chat, that an awarded job’s start counts as the schedule', () => {
    const jobs = [descriptor('my_schedule', 'Your schedule'), descriptor('my_jobs', 'Your jobs')];
    expect(agentSystem({ zone: 'UTC' }, 0, jobs)).toContain(JOBS_SCHEDULE_RULE);
    expect(agentSystem({ zone: 'UTC' }, 0, [jobs[0]!])).not.toContain(JOBS_SCHEDULE_RULE);
    expect(lookupSystem('Base.', 'UTC', 0, jobs)).toContain(JOBS_SCHEDULE_RULE);
    expect(JOBS_SCHEDULE_RULE).toMatch(/never the day as free/);
  });

  it('a fake Coffy run: my_schedule empty today, my_jobs an awarded job starting today; the model reads the rule and both', async () => {
    const all = [descriptor('my_schedule', 'Your schedule'), descriptor('my_jobs', 'Your jobs'), descriptor('my_payments', 'Your payments')];
    const calls: string[] = [];
    const tools: AgentTools = {
      list: () => all,
      markOf: (n) => (all.some((d) => d.name === n) ? 'read' : null),
      titleOf: (n) => all.find((d) => d.name === n)?.title ?? null,
      call: async (name) => {
        calls.push(name);
        if (name === 'my_schedule') return ok('Nothing on the schedule from 2026-12-14 to 2026-12-14 (Sao Paulo time).');
        if (name === 'my_jobs') return ok('- As worker: Paint the office (awarded, 120 USDC, starts Mon, Dec 14 14:00 until Mon, Dec 14 18:00)\nTimes in Sao Paulo time.');
        return ok('This week so far (2026-12-14 to 2026-12-20, Sao Paulo time): nothing received.');
      },
    };
    const seen: Record<string, unknown>[] = [];
    const answers = [
      { calls: ['my_schedule', 'my_jobs', 'my_payments'] },
      { content: 'Today at 14:00 your time: Paint the office (awarded, 120 USDC). Nothing received this week so far.' },
    ];
    let i = 0;
    const inference = {
      model: async (_op: InferenceOp) => '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
      run: async (_op: InferenceOp, input: Record<string, unknown>) => {
        seen.push(JSON.parse(JSON.stringify(input)) as Record<string, unknown>);
        const a = answers[Math.min(i++, answers.length - 1)]!;
        return {
          choices: [
            {
              message: {
                content: a.content ?? '',
                tool_calls: (a.calls ?? []).map((name, n) => ({ id: `c${n}`, type: 'function', function: { name, arguments: name === 'my_schedule' ? '{"range":"today"}' : '{}' } })),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20, neurons: 10 },
        };
      },
    };
    const out = await runAgent(
      { inference, tools, now: () => Date.UTC(2026, 11, 14, 12), log: () => {} },
      {
        agentId: 'a1',
        name: 'Coffy',
        instruction: agentTemplate('coffy', 'en').instruction,
        background: false,
        stepCap: 3,
        trigger: 'manual',
        zone: 'America/Sao_Paulo',
        locale: 'en-US',
      },
    );
    expect(calls.sort()).toEqual(['my_jobs', 'my_payments', 'my_schedule']);
    const first = seen[0]!.messages as { role: string; content: string }[];
    expect(first[0]!.content).toContain(JOBS_SCHEDULE_RULE);
    expect(first[0]!.content).toContain(ZONE_RULE);
    // The second step reads both results: the empty schedule and the awarded job starting today.
    const second = seen[1]!.messages as { role: string; content: string; name?: string }[];
    const results = second.filter((m) => m.role === 'tool');
    expect(results.find((m) => m.name === 'my_schedule')!.content).toMatch(/Nothing on the schedule/);
    expect(results.find((m) => m.name === 'my_jobs')!.content).toMatch(/awarded.*starts Mon, Dec 14 14:00/);
    for (const m of results) expect(m.content).not.toMatch(IANA);
    expect(out.card.status).toBe('done');
    expect(out.text).toMatch(/Paint the office/);
    expect(out.text).not.toMatch(/nothing on your schedule/i);
  });
});
