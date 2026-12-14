// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Code Mode layer beneath the direct tools (workspace decision 0134 rule 4 as ruled, questions 6, 7 and 10 to 12).
 * Every consumer's tool calls pass through it; one variable decides whether the model writes code.
 *
 *  - **Off** (`CODEMODE` `"off"`, unset, or the op not listed): the model is offered the direct tools and each call it
 *    makes runs here as one call through the gateway, in the consumer's own session. No sandbox and no model-written
 *    code: a redirect that costs one function call.
 *  - **On** (the op listed, `LOADER` bound, and a model that is not Gemma): the model is offered one function,
 *    `cofferdam_code({ code })`, described by `describeSurface` for the session's specs, and its code runs in the
 *    sandbox (`runner.ts`, `@cofferdam/tools`' executor). Each `cofferdam.<tool>(args)` inside is a full gateway call
 *    with `via: 'code'` in a session the host keeps as a closure: grant, owner, policy, identifier scan in, schema,
 *    `WORK_RL`, the model brake, the runner, the meter, the scan out, and the run's `RunBudget` (inner calls, model-tool
 *    calls, output characters; development's 12, 1 and 24,000 until the eval sets them, question 4). A background
 *    session gets no draft function.
 *
 * What leaves a run, for the model: the code's return value and its `console.*` lines, scanned with `findIdentifier`
 * on the whole value before any cap (the executor's own cut is never reached: it is handed no result cap), then capped;
 * a hit withholds everything. An error's text is cut by the executor before its scan, so any long hex or digit run in
 * it is masked here. When every inner call failed, the text names the failed reads (`failed`) and tells the model,
 * in the plane's words (`note`), not to retry and to tell the person. Cards come only from the inner results the host saw, never from the code. One `code_run` audit
 * line per run (its id, the consumer, the contract version, the code's SHA-256 and length, inner calls by tool, the
 * outcome, the time), never the code, its arguments or its results; each inner `tool_call` line carries `runId`.
 *
 * Gemma's ops are never on it (question 5), whatever the variable says: `codeModeOn` refuses any Gemma model by name.
 */

import {
  CODE_MAX_CHARS,
  CODE_TOOL,
  codeToolDef,
  CONTRACT_VERSION,
  describeSurface,
  findIdentifier,
  sha256Hex,
  toolDefs,
  type AnyToolSpec,
  type CodeRunLimits,
  type CodeRunOutcome,
  type FunctionDef,
  type ToolResult,
} from '@cofferdam/tools';

import type { Env } from '../env.js';
import { call as gatewayCall, offeredSpecs } from '../tools/gateway.js';
import { newRunBudget, type RunLimits, type ToolSession } from '../tools/sessions.js';
import type { ToolDeps } from '../tools/types.js';
import type { CodeExecutor } from './runner.js';

export { CODE_TOOL };

/** The ops Code Mode can be turned on for; any other name in `CODEMODE` is ignored (fails closed). */
export const CODEMODE_OPS = ['agent-run', 'chat-tool'] as const;
export type CodeModeOp = (typeof CODEMODE_OPS)[number];

/** The ops `CODEMODE` lists: none for `"off"`, unset or empty. */
export function codeModeOps(value: string | undefined | null): Set<CodeModeOp> {
  const out = new Set<CodeModeOp>();
  if (typeof value !== 'string') return out;
  for (const raw of value.split(',')) {
    const op = raw.trim();
    if ((CODEMODE_OPS as readonly string[]).includes(op)) out.add(op as CodeModeOp);
  }
  return out;
}

/** A Gemma model never writes code (question 5): a read-and-answer tool step at most. */
export const isGemmaModel = (model: string | null | undefined) => typeof model === 'string' && /gemma/i.test(model);

/**
 * Whether the op's model writes code: the op listed in `CODEMODE`, the sandbox bound, and (when the model is known) not
 * a Gemma model. Off, the layer still runs every call, as a direct one.
 */
export function codeModeOn(env: Pick<Env, 'CODEMODE' | 'LOADER'>, op: CodeModeOp, model?: string | null): boolean {
  return codeModeOps(env.CODEMODE).has(op) && Boolean(env.LOADER) && !isGemmaModel(model);
}

/** Development's per-run caps until the agent eval's cost measurement sets them (rule 4, question 4). */
export const CODE_RUN_LIMITS: RunLimits = { maxCalls: 12, maxModelCalls: 1, maxOutputChars: 24_000 };

/** The most characters of a run's JSON result the model reads, cut only after the whole result was scanned. */
export const CODE_RESULT_MAX_CHARS = 12_000;

/** The wall time of one run, under the op's own timeout (agents 45 s, the chat 20 s). */
export const CODE_WALL_MS: Record<CodeModeOp, number> = { 'agent-run': 40_000, 'chat-tool': 18_000 };

/** The most cards one run hands back. */
export const CODE_MAX_CARDS = 4;

export type CodeRunStatus = CodeRunOutcome | 'refused';

/** What a run hands its consumer: the text the model reads, the cards the host collected, and counts. */
export interface CodeRunReport {
  runId: string;
  outcome: CodeRunStatus;
  /** JSON the model reads as the tool's result: `{ outcome, result?, truncated?, error?, logs? }`. */
  text: string;
  /** Card documents from inner results that carried a card, as the gateway passed them. Never from the code. */
  cards: Record<string, unknown>[];
  /** Inner calls made, refused ones included. */
  calls: number;
  /** Inner calls that ended `ok`. A run that made calls and none ended `ok` reads as a failed call to the agent loop. */
  okCalls: number;
  /** True when the run ended with a value the model can use: `ok`, or a partial result past the run budget. */
  answered: boolean;
}

export interface CodeLayer {
  /** True when the model is offered `cofferdam_code` rather than the direct tools. */
  readonly codeMode: boolean;
  /** The specs the session may call, after the consumer's filter: what the declarations or the direct tools describe. */
  specs(): AnyToolSpec[];
  /** The functions the model is offered: `cofferdam_code` when on, else the direct tools. */
  functions(): FunctionDef[];
  /** One direct call (off, or a consumer that calls a tool by name): a redirect to the gateway in the session. */
  direct(name: string, args: unknown): Promise<ToolResult>;
  /**
   * One `cofferdam_code` call: the model's arguments, `{ code }`. Refused when Code Mode is off. `background` marks a
   * routine's run when the consumer's session does not: then no draft runs, whatever the code calls.
   */
  code(args: unknown, opts?: { background?: boolean }): Promise<CodeRunReport>;
}

export interface CodeLayerOptions {
  env: Env;
  deps: ToolDeps;
  op: CodeModeOp;
  /** The consumer's session, built by the plane at each call (`sessions.ts`); its owner never leaves the host. */
  session(): ToolSession;
  /** Whether the op is on (`codeModeOn`); without an executor it is off whatever this says. */
  codeMode: boolean;
  executor: CodeExecutor | null;
  /** The consumer's own filter over the offered specs (an agent: reads only, as its direct tools). */
  filter?(spec: AnyToolSpec): boolean;
  limits?: RunLimits;
  /** Draws a run id; the tests pass a fixed one. */
  runId?(): string;
}

/** What the model reads when every inner call of a run failed. */
export const ALL_FAILED_NOTE = 'a Cofferdam read failed; do not retry, tell the person';

/**
 * The reads that failed, by name, once each, in the order the code called them; a name the session does not offer
 * (an invented one) reads as `unknown`, so nothing the code made up comes back as a tool name.
 */
export function failedReads(calls: readonly { name: string; status: string }[], offered: readonly string[]): string[] {
  const out: string[] = [];
  for (const c of calls) {
    if (c.status === 'ok') continue;
    const name = offered.includes(c.name) ? c.name : 'unknown';
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/** Long hex or digit runs, masked in an error's text (the executor cuts it before its own scan). */
const MASK = /0x[0-9a-fA-F]{8,}|[0-9a-fA-F]{24,}|\d{16,}/g;
export const maskRuns = (text: string) => text.replace(MASK, '[withheld]');

function report(
  runId: string,
  outcome: CodeRunStatus,
  body: Record<string, unknown>,
  cards: Record<string, unknown>[],
  calls: number,
  okCalls = 0,
): CodeRunReport {
  const answered = outcome === 'ok' || (outcome === 'run_limit' && 'result' in body);
  return { runId, outcome, text: JSON.stringify({ outcome, ...body }), cards, calls, okCalls, answered };
}

export function codeLayer(o: CodeLayerOptions): CodeLayer {
  const codeMode = o.codeMode && o.executor != null;
  const specs = () => offeredSpecs(o.session(), o.deps.now()).filter((s) => (o.filter ? o.filter(s) : true));

  return {
    codeMode,
    specs,
    functions: () => (codeMode ? [codeToolDef(describeSurface(specs()))] : toolDefs(specs())),
    direct: (name, args) => gatewayCall(o.env, o.deps, o.session(), name, args),

    async code(args, opts) {
      const runId = o.runId ? o.runId() : crypto.randomUUID();
      const code = (args ?? {}) as { code?: unknown };
      if (!codeMode || !o.executor) {
        return report(runId, 'refused', { error: `${CODE_TOOL} is not offered here; call the tools you were given.` }, [], 0);
      }
      if (typeof code.code !== 'string' || !code.code.trim() || code.code.length > CODE_MAX_CHARS) {
        return report(runId, 'refused', { error: `bad_request: ${CODE_TOOL} takes { code }, a string of 1 to ${CODE_MAX_CHARS} characters.` }, [], 0);
      }
      const source = code.code;
      const started = o.deps.now();
      const outer = o.session();
      // A fresh budget for every run, never the consumer's (`outer.budget`): a budget object shared by two runs would
      // let the second spend what the first left, or start already spent. The session the inner calls run in is this
      // closure, never anything the code sends.
      const budget = newRunBudget(o.limits ?? CODE_RUN_LIMITS);
      const inner: ToolSession = { ...outer, via: 'code', budget, background: outer.background || opts?.background === true };
      delete inner.confirmed;
      const innerDeps: ToolDeps = { ...o.deps, log: (f) => o.deps.log(f.event === 'tool_call' ? { ...f, runId } : f) };
      const names = specs()
        .filter((s) => !(inner.background && s.mark === 'draft'))
        .map((s) => s.name);
      const cards: Record<string, unknown>[] = [];
      const host = {
        names,
        async call(name: string, callArgs: unknown): Promise<ToolResult> {
          const r = await gatewayCall(o.env, innerDeps, inner, name, callArgs);
          const doc = r.structuredContent;
          if (r.status === 'ok' && r.card && doc && typeof doc === 'object' && cards.length < CODE_MAX_CARDS && !findIdentifier(doc)) cards.push(doc);
          return r;
        },
      };
      const limits: CodeRunLimits = {
        maxCalls: budget.maxCalls,
        wallMs: CODE_WALL_MS[o.op],
        // No cut in the executor: it would scan only the cut text. The whole result is scanned here, then capped.
        maxResultChars: Number.MAX_SAFE_INTEGER,
        maxLogChars: 4_000,
        cpuMs: 1_000,
        subRequests: 50,
      };

      let outcome: CodeRunStatus;
      let body: Record<string, unknown>;
      let calls: { name: string; status: string }[] = [];
      try {
        const r = await o.executor.run(host, source, limits, runId);
        calls = r.calls;
        const limited = r.calls.some((c) => c.status === 'run_limit');
        outcome = r.outcome === 'ok' || r.outcome === 'error' ? (limited ? 'run_limit' : r.outcome) : r.outcome;
        if (r.outcome === 'withheld' || findIdentifier(r.result) || findIdentifier(r.logs)) {
          outcome = 'withheld';
          body = { error: 'Cofferdam withheld this result.' };
        } else {
          body = {};
          if (r.result !== undefined) {
            const json = JSON.stringify(r.result) ?? 'null';
            if (json.length > CODE_RESULT_MAX_CHARS) {
              body.result = `${json.slice(0, CODE_RESULT_MAX_CHARS)}…`;
              body.truncated = true;
            } else {
              body.result = r.result;
            }
          }
          if (r.error) body.error = maskRuns(r.error);
          if (r.logs.length) body.logs = r.logs;
          // Every inner call failed: say so in the plane's words, whatever the code caught and returned, so the model
          // tells the person instead of retrying or answering from nothing (the agent eval of 2026-12-14).
          if (r.calls.length > 0 && !r.calls.some((c) => c.status === 'ok')) {
            body.failed = failedReads(r.calls, names);
            body.note = ALL_FAILED_NOTE;
          }
        }
      } catch (err) {
        outcome = 'error';
        body = { error: 'The run could not start.' };
        o.deps.log({ event: 'code_run_failed', runId, reason: err instanceof Error ? err.name : 'error' });
      }

      const byTool: Record<string, number> = {};
      for (const c of calls) byTool[c.name] = (byTool[c.name] ?? 0) + 1;
      o.deps.log({
        event: 'code_run',
        runId,
        consumer: outer.consumer,
        op: o.op,
        version: CONTRACT_VERSION,
        codeSha256: sha256Hex(source),
        codeLength: source.length,
        calls: byTool,
        modelCalls: budget.modelCalls,
        outcome,
        ms: o.deps.now() - started,
      });
      const okCalls = calls.filter((c) => c.status === 'ok').length;
      const out = report(runId, outcome, body, outcome === 'withheld' ? [] : cards, calls.length, okCalls);
      // The last guard: nothing that reads as an identifier leaves, whatever path built the text.
      if (findIdentifier(out.text)) return report(runId, 'withheld', { error: 'Cofferdam withheld this result.' }, [], calls.length, okCalls);
      return out;
    },
  };
}
