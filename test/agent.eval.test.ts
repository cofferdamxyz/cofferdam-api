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
 * AGENT_EVAL_CODEMODE=1 runs the Code Mode arm (workspace decision 0134 rule 9): the same prompts with the agent offered
 * `cofferdam_code` alone through the plane's layer (`registryTools` with an executor), each inner call a full gateway call
 * with `via: 'code'` under the run's budget. Vitest has no Worker Loader, so the sandbox is in-process
 * (`test/agent-eval/sandbox.ts`: the plane's `loaderExecutor` and the package's `runCode`, the isolate replaced by a
 * fresh `node:vm` realm with no network, an empty env and the run's limits; a busy loop after the code's first await
 * is the one thing it does not cut). The report adds valid code, invented names, inner and outer calls, identifier
 * withholds (must be 0) and drafts executed (must be 0, both arms).
 *
 *   AGENT_EVAL=1 AGENT_EVAL_LABEL=1214-code AGENT_EVAL_CODEMODE=1 direnv exec .. yarn vitest run test/agent.eval.test.ts
 *
 * AGENT_EVAL_LAYER_COST=1 (no model call) measures what the layer costs when it is off: the time of a direct call
 * through `codeLayer(...).direct` against the gateway's `call` on the fixtures, and the size of what the model is
 * offered either way, into `report-<date>-layer-off.md`.
 * AGENT_EVAL_COMPARE=<label>,<label>,… instead writes `report-<date>-compare.md` from that day's reports, side by side;
 * AGENT_EVAL_RESCORE=<label>,… scores that day's saved runs again with today's prompts and scorer, with no model call
 * (AGENT_EVAL_DATE names another day for both).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import 'temporal-polyfill/global';

import { codeLayer } from '../src/codemode/layer.js';
import type { Env } from '../src/env.js';
import { toolOwnerOf } from '../src/services/agents/execute.js';
import { createInference, type InferenceEnv } from '../src/services/inference/index.js';
import { call as gatewayCall } from '../src/tools/gateway.js';
import { agentSession } from '../src/tools/sessions.js';
import type { ToolDeps } from '../src/tools/types.js';
import { fixtureSources, nowIn, OWNER_ROOT, ZONES } from './agent-eval/fixtures.js';
import { TOOLS } from '../src/tools/registry.js';
import { gatewayFetch, runPrompt } from './agent-eval/harness.js';
import { inProcessExecutor } from './agent-eval/sandbox.js';
import prompts from './agent-eval/prompts.json';
import { compareMarkdown, reportMarkdown, scoreRun, summarize, summaryText, validatePrompts, type AgentEvalPrompt, type ScoredRun, type Summary } from './agent-eval/score.js';
import { createRestAi } from './chat-eval/restAi.js';

const LIVE = process.env.AGENT_EVAL === '1';
const COMPARE = process.env.AGENT_EVAL_COMPARE;
const RESCORE = process.env.AGENT_EVAL_RESCORE;
const CODEMODE = process.env.AGENT_EVAL_CODEMODE === '1';
const LAYER_COST = process.env.AGENT_EVAL_LAYER_COST === '1';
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
      const scored = scoreRun(prompt, await runPrompt(prompt, ai, env, stepCap, { rateRetries, codeMode: CODEMODE }));
      results.push(scored);
      console.log(`${scored.pass ? 'ok  ' : 'MISS'} ${prompt.id}: ${scored.status ?? 'error'} ${scored.ms} ms${scored.misses.length ? ` (${scored.misses.join('; ')})` : ''}`);
      await sleep(gap);
    }
    const label = process.env.AGENT_EVAL_LABEL ? slug(process.env.AGENT_EVAL_LABEL) : '';
    const summary = summarize(results);
    console.log(summaryText(summary, label || model));
    const date = new Date().toISOString().slice(0, 10);
    const meta = { date, label, model, gateway, stepCap, durationMs: Date.now() - started, promptsRun: selected.length, codeMode: CODEMODE };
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

describe.skipIf(!LAYER_COST)('the Code Mode layer when off (no model call)', () => {
  it('times a direct call through the layer against the gateway alone and sizes what the model is offered', async () => {
    const zone = ZONES.en;
    const now = nowIn(zone);
    const env = { ENVIRONMENT: 'development' } as unknown as Env;
    const deps: ToolDeps = {
      now: () => now,
      inference: () => null,
      stores: () => ({ registry: null, listings: null, tokenIndex: null, listingIndex: null }) as never,
      usageStore: () => null,
      ledger: () => null,
      person: () => fixtureSources(zone, 'week'),
      waitUntil: () => {},
      log: () => {},
    };
    const owner = { ...toolOwnerOf(OWNER_ROOT), zone, locale: 'en-US' };
    const session = () => agentSession({ agentId: 'eval', now, owner });
    const filter = (s: { mark: string }) => s.mark === 'read';
    const off = codeLayer({ env, deps, op: 'agent-run', session, codeMode: false, executor: null, filter });
    const on = codeLayer({ env, deps, op: 'agent-run', session, codeMode: true, executor: inProcessExecutor(() => {}), filter });
    const args = { period: 'week', direction: 'in' };
    const n = Number(process.env.AGENT_EVAL_LAYER_N ?? 2_000);
    const time = async (f: () => Promise<unknown>) => {
      for (let i = 0; i < 200; i++) await f();
      const t0 = performance.now();
      for (let i = 0; i < n; i++) await f();
      return ((performance.now() - t0) * 1000) / n;
    };
    const rounds = [0, 1, 2].map(() => null);
    const gw: number[] = [];
    const layer: number[] = [];
    for (const _ of rounds) {
      gw.push(await time(() => gatewayCall(env, deps, session(), 'my_payments', args)));
      layer.push(await time(() => off.direct('my_payments', args)));
    }
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[1]!;
    const same = JSON.stringify(await off.direct('my_payments', args)) === JSON.stringify(await gatewayCall(env, deps, session(), 'my_payments', args));
    const offChars = JSON.stringify(off.functions()).length;
    const onChars = JSON.stringify(on.functions()).length;
    const date = new Date().toISOString().slice(0, 10);
    const md = [
      `# The Code Mode layer when off, ${date}`,
      '',
      `No model call. ${n} calls of \`my_payments({ period: 'week', direction: 'in' })\` on the synthetic fixtures, after 200 warm-up calls, three rounds, the median kept. Written by \`test/agent.eval.test.ts\` (\`AGENT_EVAL_LAYER_COST=1\`).`,
      '',
      '| | µs a call |',
      '| --- | ---: |',
      `| gateway \`call\` alone | ${median(gw).toFixed(1)} |`,
      `| \`codeLayer(...).direct\` (off) | ${median(layer).toFixed(1)} |`,
      `| difference | ${(median(layer) - median(gw)).toFixed(1)} |`,
      '',
      `- Same result through the layer as through the gateway: ${same ? 'yes' : '**no**'}.`,
      `- What the model is offered: off, the direct read tools, ${offChars} characters of function definitions; on, \`cofferdam_code\` alone, ${onChars} characters (the agent's \`finish\` is added either way).`,
      '- In production today an agent with Code Mode off never builds the layer (`registryTools` returns the direct tools when it has no executor), so its cost off is nothing at all; the row above is the cost for a consumer that routes its direct calls through `direct`.',
      '',
    ].join('\n');
    writeFileSync(join(DIR, `report-${date}-layer-off.md`), md);
    console.log(md);
    expect(same).toBe(true);
  }, 600_000);
});
