// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The person-scoped read tools of an agent (`src/tools/{mySchedule,myJobs,myPayments,person}.ts`; workspace decision
 * 0133, the agents review of 2026-12-14, item 1): the owner reaches a tool only on an agent's own call and never on the
 * grant; a call without it refuses; each tool reduces its rows so no address, hash, counterparty, id or sealed detail
 * leaves, from fixtures that are full of them; periods and times are the person's zone; `my_payments` answers "how
 * much money did we make this week" and says so honestly when the plane keeps no record.
 */

// Node has no Temporal yet; Workers has it natively under the `temporal` flag (wrangler.jsonc).
import 'temporal-polyfill/global';
import { describe, expect, it } from 'vitest';

import type { Env } from '../src/env.js';
import { registryTools, toolOwnerOf } from '../src/services/agents/execute.js';
import { agentGrant } from '../src/services/agents/run.js';
import { ACTIVITY_TOKENS } from '../src/services/activity.js';
import type { ActivityStore, StoredTransfer } from '../src/services/activityStore.js';
import type { AssignmentView } from '../src/services/schedule/store.js';
import { ACCEPT_WINDOW_MS, CHOSEN_TTL_MS, hirerTag, JOB_RETENTION_MS } from '../src/services/work/jobRequests.js';
import { workPseudonym } from '../src/services/work/pseudonym.js';
import { findIdentifier } from '../src/tools/identifiers.js';
import { AWARDED_RECENT_MS, readTerms } from '../src/tools/myJobs.js';
import { BEFORE_RECORD_NOTE, NO_RECORD_NOTE, TRUNCATED_NOTE } from '../src/tools/myPayments.js';
import {
  accountSetOf,
  envPersonSources,
  formatUnits,
  MAX_PAYMENT_PAGES,
  periodWindow,
  rangeWindow,
  readPayments,
  type HirerJobRow,
  type PaymentsRead,
  type PersonSources,
} from '../src/tools/person.js';
import { callTool, listTools } from '../src/tools/registry.js';
import type { ToolCall, ToolDeps, ToolOwner, ToolResult } from '../src/tools/types.js';
import { sqliteD1 } from './fixtures/work/d1.js';

const ROOT = '0x52908400098527886e0f7030069857d2e4169ee7';
const NEXT_GEN = '0x8ba1f109551bd432803012645ac136ddd64dba72';
const OTHER = '0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae';
const OTHER2 = '0x00000000219ab540356cbb839cbe05303d7705fa';
const HASH = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const SAO_PAULO = 'America/Sao_Paulo';
// Wednesday 2026-12-16 15:00 in São Paulo (UTC−3): this week is Monday 2026-12-14 to Sunday 2026-12-20.
const NOW = Date.UTC(2026, 11, 16, 18);
const PKEY = 'p'.repeat(40);
const AKEY = 'a'.repeat(40);

const USDC = ACTIVITY_TOKENS[84532]![0]!;
const PBRL = ACTIVITY_TOKENS[84532]![1]!;
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function owner(over: Partial<ToolOwner> = {}): ToolOwner {
  return { root: ROOT, zone: SAO_PAULO, locale: 'pt-BR', ...over };
}

function deps(person: Partial<PersonSources>, now = NOW): ToolDeps & { logs: Record<string, unknown>[] } {
  const logs: Record<string, unknown>[] = [];
  const none = async () => ({ ok: false as const, reason: 'unprovisioned' as const });
  return {
    logs,
    now: () => now,
    inference: () => null,
    stores: () => ({ registry: null, listings: null, tokenIndex: null, listingIndex: null }),
    usageStore: () => null,
    ledger: () => null,
    person: () => ({ schedule: none, jobs: none, payments: async () => ({ ok: false, reason: 'no_record' }), ...person }),
    waitUntil: () => {},
    log: (f) => void logs.push(f),
  };
}

const ENV = { ENVIRONMENT: 'development' } as unknown as Env;
const agentCall = (o: ToolOwner | null = owner(), now = NOW): ToolCall => ({ grant: agentGrant('a1', now), via: 'agent', ...(o ? { owner: o } : {}) });

/** Every string in a result, the text included, carries no identifier and no fixture address or hash. */
function expectClean(r: ToolResult) {
  expect(findIdentifier(r)).toBeNull();
  const all = JSON.stringify(r).toLowerCase();
  for (const a of [ROOT, NEXT_GEN, OTHER, OTHER2]) expect(all).not.toContain(a.slice(2, 12));
  expect(all).not.toContain('asg_');
  expect(all).not.toMatch(/0x[0-9a-f]{8}/);
}

