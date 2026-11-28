// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The caller's grant, which every tool checks for itself (workspace build plan
 * B3; decision 0106 rule 7). Code Mode (build plan E6) will run generated code
 * that calls these tools, and it authorizes nothing, so the check lives at
 * the tool, never only at the connector's door.
 *
 * Three kinds of signed-in caller (0106 rule 7), plus anonymous (0085 phase 1):
 *
 * - `anonymous`: no sign-in; `draft_job` and `explain` only, rate-limited by
 *   the connector per IP and globally, and by the plane globally.
 * - `person`: a person signed in through `id.cofferdam.xyz`, acting for
 *   themselves, or as a member of the company named.
 * - `connection`: an agent connection (0106 rule 7): `read`, or `read` and
 *   `draft`, a 90-day expiry, a budget; never a signer or a role grant.
 * - `company`: a company's own AI authorized by its IdP (Enterprise-Managed
 *   Authorization, 0106 rule 5).
 *
 * No grant carries an address. A company is named by its `companyAnchor` on
 * the grant (the plane's key for it), which no tool answers back
 * (`identifiers.ts`).
 *
 * How a grant reaches the plane: the connector passes a claim over the service
 * binding (`entrypoint.ts`). Today only the anonymous claim resolves; a
 * signed-in claim is a token the plane will verify against Better Auth once
 * build plan E2 builds sign-in, and until then it answers `grant_unverified`.
 * The plane never takes a signed-in grant on the connector's word.
 */

import type { ToolAudience, ToolErrorCode, ToolMark } from './types.js';

export type GrantScope = 'read' | 'draft';

/** The roles 0106 rule 9 names; a role narrows what a member's grant may read once the console sets it. */
export type MemberRole = 'it_admin' | 'finance' | 'hiring' | 'member';

export interface AnonymousGrant {
  kind: 'anonymous';
}

export interface PersonGrant {
  kind: 'person';
  /** The person's pseudonym on the plane (never an account address). */
  personId: string;
  /** The company the person acts for, or null for themselves. */
  companyAnchor: string | null;
  role: MemberRole | null;
  scopes: readonly GrantScope[];
  /** Unix milliseconds; the token's expiry. */
  expiresAt: number;
}

export interface ConnectionGrant {
  kind: 'connection';
  connectionId: string;
  /** The person who made a personal connection, or null for a company-wide one. */
  personId: string | null;
  companyAnchor: string | null;
  role: MemberRole | null;
  scopes: readonly GrantScope[];
  /** Unix milliseconds; 90 days after it was made or renewed (0106 rule 7). */
  expiresAt: number;
}

export interface CompanyGrant {
  kind: 'company';
  companyAnchor: string;
  scopes: readonly GrantScope[];
  expiresAt: number;
}

export type Grant = AnonymousGrant | PersonGrant | ConnectionGrant | CompanyGrant;
export type SignedInGrant = Exclude<Grant, AnonymousGrant>;

/** What the connector sends over the service binding. */
export type GrantClaim = { kind: 'anonymous' } | { kind: 'token'; token: string };

export type GrantCheck = { ok: true } | { ok: false; error: Extract<ToolErrorCode, 'not_allowed' | 'scope_missing' | 'grant_expired' | 'company_required'> };

/** The scope a tool's mark needs: a read needs `read`, a draft `draft`. */
export function scopeFor(mark: ToolMark): GrantScope {
  return mark === 'draft' ? 'draft' : 'read';
}

/** The company a grant acts for, or null. */
export function companyOf(grant: Grant): string | null {
  return grant.kind === 'anonymous' ? null : grant.companyAnchor;
}

/** A short label for logs and rate-limit keys: the grant's kind and its own id, never a token. */
export function subjectOf(grant: Grant): string {
  switch (grant.kind) {
    case 'anonymous':
      return 'anon';
    case 'person':
      return `person:${grant.personId}`;
    case 'connection':
      return `conn:${grant.connectionId}`;
    case 'company':
      return `company:${grant.companyAnchor}`;
  }
}

/**
 * Whether `grant` may call a tool of this audience and mark, at `now`. Every
 * tool runs this before its own code (`registry.ts`), and a tool may check
 * more of the grant itself.
 */
export function checkGrant(grant: Grant, tool: { audience: ToolAudience; mark: ToolMark }, now: number): GrantCheck {
  if (grant.kind === 'anonymous') return tool.audience === 'anonymous' ? { ok: true } : { ok: false, error: 'not_allowed' };
  if (!(grant.expiresAt > now)) return { ok: false, error: 'grant_expired' };
  if (!grant.scopes.includes(scopeFor(tool.mark))) return { ok: false, error: 'scope_missing' };
  if (tool.audience === 'company' && !companyOf(grant)) return { ok: false, error: 'company_required' };
  return { ok: true };
}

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
