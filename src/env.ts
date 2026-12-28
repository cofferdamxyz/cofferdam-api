// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Typed environment bindings for the Cofferdam API Worker.
 *
 * Mirrors the `vars`, `kv_namespaces`, `r2_buckets`, `d1_databases`,
 * `services`, and `durable_objects.bindings` declared in
 * `wrangler.jsonc`. Keep them in sync — when you uncomment a binding
 * there, add it here too.
 */

import type { AttesterRpc } from './services/attester.js';
import type { ActivityDO } from './services/activityDO.js';
import type { AttachmentIssuerDO } from './services/attachmentIssuerDO.js';
import type { AttachmentQuotaDO } from './services/attachmentQuotaDO.js';
import type { BindBundleDO } from './services/bindBundleDO.js';
import type { PushEventsBinding } from './services/notify.js';
import type { BrowserRunBinding } from './services/browse/remote.js';
import type { ChatUsageDO } from './services/chatUsageDO.js';
import type { KeyBudgetDO } from './services/keyBudgetDO.js';
import type { KycDO } from './services/kycDO.js';
import type { OnrampDO } from './services/onrampDO.js';
import type { HiringAreaDO } from './services/work/hiringAreaDO.js';
import type { PopReplayDO } from './services/popReplayDO.js';
import type { VaultHandoffDO } from './services/vaultHandoffDO.js';
import type { VaultQuotaDO } from './services/vaultQuotaDO.js';
import type { AccountSuccessionDO } from './services/accountSuccessionDO.js';
import type { WorkerScheduleDO } from './services/schedule/workerScheduleDO.js';
import type { AgentDO } from './services/agents/agentDO.js';
import type { AgentHubDO } from './services/agents/hubDO.js';

export interface Env {
  // ── vars ────────────────────────────────────────────────────────
  ENVIRONMENT: 'development' | 'staging' | 'production';

  /**
   * Base Sepolia RPC URL — primary chain for all on-chain reads.
   * Defaults to the public Base Sepolia endpoint.
   */
  BASE_SEPOLIA_RPC_URL: string;

  /**
   * Base mainnet (8453) on or off for the plane's reads (workspace decision
   * 0080, milestone M1): on only when exactly `"true"` and `BASE_RPC_URL` is
   * set (`chain/chains.ts`). Off by default and in `wrangler.jsonc`. On, a
   * path still answers `chain_unsupported` on mainnet until its contracts are
   * in `DEPLOYMENTS_BY_CHAIN`, whose mainnet table is empty. The one
   * exception is the 8453 test relay (M2, `services/testRelay.ts`), which
   * signs `handleOps` on mainnet with its own key,
   * `RELAYER_MAINNET_TEST_PRIVATE_KEY`, for the allowlisted test accounts,
   * taking its addresses from `BASE_MAINNET_TEST_DEPLOYMENTS`, and only while
   * `AA_MAINNET_TEST_RELAY` is also `"true"`.
   */
  BASE_MAINNET_ENABLED?: string;

  /**
   * Base mainnet JSON-RPC, read only when `BASE_MAINNET_ENABLED` is `"true"`.
   * In development the Base-mainnet fork (anvil on :8546, chain id 8453); a
   * keyed provider's URL is a secret. No default.
   */
  BASE_RPC_URL?: string;

  /**
   * Celo mainnet JSON-RPC, where Self.xyz anchors its identity registry.
   * Read-only; used to build gate-passing synthetic signals for
   * `/v1/attester/test-sign` and to pre-flight real proofs. Defaults to the
   * public forno endpoint.
   */
  CELO_RPC_URL?: string;

  /**
   * SQD Portal dataset URL for the /v1/activity routes. It overrides the
   * per-chain default only for the chain whose dataset it names
   * (`…/datasets/base-mainnet` → 8453), so a Sepolia value never serves
   * mainnet. Defaults to the free public endpoint (20 req/10s); a Cloud Portal
   * URL and the `SQD_PORTAL_API_KEY` Worker secret provide authenticated
   * commercial access. See workspace decision 0140.
   */
  SQD_PORTAL_URL?: string;

  /** SQD commercial Portal API key; secret only, sent as a Bearer token on mainnet activity reads. */
  SQD_PORTAL_API_KEY?: string;

  /**
   * Sepolia-only activity scan override (workspace decision 0032),
   * normally the CDP Node URL. A secret, because the URL carries a client API
   * key. Unset: scans use `BASE_SEPOLIA_RPC_URL`. Mainnet activity fallback
   * uses `BASE_RPC_URL` when the mainnet switch is on (decision 0140).
   */
  ACTIVITY_RPC_URL?: string;

  /**
   * Inclusive block span per `eth_getLogs` call in the activity scans. Default
   * 200, the public Base Sepolia node's cap (it refuses 202). Raise it only
   * after testing the provider behind `ACTIVITY_RPC_URL`.
   */
  ACTIVITY_LOG_RANGE?: string;

  /**
   * First block the webhook-fed activity store is complete from: the head
   * block when the CDP subscription was created. Unset, the store is off and
   * `/v1/activity` scans RPC only.
   */
  ACTIVITY_INDEX_FROM_BLOCK?: string;

  /**
   * Secrets of the CDP onchain webhook subscriptions (each create answers its
   * own `secret`), comma-separated: one subscription matches one contract, so
   * MockUSDC and pBRL each have one. A delivery passes when any of them keys
   * its `X-Hook0-Signature` HMAC. Set with `wrangler secret put
   * CDP_WEBHOOK_SECRET`. Unset, `POST /v1/activity/webhooks/cdp` answers 503.
   */
  CDP_WEBHOOK_SECRET?: string;

  // ── CDP Server Wallets (workspace decision 0090; runbook cdp-setup.md) ──
  /**
   * The plane's Secret API key on its CDP project: its id, and its Ed25519
   * secret as base64 of seed ‖ public key. Signing only: never the Manage
   * (modify policies) restriction, never export (decision 0090, item 10).
   * With `CDP_WALLET_SECRET` (the project's Wallet Secret, base64 PKCS#8),
   * read by `services/cdp/client.ts` for a role switched to `cdp` (E4,
   * `services/hotSigner.ts`). Set by the founder with `wrangler secret put`,
   * copies in the vault (decision 0054).
   */
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  CDP_WALLET_SECRET?: string;

  // ── The pepper (workspace decision 0080 build order step 3; routes/pepper.ts, services/pepper/) ──
  /** `/v1/pepper/*` is a 404 unless this is exactly `"true"`; `"false"` in `wrangler.jsonc`. It needs App Integrity set too. */
  PEPPER_ENABLED?: string;
  /** The whole plane's evaluations a UTC day, an emergency brake; unset or empty is none, malformed refuses. */
  PEPPER_DAILY_CAP?: string;
  /** `/v1/pepper`: the global brake, the per-IP ceiling, and per account after the gate. */
  PEPPER_GLOBAL_RL?: RateLimit;
  PEPPER_IP_RL?: RateLimit;
  PEPPER_RL?: RateLimit;

