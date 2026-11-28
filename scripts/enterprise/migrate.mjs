// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The enterprise Postgres's migration runner (build plan B4). Applies the
 * numbered files of `migrations/enterprise/` in order, each in its own
 * transaction, and records each one's name and SHA-256 in
 * `enterprise_migrations`. A file already applied whose bytes changed stops the
 * run: migrations are never edited once applied, only followed by a new one.
 *
 *   ENTERPRISE_MIGRATION_DATABASE_URL=postgres://… node scripts/enterprise/migrate.mjs [--dry-run]
 *
 * Run by the founder from the Mac with the migration role (build plan A3), never
 * by the Worker and never from a session. The URL is read from the environment
 * and never printed. The tests run the same `applyMigrations` on PGlite.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations', 'enterprise');

const NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

/**
 * The migration files in order.
 * @param {string} [dir]
 * @returns {{ name: string, sql: string, sha256: string }[]}
 */
export function readMigrations(dir = MIGRATIONS_DIR) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const out = [];
  for (const [i, name] of files.entries()) {
    if (!NAME.test(name)) throw new Error(`migration name ${name} is not NNNN_snake_case.sql`);
    if (Number(name.slice(0, 4)) !== i + 1) throw new Error(`migration ${name} is out of sequence (expected ${String(i + 1).padStart(4, '0')})`);
    const sql = readFileSync(join(dir, name), 'utf8');
    out.push({ name, sql, sha256: createHash('sha256').update(sql).digest('hex') });
  }
  return out;
}

/**
 * Applies what is not applied yet.
 *
 * `client` is the slice of `pg.Client` and PGlite both have: `query(text,
 * params)` resolving to `{ rows }`, and `exec(sql)` for a file of several
 * statements (a `pg.Client` runs several statements in one simple query, so
 * the CLI passes `exec: (sql) => client.query(sql)`).
 *
 * @param {{ query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>, exec: (sql: string) => Promise<unknown> }} client
 * @param {{ name: string, sql: string, sha256: string }[]} migrations
 * @param {{ dryRun?: boolean }} [options]
 * @returns {Promise<{ applied: string[], pending: string[] }>}
 */
export async function applyMigrations(client, migrations, options = {}) {
  await client.query(
    `CREATE TABLE IF NOT EXISTS enterprise_migrations (
       name text PRIMARY KEY,
       sha256 text NOT NULL,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
  const { rows } = await client.query('SELECT name, sha256 FROM enterprise_migrations ORDER BY name');
  const done = new Map(rows.map((r) => [String(r.name), String(r.sha256)]));
  for (const name of done.keys()) {
    if (!migrations.some((m) => m.name === name)) throw new Error(`applied migration ${name} is missing from the folder`);
  }
  const pending = [];
  for (const m of migrations) {
    const sha = done.get(m.name);
    if (sha === undefined) pending.push(m);
    else if (sha !== m.sha256) throw new Error(`applied migration ${m.name} was edited (sha256 differs); add a new migration instead`);
  }
  if (options.dryRun) return { applied: [], pending: pending.map((m) => m.name) };
  const applied = [];
  for (const m of pending) {
    await client.exec('BEGIN');
    try {
      await client.exec(m.sql);
      await client.query('INSERT INTO enterprise_migrations (name, sha256) VALUES ($1, $2)', [m.name, m.sha256]);
      await client.exec('COMMIT');
    } catch (err) {
      await client.exec('ROLLBACK');
      throw new Error(`migration ${m.name} failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    applied.push(m.name);
  }
  return { applied, pending: [] };
}

async function main() {
  const url = process.env.ENTERPRISE_MIGRATION_DATABASE_URL;
  if (!url) {
    console.error('ENTERPRISE_MIGRATION_DATABASE_URL is not set (the migration role, from the vault).');
    process.exit(2);
  }
  const dryRun = process.argv.includes('--dry-run');
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: true } });
  await client.connect();
  try {
    const result = await applyMigrations(
      { query: (text, params) => client.query(text, params), exec: (sql) => client.query(sql) },
      readMigrations(),
      { dryRun },
    );
    if (dryRun) console.log(result.pending.length ? `pending: ${result.pending.join(', ')}` : 'nothing pending');
    else console.log(result.applied.length ? `applied: ${result.applied.join(', ')}` : 'nothing to apply');
  } finally {
    await client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
