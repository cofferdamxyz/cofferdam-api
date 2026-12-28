// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Which services may start between which countries (workspace decision 0163): nine country pairs by three services, 27
 * routes, every one of them closed. Only a complete approval opens a route, and this file holds none. Pure, for new
 * commitments only: a job already funded never asks here. No route of the plane uses it yet.
 */

import { type JobCoin } from '@cofferdam/tools/constants';

import { isPlace, MARKET_POLICY, pairOf, type CountryPair, type MarketPolicy, type Place } from './marketPolicy.js';

export const SERVICES = ['match_only', 'direct_escrow', 'matched_escrow'] as const;
export type Service = (typeof SERVICES)[number];

/** What every approval must show (workspace decision 0163). One missing item keeps the route closed. */
export const EVIDENCE = [
  'operator_approval',
  'counsel_clearance',
  'kyc_kyt',
  'provider_coverage',
  'asset_coverage',
  'eligibility',
  'localized_notices',
  'assent',
  'fee_check',
  'signer_check',
  'complaints',
  'recovery',
  'outage',
  'migration_tests',
  'base_ledgers',
  'company_safe',
  'activation',
] as const;
export type Evidence = (typeof EVIDENCE)[number];

/** A reference to a restricted record, never its content, and when it was checked (ms since 1970). */
export interface EvidenceItem {
  ref: string;
  checkedAt: number;
}

/** One combination of US states; `null` for a side outside the US. */
export interface StatePair {
  hirer: string | null;
  work: string | null;
}

/** One route's approval, for one service, one coin and one version of the market rules, for a time (ms since 1970). */
export interface RouteApproval {
  pair: CountryPair;
  service: Service;
  coin: JobCoin;
  policyVersion: string;
  /** The approved combinations. Always a list, and an empty one will do where neither side is in the US. */
  states: readonly StatePair[];
  validFrom: number;
  /** The first moment it no longer holds. */
  validUntil: number;
  evidence: Readonly<Partial<Record<Evidence, EvidenceItem>>>;
}

export interface RouteRequest {
  hirer: Readonly<Place>;
  work: Readonly<Place>;
  service: Service;
  coin: JobCoin;
}

export type RouteRefusal =
  | 'unknown_route'
  | 'wrong_coin'
  | 'state_missing'
  | 'not_approved'
  | 'other_policy_version'
  | 'outside_dates'
  | 'state_not_approved'
  | 'evidence_missing';

export type RouteDecision = { open: true; approval: RouteApproval } | { open: false; refusal: RouteRefusal };

const closed = (refusal: RouteRefusal): RouteDecision => ({ open: false, refusal });

const isObject = (value: unknown): boolean => typeof value === 'object' && value !== null;

/** A record that came through JSON may hold anything: what is not a filled reference with a past date is missing. */
const shown = (item: EvidenceItem | undefined, now: number): boolean =>
  typeof item?.ref === 'string' && item.ref.trim() !== '' && Number.isFinite(item.checkedAt) && item.checkedAt <= now;

/** The checks of one approval in their order. With several approvals, the answer is the reason of the one that got furthest. */
const CHECKS: readonly RouteRefusal[] = ['other_policy_version', 'outside_dates', 'state_not_approved', 'evidence_missing'];

function refusalOf(approval: RouteApproval, request: RouteRequest, version: string, now: number): RouteRefusal | null {
  if (approval.policyVersion !== version) return 'other_policy_version';
  // Both dates must be there (decision 0163): an approval without an end, or a `null` from JSON, opens nothing.
  if (![now, approval.validFrom, approval.validUntil].every(Number.isFinite)) return 'outside_dates';
  if (now < approval.validFrom || now >= approval.validUntil) return 'outside_dates';
  const states: unknown = approval.states;
  if (!Array.isArray(states) || !states.every(isObject)) return 'state_not_approved';
  const hirer = request.hirer.state ?? null;
  const work = request.work.state ?? null;
  const inUs = hirer !== null || work !== null;
  if (inUs && !approval.states.some((s) => s.hirer === hirer && s.work === work)) return 'state_not_approved';
  if (!isObject(approval.evidence) || !EVIDENCE.every((name) => shown(approval.evidence[name], now))) return 'evidence_missing';
  return null;
}

/** Whether a new commitment may start on a route at `now`, and if not, why. With no approval, never. */
export function decideRoute(
  request: Readonly<RouteRequest>,
  approvals: readonly RouteApproval[],
  now: number,
  policy: Readonly<MarketPolicy> = MARKET_POLICY,
): RouteDecision {
  if (!isPlace(request.hirer) || !isPlace(request.work) || !SERVICES.includes(request.service)) return closed('unknown_route');
  const pair = pairOf(request.hirer, request.work);
  if (request.coin !== policy.markets[pair].coin) return closed('wrong_coin');
  if ([request.hirer, request.work].some((p) => p.country === 'us' && p.state === undefined)) return closed('state_missing');

  let refusal: RouteRefusal = 'not_approved';
  for (const approval of approvals) {
    if (!isObject(approval) || approval.pair !== pair || approval.service !== request.service || approval.coin !== request.coin) continue;
    const reason = refusalOf(approval, request, policy.version, now);
    if (reason === null) return { open: true, approval };
    if (CHECKS.indexOf(reason) > CHECKS.indexOf(refusal)) refusal = reason;
  }
  return closed(refusal);
}
