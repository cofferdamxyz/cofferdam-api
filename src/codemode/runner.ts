// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Code Mode's sandbox on the plane (workspace decision 0134 rule 4): `@cofferdam/tools`' executor (`runCode`) over the
 * plane's Worker Loader binding (`env.LOADER`). The package holds the sandbox's module, the dispatcher and the scan;
 * this file only hands it the binding and the runtime's `RpcTarget`, which the Worker passes in (`agentDO.ts`), so no
 * module the tests import reaches for `cloudflare:workers`.
 *
 * One isolate per run. `LOADER.get(id)` may hand a warm isolate back for an id it has seen: two runs of the same code,
 * possibly for two persons, would then share module and global state, and code that keeps a result on `globalThis`
 * could return one person's rows to another. The package therefore takes the run's own id (`CodeRunHost.runId`, the
 * layer's `crypto.randomUUID()`) and loads `cofferdam-codemode:<CONTRACT_VERSION>:<sha256(code)>:<runId>`, so no
 * isolate outlives its run; the id names the loader entry only and never enters the sandbox. The plane passes the id
 * and appends nothing itself (its earlier `perRunLoader` did the same job before the package took the id). The cost:
 * every run is a unique Dynamic Worker for billing ($0.002 a day past 1,000 a month, decision 0134 Context), which the
 * eval measures (rule 9); recorded for the decision's amendment.
 */

import { runCode, type CodeRunLimits, type CodeRunResult, type RpcTargetClass, type ToolResult, type WorkerLoaderLike } from '@cofferdam/tools';

import type { Env } from '../env.js';

/** What a run needs of its host besides the sandbox: the functions offered and the one way to call them. */
export interface CodeHost {
  names: readonly string[];
  call(name: string, args: unknown): Promise<ToolResult>;
}

/** Runs one code against a host in a fresh sandbox. The plane's is `loaderExecutor`; the tests pass a fake. */
export interface CodeExecutor {
  run(host: CodeHost, code: string, limits: CodeRunLimits, runId: string): Promise<CodeRunResult>;
}

/** The package's executor over a Worker Loader binding and the runtime's `RpcTarget`; the run's id names its isolate. */
export function loaderExecutor(loader: WorkerLoaderLike, RpcTarget: RpcTargetClass): CodeExecutor {
  return {
    run: (host, code, limits, runId) => runCode({ loader, runId, RpcTarget, names: host.names, call: (name, args) => host.call(name, args) }, code, limits),
  };
}

/** The env's executor, or null when `LOADER` is unbound or the runtime's `RpcTarget` was not passed in. */
export function envCodeExecutor(env: Pick<Env, 'LOADER'>, RpcTarget: RpcTargetClass | null | undefined): CodeExecutor | null {
  if (!env.LOADER || !RpcTarget) return null;
  return loaderExecutor(env.LOADER as unknown as WorkerLoaderLike, RpcTarget);
}