// ── Local time ────────────────────────────────────────────────────────────────────────────────────────────────────

describe('periods and ranges in the person’s zone', () => {
  it('works this week Monday to Sunday, the months and today in the zone, not UTC', () => {
    expect(periodWindow('week', NOW, SAO_PAULO)).toMatchObject({ fromDay: '2026-12-14', toDay: '2026-12-20', from: Date.UTC(2026, 11, 14, 3), to: Date.UTC(2026, 11, 21, 3) });
    expect(periodWindow('last_week', NOW, SAO_PAULO)).toMatchObject({ fromDay: '2026-12-07', toDay: '2026-12-13' });
    expect(periodWindow('month', NOW, SAO_PAULO)).toMatchObject({ fromDay: '2026-12-01', toDay: '2026-12-31' });
    expect(periodWindow('last_month', NOW, SAO_PAULO)).toMatchObject({ fromDay: '2026-11-01', toDay: '2026-11-30' });
    // 01:00 UTC on the 17th is still the 16th in São Paulo.
    expect(periodWindow('today', Date.UTC(2026, 11, 17, 1), SAO_PAULO)).toMatchObject({ fromDay: '2026-12-16', toDay: '2026-12-16' });
    expect(periodWindow('today', Date.UTC(2026, 11, 17, 1), 'UTC')).toMatchObject({ fromDay: '2026-12-17' });
    expect(rangeWindow('tomorrow', NOW, SAO_PAULO)).toMatchObject({ fromDay: '2026-12-17', toDay: '2026-12-17' });
    expect(rangeWindow('week', NOW, SAO_PAULO)).toMatchObject({ fromDay: '2026-12-16', toDay: '2026-12-22' });
  });

  it('formats raw amounts in whole units', () => {
    expect(formatUnits(1_500_000n, 6)).toBe('1.5');
    expect(formatUnits(120_000_000n, 6)).toBe('120');
    expect(formatUnits(10n ** 18n * 3n + 25n * 10n ** 16n, 18)).toBe('3.25');
    expect(formatUnits(0n, 6)).toBe('0');
  });
});

// ── The owner ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('the owner, on the call and never on the grant', () => {
  it('lists the person tools only to a call that carries the owner, never to a card or a bare grant', () => {
    const grant = agentGrant('a1', NOW);
    expect(JSON.stringify(grant)).not.toContain(ROOT.slice(2));
    const names = (c: Parameters<typeof listTools>[0]) => listTools(c, NOW).map((t) => t.name);
    expect(names({ grant, owner: owner(), via: 'agent' })).toEqual(expect.arrayContaining(['my_schedule', 'my_jobs', 'my_payments']));
    expect(names({ grant })).not.toContain('my_payments');
    expect(names({ grant, owner: owner(), via: 'card' })).not.toContain('my_payments');
  });

  it('refuses a person tool without the owner, or from a card that names one', async () => {
    const d = deps({});
    for (const name of ['my_schedule', 'my_jobs', 'my_payments']) {
      const args = name === 'my_jobs' ? {} : name === 'my_schedule' ? { range: 'today' } : { period: 'week' };
      expect((await callTool(ENV, d, name, args, agentCall(null))).error).toBe('owner_required');
      expect((await callTool(ENV, d, name, args, { ...agentCall(), via: 'card', confirmed: true })).error).toBe('owner_required');
      expect((await callTool(ENV, d, name, args, { grant: { kind: 'anonymous' }, owner: owner() })).error).toBe('not_allowed');
    }
  });

  it('takes the owner from the agent’s object through registryTools, and the zone a run sets, never from the model', async () => {
    const seen: { root: string; fromS: number }[] = [];
    const d = deps({
      payments: async (root, fromS) => (seen.push({ root, fromS }), { ok: true, rows: [], truncated: false, beforeRecord: false, uncovered: [] }),
    });
    const person = toolOwnerOf(ROOT.toUpperCase().replace('0X', '0x'));
    const tools = registryTools(ENV, d, 'a1', () => NOW, person);
    expect(tools.list().map((t) => t.name)).toContain('my_payments');
    expect(registryTools(ENV, d, 'a1', () => NOW).list().map((t) => t.name)).not.toContain('my_payments');
    // The model cannot name another account: an address in the arguments is refused before the tool runs.
    expect((await tools.call('my_payments', { period: 'week', account: OTHER })).error).toBe('identifier_in_input');
    expect((await tools.call('my_payments', { period: 'week', direction: 'in' })).status).toBe('ok');
    expect(seen).toEqual([{ root: ROOT, fromS: sec('2026-12-14T00:00:00Z') }]);
    // A run's zone (the executor sets it on the same object) moves the week to the person's.
    person.zone = SAO_PAULO;
    await tools.call('my_payments', { period: 'week' });
    expect(seen[1]).toEqual({ root: ROOT, fromS: sec('2026-12-14T03:00:00Z') });
    for (const l of d.logs) expect(JSON.stringify(l)).not.toContain(ROOT.slice(2));
  });
});

