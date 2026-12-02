// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Closed models for the chat evaluation only (workspace decision 0112 rule 8):
 * an `AiBinding`-shaped wrapper over `createRestAi` that sends a third-party
 * model's call to Cloudflare's AI Gateway REST API, billed through Unified
 * Billing, in that model's own request format, and gives `runChat` back the
 * stream it reads from Workers AI. Every `@cf/` model goes on to the Workers AI
 * adapter untouched.
 *
 *   POST …/accounts/<account>/ai/v1/chat/completions   GPT, Gemini
 *   POST …/accounts/<account>/ai/v1/messages           Claude
 *
 * Formats and prices are Cloudflare's model pages of 2026-12-01. Synthetic
 * prompts only. A run refuses a model with no price, and a call whose worst
 * case would pass the run's budget (`FrontierBudget`), before it is sent: the
 * meter rule of decision 0112 rule 11.
 *
 * The prompt cache is left alone on every model (Claude's needs markers the
 * plane does not send), so a cost here is a ceiling on that point.
 */

import { REASONING_MAX_TOKENS } from '../../src/services/chat/run.js';
import type { AiBinding } from '../../src/services/inference/index.js';
import { RestAiError, type RecordedCall, type RestAiOptions, type Usage } from './restAi.js';

export type FrontierFormat = 'messages' | 'chat';