  // ── App Integrity (workspace decisions 0078 and 0080 step 2; routes/integrity.ts, services/integrity/) ──
  /** `/v1/integrity/*` is a 404 unless this is exactly `"true"` and the rest is set; `"false"` in `wrangler.jsonc`. */
  INTEGRITY_ENABLED?: string;
  /** Secret, 32 characters or more: seals challenges and certificates. Rotating it makes every phone attest again. */
  INTEGRITY_KEY?: string;
  /** `<team id>.<bundle id>`, comma separated. */
  INTEGRITY_IOS_APP_IDS?: string;
  /** The Android package, and the SHA-256 of each signing certificate allowed (lower-case hex, comma separated). */
  INTEGRITY_ANDROID_PACKAGE?: string;
  INTEGRITY_ANDROID_SIGNERS?: string;
  /** `/v1/integrity`: the global brake and the per-IP ceiling. */
  INTEGRITY_GLOBAL_RL?: RateLimit;
  INTEGRITY_IP_RL?: RateLimit;

  // ── KYC (workspace decision 0103 rules 2 and 9; routes/kyc.ts, services/kyc/) ──
  /** `/v1/kyc/*` is a 404 unless this is exactly `"true"`; `"false"` in `wrangler.jsonc`. */
  KYC_ENABLED?: string;
  /**
   * KYC at funding and award (`services/kyc/checkpoints.ts`; nothing calls it
   * yet): off while unset, empty or `"false"`; any other value enforces.
   */
  KYC_ENFORCEMENT?: string;
  /** The one object with every KYC record (`services/kycDO.ts`, migration `v8-kyc`). Unbound, `/v1/kyc/*` answers 503. */
  KYC_DO?: DurableObjectNamespace<KycDO>;
  /**
   * The key of the identity's hash (`services/kyc/config.ts`): HMAC-SHA-256 of
   * the account. A secret of its own, at least 32 characters. Unset, the routes
   * answer `503 kyc_unconfigured`. Rotating it strands every record, blocked
   * ones included.
   */
  KYC_IDENTITY_KEY?: string;
  /** `/v1/kyc`: the global brake and the per-IP ceiling, then per account after the gate (status; start, submit, reset, forget). */
  KYC_GLOBAL_RL?: RateLimit;
  KYC_IP_RL?: RateLimit;
  KYC_RL?: RateLimit;
  KYC_WRITE_RL?: RateLimit;
  /**
   * The `cdp-customers` adapter's Secret API key: a key of its own, in the CDP
   * Portal's Sandbox environment until Live access is granted, with Customers
   * read and write only (no custodial accounts, transfers or orders). Its id,
   * and its Ed25519 secret as base64 of seed ‖ public key. The founder's
   * `wrangler secret put`; never the Server Wallet key above. Unset, the
   * adapter is not configured.
   */
  CDP_CUSTOMERS_API_KEY_ID?: string;
  CDP_CUSTOMERS_API_KEY_SECRET?: string;
  /**
   * `https://sandbox.cdp.coinbase.com/platform` (the default, refused under
   * `ENVIRONMENT=production`, where its magic values would pass) or
   * `https://api.cdp.coinbase.com/platform`; any other value is refused, and
   * Live only under `ENVIRONMENT=production` with `CDP_CUSTOMERS_LIVE="true"`.
   */
  CDP_CUSTOMERS_BASE_URL?: string;
  CDP_CUSTOMERS_LIVE?: string;
  /** The `customers.*` webhook subscription's secrets, comma-separated for a rotation. Unset, every delivery fails verification. */
  CDP_CUSTOMERS_WEBHOOK_SECRET?: string;
  /**
   * `"true"` forwards a W-9 tax attestation to CDP (0103 question 15, ask C5).
   * Refused outside development and staging (the adapter is then not configured).
   * Off until the founder rules; while off, `transferStablecoin` never turns
   * active (the Sandbox, 2026-11-27).
   */
  KYC_CDP_TAX_ATTESTATION?: string;
  /**
   * `"true"` keeps `HMAC(KYC_UNIQUENESS_KEY, country ‖ tax id)` per identity
   * for adapters whose provider does not deduplicate (0103 question 16). Off
   * until the founder rules; on without a key of 32+ characters, a submit is
   * refused as not configured.
   */
  KYC_UNIQUENESS_ENABLED?: string;
  KYC_UNIQUENESS_KEY?: string;

  // ── CDP Headless Onramp (workspace decision 0103 rule 9, cdp-onramp; routes/onramp.ts) ──
  /** `/v1/onramp/*` is a 404 unless this is exactly `"true"`; `"false"` in `wrangler.jsonc`. */
  ONRAMP_ENABLED?: string;
  /**
   * The Onramp Secret API key: a production key of a CDP project of its own,
   * never the Server Wallet, Customers or CLI key (test orders run on CDP's
   * Live API, told apart by their `sandbox-` reference). The founder's
   * `wrangler secret put`.
   */
  CDP_ONRAMP_API_KEY_ID?: string;
  CDP_ONRAMP_API_KEY_SECRET?: string;
  /** `"true"` lets a production plane charge a card; anywhere else every order is a test one, whatever this says. */
  CDP_ONRAMP_LIVE?: string;
  /** The `onramp.transaction.*` webhook subscription's secrets, comma-separated for a rotation. */
  CDP_ONRAMP_WEBHOOK_SECRET?: string;
  /** The key of the ramp's identity hash (HMAC-SHA-256 of the account), a secret of its own, 32+ characters. */
  ONRAMP_IDENTITY_KEY?: string;
  /**
   * `"true"` lets a test order name the session's own account, on a development
   * or staging plane only (`services/ramp/verifier.ts`; workspace decision 0100
   * rule 5's build order). It tells the provider that account's address: test
   * accounts only. Unset.
   */
  RAMP_CANONICAL_TEST?: string;
  /** The ramp's records (`services/onrampDO.ts`, migration `v9-onramp`). */
  ONRAMP_DO?: DurableObjectNamespace<OnrampDO>;
  /** `/v1/onramp`: the global brake and the per-IP ceiling, then per account after the gate (status; orders). */
  ONRAMP_GLOBAL_RL?: RateLimit;
  ONRAMP_IP_RL?: RateLimit;
  ONRAMP_RL?: RateLimit;
  ONRAMP_WRITE_RL?: RateLimit;
  /** The webhook's own, per IP and in all. */
  ONRAMP_WEBHOOK_RL?: RateLimit;
  /**
   * Who signs and sends the relay's `handleOps` (E4): `key` (default,
   * `RELAYER_PRIVATE_KEY`) or `cdp` (the CDP account `RELAYER_CDP_ADDRESS`
   * with the three CDP secrets). Any other value, or `cdp` without its
   * address or secrets, answers `503 relayer_not_configured`: no fallback key.
   * On Base Sepolia the paymaster sponsors only its owner-set relayer
   * (decision 0071), so switching to `cdp` there needs `setRelayer` first.
   */
  RELAYER_SIGNER?: string;
  /** The relayer's CDP account address (not a secret), read only under `RELAYER_SIGNER=cdp`. */
  RELAYER_CDP_ADDRESS?: string;
  /**
   * Who signs for the handle anchor and pays its gas (E4): `key` (default,
   * `HANDLE_REGISTRAR_KEY`) or `cdp` (`HANDLE_REGISTRAR_CDP_ADDRESS` with the
   * CDP secrets). Not configured, every signing route answers `503
   * anchor_unconfigured` and the relay sends nothing.
   */
  HANDLE_REGISTRAR_SIGNER?: string;
  /** The registrar's CDP account address (not a secret), read only under `HANDLE_REGISTRAR_SIGNER=cdp`. */
  HANDLE_REGISTRAR_CDP_ADDRESS?: string;
  /**
   * Who creates job escrows through `EscrowFactory.createSpotEscrow` and pays
   * their gas (`routes/jobsEscrow.ts`; workspace decision 0103 question 3: the
   * plane is the factory's only authorized caller): `key` (default,
   * `ESCROW_CREATOR_KEY`) or `cdp` (`ESCROW_CREATOR_CDP_ADDRESS` with the CDP
   * secrets). Its address must be authorized on the chain's factory by the
   * factory's owner. Not configured, the route answers `503
   * escrow_creator_unconfigured`.
   */
  ESCROW_CREATOR_SIGNER?: string;
  /** The creator's CDP account address (not a secret), read only under `ESCROW_CREATOR_SIGNER=cdp`. */
  ESCROW_CREATOR_CDP_ADDRESS?: string;
  /** The creator's raw key (the founder's `wrangler secret put`), read only under `ESCROW_CREATOR_SIGNER=key`. */
  ESCROW_CREATOR_KEY?: string;
  /** `POST /v1/jobs/escrow` is a 404 unless this is exactly `"true"`; `"false"` in `wrangler.jsonc`. */
  ESCROW_CREATE_ENABLED?: string;
  /**
   * The arbiter every job escrow names (workspace decision 0027: Cofferdam Inc.
   * during the bootstrap phase; a Safe or a contract), per chain as JSON,
   * `{"84532":"0x…"}`. Optional until arbitration plugs in (the founder,
   * 2026-12-11): not set for the session's chain, the escrow names
   * `NO_ARBITER`, the dead address, so a dispute is never ruled and the worker
   * claims in full after the dispute window. Never the hirer (`503
   * escrow_arbiter_invalid`).
   */
  ESCROW_ARBITERS?: string;
  /** `/v1/jobs/escrow`: the global brake, the per-IP ceiling, then per account after the gate. */
  ESCROW_GLOBAL_RL?: RateLimit;
  ESCROW_IP_RL?: RateLimit;
  ESCROW_RL?: RateLimit;

