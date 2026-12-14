// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Code Mode layer (workspace decision 0134 rules 4 and 8): the switch (`CODEMODE`, the `LOADER` binding, never a
 * Gemma model), the off path as a straight redirect, and the on path through `@cofferdam/tools`' real executor over a
 * fake Worker Loader that runs the generated sandbox module in this process: the closure owner on inner calls,
 * `args.root` and addresses refused, `run_limit` (parallel calls included), background runs without drafts, a
 * concatenated identifier withheld (past the result cap too), one isolate per run, no code text in any log line, and
 * the agent loop offering `cofferdam_code` alone. The real isolate (no network, an empty env, timeouts) is the
 * `wrangler dev` smoke test, which needs a real `LOADER`.
 */

import 'temporal-polyfill/global';
import { CODE_TOOL, type SandboxCode } from '@cofferdam/tools';
import { describe, expect, it } from 'vitest';

import { ALL_FAILED_NOTE, CODE_RESULT_MAX_CHARS, codeLayer, failedReads, codeModeOn, codeModeOps, maskRuns, type CodeLayerOptions } from '../src/codemode/layer.js';
import { loaderExecutor } from '../src/codemode/runner.js';
import type { Env } from '../src/env.js';
import { registryTools } from '../src/services/agents/execute.js';
import { runAgent } from '../src/services/agents/run.js';
import { agentSession, newRunBudget, type ToolSession } from '../src/tools/sessions.js';
import type { ToolDeps, ToolOwner } from '../src/tools/types.js';
import type { InferenceOp } from '../src/services/inference/index.js';

const NOW = Date.UTC(2026, 11, 14, 12);
const ROOT = '0x52908400098527886e0f7030069857d2e4169ee7';
const OWNER: ToolOwner = { root: ROOT, zone: 'America/Sao_Paulo', locale: 'pt-BR' };
const ENV = { ENVIRONMENT: 'development' } as unknown as Env;

class FakeRpcTarget {}

/** A loader that runs the module it is handed in-process, recording each id and code. */
function fakeLoader() {
  const loaded: { id: string; code: SandboxCode }[] = [];
  return {
    loaded,
    get(id: string, getCode: () => SandboxCode | Promise<SandboxCode>) {
      return {
        getEntrypoint() {
          return {
            async evaluate(dispatcher: object) {
              const code = await getCode();
              loaded.push({ id, code });
              const source = code.modules[code.mainModule]!
                .replace('import { WorkerEntrypoint } from "cloudflare:workers";', 'const WorkerEntrypoint = class {};')
                .replace('export default class CofferdamCode', 'return class CofferdamCode');
              // The fake isolate: the generated module, run in-process on purpose (the package's executor test does the same).
              // eslint-disable-next-line @typescript-eslint/no-implied-eval
              const Entry = new Function(source)() as new () => { evaluate(d: object): Promise<unknown> };
              return new Entry().evaluate(dispatcher);
            },
          };
        },
      };
    },
  };
}

function world() {
  const logs: Record<string, unknown>[] = [];
  const roots: string[] = [];
  const person = {
    schedule: async (root: string) => (roots.push(root), { ok: true as const, assignments: [] }),
    jobs: async (root: string) => (roots.push(root), { ok: true as const, hirer: [], worker: [] }),
    payments: async (root: string) => (roots.push(root), { ok: true as const, rows: [], truncated: false, beforeRecord: false, uncovered: [] }),
  };
  const deps: ToolDeps = {
    now: () => NOW,
    inference: () => {
      throw new Error('no model in these tests');
    },
    stores: () => {
      throw new Error('no stores in these tests');
    },
    usageStore: () => null,
    ledger: () => null,
    person: () => person,
    waitUntil: () => {},
    log: (f) => void logs.push(f),
  };
  const loader = fakeLoader();
  const executor = loaderExecutor(loader, FakeRpcTarget);
  return { logs, roots, deps, loader, executor };
}

function layer(w: ReturnType<typeof world>, over: Partial<CodeLayerOptions> = {}, session?: () => ToolSession) {
  return codeLayer({
    env: ENV,
    deps: w.deps,
    op: 'agent-run',
    session: session ?? (() => agentSession({ agentId: 'a1', now: NOW, owner: OWNER })),
    codeMode: true,
    executor: w.executor,
    runId: () => 'run-1',
    ...over,
  });
}

