// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * What one account may store in the Vault mirror, and how many uploads it may
 * make a day (workspace decision 0112; `docs/architecture/plane.md`, Vault):
 * 1 GiB, 2,000 puts and, counted apart, 2,000 listings per UTC day. One `VaultQuotaDO` per account, named by
 * the account's lower-cased address, holds a ledger of the prefix's objects.
 *
 * - **Reserve, put, settle.** A put reserves its announced length before any
 *   byte is read, in one transaction, so concurrent puts cannot both take the
 *   last space. It settles with the size R2 stored (`commit`), with nothing
 *   when R2 certainly kept nothing (`cancel`, a checksum refused), and with
 *   "unknown" otherwise (`fail`). The route ends every put by
 *   `VAULT_PUT_DEADLINE_MS`, well before its place can lapse, so no put lands
 *   on a place the ledger has given away.
 * - **The ledger never counts less than R2 holds,** which is what makes the
 *   limit a limit. A key is charged the larger of what is committed and what is
 *   in flight for it. A put beside another operation on its key lands in an
 *   order the ledger cannot see, so neither may lower the key's charge; the
 *   next one alone on the key, or the next reconcile, makes it exact. Deletes
 *   beside deletes and wipes only lower, so they do not hinder one another.
 * - **R2 is the truth.** A reconcile lists the prefix: before an account's
 *   first put and once a day, whatever happens; and before a put is refused for
 *   space while the ledger may count too much, at most every `RECHECK_MS`.
 * - **A replacement no larger than what its key holds is always taken,** so an
 *   account over its limit (a plan that lapsed) keeps its backup current. Reads of
 *   an object, deletes and the wipe never ask the ledger's leave, and nothing here
 *   deletes. A listing is counted, and goes on when the ledger does not answer.
 * - **The database snapshot (`db/vault-v1`) is outside the total,** so a full
 *   account still backs up the keys of the documents already mirrored. It is one
 *   key of at most `VAULT_MAX_OBJECT_BYTES`, and its puts count in the day.
 *
 * This module holds the ledger (run on `node:sqlite` by the tests) and the
 * client; the class is `vaultQuotaDO.ts`, which imports `cloudflare:workers`.
 * Keys here are `<kind>/<id>.bin`, without the account.
 */

import type { Env } from '../../env.js';
import type { VaultListPage } from './store.js';

/** What an account stores on the Free plan (the founder, 2026-12-01). */
export const VAULT_FREE_BYTES = 1024 * 1024 * 1024;
/** Puts per account per UTC day, on every plan (the founder, 2026-12-01). */
export const VAULT_UPLOADS_PER_DAY = 2_000;
/** Listings per account per UTC day, on every plan, counted apart from the puts (the founder, 2026-12-01). */
export const VAULT_LISTS_PER_DAY = 2_000;
/** The least an object is charged, so tiny objects cannot grow the ledger and its listing without end. */
export const VAULT_MIN_CHARGE_BYTES = 16 * 1024;
/** The database snapshot's key, outside the total. */
export const VAULT_SNAPSHOT_KEY = 'db/vault-v1.bin';

/** How long a put may take: the route ends it there. */
export const VAULT_PUT_DEADLINE_MS = 30 * 60 * 1000;
/** A put that has not settled by now is dead (twice the deadline): R2 says whether it landed. */
export const PUT_STALE_MS = 2 * VAULT_PUT_DEADLINE_MS;
/** The same for a put that failed without saying whether R2 kept it, and for a delete or a wipe, which can only lower. */
const FAILED_MS = 2 * 60 * 1000;
const RECONCILE_MS = 24 * 60 * 60 * 1000;
/** The least time between two listings asked for because the ledger may count too much. */
export const RECHECK_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The key of a wipe's operation: every key of the prefix. */
const ALL = '*';

export interface VaultLimits {
  bytes: number;
  uploadsPerDay: number;
  listsPerDay: number;
}

/** The limits of `account`, read on every put and listing. Every account is on Free until plans are built (decision 0112). */
export function vaultLimitsFor(_account: string): VaultLimits {
  return { bytes: VAULT_FREE_BYTES, uploadsPerDay: VAULT_UPLOADS_PER_DAY, listsPerDay: VAULT_LISTS_PER_DAY };
}

export type Reserved =
  | { ok: true; id: number }
  | { ok: false; reason: 'full'; usedBytes: number; limitBytes: number }
  | { ok: false; reason: 'uploads'; retryAfterSeconds: number };

