// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The chat evaluation of decision 0037 (opt-in: CHAT_EVAL=1). Every prompt in
 * `test/chat-eval/prompts.json` runs through the real turn, `runChat` over the
 * inference seam, with Workers AI reached over its REST API
 * (`test/chat-eval/restAi.ts`), and is scored for route, action, fields,
 * language, latency and cost. Writes `test/chat-eval/report-<date>.md` and the
 * raw results beside it, and prints a summary. It measures; it does not fail
 * on accuracy.
 *
 *   cd cofferdam-api && CHAT_EVAL=1 direnv exec .. yarn vitest run test/chat.eval.test.ts
 *
 * Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers AI read and
 * run) in the environment. CHAT_ROUTER_MODEL, CHAT_ACTION_MODEL,
 * CHAT_ANSWER_MODEL and CHAT_LONG_MODEL try other models, CHAT_EARLY_ANSWER=off
 * starts answers after the router, CHAT_EVAL_ONLY=<regex> runs the matching
 * ids, CHAT_EVAL_GAP_MS spaces the turns (500 by default), CHAT_HIRE_FLOOR
 * turns the router's hiring check on as on the plane (its own measurement is
 * `test/chatRouter.eval.test.ts`).
 * CHAT_CLEF_LOCAL='{"label":"d1-2B Q4_K_M (llama.cpp)","url":"http://127.0.0.1:8090"}'
 * routes with a local decision model in Clef's place (`test/work-eval/localClef.ts`;
 * workspace decision 0068, proposed amendment); the report is then
 * `report-<date>-<label>.md`. CHAT_EVAL_PROMPTS=<file> runs another prompt set
 * of the same shape, such as the spoken prompts' transcripts that
 * `scripts/chat/voice-asr.mjs` writes, and CHAT_EVAL_LABEL names its report
 * (`report-<date>-<label>.md`).
 * `CHAT_EVAL_PROMPTS=test/chat-eval/hard-prompts.json` is the hard set for the
 * Thinking models (workspace decision 0112 rule 8). A closed model in
 * CHAT_REASONING_MODEL (`frontierAi.ts`) goes through the AI Gateway named by
 * CHAT_EVAL_GATEWAY and spends at most CHAT_EVAL_BUDGET_USD (2 by default) in
 * a run. CHAT_EVAL_MAX_TOKENS caps the Thinking model's replies, reasoning
 * included, at another figure than the turn's `REASONING_MAX_TOKENS`.
 * The tool step (workspace decision 0134 rule 5 (b)) is on as `CHAT_TOOLS=on` sets it on the plane: the router asks its
 * lookup check, and a lookup reads the agent eval's made-up person (`test/agent-eval/fixtures.ts`) through the real
 * gateway and runners, "now" being that person's Wednesday 2026-12-16 at 10:00 in the prompt language's zone.
 * CHAT_EVAL_TOOLS=off runs the chat as production's default (the lookup prompts then miss). CHAT_TOOL_MODEL and
 * CHAT_TOOL_ORDINARY_MODEL try other models for the tool step.
 * The web step (the founder, 2026-12-15) is on with the tool step, as `COMPUTER_USE` or `WEB_READ` on sets it: the
 * router asks its web check; a web turn reads nothing and its browsing run is a fake that starts nothing, so only the
 * route is measured. CHAT_EVAL_WEB=off leaves the check out (the web prompts then miss).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Env } from '../src/env.js';
import { chatToolStep, parseFloor } from '../src/routes/chat.js';
import { toolOwnerOf } from '../src/services/agents/execute.js';
import type { ToolDeps } from '../src/tools/types.js';
import { fixtureSources, LOCALES, nowIn, OWNER_ROOT, ZONES } from './agent-eval/fixtures.js';
import { parseChatRequest, runChat, type ChatEvent, type ChatTier } from '../src/services/chat/run.js';
import { createInference, type InferenceEnv } from '../src/services/inference/index.js';
import { FrontierBudget, isFrontier, withFrontier, withMaxTokens } from './chat-eval/frontierAi.js';
import prompts from './chat-eval/prompts.json';
import { createRestAi, type RecordedCall } from './chat-eval/restAi.js';
import { reportMarkdown, scoreTurn, summarize, summaryText, validatePrompts, type EvalPrompt, type TurnResult } from './chat-eval/score.js';
import { localClefModel, localClefPending, localClefSlug, parseLocalClef, withLocalClef } from './work-eval/localClef.js';

const LIVE = process.env.CHAT_EVAL === '1';
/** The action model's "today", so month expectations hold on any day. */
const TODAY = Date.parse('2026-10-20T12:00:00Z');
const ACCOUNT = '0x' + '00'.repeat(20);

