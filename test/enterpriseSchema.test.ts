// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The enterprise Postgres schema (`migrations/enterprise/`, build plan B4): the
 * runner, wallet isolation in every column, and the constraints the ledger and
 * the audit log lean on.
 */

import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  applyMigrations,
  enterpriseDb,
  makeCompany,
  migrationClient,
  readMigrations,
  type EnterpriseDb,
} from './fixtures/enterprise/pglite.js';

const ADDRESS = '0x' + 'ab'.repeat(20);

let db: EnterpriseDb;
beforeAll(async () => {
  db = await enterpriseDb();
});

async function rejects(sql: string, params: unknown[] = []): Promise<string> {
  try {
    await db.pg.query(sql, params);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error(`expected the database to refuse: ${sql}`);
}

describe('the migration runner', () => {
  it('reads the files in sequence and applies each once', async () => {
    const migrations = readMigrations();
    expect(migrations.map((m) => m.name)).toEqual([
      '0001_companies_members.sql',
      '0002_plans.sql',
      '0003_unlock_ledger.sql',
      '0004_usage_agents_audit.sql',
      '0005_unlock_holds.sql',
    ]);
    const pg = new PGlite();
    const client = migrationClient(pg);
    expect((await applyMigrations(client, migrations)).applied).toHaveLength(5);
    expect(await applyMigrations(client, migrations)).toEqual({ applied: [], pending: [] });
    expect(await applyMigrations(client, migrations, { dryRun: true })).toEqual({ applied: [], pending: [] });
  });

  it('refuses an applied migration whose bytes changed, and one missing from the folder', async () => {
    const migrations = readMigrations();
    const pg = new PGlite();
    const client = migrationClient(pg);
    await applyMigrations(client, migrations);
    const edited = migrations.map((m, i) => (i === 1 ? { ...m, sha256: '0'.repeat(64) } : m));
    await expect(applyMigrations(client, edited)).rejects.toThrow(/was edited/);
    await expect(applyMigrations(client, migrations.slice(0, 2))).rejects.toThrow(/missing from the folder/);
  });

  it('rolls a failing migration back whole', async () => {
    const pg = new PGlite();
    const client = migrationClient(pg);
    const bad = [{ name: '0001_bad.sql', sql: 'CREATE TABLE half (x int); SELECT nope FROM nowhere;', sha256: 'x' }];
    await expect(applyMigrations(client, bad)).rejects.toThrow(/0001_bad.sql failed/);
    const { rows } = await pg.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'half'`);
    expect(rows).toEqual([{ n: 0 }]);
  });
});

describe('wallet isolation in the schema', () => {
  it('no column is named for an address, a nullifier, a passport, KYC or a key', async () => {
    const { rows } = await db.pg.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`,
    );
    expect(rows.length).toBeGreaterThan(50);
    const forbidden = /address|nullifier|wallet|safe|passport|kyc|private|secret|seed|mnemonic|handle/i;
    expect(rows.filter((r) => forbidden.test(r.column_name)).map((r) => `${r.table_name}.${r.column_name}`)).toEqual([]);
  });

  it('the migrations never name an address or a nullifier outside comments', () => {
    for (const m of readMigrations()) {
      const code = m.sql
        .split('\n')
        .map((line) => line.replace(/--.*$/, ''))
        .join('\n');
      expect(code, m.name).not.toMatch(/nullifier|wallet_|_address|address_/i);
    }
  });

  it('an opaque reference refuses an address, alone or inside a string', async () => {
    const anchor = await makeCompany(db);
    for (const ref of [ADDRESS, `worker:${ADDRESS}`, `${ADDRESS.toUpperCase().replace('0X', '0x')}-x`]) {
      expect(
        await rejects('INSERT INTO members (company_anchor, pseudonym, status) VALUES ($1, $2, $3)', [anchor, ref, 'active']),
      ).toMatch(/opaque_ref/);
    }
    // A 32-byte value is not an address.
    await db.pg.query('INSERT INTO members (company_anchor, pseudonym, status) VALUES ($1, $2, $3)', [
      anchor,
      '0x' + 'cd'.repeat(32),
      'active',
    ]);
  });

  it('the audit log refuses an address in its detail', async () => {
    const anchor = await makeCompany(db);
    expect(
      await rejects(
        `INSERT INTO audit_log (company_anchor, at, actor_kind, action, detail) VALUES ($1, now(), 'system', 'x', $2)`,
        [anchor, JSON.stringify({ to: ADDRESS })],
      ),
    ).toMatch(/check constraint/);
  });

  it('a company anchor is 32 bytes of lower-case hex, never an address', async () => {
    expect(await rejects(`INSERT INTO companies (company_anchor, canonical_domain, market) VALUES ($1, 'a.example', 'us')`, [ADDRESS])).toMatch(
      /company_anchor/,
    );
  });
});