  /**
   * Pods Finance's staging sandbox key (workspace decision 0100), for
   * `POST /v1/testnet/brs/mint` alone (`routes/testnet.ts`): pBRL on Base
   * Sepolia for the app's Add money in BRS. A staging key only, never the
   * production key; set by the founder with `wrangler secret put`, its copy in
   * the vault as `pods-sandbox-api-key` (decision 0054). Unset, the route
   * answers 503.
   */
  PODS_SANDBOX_API_KEY?: string;
  /** Pods' API base for that route; any host but `staging-api.pods.finance` is refused. Default the staging URL. */
  PODS_API_BASE_URL?: string;

  // ── Inference and chat (workspace decision 0037) ────────────────
  /**
   * Workers AI (wrangler.jsonc `ai`). Only `services/inference` may use it
   * (`test/inference.test.ts`). Unset: `/v1/chat` answers 503.
   */
  AI?: Ai;
  /** Model pins per op class, `model:<op>`; unbound, the variables below and then the defaults. */
  AI_PINS?: KVNamespace;
  /** The strict AI Gateway every inference call goes through; unset: direct to Workers AI. */
  AI_GATEWAY_ID?: string;
  /**
   * The documents gateway, for the ops that carry a whole document the user
   * opted to send (`DOCUMENT_OPS` in `services/inference`): the same no-log,
   * no-cache settings and no DLP (infra/ai-gateways.json). Unset: those ops
   * take the strict gateway, whose DLP would refuse the document.
   */
  AI_GATEWAY_DOCUMENTS_ID?: string;
  /**
   * `GET /v1/privacy/ai` (secrets): a Cloudflare API token with AI Gateway
   * Read only, and the account id it reads, so the route can show the live
   * gateway settings. Never a var: the account id stays out of wrangler.jsonc.
   */
  AI_GATEWAY_READ_TOKEN?: string;
  AI_GATEWAY_ACCOUNT_ID?: string;
  /** The deployed version (wrangler.jsonc `version_metadata`), shown by `GET /v1/privacy/ai`. */
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  /** Model pins by variable; each falls back to the op's default in `services/inference`. */
  CHAT_ROUTER_MODEL?: string;
  CHAT_ACTION_MODEL?: string;
  CHAT_ANSWER_MODEL?: string;
  CHAT_LONG_MODEL?: string;
  /** The Thinking tier's model (decision 0047, amended 2026-10-21); unset, `@cf/deepseek-ai/deepseek-v4.1-flash-1017`. */
  CHAT_REASONING_MODEL?: string;
  /**
   * Clef's reasoning score (0 to 1) at or above which a Thinking turn runs at
   * high effort instead of low. Unset: never, high effort is unmeasured.
   */
  CHAT_THINKING_HIGH_FLOOR?: string;
  /**
   * The router's hiring check (the founder's "layer 0", 2026-10-30): a number
   * in (0, 1] asks Clef whether the message asks for a worker, and at or above
   * it the turn opens the hirer's flow (`post_job`, the app's Find workers).
   * Unset: not asked. 0.5 in `wrangler.jsonc` since 2026-10-31 (workspace
   * decision 0073).
   */
  CHAT_HIRE_FLOOR?: string;
  /** `off` stops starting the everyday answer alongside the router; anything else keeps it on. */
  CHAT_EARLY_ANSWER?: string;
  /**
   * The chat's tool step (workspace decision 0134 rule 5 (b), phase 2): exactly `"on"` asks the router's `lookup`
   * question and answers the person's questions about their own money, schedule and jobs through the read tools; any
   * other value, or unset, keeps the chat as it was. No compatibility path for older app builds (question 10).
   */
  CHAT_TOOLS?: string;
  /**
   * Exactly `"on"`: one model answers every chat turn and calls the tools itself, with no router (`services/chat/turn.ts`;
   * the founder, 2026-12-24). Any other value, or unset, routes the turn as before (`runChat`).
   */
  CHAT_ONE_MODEL?: string;
  /**
   * Exactly `"deepinfra"`: typed chat turns the phone allows and every bot run go to DeepInfra first, through the strict
   * gateway, with Workers AI behind it (`services/inference/deepinfra.ts`; workspace decision 0189). Unset, Workers AI alone.
   */
  CHAT_HOST?: string;
  /** The chat's tool step in Thinking (`chat-tool`); unset, DeepSeek V4.1 Flash 1214. */
  CHAT_TOOL_MODEL?: string;
  /** The chat's tool step in Ordinary (`chat-tool`'s `ordinary` variant); unset, Gemma 4 26B. */
  CHAT_TOOL_ORDINARY_MODEL?: string;
  /** A spoken reply's English voice (`chat-speak`, workspace decision 0135 rule 10); unset, `@cf/deepgram/aura-2-en`. */
  CHAT_SPEAK_MODEL?: string;
  /** Its Spanish voice (`chat-speak`'s `es` variant); unset, `@cf/deepgram/aura-2-es`. */
  CHAT_SPEAK_ES_MODEL?: string;
  /** Which voice speaks the replies (workspace decision 0137): `aura` (unset) or `gemini`, Gemini TTS on Vertex. */
  SPEAK_PROVIDER?: string;
  /** Gemini's Google project (`cofferdam-vertex-ai`); unset, Gemini never speaks. */
  VERTEX_PROJECT?: string;
  /** Vertex's location; unset, `global` (the 3.8 TTS models answer only there). */
  VERTEX_LOCATION?: string;
  /** Gemini's TTS model; unset, `gemini-3.8-flash-lite-tts`. */
  VERTEX_TTS_MODEL?: string;
  /** The strict gateway's provider-key alias for Vertex (`vertex-ai-key`). */
  VERTEX_BYOK_ALIAS?: string;
  /** Gemini's prebuilt voice; unset, `Kore`. */
  SPEAK_GEMINI_VOICE?: string;
  /** Live voice calls with the bot (`GET /v1/live`, decision 0137): exactly `"on"` to serve them. */
  LIVE_VOICE?: string;
  /** `"on"`: a live call may use Google Search, Gemini's own tool, for what a search answers (decision 0137). */
  LIVE_SEARCH?: string;
  /** The voice gateway (`cofferdam-voice`), for a person's own voice after their opt-in. */
  AI_GATEWAY_VOICE_ID?: string;
  /** The Gemini API key for Live (secret; the founder's, decision 0137 rule 7): travels with each Live connection. */
  GEMINI_LIVE_API_KEY?: string;
  /** The voice gateway's run token (secret): the binding does not cover a real-time connection. */
  AI_GATEWAY_VOICE_TOKEN?: string;
  /** `POST /v1/chat/speak`: per account after the chat's gate passes, 30 sentences a minute (decision 0135 rule 11). */
  CHAT_SPEAK_RL?: RateLimit;
  /** `POST /v1/chat`: per account after the gate passes. */
  CHAT_RL?: RateLimit;
  /** `POST /v1/chat`: the brake every account near one Cloudflare location shares, 1,200 turns a minute. */
  CHAT_GLOBAL_RL?: RateLimit;
  /** `POST /v1/chat`: a generous per-IP ceiling before the gate. */
  CHAT_IP_RL?: RateLimit;
  /**
   * Fair-use cap: the most one account's chat may cost in a UTC month, in US
   * dollars (decimals allowed), as the usage meter (`CHAT_USAGE_DO`) estimates
   * it. Unset means no cap; once reached, `POST /v1/chat` answers 429
   * `fair_use_cap`. Plans will set this per account later.
   */
  CHAT_MONTHLY_USD_CAP?: string;
  /** Secret: development account roots, comma-separated, that get the Pro plan until plans are sold (decision 0136 q6). */
  DEV_PRO_ROOTS?: string;
  /**
   * Global brake: the most the plane spends on hosted AI in a UTC month, in
   * US dollars, as estimated by the usage meter's plane-wide rows. Every
   * hosted op counts toward it; past it, a call answers 503
   * `ai_budget_reached`. It holds free and paid use together while
   * `AI_MONTHLY_PAID_BUDGET_USD` is unset, and free use alone once that is
   * set. Unset means no brake.
   */
  AI_MONTHLY_BUDGET_USD?: string;
  /**
   * Paid use's own monthly brake, in US dollars (workspace decision 0112 rule
   * 11). Unset, empty, zero or not a number: paid use stays with free use
   * under `AI_MONTHLY_BUDGET_USD` (`services/chatUsageStore.ts` `globalBudget`).
   */
  AI_MONTHLY_PAID_BUDGET_USD?: string;

