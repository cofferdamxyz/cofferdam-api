// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Cofferdam API Worker — entry point.
 *
 * Hono app composed of feature-scoped sub-routers. New surfaces are
 * added by creating `src/routes/<feature>.ts` exporting a Hono
 * sub-router and mounting it here.
 *
 * Run locally: `yarn dev` (wrangler dev on :8787).
 * Deploy:     `yarn deploy` (wrangler deploy to Cloudflare).
 */

import { webFaviconRoutes } from './routes/webFavicon.js';
import { Hono, type Context } from 'hono';

// Durable Object classes must be exported from the Worker entry module.
export { BindBundleDO } from './services/bindBundleDO.js';
export { ActivityDO } from './services/activityDO.js';
export { ChatUsageDO } from './services/chatUsageDO.js';
export { AttachmentIssuerDO } from './services/attachmentIssuerDO.js';
export { AttachmentQuotaDO } from './services/attachmentQuotaDO.js';
export { HiringAreaDO } from './services/work/hiringAreaDO.js';
export { PopReplayDO } from './services/popReplayDO.js';
export { KeyBudgetDO } from './services/keyBudgetDO.js';
export { KycDO } from './services/kycDO.js';
export { OnrampDO } from './services/onrampDO.js';
export { VaultHandoffDO } from './services/vaultHandoffDO.js';
export { VaultQuotaDO } from './services/vaultQuotaDO.js';
export { AccountSuccessionDO } from './services/accountSuccessionDO.js';
export { WorkerScheduleDO } from './services/schedule/workerScheduleDO.js';
export { AgentHubDO } from './services/agents/hubDO.js';
export { AgentDO } from './services/agents/agentDO.js';
// The tool layer's named entrypoint for the connector's service binding (workspace build plan B3).
export { ToolsEntrypoint } from './tools/entrypoint.js';
export { AttachmentKeysEntrypoint } from './routes/attachmentKeysEntrypoint.js';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { BaseError } from 'viem';
import type { Env } from './env.js';
import { activityRoutes } from './routes/activity.js';
import { agentRoutes } from './routes/agents.js';
import { chatRoutes } from './routes/chat.js';
import { speakRoutes } from './routes/speak.js';
import { voicePreviewRoutesDefault } from './routes/voicePreviews.js';
import { liveRoutes } from './routes/live.js';
import { attesterRoutes } from './routes/attester.js';
import { ceremonyRoutes } from './routes/ceremony.js';
import { enterpriseRoutes } from './routes/enterprise.js';
import { healthRoutes } from './routes/health.js';
import { pepperRoutes } from './routes/pepper.js';
import { privacyRoutes } from './routes/privacy.js';
import { localeRoutes } from './routes/locale.js';
import { aaRoutes } from './routes/aa.js';
import { selfRoutes } from './routes/self.js';
import { sepoliaRoutes } from './routes/sepolia.js';
import { sessionRoutes } from './routes/session.js';
import { jobsRoutes } from './routes/jobs.js';
import { escrowRoutes } from './routes/jobsEscrow.js';
import { runJobsSweep } from './services/work/jobsSweep.js';
import { runEscrowWatch } from './services/escrows/watch.js';
import { jobRequestRoutes, offerRoutes } from './routes/jobRequests.js';
import { integrityRoutes } from './routes/integrity.js';
import { kycRoutes } from './routes/kyc.js';
import { onrampRoutes } from './routes/onramp.js';
import { workRoutes } from './routes/work.js';
import { workCorrectionRoutes } from './routes/workCorrections.js';
import { workListingRoutes } from './routes/workListing.js';
import { redactVaultPath, vaultRoutes } from './routes/vault.js';
import { attachmentRoutes } from './routes/attachments.js';
import { testnetRoutes } from './routes/testnet.js';
import { announcementsRoutes } from './routes/announcements.js';
import { handlesRoutes, redactHandlePath } from './routes/handles.js';
import { handlesWriteRoutes } from './routes/handlesWrite.js';
import { handlesSuccessionRoutes } from './routes/handlesSuccession.js';
import { handshakeRoutes } from './routes/handshake.js';
import { scheduleRoutes } from './routes/schedule.js';
import { runHandlesCron } from './services/handles/cron.js';
import { identityLogLine, scrubIdentifiers } from './services/identityLog.js';

const app = new Hono<{ Bindings: Env }>();

