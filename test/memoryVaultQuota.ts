/** The Vault's storage ledgers on `node:sqlite`, one database per account, listing a `MemoryVaultStore` (never through its `calls`). */
import { DatabaseSync } from 'node:sqlite';

import { VaultLedger, vaultLimitsFor, type LedgerStorage, type VaultLimits, type VaultQuota } from '../src/services/vault/quota.js';
import type { VaultListPage } from '../src/services/vault/store.js';
import type { MemoryVaultStore } from './memoryVaultStore.js';

export function sqliteStorage(): LedgerStorage {
  const db = new DatabaseSync(':memory:');
  return {
    sql: {
      exec(query, ...bindings) {
        const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      },
    },
    transactionSync(fn) {
      db.exec('BEGIN');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

/** The store's listing as R2 answers it, `page` keys at a time, without touching the store's call record. */
export function listingOf(store: MemoryVaultStore, page = 1_000) {
  return async ({ prefix, cursor }: { prefix: string; cursor?: string }): Promise<VaultListPage> => {
    const keys = [...store.objects.keys()].filter((k) => k.startsWith(prefix) && (cursor === undefined || k > cursor)).sort();
    const slice = keys.slice(0, page);
    return {
      objects: slice.map((key) => {
        const s = store.objects.get(key)!;
        return { key, size: s.bytes.byteLength, etag: s.etag, uploaded: s.uploaded };
      }),
      ...(keys.length > page ? { cursor: slice.at(-1) } : {}),
    };
  };
}

export interface MemoryQuota extends VaultQuota {
  ledger(account: string): VaultLedger;
  calls: string[];
  /** Set to make every call throw it (the object does not answer). */
  failWith: Error | null;
}

export function memoryVaultQuota(store: MemoryVaultStore, limits: (account: string) => VaultLimits = vaultLimitsFor): MemoryQuota {
  const ledgers = new Map<string, VaultLedger>();
  const ledger = (account: string) => {
    let l = ledgers.get(account);
    if (!l) ledgers.set(account, (l = new VaultLedger(sqliteStorage(), listingOf(store))));
    return l;
  };
  const q: MemoryQuota = {
    ledger,
    calls: [],
    failWith: null,
    reserve: (a, key, size, now) => run('reserve', () => ledger(a).reserve(a, key, size, limits(a), now)),
    commit: (a, id, key, size) => run('commit', () => ledger(a).commit(id, key, size)),
    cancel: (a, id) => run('cancel', () => ledger(a).cancel(id)),
    fail: (a, id, now) => run('fail', () => ledger(a).fail(id, now)),
    beginDelete: (a, key, now) => run('beginDelete', () => ledger(a).beginDelete(key, now)),
    finishDelete: (a, id, key) => run('finishDelete', () => ledger(a).finishDelete(id, key)),
    countList: (a, now) => run('countList', () => ledger(a).countList(limits(a), now)),
    beginWipe: (a, now) => run('beginWipe', () => ledger(a).beginWipe(now)),
    finishWipe: (a, id, whole) => run('finishWipe', () => ledger(a).finishWipe(id, whole)),
  };
  async function run<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
    q.calls.push(name);
    if (q.failWith) throw q.failWith;
    return fn();
  }
  return q;
}
