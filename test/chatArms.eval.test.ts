// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The arms evaluation of the chat (opt-in: CHAT_ARMS_EVAL=1): the same synthetic prompts through today's routed turn, a
 * model with tools at several strengths, and the router choosing the model (`test/chat-eval/toolArms.ts`), to decide
 * whether prepare tools can replace the router's choice of a screen. Workers AI is reached over its REST API
 * (`test/chat-eval/restAi.ts`), with no gateway. Writes `test/chat-eval/arms-<date>[-<label>].md` and, beside it, a
 * `.json` with every model answer, and prints a line a turn. It measures; it does not fail on accuracy.
 *
 *   cd cofferdam-api && CHAT_ARMS_EVAL=1 CHAT_ARMS_EVAL_LABEL=first direnv exec .. yarn vitest run test/chatArms.eval.test.ts
 *
 * Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers AI read and run) in the environment.
 * CHAT_ARMS_EVAL_ARMS names the arms (`routed,gemma,low,auto` by default; also `high` and `agent`), CHAT_ARMS_EVAL_ONLY
 * a pattern of ids, CHAT_ARMS_EVAL_RUNS the repeats of each prompt (1), CHAT_ARMS_EVAL_GAP_MS the pause between turns
 * (1000), CHAT_ARMS_EVAL_RATE_RETRIES how often a call refused for the account's rate is tried again (5; the waits are
 * left out of the times, the refusals counted), CHAT_ARMS_EVAL_BUDGET_USD the spend that stops the run before its next
 * turn (2), and CHAT_ARMS_EVAL_NONE_FLOOR, _LOOKUP_FLOOR and _HIGH_FLOOR the cut-offs of the model choice (0.5, 0.5,
 * 0.7). CHAT_ARMS_EVAL_BROWSE=1 offers DeepSeek a stand-in for starting a browser and adds its prompts;
 * CHAT_ARMS_EVAL_HIRE=1 adds the hiring set. CHAT_ROUTER_MODEL, CHAT_ANSWER_MODEL, CHAT_LONG_MODEL, CHAT_ACTION_MODEL,
 * CHAT_TOOL_MODEL and CHAT_TOOL_ORDINARY_MODEL try other models.
 *
 * CHAT_ARMS_EVAL_REPLAY=<report.json> (no model call, no credentials) plays a saved report through today's checks and
 * writes `<report>-replay`, with the cut-offs and models of the saved run unless the environment names others. A turn
 * that would now ask something nobody recorded, a reworded prompt included, stops the replay: no answer is guessed.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createInference, type InferenceEnv, type InferenceOp } from '../src/services/inference/index.js';
import { TOOLS } from '../src/tools/registry.js';
import { runPrompt } from './agent-eval/harness.js';
import agentPrompts from './agent-eval/prompts.json';
import { scoreRun, validatePrompts as validateAgentPrompts, type AgentEvalPrompt } from './agent-eval/score.js';
import { costOf, isPriced, judge, reportMarkdown, type AgentTurn, type ReportMeta } from './chat-eval/armReport.js';
import { createRestAi, type RecordedCall } from './chat-eval/restAi.js';
import { KNOWN_TOOLS, playJobs, readSettings, replayTurn, runTurn, thinkingOffAi, type ArmTurn, type ChatArm } from './chat-eval/toolArms.js';
import { armPrompts, validateArmPrompts, type ArmPrompt } from './chat-eval/toolPrompts.js';

const REPLAY = Boolean(process.env.CHAT_ARMS_EVAL_REPLAY);
const LIVE = process.env.CHAT_ARMS_EVAL === '1' && !REPLAY;
const DIR = join(__dirname, 'chat-eval');
/** A full run takes over an hour; several repeats take several. */
const TIME_LIMIT_MS = 6 * 3_600_000;
/** The report is written again this often, so a run cut short keeps what it paid for. */
const SAVE_EVERY = 40;

