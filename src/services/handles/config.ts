// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The handle registry's settings read from the env (workspace decision 0086;
 * runbook `docs/runbooks/handles-build.md`, step 3), each with its default.
 *
 * **Unbuilt gates.** Three checks 0086 asks of the claim and the handle-scoped
 * requests wait on work not built anywhere yet:
 * - `device-attestation`: the App Attest or Play Integrity assertion on a hold
 *   and a claim (rule 4, q20), decision 0078's first build item;
 * - `install-proof`: 0082's install proof beside every handle-scoped request
 *   (q12), device-sync steps 6, 7 and 10;
 * - `locator-pin`: the pinned mirror locator's signature on a claim, a rename, a
 *   release, an advance and an unfreeze (q19), device-sync step 4.
 * `HANDLES_SKIP_UNBUILT_GATES` names those a deployment goes without (a comma
 * list). A gate not named refuses its routes with `503 <gate>_unbuilt`, so
 * nothing passes a check that does not exist by default. `ENVIRONMENT=production`
 * ignores the list, as does any environment but `development` and `staging`,
 * and so does any handles chain but Base Sepolia, whatever `ENVIRONMENT` says
 * (the review of 2026-11-19, M6: the production cut moves the chain, and a
 * forgotten `staging` must not carry the skips to Base mainnet). Production
 * refuses until each gate is built. The Sepolia test
 * deployment names all three; with them skipped a handle-scoped request needs the
 * account's High session and the handle key's signature, as 0086 rule 4 first
 * said (q12's recommended install proof is stronger).
 */

import { getAddress, type Address } from 'viem';

import { BASE_SEPOLIA_CHAIN_ID } from '../../chain/deployments.js';
import type { Env } from '../../env.js';

export const UNBUILT_GATES = ['device-attestation', 'install-proof', 'locator-pin'] as const;
export type UnbuiltGate = (typeof UNBUILT_GATES)[number];

/** The chain the anchor and the registry's typed data name: Base Sepolia until the production cut. */
export const HANDLES_CHAIN_ID: number = BASE_SEPOLIA_CHAIN_ID;

/**
 * Whether a deployment goes without `gate`: only `development` and `staging`
 * (the Sepolia deployment) may, and only on Base Sepolia; any other environment
 * (a typo included) or chain enforces it.
 */
export function skipsGate(env: Env, gate: UnbuiltGate, chainId: number = HANDLES_CHAIN_ID): boolean {
  if (chainId !== BASE_SEPOLIA_CHAIN_ID) return false;
  if (env.ENVIRONMENT !== 'development' && env.ENVIRONMENT !== 'staging') return false;
  return (env.HANDLES_SKIP_UNBUILT_GATES ?? '')
    .split(',')
    .map((s) => s.trim())
    .includes(gate);
}

/** `HANDLE_ANCHOR_ADDRESS`, or null while the anchor is not deployed. */
export function anchorAddressOf(env: Env): Address | null {
  const raw = env.HANDLE_ANCHOR_ADDRESS?.trim();
  return raw && /^0x[0-9a-fA-F]{40}$/.test(raw) ? getAddress(raw) : null;
}

/** A `min,max` pair of seconds, else the default. */
function delayRange(raw: string | undefined, fallback: [number, number]): [number, number] {
  const m = raw?.trim().match(/^(\d{1,8}),(\d{1,8})$/);
  if (!m) return fallback;
  const lo = Number(m[1]);
  const hi = Number(m[2]);
  return lo <= hi ? [lo, hi] : fallback;
}

/** A claim's relay delay (rule 3: minutes to hours): `HANDLES_RELAY_DELAY_S`, else 10 minutes to 3 hours. */
export const claimDelayRange = (env: Env) => delayRange(env.HANDLES_RELAY_DELAY_S, [600, 3 * 3600]);
/** A rename's release delay (rule 3: one to seven days): `HANDLES_RELEASE_DELAY_S`, else that. */
export const releaseDelayRange = (env: Env) => delayRange(env.HANDLES_RELEASE_DELAY_S, [86_400, 7 * 86_400]);

/**
 * How long after its account's deployment a claim may land at the earliest
 * (rule 3: "never share the hour or the bundle of the same account's
 * deployment"): `HANDLES_DEPLOY_GAP_S`, else an hour.
 */
export function deployGapS(env: Env): number {
  const raw = env.HANDLES_DEPLOY_GAP_S?.trim();
  return raw && /^\d{1,6}$/.test(raw) ? Number(raw) : 3600;
}

/** A uniform draw in `[lo, hi]` seconds, as milliseconds. */
export function randomDelayMs([lo, hi]: [number, number]): number {
  const span = hi - lo + 1;
  const draw = crypto.getRandomValues(new Uint32Array(1))[0]! % span;
  return (lo + draw) * 1000;
}

/** How long a held label is held (q20): 14 days. */
export const HOLD_MS = 14 * 24 * 60 * 60 * 1000;
/** The window the limits count over (q20, rule 7): 30 days. */
export const LIMIT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** A registry request's expiry may sit at most this far ahead. */
export const REQUEST_MAX_AHEAD_S = 10 * 60;
/** The Verified statement's life (rule 9): 14 days since workspace decision 0087 question 20 (2026-12-10; 30 before). */
export const VERIFIED_TTL_S = 14 * 24 * 60 * 60;

/**
 * The limits, each over 30 days. 0086 q20 (ruled 2026-11-19 as recommended) and rule 4: 0086 asks for
 * a limit per install and per account without numbers; these are this build's.
 *
 * The per-install limit counts the session's passkey, not the phone (the review
 * of 2026-11-19, L6): a new account has a new passkey, so one phone making many
 * accounts never reaches it. The brake on that is the device attestation gate
 * (decision 0078), skipped on Sepolia; once its verifier exists the limit is
 * keyed on the attested device instead. Until then it bounds one account only.
 */
export const LIMITS = {
  /** Holds per identity (one at a time, by the unique index; replacing one counts). */
  holdsPerIdentity: 3,
  /** Holds and claims together per install (the session's passkey). */
  perInstall: 6,
  /** Claims per identity (a rename's claim counts). */
  claimsPerIdentity: 3,
  /** Renames per identity (rule 7: at most once in 30 days). One whose claim failed for good, giving the old label back, does not count. */
  renamesPerIdentity: 1,
} as const;
