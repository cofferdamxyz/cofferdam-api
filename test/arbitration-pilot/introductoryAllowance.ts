// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
// 0153 offline economics only. One serialized instance per canonical entity.
// All values are preconverted integer units using the same frozen accounting
// scale. No rate selection, on-chain funding or conversion is performed here.
import { WORK_WAIVER_DURATION_MS } from './marketQuote.ts';

interface Request {
  readonly id: string;
  readonly expires: number;
  readonly grossFee: bigint;
  readonly enterprise: boolean;
  readonly writtenWaiver?: boolean;
  readonly work:
    | { kind: 'OneOff'; start: number }
    | { kind: 'Recurring'; start: number; end: number }
    | { kind: 'Addition'; parent: string };
}

type Allocation = {
  request: Request;
  reserved: bigint;
  phase: 'quoted' | 'funded' | 'released' | 'final';
  used: bigint;
};

export class IntroductoryAllowance {
  private first?: number;
  private ledger = new Map<string, Allocation>();
  private lastEvent = -Infinity;

  constructor(private readonly limit: bigint) {
    if (limit < 0n) throw new Error('negative_limit');
  }

  private checkTime(now: number) {
    if (!Number.isSafeInteger(now) || now < this.lastEvent) throw new Error('invalid_event_time');
  }

  balance(now: number) {
    this.checkTime(now);
    const end = this.first === undefined ? undefined : this.first + WORK_WAIVER_DURATION_MS;
    let available = this.limit;
    for (const entry of this.ledger.values()) {
      available -= entry.phase === 'final' ? entry.used : entry.phase === 'released' ? 0n : entry.reserved;
    }
    return { end, available: end !== undefined && now > end ? 0n : available };
  }

  private eligible(q: Request, now: number): boolean {
    const first = this.first ?? now;
    const end = first + WORK_WAIVER_DURATION_MS;
    if (now > end || (q.enterprise && !q.writtenWaiver)) return false;
    const w = q.work;
    if (w.kind === 'Addition') {
      const parent = this.ledger.get(w.parent);
      return parent?.phase === 'funded' && parent.request.work.kind !== 'Addition' &&
        this.eligible(parent.request, now);
    }
    return w.start >= first && w.start <= end && (w.kind === 'OneOff' || w.end <= end);
  }

  preview(q: Request, now: number) {
    const { available, end } = this.balance(now);
    const w = q.work;
    if (!q.id || !Number.isSafeInteger(q.expires) || q.expires < now || q.grossFee < 0n ||
        (w.kind !== 'Addition' && !Number.isSafeInteger(w.start)) ||
        (w.kind === 'Recurring' && (!Number.isSafeInteger(w.end) || w.end <= w.start))) {
      throw new Error('invalid_quote');
    }
    const covered = this.eligible(q, now) ? (q.grossFee < available ? q.grossFee : available) : 0n;
    return { available, end: end ?? now + WORK_WAIVER_DURATION_MS, covered, due: q.grossFee - covered };
  }

  reserve(q: Request, now: number) {
    if (this.ledger.has(q.id)) throw new Error('duplicate_quote');
    const quote = this.preview(q, now);
    this.ledger.set(q.id, {
      request: { ...q, work: { ...q.work } }, reserved: quote.covered, phase: 'quoted', used: 0n,
    });
    this.lastEvent = now;
    return quote;
  }

  // Only call after definitive failure or reconciled unfunded expiry.
  release(id: string, now: number, reason: 'failed' | 'expired') {
    this.checkTime(now);
    const entry = this.ledger.get(id);
    if (entry?.phase !== 'quoted' || (reason === 'expired' && now <= entry.request.expires)) {
      throw new Error('not_releasable');
    }
    entry.phase = 'released';
    this.lastEvent = now;
  }

  fund(id: string, now: number) {
    this.checkTime(now);
    const entry = this.ledger.get(id);
    if (entry?.phase !== 'quoted' || now > entry.request.expires ||
        (entry.reserved > 0n && !this.eligible(entry.request, now))) throw new Error('requote');
    if (entry.request.work.kind !== 'Addition') this.first ??= now;
    entry.phase = 'funded';
    this.lastEvent = now;
  }

  // Final cumulative fee only. Interim payouts must not free a funded allocation.
  settle(id: string, earnedFee: bigint, now: number) {
    this.checkTime(now);
    const entry = this.ledger.get(id);
    if (entry?.phase !== 'funded' || earnedFee < 0n || earnedFee > entry.request.grossFee) {
      throw new Error('invalid_settlement');
    }
    entry.used = earnedFee < entry.reserved ? earnedFee : entry.reserved;
    entry.phase = 'final';
    this.lastEvent = now;
    return { covered: entry.used, beforeCredits: earnedFee - entry.used };
  }
}
