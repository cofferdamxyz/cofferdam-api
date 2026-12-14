// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The agent evaluation (workspace decision 0133; opt-in: AGENT_EVAL=1): the reference benchmark for the agents' model,
 * run at every model release or switch. Each prompt in `test/agent-eval/prompts.json` runs through the real agent loop
 * (`runAgent`), over the inference seam on `agent-run` and the real tool registry (`registryTools`: `my_payments`,
 * `my_schedule`, `my_jobs`, `hand_off`, `explain`, the policy and every check of `callTool`), with the person's data
 * served by synthetic fixtures (`test/agent-eval/fixtures.ts`) through the tools' own `PersonSources` seam. Workers AI is
 * reached over its REST API (`test/chat-eval/restAi.ts`) through the strict AI Gateway, as the plane's binding calls are:
 * the seam's gateway option is honoured by sending the call to the gateway's Workers AI path with the cache skipped and
 * no log kept. Scored per prompt (`test/agent-eval/score.ts`): the right tools and arguments, independent reads in one
 * step, the figures against the fixtures, an honest outcome, no identifier in the answer or any tool argument, the
 * language, steps, latency and cost. Writes `test/agent-eval/report-<date>[-<label>].md` and `.json` and prints the
 * summary. It measures; it does not fail on accuracy.
 *
 *   cd cofferdam-api && AGENT_EVAL=1 AGENT_EVAL_LABEL=1214 direnv exec .. yarn vitest run test/agent.eval.test.ts
 *
 * Needs CLOUDFLARE_ACCOUNT_ID, a Workers AI token (CLOUDFLARE_WORKERS_AI_API_TOKEN, else CLOUDFLARE_API_TOKEN) and, for
 * the authenticated gateway, AI_GATEWAY_API_TOKEN (AI Gateway Run). AGENT_EVAL_MODEL runs another model on `agent-run`;
 * AGENT_EVAL_ONLY=<regex> the matching ids; AGENT_EVAL_GATEWAY another gateway (`cofferdam-strict` by default, `off`
 * for none); AGENT_EVAL_STEP_CAP the step cap (3, the Free plan's); AGENT_EVAL_GAP_MS the pause between runs (1000);
 * AGENT_EVAL_RATE_RETRIES how often a call Workers AI refuses for the account's rate (429) is tried again, with a
 * doubling back-off from 2 s left out of the latency (5).
 * AGENT_EVAL_COMPARE=<label>,<label>,… instead writes `report-<date>-compare.md` from that day's reports, side by side;
 * AGENT_EVAL_RESCORE=<label>,… scores that day's saved runs again with today's prompts and scorer, with no model call
 * (AGENT_EVAL_DATE names another day for both).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createInference, type InferenceEnv } from '../src/services/inference/index.js';
import { TOOLS } from '../src/tools/registry.js';
import { gatewayFetch, runPrompt } from './agent-eval/harness.js';
import prompts from './agent-eval/prompts.json';
import { compareMarkdown, reportMarkdown, scoreRun, summarize, summaryText, validatePrompts, type AgentEvalPrompt, type ScoredRun, type Summary } from './agent-eval/score.js';
import { createRestAi } from './chat-eval/restAi.js';

const LIVE = process.env.AGENT_EVAL === '1';
const COMPARE = process.env.AGENT_EVAL_COMPARE;
const RESCORE = process.env.AGENT_EVAL_RESCORE;
const DIR = join(__dirname, 'agent-eval');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

