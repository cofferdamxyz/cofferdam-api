// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The dispute watch (workspace decision 0130 rule 12): the plane keeps each escrow it creates (`recordEscrow`, from
 * `POST /v1/jobs/escrow`) and the minute cron reads the open ones on Base (`runEscrowWatch`), each at most every
 * `WATCH_EVERY_MS`, a few a run. One that enters Disputed is flagged once (`disputed_at`) and the run's log line carries
 * `alert: "escrow_disputed"` with counts only, so the Cofferdam Safe, the escrows' arbiter, rules inside the dispute
 * window; the escrow's address is read from D1 by the person who rules, never logged. A final state ends the watch.
 */

import { createPublicClient, getAddress, http, parseAbi, type Address } from 'viem';
import { base, baseSepolia } from 'viem/chains';

import { chainRpcUrl } from '../../chain/chains.js';
import { BASE_SEPOLIA_CHAIN_ID } from '../../chain/deployments.js';
import type { Env } from '../../env.js';

/** How often one open escrow is read again. */
export const WATCH_EVERY_MS = 10 * 60_000;
/** The most escrows one cron run reads. */
export const WATCH_BATCH = 20;

const STATES = ['Created', 'Funded', 'Active', 'Pending', 'Released', 'Disputed', 'Cancelled', 'Refunded', 'Void'] as const;
const FINAL = new Set(['Released', 'Cancelled', 'Refunded', 'Void']);
const ESCROW_ABI = parseAbi(['function state() view returns (uint8)']);

const idOf = (chainId: number, escrow: string): string => `${chainId}:${escrow.toLowerCase()}`;

/** Keep an escrow the plane created or found for a job; a second call for the same escrow changes nothing. */
export async function recordEscrow(db: D1Database, chainId: number, escrow: Address, now: number): Promise<void> {
  await db
    .prepare('INSERT OR IGNORE INTO job_escrows (escrow_id, chain_id, escrow, created_at) VALUES (?, ?, ?, ?)')
    .bind(idOf(chainId, escrow), chainId, escrow.toLowerCase(), now)
    .run();
}

/** Reads an escrow's state on Base: the state's name, or null when it could not be read. */
export type StateReader = (chainId: number, escrow: Address) => Promise<string | null>;

export function rpcStateReader(env: Pick<Env, 'BASE_SEPOLIA_RPC_URL' | 'BASE_RPC_URL' | 'BASE_MAINNET_ENABLED'>): StateReader {
  return async (chainId, escrow) => {
    const url = chainRpcUrl(env as Env, chainId);
    if (!url) return null;
    const client = createPublicClient({ chain: chainId === BASE_SEPOLIA_CHAIN_ID ? baseSepolia : base, transport: http(url) });
    try {
      const raw = await client.readContract({ address: getAddress(escrow), abi: ESCROW_ABI, functionName: 'state' });
      return STATES[Number(raw)] ?? null;
    } catch {
      return null;
    }
  };
}

export interface WatchResult {
  checked: number;
  /** Escrows seen Disputed for the first time in this run. */
  newlyDisputed: number;
  /** Escrows Disputed and not yet settled, this run's view. */
  openDisputes: number;
  finished: number;
  unreadable: number;
}

/** One pass: read the open escrows due, flag new disputes, end the finished ones. */
export async function watchEscrows(db: D1Database, read: StateReader, now: number): Promise<WatchResult> {
  const due = await db
    .prepare('SELECT escrow_id, chain_id, escrow, disputed_at FROM job_escrows WHERE done = 0 AND checked_at <= ? ORDER BY checked_at LIMIT ?')
    .bind(now - WATCH_EVERY_MS, WATCH_BATCH)
    .all<{ escrow_id: string; chain_id: number; escrow: string; disputed_at: number | null }>();
  const result: WatchResult = { checked: 0, newlyDisputed: 0, openDisputes: 0, finished: 0, unreadable: 0 };
  for (const row of due.results ?? []) {
    const state = await read(row.chain_id, row.escrow as Address);
    if (state === null) {
      result.unreadable++;
      await db.prepare('UPDATE job_escrows SET checked_at = ? WHERE escrow_id = ?').bind(now, row.escrow_id).run();
      continue;
    }
    result.checked++;
    const disputedNow = state === 'Disputed' && row.disputed_at === null;
    if (disputedNow) result.newlyDisputed++;
    const done = FINAL.has(state) ? 1 : 0;
    if (done) result.finished++;
    await db
      .prepare('UPDATE job_escrows SET checked_at = ?, state = ?, disputed_at = COALESCE(disputed_at, ?), done = ? WHERE escrow_id = ?')
      .bind(now, state, state === 'Disputed' ? now : null, done, row.escrow_id)
      .run();
  }
  const open = await db.prepare("SELECT COUNT(*) AS n FROM job_escrows WHERE done = 0 AND state = 'Disputed'").first<{ n: number }>();
  result.openDisputes = open?.n ?? 0;
  return result;
}

/** The cron's step: unbound `WORK_DB` or a table not yet migrated is nothing; the log line carries counts only. */
export async function runEscrowWatch(env: Env, now: number, read: StateReader = rpcStateReader(env)): Promise<void> {
  if (!env.WORK_DB) return;
  try {
    const r = await watchEscrows(env.WORK_DB, read, now);
    console.log(JSON.stringify({ event: 'escrow_watch', ...r, ...(r.openDisputes > 0 ? { alert: 'escrow_disputed' } : {}) }));
  } catch (err) {
    console.log(JSON.stringify({ event: 'escrow_watch', error: err instanceof Error ? err.name : 'error' }));
  }
}
