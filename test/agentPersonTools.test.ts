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
import { agentGrant, agentSystem, WEEK_MONEY_RULE, weeksLine } from '../src/services/agents/run.js';
import { agentTemplate } from '../src/services/agents/templates.js';
import { ACTIVITY_TOKENS } from '../src/services/activity.js';
import type { ActivityStore, StoredTransfer } from '../src/services/activityStore.js';
import { MAX_LOG_CALLS, type LogReader } from '../src/services/activityScan.js';
import type { AssignmentView } from '../src/services/schedule/store.js';
import { ACCEPT_WINDOW_MS, CHOSEN_TTL_MS, hirerTag, JOB_RETENTION_MS } from '../src/services/work/jobRequests.js';
import { workPseudonym } from '../src/services/work/pseudonym.js';
import { findIdentifier } from '../src/tools/identifiers.js';
import { AWARDED_RECENT_MS, jobWhen, readTerms } from '../src/tools/myJobs.js';
import { BEFORE_RECORD_NOTE, NO_RECORD_NOTE, TRUNCATED_NOTE } from '../src/tools/myPayments.js';
import {
  accountSetOf,
  envPersonSources,
  formatUnits,
  MAX_PAYMENT_PAGES,
  periodWindow,
  rangeWindow,
  readPayments,
  runScanBudget,
  ScanBudget,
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
      items: [
        { direction: 'in', amount: '5', token: 'pBRL', at: '2026-12-16 10:00' },
        { direction: 'in', amount: '30.5', token: 'USDC', at: '2026-12-16 09:00' },
        { direction: 'in', amount: '120', token: 'USDC', at: '2026-12-15 09:00' },
      ],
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

  it('scans the chain when the store is off, as the Activity route does, and never answers a false zero', async () => {
    const logs = [
      transfer(OTHER, ROOT, 40_000_000n, '2026-12-16T12:00:00Z'),
      transfer(ROOT, OTHER, 15_000_000n, '2026-12-16T13:00:00Z'),
      transfer(OTHER2, ROOT, 2n * 10n ** 18n, '2026-12-16T15:00:00Z', PBRL),
      // Yesterday: outside today.
      transfer(OTHER, ROOT, 7_000_000n, '2026-12-15T12:00:00Z'),
    ];
    const today = periodWindow('today', NOW, SAO_PAULO);
    // No ACTIVITY_DO: the store is off. A log range of 5,000 blocks lets the budget cover the day.
    const env = { ENVIRONMENT: 'development', ACTIVITY_LOG_RANGE: '5000' } as unknown as Env;
    const calls = { n: 0 };
    const src = envPersonSources(env, { logReader: (_chain, token) => chainReader(logs, calls, NOW)(token) });
    const d = deps({ payments: (root, fromS, toS) => src.payments(root, fromS, toS) });
    const r = await callTool(ENV, d, 'my_payments', { period: 'today' }, agentCall());
    expect(r.structuredContent).toMatchObject({
      received: [
        { token: 'USDC', total: '40' },
        { token: 'pBRL', total: '2' },
      ],
      sent: [{ token: 'USDC', total: '15' }],
      countIn: 2,
      countOut: 1,
    });
    expect(r.structuredContent).not.toHaveProperty('note');
    expect(calls.n).toBeLessThanOrEqual(MAX_LOG_CALLS);
    expectClean(r);
    // At the public node's 200 blocks a chunk, a day is past the budget: the totals say they may be low.
    const short = envPersonSources({ ENVIRONMENT: 'development' } as unknown as Env, { logReader: (_chain, token) => chainReader(logs, { n: 0 }, NOW)(token) });
    const read = await short.payments(ROOT, today.from / 1000, today.to / 1000);
    expect(read).toMatchObject({ ok: true, truncated: true });
    const s2 = await callTool(ENV, deps({ payments: async () => read }), 'my_payments', { period: 'today' }, agentCall());
    expect(s2.structuredContent).toMatchObject({ note: TRUNCATED_NOTE });
  });
});

// ── my_payments: the scan behind the record ──────────────────────────────────────────────────────────────────────

/** A transfer in the block its time places it in (`transfer` adds a running count, which drifts over the file). */
const placed = (t: StoredTransfer): StoredTransfer => ({ ...t, blockNumber: blockAt(new Date(t.timestamp * 1000).toISOString()) });

