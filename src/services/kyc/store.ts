// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The KYC record of workspace decision 0103 rule 2, and nothing else: one row
 * per identity, keyed by the identity's keyed hash (64 hex characters the
 * caller derives; never an account), holding the adapter, the provider's
 * profile id, the normalized status, the tax id's country and the time.
 *
 * A second table holds the uniqueness tags of 0103 question 16
 * (`HMAC(key, taxIdCountry ‖ taxId)`, every one an identity submitted, until
 * it is forgotten) and stays empty until
 * the founder rules and the flag is on (`core.ts`, `uniquenessOf`).
 *
 * The SQL runs on a Durable Object's `ctx.storage.sql` once the store is
 * wired, and on `node:sqlite` in the tests, as `keyBudgetStore.ts` does. It
 * is SOC 2 critical data (decision 0100 rule 3): it joins an identity to a
 * named profile at a provider.
 *
 * `blocked` is final (rule 9): a write never moves a row out of it.
 *
 * Wiring: all rows live in one Durable Object (not one per identity), so
 * `claimTag` and the profile index are atomic across identities.
 */

import { KYC_ADAPTER_IDS, KYC_STATUSES, type KycAdapterId, type KycRecord, type KycStatus } from './types.js';

/** The slice of `ctx.storage.sql` the store uses. */
export interface KycSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export interface KycStore {
  get(identity: string): Promise<KycRecord | null>;
  /** The identity a provider's profile belongs to, for a webhook. */
  identityOf(adapter: KycAdapterId, profileId: string): Promise<string | null>;
  /**
   * Writes the record, except that a `blocked` row stays blocked, whatever
   * the write says. Returns the row as stored.
   */
  put(identity: string, record: KycRecord): Promise<KycRecord>;
  /** Deletes the identity's record and its uniqueness tag, unless it is blocked; returns whether it went. */
  remove(identity: string): Promise<boolean>;
  /**
   * Binds a uniqueness tag to the identity. An identity keeps every tag it
   * ever submitted until it is forgotten, so a tax id the provider may still
   * hold is never freed by a later, refused submit. False when another
   * identity holds it.
   */
  claimTag(identity: string, tag: string): Promise<boolean>;
}

const IDENTITY = /^[0-9a-f]{64}$/;

export function isIdentityKey(value: string): boolean {
  return IDENTITY.test(value);
}

export function migrateKycTables(sql: KycSql): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS kyc_records (
       identity TEXT PRIMARY KEY,
       adapter TEXT NOT NULL,
       profile_id TEXT NOT NULL,
       status TEXT NOT NULL CHECK (status IN ('approved', 'pending', 'retry', 'blocked')),
       tax_id_country TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  );
  sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS kyc_records_profile ON kyc_records (adapter, profile_id)');
  sql.exec('CREATE TABLE IF NOT EXISTS kyc_tax_id_tags (tag TEXT PRIMARY KEY, identity TEXT NOT NULL)');
  sql.exec('CREATE INDEX IF NOT EXISTS kyc_tax_id_tags_identity ON kyc_tax_id_tags (identity)');
}

function rowToRecord(row: Record<string, unknown> | undefined): KycRecord | null {
  if (!row) return null;
  const adapter = String(row.adapter) as KycAdapterId;
  const status = String(row.status) as KycStatus;
  if (!KYC_STATUSES.includes(status)) return null;
  // A blocked row stays one under an adapter id this build no longer knows.
  if (!KYC_ADAPTER_IDS.includes(adapter) && status !== 'blocked') return null;
  return {
    adapter,
    profileId: String(row.profile_id),
    status,
    taxIdCountry: String(row.tax_id_country),
    updatedAt: Number(row.updated_at),
  };
}

/** Whether the identity's row is blocked, read from the raw status, so a row an older or retired adapter id wrote stays blocked too. */
function isBlocked(sql: KycSql, identity: string): boolean {
  const row = sql.exec('SELECT status FROM kyc_records WHERE identity = ?', identity).toArray()[0];
  return row !== undefined && String(row.status) === 'blocked';
}

function checkIdentity(identity: string): void {
  if (!isIdentityKey(identity)) throw new Error('kyc: the identity key must be 64 lower-case hex characters');
}

/**
 * The store over SQL. Each method is one short run of statements with no
 * await between them, so on a Durable Object (single-threaded, input gates)
 * it is atomic.
 */
export function sqlKycStore(sql: KycSql): KycStore {
  migrateKycTables(sql);
  return {
    get(identity) {
      checkIdentity(identity);
      return Promise.resolve(rowToRecord(sql.exec('SELECT * FROM kyc_records WHERE identity = ?', identity).toArray()[0]));
    },

    identityOf(adapter, profileId) {
      const row = sql.exec('SELECT identity FROM kyc_records WHERE adapter = ? AND profile_id = ?', adapter, profileId).toArray()[0];
      return Promise.resolve(row ? String(row.identity) : null);
    },

    put(identity, record) {
      checkIdentity(identity);
      if (isBlocked(sql, identity)) {
        const blocked = rowToRecord(sql.exec('SELECT * FROM kyc_records WHERE identity = ?', identity).toArray()[0]);
        return Promise.resolve(blocked ?? { ...record, status: 'blocked' });
      }
      // A profile id belongs to one identity: a second identity naming it is refused by the unique index.
      sql.exec(
        `INSERT INTO kyc_records (identity, adapter, profile_id, status, tax_id_country, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(identity) DO UPDATE SET adapter = excluded.adapter, profile_id = excluded.profile_id,
           status = excluded.status, tax_id_country = excluded.tax_id_country, updated_at = excluded.updated_at`,
        identity,
        record.adapter,
        record.profileId,
        record.status,
        record.taxIdCountry,
        record.updatedAt,
      );
      return Promise.resolve({ ...record });
    },

    remove(identity) {
      checkIdentity(identity);
      if (isBlocked(sql, identity)) return Promise.resolve(false);
      const existed = sql.exec('SELECT 1 FROM kyc_records WHERE identity = ?', identity).toArray().length > 0;
      sql.exec('DELETE FROM kyc_records WHERE identity = ?', identity);
      sql.exec('DELETE FROM kyc_tax_id_tags WHERE identity = ?', identity);
      return Promise.resolve(existed);
    },

    claimTag(identity, tag) {
      checkIdentity(identity);
      const holder = sql.exec('SELECT identity FROM kyc_tax_id_tags WHERE tag = ?', tag).toArray()[0];
      if (holder) return Promise.resolve(String(holder.identity) === identity);
      sql.exec('INSERT INTO kyc_tax_id_tags (tag, identity) VALUES (?, ?)', tag, identity);
      return Promise.resolve(true);
    },
  };
}