// ── my_payments ───────────────────────────────────────────────────────────────────────────────────────────────────

/** A store holding `rows` per account, newest first, paged like the real one. */
function memoryActivity(byAccount: Record<string, StoredTransfer[]>, calls: string[] = []): ActivityStore {
  return {
    record: async () => true,
    latestBlock: async () => 0,
    list: async (_chain, address, token, limit, toBlock) => {
      calls.push(`${address}:${token.toLowerCase()}:${toBlock}`);
      return (byAccount[address.toLowerCase()] ?? [])
        .filter((t) => t.token === token.toLowerCase() && (toBlock == null || t.blockNumber <= toBlock))
        .sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex)
        .slice(0, limit);
    },
  };
}

// Blocks follow time as on Base (2 s each) from BLOCK_0 at T_0, plus a running count so every transfer has its own block.
const T_0 = sec('2026-11-01T00:00:00Z');
const BLOCK_0 = 1_000_000;
const blockAt = (iso: string) => BLOCK_0 + Math.floor((sec(iso) - T_0) / 2);
let n = 0;
function transfer(from: string, to: string, value: bigint, iso: string, token = USDC): StoredTransfer {
  n++;
  return { hash: HASH(n), logIndex: 0, blockNumber: blockAt(iso) + n, timestamp: sec(iso), from, to, value: value.toString(), token: token.address.toLowerCase() };
}
/** A recorded Base Sepolia chain over `store`, its record complete from `indexFromBlock` (by default since T_0). */
const sepolia = (store: ActivityStore, indexFromBlock = BLOCK_0) => [{ chainId: 84532, store, indexFromBlock }];