// ── Global middleware ──────────────────────────────────────────────
// CORS: browser callers are Cofferdam's own hosts (the site, the hosted
// ceremony page) plus local dev servers under ENVIRONMENT=development. The
// native app, Self's relayer and other servers send no Origin header and are
// unaffected. Any other origin gets no Access-Control-Allow-Origin header.
const ALLOWED_ORIGINS = new Set(['https://cofferdam.xyz', 'https://www.cofferdam.xyz', 'https://id.cofferdam.xyz']);
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
export function allowOrigin(origin: string, c: Context<{ Bindings: Env }>): string | undefined {
  if (ALLOWED_ORIGINS.has(origin)) return origin;
  if (c.env.ENVIRONMENT === 'development' && LOCAL_ORIGIN.test(origin)) return origin;
  return undefined;
}
app.use('*', cors({
  origin: allowOrigin,
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'DPoP', 'X-Cofferdam-Hiring'],
  maxAge: 86400,
}));

// Request log to Workers Logs. Cheap; very useful in dev. A Vault path names
// an account and an object, so its line drops both (routes/vault.ts); a
// handle path names a handle and a share link its token, so theirs drop
// those (routes/handles.ts, workspace decision 0086).
app.use('*', logger((line) => console.log(redactHandlePath(redactVaultPath(line)))));

// ── Root info ──────────────────────────────────────────────────────
app.get('/', (c) => {
  return c.json({
    service: 'cofferdam-api',
    version: '0.0.0',
    environment: c.env.ENVIRONMENT,
    routes: [
      { method: 'GET', path: '/health' },
      { method: 'GET', path: '/v1/locale' },
      { method: 'GET', path: '/sepolia/block-height' },
      { method: 'GET', path: '/sepolia/contracts' },
      { method: 'GET', path: '/v1/enterprise/resolve?domain=' },
      { method: 'GET', path: '/v1/enterprise/companies/:companyAnchor' },
      { method: 'POST', path: '/v1/enterprise/links' },
      { method: 'GET', path: '/v1/enterprise/links?companyAnchor=' },
      { method: 'GET', path: '/v1/enterprise/links/check?companyAnchor=&consumerId=' },
      { method: 'POST', path: '/v1/enterprise/links/:companyAnchor/:consumerId/revoke' },
      { method: 'GET', path: '/v1/activity?address=' },
      { method: 'GET', path: '/v1/activity/check?address=&sinceBlock=' },
      { method: 'POST', path: '/v1/activity/webhooks/cdp' },
      { method: 'POST', path: '/v1/chat' },
      { method: 'GET', path: '/v1/chat/usage?account=' },
      { method: 'POST', path: '/v1/chat/speak' },
      { method: 'POST', path: '/v1/attester/test-sign', environment: 'development' },
      { method: 'POST', path: '/v1/self/verify' },
      { method: 'GET', path: '/v1/self/bind-bundle/:account' },
      { method: 'POST', path: '/v1/session/verify-attestation' },
      { method: 'POST', path: '/v1/aa/user-operation' },
      { method: 'POST', path: '/v1/ceremony/first-high' },
      { method: 'POST', path: '/v1/work/parse' },
      { method: 'POST', path: '/v1/work/document' },
      { method: 'PUT', path: '/v1/work/listing' },
      { method: 'DELETE', path: '/v1/work/listing' },
      { method: 'POST', path: '/v1/work/listing/personhood' },
      { method: 'POST', path: '/v1/work/corrections' },
      { method: 'POST', path: '/v1/jobs/intent' },
      { method: 'GET', path: '/v1/privacy/ai' },
      { method: 'PUT', path: '/v1/vault/:account/objects/:kind/:id' },
      { method: 'GET', path: '/v1/vault/:account/objects/:kind/:id' },
      { method: 'HEAD', path: '/v1/vault/:account/objects/:kind/:id' },
      { method: 'DELETE', path: '/v1/vault/:account/objects/:kind/:id' },
      { method: 'POST', path: '/v1/vault/:account/list' },
      { method: 'DELETE', path: '/v1/vault/:account' },
      { method: 'PUT', path: '/v1/vault/:account/handover/:keyHash' },
      { method: 'GET', path: '/v1/vault/:account/handover/:keyHash' },
      { method: 'GET', path: '/v1/handles/:label/available' },
      { method: 'GET', path: '/v1/handles/:label' },
      { method: 'GET', path: '/v1/handles/search?q=' },
      { method: 'GET', path: '/v1/handles/:label/inbox' },
      { method: 'GET', path: '/v1/handles/registrar' },
      { method: 'POST', path: '/v1/handles/mine' },
      { method: 'POST', path: '/v1/handles/hold' },
      { method: 'POST', path: '/v1/handles/claim' },
      { method: 'POST', path: '/v1/handles/succession' },
      { method: 'GET', path: '/v1/handles/succession/:account' },
      { method: 'POST', path: '/v1/handles/:label/discoverable' },
      { method: 'POST', path: '/v1/handles/:label/addresses' },
      { method: 'POST', path: '/v1/handles/:label/release' },
      { method: 'POST', path: '/v1/handles/:label/rename' },
      { method: 'POST', path: '/v1/handles/:label/hold-record' },
      { method: 'POST', path: '/v1/handles/:label/advance' },
      { method: 'POST', path: '/v1/handles/:label/unfreeze' },
      { method: 'POST', path: '/v1/handles/:label/verified' },
      { method: 'POST', path: '/v1/handshake/links' },
      { method: 'GET', path: '/v1/handshake/links/:token' },
      { method: 'GET', path: '/v1/announcements?after=' },
      { method: 'POST', path: '/v1/testnet/brs/mint' },
    ],
    docs: 'https://github.com/cofferdamxyz/cofferdam-api/blob/main/README.md',
  });
});