/** A listing counted, or how long until the next one may be. */
export type ListCounted = { ok: true } | { ok: false; retryAfterSeconds: number };

/** The slice of `ctx.storage` the ledger uses. */
export interface LedgerStorage {
  sql: { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] } };
  transactionSync<T>(fn: () => T): T;
}

type List = (opts: { prefix: string; cursor?: string }) => Promise<VaultListPage>;

export const chargeOf = (size: number) => Math.max(size, VAULT_MIN_CHARGE_BYTES);

/** Create the tables. Idempotent. */
export function migrateLedger(sql: LedgerStorage['sql']): void {
  sql.exec('CREATE TABLE IF NOT EXISTS objects (key TEXT PRIMARY KEY, charge INTEGER NOT NULL)');
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ops (
       id INTEGER PRIMARY KEY,
       key TEXT NOT NULL,
       kind TEXT NOT NULL,
       charge INTEGER NOT NULL,
       stale_at INTEGER NOT NULL,
       overlapped INTEGER NOT NULL
     )`,
  );
  sql.exec('CREATE INDEX IF NOT EXISTS ops_key ON ops (key)');
  // `dirty`: 1 when the ledger may count more than R2 holds, 2 while a reconcile that started so is running.
  sql.exec(
    `CREATE TABLE IF NOT EXISTS state (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       total INTEGER NOT NULL,
       next_op INTEGER NOT NULL,
       reconciled_at INTEGER NOT NULL,
       checked_at INTEGER NOT NULL,
       dirty INTEGER NOT NULL,
       day INTEGER NOT NULL,
       uploads INTEGER NOT NULL,
       lists INTEGER NOT NULL
     )`,
  );
  sql.exec(
    `INSERT INTO state (id, total, next_op, reconciled_at, checked_at, dirty, day, uploads, lists)
     VALUES (1, 0, 1, 0, 0, 0, 0, 0, 0) ON CONFLICT(id) DO NOTHING`,
  );
}

/** One account's ledger. One instance per object: it keeps the running reconcile in memory. */
export class VaultLedger {
  private reconciling: Promise<void> | null = null;
  /** A reconcile that may raise a charge is running: no put is taken, whatever its own clock says. */
  private raising = false;
  /** Keys an operation opened or settled on while a reconcile runs: the ledger knows them better than its listing. */
  private touched: Set<string> | null = null;
  /** Bumped when a wipe starts or ends, or a lapsed put settles, so a reconcile beside one does not call its answer current. */
  private epoch = 0;

  constructor(
    private readonly storage: LedgerStorage,
    private readonly list: List,
  ) {
    migrateLedger(storage.sql);
  }

  private rows(query: string, ...bindings: unknown[]) {
    return this.storage.sql.exec(query, ...bindings).toArray();
  }

  private state() {
    const r = this.rows('SELECT * FROM state WHERE id = 1')[0]!;
    const n = (k: string) => Number(r[k]);
    return { total: n('total'), nextOp: n('next_op'), reconciledAt: n('reconciled_at'), checkedAt: n('checked_at'), dirty: n('dirty') > 0, day: n('day'), uploads: n('uploads'), lists: n('lists') };
  }

  private markDirty(): void {
    this.rows('UPDATE state SET dirty = 1 WHERE id = 1');
  }

  private committed(key: string): number {
    return Number(this.rows('SELECT charge FROM objects WHERE key = ?', key)[0]?.charge ?? 0);
  }

  private setCommitted(key: string, charge: number): void {
    const delta = charge - this.committed(key);
    if (delta === 0) return;
    if (charge === 0) this.rows('DELETE FROM objects WHERE key = ?', key);
    else this.rows('INSERT INTO objects (key, charge) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET charge = excluded.charge', key, charge);
    this.rows('UPDATE state SET total = total + ? WHERE id = 1', delta);
  }

  /** What the prefix may hold at worst: every key at the larger of its committed charge and its puts in flight. */
  used(): number {
    const extra = this.rows(
      `SELECT COALESCE(SUM(MAX(0, p.charge - COALESCE(o.charge, 0))), 0) AS n
         FROM (SELECT key, MAX(charge) AS charge FROM ops WHERE kind = 'put' GROUP BY key) p
         LEFT JOIN objects o ON o.key = p.key`,
    )[0]!;
    return this.state().total + Number(extra.n);
  }

  /** Open an operation. A put and anything else on the same key (a wipe is on every key) mark one another. */
  private open(key: string, kind: 'put' | 'delete' | 'wipe', charge: number, now: number): number {
    // A delete or a wipe long unsettled may be forgotten: what it did only lowers.
    if (this.rows(`DELETE FROM ops WHERE kind != 'put' AND stale_at <= ? RETURNING id`, now).length) this.markDirty();
    const [hit, on] =
      kind === 'put' ? ['key IN (?, ?)', [key, ALL]] : kind === 'delete' ? [`kind = 'put' AND key = ?`, [key]] : [`kind = 'put'`, []];
    const overlapped = this.rows(`SELECT id FROM ops WHERE ${hit} LIMIT 1`, ...on).length > 0;
    if (overlapped) this.rows(`UPDATE ops SET overlapped = 1 WHERE overlapped = 0 AND ${hit}`, ...on); // writes are billed by the row
    const id = this.state().nextOp;
    this.rows('UPDATE state SET next_op = next_op + 1 WHERE id = 1');
    const staleAt = now + (kind === 'put' ? PUT_STALE_MS : FAILED_MS);
    this.rows('INSERT INTO ops (id, key, kind, charge, stale_at, overlapped) VALUES (?, ?, ?, ?, ?, ?)', id, key, kind, charge, staleAt, overlapped ? 1 : 0);
    this.touched?.add(key);
    return id;
  }

  private close(id: number): { overlapped: boolean } | null {
    const r = this.rows('SELECT overlapped FROM ops WHERE id = ?', id)[0];
    if (!r) return null;
    this.rows('DELETE FROM ops WHERE id = ?', id);
    return { overlapped: Number(r.overlapped) === 1 };
  }

  /** Before a put of `size` bytes under `key`: the place it takes, or why it takes none. */
  async reserve(prefix: string, key: string, size: number, limits: VaultLimits, now: number): Promise<Reserved> {
    for (let i = 0; ; i++) {
      const answer = this.storage.transactionSync(() => this.decide(key, chargeOf(size), limits, now));
      if (answer !== 'reconcile') return answer;
      if (i === 5) throw new Error('VaultLedgerBusy');
      this.reconciling ??= this.reconcile(prefix, now).finally(() => {
        this.reconciling = null;
      });
      await this.reconciling;
    }
  }

  /** The day's counts. Never back to an earlier day: a request that read its clock before midnight must not clear them. */
  private today(now: number) {
    const s = this.state();
    const day = Math.max(s.day, Math.floor(now / DAY_MS));
    const same = s.day === day;
    return { day, uploads: same ? s.uploads : 0, lists: same ? s.lists : 0, retryAfterSeconds: Math.max(1, Math.ceil(((day + 1) * DAY_MS - now) / 1000)) };
  }

  /** Before a page of the prefix is listed for the caller. The ledger's own listings do not count here. */
  countList(limits: VaultLimits, now: number): ListCounted {
    return this.storage.transactionSync<ListCounted>(() => {
      const { day, uploads, lists, retryAfterSeconds } = this.today(now);
      if (lists >= limits.listsPerDay) return { ok: false, retryAfterSeconds };
      this.rows('UPDATE state SET day = ?, uploads = ?, lists = ? WHERE id = 1', day, uploads, lists + 1);
      return { ok: true };
    });
  }

  private decide(key: string, charge: number, limits: VaultLimits, now: number): Reserved | 'reconcile' {
    const s = this.state();
    const { uploads, lists, day, retryAfterSeconds } = this.today(now);
    // First, so a listing is never spent on a put the day refuses anyway.
    if (uploads >= limits.uploadsPerDay) return { ok: false, reason: 'uploads', retryAfterSeconds };
    const exempt = key === VAULT_SNAPSHOT_KEY;
    if (!exempt) {
      if (this.raising || s.reconciledAt === 0 || now - s.reconciledAt >= RECONCILE_MS) return 'reconcile';
      const inFlight = Number(this.rows(`SELECT COALESCE(MAX(charge), 0) AS n FROM ops WHERE key = ? AND kind = 'put'`, key)[0]!.n);
      const growth = Math.max(0, charge - Math.max(this.committed(key), inFlight));
      const used = this.used();
      if (growth > 0 && used + growth > limits.bytes) {
        const tooMuch = s.dirty || this.rows('SELECT id FROM ops WHERE stale_at <= ? LIMIT 1', now).length > 0;
        if (tooMuch && now - s.checkedAt >= RECHECK_MS) return 'reconcile';
        return { ok: false, reason: 'full', usedBytes: used, limitBytes: limits.bytes };
      }
    }
    this.rows('UPDATE state SET day = ?, uploads = ?, lists = ? WHERE id = 1', day, uploads + 1, lists);
    return { ok: true, id: exempt ? 0 : this.open(key, 'put', charge, now) };
  }

  /** R2 stored `size` bytes. */
  commit(id: number, key: string, size: number): void {
    this.storage.transactionSync(() => {
      const op = this.close(id);
      const charge = chargeOf(size);
      this.touched?.add(key);
      if (!op) {
        // Its place lapsed, and the listing that took it already said what the put did: counting it now could charge a
        // key deleted since, and a replacement "no larger" would fill that charge for real. Nothing on its key may be
        // lowered beside it, and the next put asks R2.
        this.rows('UPDATE ops SET overlapped = 1 WHERE overlapped = 0 AND key IN (?, ?)', key, ALL);
        this.rows('UPDATE state SET reconciled_at = 0 WHERE id = 1');
        this.epoch++;
      } else if (op.overlapped) {
        this.setCommitted(key, Math.max(this.committed(key), charge));
        this.markDirty();
      } else this.setCommitted(key, charge);
    });
  }

  /** R2 kept nothing of the put: its place is free at once. */
  cancel(id: number): void {
    this.storage.transactionSync(() => void this.close(id));
  }

  /** The operation ended and R2 may or may not have done it: the place holds until R2 is asked. */
  fail(id: number, now: number): void {
    this.rows('UPDATE ops SET stale_at = MIN(stale_at, ?) WHERE id = ?', now + FAILED_MS, id);
  }

  beginDelete(key: string, now: number): number {
    return this.storage.transactionSync(() => this.open(key, 'delete', 0, now));
  }

  /** R2 deleted the key: its charge is free, unless a put was under way on it. */
  finishDelete(id: number, key: string): void {
    this.storage.transactionSync(() => {
      const op = this.close(id);
      this.touched?.add(key);
      if (op && !op.overlapped) this.setCommitted(key, 0);
      else this.markDirty();
    });
  }

  beginWipe(now: number): number {
    this.epoch++;
    return this.storage.transactionSync(() => this.open(ALL, 'wipe', 0, now));
  }

  /** The wipe ended. Whole, with no put beside it: nothing is left, and the ledger forgets its keys. The day's count stays. */
  finishWipe(id: number, whole: boolean): void {
    this.epoch++;
    this.storage.transactionSync(() => {
      const op = this.close(id);
      this.touched?.add(ALL);
      if (whole && op && !op.overlapped) {
        this.rows('DELETE FROM objects');
        this.rows('UPDATE state SET total = 0 WHERE id = 1');
      } else this.markDirty();
    });
  }

  /** Make the ledger what R2 lists under `prefix`, a page at a time, writing only what differs. */
  private async reconcile(prefix: string, now: number): Promise<void> {
    // Due whatever happens, so no put is taken while it runs, and it may raise a charge. Otherwise puts go on beside
    // it, and it only lowers: a size read before a wipe, given back after one, is room a replacement could fill.
    const due = this.state().reconciledAt;
    const raises = due === 0 || now - due >= RECONCILE_MS;
    this.raising = raises;
    const epoch = this.epoch;
    const touched = new Set<string>();
    this.touched = touched;
    try {
      // Dead before the listing starts, so the listing says what they did. They keep their place until it ends whole.
      const dead = new Set(this.rows('SELECT id FROM ops WHERE stale_at <= ?', now).map((r) => Number(r.id)));
      this.rows('UPDATE state SET dirty = 2 WHERE id = 1 AND dirty > 0');
      const strip = `${prefix}/`.length;
      let after = '';
      let cursor: string | undefined;
      do {
        const page: VaultListPage = await this.list({ prefix: `${prefix}/`, cursor });
        const listed = new Map(page.objects.map((o) => [o.key.slice(strip), chargeOf(o.size)]));
        listed.delete(VAULT_SNAPSHOT_KEY);
        const end = page.cursor ? (page.objects.at(-1)?.key.slice(strip) ?? after) : null;
        const from = after;
        this.storage.transactionSync(() => this.apply(listed, from, end, { touched, dead, raises }));
        if (end !== null) after = end;
        cursor = page.cursor;
      } while (cursor);
      this.storage.transactionSync(() => {
        // One whose key the listing did not settle keeps its place until the next.
        for (const id of dead) {
          const key = this.rows('SELECT key FROM ops WHERE id = ?', id)[0]?.key;
          if (key !== undefined && !touched.has(String(key))) this.rows('DELETE FROM ops WHERE id = ?', id);
        }
        this.rows('UPDATE state SET dirty = 0 WHERE id = 1 AND dirty = 2');
        this.rows('UPDATE state SET checked_at = ? WHERE id = 1', now);
        // Only one that may raise puts off the next that may.
        if (raises && this.epoch === epoch) this.rows('UPDATE state SET reconciled_at = ? WHERE id = 1', now);
      });
    } finally {
      this.raising = false;
      this.touched = null;
    }
  }

  /** One page's truth for the keys in `(after, end]`, or past `after` when `end` is null. */
  private apply(
    listed: Map<string, number>,
    after: string,
    end: string | null,
    { touched, dead, raises }: { touched: Set<string>; dead: Set<number>; raises: boolean },
  ): void {
    const live = new Set<string>();
    const lapsed = new Map<string, number>();
    for (const r of this.rows('SELECT id, key, charge FROM ops')) {
      const key = String(r.key);
      if (!dead.has(Number(r.id))) live.add(key);
      else lapsed.set(key, Math.max(lapsed.get(key) ?? 0, Number(r.charge)));
    }
    const known =
      end === null
        ? this.rows('SELECT key, charge FROM objects WHERE key > ?', after)
        : this.rows('SELECT key, charge FROM objects WHERE key > ? AND key <= ?', after, end);
    const ledger = new Map(known.map((r) => [String(r.key), Number(r.charge)]));
    for (const key of new Set([...ledger.keys(), ...listed.keys()])) {
      const truth = listed.get(key) ?? 0;
      const charged = ledger.get(key) ?? 0;
      if (live.has(key)) {
        touched.add(key);
        if (raises) this.setCommitted(key, Math.max(charged, truth));
      } else if (!touched.has(key)) {
        this.setCommitted(key, raises ? truth : Math.min(truth, Math.max(charged, lapsed.get(key) ?? 0)));
      }
    }
  }
}

/** What the routes ask; `account` is the lower-cased attested address. */
export interface VaultQuota {
  reserve(account: string, key: string, size: number, now: number): Promise<Reserved>;
  commit(account: string, id: number, key: string, size: number): Promise<void>;
  cancel(account: string, id: number): Promise<void>;
  fail(account: string, id: number, now: number): Promise<void>;
  beginDelete(account: string, key: string, now: number): Promise<number>;
  finishDelete(account: string, id: number, key: string): Promise<void>;
  countList(account: string, now: number): Promise<ListCounted>;
  beginWipe(account: string, now: number): Promise<number>;
  finishWipe(account: string, id: number, whole: boolean): Promise<void>;
}

/** The ledgers behind `VAULT_QUOTA_DO`, or null when it is not bound. */
export function envVaultQuota(env: Pick<Env, 'VAULT_QUOTA_DO'>): VaultQuota | null {
  const ns = env.VAULT_QUOTA_DO;
  if (!ns) return null;
  return {
    // The RPC stub types a structured-cloned result with a Disposable mixin; the wire value is the answer itself.
    reserve: async (account, key, size, now) => (await ns.getByName(account).reserve(account, key, size, vaultLimitsFor(account), now)) as unknown as Reserved,
    commit: async (account, id, key, size) => ns.getByName(account).commit(id, key, size),
    cancel: async (account, id) => ns.getByName(account).cancel(id),
    fail: async (account, id, now) => ns.getByName(account).fail(id, now),
    beginDelete: async (account, key, now) => ns.getByName(account).beginDelete(key, now),
    finishDelete: async (account, id, key) => ns.getByName(account).finishDelete(id, key),
    countList: async (account, now) => (await ns.getByName(account).countList(vaultLimitsFor(account), now)) as unknown as ListCounted,
    beginWipe: async (account, now) => ns.getByName(account).beginWipe(now),
    finishWipe: async (account, id, whole) => ns.getByName(account).finishWipe(id, whole),
  };
}
