// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The spent-token table of one key epoch (`SpentTokensDO`): a token's key is SHA-256 of its nonce and token key id,
 * so a token is spent once whatever its signature bytes. The SQL lives here so the tests run it on node:sqlite.
 */

export interface SpentSql {
  exec(query: string, ...bindings: (string | number)[]): { toArray(): Record<string, unknown>[] };
}

export function migrateSpent(sql: SpentSql): void {
  sql.exec('CREATE TABLE IF NOT EXISTS spent (k TEXT PRIMARY KEY NOT NULL)');
}

/** Marks the token spent; false when it already was. */
export function spend(sql: SpentSql, key: string): boolean {
  return sql.exec('INSERT INTO spent (k) VALUES (?) ON CONFLICT (k) DO NOTHING RETURNING k', key).toArray().length === 1;
}

/** Gives a token back after a write that never happened (a checksum refused, the store down). */
export function unspend(sql: SpentSql, key: string): void {
  sql.exec('DELETE FROM spent WHERE k = ?', key);
}