// ── Sub-routers ────────────────────────────────────────────────────
app.route('/health', healthRoutes);
app.route('/v1/privacy', privacyRoutes);
app.route('/v1/web', webFaviconRoutes);
app.route('/sepolia', sepoliaRoutes);
app.route('/v1/attester', attesterRoutes);
app.route('/v1/self', selfRoutes);
app.route('/v1/enterprise', enterpriseRoutes);
app.route('/v1/activity', activityRoutes);
app.route('/v1/chat/speak', speakRoutes);
app.route('/v1/voice', voicePreviewRoutesDefault);
app.route('/v1/live', liveRoutes);
app.route('/v1/chat', chatRoutes);
app.route('/v1/session', sessionRoutes);
app.route('/v1/aa', aaRoutes);
app.route('/v1/ceremony', ceremonyRoutes);
app.route('/v1/locale', localeRoutes);
app.route('/v1/work', workRoutes);
app.route('/v1/work', workListingRoutes);
app.route('/v1/work', workCorrectionRoutes);
app.route('/v1/work', offerRoutes);
app.route('/v1/jobs', jobsRoutes);
app.route('/v1/jobs', escrowRoutes);
app.route('/v1/jobs', jobRequestRoutes);
app.route('/v1/assignments', scheduleRoutes);
app.route('/v1/vault', vaultRoutes);
app.route('/v1/messages/attachments', attachmentRoutes);
app.route('/v1/testnet', testnetRoutes);
// Off (404) unless KYC_ENABLED is "true", so it is not in the list above either (workspace decision 0103).
app.route('/v1/kyc', kycRoutes);
// The same, on INTEGRITY_ENABLED and its settings (workspace decision 0080, build order step 2).
app.route('/v1/integrity', integrityRoutes);
// The same, on PEPPER_ENABLED (build order step 3).
app.route('/v1/pepper', pepperRoutes);
// The same, on ONRAMP_ENABLED.
app.route('/v1/onramp', onrampRoutes);
// The same, on AGENTS_ENABLED (workspace decision 0133 rules 5 to 7).
app.route('/v1/agents', agentRoutes);
app.route('/v1/handles', handlesRoutes);
app.route('/v1/handles', handlesWriteRoutes);
app.route('/v1/handles', handlesSuccessionRoutes);
app.route('/v1/handshake', handshakeRoutes);
app.route('/v1/announcements', announcementsRoutes);

// ── 404 ────────────────────────────────────────────────────────────
app.notFound((c) => c.json({ ok: false, error: 'not_found' }, 404));

// ── 500 ────────────────────────────────────────────────────────────
/** Identity routes, whose unhandled errors are logged under the identity log policy (`services/identityLog.ts`). */
const IDENTITY_ROUTE = /^\/v1\/(self|aa|attester|integrity|pepper)(\/|$)/;

app.onError((err, c) => {
  if (IDENTITY_ROUTE.test(c.req.path)) {
    // A viem error's message carries the request's arguments (an op's call
    // data, a proof, a nullifier): log its name and short message, cut.
    const short = err instanceof BaseError ? err.shortMessage : err instanceof Error ? err.message : String(err);
    console.error(
      identityLogLine({
        event: 'unhandled',
        route: c.req.path.split('/').slice(0, 4).join('/'),
        name: err instanceof Error ? err.name : typeof err,
        message: scrubIdentifiers(short),
      }),
    );
  } else {
    console.error('[cofferdam-api] unhandled', err);
  }
  return c.json(
    {
      ok: false,
      error: 'internal_error',
      message: err instanceof Error ? err.message : String(err),
    },
    500,
  );
});

/**
 * The scheduled run (`wrangler.jsonc` `triggers.crons`): the handle
 * registry's sweep and the announcement indexer (`services/handles/cron.ts`),
 * and the job requests' sweep (`services/work/jobRequests.ts`): what nobody
 * reads is settled, and ended jobs go after their retention.
 * The default export stays the Hono app, which the tests call, with the
 * `scheduled` handler the Workers runtime looks for beside its `fetch`.
 */
export default Object.assign(app, {
  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(runHandlesCron(env, { now: () => Date.now() }));
    ctx.waitUntil(runJobsSweep(env, Date.now()));
    ctx.waitUntil(runEscrowWatch(env, Date.now()));
  },
});
