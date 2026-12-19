// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import type { Env } from '../../env.js';

// Local pilot markets. The plane supplies both the coarse region and its clock.
export const JOB_AREAS = [
  { id: 'austin', label: 'Austin, US', region: 'us-tx', zone: 'America/Chicago' },
  { id: 'new-york', label: 'New York, US', region: 'us-ny', zone: 'America/New_York' },
  { id: 'sao-paulo', label: 'São Paulo, BR', region: 'br-sp', zone: 'America/Sao_Paulo' },
  { id: 'mexico-city', label: 'Ciudad de México, MX', region: 'mx-cmx', zone: 'America/Mexico_City' },
] as const;

export type HiringOwner = { account: string; agentId: string | null; host: 'typed' | 'live' };
export type HiringArea = {
  owner: HiringOwner;
  conversation: string;
  selection: string;
  area: (typeof JOB_AREAS)[number];
  expiresAt: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const HIRING_AREA_TTL = 30 * 60_000;

export function parseAreaReference(header: string | undefined) {
  if (header?.length !== 76) return null;
  const [version, conversation, selection] = header.split('.');
  return version === 'v1' && conversation && selection && UUID.test(conversation) && UUID.test(selection)
    ? { conversation, selection }
    : null;
}

export function matchesArea(record: HiringArea | undefined, owner: HiringOwner, selection: string, now: number): record is HiringArea {
  return !!record && record.expiresAt > now && record.selection === selection &&
    record.owner.account.toLowerCase() === owner.account.toLowerCase() &&
    record.owner.host === owner.host && record.owner.agentId === owner.agentId;
}

export function hiringAreasOn(env: Env) {
  return env.ENVIRONMENT === 'development' && env.HIRING_AREA_DO !== undefined;
}

export function hiringAreaObject(env: Env, conversation: string) {
  const ns = env.HIRING_AREA_DO;
  return hiringAreasOn(env) && ns ? ns.get(ns.idFromName(conversation)) : undefined;
}

export async function readHiringArea(env: Env, owner: HiringOwner, header: string | undefined) {
  const ref = parseAreaReference(header);
  if (!ref) return null;
  try {
    return await hiringAreaObject(env, ref.conversation)?.read(owner, ref.selection) ?? null;
  } catch {
    return null;
  }
}
