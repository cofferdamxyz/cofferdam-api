// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Each account's escrow creates in a UTC day (`routes/jobsEscrow.ts`): the creator's daily budget stops the plane's
 * spend, and this stops one account from spending it for everyone. Counted in `AttachmentQuotaDO` (the pepper
 * route's counter), under the SHA-256 of the chain and the account, after the look for an escrow already made, so a
 * retry for an existing escrow takes nothing; given back when nothing was sent.
 */

import { sha256, stringToHex, type Address } from 'viem';

import { dayOf } from '../attachments/classes.js';
import type { PepperCounter } from '../pepper/quota.js';

/** The session's proposal of 2026-12-11, for the founder to rule: five new escrows a day per account. */
export const ESCROW_DAILY_CREATES = 5;

export type CreateTaken = { ok: true; release(): Promise<void> } | { ok: false };

export function escrowQuotaName(chainId: number, account: Address): string {
  return `escrow:account:${sha256(stringToHex(`${chainId}:${account.toLowerCase()}`)).slice(2)}`;
}

/** Takes one of the day's creates for the account, or says it has none left. */
export async function takeCreate(counter: PepperCounter, chainId: number, account: Address, now: number): Promise<CreateTaken> {
  const name = escrowQuotaName(chainId, account);
  const day = dayOf(now);
  const { ok } = await counter.reserve(name, day, ESCROW_DAILY_CREATES, 1);
  if (!ok) return { ok: false };
  let held = true;
  return {
    ok: true,
    async release() {
      if (!held) return;
      held = false;
      await counter.release(name, day).catch(() => undefined);
    },
  };
}