  // ── Cofferdam Work (workspace docs/product/engine.md) ───────────
  /**
   * Model pins for the Work op classes in `services/inference` when `AI_PINS`
   * has none; unset, the seam's defaults: `clef-flash` for the document type,
   * `llama-3.3-70b-instruct-fp8-fast` in JSON mode for a block's fields
   * (decision 0020), `gpt-oss-120b` when that fails. A Clairic pin
   * (`@cf/cloudflare/clairic`) switches the extraction request to its typed
   * fields.
   */
  WORK_CLASSIFY_MODEL?: string;
  WORK_EXTRACT_MODEL?: string;
  WORK_EXTRACT_FALLBACK_MODEL?: string;
  /** The hirer's sentence into the intent's fields (S5); unset, llama-3.3-70b in JSON mode. */
  WORK_INTENT_MODEL?: string;
  /** A hirer's request into a job profile in the work profile's shape (`services/work/jobProfile.ts`); unset, DeepSeek V4.1 Flash, low reasoning for a short request and none for a vacancy (`effortFor`). */
  WORK_JOB_PROFILE_MODEL?: string;
  /** The whole-CV parse (`POST /v1/work/parse`, `services/work/parse.ts`); unset, DeepSeek V4.1 Flash with thinking off, the founder's pin of 2026-10-28 (workspace decision 0021). */
  WORK_PARSE_MODEL?: string;
  /** A Vault document's reading (`POST /v1/work/document`, `services/work/document.ts`); unset, DeepSeek V4.1 Flash with thinking off, the parse's model (workspace decision 0081, item 3). */
  WORK_DOCUMENT_MODEL?: string;
  /**
   * The token registry's models (decision 0018): embeddings (set to
   * EmbeddingGemma 2's LiteRT-LM file, the v2 generation, which the phone
   * runs, and the seam's default is the same id; changing it is a re-embed
   * migration into indexes of its own, never a quiet swap), Cofferdam Cloud's
   * stand-in for it when a request carries no vector (`WORK_EMBED_CLOUD_MODEL`;
   * unset, Workers AI's EmbeddingGemma 2, the only model the v2 pin takes there,
   * workspace decision 0084), Clef's choice in
   * the τ band (unset, `clef-flash`), and a new token's English pivot (unset,
   * `llama-3.3-70b` in JSON mode).
   */
  WORK_EMBED_MODEL?: string;
  WORK_EMBED_CLOUD_MODEL?: string;
  WORK_ADJUDICATE_MODEL?: string;
  WORK_PIVOT_MODEL?: string;
  WORK_DECIDE_MODEL?: string;
  /**
   * τ for retrieve-then-choose, cosine in (0, 1]: at or above `WORK_TAU_AUTO`
   * the best candidate snaps without a model; down to `WORK_TAU_LOW` Clef
   * adjudicates; below, a mint. Unset or invalid: the pinned `work-embed` model's own
   * (`DEFAULT_TAU_BY_MODEL` in `services/work/registry.ts`: bge-m3 0.95 and 0.6, EmbeddingGemma
   * 0.81 and 0.45, the v2 pin 0.96 and 0.81); one set alone keeps the other's, and a pair out of order falls back to the model's.
   */
  WORK_TAU_AUTO?: string;
  WORK_TAU_LOW?: string;
  /**
   * The English pivot in the registry's band (workspace decision 0018, amendment proposed 2026-10-30): `"1"` asks
   * `work-pivot` for the English name of a worker's Portuguese or Spanish occupation or skill in parallel with the
   * embedding, and shows Clef the token that name names among the band's candidates (`RegistryDeps.pivotBand`).
   * Unset or any other value: off, as before, until the founder rules on it.
   */
  WORK_PIVOT_BAND?: string;
  /**
   * The Work plane's D1 database, `cofferdam-work`: the token registry and
   * the listing records (migrations in `migrations/work/`). Created
   * 2026-10-24 and bound with `remote: true`, so `wrangler dev` uses the live
   * database too.
   */
  WORK_DB?: D1Database;
  /** `token-registry-v2`: one vector per registry label from EmbeddingGemma 2's LiteRT-LM file (768 dimensions, cosine), metadata index on `kind`. */
  TOKEN_REGISTRY?: Vectorize;
  /**
   * `jobs-listings-v2`: one vector per published listing, the phone's
   * EmbeddingGemma 2 (768, cosine), namespaced by coarse region and scope
   * (`us-tx:onsite`, `br:remote`, decision 0019), metadata `{v, region, scope,
   * tier, bloom, model}` only; metadata index on `tier`. Created 2026-10-30,
   * like `token-registry-v2`, in place of v1's bge-m3 pair of 2026-10-24; both
   * bound with `remote: true`, since Vectorize has no local mode.
   */
  JOBS_LISTINGS?: Vectorize;
  /** Countries whose remote namespaces a remote intent queries, comma-separated ISO codes; unset, `us,br,mx`. */
  WORK_REMOTE_COUNTRIES?: string;
  /** Optional reviewed, non-binding B2 price guide JSON for the development preview. */
  HIRING_PRICE_GUIDE?: string;
  /**
   * `"true"` lets an Instant job's wave reach unbound workers (personhood tier 0), for testing hiring on phones that
   * hold no bound passport (the founder, 2026-12-11). Honoured only under `ENVIRONMENT` `development` or `staging`
   * and on Base Sepolia (`unboundOffersAllowed` in `routes/jobRequests.ts`); anywhere else a wave takes bound workers
   * only. Delete it once the test phones bind again.
   */
  JOBS_TEST_UNBOUND_OFFERS?: string;
  /**
   * The key of the account's Work pseudonym (`services/work/pseudonym.ts`):
   * HMAC-SHA-256 of the account, which the listing records are keyed by, so
   * none names the account. A secret, at least 32 characters (`openssl rand
   * -base64 32`), set with `wrangler secret put WORK_PSEUDONYM_KEY`. Unset or
   * shorter, `/v1/work/listing` answers 503 `pseudonym_key_unprovisioned`,
   * and `/v1/onramp/link`, whose `person` it also keys, `onramp_unconfigured`.
   * Rotating it changes every pseudonym, and no listing can be re-keyed in
   * place (no record holds its account), so a rotation takes every listing
   * (record and vector) down first and the phones publish again; no tool
   * does that yet. Never swap it quietly.
   */
  WORK_PSEUDONYM_KEY?: string;
  /**
   * The key of a worker correction's mark (workspace decision 0075 rule 2;
   * `services/work/layer.ts` `correctionMark`): HMAC-SHA-256 of the account's
   * root and the string, so one worker counts once per string and no two
   * strings of one worker can be linked. A secret of its own, never
   * `WORK_PSEUDONYM_KEY`, at least 32 characters (`openssl rand -base64 32`),
   * set by the founder with `wrangler secret put WORK_CORRECTION_KEY`. Unset or
   * shorter, `POST /v1/work/corrections` answers 503
   * `correction_key_unprovisioned`. Rotating it restarts the dedupe: every
   * worker can count once more on every string, so rotate only with the
   * corrections table emptied or the proposals paused.
   */
  WORK_CORRECTION_KEY?: string;
  /**
   * The key of a worker's schedule key (workspace docs/product/assignments.md §2.1; `services/schedule/store.ts`
   * `scheduleKeyOf`): HMAC-SHA-256 of the Work pseudonym, so the engine derives it from a listing with no stored link.
   * A secret of its own, never `WORK_PSEUDONYM_KEY`, at least 32 characters (`openssl rand -base64 32`), set by the
   * founder with `wrangler secret put ASSIGNMENT_KEY`. Unset or shorter, `/v1/assignments/*` answers 503
   * `assignment_key_unprovisioned`. Rotating it strands every worker's schedule object under the old keys: never swap
   * it quietly.
   */
  ASSIGNMENT_KEY?: string;
  /** `/v1/work/*` and `/v1/jobs/*`: a global brake per route family, and per account after the gate passes. */
  WORK_RL?: RateLimit;
  /** `/v1/work/*` and `/v1/jobs/*`: a generous per-IP ceiling before the gate. */
  WORK_IP_RL?: RateLimit;