export interface FrontierModel {
  format: FrontierFormat;
  /** USD per million tokens, before Cloudflare's credit fee. */
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

/** The candidates, each marked zero data retention in Cloudflare's catalogue (read 2026-12-01). */
export const FRONTIER_MODELS: Readonly<Record<string, FrontierModel>> = {
  'anthropic/claude-sonnet-5.5': { format: 'messages', input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  'anthropic/claude-opus-5.5': { format: 'messages', input: 4, cachedInput: 0.2, cacheWrite: 5, output: 20 },
  // Prices up to the long-context step, which a chat turn (12,000 characters) never reaches.
  'openai/gpt-6.2-sol': { format: 'chat', input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  // Cloudflare's page names no cache-write price: the input price stands in.
  'google/gemini-4-carbon': { format: 'chat', input: 2, cachedInput: 0.1, cacheWrite: 2, output: 10 },
};

/** Cloudflare adds 5% to the credits it sells (Unified Billing, read 2026-12-01); token prices carry no markup. */
export const CREDIT_FEE = 1.05;

export const isFrontier = (model: string) => !model.startsWith('@cf/');

export interface FrontierUsage extends Usage {
  /** Input tokens written to the provider's cache, billed apart (Claude). */
  cache_write_tokens?: number;
}

/** What a call cost, credit fee included; null for a model with no price. */
export function frontierCostUsd(model: string, usage: FrontierUsage): number | null {
  const m = FRONTIER_MODELS[model];
  if (!m) return null;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const written = usage.cache_write_tokens ?? 0;
  const fresh = Math.max(0, (usage.prompt_tokens ?? 0) - cached - written);
  return ((fresh * m.input + cached * m.cachedInput + written * m.cacheWrite + (usage.completion_tokens ?? 0) * m.output) / 1e6) * CREDIT_FEE;
}

/** One run's money: a call reserves its worst case first, and settles to what it reported. A call that reports nothing keeps its reservation. */
export class FrontierBudget {
  private spent = 0;
  constructor(readonly limitUsd: number) {
    if (!(limitUsd > 0)) throw new Error('the frontier budget must be a positive number of dollars');
  }
  get spentUsd(): number {
    return this.spent;
  }
  reserve(model: string, inputChars: number, maxTokens: number): { settle: (usage?: FrontierUsage) => void; release: () => void } {
    // Two characters a token is more tokens than any of the three languages takes.
    const worst = frontierCostUsd(model, { prompt_tokens: Math.ceil(inputChars / 2), completion_tokens: maxTokens });
    if (worst === null) throw new Error(`no price for ${model}: refused before the call`);
    if (this.spent + worst > this.limitUsd) {
      throw new Error(`frontier budget: ${model} could cost $${worst.toFixed(4)} and $${(this.limitUsd - this.spent).toFixed(4)} of $${this.limitUsd} is left`);
    }
    this.spent += worst;
    let open = true;
    const close = (usd: number) => {
      if (!open) return;
      open = false;
      this.spent += usd - worst;
    };
    return {
      settle: (usage) => close(usage?.prompt_tokens != null && usage.completion_tokens != null ? frontierCostUsd(model, usage)! : worst),
      release: () => close(0),
    };
  }
}

interface SeamInput {
  messages: { role: string; content: string }[];
  stream?: boolean;
  max_completion_tokens?: number;
  reasoning_effort?: string;
}

/** The seam's reasoning input (`runChat`'s `reasoningInput`) in a model's own format. */
export function frontierRequest(model: string, input: SeamInput): { path: string; body: Record<string, unknown>; maxTokens: number } {
  const spec = FRONTIER_MODELS[model];
  if (!spec) throw new Error(`no price for ${model}: refused before the call`);
  const cap = input.max_completion_tokens ?? REASONING_MAX_TOKENS;
  const effort = input.reasoning_effort ?? 'low';
  if (spec.format === 'messages') {
    // The Messages API takes the system text apart, and its effort beside adaptive thinking.
    const system = input.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const body = {
      model,
      max_tokens: cap,
      ...(system ? { system } : {}),
      messages: input.messages.filter((m) => m.role !== 'system').map(({ role, content }) => ({ role, content })),
      thinking: { type: 'adaptive' },
      output_config: { effort },
      stream: true,
    };
    return { path: 'messages', body, maxTokens: cap };
  }
  const body = {
    model,
    messages: input.messages.map(({ role, content }) => ({ role, content })),
    max_completion_tokens: cap,
    reasoning_effort: effort,
    stream: true,
    stream_options: { include_usage: true },
  };
  return { path: 'chat/completions', body, maxTokens: cap };
}

/** What one provider event says, in the seam's terms. */
interface Read {
  text?: string;
  usage?: FrontierUsage;
  finish?: string;
  error?: string;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** A reader of one call's events, for its format; the Messages API's input count arrives first and its output count last. */
export function frontierReader(format: FrontierFormat): (event: Record<string, any>) => Read {
  if (format === 'chat') {
    return (e) => {
      if (e.error) return { error: String(e.error.message ?? e.error.code ?? 'error') };
      const choice = e.choices?.[0];
      const u = e.usage;
      let usage: FrontierUsage | undefined;
      if (u && typeof u === 'object') {
        const prompt = num(u.prompt_tokens);
        const completion = num(u.completion_tokens);
        const total = num(u.total_tokens);
        // Reasoning is billed as output: a provider that leaves it out of completion_tokens still has it in the total.
        const out = prompt != null && total != null ? Math.max(completion ?? 0, total - prompt) : completion;
        const cached = num(u.prompt_tokens_details?.cached_tokens);
        const written = num(u.prompt_tokens_details?.cache_write_tokens);
        usage = {
          ...(prompt != null ? { prompt_tokens: prompt } : {}),
          ...(out != null ? { completion_tokens: out } : {}),
          ...(cached != null ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
          ...(written != null ? { cache_write_tokens: written } : {}),
        };
      }
      return {
        ...(typeof choice?.delta?.content === 'string' && choice.delta.content ? { text: choice.delta.content } : {}),
        ...(usage ? { usage } : {}),
        ...(typeof choice?.finish_reason === 'string' ? { finish: choice.finish_reason } : {}),
      };
    };
  }
  let usage: FrontierUsage = {};
  return (e) => {
    switch (e.type) {
      case 'message_start': {
        const u = e.message?.usage ?? {};
        const cached = num(u.cache_read_input_tokens) ?? 0;
        const written = num(u.cache_creation_input_tokens) ?? 0;
        usage = {
          prompt_tokens: (num(u.input_tokens) ?? 0) + cached + written,
          prompt_tokens_details: { cached_tokens: cached },
          cache_write_tokens: written,
        };
        return {};
      }
      case 'content_block_delta':
        return e.delta?.type === 'text_delta' && typeof e.delta.text === 'string' ? { text: e.delta.text } : {};
      case 'message_delta': {
        const out = num(e.usage?.output_tokens);
        if (out != null) usage = { ...usage, completion_tokens: out };
        return { ...(out != null ? { usage } : {}), ...(typeof e.delta?.stop_reason === 'string' ? { finish: e.delta.stop_reason } : {}) };
      }
      case 'error':
        return { error: String(e.error?.message ?? e.error?.type ?? 'error') };
      default:
        return {};
    }
  };
}

const encoder = new TextEncoder();
const sse = (v: unknown) => encoder.encode(`data: ${JSON.stringify(v)}\n\n`);

/**
 * A provider's event stream as the OpenAI-style chunks `sseJson` reads. The
 * first event and every event without text still sends an empty delta, so the
 * turn's 15 s first-byte window sees a model that is thinking as alive, as it
 * does DeepSeek's reasoning chunks.
 */
function seamStream(body: ReadableStream<Uint8Array>, read: (e: Record<string, any>) => Read, done: (r: { usage?: FrontierUsage; chars: number; finish?: string; aborted: boolean }) => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let usage: FrontierUsage | undefined;
  let chars = 0;
  let finish: string | undefined;
  let settled = false;
  const settle = (aborted: boolean) => {
    if (settled) return;
    settled = true;
    done({ usage, chars, finish, aborted });
  };
  /** Passes on the buffer's whole events; whether there was one. */
  const scan = (final: boolean, out: ReadableStreamDefaultController<Uint8Array>): boolean => {
    let nl: number;
    let sent = false;
    while ((nl = buffer.indexOf('\n')) >= 0 || (final && buffer)) {
      const line = (nl >= 0 ? buffer.slice(0, nl) : buffer).trim();
      buffer = nl >= 0 ? buffer.slice(nl + 1) : '';
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let event: Record<string, any>;
      try {
        event = JSON.parse(data);
      } catch {
        continue; // a line that is not JSON
      }
      const r = read(event);
      if (r.error) throw new Error(`the model's stream failed: ${r.error.slice(0, 300)}`);
      usage = r.usage ? { ...usage, ...r.usage } : usage;
      finish = r.finish ?? finish;
      chars += r.text?.length ?? 0;
      out.enqueue(sse({ choices: [{ delta: { content: r.text ?? '' } }], ...(r.usage ? { usage } : {}) }));
      sent = true;
    }
    return sent;
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // A chunk can end mid-event, and a pull that enqueues nothing is not called again: read on until one does.
        for (;;) {
          const { value, done: end } = await reader.read();
          if (value) buffer += decoder.decode(value, { stream: true });
          const sent = scan(Boolean(end), controller);
          if (end) {
            settle(false);
            controller.close();
          }
          if (sent || end) return;
        }
      } catch (err) {
        settle(true);
        controller.error(err);
        await reader.cancel(err).catch(() => {});
      }
    },
    async cancel(reason) {
      settle(true);
      await reader.cancel(reason).catch(() => {});
    },
  });
}

export interface FrontierOptions extends RestAiOptions {
  /** The evaluation's own AI Gateway; a third-party call without one would create the account's `default` gateway, logs on. */
  gatewayId: string;
  budget: FrontierBudget;
}

/** `rest` for `@cf/` models, the AI Gateway REST API for the candidates above. */
export function withFrontier(rest: AiBinding, opts: FrontierOptions): AiBinding {
  if (!opts.gatewayId) throw new Error('a third-party model needs the evaluation gateway (CHAT_EVAL_GATEWAY)');
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(opts.accountId)}/ai/v1/`;
  const run = async (model: string, input: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
    if (!isFrontier(model)) return rest.run(model as never, input as never, options as never);
    const req = frontierRequest(model, input as unknown as SeamInput);
    const body = JSON.stringify(req.body);
    const hold = opts.budget.reserve(model, body.length, req.maxTokens);
    const t0 = now();
    const record = (fields: Partial<RecordedCall>) =>
      opts.onCall?.({ model, stream: true, inputChars: body.length, ms: now() - t0, status: 0, aborted: false, outputChars: 0, ...fields });
    let res: Response;
    try {
      res = await doFetch(base + req.path, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.token}`,
          'Content-Type': 'application/json',
          'cf-aig-gateway-id': opts.gatewayId,
          'cf-aig-collect-log': 'false',
          'cf-aig-skip-cache': 'true',
        },
        body,
        signal: options?.signal,
      });
    } catch (err) {
      // It may have reached the provider: the reservation stands.
      hold.settle();
      const aborted = options?.signal?.aborted === true;
      record({ status: aborted ? 'aborted' : 'network', aborted });
      throw err;
    }
    const ms = now() - t0;
    if (!res.ok || !res.body) {
      hold.release();
      const json = (await res.json().catch(() => null)) as { errors?: { message?: string }[]; error?: { message?: string } | string } | null;
      const detail = json?.errors?.map((e) => e?.message ?? '').filter(Boolean).join('; ') || (typeof json?.error === 'string' ? json.error : json?.error?.message) || '';
      record({ ms, status: res.status });
      throw new RestAiError(model, res.status, detail.slice(0, 300));
    }
    return seamStream(res.body, frontierReader(FRONTIER_MODELS[model]!.format), ({ usage, chars, finish, aborted }) => {
      hold.settle(usage);
      record({ ms, streamMs: now() - t0, status: res.status, aborted, usage, outputChars: chars, ...(finish ? { finish } : {}) });
    });
  };
  return { run } as unknown as AiBinding;
}

/** `ai` with one model's replies, reasoning included, capped at `maxTokens` instead of the turn's `REASONING_MAX_TOKENS` (open and closed alike). */
export function withMaxTokens(ai: AiBinding, model: string, maxTokens: number): AiBinding {
  const run = (m: string, input: Record<string, unknown>, options?: unknown) =>
    ai.run(m as never, (m === model && 'max_completion_tokens' in input ? { ...input, max_completion_tokens: maxTokens } : input) as never, options as never);
  return { run } as unknown as AiBinding;
}
