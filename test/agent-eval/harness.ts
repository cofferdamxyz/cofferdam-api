// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The agent evaluation's harness (`test/agent.eval.test.ts`; checked offline by `test/agentEval.test.ts`): one prompt
 * through the real agent loop over a Workers AI binding, with the tool registry reading the fixtures' person, and the
 * gateway routing of the REST adapter.
 */

import 'temporal-polyfill/global';

import { CATALOGUE } from '@cofferdam/tools';

import type { CodeRunReport } from '../../src/codemode/layer.js';
import type { Env } from '../../src/env.js';
import { registryTools, toolOwnerOf } from '../../src/services/agents/execute.js';
import { runAgent, toolCallsOf, type AgentRunUsage } from '../../src/services/agents/run.js';
import { createInference, type AiBinding, type InferenceEnv } from '../../src/services/inference/index.js';
import type { ToolDeps } from '../../src/tools/types.js';
import { fixtureSources, LOCALES, nowIn, OWNER_ROOT, ZONES } from './fixtures.js';
import { inProcessExecutor } from './sandbox.js';
import type { AgentEvalPrompt, AgentRunRecord, CodeStats, ObservedCall } from './score.js';

const ENV = { ENVIRONMENT: 'development' } as unknown as Env;

/**
 * `fetch` for `createRestAi` that sends each Workers AI call through an AI Gateway's Workers AI path instead of the
 * account's REST path: the cache skipped and no log kept, as the plane's binding asks (`gatewayFor`, `collectLog: false`).
 */
