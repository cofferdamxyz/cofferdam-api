// Copyright (c) 2026 Cofferdam Inc
// SPDX-License-Identifier: Apache-2.0
import { Hono } from 'hono';
import { chainContext } from '../chain/chains.js';
import type { Env } from '../env.js';
import { createHandlesRoutes } from '../routes/handles.js';
import { createHandlesWriteRoutes, defaultHandlesWriteDeps } from '../routes/handlesWrite.js';
import { checkOnChainAuthority } from '../services/authorityCheck.js';
import { readRebindPending } from '../services/handles/binding.js';
import { runHandlesCron } from '../services/handles/cron.js';
import { decodeSessionAttestationV2 } from '../services/sessionAttestation.js';
import { generation, moduleAddress } from './policy.js';
import { parseAbi, decodeAbiParameters, encodeAbiParameters, isHex, parseAbiParameters, size, slice, type Hex } from 'viem';

const fields = parseAbiParameters('bytes32,bytes32,uint256,uint256,bytes,string');
// Android's API writes the signing APK here and iOS the RP's website. The caller declares it and brings its own key, so
// this filters honest clients and authenticates neither an app nor a phone (workspace decision 0148, 2026-12-25).
const origins: readonly unknown[] = [
  'android:apk-key-hash:uvsZNIb_HP1Wi60eixsjaegt7bMJTGhO9JOhVjxU104',
  'https://cofferdam-dev.pages.dev',
];
const rpHash = '0x97fcbdd1fedabb8d55e8a079c29210d217ba12d92837618f0331c027b488ecf4';

// Check the exact assertion consumed by the dev authority. This gate supplements
// on-chain verification. It never issues a ceremony signature or signs a digest.
export function matchesDev(signature: Hex): boolean {
  try {
    if (!isHex(signature, { strict: true }) || signature.length > 8194 || signature.length % 2) return false;
    const decoded = decodeAbiParameters(fields, signature);
    if (encodeAbiParameters(fields, decoded) !== signature.toLowerCase()) return false;
    const [, , , , auth, client] = decoded;
    if (size(auth) < 37 || slice(auth, 0, 32) !== rpHash || (Number(slice(auth, 32, 33)) & 5) !== 5) return false;
    const data = JSON.parse(client) as Record<string, unknown>;
    return data.type === 'webauthn.get' && origins.includes(data.origin) &&
      (data.crossOrigin === false || data.crossOrigin === undefined) && !('topOrigin' in data);
  } catch {
    return false;
  }
}

export { PopReplayDO } from '../services/popReplayDO.js';
export { AccountSuccessionDO } from '../services/accountSuccessionDO.js';
export { KeyBudgetDO } from '../services/keyBudgetDO.js';

const anchor = '0xbFc41E4C82A08719c0EE1f89b1358075d31F7993';
const tables = {
  8453: {},
  84532: {
    WebAuthnPasskeyAuthority: { address: moduleAddress },
    NullifierRegistry: { address: '0x7786829667C08998cF3c5675D3457290a20fbF2c' },
    CofferdamAccountFactory4337: {
      address: generation.factory,
      // Read from the isolated paymaster. Never inherit shared account code.
      accountCodes: [{ hash: '0x1c0cf7b94772566a633447290548995a9f8a813caf3d5d4e1b911955ee1c5077', size: 20687, maskOffsets: [19785, 19839] }],
    },
  },
} as const;

const routes = new Hono<{ Bindings: Env }>();
routes.route('/v1/handles', createHandlesRoutes());
routes.route('/v1/handles', createHandlesWriteRoutes({
  ...defaultHandlesWriteDeps,
  authorityCheck: (env, att) => checkOnChainAuthority(att, env, tables),
  rebindPending: (env, account, chainId) => readRebindPending(env, account, chainId, tables),
  async bound(env, account, chainId) {
    const chain = chainContext(env, chainId, tables);
    if (!chain || chainId !== 84532) throw Error('Wrong development chain');
    return chain.client.readContract({
      address: tables[84532].NullifierRegistry.address,
      abi: parseAbi(['function isAccountBound(address) view returns (bool)']),
      functionName: 'isAccountBound', args: [account],
    });
  },
}));

function configured(env: Env) {
  return env.ENVIRONMENT === 'development' && env.HANDLE_ANCHOR_ADDRESS === anchor &&
    env.BASE_SEPOLIA_RPC_URL === 'https://sepolia.base.org' && env.CSA1_V1_ACCEPTED === 'false' &&
    env.HANDLES_DB && env.HANDLE_REGISTRAR_KEY && env.HANDLES_MAP_KEY && env.KEY_BUDGET_DO &&
    env.ACCOUNT_SUCCESSION_DO && env.POP_REPLAY_DO;
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.origin !== 'http://127.0.0.1:18085' || url.search || request.headers.has('origin')) return new Response(null, { status: 403 });
    const read = request.method === 'GET' && /^\/v1\/handles\/[a-z0-9-]{3,64}\/available$/.test(url.pathname);
    const write = request.method === 'POST' && /^\/v1\/handles\/(mine|hold|claim)$/.test(url.pathname);
    if (!read && !write) return new Response(null, { status: 404 });
    if (!configured(env)) return new Response(null, { status: 503 });
    if (write) {
      // Additional origin restriction only. The routes verify signature, tier, DPoP and authority.
      const token = /^DPoP (csa1:\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
      try {
        const att = decodeSessionAttestationV2(token);
        if (att.chainId !== 84532 || att.alg !== 'webauthn' || !matchesDev(att.sig)) throw Error();
      } catch {
        return new Response(null, { status: 401 });
      }
    }
    return routes.fetch(request, env);
  },
  async scheduled(_event: ScheduledController, env: Env) {
    if (!configured(env)) throw Error('Dev handles unconfigured');
    await runHandlesCron(env, { now: Date.now });
  },
};