  /**
   * Private key for the relayer account on Base Sepolia: submits ERC-4337
   * `handleOps` for the app's sponsored ops (`/v1/aa/user-operation`, refunded
   * by the paymaster).
   * Set via `wrangler secret put RELAYER_PRIVATE_KEY`. Read only while
   * `RELAYER_SIGNER` is `key` (the default); production signs through CDP
   * (decision 0090 item 3).
   */
  RELAYER_PRIVATE_KEY?: string;

  /**
   * The Base mainnet test relay (workspace decision 0080, M2; `services/testRelay.ts`):
   * on only for exactly `"true"`, with `BASE_MAINNET_ENABLED` and `BASE_RPC_URL`,
   * `BASE_MAINNET_TEST_DEPLOYMENTS`, `AA_MAINNET_TEST_ACCOUNTS` and
   * `RELAYER_MAINNET_TEST_PRIVATE_KEY`. `"false"` in `wrangler.jsonc`.
   */
  AA_MAINNET_TEST_RELAY?: string;

  /** Comma-separated test accounts the mainnet test relay serves; no other sender is relayed. */
  AA_MAINNET_TEST_ACCOUNTS?: string;

  /**
   * The throwaway test generation's addresses, JSON in the shape of
   * `base-contracts/deployments/*.json` (`CofferdamAccountFactory4337`,
   * `CofferdamIdentityRegistry`), set on a test deployment only: decision 0080
   * (2) keeps them out of the plane's defaults.
   */
  BASE_MAINNET_TEST_DEPLOYMENTS?: string;

  /**
   * The mainnet test relay's own EOA, a small balance from recorded Cofferdam
   * Inc. money (decision 0080, T4): never `RELAYER_PRIVATE_KEY`, never the
   * CofferdamDev key. Set by the founder via
   * `wrangler secret put RELAYER_MAINNET_TEST_PRIVATE_KEY`; deleted when M2 ends.
   */
  RELAYER_MAINNET_TEST_PRIVATE_KEY?: string;

  // ── secrets (set via `wrangler secret put NAME`) ────────────────
  /**
   * ACTIVITY_DATABASE_URL is retained as an optional future fallback but is
   * NOT required — `/v1/activity` uses the SQD Portal Stream API directly
   * (workspace decision 0009).
   *
   * The enterprise Postgres (Cofferdam AI, workspace decision 0106, build plan
   * B4) has no binding yet: it arrives as a Hyperdrive binding with build plan
   * C1, once the founder creates the database and the config (A3). Its schema
   * is `migrations/enterprise/`, its stores `src/services/enterprise/`.
   */
  ACTIVITY_DATABASE_URL?: string;

