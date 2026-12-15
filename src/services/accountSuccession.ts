// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Account successions and the account root (workspace decisions 0025 and
 * 0114): what the plane keeps when a user's account moves to a new account
 * generation, so the records it keys on the account follow the identity.
 *
 * One row per succession, `successor → previous`, written only after
 * `POST /v1/handles/succession` has checked the previous account's ERC-1271
 * signature and that both accounts derive from the same genesis passkey
 * (`services/succession.ts`). Never keyed on a nullifier. Each account is
 * succeeded at most once, and each successor has one previous account.
 *
 * The **root** of an account is the first account of its chain: the account
 * itself until it succeeds one. The records the plane derives from an account
 * derive from its root instead:
 * - the Vault prefix and its quota ledger;
 * - the chat meter;
 * - the KYC identity;
 * - the card ramp's identity;
 * - the Work pseudonym.
 * So a move keeps them all where they are, with no copy and no re-keying. An
 * account with no succession resolves to itself, so nothing changes for it.
 *
 * Where it lives: one SQLite Durable Object, `AccountSuccessionDO`
 * (`ACCOUNT_SUCCESSION_DO`), never the handles registry, which holds no account
 * (decision 0086). The rows name the two addresses in clear: the move between
 * them is a public transfer on Base already. A lookup that fails throws, so a
 * route answers 503 rather than keying a record on the wrong account (a KYC
 * block must never be escaped by a read that failed).
 */

import type { Env } from '../env.js';

/** What the succession lookups read of the env; both optional, so an env without the binding resolves every account to itself. */
export type SuccessionEnv = Partial<Pick<Env, 'ACCOUNT_SUCCESSION_DO' | 'ENVIRONMENT'>>;

/** The slice of `ctx.storage.sql` the store uses. */
export interface SuccessionSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export type RecordResult = 'recorded' | 'already' | 'conflict';

export interface AccountSuccessionPort {
  /** Write `previous → successor`; `conflict` when either side is in another succession. */
  record(previous: string, successor: string, now: number): Promise<RecordResult>;
  previousOf(successor: string): Promise<string | null>;
  successorOf(previous: string): Promise<string | null>;
}

/** A chain longer than this is refused: generations are few. */
export const MAX_HOPS = 8;

const ADDRESS = /^0x[0-9a-f]{40}$/;

function checkAddress(a: string): string {
  const lower = a.toLowerCase();
  if (!ADDRESS.test(lower)) throw new Error('account succession: expected an address');
  return lower;
}