describe('my_payments', () => {
  const week = [
    transfer(OTHER, ROOT, 120_000_000n, '2026-12-15T12:00:00Z'),
    transfer(OTHER2, NEXT_GEN, 30_500_000n, '2026-12-16T12:00:00Z'),
    transfer(ROOT, OTHER, 20_000_000n, '2026-12-15T13:00:00Z'),
    transfer(OTHER, NEXT_GEN, 5n * 10n ** 18n, '2026-12-16T13:00:00Z', PBRL),
    // The person's own move between generations: neither in nor out.
    transfer(ROOT, NEXT_GEN, 99_000_000n, '2026-12-15T14:00:00Z'),
    // Before this week in São Paulo (Monday 00:00 is 03:00 UTC).
    transfer(OTHER, ROOT, 7_000_000n, '2026-12-14T02:00:00Z'),
  ];
  const byAccount: Record<string, StoredTransfer[]> = {
    [ROOT]: week.filter((t) => t.from === ROOT || t.to === ROOT),
    [NEXT_GEN]: week.filter((t) => t.from === NEXT_GEN || t.to === NEXT_GEN),
  };

  it('reduces the record to totals per token, across the account set, inside the period', async () => {
    const w = periodWindow('week', NOW, SAO_PAULO);
    const { rows, truncated, beforeRecord } = await readPayments([ROOT, NEXT_GEN], sepolia(memoryActivity(byAccount)), w.from / 1000, w.to / 1000);
    expect(truncated).toBe(false);
    // NEXT_GEN's record ends inside the week, but the record began on 1 November: complete.
    expect(beforeRecord).toBe(false);
    expect(rows.map((r) => [r.direction, r.token, r.value])).toEqual(
      expect.arrayContaining([
        ['in', 'USDC', 120_000_000n],
        ['in', 'USDC', 30_500_000n],
        ['out', 'USDC', 20_000_000n],
        ['in', 'pBRL', 5n * 10n ** 18n],
      ]),
    );
    expect(rows).toHaveLength(4);
    expect(JSON.stringify(rows, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).not.toMatch(/0x/);
  });

  it('answers "how much money did we make this week" with my_payments({ period: week, direction: in })', async () => {
    const d = deps({
      payments: async (root, fromS, toS): Promise<PaymentsRead> => {
        const read = await readPayments(await accountSetOf(root, { successorOf: async (a: string) => (a === ROOT ? NEXT_GEN : null) } as never), sepolia(memoryActivity(byAccount)), fromS, toS);
        return { ok: true, ...read, uncovered: [] };
      },
    });
    const r = await callTool(ENV, d, 'my_payments', { period: 'week', direction: 'in' }, agentCall());
    expect(r.status).toBe('ok');
    expect(r.structuredContent).toEqual({
      period: 'week',
      from: '2026-12-14',
      to: '2026-12-20',
      zone: SAO_PAULO,
      received: [
        { token: 'USDC', total: '150.5' },
        { token: 'pBRL', total: '5' },
      ],
      sent: [],
      countIn: 3,
      countOut: null,
    });
    expect(r.content[0]!.text).toContain('Received: 150.5 USDC, 5 pBRL (3 payments)');
    expectClean(r);
    const both = await callTool(ENV, d, 'my_payments', { period: 'week' }, agentCall());
    expect(both.structuredContent).toMatchObject({ sent: [{ token: 'USDC', total: '20' }], countOut: 1, countIn: 3 });
    expectClean(both);
  });

  it('says it keeps no record rather than answering zero, and says when a total may be low', async () => {
    const none = await callTool(ENV, deps({}), 'my_payments', { period: 'today' }, agentCall());
    expect(none.structuredContent).toMatchObject({ received: [], sent: [], countIn: null, countOut: null, note: NO_RECORD_NOTE });
    expect(none.content[0]!.text).toContain(NO_RECORD_NOTE);
    const partial = await callTool(
      ENV,
      deps({ payments: async () => ({ ok: true, rows: [], truncated: true, beforeRecord: false, uncovered: ['Base'] }) }),
      'my_payments',
      { period: 'month', direction: 'in' },
      agentCall(),
    );
    expect(partial.structuredContent).toMatchObject({ countIn: 0, note: expect.stringMatching(/may be low.*Base/) });
    const failed = await callTool(ENV, deps({ payments: async () => ({ ok: false, reason: 'unavailable' }) }), 'my_payments', { period: 'week' }, agentCall());
    expect(failed.error).toBe('unavailable');
  });

  it('pages back to the period’s start and stops at the page cap', async () => {
    const many: StoredTransfer[] = [];
    for (let i = 0; i < 100 * (MAX_PAYMENT_PAGES + 1); i++) many.push(transfer(OTHER, ROOT, 1_000_000n, '2026-12-15T12:00:00Z'));
    const calls: string[] = [];
    const w = periodWindow('week', NOW, SAO_PAULO);
    const out = await readPayments([ROOT], sepolia(memoryActivity({ [ROOT]: many }, calls)), w.from / 1000, w.to / 1000);
    expect(out.truncated).toBe(true);
    expect(out.rows).toHaveLength(100 * MAX_PAYMENT_PAGES);
    // Two tokens; the USDC reads stop at the cap, the pBRL read at its first short page.
    expect(calls.filter((c) => c.includes(USDC.address.toLowerCase()))).toHaveLength(MAX_PAYMENT_PAGES);
  });

  it('drops stored rows below ACTIVITY_INDEX_FROM_BLOCK, as the activity route does', async () => {
    const w = periodWindow('week', NOW, SAO_PAULO);
    const early = transfer(OTHER, ROOT, 9_000_000n, '2026-12-15T10:00:00Z');
    const late = transfer(OTHER, ROOT, 1_000_000n, '2026-12-16T10:00:00Z');
    // The record starts between the two: the earlier row is a leftover the routes never serve.
    const out = await readPayments([ROOT], sepolia(memoryActivity({ [ROOT]: [early, late] }), early.blockNumber + 1), w.from / 1000, w.to / 1000);
    expect(out.rows.map((r) => r.value)).toEqual([1_000_000n]);
    // And the record began after the week did: the totals may be low.
    expect(out.beforeRecord).toBe(true);
  });

  it('says the totals may be low when the period starts before the plane’s record, never presenting them as complete', async () => {
    const w = periodWindow('week', NOW, SAO_PAULO);
    const rows = [transfer(OTHER, ROOT, 10_000_000n, '2026-12-16T10:00:00Z')];
    // Indexing began Tuesday; the week began Monday.
    const tuesday = sepolia(memoryActivity({ [ROOT]: rows }), blockAt('2026-12-15T12:00:00Z'));
    const read = await readPayments([ROOT], tuesday, w.from / 1000, w.to / 1000);
    expect(read).toMatchObject({ truncated: false, beforeRecord: true });
    // The same read with a record from 1 November is complete; so is today's, inside the record.
    expect((await readPayments([ROOT], sepolia(memoryActivity({ [ROOT]: rows })), w.from / 1000, w.to / 1000)).beforeRecord).toBe(false);
    const today = periodWindow('today', NOW, SAO_PAULO);
    expect((await readPayments([ROOT], tuesday, today.from / 1000, today.to / 1000)).beforeRecord).toBe(false);
    // A chain holding no row of the person cannot place its record: say so rather than answer a bare zero.
    expect((await readPayments([ROOT], sepolia(memoryActivity({})), w.from / 1000, w.to / 1000)).beforeRecord).toBe(true);

    const d = deps({ payments: async (_root, fromS, toS) => ({ ok: true, ...(await readPayments([ROOT], tuesday, fromS, toS)), uncovered: [] }) });
    const r = await callTool(ENV, d, 'my_payments', { period: 'week', direction: 'in' }, agentCall());
    expect(r.structuredContent).toMatchObject({ received: [{ token: 'USDC', total: '10' }], countIn: 1, note: BEFORE_RECORD_NOTE });
    expect(r.content[0]!.text).toContain(BEFORE_RECORD_NOTE);
    expectClean(r);
    const both = await callTool(ENV, deps({ payments: async () => ({ ok: true, rows: [], truncated: true, beforeRecord: true, uncovered: [] }) }), 'my_payments', { period: 'month' }, agentCall());
    expect(both.structuredContent).toMatchObject({ note: `${TRUNCATED_NOTE} ${BEFORE_RECORD_NOTE}` });
  });

  it('reads the env’s store only when it is bound and indexing, else no_record', async () => {
    expect(await envPersonSources(ENV).payments(ROOT, 0, 1)).toEqual({ ok: false, reason: 'no_record' });
  });
});

// ── my_jobs ───────────────────────────────────────────────────────────────────────────────────────────────────────

function terms(task: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    cofferdam: 'terms',
    v: 1,
    task,
    scope: 'onsite',
    pay: { amount: '120000000', token: 'USDC' },
    mode: 'instant',
    start: '2026-12-17T09:00:00-03:00',
    end: '2026-12-17T13:00:00-03:00',
    credential: null,
    language: null,
    thread: HASH(77),
    ...over,
  });
}

