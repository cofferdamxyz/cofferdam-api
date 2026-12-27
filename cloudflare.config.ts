import { bindings, defineConfig, exports, triggers } from "cf/config";

// Cofferdam API Worker — Cloudflare config (decision 0126).
// No accountId, no secrets in this file (set secrets via
// `npx wrangler secret put <NAME> --name cofferdam-api`).
export default defineConfig({
	worker: {
		name: "cofferdam-api",
		compatibilityDate: "2026-05-30",
		compatibilityFlags: [
			"nodejs_compat",
			"temporal",
		],
		entrypoint: "src/index.ts",
		// The workers.dev hostname serves end-to-end testing from the RN app.
		workersDev: true,
		// Observability — Workers Logs on without automatic invocation records (decision 0081 Rulings 12).
		observability: {
			enabled: true,
			logs: {
				invocationLogs: false,
			},
		},
		// Zone route putting /v1/* of cofferdam.xyz on this Worker ahead of the Pages site,
		// plus the handle registry scheduled run (src/services/handles/cron.ts).
		triggers: [
			triggers.fetch({
				pattern: "cofferdam.xyz/v1/*",
				zone: "cofferdam.xyz",
			}),
			triggers.scheduled({
				schedule: "* * * * *",
			}),
		],
		exports: {
			BindBundleDO: exports.durableObject({ storage: "sqlite" }),
			ActivityDO: exports.durableObject({ storage: "sqlite" }),
			ChatUsageDO: exports.durableObject({ storage: "sqlite" }),
			HiringAreaDO: exports.durableObject({ storage: "sqlite" }),
			PopReplayDO: exports.durableObject({ storage: "sqlite" }),
			VaultHandoffDO: exports.durableObject({ storage: "sqlite" }),
			AttachmentQuotaDO: exports.durableObject({ storage: "sqlite" }),
			AttachmentIssuerDO: exports.durableObject({ storage: "sqlite" }),
			KeyBudgetDO: exports.durableObject({ storage: "sqlite" }),
			KycDO: exports.durableObject({ storage: "sqlite" }),
			OnrampDO: exports.durableObject({ storage: "sqlite" }),
			VaultQuotaDO: exports.durableObject({ storage: "sqlite" }),
			AccountSuccessionDO: exports.durableObject({ storage: "sqlite" }),
			WorkerScheduleDO: exports.durableObject({ storage: "sqlite" }),
			AgentHubDO: exports.durableObject({ storage: "sqlite" }),
			AgentDO: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			// Variables — non-secret.
			ENVIRONMENT: bindings.text("staging"),
			BASE_SEPOLIA_RPC_URL: bindings.text("https://sepolia.base.org"),
			BASE_MAINNET_ENABLED: bindings.text("false"),
			AA_MAINNET_TEST_RELAY: bindings.text("false"),
			KYC_ENABLED: bindings.text("false"),
			AGENTS_ENABLED: bindings.text("true"),
			CODEMODE: bindings.text("off"),
			KYC_ENFORCEMENT: bindings.text("false"),
			INTEGRITY_ENABLED: bindings.text("false"),
			PEPPER_ENABLED: bindings.text("false"),
			ONRAMP_ENABLED: bindings.text("false"),
			ESCROW_CREATE_ENABLED: bindings.text("true"),
			ESCROW_ARBITERS: bindings.text("{\"84532\":\"0x48fDe2B5aF92BF4BE2Cc82DE71e7a87774CFF735\"}"),
			JOBS_TEST_UNBOUND_OFFERS: bindings.text("true"),
			RELAYER_SIGNER: bindings.text("cdp"),
			RELAYER_CDP_ADDRESS: bindings.text("0x8b5A7b1A2C764569d9a6D3AE8Fb6A4b3FA444176"),
			HANDLE_REGISTRAR_SIGNER: bindings.text("cdp"),
			HANDLE_REGISTRAR_CDP_ADDRESS: bindings.text("0xDE3787c7239112E18e926ddc3282B16F8C5dE4ff"),
			KEY_BUDGETS: bindings.text(
				"{\"relayer\":{\"calls\":100,\"gasWei\":\"300000000000000\",\"hardCalls\":5000,\"hardGasWei\":\"5000000000000000\"},\"registrar\":{\"calls\":50,\"gasWei\":\"100000000000000\",\"hardCalls\":2000,\"hardGasWei\":\"4000000000000000\"},\"escrowCreator\":{\"calls\":20,\"gasWei\":\"500000000000000\",\"hardCalls\":200,\"hardGasWei\":\"5000000000000000\"}}",
			),
			CELO_RPC_URL: bindings.text("https://forno.celo.org"),
			SQD_PORTAL_URL: bindings.text("https://portal.sqd.dev/datasets/base-sepolia"),
			HANDLES_SKIP_UNBUILT_GATES: bindings.text("device-attestation,install-proof,locator-pin"),
			HANDLES_RELAY_DELAY_S: bindings.text("30,120"),
			HANDLES_RELEASE_DELAY_S: bindings.text("60,300"),
			HANDLES_DEPLOY_GAP_S: bindings.text("60"),
			HANDLES_QUARANTINE_DAYS: bindings.text("1"),
			HANDLE_ANCHOR_ADDRESS: bindings.text("0x8b346614EBC7eE242eCB2Bb5F04D9CBF91ed1aA8"),
			ONE_TIME_FACTORY: bindings.text("0x19d57AF6Dc6CBc833EBBc58a06Cc4DCBBF84F945"),
			ONE_TIME_INIT_CODE_HASH: bindings.text("0x6c5c14033878ecc4196fb66503183ed598c4ee201a4f608be9a2460fe7a42c82"),
			ONE_TIME_PAYMASTER_ADDRESS: bindings.text("0xd23c25Ee317dB522a572Db423E2AC76c70585C9a"),
			ACTIVITY_INDEX_FROM_BLOCK: bindings.text("64057465"),
			ACTIVITY_LOG_RANGE: bindings.text("200"),
			CHAT_MONTHLY_USD_CAP: bindings.text("0.06"),
			CHAT_THINKING_HIGH_FLOOR: bindings.text("0.7"),
			CHAT_HIRE_FLOOR: bindings.text("0.5"),
			CHAT_TOOLS: bindings.text("on"),
			CHAT_ONE_MODEL: bindings.text("on"),
			CHAT_HOST: bindings.text("workers-ai"),
			COMPUTER_USE: bindings.text("on"),
			X402_PAYMENTS: bindings.text("off"),
			WEB_READ: bindings.text("on"),
			AI_MONTHLY_BUDGET_USD: bindings.text("500"),
			AI_GATEWAY_ID: bindings.text("cofferdam-strict"),
			AI_GATEWAY_DOCUMENTS_ID: bindings.text("cofferdam-documents"),
			SPEAK_PROVIDER: bindings.text("gemini"),
			VERTEX_PROJECT: bindings.text("cofferdam-vertex-ai"),
			VERTEX_BYOK_ALIAS: bindings.text("vertex-ai-key"),
			LIVE_VOICE: bindings.text("on"),
			LIVE_SEARCH: bindings.text("on"),
			AI_GATEWAY_VOICE_ID: bindings.text("cofferdam-voice"),
			WORK_EMBED_MODEL: bindings.text(
				"litertlm:litert-community/embeddinggemma-2-text-270m-litert-lm:embeddinggemma-2-text-270m.litertlm",
			),
			WORK_EMBED_CLOUD_MODEL: bindings.text("@cf/google/embeddinggemma-2"),

			// Version metadata
			CF_VERSION_METADATA: bindings.versionMetadata(),

			// Service bindings
			ATTESTER: bindings.worker({ worker: "cofferdam-attester" }),
			PUSH_EVENTS: bindings.worker({ worker: "cofferdam-push-relay", exportName: "Events" }),
			BROWSER_RUN: bindings.worker({ worker: "cofferdam-browser", exportName: "BrowserEntrypoint" }),

			// Durable Objects
			BIND_BUNDLES_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "BindBundleDO" }),
			ACTIVITY_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "ActivityDO" }),
			CHAT_USAGE_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "ChatUsageDO" }),
			HIRING_AREA_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "HiringAreaDO" }),
			POP_REPLAY_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "PopReplayDO" }),
			VAULT_HANDOFF_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "VaultHandoffDO" }),
			ATTACHMENT_QUOTA_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "AttachmentQuotaDO" }),
			ATTACHMENT_ISSUER_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "AttachmentIssuerDO" }),
			KEY_BUDGET_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "KeyBudgetDO" }),
			KYC_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "KycDO" }),
			ONRAMP_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "OnrampDO" }),
			VAULT_QUOTA_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "VaultQuotaDO" }),
			ACCOUNT_SUCCESSION_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "AccountSuccessionDO" }),
			WORKER_SCHEDULE_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "WorkerScheduleDO" }),
			AGENT_HUB_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "AgentHubDO" }),
			AGENT_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "AgentDO" }),

			// Workers AI & Code Mode sandbox loader
			AI: bindings.ai({}),
			LOADER: bindings.workerLoader(),

			// Rate limits
			SELF_VERIFY_RL: bindings.rateLimit({ namespace: "1101", simple: { limit: 30, period: 60 } }),
			SELF_PICKUP_RL: bindings.rateLimit({ namespace: "1102", simple: { limit: 60, period: 60 } }),
			AA_RELAY_RL: bindings.rateLimit({ namespace: "1103", simple: { limit: 30, period: 60 } }),
			CEREMONY_RL: bindings.rateLimit({ namespace: "1104", simple: { limit: 10, period: 60 } }),
			CHAT_RL: bindings.rateLimit({ namespace: "1105", simple: { limit: 20, period: 60 } }),
			CHAT_GLOBAL_RL: bindings.rateLimit({ namespace: "1150", simple: { limit: 1200, period: 60 } }),
			CHAT_IP_RL: bindings.rateLimit({ namespace: "1106", simple: { limit: 120, period: 60 } }),
			SELF_PICKUP_IP_RL: bindings.rateLimit({ namespace: "1107", simple: { limit: 120, period: 60 } }),
			CEREMONY_IP_RL: bindings.rateLimit({ namespace: "1108", simple: { limit: 120, period: 60 } }),
			AA_RELAY_IP_RL: bindings.rateLimit({ namespace: "1109", simple: { limit: 120, period: 60 } }),
			AA_TEST_RELAY_RL: bindings.rateLimit({ namespace: "1115", simple: { limit: 4, period: 60 } }),
			WORK_RL: bindings.rateLimit({ namespace: "1110", simple: { limit: 30, period: 60 } }),
			WORK_IP_RL: bindings.rateLimit({ namespace: "1111", simple: { limit: 120, period: 60 } }),
			VAULT_RL: bindings.rateLimit({ namespace: "1112", simple: { limit: 60, period: 60 } }),
			VAULT_IP_RL: bindings.rateLimit({ namespace: "1113", simple: { limit: 120, period: 60 } }),
			VAULT_GLOBAL_RL: bindings.rateLimit({ namespace: "1114", simple: { limit: 600, period: 60 } }),
			HANDLES_IP_RL: bindings.rateLimit({ namespace: "1121", simple: { limit: 120, period: 60 } }),
			HANDLES_GLOBAL_RL: bindings.rateLimit({ namespace: "1122", simple: { limit: 600, period: 60 } }),
			HANDSHAKE_PUT_IP_RL: bindings.rateLimit({ namespace: "1123", simple: { limit: 10, period: 60 } }),
			HANDSHAKE_PUT_GLOBAL_RL: bindings.rateLimit({ namespace: "1124", simple: { limit: 120, period: 60 } }),
			HANDLES_ACCOUNT_RL: bindings.rateLimit({ namespace: "1125", simple: { limit: 20, period: 60 } }),
			ATTACHMENT_GLOBAL_RL: bindings.rateLimit({ namespace: "1126", simple: { limit: 600, period: 60 } }),
			ATTACHMENT_IP_RL: bindings.rateLimit({ namespace: "1127", simple: { limit: 60, period: 60 } }),
			ATTACHMENT_RL: bindings.rateLimit({ namespace: "1128", simple: { limit: 10, period: 60 } }),
			BRS_MINT_RL: bindings.rateLimit({ namespace: "1129", simple: { limit: 4, period: 60 } }),
			BRS_MINT_GLOBAL_RL: bindings.rateLimit({ namespace: "1130", simple: { limit: 60, period: 60 } }),
			BRS_MINT_IP_RL: bindings.rateLimit({ namespace: "1131", simple: { limit: 10, period: 60 } }),
			KYC_GLOBAL_RL: bindings.rateLimit({ namespace: "1132", simple: { limit: 300, period: 60 } }),
			KYC_IP_RL: bindings.rateLimit({ namespace: "1133", simple: { limit: 60, period: 60 } }),
			KYC_RL: bindings.rateLimit({ namespace: "1134", simple: { limit: 30, period: 60 } }),
			KYC_WRITE_RL: bindings.rateLimit({ namespace: "1135", simple: { limit: 6, period: 60 } }),
			ONRAMP_GLOBAL_RL: bindings.rateLimit({ namespace: "1136", simple: { limit: 120, period: 60 } }),
			ONRAMP_IP_RL: bindings.rateLimit({ namespace: "1137", simple: { limit: 30, period: 60 } }),
			ONRAMP_RL: bindings.rateLimit({ namespace: "1138", simple: { limit: 30, period: 60 } }),
			ONRAMP_WRITE_RL: bindings.rateLimit({ namespace: "1139", simple: { limit: 4, period: 60 } }),
			ONRAMP_WEBHOOK_RL: bindings.rateLimit({ namespace: "1140", simple: { limit: 600, period: 60 } }),
			INTEGRITY_GLOBAL_RL: bindings.rateLimit({ namespace: "1141", simple: { limit: 300, period: 60 } }),
			INTEGRITY_IP_RL: bindings.rateLimit({ namespace: "1142", simple: { limit: 20, period: 60 } }),
			PEPPER_GLOBAL_RL: bindings.rateLimit({ namespace: "1143", simple: { limit: 120, period: 60 } }),
			PEPPER_IP_RL: bindings.rateLimit({ namespace: "1144", simple: { limit: 10, period: 60 } }),
			PEPPER_RL: bindings.rateLimit({ namespace: "1145", simple: { limit: 4, period: 60 } }),
			ESCROW_GLOBAL_RL: bindings.rateLimit({ namespace: "1146", simple: { limit: 60, period: 60 } }),
			ESCROW_IP_RL: bindings.rateLimit({ namespace: "1147", simple: { limit: 10, period: 60 } }),
			ESCROW_RL: bindings.rateLimit({ namespace: "1148", simple: { limit: 2, period: 60 } }),
			CHAT_SPEAK_RL: bindings.rateLimit({ namespace: "1149", simple: { limit: 30, period: 60 } }),

			// D1 databases (migrations live in migrations/work and migrations/handles:
			// `cf d1 migrations apply <id> --dir migrations/work` or `--dir migrations/handles`)
			WORK_DB: bindings.d1({
				name: "cofferdam-work",
				id: "bcaf84d1-c870-4e4e-85e9-6b0dd822ecd5",
				dev: { remote: true },
			}),
			HANDLES_DB: bindings.d1({
				name: "cofferdam-handles-sepolia",
				id: "1e76a7d6-1c48-4abf-809a-bcacbc2aa66e",
			}),

			// Vectorize indexes
			TOKEN_REGISTRY: bindings.vectorize({
				name: "token-registry-v2",
				dev: { remote: true },
			}),
			JOBS_LISTINGS: bindings.vectorize({
				name: "jobs-listings-v2",
				dev: { remote: true },
			}),

			// R2 buckets
			VAULT: bindings.r2({ name: "cofferdam-vault" }),
			VOICE_PREVIEWS: bindings.r2({ name: "cofferdam-voice-previews" }),
		},
	},
});