  // ── KV namespaces (provisioned in later sessions) ───────────────
  // SESSIONS: KVNamespace;
  // PROFILES: KVNamespace;
  /**
   * CompanyConsumerLink grant store for the rev-7.4 company plane
   * (routes/enterprise.ts). OPTIONAL until the KV namespace is provisioned
   * + uncommented in wrangler.jsonc — the link routes return 503
   * `link_store_unprovisioned` while it's absent, so the Worker still boots
   * and the `/resolve` keystone works.
   */
  LINKS?: KVNamespace;
  // ── Durable Objects ─────────────────────────────────────────────
  /**
   * Per-account bind-bundle hand-off (services/bindBundleDO.ts, decision
   * 0010). Strongly consistent, so the app's pickup sees the relayer's write
   * immediately. Declared in wrangler.jsonc `durable_objects`; without it
   * `/v1/self/*` returns 503 `bind_store_unprovisioned`.
   */
  BIND_BUNDLES_DO?: DurableObjectNamespace<BindBundleDO>;

  /**
   * Per-(chain, address) transfer record fed by the CDP webhook
   * (services/activityDO.ts, decision 0032).
   */
  ACTIVITY_DO?: DurableObjectNamespace<ActivityDO>;

  /**
   * The chat's per-account usage meter, one row per month
   * (services/chatUsageDO.ts). Unbound: nothing is metered, no cap applies and
   * `GET /v1/chat/usage` answers 503 `usage_store_unprovisioned`.
   */
  CHAT_USAGE_DO?: DurableObjectNamespace<ChatUsageDO>;

  /**
   * The `csa1:` v2 replay cache, one object per device key (services/popReplayDO.ts,
   * workspace decision 0055). Unbound outside development: every v2 request
   * answers 503 `replay_store_unavailable`, never an unchecked proof.
   */
  HIRING_AREA_DO?: DurableObjectNamespace<HiringAreaDO>;
  POP_REPLAY_DO?: DurableObjectNamespace<PopReplayDO>;
  /**
   * The hot keys' daily budgets (workspace decision 0090 item 11; E5):
   * one object per role, chain and signer address (`services/keyBudgetStore.ts`).
   * Unbound, nothing is counted and nothing is refused.
   */
  KEY_BUDGET_DO?: DurableObjectNamespace<KeyBudgetDO>;
  /**
   * JSON by role (`relayer`, `registrar`, `escrowCreator`): `calls` and `gasWei` (a decimal
   * string) are the daily budget that alerts once crossed, `hardCalls` and
   * `hardGasWei` the hard stop that refuses, set well above normal use. A role
   * absent or malformed is counted with no alert and no stop.
   */
  KEY_BUDGETS?: string;

  /**
   * The device-link ceremony's one-shot relay, one object per `keyHash` and account (`<keyHash>:<account>`)
   * (services/vaultHandoffDO.ts, workspace decision 0081, step 5). Unbound:
   * the handover routes answer 503 `handover_unprovisioned`.
   */
  VAULT_HANDOFF_DO?: DurableObjectNamespace<VaultHandoffDO>;

  /**
   * What each account stores in the Vault mirror and its puts and listings of the day, one object per account
   * (services/vaultQuotaDO.ts, workspace decision 0112). Unbound outside development: a put answers 503
   * `vault_quota_unprovisioned`; reads and deletes go on.
   */
  VAULT_QUOTA_DO?: DurableObjectNamespace<VaultQuotaDO>;

  /**
   * Every account succession, one object per environment (services/accountSuccessionDO.ts, workspace decision 0114,
   * migration `v11-account-successions`): the account root the Vault, the chat meter, KYC, the card ramp and the Work
   * pseudonym key on. Unbound, every account is its own root and `POST /v1/handles/succession` answers 503.
   */
  ACCOUNT_SUCCESSION_DO?: DurableObjectNamespace<AccountSuccessionDO>;

  /**
   * Each worker's schedule (services/schedule/workerScheduleDO.ts, workspace decision 0133, migration
   * `v12-worker-schedule`): one object per schedule key with the worker's Assignments and their override logs, every
   * accept checked against the worker's firm time in one transaction. Unbound: `/v1/assignments/*` answers 503
   * `schedule_unprovisioned`.
   */
  WORKER_SCHEDULE_DO?: DurableObjectNamespace<WorkerScheduleDO>;

  /**
   * The attachment quota (services/attachmentQuotaDO.ts, workspace decision 0093): one object per account
   * (`account:<address>`) with class bytes granted per UTC day for 30 days, and one plane-wide (`plane:attachments`)
   * for the daily ceiling. Unbound: `POST /v1/messages/attachments/tokens` answers 503 `attachment_quota_unprovisioned`.
   */
  ATTACHMENT_QUOTA_DO?: DurableObjectNamespace<AttachmentQuotaDO>;

  /**
   * The attachment token issuer's keys (services/attachmentIssuerDO.ts, workspace decision 0093): one object, `issuer`,
   * that makes one RSA-PSS 2048-bit key per size class for each 30-day epoch and keeps them wrapped under
   * `ATTACHMENT_KEY_WRAP`. Unbound: `/v1/messages/attachments/*` answers 503 `attachment_issuer_unprovisioned`.
   */
  ATTACHMENT_ISSUER_DO?: DurableObjectNamespace<AttachmentIssuerDO>;

  /**
   * Secret. The AES-256-GCM key (base64 of 32 bytes) the issuer's private keys are wrapped under in
   * `ATTACHMENT_ISSUER_DO` (workspace decision 0093), made by `scripts/attachments/wrap-key.mjs`. It never rotates:
   * the issuer keys under it rotate by epoch. Unset: 503 `attachment_issuer_unprovisioned`.
   */
  ATTACHMENT_KEY_WRAP?: string;

  /**
   * `"false"` refuses `csa1:` v1 bearer tokens on every gated route (workspace
   * decision 0055). Any other value, or unset, accepts them during the move to
   * v2; set it once the app build that sends v2 is out.
   */
  CSA1_V1_ACCEPTED?: string;

  // ── Rate limits (wrangler.jsonc `ratelimits`; permissive, per-colo) ──
  /** `POST /v1/self/verify`: per account and a global flood brake. */
  SELF_VERIFY_RL?: RateLimit;
  /** `GET /v1/self/bind-bundle/:account`: per account, counted after the gate passes. */
  SELF_PICKUP_RL?: RateLimit;
  /** `GET /v1/self/bind-bundle/:account`: a generous per-IP ceiling before the gate. */
  SELF_PICKUP_IP_RL?: RateLimit;
  /** `POST /v1/aa/user-operation`: a global brake, and per sender once policy and simulation pass (decision 0012). */
  AA_RELAY_RL?: RateLimit;
  /** `POST /v1/aa/user-operation`: a generous per-IP ceiling before policy and simulation. */
  AA_RELAY_IP_RL?: RateLimit;
  /**
   * The Base mainnet test relay's own limit (decision 0080, M2): its global
   * key `aa-test:global` and its per-sender `aa-test:<sender>`, both counted
   * once policy and the pre-flights pass. Unbound, the lane counts on
   * `AA_RELAY_RL`.
   */
  AA_TEST_RELAY_RL?: RateLimit;
  /** `POST /v1/testnet/brs/mint`: per account (`brs-mint:<account>`), after the gate. */
  BRS_MINT_RL?: RateLimit;
  /** `POST /v1/testnet/brs/mint`: the global brake (`brs-mint:global`), first. */
  BRS_MINT_GLOBAL_RL?: RateLimit;
  /** `POST /v1/testnet/brs/mint`: per IP (`brs-mint-ip:<ip>`), before the body and the session. */
  BRS_MINT_IP_RL?: RateLimit;
  /** `/v1/ceremony/*` (decision 0016 co-signs): a global brake, and per account once the gate passes. */
  CEREMONY_RL?: RateLimit;
  /** `/v1/ceremony/*`: a generous per-IP ceiling before the gate. */
  CEREMONY_IP_RL?: RateLimit;

