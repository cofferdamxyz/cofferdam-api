// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The caller's grant (workspace build plan B3; decision 0106 rule 7). The grant kinds and the checks every tool call
 * runs (`checkGrant`, `scopeFor`, `companyOf`, `subjectOf`) are `@cofferdam/tools` `grants.ts` (decision 0134 rule 2),
 * re-exported here; what stays on the plane is `resolveGrant`, the one place a consumer's claim becomes a grant. The
 * plane never takes a signed-in grant on a consumer's word.
 */

import type { Grant, GrantClaim, ToolErrorCode } from '@cofferdam/tools';

export * from '@cofferdam/tools/grants';
export type { GrantClaim };

export type GrantResolution = { ok: true; grant: Grant } | { ok: false; error: Extract<ToolErrorCode, 'grant_unverified' | 'bad_request'> };

/**
 * The grant a claim stands for. Only `anonymous` resolves until build plan E2:
 * a token is answered `grant_unverified`, never trusted. TODO(E2): verify the
 * token against the plane's Better Auth (its issuer, audience `mcp.cofferdam.ai`,
 * expiry and revocation, and the agent connection's own record) and build the
 * signed-in grant from what the plane holds, never from the claim.
 */
export function resolveGrant(claim: unknown): GrantResolution {
  if (!claim || typeof claim !== 'object') return { ok: false, error: 'bad_request' };
  const kind = (claim as { kind?: unknown }).kind;
  if (kind === 'anonymous') return { ok: true, grant: { kind: 'anonymous' } };
  if (kind === 'token') return { ok: false, error: 'grant_unverified' };
  return { ok: false, error: 'bad_request' };
}