const parse = (text: string) => JSON.parse(text) as { outcome: string; result?: unknown; error?: string; logs?: string[]; truncated?: boolean; failed?: string[]; note?: string };

describe('the switch', () => {
  it('reads CODEMODE as off or a list of known ops, needs the sandbox, and never turns on for Gemma', () => {
    expect([...codeModeOps(undefined)]).toEqual([]);
    expect([...codeModeOps('off')]).toEqual([]);
    expect([...codeModeOps(' agent-run , chat-tool,work-parse ')]).toEqual(['agent-run', 'chat-tool']);
    const loader = {} as Env['LOADER'];
    expect(codeModeOn({ CODEMODE: 'agent-run', LOADER: loader }, 'agent-run')).toBe(true);
    expect(codeModeOn({ CODEMODE: 'agent-run', LOADER: loader }, 'chat-tool')).toBe(false);
    expect(codeModeOn({ CODEMODE: 'agent-run' }, 'agent-run')).toBe(false);
    expect(codeModeOn({ CODEMODE: 'off', LOADER: loader }, 'agent-run')).toBe(false);
    expect(codeModeOn({ CODEMODE: 'agent-run,chat-tool', LOADER: loader }, 'chat-tool', '@cf/google/gemma-4-26b-a4b-it')).toBe(false);
  });

  it('masks long hex and digit runs in an error text', () => {
    expect(maskRuns(`bad ${'0x'}${'ab'.repeat(10)} and ${'7'.repeat(20)}`)).toBe('bad [withheld] and [withheld]');
  });
});

describe('off: a straight redirect', () => {
  it('offers the direct tools and runs each call through the gateway in the consumer’s session', async () => {
    const w = world();
    const l = layer(w, { codeMode: false });
    expect(l.codeMode).toBe(false);
    expect(l.functions().map((f) => f.function.name)).toContain('my_jobs');
    expect(l.functions().map((f) => f.function.name)).not.toContain(CODE_TOOL);
    const r = await l.direct('my_jobs', {});
    expect(r.status).toBe('ok');
    expect(w.roots).toEqual([ROOT]);
    expect(w.logs.find((f) => f.event === 'tool_call')).toMatchObject({ tool: 'my_jobs', via: 'agent' });
    expect((await l.code({ code: 'return 1' })).outcome).toBe('refused');
    expect(w.loader.loaded).toHaveLength(0);
  });

  it('runs an agent’s direct calls through the layer when Code Mode is off, with no sandbox and no code tool', async () => {
    const w = world();
    const tools = registryTools(ENV, w.deps, 'a1', () => NOW, { ...OWNER }, null);
    expect(tools.code).toBeUndefined();
    const r = await tools.call('my_jobs', {});
    expect(r.status).toBe('ok');
    expect(w.roots).toEqual([ROOT]);
    expect(w.logs.find((f) => f.event === 'tool_call')).toMatchObject({ tool: 'my_jobs', via: 'agent' });
    expect(w.logs.some((f) => f.event === 'code_run')).toBe(false);
    expect(w.loader.loaded).toHaveLength(0);
  });

  it('is off without an executor whatever codeMode says', () => {
    const w = world();
    expect(layer(w, { executor: null }).codeMode).toBe(false);
  });
});

describe('failedReads', () => {
  it('lists failed names once, in order, and reads an unoffered name as unknown', () => {
    expect(
      failedReads(
        [
          { name: 'my_jobs', status: 'error' },
          { name: 'made_up', status: 'unknown_tool' },
          { name: 'my_schedule', status: 'ok' },
          { name: 'my_jobs', status: 'run_limit' },
          { name: 'other', status: 'error' },
        ],
        ['my_jobs', 'my_schedule'],
      ),
    ).toEqual(['my_jobs', 'unknown']);
  });
});

