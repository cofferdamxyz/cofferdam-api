// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * KYC at the plane's two checkpoints (workspace decision 0103 rule 2), behind
 * `KYC_ENFORCEMENT`, off by default.
 *
 * **Nothing calls this yet, because neither path exists in the plane**
 * (2026-11-30). When they are built:
 * - `enforceKyc(env, 'funding', hirer)` goes in the route that creates an
 *   escrow for a hirer, before the plane's `EscrowFactory.createSpotEscrow`
 *   (0103 question 3: the plane is the factory's only authorized caller). Its
 *   `taxIdCountry` then decides the escrow's token (rule 4).
 * - `enforceKyc(env, 'award', worker)` goes in the clearance signer, before
 *   it signs the award's EIP-712 clearance (rule 3;
 *   `docs/runbooks/escrow-clearance-build.md`, step 4), for a worker cleared
 *   by KYC. A bound passport is the signer's other ground and not this one.
 *
 * `account` is the canonical account the caller's session was pinned to: never
 * an escrow's one-time address (decision 0059), never one a client sent.
 *
 * Never in the relay (`/v1/aa/user-operation`): it carries any op of any
 * account, and rule 2 asks for KYC nowhere else.
 */

import type { Env } from '../../env.js';
import type { CheckpointRefusal } from './core.js';
import { kycEnabled, kycIdentityOf, kycPortOf } from './config.js';
import type { Checkpoint, KycPort } from './engine.js';

/** Off while unset, empty or `"false"`; any other value, a typo included, enforces. */
export function kycEnforced(env: Pick<Env, 'KYC_ENFORCEMENT'>): boolean {
  const v = env.KYC_ENFORCEMENT?.trim().toLowerCase();
  return v !== undefined && v !== '' && v !== 'false';
}

export type KycGate =
  | { allowed: true; enforced: false }
  | { allowed: true; enforced: true; taxIdCountry: string }
  /** The reason is for the plane: a person sees a generic refusal for `blocked` (rule 9). */
  | { allowed: false; reason: CheckpointRefusal };

export async function enforceKyc(env: Env, point: Checkpoint, account: string, port: KycPort | null = kycPortOf(env)): Promise<KycGate> {
  if (!kycEnforced(env)) return { allowed: true, enforced: false };
  try {
    const identity = kycEnabled(env) ? await kycIdentityOf(env, account) : null;
    if (!identity || !port) return { allowed: false, reason: 'unavailable' };
    const result = await port.check(point, identity);
    return result.ok ? { allowed: true, enforced: true, taxIdCountry: result.record.taxIdCountry } : { allowed: false, reason: result.reason };
  } catch {
    return { allowed: false, reason: 'unavailable' };
  }
}