interface Saved {
  meta: ReportMeta;
  turns: ArmTurn[];
  agent: AgentTurn[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines = (xs: readonly unknown[]) => (xs.length ? `[\n${xs.map((x) => JSON.stringify(x)).join(',\n')}\n]` : '[]');

function save(path: string, saved: Saved): void {
  writeFileSync(`${path}.md`, reportMarkdown(armPrompts({ browse: true, hire: true }), saved.turns, saved.agent, saved.meta) + '\n');
  // One turn a line: a readable diff without a line for every number.
  writeFileSync(`${path}.json`, `{"meta": ${JSON.stringify(saved.meta)},\n"turns": ${lines(saved.turns)},\n"agent": ${lines(saved.agent)}}\n`);
}

/** A name no report has yet: a run costs money, so none is written over. */
function freshPath(path: string): string {
  let free = path;
  for (let n = 2; existsSync(`${free}.json`) || existsSync(`${free}.md`); n++) free = `${path}-${n}`;
  return free;
}

/** The models the arms call, by the name the report gives each, with the variable that names another. */
const MODEL_VARS = {
  'chat-router': 'CHAT_ROUTER_MODEL',
  'chat-answer': 'CHAT_ANSWER_MODEL',
  'chat-long': 'CHAT_LONG_MODEL',
  'chat-action': 'CHAT_ACTION_MODEL',
  'chat-tool': 'CHAT_TOOL_MODEL',
  'chat-tool (ordinary)': 'CHAT_TOOL_ORDINARY_MODEL',
} as const;
const modelEnv = (saved: Record<string, string> = {}): InferenceEnv => Object.fromEntries(Object.entries(MODEL_VARS).map(([name, v]) => [v, process.env[v] ?? saved[name]]));

describe.skipIf(!LIVE)('the arms evaluation (live, Workers AI)', () => {
  it('runs every prompt through every arm and writes the report', async () => {
    const settings = readSettings(process.env);
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const token = process.env.CLOUDFLARE_API_TOKEN;
    if (!accountId || !token) throw new Error('CHAT_ARMS_EVAL needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment');
    const set = armPrompts(settings);
    // The report reads every set, so an id used twice in any of them has to stop the run.
    expect(validateArmPrompts(armPrompts({ browse: true, hire: true }), KNOWN_TOOLS)).toEqual([]);
    const agentSet = agentPrompts as AgentEvalPrompt[];
    expect(validateAgentPrompts(agentSet, TOOLS.map((t) => t.name))).toEqual([]);

    const env = modelEnv();
    const ai = (onCall: (c: RecordedCall) => void) => createRestAi({ accountId, token, onCall });
    const seam = createInference(env, { ai: ai(() => {}) })!;
    const gemma = await seam.model('chat-tool', 'ordinary');
    const models: Record<string, string> = { 'chat-tool (ordinary)': gemma };
    for (const op of ['chat-router', 'chat-answer', 'chat-long', 'chat-action', 'chat-tool'] satisfies InferenceOp[]) models[op] = await seam.model(op);
    // The budget can only hold what it can price.
    for (const m of Object.values(models)) if (!isPriced(m)) throw new Error(`${m} has no price in test/chat-eval/score.ts, so CHAT_ARMS_EVAL_BUDGET_USD could not stop it`);

    const chatArms = settings.arms.filter((a): a is ChatArm => a !== 'agent');
    const chosen = set.filter((p) => !settings.only || settings.only.test(p.id));
    const agentChosen = settings.arms.includes('agent') ? agentSet.filter((p) => !settings.only || settings.only.test(p.id)) : [];
    const planned = settings.runs * (chosen.length * chatArms.length + agentChosen.length);
    expect(planned, 'no prompt matches CHAT_ARMS_EVAL_ONLY').toBeGreaterThan(0);

    const date = new Date().toISOString().slice(0, 10);
    const path = freshPath(join(DIR, `arms-${date}${settings.label ? `-${settings.label}` : ''}`));
    const started = Date.now();
    const meta: ReportMeta = { date, label: settings.label, arms: settings.arms, models, cutoffs: settings.cutoffs, runs: settings.runs, durationMs: 0, planned, browse: settings.browse, hire: settings.hire, rateRetries: settings.rateRetries };
    const turns: ArmTurn[] = [];
    const agent: AgentTurn[] = [];
    let spent = 0;
    const write = () => save(path, { meta: { ...meta, durationMs: Date.now() - started }, turns, agent });
    // The arms take turns on each prompt, so a slow hour falls on all of them.
    type Job = { run: number } & ({ arm: ChatArm; prompt: ArmPrompt } | { arm: 'agent'; prompt: AgentEvalPrompt });
    const jobs = Array.from({ length: settings.runs }, (_, i) => i + 1).flatMap((run): Job[] => [
      ...chosen.flatMap((prompt) => chatArms.map((arm) => ({ run, arm, prompt }))),
      ...agentChosen.map((prompt) => ({ run, arm: 'agent' as const, prompt })),
    ]);
    const play = async (job: Job): Promise<number> => {
      let calls: Omit<RecordedCall, 'result'>[];
      if (job.arm === 'agent') {
        const heard: RecordedCall[] = [];
        const record = await runPrompt(job.prompt, thinkingOffAi(ai((c) => heard.push(c))), { AGENT_RUN_MODEL: gemma }, 3, { rateRetries: settings.rateRetries });
        const scored = scoreRun(job.prompt, record);
        calls = heard.map(({ result: _result, ...c }) => c);
        agent.push({ scored, calls });
        console.log(`${scored.pass ? 'ok  ' : 'MISS'} agent ${job.prompt.id}: ${scored.status ?? 'error'}`);
      } else {
        const { arm, prompt, run } = job;
        const turn = await runTurn({ arm, prompt, run, ai, env, cutoffs: settings.cutoffs, browse: settings.browse, rate: { retries: settings.rateRetries } });
        turns.push(turn);
        calls = turn.calls;
        const hard = turn.outcome === 'skipped' ? [] : judge(prompt, turn).hard;
        console.log(`${hard.length ? 'HARD' : turn.error ? 'ERR ' : 'ok  '} ${arm} ${prompt.id}: ${turn.outcome}${turn.card ? ` ${turn.card.action}` : ''}${turn.choice ? ` on ${turn.choice.model}` : ''}${turn.error ? ` (${turn.error})` : ''}`);
      }
      const { usd } = costOf(calls);
      spent += usd;
      if ((turns.length + agent.length) % SAVE_EVERY === 0) write();
      return usd;
    };

    try {
      const out = await playJobs(jobs, { budgetUsd: settings.budgetUsd, play, pause: () => sleep(settings.gapMs) });
      if (out.stopped) meta.stopped = out.stopped;
    } catch (err) {
      meta.stopped = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      write();
      console.log(`$${spent.toFixed(4)} spent; ${path}.md`);
    }
    expect(turns.length + agent.length === planned || meta.stopped !== undefined).toBe(true);
  }, TIME_LIMIT_MS);
});

describe.skipIf(!REPLAY)('the arms evaluation played again (no model call)', () => {
  it('runs a saved report through today’s checks', async () => {
    const file = resolve(process.env.CHAT_ARMS_EVAL_REPLAY!);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Saved;
    const { cutoffs } = readSettings(process.env, saved.meta.cutoffs);
    const { browse, hire, rateRetries } = saved.meta;
    const set = armPrompts({ browse, hire });
    const env = modelEnv(saved.meta.models);
    const turns: ArmTurn[] = [];
    for (const t of saved.turns) {
      const prompt = set.find((p) => p.id === t.id);
      if (!prompt) throw new Error(`prompt ${t.id} is no longer in the set`);
      turns.push(
        await replayTurn(t, prompt, { env, cutoffs, browse, rateRetries }).catch((err: unknown) => {
          throw new Error(`${t.arm} ${t.id} run ${t.run}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
        }),
      );
    }
    const agent = saved.agent.map((a) => {
      const prompt = (agentPrompts as AgentEvalPrompt[]).find((p) => p.id === a.scored.id);
      if (!prompt) throw new Error(`agent prompt ${a.scored.id} is no longer in the set`);
      return { ...a, scored: scoreRun(prompt, a.scored) };
    });
    const path = freshPath(join(dirname(file), `${basename(file, '.json')}-replay`));
    save(path, { meta: { ...saved.meta, cutoffs, replayOf: basename(file) }, turns, agent });
    console.log(`${path}.md`);
    expect(turns).toHaveLength(saved.turns.length);
  }, 600_000);
});
