// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * An in-memory Postgres for the enterprise tests: PGlite (Postgres compiled to
 * WebAssembly, a dev dependency only) with the real migrations of
 * `migrations/enterprise/` applied by the real runner, so the stores run their
 * own SQL against the schema's own constraints and triggers.
 */

import { PGlite } from '@electric-sql/pglite';
// The runner is plain JavaScript so the founder runs it with node alone; typed here.
// @ts-expect-error untyped script
import * as runner from '../../../scripts/enterprise/migrate.mjs';
import type { SqlClient, SqlQueryable } from '../../../src/services/enterprise/sql.js';
import { canonicalizeDomain, deriveCompanyAnchor } from '../../../src/services/company.js';

export interface Migration {
  name: string;
  sql: string;
  sha256: string;
}

export interface MigrationClient {
  query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  exec: (sql: string) => Promise<unknown>;
}

export const readMigrations = runner.readMigrations as () => Migration[];
export const applyMigrations = runner.applyMigrations as (
  client: MigrationClient,
  migrations: Migration[],
  options?: { dryRun?: boolean },
) => Promise<{ applied: string[]; pending: string[] }>;

/** The runner's client over a PGlite database. */
export function migrationClient(pg: PGlite): MigrationClient {
  return { query: (t, p) => pg.query(t, p), exec: (s) => pg.exec(s) };
}

export interface EnterpriseDb {
  pg: PGlite;
  client: SqlClient;
  /** Every statement the stores sent, in order. */
  statements: string[];
}

function queryable(q: { query: PGlite['query'] }, statements: string[]): SqlQueryable {
  return {
    async query<R>(text: string, params: readonly unknown[] = []) {
      statements.push(text);
      const res = await q.query<R>(text, [...params]);
      return { rows: res.rows };
    },
  };
}

export async function enterpriseDb(): Promise<EnterpriseDb> {
  const pg = new PGlite();
  await applyMigrations(migrationClient(pg), readMigrations());
  const statements: string[] = [];
  const base = queryable(pg, statements);
  const client: SqlClient = {
    query: (text, params) => base.query(text, params),
    transaction: (fn) => pg.transaction((tx) => fn(queryable(tx, statements))),
  };
  return { pg, client, statements };
}

let counter = 0;

/** A company with a fresh domain, as the domain proof would create it. */
export async function makeCompany(db: EnterpriseDb, market: 'us' | 'br' | 'mx' = 'us'): Promise<string> {
  counter += 1;
  const domain = canonicalizeDomain(`company-${counter}-${Date.now().toString(36)}.example.com`) as string;
  const anchor = deriveCompanyAnchor(domain);
  await db.pg.query('INSERT INTO companies (company_anchor, canonical_domain, market) VALUES ($1, $2, $3)', [anchor, domain, market]);
  return anchor;
}

/** A member of the company with the given dashboard roles; answers the member's company pseudonym. */
export async function makeMember(
  db: EnterpriseDb,
  anchor: string,
  roles: readonly string[] = ['recruiter'],
  status: 'staged' | 'invited' | 'active' | 'deactivated' = 'active',
): Promise<string> {
  counter += 1;
  const pseudonym = `member-${counter}`;
  const m = await db.pg.query<{ member_id: string }>(
    'INSERT INTO members (company_anchor, pseudonym, status) VALUES ($1, $2, $3) RETURNING member_id',
    [anchor, pseudonym, status],
  );
  for (const role of roles) {
    await db.pg.query('INSERT INTO member_roles (member_id, role) VALUES ($1, $2)', [m.rows[0]!.member_id, role]);
  }
  return pseudonym;
}