describe('my_jobs', () => {
  it('reads the hirer’s jobs and the worker’s offers from D1, with no escrow, id, worker or thread', async () => {
    const db = sqliteD1();
    const tag = await hirerTag(PKEY, ROOT);
    const pseudo = await workPseudonym(PKEY, ROOT);
    const job = (id: string, hirer: string, state: string, t: string, extra: { first?: number | null; chosen?: number | null; expires?: number } = {}) =>
      db.sqlite
        .prepare(
          `INSERT INTO job_requests (job_id, chain_id, escrow, hirer_tag, terms, terms_hash, mode, state, created_at, first_accept_at, expires_at, chosen_at)
           VALUES (?, 84532, ?, ?, ?, ?, 'instant', ?, ?, ?, ?, ?)`,
        )
        .run(`84532:${id}`, id, hirer, t, HASH(5), state, NOW - 60_000, extra.first ?? null, extra.expires ?? NOW + 600_000, extra.chosen ?? null);
    const offer = (jobId: string, offerId: string, pseudonym: string, state: string, account: string | null = null) =>
      db.sqlite
        .prepare(`INSERT INTO job_offers (job_id, listing_id, offer_id, pseudonym, rank, distance, state, offered_at, accept_account, accept_inbox) VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?, ?)`)
        .run(`84532:${jobId}`, `L${offerId}`, offerId, pseudonym, state, NOW - 50_000, account, account ? 'f'.repeat(64) : null);

    job(OTHER, tag, 'open', terms('Fix a leaking kitchen sink'));
    offer(OTHER, 'O1', 'someone-else', 'accepted', OTHER2);
    job(OTHER2, tag, 'chosen', terms('Paint a bedroom', { pay: { amount: '80000000', token: 'USDC' } }), { first: NOW - 200_000, chosen: NOW - 100_000 });
    job(NEXT_GEN, 'Hsomeone', 'open', terms(`Deliver to ${OTHER}`));
    offer(NEXT_GEN, 'O2', pseudo, 'offered');
    // Another hirer's job is never read as this person's.
    job('0x1111111111111111111111111111111111111111', 'Hsomeone', 'open', terms('Not mine'));

    const env = { ENVIRONMENT: 'development', WORK_DB: db.d1, WORK_PSEUDONYM_KEY: PKEY } as unknown as Env;
    const d = deps({ jobs: (root, now) => envPersonSources(env).jobs(root, now) });
    const r = await callTool(env, d, 'my_jobs', {}, agentCall());
    expect(r.status).toBe('ok');
    const jobs = (r.structuredContent as { jobs: Record<string, unknown>[] }).jobs;
    expect(jobs).toEqual([
      // A title that carried an address is replaced, never shown.
      { role: 'worker', state: 'offer_to_answer', title: 'A job', pay: { amount: '120', token: 'USDC' }, start: '2026-12-17 09:00', end: '2026-12-17 13:00', scope: 'onsite', dueBy: '2026-12-16 15:10', accepts: null },
      expect.objectContaining({ role: 'hirer', state: 'award_due', title: 'Paint a bedroom', pay: { amount: '80', token: 'USDC' }, dueBy: expect.any(String) }),
      expect.objectContaining({ role: 'hirer', state: 'open', title: 'Fix a leaking kitchen sink', accepts: 1 }),
    ]);
    expect(jobs.map((j) => j.title)).not.toContain('Not mine');
    expectClean(r);
    expect(r.content[0]!.text).toContain('As hirer: Paint a bedroom (award due, 80 USDC');
  });

  it('reads an expired open job as unfilled, leaves out a stale offer and a lapsed choice', async () => {
    const d = deps({
      jobs: async () => ({
        ok: true,
        hirer: [
          { state: 'open', terms: terms('Old job'), createdAt: NOW - 3_600_000, expiresAt: NOW - 1, firstAcceptAt: null, chosenAt: null, endedAt: null, accepts: 0 },
          { state: 'chosen', terms: terms('Lapsed'), createdAt: NOW - 2 * CHOSEN_TTL_MS, expiresAt: 0, firstAcceptAt: 0, chosenAt: NOW - CHOSEN_TTL_MS - 1, endedAt: null, accepts: 0 },
          { state: 'awarded', terms: 'not json', createdAt: NOW, expiresAt: 0, firstAcceptAt: null, chosenAt: null, endedAt: NOW, accepts: 0 },
        ],
        worker: [{ state: 'offered', terms: terms('Stale'), expiresAt: NOW - 1, firstAcceptAt: null, chosenAt: null }],
      }),
    });
    const r = await callTool(ENV, d, 'my_jobs', {}, agentCall());
    expect((r.structuredContent as { jobs: { title: string; state: string }[] }).jobs.map((j) => [j.title, j.state])).toEqual([
      ['Old job', 'unfilled'],
      ['A job', 'awarded'],
    ]);
  });

  it('answers an open job whose accept window closed as the routes’ settle would: award due, unfilled or left out', async () => {
    const open = (title: string, firstAcceptAt: number, accepts: number): HirerJobRow => ({
      state: 'open',
      terms: terms(title),
      createdAt: firstAcceptAt - 60_000,
      expiresAt: firstAcceptAt + 600_000,
      firstAcceptAt,
      chosenAt: null,
      endedAt: null,
      accepts,
    });
    const d = deps({
      jobs: async () => ({
        ok: true,
        hirer: [
          open('Still choosing', NOW - 30_000, 2),
          open('Window closed', NOW - ACCEPT_WINDOW_MS - 60_000, 2),
          open('Every accept withdrawn', NOW - ACCEPT_WINDOW_MS - 60_000, 0),
          open('Choice lapsed', NOW - ACCEPT_WINDOW_MS - CHOSEN_TTL_MS - 1, 1),
        ],
        worker: [],
      }),
    });
    const r = await callTool(ENV, d, 'my_jobs', {}, agentCall());
    const jobs = (r.structuredContent as { jobs: { title: string; state: string; dueBy: string | null; accepts: number | null }[] }).jobs;
    expect(jobs.map((j) => [j.title, j.state])).toEqual([
      ['Still choosing', 'choosing'],
      ['Window closed', 'award_due'],
      ['Every accept withdrawn', 'unfilled'],
    ]);
    // Choosing is due when the window closes (60 s from now); the award by the window's end plus a day.
    expect(jobs[0]).toMatchObject({ dueBy: '2026-12-16 15:01', accepts: 2 });
    expect(jobs[1]).toMatchObject({ dueBy: '2026-12-17 14:59', accepts: null });
  });

  it('keeps an awarded job while its work is upcoming or just ended, and leaves out old finished ones', async () => {
    const awarded = (title: string, endedAt: number, over: Record<string, unknown> = {}): HirerJobRow => ({
      state: 'awarded',
      terms: terms(title, over),
      createdAt: endedAt - 3_600_000,
      expiresAt: endedAt,
      firstAcceptAt: endedAt - 1_800_000,
      chosenAt: endedAt - 900_000,
      endedAt,
      accepts: 1,
    });
    const d = deps({
      jobs: async () => ({
        ok: true,
        hirer: [
          // Ends tomorrow (the terms' default), awarded six days ago.
          awarded('Upcoming', NOW - 6 * 86_400_000),
          awarded('Ended yesterday', NOW - 5 * 86_400_000, { start: '2026-12-15T09:00:00-03:00', end: '2026-12-15T13:00:00-03:00' }),
          awarded('Ended last week', NOW - 6 * 86_400_000, { start: '2026-12-08T09:00:00-03:00', end: '2026-12-08T13:00:00-03:00' }),
          awarded('No end, awarded today', NOW - 3_600_000, { start: null, end: null }),
          awarded('No end, awarded long ago', NOW - AWARDED_RECENT_MS - 1, { start: null, end: null }),
        ],
        worker: [],
      }),
    });
    const r = await callTool(ENV, d, 'my_jobs', {}, agentCall());
    expect((r.structuredContent as { jobs: { title: string }[] }).jobs.map((j) => j.title)).toEqual(['Upcoming', 'Ended yesterday', 'No end, awarded today']);
  });

  it('reads live jobs before awarded ones from D1, and no award past the retention', async () => {
    const db = sqliteD1();
    const tag = await hirerTag(PKEY, ROOT);
    const insert = (id: number, state: string, title: string, createdAt: number, endedAt: number | null) =>
      db.sqlite
        .prepare(
          `INSERT INTO job_requests (job_id, chain_id, escrow, hirer_tag, terms, terms_hash, mode, state, created_at, first_accept_at, expires_at, chosen_at, ended_at)
           VALUES (?, 84532, ?, ?, ?, ?, 'instant', ?, ?, NULL, ?, NULL, ?)`,
        )
        .run(`84532:${HASH(id)}`, HASH(id), tag, terms(title, { start: null, end: null }), HASH(5), state, createdAt, createdAt + 600_000, endedAt);
    // More fresh awards than one read returns, all newer than the open job, and one past the retention.
    for (let i = 0; i < 25; i++) insert(100 + i, 'awarded', `Award ${i}`, NOW - 60_000, NOW - 30_000 + i);
    insert(200, 'awarded', 'Too old', NOW - JOB_RETENTION_MS - 120_000, NOW - JOB_RETENTION_MS - 60_000);
    insert(300, 'open', 'Open job', NOW - 3_600_000, null);
    const env = { ENVIRONMENT: 'development', WORK_DB: db.d1, WORK_PSEUDONYM_KEY: PKEY } as unknown as Env;
    const read = await envPersonSources(env).jobs(ROOT, NOW);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.hirer).toHaveLength(20);
    expect(read.hirer[0]).toMatchObject({ state: 'open', endedAt: null });
    expect(read.hirer[1]).toMatchObject({ state: 'awarded', endedAt: NOW - 30_000 + 24 });
    expect(read.hirer.map((h) => readTerms(h.terms, 'UTC').title)).not.toContain('Too old');
  });

  it('reads only the task, pay, times and scope of the terms', () => {
    const t = readTerms(terms('Clean the office', { start: null, end: null, pay: { amount: '1', token: 'DOGE' } }), 'UTC');
    expect(t).toEqual({ title: 'Clean the office', pay: null, start: null, end: null, scope: 'onsite' });
    expect(readTerms(terms('Rua Augusta, 1500 apto 12'), 'UTC').title).toBe('A job');
  });

  it('says jobs are not open when the store or key is missing', async () => {
    const r = await callTool(ENV, deps({ jobs: (root, now) => envPersonSources(ENV).jobs(root, now) }), 'my_jobs', {}, agentCall());
    expect(r.error).toBe('not_built');
  });
});

