// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The agent evaluation's Code Mode sandbox (`AGENT_EVAL_CODEMODE=1`; workspace decision 0134 rule 9). Vitest runs in
 * Node, where no Worker Loader binding exists, so the eval's executor is the plane's own (`loaderExecutor`, which
 * passes the run's id to `@cofferdam/tools`' `runCode`: the dispatcher, `maxCalls`, the wall timeout, the scan) with the
 * isolate replaced by an in-process loader that enforces what the real one does:
 *
 *  - the module the executor hands the loader is the one that runs, refused unless its `env` is empty and its
 *    `globalOutbound` is null;
 *  - a fresh `node:vm` context per run: a realm of its own with the language's built-ins only, so `fetch`, `connect`,
 *    `process`, `require`, timers and every host global are absent (a call to `fetch` throws, as with no outbound),
 *    and no state survives a run;
 *  - the code's synchronous start is held to the run's `cpuMs` (vm's `timeout`); past its first `await`, a busy loop is
 *    not cut here (Workers' `cpuMs` would cut it), the one rule this sandbox does not enforce;
 *  - the sandbox sees the dispatcher stub and nothing else; every name it calls is recorded for the eval (invented
 *    names are the ones the dispatcher refuses as `unknown_tool`), with its arguments for the scorer's identifier scan.
 *
 * The real isolate (no network, empty env, timeouts, CPU) is the plane's `wrangler dev` smoke test, not this.
 */

import vm from 'node:vm';

import type { SandboxCode, WorkerLoaderLike } from '@cofferdam/tools';

import { loaderExecutor, type CodeExecutor } from '../../src/codemode/runner.js';

/** What the sandbox saw of one inner call: the name the code called and its arguments as sent. */
export interface SandboxCall {
  name: string;
  args: unknown;
}

/** The runtime's `RpcTarget` in Node: a plain base class (no RPC; the dispatcher is passed by reference). */
class InProcessRpcTarget {}

const IMPORT_LINE = 'import { WorkerEntrypoint } from "cloudflare:workers";';
const EXPORT_LINE = 'export default class CofferdamCode';

/** A Worker Loader that runs the executor's module in a fresh `node:vm` realm, recording every inner call it forwards. */
export function inProcessLoader(onCall: (call: SandboxCall) => void): WorkerLoaderLike {
  return {
    get(_id, getCode) {
      return {
        getEntrypoint() {
          return {
            async evaluate(dispatcher: { call(name: unknown, argsJson: unknown): Promise<string> }) {
              const code: SandboxCode = await getCode();
              if (Object.keys(code.env ?? {}).length > 0 || code.globalOutbound !== null) throw new Error('sandbox_config');
              const source = code.modules[code.mainModule];
              if (typeof source !== 'string' || !source.includes(IMPORT_LINE) || !source.includes(EXPORT_LINE)) throw new Error('sandbox_module');
              const stub = Object.freeze({
                call(name: unknown, argsJson: unknown) {
                  let args: unknown;
                  try {
                    args = typeof argsJson === 'string' ? JSON.parse(argsJson) : null;
                  } catch {
                    args = null;
                  }
                  onCall({ name: typeof name === 'string' ? name : String(name), args });
                  return dispatcher.call(name, argsJson);
                },
              });
              // A fresh realm per run; the module's class and the run's promise are the only things read back.
              const context = vm.createContext({ __dispatcher: stub });
              const timeout = Math.max(1, code.limits?.cpuMs ?? 1_000);
              const body = source.replace(IMPORT_LINE, 'const WorkerEntrypoint = class {};').replace(EXPORT_LINE, 'globalThis.__Entry = class CofferdamCode');
              // A syntax error throws here, as the loader would refuse the module: `runCode` reports it as an error run.
              new vm.Script(body, { filename: code.mainModule }).runInContext(context, { timeout });
              new vm.Script('globalThis.__reply = new globalThis.__Entry().evaluate(globalThis.__dispatcher);').runInContext(context, { timeout });
              return (context as { __reply: Promise<unknown> }).__reply;
            },
          };
        },
      };
    },
  };
}

/** The plane's executor over the in-process loader: the same `runCode`, per-run id and limits as production. */
export function inProcessExecutor(onCall: (call: SandboxCall) => void): CodeExecutor {
  return loaderExecutor(inProcessLoader(onCall), InProcessRpcTarget);
}