export function migrateSuccessionTables(sql: SuccessionSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS account_successions (
       successor TEXT PRIMARY KEY,
       previous TEXT NOT NULL UNIQUE,
       created_at INTEGER NOT NULL
     )`,
  );
}

/** The store over SQL: each method is one run of statements with no await between them, so on a Durable Object it is atomic. */
export function sqlSuccessionStore(sql: SuccessionSql): AccountSuccessionPort {
  migrateSuccessionTables(sql);
  const one = (q: string, v: string) => sql.exec(q, v).toArray()[0];
  return {
    record(previous, successor, now) {
      const p = checkAddress(previous);
      const s = checkAddress(successor);
      if (p === s) return Promise.resolve('conflict');
      const bySuccessor = one('SELECT previous FROM account_successions WHERE successor = ?', s);
      const byPrevious = one('SELECT successor FROM account_successions WHERE previous = ?', p);
      if (bySuccessor || byPrevious) {
        const same = bySuccessor && String(bySuccessor.previous) === p;
        return Promise.resolve(same ? 'already' : 'conflict');
      }
      // A successor that is itself a previous account somewhere would close a loop.
      if (one('SELECT 1 AS hit FROM account_successions WHERE previous = ?', s)) return Promise.resolve('conflict');
      sql.exec('INSERT INTO account_successions (successor, previous, created_at) VALUES (?, ?, ?)', s, p, now);
      return Promise.resolve('recorded');
    },
    previousOf(successor) {
      const row = one('SELECT previous FROM account_successions WHERE successor = ?', checkAddress(successor));
      return Promise.resolve(row ? String(row.previous) : null);
    },
    successorOf(previous) {
      const row = one('SELECT successor FROM account_successions WHERE previous = ?', checkAddress(previous));
      return Promise.resolve(row ? String(row.successor) : null);
    },
  };
}

/** The one object with every succession, or null while `ACCOUNT_SUCCESSION_DO` is unbound. */
export function successionPortOf(env: SuccessionEnv): AccountSuccessionPort | null {
  const ns = env.ACCOUNT_SUCCESSION_DO;
  if (!ns) return null;
  const stub = () => ns.get(ns.idFromName(`successions:${env.ENVIRONMENT ?? 'default'}`));
  return {
    record: (previous, successor, now) => stub().record(previous, successor, now),
    previousOf: (successor) => stub().previousOf(successor),
    successorOf: (previous) => stub().successorOf(previous),
  };
}

/**
 * Memory per isolate. A found predecessor never changes (an account with a
 * successor cannot gain a predecessor), nor does a found successor: a minute.
 * "Neither" can turn into either at any time, in another isolate: five
 * seconds, so a write lands under the wrong root for at most that long.
 */
const SETTLED_TTL_MS = 60_000;
const OPEN_TTL_MS = 5_000;
const memo = new Map<string, { root: string; moved: boolean; at: number; ttl: number }>();

/**
 * The account has moved to a new generation (it has a successor): the records
 * that key on the root answer it no more (409 `account_moved`), so an old
 * device that still holds a passkey on the previous account, a lost one the
 * user revoked on the new account included, cannot reach them.
 */
export class AccountMovedError extends Error {
  constructor(readonly successor: string) {
    super('account_moved');
    this.name = 'AccountMovedError';
  }
}

/** Forget the memo (the tests; a succession the same isolate just wrote). */
export function forgetRoots(): void {
  memo.clear();
}

/**
 * The account's root, lower-cased: itself, or the first account of the chain
 * it succeeds. Throws `AccountMovedError` for an account that has a successor,
 * and an error when the store cannot be read or the chain is longer than
 * `MAX_HOPS`. Without the binding (a test, a local run) every account is its
 * own root.
 */
export async function accountRootOf(
  env: SuccessionEnv,
  account: string,
  port: AccountSuccessionPort | null = successionPortOf(env),
  now: number = Date.now(),
): Promise<string> {
  const start = checkAddress(account);
  if (!port) return start;
  const hit = memo.get(start);
  if (hit && now - hit.at < hit.ttl) {
    if (hit.moved) throw new AccountMovedError(hit.root);
    return hit.root;
  }
  const successor = await port.successorOf(start);
  if (successor) {
    memo.set(start, { root: successor, moved: true, at: now, ttl: SETTLED_TTL_MS });
    throw new AccountMovedError(successor);
  }
  let cur = start;
  for (let hop = 0; ; hop++) {
    const prev = await port.previousOf(cur);
    if (!prev) break;
    if (hop >= MAX_HOPS) throw new Error('account succession: the chain is too long');
    cur = prev;
  }
  memo.set(start, { root: cur, moved: false, at: now, ttl: cur === start ? OPEN_TTL_MS : SETTLED_TTL_MS });
  return cur;
}

/**
 * The root of the chain an account belongs to, walking predecessors only and ignoring any successor: for callers
 * that already hold a root (a meter keyed on it), where `accountRootOf` would answer `AccountMovedError` for a chain
 * whose first account has moved on. Never a gate: a moved account's own requests are refused by `rootRefusal`.
 */
export async function chainRootOf(env: SuccessionEnv, account: string, port: AccountSuccessionPort | null = successionPortOf(env)): Promise<string> {
  let cur = checkAddress(account);
  if (!port) return cur;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const prev = await port.previousOf(cur);
    if (!prev) return cur;
    cur = checkAddress(prev);
  }
  throw new Error('account succession: the chain is too long');
}

/**
 * A route's gate on the root, after its session and High checks: null when the
 * account may go on, else the answer: 409 `account_moved` (with the successor)
 * or 503 `succession_unavailable`.
 */
export async function rootRefusal(
  env: SuccessionEnv,
  account: string,
): Promise<{ status: 409 | 503; body: { ok: false; error: string; successor?: string } } | null> {
  try {
    await accountRootOf(env, account);
    return null;
  } catch (err) {
    if (err instanceof AccountMovedError) return { status: 409, body: { ok: false, error: 'account_moved', successor: err.successor } };
    return { status: 503, body: { ok: false, error: 'succession_unavailable' } };
  }
}