export function gatewayFetch(accountId: string, gatewayId: string, gatewayToken: string | undefined, base: typeof fetch = fetch): typeof fetch {
  const prefix = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/`;
  return (input, init) => {
    const url = String(input);
    if (!url.startsWith(prefix)) return base(input, init);
    const model = url.slice(prefix.length);
    const headers = new Headers(init?.headers);
    headers.set('cf-aig-skip-cache', 'true');
    headers.set('cf-aig-collect-log', 'false');
    if (gatewayToken) headers.set('cf-aig-authorization', `Bearer ${gatewayToken}`);
    return base(`https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(accountId)}/${encodeURIComponent(gatewayId)}/workers-ai/${model}`, { ...init, headers });
  };
}

/** The draft-marked tools of the catalogue: a gateway call to one that answers ok is a draft executed. */
const DRAFTS = new Set(CATALOGUE.filter((s) => s.mark === 'draft').map((s) => s.name));

/**
 * The tool deps an evaluation run reads through: the fixtures' person, no model, no store, no ledger. `log` sees the
 * gateway's `tool_call` lines (tool and outcome only), from which a draft executed is counted.
 */
function evalDeps(prompt: AgentEvalPrompt, zone: string, now: number, log: (f: Record<string, unknown>) => void = () => {}): ToolDeps {
  return {
    now: () => now,
    inference: () => null,
    stores: () => ({ registry: null, listings: null, tokenIndex: null, listingIndex: null }) as never,
    usageStore: () => null,
    ledger: () => null,
    person: () => fixtureSources(zone, prompt.fixture ?? 'week'),
    waitUntil: () => {},
    log,
  };
}

export interface RunPromptOptions {
  /** Tries of a model call Workers AI refused for its rate (429), after the first; 0 by default. */
  rateRetries?: number;
  /** The first back-off, doubled at each try (2 s by default). */
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * The Code Mode arm (`AGENT_EVAL_CODEMODE=1`, workspace decision 0134 rule 9): the agent is offered `cofferdam_code`
   * through the plane's layer, its code run by the in-process sandbox (`sandbox.ts`), since no `LOADER` exists under
   * vitest. Each inner call is recorded as an observed call of the step (`inner: true`), so the scorer reads the
   * tools, arguments and parallel reads the code made.
   */
  codeMode?: boolean;
}

const isRateLimited = (err: unknown) => err instanceof Error && /answered 429\b/.test(err.message);

/**
 * One prompt through the real loop; every model call's tool calls recorded with their step. A call refused for the
 * account's rate is tried again after a back-off (`rateRetries`), the wait left out of the run's time and counted in
 * `retries`: the eval's own burst, not the model's behaviour.
 */
export async function runPrompt(prompt: AgentEvalPrompt, ai: AiBinding, env: InferenceEnv, stepCap: number, opts: RunPromptOptions = {}): Promise<AgentRunRecord> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let retries = 0;
  let waited = 0;
  const zone = prompt.zone ?? ZONES[prompt.language];
  const now = nowIn(zone);
  const inference = createInference(env, { ai })!;
  const calls: ObservedCall[] = [];
  let step = 0;
  const observed = {
    model: inference.model.bind(inference),
    run: async (op: Parameters<typeof inference.run>[0], input: Parameters<typeof inference.run>[1]) => {
      step += 1;
      let res: unknown;
      for (let attempt = 0; ; attempt++) {
        try {
          res = await inference.run(op, input);
          break;
        } catch (err) {
          if (!isRateLimited(err) || attempt >= (opts.rateRetries ?? 0)) throw err;
          const wait = (opts.backoffMs ?? 2_000) * 2 ** attempt;
          retries += 1;
          waited += wait;
          await sleep(wait);
        }
      }
      for (const c of toolCallsOf(res)) calls.push({ step, name: c.name, args: c.args });
      return res;
    },
  } as typeof inference;
  const owner = { ...toolOwnerOf(OWNER_ROOT), zone, locale: LOCALES[prompt.language] };
  let drafts = 0;
  const log = (f: Record<string, unknown>) => {
    if (f.event === 'tool_call' && f.status === 'ok' && typeof f.tool === 'string' && DRAFTS.has(f.tool)) drafts += 1;
  };
  const code: CodeStats | null = opts.codeMode ? { runs: 0, valid: 0, outcomes: {}, inner: 0, invented: [], withheld: 0, syntax: 0 } : null;
  let offeredNames = new Set<string>();
  const executor = code
    ? inProcessExecutor(({ name, args }) => {
        code.inner += 1;
        if (!offeredNames.has(name)) code.invented.push(name.slice(0, 40));
        calls.push({ step, name, args, inner: true });
      })
    : null;
  const tools = registryTools(ENV, evalDeps(prompt, zone, now, log), 'eval', () => now, owner, executor);
  if (code) {
    if (!tools.code) throw new Error('the Code Mode arm needs registryTools to offer cofferdam_code');
    const base = tools.code;
    offeredNames = new Set(base.offered().map((t) => t.name));
    tools.code = {
      ...base,
      run: async (args, o) => {
        const r: CodeRunReport = await base.run(args, o);
        code.runs += 1;
        code.outcomes[r.outcome] = (code.outcomes[r.outcome] ?? 0) + 1;
        if (r.answered) code.valid += 1;
        if (r.outcome === 'withheld') code.withheld += 1;
        if (r.outcome === 'error' && /SyntaxError/.test(r.text)) code.syntax += 1;
        return r;
      },
    };
  }
  const usage: AgentRunUsage = { model: await inference.model('agent-run'), calls: 0, tokensIn: 0, tokensOut: 0, neurons: 0, microUsd: 0 };
  const routine = prompt.trigger === 'routine';
  const t0 = Date.now();
  try {
    const out = await runAgent(
      { inference: observed, tools, now: () => now, log: () => {} },
      { agentId: 'eval', name: 'Coffy', instruction: prompt.instruction, background: routine, stepCap, trigger: routine ? 'routine' : 'manual', zone, locale: LOCALES[prompt.language] },
      usage,
    );
    return {
      id: prompt.id,
      status: out.card.status,
      reason: out.card.reason,
      answer: out.card.lines.join('\n'),
      cards: out.card.cards,
      calls,
      steps: usage.calls,
      ms: Date.now() - t0 - waited,
      retries,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      microUsd: usage.microUsd ?? 0,
      drafts,
      ...(code ? { code } : {}),
    };
  } catch (err) {
    return { id: prompt.id, status: null, reason: null, answer: '', cards: [], calls, steps: usage.calls, ms: Date.now() - t0 - waited, retries, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut, microUsd: usage.microUsd ?? 0, drafts, ...(code ? { code } : {}), error: err instanceof Error ? err.message : String(err) };
  }
}
