// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
// 0152. Offline policy check before the accounting simulator. The trusted market
// schedule supplies exact instants and its time zone, never client overrides.
import { RecurringEscrowSimulator, type RecurringEscrowConfig } from './recurringLifecycle.ts';

export interface HeldRoute {
  readonly independentContractor: boolean;
  readonly marketApproved: boolean;
  readonly sectorApproved: boolean;
  readonly routeApproved: boolean;
  readonly timeZone: string;
  readonly scheduleVersion: string;
  readonly workerApprovedVersion: string;
  readonly hirerApprovedVersion: string;
  readonly installments: readonly {
    readonly ordinaryPaydayMs: number;
    readonly earlierDeadlineMs?: number;
  }[];
  // Latest supported end-of-term automatic release, including delivery margin.
  readonly latestReleaseMs: number;
}

function localDay(timeMs: number, zone: Intl.DateTimeFormat): number {
  const parts = zone.formatToParts(timeMs);
  const get = (key: string) => Number(parts.find(p => p.type === key)?.value);
  return Date.UTC(get('year'), get('month') - 1, get('day')) / 86_400_000;
}

export function simulateRecurringQuote(
  terms: Omit<RecurringEscrowConfig, 'held' | 'heldApproval'> & { readonly held?: bigint },
  route?: HeldRoute,
): RecurringEscrowSimulator {
  const held = terms.held ?? 0n;
  if (held === 0n) return new RecurringEscrowSimulator({ ...terms, held });
  if (held < 0n || held > (terms.windowPay + held) / 20n) throw new Error('held_limit');
  if (terms.employee || !route?.independentContractor || !route.marketApproved ||
      !route.sectorApproved || !route.routeApproved) throw new Error('held_route');
  const version = route.scheduleVersion;
  if (!version?.trim() || version !== route.workerApprovedVersion || version !== route.hirerApprovedVersion) {
    throw new Error('held_approval');
  }
  const ends = terms.windowEndsMs;
  const release = route.latestReleaseMs;
  if (!route.timeZone || !ends.length || ends.length !== route.installments.length ||
      !Number.isSafeInteger(release) || !Number.isSafeInteger(terms.window0StartMs) ||
      !Number.isSafeInteger(terms.releaseDelayMs) || terms.releaseDelayMs < 0 ||
      ends.some((end, i) => !Number.isSafeInteger(end) || end <= (i ? ends[i - 1]! : terms.window0StartMs)) ||
      release <= ends[ends.length - 1]! + terms.releaseDelayMs) throw new Error('held_schedule');
  const zone = new Intl.DateTimeFormat('en-US', {
    timeZone: route.timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
  });
  const releaseDay = localDay(release, zone);
  for (const { ordinaryPaydayMs, earlierDeadlineMs } of route.installments) {
    if (!Number.isSafeInteger(ordinaryPaydayMs) || releaseDay - localDay(ordinaryPaydayMs, zone) > 30 ||
        (earlierDeadlineMs !== undefined && (!Number.isSafeInteger(earlierDeadlineMs) || release > earlierDeadlineMs))) {
      throw new Error('held_deadline');
    }
  }
  return new RecurringEscrowSimulator({ ...terms, held, heldApproval: { worker: true, hirer: true } });
}