const ENV_VAR = { 'chat-router': 'CHAT_ROUTER_MODEL', 'chat-action': 'CHAT_ACTION_MODEL', 'chat-answer': 'CHAT_ANSWER_MODEL', 'chat-long': 'CHAT_LONG_MODEL', 'chat-reasoning': 'CHAT_REASONING_MODEL' } as const;
const OPS = Object.keys(ENV_VAR) as (keyof typeof ENV_VAR)[];
/** The tool gateway's env in the eval: development, no limiter, no store. */
const TOOL_ENV = { ENVIRONMENT: 'development' } as unknown as Env;

/** The tool step's deps: the made-up person, no model, no store, no ledger; the gateway's lines dropped. */
function evalToolDeps(zone: string, now: number): ToolDeps {
  return {
    now: () => now,
    inference: () => null,
    stores: () => ({ registry: null, listings: null, tokenIndex: null, listingIndex: null }) as never,
    usageStore: () => null,
    ledger: () => null,
    person: () => fixtureSources(zone, 'week'),
    waitUntil: () => {},
    log: () => {},
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function events(stream: ReadableStream<Uint8Array>): Promise<ChatEvent[]> {
  const text = await new Response(stream).text();
  return text
    .split('\n\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)) as ChatEvent);
}

describe.skipIf(!LIVE)('chat evaluation (live, Workers AI)', () => {
  it('runs every prompt through the real turn and writes the report', async () => {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const token = process.env.CLOUDFLARE_API_TOKEN;
    if (!accountId || !token) throw new Error('CHAT_EVAL needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment');
    const promptsFile = process.env.CHAT_EVAL_PROMPTS;
    const promptSet = (promptsFile ? JSON.parse(readFileSync(promptsFile, 'utf8')) : prompts) as EvalPrompt[];
    expect(validatePrompts(promptSet)).toEqual([]);

    const env: InferenceEnv = {
      CHAT_ROUTER_MODEL: process.env.CHAT_ROUTER_MODEL,
      CHAT_ACTION_MODEL: process.env.CHAT_ACTION_MODEL,
      CHAT_ANSWER_MODEL: process.env.CHAT_ANSWER_MODEL,
      CHAT_LONG_MODEL: process.env.CHAT_LONG_MODEL,
      CHAT_REASONING_MODEL: process.env.CHAT_REASONING_MODEL,
      CHAT_TOOL_MODEL: process.env.CHAT_TOOL_MODEL,
      CHAT_TOOL_ORDINARY_MODEL: process.env.CHAT_TOOL_ORDINARY_MODEL,
    };
    const toolsOn = process.env.CHAT_EVAL_TOOLS !== 'off';
    const webOn = toolsOn && process.env.CHAT_EVAL_WEB !== 'off';
    const early = process.env.CHAT_EARLY_ANSWER !== 'off';
    // CHAT_EVAL_TIER=thinking runs every prompt in the Thinking tier (decision 0047); CHAT_THINKING_HIGH_FLOOR as on the plane.
    const tier: ChatTier = process.env.CHAT_EVAL_TIER === 'thinking' ? 'thinking' : 'ordinary';
    const highFloor = parseFloor(process.env.CHAT_THINKING_HIGH_FLOOR);
    const hireFloor = parseFloor(process.env.CHAT_HIRE_FLOOR);
    const gap = Number(process.env.CHAT_EVAL_GAP_MS ?? 500);
    const only = process.env.CHAT_EVAL_ONLY ? new RegExp(process.env.CHAT_EVAL_ONLY) : null;
    const localClef = parseLocalClef(process.env.CHAT_CLEF_LOCAL, 'CHAT_CLEF_LOCAL');
    // Only the Thinking model may be a closed one; the router and the everyday models stay on Workers AI.
    for (const op of OPS) if (op !== 'chat-reasoning' && env[ENV_VAR[op]] && isFrontier(env[ENV_VAR[op]]!)) throw new Error(`${ENV_VAR[op]}: only CHAT_REASONING_MODEL may be a closed model`);
    const frontier = env.CHAT_REASONING_MODEL && isFrontier(env.CHAT_REASONING_MODEL) ? { gatewayId: process.env.CHAT_EVAL_GATEWAY ?? '', budget: new FrontierBudget(Number(process.env.CHAT_EVAL_BUDGET_USD ?? 2)) } : null;
    const maxTokens = process.env.CHAT_EVAL_MAX_TOKENS ? Number(process.env.CHAT_EVAL_MAX_TOKENS) : null;
    if (maxTokens !== null && !(Number.isInteger(maxTokens) && maxTokens > 0)) throw new Error('CHAT_EVAL_MAX_TOKENS must be a whole number of tokens');
    const selected = promptSet.filter((p) => !only || only.test(p.id));

    const results: TurnResult[] = [];
    const models: Record<string, string> = {};
    const started = Date.now();
    for (const prompt of selected) {
      // One adapter per turn, so a cancelled early answer that settles late lands on its own turn.
      const calls: RecordedCall[] = [];
      const workersAi = createRestAi({ accountId, token, onCall: (c) => calls.push(c) });
      const provider = frontier ? withFrontier(workersAi, { accountId, token, onCall: (c) => calls.push(c), ...frontier }) : workersAi;
      const rest = maxTokens !== null ? withMaxTokens(provider, await createInference(env, { ai: workersAi })!.model('chat-reasoning'), maxTokens) : provider;
      const ai = localClef ? withLocalClef(rest, localClef, { onCall: (c) => calls.push(c) }) : rest;
      const inference = createInference(env, { ai })!;
      for (const op of OPS) models[op] = await inference.model(op);
      if (toolsOn) models['chat-tool'] = tier === 'thinking' ? await inference.model('chat-tool') : await inference.model('chat-tool', 'ordinary');
      // The router's calls are recorded under the local model's name, so the scorer finds them there.
      if (localClef) models['chat-router'] = localClefModel(localClef);
      const { messages } = parseChatRequest({ account: ACCOUNT, messages: [...(prompt.history ?? []), { role: 'user', text: prompt.text }] });
      const log: Record<string, unknown>[] = [];
      const zone = ZONES[prompt.language];
      const lookupNow = nowIn(zone);
      const tools = toolsOn ? chatToolStep(TOOL_ENV, evalToolDeps(zone, lookupNow), { ...toolOwnerOf(OWNER_ROOT), zone, locale: LOCALES[prompt.language] }, () => lookupNow) : undefined;
      const web = webOn ? { read: null, browse: async () => ({ ok: true as const, agentId: '0'.repeat(20) }), zone, locale: LOCALES[prompt.language] } : undefined;
      const now = prompt.expect.route === 'lookup' ? lookupNow : TODAY;
      const t0 = Date.now();
      const evs = await events(runChat({ inference, messages, profile: prompt.profile, language: prompt.profile ? prompt.language : undefined, early, tier, highFloor, hireFloor, coins: ['USDC', 'BRS'], now: () => now, log: (l) => log.push(l), tools, web }));
      const totalMs = Date.now() - t0;
      await sleep(Math.max(gap, 200));
      const result = scoreTurn(prompt, { events: evs as never, log, calls, totalMs, routerModel: models['chat-router']! });
      results.push(result);
      console.log(`${result.softOk ? 'ok  ' : 'MISS'} ${prompt.id}: ${result.route ?? 'none'}${result.action ? ` ${result.action}` : ''}${result.error ? ` (${result.error})` : ''}`);
    }

    const summary = summarize(results);
    console.log(summaryText(summary));
    if (frontier) console.log(`closed model spend, reservations of unreported calls included: $${frontier.budget.spentUsd.toFixed(4)} of $${frontier.budget.limitUsd}`);
    const date = new Date().toISOString().slice(0, 10);
    const dir = join(__dirname, 'chat-eval');
    const meta = { date, models, early, tier, highFloor, hireFloor, tools: toolsOn, web: webOn, durationMs: Date.now() - started, ...(maxTokens !== null ? { maxTokens } : {}), ...(promptsFile ? { promptsFrom: basename(promptsFile) } : {}) };
    const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const suffix = [localClef ? localClefSlug(localClef) : '', process.env.CHAT_EVAL_LABEL ? slug(process.env.CHAT_EVAL_LABEL) : ''].filter(Boolean);
    const name = `report-${date}${suffix.map((s) => `-${s}`).join('')}`;
    // A local model answered from a file with requests still listed has not been measured: no report.
    const listed = localClef ? localClefPending(localClef) : 0;
    if (listed) throw new Error(`${listed} requests for ${localClef!.label} are listed in ${localClef!.answers}.pending.jsonl: answer them (uv run scripts/work/laya-answers.py ${localClef!.answers}) and run again`);
    writeFileSync(join(dir, `${name}.md`), reportMarkdown(results, meta));
    writeFileSync(join(dir, `${name}.json`), JSON.stringify({ meta, summary, results }, null, 2) + '\n');
    expect(results).toHaveLength(selected.length);
  }, 1_800_000);
});