describe('constraints the services rely on', () => {
  it('the journal and the audit log are append-only', async () => {
    const anchor = await makeCompany(db);
    const lot = await db.pg.query<{ lot_id: string }>(
      `INSERT INTO unlock_lots (company_anchor, source, quantity, remaining, granted_at) VALUES ($1, 'grant', 5, 5, now()) RETURNING lot_id`,
      [anchor],
    );
    const lotId = lot.rows[0]!.lot_id;
    await db.pg.query(
      `INSERT INTO unlock_entries (company_anchor, lot_id, kind, delta, idempotency_key, created_at) VALUES ($1, $2, 'grant', 5, $3, now())`,
      [anchor, lotId, `grant:${anchor}`],
    );
    expect(await rejects('UPDATE unlock_entries SET delta = 50 WHERE lot_id = $1', [lotId])).toMatch(/append-only/);
    expect(await rejects('DELETE FROM unlock_entries WHERE lot_id = $1', [lotId])).toMatch(/append-only/);
    await db.pg.query(`INSERT INTO audit_log (company_anchor, at, actor_kind, action) VALUES ($1, now(), 'system', 'x')`, [anchor]);
    expect(await rejects('DELETE FROM audit_log WHERE company_anchor = $1', [anchor])).toMatch(/append-only/);
  });

  it('one grant per company, one plan issue per period, a lot never below zero', async () => {
    const anchor = await makeCompany(db);
    const insertGrant = `INSERT INTO unlock_lots (company_anchor, source, quantity, remaining, granted_at) VALUES ($1, 'grant', 5, 5, now())`;
    await db.pg.query(insertGrant, [anchor]);
    expect(await rejects(insertGrant, [anchor])).toMatch(/unlock_lots_one_grant/);
    const plan = `INSERT INTO unlock_lots (company_anchor, source, quantity, remaining, granted_at, expires_at, period_start)
                  VALUES ($1, 'plan', 5, 5, $2, $3, $2)`;
    const start = new Date('2027-01-01T00:00:00Z');
    await db.pg.query(plan, [anchor, start, new Date('2027-03-02T00:00:00Z')]);
    expect(await rejects(plan, [anchor, start, new Date('2027-03-02T00:00:00Z')])).toMatch(/unlock_lots_one_plan_issue/);
    expect(await rejects(`UPDATE unlock_lots SET remaining = -1 WHERE company_anchor = $1 AND source = 'grant'`, [anchor])).toMatch(
      /check constraint/,
    );
  });

  it('a spend names its job and worker; only gains are positive', async () => {
    const anchor = await makeCompany(db);
    const lot = await db.pg.query<{ lot_id: string }>(
      `INSERT INTO unlock_lots (company_anchor, source, quantity, remaining, granted_at) VALUES ($1, 'grant', 5, 5, now()) RETURNING lot_id`,
      [anchor],
    );
    const lotId = lot.rows[0]!.lot_id;
    const spend = `INSERT INTO unlock_entries (company_anchor, lot_id, kind, delta, idempotency_key, job_ref, counterpart_ref, created_at)
                   VALUES ($1, $2, 'spend', $3, $4, $5, $6, now())`;
    expect(await rejects(spend, [anchor, lotId, -1, 'spend:a', null, null])).toMatch(/check constraint/);
    expect(await rejects(spend, [anchor, lotId, 1, 'spend:b', 'job-1', 'w-1'])).toMatch(/check constraint/);
    expect(await rejects(spend, [anchor, lotId, -1, 'spend:c', 'job-1', ADDRESS])).toMatch(/opaque_ref/);
  });

  it('a lot never holds more than it has, and a role holds once', async () => {
    const anchor = await makeCompany(db);
    const lot = await db.pg.query<{ lot_id: string }>(
      `INSERT INTO unlock_lots (company_anchor, source, quantity, remaining, granted_at) VALUES ($1, 'grant', 5, 2, now()) RETURNING lot_id`,
      [anchor],
    );
    const lotId = lot.rows[0]!.lot_id;
    expect(await rejects('UPDATE unlock_lots SET held = 3 WHERE lot_id = $1', [lotId])).toMatch(/unlock_lots_held_within/);
    const hold = `INSERT INTO unlock_holds (company_anchor, role_ref, lot_id, member_pseudonym, status, held_at) VALUES ($1, 'role-1', $2, 'p-1', 'held', now())`;
    await db.pg.query(hold, [anchor, lotId]);
    expect(await rejects(hold, [anchor, lotId])).toMatch(/unlock_holds_company_anchor_role_ref_key/);
    expect(
      await rejects(
        `INSERT INTO unlock_holds (company_anchor, role_ref, lot_id, member_pseudonym, status, held_at) VALUES ($1, 'role-2', $2, 'p-1', 'spent', now())`,
        [anchor, lotId],
      ),
    ).toMatch(/check constraint/);
  });

  it('an agent connection is read, or read and draft, and never more', async () => {
    const anchor = await makeCompany(db);
    const m = await db.pg.query<{ member_id: string }>(
      `INSERT INTO members (company_anchor, pseudonym, status) VALUES ($1, 'p-admin', 'active') RETURNING member_id`,
      [anchor],
    );
    const insert = `INSERT INTO agent_connections (company_anchor, scope_kind, created_by, via, client_id, scopes, expires_at)
                    VALUES ($1, 'company', $2, 'oauth', 'https://client.example/meta.json', $3, now() + interval '90 days')`;
    await db.pg.query(insert, [anchor, m.rows[0]!.member_id, ['read', 'draft']]);
    expect(await rejects(insert, [anchor, m.rows[0]!.member_id, ['read', 'write']])).toMatch(/check constraint/);
    expect(await rejects(insert, [anchor, m.rows[0]!.member_id, ['draft']])).toMatch(/check constraint/);
  });

  it('roles are the dashboard roles of enterprise §6.1 only', async () => {
    const anchor = await makeCompany(db);
    const m = await db.pg.query<{ member_id: string }>(
      `INSERT INTO members (company_anchor, pseudonym, status) VALUES ($1, 'p-1', 'active') RETURNING member_id`,
      [anchor],
    );
    await db.pg.query(`INSERT INTO member_roles (member_id, role) VALUES ($1, 'finance')`, [m.rows[0]!.member_id]);
    expect(await rejects(`INSERT INTO member_roles (member_id, role) VALUES ($1, 'captain')`, [m.rows[0]!.member_id])).toMatch(
      /member_role/,
    );
  });
});