  /** `/v1/vault/*` (workspace decision 0081): the global brake, `vault:global`, first on every route. */
  VAULT_GLOBAL_RL?: RateLimit;
  /** `/v1/vault/*`: per account (`vault:<account>`), counted only once the session and the on-chain High check pass. */
  VAULT_RL?: RateLimit;
  /** `/v1/vault/*`: a generous per-IP ceiling (`vault-ip:<ip>`) before the gate. */
  VAULT_IP_RL?: RateLimit;

  /** `POST /v1/messages/attachments/tokens` (workspace decision 0093): the global brake, `attachments:global`, first. */
  ATTACHMENT_GLOBAL_RL?: RateLimit;
  /** The same route: a generous per-IP ceiling (`attachments-ip:<ip>`) before the gate. */
  ATTACHMENT_IP_RL?: RateLimit;
  /** The same route: per account (`attachments:<account>`), counted only once the session and the High check pass. */
  ATTACHMENT_RL?: RateLimit;

  // ── R2 buckets ──────────────────────────────────────────────────
  /**
   * `cofferdam-vault` (workspace decision 0081): each account's sealed Vault
   * blobs, database snapshot and key wrap under the lower-cased attested
   * account address. Unbound, `/v1/vault/*` answers `503 vault_unprovisioned`.
   */
  VAULT?: R2Bucket;
  /** The voice picker's prebuilt previews (`routes/voicePreviews.ts`, decision 0137); bucket `cofferdam-voice-previews`. */
  VOICE_PREVIEWS?: R2Bucket;
  // SRS:   R2Bucket;

  // ── D1 databases (provisioned in later sessions) ────────────────
  // DB: D1Database;

  // ── Handles (workspace decision 0086, runbook handles-build.md step 3) ──
  /**
   * `cofferdam-handles-sepolia` (the test registry; a fresh `cofferdam-handles` at the MVP cut): the handle registry, the reserved list, the hold log,
   * the share links and the announcement feed (`migrations/handles/`), apart
   * from `WORK_DB` and from 0083 R10's address map. Unbound, every
   * `/v1/handles`, `/v1/handshake` and `/v1/announcements` route answers
   * `503 handles_db_unprovisioned` and the cron does nothing.
   */
  HANDLES_DB?: D1Database;
  /** The handle routes' per-IP ceiling (`handles-ip:`, `handshake-ip:`, `announce-ip:` keys); no IP is stored. */
  HANDLES_IP_RL?: RateLimit;
  /** The handle routes' global brake (`handles:global`, `handshake:global`, `announce:global`), after the per-IP ceiling. */
  HANDLES_GLOBAL_RL?: RateLimit;
  /** A share link's upload, the one public write: its own per-IP ceiling (`handshake-put-ip:`), far below the reads'. */
  HANDSHAKE_PUT_IP_RL?: RateLimit;
  /** A share link's upload: its own global brake (`handshake-put:global`), so uploads never spend the fetches'. */
  HANDSHAKE_PUT_GLOBAL_RL?: RateLimit;
  /**
   * The quarantine after a release, in whole days, as the anchor this plane
   * relays to enforces it (decision 0086 rule 3; runbook step 2 deploys short
   * delays on Base Sepolia). Unset or not a whole number: 365.
   */
  HANDLES_QUARANTINE_DAYS?: string;
  /**
   * The first Base Sepolia block the announcement feed indexes, decimal. Unset,
   * the indexer is off and the feed stays empty; set it once, to a block before
   * the first Cofferdam announcement (the cursor then lives in `HANDLES_DB`).
   */
  ANNOUNCEMENTS_FROM_BLOCK?: string;
  /**
   * The plane's own announcers, comma-separated addresses, whose announcements
   * the feed keeps without a value check (pay-link and self-derived addresses,
   * decision 0086 rule 5). Unset: none, since none exists yet.
   */
  ANNOUNCEMENTS_PLANE_CALLERS?: string;
  /** A JSON-RPC URL for the feed's reads (a secret when it carries a key); unset, `BASE_SEPOLIA_RPC_URL`. */
  ANNOUNCEMENTS_RPC_URL?: string;
  /**
   * The tokens whose transfer to an announced address in the same transaction
   * makes the feed keep the announcement, comma-separated addresses. Unset:
   * Base Sepolia's MockUSDC and Circle USDC (decision 0086 q18, ruling F).
   */
  ANNOUNCEMENTS_TOKENS?: string;
  /**
   * `CofferdamHandleAnchor` on Base Sepolia (decision 0086 rule 3), once the
   * founder deploys it. Unset, the claim and every route that signs or relays
   * answers `503 anchor_unconfigured`, and the relay sends nothing.
   */
  HANDLE_ANCHOR_ADDRESS?: string;
  /**
   * Secret: the registrar's private key (0x and 64 hex), on the anchor's
   * Safe-owned registrar list; it signs the registrar's typed data and pays the
   * gas of the calls the relay sends (ASSUMPTION(0086 ruling P)). The founder
   * sets it with `wrangler secret put HANDLE_REGISTRAR_KEY`; no session reads it.
   */
  HANDLE_REGISTRAR_KEY?: string;
  /**
   * Secret: the key that signs the plane's own statements, the rename's
   * same-identity statement (0086 rule 7) and the Verified statement (rule 9),
   * 0x and 64 hex, never the registrar key (the review of 2026-11-19, M5: a
   * stolen registrar key must not mint them). Clients check the statements
   * against the address `GET /v1/handles/registrar` names as `statements`. The
   * founder sets it with `wrangler secret put HANDLE_STATEMENT_KEY`; unset, a
   * rename and the Verified route answer `503 statement_key_unprovisioned`.
   */
  HANDLE_STATEMENT_KEY?: string;
  /**
   * Secret: 32 bytes as 64 hex, the key of the identity map's tags and of the
   * watched addresses' seals (`services/handles/mapKey.ts`). Unset, every
   * authenticated handle route answers `503 handles_map_key_unprovisioned`.
   */
  HANDLES_MAP_KEY?: string;
  /**
   * The unbuilt gates this deployment goes without, comma-separated:
   * `device-attestation`, `install-proof`, `locator-pin`
   * (`services/handles/config.ts`). Honoured only under `ENVIRONMENT`
   * `development` or `staging` and only while the handles chain is Base Sepolia.
   */
  HANDLES_SKIP_UNBUILT_GATES?: string;
  /** A claim's relay delay as `min,max` seconds (rule 3: minutes to hours); unset, 600,10800. */
  HANDLES_RELAY_DELAY_S?: string;
  /**
   * Seconds a claim lands at least after its account's deployment (rule 3: never
   * the same hour); unset, 3600. The Sepolia test deployment shortens it so a
   * device test finishes in a session.
   */
  HANDLES_DEPLOY_GAP_S?: string;
  /** A rename's release delay as `min,max` seconds (rule 3: one to seven days); unset, 86400,604800. */
  HANDLES_RELEASE_DELAY_S?: string;
  /**
   * The one-time account factory the `addresses` check computes addresses under
   * (0083 rule 4), with its init code hash. Both unset: the shared fixture's
   * placeholder (ASSUMPTION(0086 ruling A)); one without the other refuses.
   */
  ONE_TIME_FACTORY?: string;
  ONE_TIME_INIT_CODE_HASH?: string;
  /** Optional `CofferdamRelayPaymaster` sponsoring `CofferdamOneTimeAccount` clones (`CLONE_RUNTIME_CODE_HASH`). */
  ONE_TIME_PAYMASTER_ADDRESS?: string;
  /**
   * Optional OT2 one-time generation (decision 0141, `one-time-account-protocol.md`;
   * unset in `wrangler.jsonc` while OT2 remains `BLOCK DEPLOY`): its factory,
   * ERC-1167 init code hash (for multi-generation address registration alongside
   * OT1), and `CofferdamOT2Paymaster` address. All stay optional and fail closed
   * if half-configured or pointing at the test fixture placeholder.
   */
  ONE_TIME_OT2_FACTORY?: string;
  ONE_TIME_OT2_INIT_CODE_HASH?: string;
  ONE_TIME_OT2_PAYMASTER_ADDRESS?: string;
  /** The authenticated handle routes' per-account bucket (`handles-acct:<account>`), counted after the gate. */
  HANDLES_ACCOUNT_RL?: RateLimit;