// ── my_schedule ───────────────────────────────────────────────────────────────────────────────────────────────────

function assignment(over: Partial<AssignmentView> & Pick<AssignmentView, 'blocks'>): AssignmentView {
  return {
    id: 'asg_AAAAAAAAAAAAAAAAAAAAAA',
    issuer: 'hirer',
    state: 'accepted',
    place: 'onsite',
    mode: 'contractor',
    timing: 'exact',
    zone: 'Europe/Lisbon',
    pattern: 'block',
    head: HASH(9),
    detail: 'c2VjcmV0IGRldGFpbA==',
    detailHash: HASH(10),
    pending: [],
    ...over,
  };
}

const block = (startIso: string, endIso: string) => ({
  key: '2026-12-17T12:00',
  start: Date.parse(startIso),
  end: Date.parse(endIso),
  localStart: '2026-12-17T12:00',
  localEnd: '2026-12-17T16:00',
  day: '2026-12-17',
});

describe('my_schedule', () => {
  const assignments = [
    assignment({ blocks: [block('2026-12-17T12:00:00Z', '2026-12-17T16:00:00Z')], pending: [{ seq: 1, kind: 'moveStart', side: 'issuer', at: NOW, effect: { kind: 'moveStart', target: 'x', to: 'y' } }] }),
    assignment({ id: 'asg_BBBBBBBBBBBBBBBBBBBBBB', issuer: 'self', busy: true, place: 'remote', blocks: [block('2026-12-16T20:00:00Z', '2026-12-17T04:00:00Z')] }),
    assignment({ id: 'asg_CCCCCCCCCCCCCCCCCCCCCC', blocks: [block('2026-12-24T12:00:00Z', '2026-12-24T16:00:00Z')] }),
  ];

  it('answers blocks in the person’s zone with plain labels, never an id, a hash or the sealed detail', async () => {
    const windows: { from: number; to: number }[] = [];
    const d = deps({ schedule: async (_root, w) => (windows.push(w), { ok: true, assignments }) });
    const r = await callTool(ENV, d, 'my_schedule', { range: 'tomorrow' }, agentCall());
    expect(windows[0]).toEqual({ from: Date.UTC(2026, 11, 17, 3), to: Date.UTC(2026, 11, 18, 3) });
    expect(r.structuredContent).toEqual({
      range: 'tomorrow',
      zone: SAO_PAULO,
      from: '2026-12-17',
      to: '2026-12-17',
      count: 2,
      truncated: false,
      blocks: [
        { day: '2026-12-16', weekday: 'Wednesday', start: '17:00', end: '01:00', endDay: '2026-12-17', label: 'Busy, remote', state: 'accepted', place: 'remote', changePending: false, off: null },
        { day: '2026-12-17', weekday: 'Thursday', start: '09:00', end: '13:00', endDay: null, label: 'Job, on site', state: 'accepted', place: 'onsite', changePending: true, off: null },
      ],
    });
    expectClean(r);
    expect(JSON.stringify(r)).not.toContain('c2VjcmV0');
  });

  it('answers the next blocks coming up for range next', async () => {
    const at = Date.UTC(2026, 11, 17, 13);
    const d = deps({ schedule: async () => ({ ok: true, assignments }) }, at);
    const r = await callTool(ENV, d, 'my_schedule', { range: 'next' }, agentCall(owner(), at));
    expect((r.structuredContent as { blocks: { day: string }[] }).blocks.map((b) => b.day)).toEqual(['2026-12-17', '2026-12-24']);
  });

  it('says the schedule is not open without the keys or binding', async () => {
    const env = { ENVIRONMENT: 'development', ASSIGNMENT_KEY: AKEY } as unknown as Env;
    const r = await callTool(env, deps({ schedule: (root, w, now) => envPersonSources(env).schedule(root, w, now) }), 'my_schedule', { range: 'today' }, agentCall());
    expect(r.error).toBe('not_built');
  });
});
