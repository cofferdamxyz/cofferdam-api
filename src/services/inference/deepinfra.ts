// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The second host of the chat's model: DeepInfra runs the same DeepSeek V4.1 Flash 1214 for typed chat and bot runs
 * (workspace decision 0189), with 200 calls at once where Workers AI allows 20 a minute.
 *
 *  - **The host is apart from the model.** `inference.model(op)` keeps answering the pinned Workers AI id; only
 *    `OUTSIDE_OPS` on a model in `DEEPINFRA_MODELS` can go out, and only when the caller says the call may
 *    (`InferenceCall.outside`). A CV, a Vault document, an embedding and a turn that carries facts from the Work Profile
 *    never do.
 *  - **Only through the strict gateway**, so its DLP reads the request before DeepInfra does, and nothing is cached or
 *    logged there. The gateway signs the call with the key stored on it (custom provider `deepinfra`): the plane holds none.
 *  - **The binding's own `fetch`** reaches the gateway's provider path (`/ai-gateway/gateways/<id>/<provider>/<path>`),
 *    pre-authenticated in the account, as Cloudflare's Agents SDK does (`agents` `models/core/transport.ts`). The
 *    binding's `gateway().run` answers `2006` for a custom provider (checked 2026-12-27).
 *  - **Workers AI is the last lane.** Any failure but a DLP block or the caller's own cancel moves the call there once
 *    (`index.ts`), and DeepInfra is skipped for `HOST_REST_MS` after it refuses.
 */

import type { InferenceOp } from './index.js';

export type OutsideHost = 'deepinfra';

/** The ops that may run outside Cloudflare: typed chat and bot runs, never a document or an embedding. */
export const OUTSIDE_OPS: ReadonlySet<InferenceOp> = new Set<InferenceOp>(['chat-tool', 'agent-run', 'agent-browse']);

/** The pinned Workers AI model to DeepInfra's name for the same one; a pin to any other model stays on Workers AI. */
export const DEEPINFRA_MODELS: Readonly<Record<string, string>> = {
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214': 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
};

/** How long DeepInfra has to start a streamed answer (0.9 s median, 2.4 s at p95 on 2026-12-27), before Workers AI is asked. */
export const HOST_START_MS = 8_000;
/** How long a refusing host is left alone. */
export const HOST_REST_MS = 30_000;

const ORIGIN = 'https://workers-binding.ai';
const PATH = 'custom-deepinfra/v1/openai/chat/completions';

/** The `Ai` binding's `fetch`: there at runtime, not in `@cloudflare/workers-types`. */
export interface AiFetch {
  fetch?(input: string, init: RequestInit): Promise<Response>;
}

/** DeepInfra, or the gateway in front of it, gave no answer: the call moves to Workers AI. */
export class HostUnavailable extends Error {
  constructor(readonly status: number) {
    super(`deepinfra answered ${status}`);
    this.name = 'HostUnavailable';
  }
}

/** The gateway's own error, as the binding throws it for a Workers AI call (`isStrictBlock` reads the DLP block's). */
function gatewayError(body: string): Error | null {
  try {
    const j = JSON.parse(body) as { name?: unknown; internalCode?: unknown; message?: unknown };
    if (j.name !== 'AiGatewayError') return null;
    return Object.assign(new Error(`${String(j.internalCode)}: ${String(j.message)}`), { name: 'AiGatewayError' });
  } catch {
    return null;
  }
}

/** The DLP block's code (`services/chat/run.ts` `DLP_BLOCK_CODE`). */
const DLP_BLOCK = '2030:';

/**
 * One call at DeepInfra. Answers what Workers AI's binding answers: a stream of server-sent events, or the JSON.
 * Throws the gateway's DLP block as it is, and `HostUnavailable` for every other refusal. The text never reaches a log.
 */
export async function runDeepInfra(
  ai: AiFetch,
  gateway: string,
  op: InferenceOp,
  model: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  // A stream reports its use only when asked.
  const body = JSON.stringify({ ...input, model, ...(input.stream === true ? { stream_options: { include_usage: true } } : {}) });
  // Called as a method: the binding reads private fields.
  const res = await ai.fetch!(`${ORIGIN}/ai-gateway/gateways/${encodeURIComponent(gateway)}/${PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'cf-aig-skip-cache': 'true',
      'cf-aig-collect-log': 'false',
      'cf-aig-metadata': JSON.stringify({ op }),
    },
    body,
    signal,
  });
  if (!res.ok) {
    const err = gatewayError(await res.text().catch(() => ''));
    if (err?.message.startsWith(DLP_BLOCK)) throw err;
    throw new HostUnavailable(res.status);
  }
  if (input.stream === true) {
    if (!res.body || !res.headers.get('content-type')?.includes('text/event-stream')) throw new HostUnavailable(502);
    return started(res.body as ReadableStream<Uint8Array>);
  }
  const json = (await res.json().catch(() => null)) as { choices?: unknown; usage?: unknown } | null;
  if (!Array.isArray(json?.choices) || json.choices.length === 0) throw new HostUnavailable(502);
  // An answer that reports no use still cost something: priced by its size, never free.
  return json.usage ? json : { ...json, usage: { prompt_tokens: Math.ceil(body.length / 3), completion_tokens: Math.ceil(JSON.stringify(json.choices).length / 4) } };
}

/** Statuses that refuse one request, not every request. */
export const REQUEST_REFUSALS: ReadonlySet<number> = new Set([400, 413, 422]);

/**
 * The stream once its first event is in, nothing of it lost: the caller's window covers the wait. A keep-alive comment is
 * no start; a stream that ends before any event, or whose first one is an error, is a host that gave no answer.
 */
async function started(body: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
  const reader = body.getReader();
  const held: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (value) {
      held.push(value);
      text += decoder.decode(value, { stream: true });
    }
    const first = /^data:[ \t]*(.*)\r?\n/m.exec(text)?.[1];
    if (first !== undefined) {
      if (first === '[DONE]' || isErrorEvent(first)) {
        void reader.cancel().catch(() => {});
        throw new HostUnavailable(502);
      }
      break;
    }
    if (done) throw new HostUnavailable(502);
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = held.shift();
      if (next) return controller.enqueue(next);
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

function isErrorEvent(data: string): boolean {
  try {
    return Boolean((JSON.parse(data) as { error?: unknown } | null)?.error);
  } catch {
    return false;
  }
}

let restUntil = 0;

/** Whether DeepInfra may be asked now. */
export const hostRested = (now: number): boolean => now >= restUntil;

/** DeepInfra refused or did not start: this isolate leaves it alone for a while. */
export function restHost(now: number): void {
  restUntil = now + HOST_REST_MS;
}

/** Forget the rest (tests). */
export function clearHostRest(): void {
  restUntil = 0;
}