describe('on: code in the sandbox', () => {
  it('offers cofferdam_code alone, described by the session’s surface', () => {
    const w = world();
    const fns = layer(w).functions();
    expect(fns.map((f) => f.function.name)).toEqual([CODE_TOOL]);
    expect(fns[0]!.function.description).toContain('my_payments');
    expect(fns[0]!.function.description).not.toContain(ROOT);
  });

  it('runs inner calls as gateway calls with via code, the owner from the closure, and the runId on each line', async () => {
    const w = world();
    const r = await layer(w).code({ code: `const [j, p] = await Promise.all([cofferdam.my_jobs(), cofferdam.my_payments({ period: 'week', direction: 'in' })]); return { jobs: typeof j, pay: typeof p };` });
    expect(r.outcome).toBe('ok');
    expect(parse(r.text).result).toEqual({ jobs: 'object', pay: 'object' });
    expect(w.roots).toEqual([ROOT, ROOT]);
    const lines = w.logs.filter((f) => f.event === 'tool_call');
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toMatchObject({ via: 'code', runId: 'run-1', status: 'ok' });
    // The sandbox: no network, an empty env, and nothing of the owner in its code.
    const [{ code }] = w.loader.loaded as unknown as [{ code: SandboxCode }];
    expect(code.globalOutbound).toBeNull();
    expect(code.env).toEqual({});
    expect(JSON.stringify(code)).not.toContain(ROOT);
  });

  it('refuses a root in the arguments and an address anywhere in them', async () => {
    const w = world();
    const r = await layer(w).code({
      code: `const out = [];
        try { await cofferdam.my_jobs({ root: 'x' }); } catch (e) { out.push(e.message.split(':')[0]); }
        try { await cofferdam.explain({ topic: '${'0x'}' + '${'ab'.repeat(20)}' }); } catch (e) { out.push(e.message.split(':')[0]); }
        return out;`,
    });
    expect(parse(r.text).result).toEqual(['bad_request', 'identifier_in_input']);
    expect(w.roots).toEqual([]);
  });

  it('answers run_limit past the cap, parallel calls included, with a partial result', async () => {
    const w = world();
    const r = await layer(w, { limits: { maxCalls: 2, maxModelCalls: 1, maxOutputChars: 24_000 } }).code({
      code: `const all = await Promise.allSettled(Array.from({ length: 20 }, () => cofferdam.my_jobs())); return all.filter((x) => x.status === 'fulfilled').length;`,
    });
    expect(w.roots).toHaveLength(2);
    expect(r.outcome).toBe('run_limit');
    expect(r.answered).toBe(true);
    expect(parse(r.text).result).toBe(2);
  });

  it('gives every run a fresh budget, never the session’s, so one run cannot spend another’s', async () => {
    const w = world();
    const shared = newRunBudget({ maxCalls: 2, maxModelCalls: 1, maxOutputChars: 24_000 });
    shared.calls = 2; // a consumer's budget already spent
    const l = layer(w, { limits: { maxCalls: 2, maxModelCalls: 1, maxOutputChars: 24_000 } }, () => ({
      ...agentSession({ agentId: 'a1', now: NOW, owner: OWNER }),
      budget: shared,
    }));
    const code = `const all = await Promise.allSettled([cofferdam.my_jobs(), cofferdam.my_jobs(), cofferdam.my_jobs()]); return all.filter((x) => x.status === 'fulfilled').length;`;
    const first = await l.code({ code });
    const second = await l.code({ code });
    expect(parse(first.text).result).toBe(2);
    expect(parse(second.text).result).toBe(2);
    expect(w.roots).toHaveLength(4);
    expect(shared.calls).toBe(2);
  });

  it('counts the inner calls that ended ok', async () => {
    const w = world();
    const r = await layer(w).code({ code: `const out = []; try { await cofferdam.my_jobs({ root: 'x' }); } catch (e) { out.push(1); } await cofferdam.my_jobs(); return out;` });
    expect(r).toMatchObject({ outcome: 'ok', calls: 2, okCalls: 1, answered: true });
  });

  it('names the failed reads and tells the model not to retry when every inner call failed', async () => {
    const w = world();
    const r = await layer(w).code({
      code: `const out = [];
        for (const f of [() => cofferdam.my_jobs({ root: 'x' }), () => cofferdam.my_schedule({ root: 'x' }), () => cofferdam.my_jobs({ root: 'y' })]) {
          try { await f(); } catch (e) { out.push(e.message.split(':')[0]); }
        }
        return out;`,
    });
    expect(r).toMatchObject({ outcome: 'ok', calls: 3, okCalls: 0 });
    const body = parse(r.text);
    expect(body.failed).toEqual(['my_jobs', 'my_schedule']);
    expect(body.note).toBe(ALL_FAILED_NOTE);
    expect(ALL_FAILED_NOTE).toBe('a Cofferdam read failed; do not retry, tell the person');
  });

  it('adds no failure note when one inner call succeeded, or when none was made', async () => {
    const w = world();
    const some = await layer(w).code({ code: `try { await cofferdam.my_jobs({ root: 'x' }); } catch {} await cofferdam.my_jobs(); return 1;` });
    expect(parse(some.text)).not.toHaveProperty('note');
    expect(parse(some.text)).not.toHaveProperty('failed');
    const none = await layer(w).code({ code: 'return 1' });
    expect(parse(none.text)).not.toHaveProperty('note');
  });

  it('gives a background run no draft function', async () => {
    const w = world();
    const r = await layer(w).code({ code: `try { await cofferdam.draft_job({ description: 'paint' }); return 'ran'; } catch (e) { return e.message.split(':')[0]; }` }, { background: true });
    expect(parse(r.text).result).toBe('unknown_tool');
    expect(w.logs.some((f) => f.event === 'tool_call' && f.tool === 'draft_job')).toBe(false);
  });

  it('withholds a concatenated identifier, in the result, in a line, and past the result cap', async () => {
    const w = world();
    const l = layer(w);
    const joined = await l.code({ code: `return { a: '0x' + 'ab'.repeat(20) };` });
    expect(joined.outcome).toBe('withheld');
    expect(joined.text).not.toContain('abab');
    const logged = await l.code({ code: `console.log('0x' + 'cd'.repeat(20)); return 1;` });
    expect(logged.outcome).toBe('withheld');
    const long = await l.code({ code: `return 'x'.repeat(${CODE_RESULT_MAX_CHARS - 10}) + '0x' + 'ef'.repeat(32);` });
    expect(long.outcome).toBe('withheld');
    expect(long.text).not.toContain('efef');
    const capped = await l.code({ code: `return 'y'.repeat(${CODE_RESULT_MAX_CHARS + 100});` });
    expect(capped).toMatchObject({ outcome: 'ok' });
    expect(parse(capped.text).truncated).toBe(true);
  });

  it('loads each run in its own isolate, even for the same code', async () => {
    const w = world();
    let n = 0;
    const l = layer(w, { runId: () => `run-${++n}` });
    await l.code({ code: 'return 1' });
    await l.code({ code: 'return 1' });
    const ids = w.loader.loaded.map((x) => x.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids[0]).toMatch(/^cofferdam-codemode:.+:run-1$/);
  });

  it('writes one code_run line with the hash and length of the code, never its text', async () => {
    const w = world();
    const marker = 'MARKER_THAT_MUST_NOT_BE_LOGGED';
    await layer(w).code({ code: `const note = '${marker}'; await cofferdam.my_jobs(); return note.length;` });
    const runLine = w.logs.find((f) => f.event === 'code_run');
    expect(runLine).toMatchObject({ runId: 'run-1', consumer: 'agent', op: 'agent-run', outcome: 'ok', calls: { my_jobs: 1 } });
    expect(runLine!.codeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(w.logs)).not.toContain(marker);
    expect(JSON.stringify(w.logs)).not.toContain(ROOT);
  });

  it('refuses code that is missing or too long before any sandbox', async () => {
    const w = world();
    expect((await layer(w).code({})).outcome).toBe('refused');
    expect((await layer(w).code({ code: 'x'.repeat(9_000) })).outcome).toBe('refused');
    expect(w.loader.loaded).toHaveLength(0);
  });
});

