// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The inference seam (workspace `docs/product/engine.md`, "Inference seam and
 * gateways"): every Workers AI call on the plane goes through `createInference`,
 * and `test/inference.test.ts` fails the build if `env.AI` is used anywhere
 * else.
 *
 * An op class names what a call is for. Its model is a pin: the `AI_PINS` KV
 * key `model:<op>` when that namespace is bound, else the op's variable
 * (decision 0037's `CHAT_*_MODEL`), else the default below, so a model swap is
 * one key and no deploy. KV pins are read through a one-minute cache.
 *
 * Every call carries the op as a Workers AI tag, which splits usage per op in
 * the dashboard. With `AI_GATEWAY_ID` set, calls go through that gateway with
 * its cache skipped and no gateway log kept (`collectLog: false`), because
 * these ops see user text (the strict gateway, DLP in Block mode). The ops
 * that carry a whole document the user opted to send (`DOCUMENT_OPS`) go
 * through `AI_GATEWAY_DOCUMENTS_ID` instead when it is set, a gateway with the
 * same no-log, no-cache settings and no DLP, since the document's own name
 * and phone must reach the model (decision 0021 (h), amended 2026-10-29;
 * infra/ai-gateways.json). A timeout covers each call
 * until the model answers, or until a stream starts; the caller's signal
 * cancels it at any time, stream included.
 */

import {
  DEEPINFRA_MODELS,
  HOST_START_MS,
  HostUnavailable,
  hostRested,
  OUTSIDE_OPS,
  REQUEST_REFUSALS,
  restHost,
  runDeepInfra,
  type AiFetch,
  type OutsideHost,
} from './deepinfra.js';

/** What a call is for. Tags allow letters, digits and `: - . / @`, so op ids use dashes. */
export type InferenceOp =
  | 'chat-router'
  | 'chat-action'
  | 'chat-answer'
  | 'chat-long'
  | 'chat-reasoning'
  | 'work-classify'
  | 'work-extract'
  | 'work-extract-fallback'
  | 'work-intent'
  | 'work-embed'
  | 'work-embed-cloud'
  | 'work-adjudicate'
  | 'work-pivot'
  | 'work-decide'
  | 'work-parse'
  | 'work-document'
  | 'work-job-profile'
  | 'agent-run'
  | 'agent-browse'
  | 'chat-tool'
  | 'chat-speak';

export type InferenceModelVar =
  | 'CHAT_ROUTER_MODEL'
  | 'CHAT_ACTION_MODEL'
  | 'CHAT_ANSWER_MODEL'
  | 'CHAT_LONG_MODEL'
  | 'CHAT_REASONING_MODEL'
  | 'WORK_CLASSIFY_MODEL'
  | 'WORK_EXTRACT_MODEL'
  | 'WORK_EXTRACT_FALLBACK_MODEL'
  | 'WORK_INTENT_MODEL'
  | 'WORK_EMBED_MODEL'
  | 'WORK_EMBED_CLOUD_MODEL'
  | 'WORK_ADJUDICATE_MODEL'
  | 'WORK_PIVOT_MODEL'
  | 'WORK_PARSE_MODEL'
  | 'WORK_DOCUMENT_MODEL'
  | 'WORK_DECIDE_MODEL'
  | 'WORK_JOB_PROFILE_MODEL'
  | 'AGENT_RUN_MODEL'
  | 'AGENT_BROWSE_MODEL'
  | 'CHAT_TOOL_MODEL'
  | 'CHAT_TOOL_ORDINARY_MODEL'
  | 'CHAT_SPEAK_MODEL'
  | 'CHAT_SPEAK_ES_MODEL';

/**
 * A second model on the same op: the chat's tool step runs one op, `chat-tool`, on the user's tier (decision 0134 rule
 * 5 (b)), DeepSeek in Thinking and Gemma in Ordinary; a spoken reply runs one op, `chat-speak`, on the reply's
 * language (decision 0135 rule 10), Aura-2's English model and its `es` variant. The variant's pin is the KV key
 * `model:<op>:<variant>`, else its variable, else its default; the call keeps the op's tag, gateway and timeout.
 */
export type InferenceVariant = 'ordinary' | 'es';

export interface OpSpec {
  /** The model when neither KV nor the environment pins one. */
  model: string;
  /** The environment variable that pins it. */
  envVar: InferenceModelVar;
  /** Until the model answers; for a stream, until it starts. */
  timeoutMs: number;
  /** The op's other models, by variant (`chat-tool`'s Ordinary). */
  variants?: Partial<Record<InferenceVariant, { model: string; envVar: InferenceModelVar }>>;
}

export const OPS: Record<InferenceOp, OpSpec> = {
  // clef-flash answered in 0.5-0.9 s warm and 1.5 s cold from the Mac; 1.9 and 3.5 s on the deployed plane (2026-10-17).
  'chat-router': { model: '@cf/cloudflare/clef-flash', envVar: 'CHAT_ROUTER_MODEL', timeoutMs: 6_000 },
  // gemma-4 fills the action fields as well as glm-4.7-flash and stays near 1 s;
  // glm-4.7-flash spiked to 7-11 s on the same call (checked 2026-10-17).
  'chat-action': { model: '@cf/google/gemma-4-26b-a4b-it', envVar: 'CHAT_ACTION_MODEL', timeoutMs: 6_000 },
  'chat-answer': { model: '@cf/google/gemma-4-26b-a4b-it', envVar: 'CHAT_ANSWER_MODEL', timeoutMs: 15_000 },
  // glm-5.3-flash took 1.8-2.9 s to its first token and 7-20 s in all on long
  // answers, gemma-4 0.5-1.0 s and 4-7 s for as much text (2026-10-17).
  'chat-long': { model: '@cf/google/gemma-4-26b-a4b-it', envVar: 'CHAT_LONG_MODEL', timeoutMs: 30_000 },
  // The Thinking tier (decision 0047, amended 2026-10-21): DeepSeek V4.1 Flash at
  // low reasoning effort gave its first word in 3.7 s median and 8.1 s at worst
  // over 27 evaluation answers, where GLM-5.3 ran 4.6 s median with eight of 28
  // past 10 s (up to 44 s), at a third of the cost (2026-10-21). The wait to the
  // first byte is still seconds, so the app shows a thinking state meanwhile;
  // each model stalled once in 28 with nothing by this window, so the turn
  // retries once (`chat/run.ts`, `REASONING_FIRST_TRY_MS`).
  'chat-reasoning': { model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017', envVar: 'CHAT_REASONING_MODEL', timeoutMs: 45_000 },
  // Cofferdam Work, the cloud executor (workspace decisions 0020 and 0021,
  // `services/work/`). The document type, read by Clef from de-identified
  // blocks (decision 0021 (d)); clef-flash answered in 1.2 s from the Mac.
  'work-classify': { model: '@cf/cloudflare/clef-flash', envVar: 'WORK_CLASSIFY_MODEL', timeoutMs: 6_000 },
  // One block's fields, for the opt-in benchmarks only since its route was retired (2026-12-11). Gemma 4 26B with its
  // thinking off since that day (the founder: llama is retired): on the 54 synthetic CV blocks 100% of single fields
  // against llama-3.3-70b's 78% (job titles 100% against 18.5%), $0.00022 a CV against $0.00089
  // (test/work-eval/report-2026-12-12-4.md). The adapter follows the pinned model's family.
  'work-extract': { model: '@cf/google/gemma-4-26b-a4b-it', envVar: 'WORK_EXTRACT_MODEL', timeoutMs: 20_000 },
  // When the primary fails or answers out of shape (decision 0020); it reasons before answering, so it waits longer.
  'work-extract-fallback': { model: '@cf/openai/gpt-oss-120b', envVar: 'WORK_EXTRACT_FALLBACK_MODEL', timeoutMs: 30_000 },
  // A hirer's sentence into the intent's fields (S5): once per vacancy, its own pin and meter.
  // Gemma 4 26B with its thinking off since 2026-12-11 (the founder: Gemma 4 for ordinary work, DeepSeek for thinking;
  // llama is retired): on the 23 hirer sentences 23 answered and 99.3% of fields right, as DeepSeek V4.1 Flash with
  // reasoning off, at $0.00005 a call against $0.00008 (1.7 s median against 0.7 s); llama-3.3-70b read 13% of the
  // tasks (it wrote "Greek" or nothing for the sample sink job). test/work-eval/report-2026-12-12{,-2,-3}.md.
  'work-intent': { model: '@cf/google/gemma-4-26b-a4b-it', envVar: 'WORK_INTENT_MODEL', timeoutMs: 15_000 },
  // The token registry (S3, decision 0018): embeddings for retrieve-then-choose
  // (bge-m3 answered two short labels in 0.7 s from the Mac), Clef's choice
  // in the τ band, and the pivot, the fallback that reads a string Clef left
  // (free text by nature, validated as a pivot). The index pins its embedding model:
  // a change of `work-embed` is a re-embed migration, never a quiet swap.
  // The pivot is DeepSeek V4.1 Flash since the founder's rulings of 2026-10-31 ("a few cents is not worth if the
  // profile is wrong", then the cheapest setting that reads as well): reasoning off, shown the nearest candidates and a
  // second list by the English title's words, it read 33 of the 39 locale cases right in a median 3.8 s, 28 s at most;
  // low and high reasoning read no better and timed out more (`work/registry.ts` `PIVOT_EFFORT`, `fallbackFind`).
  // WORK_PIVOT_MODEL set to llama-3.3-70b gives back the JSON-mode naming without candidates.
  // Since the v2 switch (2026-10-30, workspace decision 0068): EmbeddingGemma 2's LiteRT-LM file, the indexes' generation,
  // which the phone runs (`work/registry.ts` EMBEDDINGGEMMA_2_LITERT, `CLIENT_EMBED_MODELS`) and the plane embeds for
  // through `work-embed-cloud` below (decision 0084); τ and the tier-2 floor follow this pin. The default matches
  // the var, so a dropped WORK_EMBED_MODEL never sends bge-m3's 1,024 dimensions at a 768-dimension index.
  'work-embed': { model: 'litertlm:litert-community/embeddinggemma-2-text-270m-litert-lm:embeddinggemma-2-text-270m.litertlm', envVar: 'WORK_EMBED_MODEL', timeoutMs: 10_000 },
  // Cofferdam Cloud's embedder under the v2 pin (workspace decision 0084): Workers AI's EmbeddingGemma 2, which stands in
  // for the phone's LiteRT-LM file when a request carries no vector (`work/registry.ts` PLANE_STAND_INS, measured in
  // `test/work-eval/cloud-embed-2026-11-13.md`). `embedTexts` runs it only when this pin is the stand-in the pinned
  // generation names, so pinning another model here fails closed instead of mixing an unmeasured model into the index.
  'work-embed-cloud': { model: '@cf/google/embeddinggemma-2', envVar: 'WORK_EMBED_CLOUD_MODEL', timeoutMs: 10_000 },
  'work-adjudicate': { model: '@cf/cloudflare/clef-flash', envVar: 'WORK_ADJUDICATE_MODEL', timeoutMs: 6_000 },
  'work-pivot': { model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017', envVar: 'WORK_PIVOT_MODEL', timeoutMs: 20_000 },
  // The finalist decision (S8, workspace decision 0069): Clef, not flash, as the founder ruled on 2026-10-28.
  'work-decide': { model: '@cf/cloudflare/clef', envVar: 'WORK_DECIDE_MODEL', timeoutMs: 8_000 },
  // The whole-CV parse (`POST /v1/work/parse`, decision 0021): DeepSeek V4.1 Flash alone, the founder's pin of 2026-10-28
  // (evening) after the real-resume benchmark, where it read titles at 98% and every date in about 5 s for $0.0013 a resume.
  'work-parse': { model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017', envVar: 'WORK_PARSE_MODEL', timeoutMs: 60_000 },
  // A Vault document's text read into the generic document schema (`POST /v1/work/document`, workspace decision 0081, item 3):
  // the parse's model and settings on nine short fields, so a shorter wait (`work/document.ts`, a 40 s budget with its retry).
  'work-document': { model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017', envVar: 'WORK_DOCUMENT_MODEL', timeoutMs: 30_000 },
  // A hirer's request read into a job profile in the work profile's shape (the founder's flow of 2026-10-30,
  // `services/work/jobProfile.ts`): a reasoning model, since the reading translates regional titles with the
  // request as context. DeepSeek V4.1 Flash read all twelve hard regional titles of the locale fixture right when
  // told the worker's country, at low effort, where llama-3.3-70b read two (the probe of 2026-10-30). The effort
  // follows the request's length (`jobProfile.ts` `effortFor`): low for a short request, where it read regional titles
  // a little better, off for a pasted vacancy, where low matched no better at five times the time.
  'work-job-profile': { model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017', envVar: 'WORK_JOB_PROFILE_MODEL', timeoutMs: 45_000 },
  // One step of an agent's run (workspace decision 0133 rules 5 to 7; `services/agents/run.ts`): DeepSeek V4.1 Flash's
  // 1214 snapshot at low effort, with the plane's read tools offered. Pinned ahead of the Thinking tier, which stays on
  // 1017 until Cloudflare aliases 1017 to 1214 on 2026-12-28. Not a document op, so it goes through the strict gateway,
  // whose DLP is the second shield on an instruction the person typed. The Thinking tier's window.
  'agent-run': { model: '@cf/deepseek-ai/deepseek-v4.1-flash-1214', envVar: 'AGENT_RUN_MODEL', timeoutMs: 45_000 },
  // One step of a browsing run (workspace decision 0136 C1.1, proposed; reached only while `COMPUTER_USE` is "on" and
  // the bot opted in): the same 1214 snapshot as `agent-run` ("-1017 was not trained for this"), its own `max_tokens`
  // (`services/browse/agentBrowse.ts` `AGENT_BROWSE_MAX_TOKENS`) and the same 45 s, through the strict gateway, whose
  // DLP reads the page text the step carries. A pin to any other model turns browsing off for the run (`BROWSE_MODELS`).
  'agent-browse': { model: '@cf/deepseek-ai/deepseek-v4.1-flash-1214', envVar: 'AGENT_BROWSE_MODEL', timeoutMs: 45_000 },
  // One step of the hosted chat's tool step on a `lookup` turn (workspace decision 0134 rule 5 (b), phase 2;
  // `services/chat/run.ts`): the agents' loop with the person's read tools, on the user's tier. Thinking: DeepSeek V4.1
  // Flash 1214 at low effort, as `agent-run`. Ordinary (the `ordinary` variant): Gemma 4 26B with its thinking off, on
  // a restricted read step (at most two calls, the three `my_*` reads; question 5). Through the strict gateway, cache
  // skipped and no log kept, like every chat op. A step waits less than an agent's: the person is waiting on the turn.
  'chat-tool': {
    model: '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
    envVar: 'CHAT_TOOL_MODEL',
    timeoutMs: 20_000,
    variants: { ordinary: { model: '@cf/google/gemma-4-26b-a4b-it', envVar: 'CHAT_TOOL_ORDINARY_MODEL' } },
  },
  // One sentence of a spoken reply (`POST /v1/chat/speak`, workspace decision 0135 rules 10 and 11): Deepgram's Aura-2,
  // English here and Spanish as the `es` variant; Portuguese has no Aura voice and the phone speaks it. Through the
  // strict gateway like every chat op (the reply's text, gated again on the phone). Aura-2 gave its first byte in
  // 0.5 to 1.2 s on 2026-12-14 and generates at about real time, so the window covers the stream's start only.
  'chat-speak': {
    model: '@cf/deepgram/aura-2-en',
    envVar: 'CHAT_SPEAK_MODEL',
    timeoutMs: 5_000,
    variants: { es: { model: '@cf/deepgram/aura-2-es', envVar: 'CHAT_SPEAK_ES_MODEL' } },
  },
};

/**
 * Workers AI prices in US dollars per million tokens, input and output, for
 * the chat meter (`services/chatUsageStore.ts`). Read 2026-10-17, checked 2026-10-20 and 2026-10-21 (DeepSeek) against the Workers AI pricing page (workspace
 * `docs/product/engine.md`, Cost and latency); re-check when a pin moves.
 * Clef bills input only. A dollar per million tokens is a millionth of a
 * dollar per token, so `tokens × price` is already in micro-dollars. Cached
 * input is cheaper on the reasoning models ($0.006 / M on DeepSeek V4.1 Flash,
 * $0.26 / M on `glm-5.3`, $0.03 / M on `glm-5.3-flash`), which the meter sees
 * through the neurons a model reports: these rates price a call only when its
 * model reported none (`services/chatUsageStore.ts`, `usageDelta`). `cachedInput`,
 * where given, prices the cached prompt tokens a call reports
 * (`prompt_tokens_details.cached_tokens`) when it reported no neurons; only the
 * agents' meter reads it (`services/agents/run.ts`, `callMicroUsd`).
 */
export const MODEL_PRICES: Record<string, { input: number; output: number; cachedInput?: number }> = {
  '@cf/google/gemma-4-26b-a4b-it': { input: 0.1, output: 0.3 },
  '@cf/cloudflare/clef-flash': { input: 0.038, output: 0 },
  // The Thinking tier's model (workspace decision 0047, amended 2026-10-21); read 2026-10-21.
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': { input: 0.3, output: 1.2 },
  // Its 1214 snapshot, the agents' model (`agent-run`), at the same prices; 1017 is aliased to it on 2026-12-28.
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214': { input: 0.3, output: 1.2, cachedInput: 0.006 },
  // The Thinking tier's model until 2026-10-21, kept for a pin; read 2026-10-20.
  '@cf/zai-org/glm-5.3': { input: 1.4, output: 4.4 },
  '@cf/zai-org/glm-5.3-flash': { input: 0.15, output: 0.5 },
  '@cf/zai-org/glm-4.7-flash': { input: 0.06, output: 0.4 },
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { input: 0.293, output: 2.253 },
  // Cofferdam Work (read 2026-10-24 on the Workers AI pricing page). Clairic
  // and Clef bill input only; Clairic counts its field schema as input
  // (about 1,000 tokens of a block's 1,350 on 2026-10-24).
  '@cf/cloudflare/clairic': { input: 0.1, output: 0 },
  '@cf/cloudflare/clef': { input: 0.24, output: 0 },
  '@cf/openai/gpt-oss-120b': { input: 0.35, output: 0.75 },
  // Embeddings bill input only; bge-m3 also reports neurons, which the Work meter prefers.
  '@cf/baai/bge-m3': { input: 0.012, output: 0 },
  // EmbeddingGemma (decision 0067, rule 7) reports neither usage nor neurons, so every call is priced
  // here; Cloudflare's pricing page did not list it on 2026-10-26, so this is bge-m3's rate as a stand-in.
  '@cf/google/embeddinggemma-300m': { input: 0.012, output: 0 },
  // Cofferdam Cloud's embedder under the v2 pin (workspace decision 0084), read 2026-11-12: $0.0017 per million input
  // tokens (154 neurons a million). It reports neurons, which the Work meter prefers; this row prices a call that did not.
  '@cf/google/embeddinggemma-2': { input: 0.0017, output: 0 },
  // Aura-2's voices (workspace decision 0135 rule 10), read 2026-12-15 on their model pages: $0.03 per 1,000 characters,
  // input only. The input unit is a character, not a token: $30 a million characters, so `characters × 30` is
  // micro-dollars (`routes/speak.ts` prices a sentence before the call).
  '@cf/deepgram/aura-2-en': { input: 30, output: 0 },
  '@cf/deepgram/aura-2-es': { input: 30, output: 0 },
  // Gemini TTS on Vertex (workspace decision 0137), priced per character like Aura: Google bills 25 audio tokens a
  // second of speech (Flash-Lite TTS US$12 a million from 2027-01-01, Flash TTS US$18; read 2026-12-16, preview rows),
  // and speech runs about 14.5 characters a second (measured 2026-12-15), so about 1.72 audio tokens a character:
  // 21 and 31 micro-dollars a character, the 2027 rates (until 2026-12-31 they are half). The text's input tokens
  // (US$1 a million) are under a micro-dollar a sentence and left out.
  'google/gemini-3.8-flash-lite-tts': { input: 21, output: 0 },
  'google/gemini-3.8-flash-tts': { input: 31, output: 0 },
};

const unpriced = new Set<string>();

/**
 * The estimated cost of a call in millionths of a dollar, rounded to an
 * integer. A model missing from `MODEL_PRICES` prices at zero and logs
 * `chat_price_unknown` once per isolate.
 */
export function modelCostMicroUsd(
  model: string,
  tokensIn: number,
  tokensOut: number,
  log: (fields: Record<string, unknown>) => void = (f) => console.log(JSON.stringify(f)),
): number {
  const price = MODEL_PRICES[model];
  if (!price) {
    if (!unpriced.has(model)) {
      unpriced.add(model);
      log({ event: 'chat_price_unknown', model });
    }
    return 0;
  }
  return Math.round(Math.max(0, tokensIn) * price.input + Math.max(0, tokensOut) * price.output);
}

/** Forget which unknown models were already logged (tests). */
export function clearUnpricedModels(): void {
  unpriced.clear();
}

export interface InferenceEnv extends Partial<Record<InferenceModelVar, string>> {
  AI?: Ai;
  /** Model pins, `model:<op>`; optional until the namespace is created. */
  AI_PINS?: KVNamespace;
  /** The strict AI Gateway; unset, calls go straight to Workers AI. */
  AI_GATEWAY_ID?: string;
  /** The documents gateway for `DOCUMENT_OPS`; unset, they take the strict one. */
  AI_GATEWAY_DOCUMENTS_ID?: string;
  /** Exactly `deepinfra`: typed chat and bot runs may go there first (`deepinfra.ts`); anything else is Workers AI alone. */
  CHAT_HOST?: string;
}

/**
 * Ops that carry a whole document the user opted to send, which DLP must not read: the CV's parse, and a Vault
 * document's reading, whose own number the strict gateway's DLP would block (workspace decision 0081, item 3); and
 * Cofferdam Cloud's embeddings of a listing's claims and text or a hirer's task (workspace decision 0084), the same
 * strings the request already carries, which a licence number in a certificate's name must not make DLP refuse.
 */
export const DOCUMENT_OPS: ReadonlySet<InferenceOp> = new Set<InferenceOp>(['work-parse', 'work-document', 'work-embed-cloud']);

/** The gateway an op's call goes through, or null for a direct call. */
export function gatewayFor(env: Pick<InferenceEnv, 'AI_GATEWAY_ID' | 'AI_GATEWAY_DOCUMENTS_ID'>, op: InferenceOp): string | null {
  if (DOCUMENT_OPS.has(op) && env.AI_GATEWAY_DOCUMENTS_ID) return env.AI_GATEWAY_DOCUMENTS_ID;
  return env.AI_GATEWAY_ID ?? null;
}

export interface InferenceCall {
  /** Cancels the call at any time, a started stream included. */
  signal?: AbortSignal;
  /** Overrides the op's timeout for this call (a first router attempt waits less, then retries). */
  timeoutMs?: number;
  /** The op's variant model (`chat-tool`'s `ordinary`); absent or unknown to the op, its own model. */
  variant?: InferenceVariant;
  /**
   * The call may leave Cloudflare for the second host (`deepinfra.ts`), when one is set and the op is among
   * `OUTSIDE_OPS`. Absent, `CreateInferenceOptions.outside`, which is false: a caller has to say so.
   */
  outside?: boolean;
}

export interface Inference {
  run(op: InferenceOp, input: Record<string, unknown>, call?: InferenceCall): Promise<unknown>;
  /** The model an op (or its variant) runs on now. */
  model(op: InferenceOp, variant?: InferenceVariant): Promise<string>;
}

export class InferenceTimeout extends Error {
  constructor(
    readonly op: InferenceOp,
    readonly ms: number,
  ) {
    super(`${op} gave no answer within ${ms} ms`);
    this.name = 'InferenceTimeout';
  }
}

/** Workers AI's `run`, as the seam calls it, and the binding's `fetch` for the second host; tests pass a fake. */
export type AiBinding = Pick<Ai, 'run'> & AiFetch;

const PIN_TTL_MS = 60_000;
const pinCache = new Map<string, { model: string; until: number }>();

/** Forget cached KV pins (tests). */
export function clearPinCache(): void {
  pinCache.clear();
}

export async function resolveModel(env: InferenceEnv, op: InferenceOp, now = Date.now(), variant?: InferenceVariant): Promise<string> {
  const spec = OPS[op];
  const v = variant ? spec.variants?.[variant] : undefined;
  const fallback = v ? env[v.envVar] || v.model : env[spec.envVar] || spec.model;
  if (!env.AI_PINS) return fallback;
  const key = v ? `model:${op}:${variant}` : `model:${op}`;
  const hit = pinCache.get(key);
  if (hit && hit.until > now) return hit.model;
  let model = fallback;
  try {
    const pinned = (await env.AI_PINS.get(key, { cacheTtl: 60 }))?.trim();
    if (pinned) model = pinned;
  } catch {
    // An unreadable pin keeps the call on the environment's model.
  }
  pinCache.set(key, { model, until: now + PIN_TTL_MS });
  return model;
}

/**
 * The second host typed chat and bot runs may take: `deepinfra` when `CHAT_HOST` says exactly that, else none. No strict
 * gateway, no second host: DeepInfra is reached only behind that gateway's DLP.
 */
export function outsideHostOf(env: Pick<InferenceEnv, 'CHAT_HOST' | 'AI_GATEWAY_ID'>): OutsideHost | null {
  return env.AI_GATEWAY_ID && env.CHAT_HOST === 'deepinfra' ? 'deepinfra' : null;
}

/** The per-call options: the op tag, the gateway when set, and the cancel signal. */
export function aiOptions(env: InferenceEnv, op: InferenceOp, signal: AbortSignal): Record<string, unknown> {
  const options: Record<string, unknown> = { tags: ['cofferdam-api', `op:${op}`], signal };
  const gateway = gatewayFor(env, op);
  if (gateway) {
    options.gateway = { id: gateway, skipCache: true, collectLog: false, metadata: { op } };
  }
  return options;
}

export interface CreateInferenceOptions {
  /** Overrides `env.AI` (tests). */
  ai?: AiBinding;
  now?: () => number;
  /** Whether a call that does not say may go to the second host; false unless given (the bots' runs give it). */
  outside?: boolean;
  log?: (fields: Record<string, unknown>) => void;
}

/** The seam for one request, or null when Workers AI is not bound. */
export function createInference(env: InferenceEnv, opts: CreateInferenceOptions = {}): Inference | null {
  const ai: AiBinding | undefined = opts.ai ?? (env.AI as AiBinding | undefined);
  if (!ai) return null;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((f: Record<string, unknown>) => console.log(JSON.stringify(f)));
  const model = (op: InferenceOp, variant?: InferenceVariant) => resolveModel(env, op, now(), variant);
  /** One attempt, cancelled at `ms` or by the caller. */
  const attempt = async <T>(op: InferenceOp, ms: number, caller: AbortSignal | undefined, go: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const ctl = new AbortController();
    if (caller?.aborted) ctl.abort(caller.reason);
    else caller?.addEventListener('abort', () => ctl.abort(caller.reason), { once: true });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(new InferenceTimeout(op, ms));
      }, ms);
    });
    try {
      return await Promise.race([go(ctl.signal), timeout]);
    } finally {
      clearTimeout(timer!);
    }
  };
  return {
    model,
    async run(op, input, call = {}) {
      const timeoutMs = call.timeoutMs ?? OPS[op].timeoutMs;
      const id = await model(op, call.variant);
      const outside = DEEPINFRA_MODELS[id];
      if (
        (call.outside ?? opts.outside) === true &&
        outside &&
        OUTSIDE_OPS.has(op) &&
        ai.fetch &&
        outsideHostOf(env) &&
        hostRested(now())
      ) {
        // A stream's window covers its start; a whole answer gets half the op's, so Workers AI still has its own.
        const ms = Math.min(timeoutMs, input.stream === true ? HOST_START_MS : timeoutMs / 2);
        try {
          return await attempt(op, ms, call.signal, (signal) => runDeepInfra(ai, env.AI_GATEWAY_ID!, op, outside, input, signal));
        } catch (err) {
          // The gateway held the text back, or the caller left: no other host sees it.
          if (call.signal?.aborted || (err instanceof Error && err.name === 'AiGatewayError')) throw err;
          // A refusal of this one request (400, 413, 422) says nothing about the next one.
          if (!(err instanceof HostUnavailable && REQUEST_REFUSALS.has(err.status))) restHost(now());
          log({ event: 'host_fallback', host: 'deepinfra', op, reason: err instanceof HostUnavailable ? err.status : err instanceof InferenceTimeout ? 'timeout' : 'unreachable' });
        }
      }
      return attempt(op, timeoutMs, call.signal, (signal) => ai.run(id as never, input as never, aiOptions(env, op, signal) as never) as Promise<unknown>);
    },
  };
}