/** Base's 2 s blocks from BLOCK_0 at T_0, as `blockAt` places them. */
const timeOf = (block: number) => T_0 + (block - BLOCK_0) * 2;

/** A fake chain over `logs` for one token: the head at `now`, each call counted. */
function chainReader(logs: StoredTransfer[], calls: { n: number }, now: number) {
  return (token: { address: string }): LogReader => ({
    head: async () => (calls.n++, BLOCK_0 + Math.floor((now / 1000 - T_0) / 2)),
    transfers: async (from, to) => {
      calls.n++;
      return logs
        .filter((l) => l.token === token.address.toLowerCase() && l.blockNumber >= from && l.blockNumber <= to)
        .map((l) => ({ hash: l.hash, logIndex: l.logIndex, blockNumber: l.blockNumber, timestamp: l.timestamp, from: l.from, to: l.to, value: BigInt(l.value) }));
    },
    blockTimestamp: async (block) => (calls.n++, timeOf(block)),
  });
}

describe('my_payments on a Monday, and the blocks before the record', () => {
  // Monday 2026-12-14 20:11 in São Paulo, when Coffy's routine reported nothing for the week.
  const MONDAY = Date.UTC(2026, 11, 14, 23, 11);
  // The founder's escrow payment, made on Sunday 2026-12-13 at noon in São Paulo.
  const sunday = transfer(OTHER, ROOT, 250_000_000n, '2026-12-13T15:00:00Z');

  it('counts a Sunday escrow payment under last_week on a Monday, while this week so far is still empty', async () => {
    const d = deps(
      { payments: async (_root, fromS, toS) => ({ ok: true, ...(await readPayments([ROOT], sepolia(memoryActivity({ [ROOT]: [sunday] })), fromS, toS)), uncovered: [] }) },
      MONDAY,
    );
    const week = await callTool(ENV, d, 'my_payments', { period: 'week', direction: 'in' }, agentCall(owner(), MONDAY));
    expect(week.structuredContent).toMatchObject({ from: '2026-12-14', to: '2026-12-20', received: [], countIn: 0 });
    expect(week.structuredContent).not.toHaveProperty('note');
    const last = await callTool(ENV, d, 'my_payments', { period: 'last_week', direction: 'in' }, agentCall(owner(), MONDAY));
    expect(last.structuredContent).toMatchObject({ from: '2026-12-07', to: '2026-12-13', received: [{ token: 'USDC', total: '250' }], countIn: 1 });
    expectClean(last);
    expect(last.content.map((c) => c.text).join('\n')).not.toContain(SAO_PAULO);
    expect(last.content.map((c) => c.text).join('\n')).toContain('Sao Paulo time');
  });

  it('tells the agent, on that Monday, to read this week and last week together and name both', () => {
    const offered = [{ name: 'my_payments', title: 'Your payments' }];
    const system = agentSystem({ zone: SAO_PAULO, locale: 'pt-BR' }, MONDAY, offered);
    expect(system).toContain('This week so far: Mon, Dec 14 to today (Mon, Dec 14). Last week: Mon, Dec 7 to Sun, Dec 13.');
    expect(system).toContain(WEEK_MONEY_RULE);
    expect(weeksLine('UTC', Date.UTC(2026, 11, 20, 12))).toBe('This week so far: Mon, Dec 14 to today (Sun, Dec 20). Last week: Mon, Dec 7 to Sun, Dec 13.');
    // A run that cannot read payments gets the days but not the rule.
    expect(agentSystem({ zone: SAO_PAULO }, MONDAY, [])).not.toContain(WEEK_MONEY_RULE);
    for (const lang of ['en', 'pt', 'es'] as const) {
      for (const id of ['coffy', 'morning_brief', 'payday_check', 'hirers_desk'] as const) {
        expect(agentTemplate(id, lang).instruction).toMatch(/last week|semana passada|semana pasada/);
      }
    }
  });

  it('fills the blocks before the record from the chain, once each, and calls the total complete', async () => {
    // Today in São Paulo began at 03:00 UTC; the record began at 04:00 UTC.
    const today = periodWindow('today', MONDAY, SAO_PAULO);
    const indexFrom = blockAt('2026-12-14T04:00:00Z');
    const early = placed(transfer(OTHER, ROOT, 30_000_000n, '2026-12-14T03:20:00Z'));
    const earlyOut = placed(transfer(ROOT, OTHER2, 4_000_000n, '2026-12-14T03:25:00Z'));
    const ownMove = placed(transfer(ROOT, NEXT_GEN, 99_000_000n, '2026-12-14T03:30:00Z'));
    const late = placed(transfer(OTHER, ROOT, 10_000_000n, '2026-12-14T12:00:00Z'));
    expect(early.blockNumber).toBeLessThan(indexFrom);
    expect(ownMove.blockNumber).toBeLessThan(indexFrom);
    const stored = { [ROOT]: [late], [NEXT_GEN]: [] };
    const calls = { n: 0 };
    const chains = [{ chainId: 84532, store: memoryActivity(stored), indexFromBlock: indexFrom, logReader: chainReader([early, earlyOut, ownMove, late], calls, MONDAY) }];
    const read = await readPayments([ROOT, NEXT_GEN], chains, today.from / 1000, today.to / 1000);
    expect(read).toMatchObject({ truncated: false, beforeRecord: false });
    expect(read.rows.map((r) => [r.direction, r.value]).sort()).toEqual([
      ['in', 10_000_000n],
      ['in', 30_000_000n],
      ['out', 4_000_000n],
    ]);
    expect(calls.n).toBeLessThanOrEqual(MAX_LOG_CALLS);
    const d = deps({ payments: async () => ({ ok: true, ...read, uncovered: [] }) }, MONDAY);
    const r = await callTool(ENV, d, 'my_payments', { period: 'today' }, agentCall(owner(), MONDAY));
    expect(r.structuredContent).toMatchObject({ received: [{ token: 'USDC', total: '40' }], sent: [{ token: 'USDC', total: '4' }], countIn: 2, countOut: 1 });
    expect(r.structuredContent).not.toHaveProperty('note');
    expectClean(r);
  });

  it('places the record exactly with the reader: a record that began before the period needs no scan', async () => {
    const w = periodWindow('week', NOW, SAO_PAULO);
    const calls = { n: 0 };
    // The person's only row is this week, so the store read ends early; the record began on 1 November.
    const rows = [transfer(OTHER, ROOT, 10_000_000n, '2026-12-16T10:00:00Z')];
    const chains = [{ chainId: 84532, store: memoryActivity({ [ROOT]: rows }), indexFromBlock: BLOCK_0, logReader: chainReader(rows, calls, NOW) }];
    const read = await readPayments([ROOT], chains, w.from / 1000, w.to / 1000);
    expect(read).toMatchObject({ truncated: false, beforeRecord: false });
    // One probe of the record's first block, no log call.
    expect(calls.n).toBe(1);
  });

  it('says the total may be short when the scan runs out of its call budget, never a complete or a zero total', async () => {
    const w = periodWindow('week', NOW, SAO_PAULO);
    // The record began on Tuesday; Monday and most of Tuesday's night are far past one request's budget.
    const indexFrom = blockAt('2026-12-15T12:00:00Z');
    const justBefore = placed(transfer(OTHER, ROOT, 3_000_000n, '2026-12-15T11:40:00Z'));
    const monday = placed(transfer(OTHER, ROOT, 50_000_000n, '2026-12-14T12:00:00Z'));
    const inRecord = placed(transfer(OTHER, ROOT, 10_000_000n, '2026-12-16T10:00:00Z'));
    const calls = { n: 0 };
    const chains = [{ chainId: 84532, store: memoryActivity({ [ROOT]: [inRecord] }), indexFromBlock: indexFrom, logReader: chainReader([monday, justBefore, inRecord], calls, NOW) }];
    const read = await readPayments([ROOT], chains, w.from / 1000, w.to / 1000);
    expect(read.beforeRecord).toBe(true);
    // The scan read back from the record's start as far as its budget went: the hour before it, not Monday.
    expect(read.rows.map((r) => r.value).sort()).toEqual([10_000_000n, 3_000_000n]);
    expect(calls.n).toBe(MAX_LOG_CALLS);
    const d = deps({ payments: async () => ({ ok: true, ...read, uncovered: [] }) });
    const r = await callTool(ENV, d, 'my_payments', { period: 'week', direction: 'in' }, agentCall());
    expect(r.structuredContent).toMatchObject({ received: [{ token: 'USDC', total: '13' }], countIn: 2, note: BEFORE_RECORD_NOTE });
    expect(r.content[0]!.text).toContain(BEFORE_RECORD_NOTE);
    expectClean(r);
    // A chain that refuses every call reads as short too, never as an empty week.
    const refusing: LogReader = { head: async () => Promise.reject(new Error('down')), transfers: async () => Promise.reject(new Error('down')), blockTimestamp: async () => Promise.reject(new Error('down')) };
    const down = await readPayments([ROOT], [{ chainId: 84532, store: memoryActivity({}), indexFromBlock: indexFrom, logReader: () => refusing }], w.from / 1000, w.to / 1000);
    expect(down).toMatchObject({ rows: [], beforeRecord: true });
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
    expect(r.content[0]!.text).toContain('Times in Sao Paulo time.');
    expect(r.content[0]!.text).not.toContain(SAO_PAULO);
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

  it('gives an awarded job its booked end, from the terms’ end or their length, in the value and the text', async () => {
    // The kitchen job of 2026-12-15's run: booked Mon Dec 14, 09:00-11:00, once read as "no end time, so ongoing".
    const kitchen = (over: Record<string, unknown>): HirerJobRow => ({
      state: 'awarded',
      terms: terms('Clean a restaurant kitchen', { start: '2026-12-14T09:00:00-03:00', ...over }),
      createdAt: NOW - 3 * 86_400_000,
      expiresAt: NOW - 3 * 86_400_000,
      firstAcceptAt: NOW - 3 * 86_400_000,
      chosenAt: NOW - 3 * 86_400_000,
      endedAt: NOW - 3 * 86_400_000,
      accepts: 1,
    });
    const d = deps({
      jobs: async () => ({
        ok: true,
        hirer: [kitchen({ end: '2026-12-14T11:00:00-03:00' }), kitchen({ end: undefined, hours: 2 }), kitchen({ end: null, length: 'PT2H' })],
        worker: [],
      }),
    });
    const r = await callTool(ENV, d, 'my_jobs', {}, agentCall());
    expect(r.status).toBe('ok');
    const jobs = (r.structuredContent as { jobs: { state: string; start: string | null; end: string | null }[] }).jobs;
    expect(jobs).toHaveLength(3);
    for (const j of jobs) expect(j).toMatchObject({ state: 'awarded', start: '2026-12-14 09:00', end: '2026-12-14 11:00' });
    const text = r.content[0]!.text;
    expect(text.split('\n').filter((l) => l.includes('Clean a restaurant kitchen (awarded, 120 USDC, Mon Dec 14, 09:00-11:00)'))).toHaveLength(3);
    expect(text).not.toMatch(/no end|ongoing/);
  });

  it('reads a job in BRS at the 18 decimals of Base Sepolia’s token', () => {
    const terms = JSON.stringify({ task: 'Fix a sink', scope: 'onsite', pay: { amount: (400n * 10n ** 18n).toString(), token: 'BRS' }, start: null });
    expect(readTerms(terms, 'UTC').pay).toEqual({ amount: '400', token: 'BRS' });
  });

  it('writes a job’s window in words, across midnight, and says when the terms set no end', () => {
    const t = (over: Record<string, unknown>) => terms('A shift', over);
    expect(jobWhen(t({ start: '2026-12-14T09:00:00-03:00', end: '2026-12-14T11:00:00-03:00' }), SAO_PAULO)).toBe('Mon Dec 14, 09:00-11:00');
    expect(jobWhen(t({ start: '2026-12-14T22:00:00-03:00', end: '2026-12-15T02:00:00-03:00' }), SAO_PAULO)).toBe('Mon Dec 14, 22:00-Tue Dec 15, 02:00');
    expect(jobWhen(t({ start: '2026-12-14T09:00:00-03:00', end: null }), SAO_PAULO)).toBe('Mon Dec 14, from 09:00 (the terms set no end time)');
    expect(jobWhen(t({ start: '2026-12-14T09:00:00-03:00', end: null, length: 'PT1H30M' }), SAO_PAULO)).toBe('Mon Dec 14, 09:00-10:30');
    expect(jobWhen(t({ start: null, end: null }), SAO_PAULO)).toBeNull();
    // An end before the start, more than a day after it, or a length past a day is not read.
    expect(readTerms(t({ start: '2026-12-14T09:00:00-03:00', end: '2026-12-14T08:00:00-03:00' }), 'UTC').end).toBeNull();
    expect(readTerms(t({ start: '2026-12-14T09:00:00-03:00', end: '2026-12-16T09:00:00-03:00' }), 'UTC').end).toBeNull();
    expect(readTerms(t({ start: '2026-12-14T09:00:00-03:00', end: null, hours: 30 }), 'UTC').end).toBeNull();
    expect(readTerms(t({ start: null, end: '2026-12-14T11:00:00-03:00' }), 'UTC').end).toBeNull();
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
    // The text the model reads names the zone in plain words, never the id (the value keeps it for the card).
    const text = r.content.map((c) => c.text).join('\n');
    expect(text).toContain('(Sao Paulo time)');
    expect(text).not.toContain(SAO_PAULO);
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

describe('one chain-scan budget per run', () => {
  it('shares MAX_LOG_CALLS across every payments read of one run, and gives a new run a fresh budget', () => {
    const runA = {};
    const runB = {};
    expect(runScanBudget(runA)).toBe(runScanBudget(runA));
    expect(runScanBudget(runA)).not.toBe(runScanBudget(runB));
    expect(runScanBudget(runB).left).toBe(MAX_LOG_CALLS);
  });

  it('spends one shared budget across two parallel reads', async () => {
    let calls = 0;
    const budget = new ScanBudget(5);
    const memo = new Map<string, Promise<number>>();
    const one = (k: string) => budget.call(memo, k, async () => ++calls).catch(() => null);
    await Promise.all(Array.from({ length: 8 }, (_, i) => one(`k${i}`)));
    expect(calls).toBe(5);
    expect(budget.exhausted).toBe(true);
  });
});

describe('my_payments with one-time addresses and atomic bundle collapsing', () => {
  it('collapses same-tx multi-op transfers (50 + 25) into one payment of 75 and includes extraAccounts', async () => {
    const OT_A = '0x41f20b0d39900c5000000000000909bb3d82a0e6';
    const OT_B = '0x48e8398ccc62dbd00000000000c422ca13f04205';
    const bundleHash = '0xc83629326648b884f2c1a3a8be21eb89a56a53a688953273e474218ced3bdd3e';
    const at = Date.UTC(2026, 11, 17, 15, 0);
    const inA = transfer(OTHER, OT_A, 50_000_000n, '2026-12-17T13:00:00Z');
    const inB = transfer(OTHER, OT_B, 50_000_000n, '2026-12-17T13:05:00Z');
    const outA = { ...transfer(OT_A, OTHER2, 50_000_000n, '2026-12-17T14:00:00Z'), hash: bundleHash, logIndex: 1 };
    const outB = { ...transfer(OT_B, OTHER2, 25_000_000n, '2026-12-17T14:00:00Z'), hash: bundleHash, logIndex: 2 };
    const store = memoryActivity({ [ROOT]: [], [OT_A]: [outA, inA], [OT_B]: [outB, inB] });
    const d = deps(
      {
        payments: async (root, fromS, toS, extraAccounts) => ({
          ok: true,
          ...(await readPayments([root, ...(extraAccounts ?? [])], sepolia(store), fromS, toS)),
          uncovered: [],
        }),
      },
      at,
    );
    const r = await callTool(ENV, d, 'my_payments', { period: 'today', direction: 'both' }, agentCall({ ...owner(), extraAccounts: [OT_A, OT_B] }, at));
    expect(r.structuredContent).toMatchObject({
      received: [{ token: 'USDC', total: '100' }],
      sent: [{ token: 'USDC', total: '75' }],
      countIn: 2,
      countOut: 1,
      items: [
        { direction: 'out', amount: '75', token: 'USDC' },
        { direction: 'in', amount: '50', token: 'USDC' },
        { direction: 'in', amount: '50', token: 'USDC' },
      ],
    });
    expect(r.content.map((c) => c.text).join('\n')).toContain('Sent 75 USDC');
    expectClean(r);
  });
});