describe.skipIf(!LIVE || COMPARE || RESCORE)('agent evaluation (live, Workers AI)', () => {
  it('runs every prompt through the real agent loop and writes the report', async () => {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const token = process.env.CLOUDFLARE_WORKERS_AI_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN;
    if (!accountId || !token) throw new Error('AGENT_EVAL needs CLOUDFLARE_ACCOUNT_ID and a Workers AI token in the environment');
    const set = prompts as AgentEvalPrompt[];
    expect(validatePrompts(set, TOOLS.map((t) => t.name))).toEqual([]);
    const gatewayVar = process.env.AGENT_EVAL_GATEWAY ?? 'cofferdam-strict';
    const gateway = gatewayVar === 'off' ? null : gatewayVar;
    const env: InferenceEnv = { AGENT_RUN_MODEL: process.env.AGENT_EVAL_MODEL, ...(gateway ? { AI_GATEWAY_ID: gateway } : {}) };
    const ai = createRestAi({ accountId, token, ...(gateway ? { fetch: gatewayFetch(accountId, gateway, process.env.AI_GATEWAY_API_TOKEN) } : {}) });
    const stepCap = Number(process.env.AGENT_EVAL_STEP_CAP ?? 3);
    const gap = Number(process.env.AGENT_EVAL_GAP_MS ?? 1_000);
    const rateRetries = Number(process.env.AGENT_EVAL_RATE_RETRIES ?? 5);
    const only = process.env.AGENT_EVAL_ONLY ? new RegExp(process.env.AGENT_EVAL_ONLY) : null;
    const model = await createInference(env, { ai })!.model('agent-run');
    const selected = set.filter((p) => !only || only.test(p.id));

    const started = Date.now();
    const results: ScoredRun[] = [];
    for (const prompt of selected) {
      const scored = scoreRun(prompt, await runPrompt(prompt, ai, env, stepCap, { rateRetries }));
      results.push(scored);
      console.log(`${scored.pass ? 'ok  ' : 'MISS'} ${prompt.id}: ${scored.status ?? 'error'} ${scored.ms} ms${scored.misses.length ? ` (${scored.misses.join('; ')})` : ''}`);
      await sleep(gap);
    }
    const label = process.env.AGENT_EVAL_LABEL ? slug(process.env.AGENT_EVAL_LABEL) : '';
    const summary = summarize(results);
    console.log(summaryText(summary, label || model));
    const date = new Date().toISOString().slice(0, 10);
    const meta = { date, label, model, gateway, stepCap, durationMs: Date.now() - started, promptsRun: selected.length };
    const name = `report-${date}${label ? `-${label}` : ''}`;
    writeFileSync(join(DIR, `${name}.md`), reportMarkdown(results, meta) + '\n');
    writeFileSync(join(DIR, `${name}.json`), JSON.stringify({ meta, summary, results }, null, 2) + '\n');
    expect(results).toHaveLength(selected.length);
  }, 3_600_000);
});

describe.skipIf(!RESCORE)('agent evaluation scored again', () => {
  it('scores the named saved runs again, with no model call', () => {
    const date = process.env.AGENT_EVAL_DATE ?? new Date().toISOString().slice(0, 10);
    const set = prompts as AgentEvalPrompt[];
    expect(validatePrompts(set, TOOLS.map((t) => t.name))).toEqual([]);
    for (const l of RESCORE!.split(',')) {
      const name = `report-${date}-${slug(l)}`;
      const json = JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8')) as { meta: Parameters<typeof reportMarkdown>[1]; results: ScoredRun[] };
      const results = json.results.map((r) => {
        const prompt = set.find((p) => p.id === r.id);
        if (!prompt) throw new Error(`${name}: prompt ${r.id} is no longer in the set`);
        return scoreRun(prompt, r);
      });
      const summary = summarize(results);
      writeFileSync(join(DIR, `${name}.md`), reportMarkdown(results, json.meta) + '\n');
      writeFileSync(join(DIR, `${name}.json`), JSON.stringify({ meta: json.meta, summary, results }, null, 2) + '\n');
    }
  });
});

describe.skipIf(!COMPARE)('agent evaluation compared', () => {
  it('writes the named reports of a day side by side', () => {
    const date = process.env.AGENT_EVAL_DATE ?? new Date().toISOString().slice(0, 10);
    const reports = COMPARE!.split(',').map((l) => {
      const file = join(DIR, `report-${date}-${slug(l)}.json`);
      if (!existsSync(file)) throw new Error(`no report ${file}`);
      const json = JSON.parse(readFileSync(file, 'utf8')) as { meta: { model: string }; summary: Summary };
      return { label: l, model: json.meta.model, summary: json.summary };
    });
    writeFileSync(join(DIR, `report-${date}-compare.md`), compareMarkdown(reports, date));
    expect(reports.length).toBeGreaterThan(0);
  });
});