  // ── Service bindings ────────────────────────────────────────────
  /**
   * cofferdam-attester service binding (Session 3+). Exposes the
   * `signBind` RPC method via Cloudflare's Workers RPC. Resolves at
   * runtime — at typecheck time we use `Service<AttesterRpc>` so the
   * `env.ATTESTER.signBind(...)` call is fully typed.
   */
  ATTESTER: Service<AttesterRpc>;
  /**
   * The push relay's named entrypoint `Events` (workspace decision 0131): the plane's job events go to a phone's sealed
   * address through it. Unbound, nothing is sent (`services/notify.ts`).
   */
  PUSH_EVENTS?: PushEventsBinding;
  // PROVER: Service<ProverRpc>;  // Sessions 4-5

  // ── Agents (workspace decision 0133 rules 5 to 7; routes/agents.ts, services/agents/) ──
  /** `/v1/agents/*` is a 404 unless this is exactly `"true"`; `"false"` in `wrangler.jsonc`. */
  AGENTS_ENABLED?: string;
  /** One object per account root: its agents and the plan's cap, and the run reservations (`plane:global` for the plane's; `plane:global:paid` too once paid use has a limit of its own). Migration `v13-agents`. */
  AGENT_HUB_DO?: DurableObjectNamespace<AgentHubDO>;
  /** One object per agent, named `<root>:<id>`: its sealed instruction, routine, last 20 results. Migration `v13-agents`. */
  AGENT_DO?: DurableObjectNamespace<AgentDO>;
  /**
   * Computer use (workspace decision 0136 C8, proposed): exactly `"on"` lets a bot that opted in browse; anything else,
   * or unset, and the `browse` tool is never offered and `BROWSER_RUN` is never read (`services/browse/browserEnv.ts`).
   * `"off"` in `wrangler.jsonc`. Setting it back to `"off"` is the kill switch: the executor reads it before every action.
   */
  COMPUTER_USE?: string;
  /** x402 payments from a browsing run (decision 0136 C6, C8, proposed): exactly `"on"`, Base Sepolia only; `"off"` in `wrangler.jsonc`. */
  X402_PAYMENTS?: string;
  /**
   * Page reads for the chat and the bots (the founder, 2026-12-15; `services/web/`): exactly `"on"` offers the gated tool
   * `web_read` (one public page as text through Browser Run's `markdown` quick action, through `BROWSER_RUN`) to a
   * signed-in person whose plan has `webSearch` (Pro, Max, Ultra; `DEV_PRO_ROOTS`); anything else, or unset, and it is
   * neither offered nor run. `"off"` in `wrangler.jsonc`.
   */
  WEB_READ?: string;
  /**
   * Secret, for the Work Engine's market data (a later build; the founder, 2026-12-15): Firecrawl's API key, read only by
   * `services/web/firecrawl.ts`, which no tool calls yet. Unset, that client is unconfigured.
   */
  FIRECRAWL_API_KEY?: string;
  /** Optional: Firecrawl's API base, `https://api.firecrawl.dev` when unset; an `https://` origin only, else unconfigured. */
  FIRECRAWL_BASE_URL?: string;
  /**
   * Browser Run (decision 0136 C2.1), reached only through the Worker `cofferdam-browser` (`browser/`), which holds the
   * only `BROWSER` binding: its named entrypoint `BrowserEntrypoint` over this service binding (`services/browse/remote.ts`:
   * `newDriver()` for computer use, `markdown()` for `web_read`). The plane has no `browser` binding (the founder,
   * 2026-12-15). Unbound, no browser and no page reads.
   */
  BROWSER_RUN?: BrowserRunBinding;
  /**
   * The secret an agent's name, instruction and results are sealed under at rest (AES-256-GCM, a key derived with
   * HKDF-SHA-256; at least 32 characters). Unset, the routes answer `503 agent_key_unprovisioned`. Rotating it makes
   * every stored agent unreadable.
   */
  AGENT_KEY?: string;
  /** One step of an agent's run (`services/agents/run.ts`); unset, DeepSeek V4.1 Flash, today's Thinking model. */
  AGENT_RUN_MODEL?: string;
  /**
   * The pin of `agent-browse` (workspace decision 0136 C1.1). Runs that may browse run on `agent-run` since 2026-12-15;
   * this pin is the switch: a model outside `BROWSE_MODELS` here (or on `agent-run`) turns browsing off.
   */
  AGENT_BROWSE_MODEL?: string;

  // ── Code Mode (workspace decision 0134 rule 4; src/codemode/) ──
  /**
   * Which ops' models write code against `cofferdam.*` instead of calling the direct tools: `"off"` (or unset) or a
   * comma list of ops (`"agent-run"`, `"agent-run,chat-tool"`). Only the ops in `CODEMODE_OPS` count, and a Gemma
   * model is never on it whatever the list says. Off, every tool call still passes the layer as one direct call.
   */
  CODEMODE?: string;
  /**
   * The Worker Loader binding Code Mode's sandbox runs in (`worker_loaders` in `wrangler.jsonc`): a Dynamic Worker with
   * no network, no binding and an empty env per run. Unbound, every op falls back to the direct tools.
   */
  LOADER?: WorkerLoader;

  // ── Durable Object namespaces (provisioned in later sessions) ───
  // SESSION_DO: DurableObjectNamespace;
}