describe('the agent loop', () => {
  function inference(model: string, answers: { calls?: { name: string; args?: unknown }[]; content?: string }[]) {
    const seen: Record<string, unknown>[] = [];
    let i = 0;
    return {
      seen,
      model: async (_op: InferenceOp) => model,
      run: async (_op: InferenceOp, input: Record<string, unknown>) => {
        seen.push(JSON.parse(JSON.stringify(input)) as Record<string, unknown>);
        const a = answers[Math.min(i++, answers.length - 1)]!;
        return {
          choices: [{ message: { content: a.content ?? '', tool_calls: (a.calls ?? []).map((c, n) => ({ id: `c${n}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })) } }],
          usage: { prompt_tokens: 100, completion_tokens: 20, neurons: 10 },
        };
      },
    };
  }
  const input = { agentId: 'a1', name: 'Coffy', instruction: 'What jobs do I have?', background: false, stepCap: 3, trigger: 'manual' as const };

  it('offers cofferdam_code and finish only when Code Mode is on, and runs the code', async () => {
    const w = world();
    const tools = registryTools(ENV, w.deps, 'a1', () => NOW, { ...OWNER }, w.executor);
    const inf = inference('@cf/deepseek-ai/deepseek-v4.1-flash-1214', [
      { calls: [{ name: CODE_TOOL, args: { code: 'const j = await cofferdam.my_jobs(); return Object.keys(j).length > 0;' } }] },
      { content: 'You have no jobs right now.' },
    ]);
    const out = await runAgent({ inference: inf, tools, now: () => NOW, log: (f) => w.deps.log(f) }, input);
    const names = (inf.seen[0]!.tools as { function: { name: string } }[]).map((t) => t.function.name);
    expect(names).toEqual([CODE_TOOL, 'finish']);
    expect(String((inf.seen[0]!.messages as { content: string }[])[0]!.content)).toContain('my_jobs');
    expect(out.card.status).toBe('done');
    expect(w.roots).toEqual([ROOT]);
    const toolMsg = (inf.seen[1]!.messages as { role: string; content: string }[]).find((m) => m.role === 'tool')!;
    expect(parse(toolMsg.content)).toMatchObject({ outcome: 'ok', result: true });
  });

  it('ends tool_failed when the code caught every failed inner call and returned the errors as a value', async () => {
    const w = world();
    w.deps.person = () => ({
      schedule: async () => ({ ok: false as const, reason: 'failed' as const }),
      jobs: async () => ({ ok: false as const, reason: 'failed' as const }),
      payments: async () => ({ ok: false as const, reason: 'failed' as const }),
    }) as never;
    const tools = registryTools(ENV, w.deps, 'a1', () => NOW, { ...OWNER }, w.executor);
    const inf = inference('@cf/deepseek-ai/deepseek-v4.1-flash-1214', [
      { calls: [{ name: CODE_TOOL, args: { code: `try { return await cofferdam.my_jobs(); } catch (e) { return { error: e.message }; }` } }] },
      { content: 'I could not check your jobs.' },
    ]);
    const out = await runAgent({ inference: inf, tools, now: () => NOW, log: (f) => w.deps.log(f) }, input);
    expect(out.card.status).toBe('tool_failed');
    // The model still read the run's JSON.
    const toolMsg = (inf.seen[1]!.messages as { role: string; content: string }[]).find((m) => m.role === 'tool')!;
    expect(parse(toolMsg.content).outcome).toBe('ok');
  });

  it('runs one cofferdam_code a step and refuses a second', async () => {
    const w = world();
    const tools = registryTools(ENV, w.deps, 'a1', () => NOW, { ...OWNER }, w.executor);
    const inf = inference('@cf/deepseek-ai/deepseek-v4.1-flash-1214', [
      {
        calls: [
          { name: CODE_TOOL, args: { code: 'await cofferdam.my_jobs(); return 1;' } },
          { name: CODE_TOOL, args: { code: 'await cofferdam.my_schedule(); return 2;' } },
        ],
      },
      { content: 'Done.' },
    ]);
    const out = await runAgent({ inference: inf, tools, now: () => NOW, log: (f) => w.deps.log(f) }, input);
    expect(out.card.status).toBe('done');
    expect(w.loader.loaded).toHaveLength(1);
    expect(w.roots).toEqual([ROOT]);
    const toolMsgs = (inf.seen[1]!.messages as { role: string; content: string }[]).filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs[1]!.content).toContain('one cofferdam_code run per step');
  });

  it('keeps a Gemma model on the direct tools', async () => {
    const w = world();
    const tools = registryTools(ENV, w.deps, 'a1', () => NOW, { ...OWNER }, w.executor);
    const inf = inference('@cf/google/gemma-4-26b-a4b-it', [{ content: 'ok' }]);
    await runAgent({ inference: inf, tools, now: () => NOW, log: (f) => w.deps.log(f) }, input);
    const names = (inf.seen[0]!.tools as { function: { name: string } }[]).map((t) => t.function.name);
    expect(names).not.toContain(CODE_TOOL);
    expect(names).toContain('my_jobs');
  });
});
