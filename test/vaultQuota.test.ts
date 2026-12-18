// Copyright (c) 2026 Cofferdam Inc
// SPDX-License-Identifier: Apache-2.0

/**
 * What an account stores in the Vault mirror (workspace decision 0112): the
 * ledger on node:sqlite over the in-memory store. The property every test
 * serves: the ledger never counts less than the store holds, so the store never
 * holds more than the limit.
 */

import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  PUT_STALE_MS,
  RECHECK_MS,
  VAULT_FREE_BYTES,
  VAULT_LISTS_PER_DAY,
  VAULT_MIN_CHARGE_BYTES,
  VAULT_PUT_DEADLINE_MS,
  VAULT_SNAPSHOT_KEY,
  VAULT_UPLOADS_PER_DAY,
  VaultLedger,
  vaultLimitsFor,
  type Reserved,
  type VaultLimits,
} from '../src/services/vault/quota.js';

import { listingOf, sqliteStorage } from './memoryVaultQuota.js';
import { MemoryVaultStore } from './memoryVaultStore.js';

const P = '0xabababababababababababababababababababab';
const U = VAULT_MIN_CHARGE_BYTES; // the unit of charge
const NOW = Date.UTC(2026, 11, 1, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LIMITS: VaultLimits = { bytes: 10 * U, uploadsPerDay: 1_000, listsPerDay: 2 };
const key = (n: number | string) => `documents/d${n}.bin`;

let store: MemoryVaultStore;
let ledger: VaultLedger;
beforeEach(() => {
  store = new MemoryVaultStore();
  ledger = new VaultLedger(sqliteStorage(), listingOf(store));
});

const land = (k: string, units: number) => store.put(`${P}/${k}`, new Uint8Array(units * U));
const reserve = (k: string, units: number, now = NOW, limits = LIMITS) => ledger.reserve(P, k, units * U, limits, now);
function taken(r: Reserved): number {
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.id;
}
async function put(k: string, units: number, now = NOW) {
  const id = taken(await reserve(k, units, now));
  await land(k, units);
  ledger.commit(id, k, units * U);
}
async function del(k: string, now = NOW) {
  const id = ledger.beginDelete(k, now);
  await store.delete([`${P}/${k}`]);
  ledger.finishDelete(id, k);
}
async function wipe(now = NOW, whole = true) {
  const id = ledger.beginWipe(now);
  if (whole) await store.delete([...store.objects.keys()].filter((k) => k.startsWith(P)));
  ledger.finishWipe(id, whole);
}
const held = () => [...store.objects].filter(([k]) => !k.endsWith(VAULT_SNAPSHOT_KEY)).reduce((n, [, o]) => n + o.bytes.byteLength, 0);

describe('the figures', () => {
  it('are 1 GiB and 2,000 puts a day for every account until plans are built', () => {
    expect(VAULT_FREE_BYTES).toBe(1_073_741_824);
    expect(VAULT_UPLOADS_PER_DAY).toBe(2_000);
    expect(vaultLimitsFor(P)).toEqual({ bytes: VAULT_FREE_BYTES, uploadsPerDay: VAULT_UPLOADS_PER_DAY, listsPerDay: VAULT_LISTS_PER_DAY });
    expect(VAULT_LISTS_PER_DAY).toBe(2_000);
  });

  it('are bound: the object, its SQLite storage export and its worker export', () => {
    const config = readFileSync(new URL('../cloudflare.config.ts', import.meta.url), 'utf8');
    expect(config).toContain('VAULT_QUOTA_DO: bindings.durableObject({ worker: "cofferdam-api", exportName: "VaultQuotaDO" })');
    expect(config).toContain('VaultQuotaDO: exports.durableObject({ storage: "sqlite" })');
    expect(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')).toContain('export { VaultQuotaDO }');
  });
});

describe('the total', () => {
  it('takes the last byte and refuses one more, saying what is used', async () => {
    await put(key(1), 10);
    expect(await reserve(key(2), 1)).toEqual({ ok: false, reason: 'full', usedBytes: 10 * U, limitBytes: 10 * U });
    expect(await ledger.reserve(P, key(2), 1, LIMITS, NOW)).toMatchObject({ ok: false, reason: 'full' });
  });

  it('gives concurrent puts no more than the space there is', async () => {
    const answers = await Promise.all(Array.from({ length: 25 }, (_, i) => reserve(key(i), 1)));
    expect(answers.filter((r) => r.ok)).toHaveLength(10);
    expect(answers.filter((r) => !r.ok && r.reason === 'full')).toHaveLength(15);
  });

  it('charges an object at least the minimum', async () => {
    expect((await Promise.all(Array.from({ length: 11 }, (_, i) => ledger.reserve(P, key(i), 0, LIMITS, NOW)))).filter((r) => r.ok)).toHaveLength(10);
  });

  it('counts a replacement as the difference', async () => {
    await put(key(1), 8);
    await put(key(1), 10);
    expect(ledger.used()).toBe(10 * U);
    await put(key(1), 2);
    expect(ledger.used()).toBe(2 * U);
  });

  it('always takes a replacement no larger, over the limit too, and refuses growth', async () => {
    for (let i = 0; i < 20; i++) await land(key(i), 1);
    expect(await reserve(key('new'), 1)).toMatchObject({ ok: false, reason: 'full', usedBytes: 20 * U });
    expect(await reserve(key(3), 2)).toMatchObject({ ok: false, reason: 'full' });
    expect(await reserve(key(3), 1)).toMatchObject({ ok: true });
  });

  it('frees a delete, and the checksum refusal of a put', async () => {
    await put(key(1), 10);
    await del(key(1));
    expect(ledger.used()).toBe(0);
    const id = taken(await reserve(key(2), 10));
    ledger.cancel(id);
    expect(ledger.used()).toBe(0);
    await put(key(3), 10);
  });

  it('keeps the snapshot outside the total, and no other db key', async () => {
    await put(key(1), 10);
    expect(await ledger.reserve(P, VAULT_SNAPSHOT_KEY, 60 * U, LIMITS, NOW)).toEqual({ ok: true, id: 0 });
    expect(await ledger.reserve(P, 'db/other.bin', U, LIMITS, NOW)).toMatchObject({ ok: false, reason: 'full' });
    // Nor does a listing count it.
    await store.put(`${P}/${VAULT_SNAPSHOT_KEY}`, new Uint8Array(60 * U));
    await reserve(key(2), 1, NOW + 2 * DAY);
    expect(ledger.used()).toBe(10 * U);
  });
});

describe("the day's puts", () => {
  const two: VaultLimits = { bytes: 10 * U, uploadsPerDay: 2, listsPerDay: 2 };

  it('stops at the cap until midnight UTC, the snapshot counted with the rest', async () => {
    expect((await reserve(key(1), 1, NOW, two)).ok).toBe(true);
    expect((await ledger.reserve(P, VAULT_SNAPSHOT_KEY, U, two, NOW)).ok).toBe(true);
    expect(await reserve(key(1), 1, NOW, two)).toEqual({ ok: false, reason: 'uploads', retryAfterSeconds: 12 * 3600 });
    expect(await ledger.reserve(P, VAULT_SNAPSHOT_KEY, U, two, NOW)).toMatchObject({ ok: false, reason: 'uploads' });
    expect((await reserve(key(1), 1, NOW + 12 * HOUR, two)).ok).toBe(true);
  });

  it('counts a put R2 refused, and no put refused for space', async () => {
    ledger.cancel(taken(await reserve(key(1), 1, NOW, two)));
    expect(await reserve(key(2), 11, NOW, two)).toMatchObject({ reason: 'full' });
    expect((await reserve(key(1), 1, NOW, two)).ok).toBe(true);
    expect(await reserve(key(1), 1, NOW, two)).toMatchObject({ reason: 'uploads' });
  });

  it('is not cleared by a clock read before midnight', async () => {
    const midnight = NOW + 12 * HOUR;
    expect((await reserve(key(1), 1, midnight, two)).ok).toBe(true);
    expect((await reserve(key(1), 1, midnight - 1, two)).ok).toBe(true);
    for (const at of [midnight, midnight - 1, midnight, midnight - 1]) expect(await reserve(key(1), 1, at, two)).toMatchObject({ reason: 'uploads' });
  });

  it('is not reset by a wipe', async () => {
    await reserve(key(1), 1, NOW, two);
    await reserve(key(2), 1, NOW, two);
    await wipe();
    expect(await reserve(key(3), 1, NOW, two)).toMatchObject({ ok: false, reason: 'uploads' });
  });
});

describe("the day's listings", () => {
  const one: VaultLimits = { bytes: 10 * U, uploadsPerDay: 1, listsPerDay: 2 };

  it('are counted apart from the puts, and neither clears the other', async () => {
    expect(ledger.countList(one, NOW)).toEqual({ ok: true });
    expect((await reserve(key(1), 1, NOW, one)).ok).toBe(true);
    expect(ledger.countList(one, NOW)).toEqual({ ok: true });
    expect(ledger.countList(one, NOW)).toEqual({ ok: false, retryAfterSeconds: 12 * 3600 });
    expect(await reserve(key(2), 1, NOW, one)).toMatchObject({ reason: 'uploads' });
  });

  it('start again at midnight UTC, with the puts, and not on an earlier clock', async () => {
    const midnight = NOW + 12 * HOUR;
    ledger.countList(one, NOW);
    ledger.countList(one, NOW);
    await reserve(key(1), 1, NOW, one);
    expect(ledger.countList(one, midnight)).toEqual({ ok: true });
    expect((await reserve(key(1), 1, midnight, one)).ok).toBe(true);
    expect(ledger.countList(one, midnight - 1)).toEqual({ ok: true });
    for (const at of [midnight - 1, midnight]) expect(ledger.countList(one, at)).toMatchObject({ ok: false });
    expect(await reserve(key(1), 1, midnight - 1, one)).toMatchObject({ reason: 'uploads' });
  });

  it('are not cleared by a wipe, and the ledger spends none of them', async () => {
    ledger.countList(one, NOW);
    await reserve(key(1), 1, NOW, one); // lists the prefix
    await wipe();
    expect(ledger.countList(one, NOW)).toEqual({ ok: true });
    expect(ledger.countList(one, NOW)).toMatchObject({ ok: false });
  });
});

describe('two operations on one key', () => {
  it('cannot hide a large object behind a small one, whichever order they settle in', async () => {
    const small = taken(await reserve(key(1), 1));
    const large = taken(await reserve(key(1), 9));
    expect(ledger.used()).toBe(9 * U);
    await land(key(1), 9);
    ledger.commit(large, key(1), 9 * U);
    ledger.commit(small, key(1), U);
    expect(ledger.used()).toBe(9 * U);
    // The next one alone on the key makes it exact.
    await put(key(1), 1);
    expect(ledger.used()).toBe(U);
  });

  it('cannot free a key a put landed on while its delete ran', async () => {
    await put(key(1), 5);
    const d = ledger.beginDelete(key(1), NOW);
    await store.delete([`${P}/${key(1)}`]);
    const id = taken(await reserve(key(1), 5));
    await land(key(1), 5);
    ledger.commit(id, key(1), 5 * U);
    ledger.finishDelete(d, key(1));
    expect(ledger.used()).toBe(5 * U);
  });
});

describe('deletes and wipes', () => {
  it('beside one another all free their keys', async () => {
    await put(key(1), 6);
    await put(key(2), 4);
    const a = ledger.beginDelete(key(1), NOW);
    const b = ledger.beginDelete(key(1), NOW);
    const w = ledger.beginWipe(NOW);
    store.objects.clear();
    ledger.finishDelete(a, key(1));
    ledger.finishDelete(b, key(1));
    expect(ledger.used()).toBe(4 * U);
    ledger.finishWipe(w, true);
    expect(ledger.used()).toBe(0);
  });

  it('that died free their key on the next delete, and hold no operation long', async () => {
    await put(key(1), 10);
    ledger.beginDelete(key(1), NOW); // its Worker died
    await del(key(1), NOW);
    expect(ledger.used()).toBe(0);
  });

  it('do not free a key a put lands on beside them', async () => {
    await put(key(1), 5);
    const w = ledger.beginWipe(NOW);
    store.objects.clear();
    const id = taken(await reserve(key(2), 5));
    await land(key(2), 5);
    ledger.commit(id, key(2), 5 * U);
    ledger.finishWipe(w, true);
    expect(ledger.used()).toBe(10 * U); // at worst
    // and a refusal that may be wrong asks R2 first
    expect((await reserve(key(3), 5, NOW + RECHECK_MS)).ok).toBe(true);
    expect(ledger.used()).toBe(10 * U);
  });

  it('that stopped partway count what is left', async () => {
    await put(key(1), 4);
    await put(key(2), 6);
    const id = ledger.beginWipe(NOW);
    await store.delete([`${P}/${key(1)}`]);
    ledger.finishWipe(id, false);
    expect(await reserve(key(3), 5, NOW + RECHECK_MS)).toMatchObject({ reason: 'full', usedBytes: 6 * U });
    expect((await reserve(key(3), 4, NOW + RECHECK_MS)).ok).toBe(true);
  });
});

describe('what never settled', () => {
  it('holds its place, then R2 says whether it landed', async () => {
    taken(await reserve(key(1), 6)); // its Worker died after the store kept it
    await land(key(1), 6);
    taken(await reserve(key(2), 4)); // and this one before
    expect(await reserve(key(3), 1)).toMatchObject({ reason: 'full' });
    expect(await reserve(key(3), 1, NOW + PUT_STALE_MS - 1)).toMatchObject({ reason: 'full' });
    expect((await reserve(key(3), 1, NOW + PUT_STALE_MS)).ok).toBe(true);
    expect(ledger.used()).toBe(7 * U);
  });

  it('is asked two minutes after a failure that did not say', async () => {
    await reserve('contacts/c.bin', 0); // the first listing
    const id = taken(await reserve(key(1), 9));
    ledger.fail(id, NOW + RECHECK_MS);
    expect(await reserve(key(2), 2, NOW + RECHECK_MS + 60_000)).toMatchObject({ reason: 'full' });
    expect((await reserve(key(2), 2, NOW + RECHECK_MS + 120_000)).ok).toBe(true);
  });

  it('cannot land after its place lapsed: the deadline is half of it', () => {
    expect(PUT_STALE_MS).toBeGreaterThanOrEqual(2 * VAULT_PUT_DEADLINE_MS);
  });

  it('and if it did, nothing beside it could lower its key', async () => {
    await put(key(1), 9);
    const slow = taken(await reserve(key(1), 9));
    const last = taken(await reserve('x/y.bin', 1));
    expect(ledger.used()).toBe(10 * U);
    ledger.cancel(last);
    expect((await reserve(key(2), 10, NOW + PUT_STALE_MS, { bytes: 20 * U, uploadsPerDay: 1_000, listsPerDay: 2 })).ok).toBe(true);
    // the slow put's place goes with the next listing
    await reserve('x/y.bin', 2, NOW + PUT_STALE_MS, { bytes: 20 * U, uploadsPerDay: 1_000, listsPerDay: 2 });
    const d = ledger.beginDelete(key(1), NOW + PUT_STALE_MS);
    await land(key(1), 9);
    ledger.commit(slow, key(1), 9 * U);
    ledger.finishDelete(d, key(1));
    expect(ledger.used()).toBe(19 * U);
    // R2 says so before another put is taken, and nothing is deleted.
    await land(key(2), 10);
    expect(await reserve(key(3), 1, NOW + PUT_STALE_MS)).toMatchObject({ reason: 'full', usedBytes: 19 * U });
    expect(store.objects.has(`${P}/${key(1)}`)).toBe(true);
  });

  it('charges no deleted key when it settles after its place lapsed', async () => {
    const slow = taken(await reserve(key(1), 9));
    await land(key(1), 9); // in time; its settling is not
    await reserve(key(2), 2, NOW + PUT_STALE_MS);
    await del(key(1), NOW + PUT_STALE_MS);
    await put(key(2), 10, NOW + PUT_STALE_MS);
    ledger.commit(slow, key(1), 9 * U);
    expect(ledger.used()).toBe(10 * U);
    expect(await reserve(key(1), 9, NOW + PUT_STALE_MS)).toMatchObject({ reason: 'full' });
  });
});

describe('a listing is spent', () => {
  const counted = () => {
    const list = listingOf(store);
    const n = { lists: 0 };
    ledger = new VaultLedger(sqliteStorage(), (o) => (n.lists++, list(o)));
    return n;
  };

  it('never on a put the day refuses, and once in fifteen minutes on ones refused for space', async () => {
    const n = counted();
    await put(key(1), 10);
    expect(n.lists).toBe(1);
    for (let i = 0; i < 40; i++) {
      ledger.beginDelete(key(`gone${i}`), NOW + i * 60_000); // each abandoned
      await reserve(key(2), 1, NOW + i * 60_000);
    }
    expect(n.lists).toBe(3); // the first, then at 15 and 30 minutes
    expect(await reserve(key(2), 1, NOW + 2 * HOUR, { bytes: 10 * U, uploadsPerDay: 1, listsPerDay: 2 })).toMatchObject({ reason: 'uploads' });
    expect(await reserve(key(2), 1, NOW + 5 * DAY, { bytes: 10 * U, uploadsPerDay: 0, listsPerDay: 2 })).toMatchObject({ reason: 'uploads' });
    expect(n.lists).toBe(3);
  });

  it('not at all on refusals while the ledger is exact', async () => {
    const n = counted();
    await put(key(1), 10);
    for (let i = 0; i < 20; i++) expect(await reserve(key(2), 1, NOW + i * HOUR)).toMatchObject({ reason: 'full' });
    expect(n.lists).toBe(1);
  });

  it('on no wipe', async () => {
    const n = counted();
    await put(key(1), 1);
    for (let i = 0; i < 10; i++) {
      await wipe();
      await put(key(1), 1);
    }
    expect(n.lists).toBe(1);
  });
});

describe('R2 is the truth', () => {
  it("counts what an account stored before its ledger existed, page by page, and no other account's", async () => {
    ledger = new VaultLedger(sqliteStorage(), listingOf(store, 2));
    for (let i = 0; i < 7; i++) await land(key(i), 1);
    await store.put('0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd/documents/x.bin', new Uint8Array(9 * U));
    expect(await reserve(key('a'), 4)).toMatchObject({ reason: 'full', usedBytes: 7 * U });
    expect((await reserve(key('a'), 3)).ok).toBe(true);
  });

  it('counts a key stored before the ledger existed whose delete is under way and then fails', async () => {
    await land(key(1), 10);
    const d = ledger.beginDelete(key(1), NOW);
    expect(await reserve(key(2), 1)).toMatchObject({ reason: 'full', usedBytes: 10 * U });
    ledger.fail(d, NOW);
    expect(await reserve(key(2), 1, NOW + HOUR)).toMatchObject({ reason: 'full', usedBytes: 10 * U });
  });

  it('is read again after a day, dropping and adding keys on any page', async () => {
    ledger = new VaultLedger(sqliteStorage(), listingOf(store, 2));
    for (let i = 0; i < 6; i++) await put(key(i), 1);
    store.objects.delete(`${P}/${key(0)}`);
    store.objects.delete(`${P}/${key(5)}`);
    await land(key('2b'), 2);
    expect((await reserve(key('z'), 4, NOW + DAY)).ok).toBe(true);
    expect(ledger.used()).toBe(10 * U);
  });

  it('is listed once for concurrent first puts', async () => {
    let lists = 0;
    const list = listingOf(store);
    ledger = new VaultLedger(sqliteStorage(), (o) => (lists++, list(o)));
    await Promise.all(Array.from({ length: 8 }, (_, i) => reserve(key(i), 1)));
    expect(lists).toBe(1);
  });

  it('cannot be read: no put is taken, and an unsettled one is not forgotten', async () => {
    const storage = sqliteStorage();
    const list = listingOf(store);
    let down = false;
    ledger = new VaultLedger(storage, async (o) => {
      if (down) throw new Error('R2 is down');
      return list(o);
    });
    taken(await reserve(key(1), 9));
    await land(key(1), 9);
    down = true;
    await expect(reserve(key(2), 2, NOW + HOUR)).rejects.toThrow('R2 is down');
    await expect(reserve(key(2), 2, NOW + DAY)).rejects.toThrow('R2 is down');
    down = false;
    expect(await reserve(key(2), 2, NOW + HOUR)).toMatchObject({ reason: 'full', usedBytes: 9 * U });
  });

  it('is listed again when a wipe overtakes the first listing', async () => {
    for (let i = 0; i < 4; i++) await land(key(i), 2);
    const list = listingOf(store, 2);
    let lists = 0;
    ledger = new VaultLedger(sqliteStorage(), async (o) => {
      const page = await list(o);
      if (lists++ === 1) ledger.finishWipe(ledger.beginWipe(NOW), false); // one that deleted nothing, after a page was counted
      return page;
    });
    expect(await reserve(key('x'), 3)).toMatchObject({ reason: 'full', usedBytes: 8 * U });
    expect(lists).toBe(4);
  });

  it('never gives a wiped key its size back from a listing read before the wipe', async () => {
    const list = listingOf(store);
    let hook: (() => Promise<void>) | null = null;
    ledger = new VaultLedger(sqliteStorage(), async (o) => {
      const page = await list(o);
      const run = hook;
      hook = null;
      await run?.();
      return page;
    });
    await put(key(1), 10);
    ledger.finishDelete(99, key('none')); // the ledger may count too much, so a refusal asks R2
    const later = NOW + RECHECK_MS;
    hook = async () => {
      await wipe(later);
      await put(key(2), 10, later);
    };
    await reserve(key(3), 1, later);
    expect(ledger.used()).toBe(10 * U);
    expect(await reserve(key(1), 10, later)).toMatchObject({ reason: 'full' });
  });

  /** A ledger whose next listing runs `hook` between reading its last page and applying it. */
  const hooked = () => {
    const list = listingOf(store);
    const h = { lists: 0, hook: null as (() => void | Promise<void>) | null };
    ledger = new VaultLedger(sqliteStorage(), async (o) => {
      h.lists++;
      const page = await list(o);
      const run = h.hook;
      h.hook = null;
      await run?.();
      return page;
    });
    return h;
  };
  const later = NOW + RECHECK_MS;
  const doubt = () => ledger.finishDelete(99, key('none')); // the ledger may count too much, so a refusal asks R2

  it('is not trusted over a put that landed while a recheck listed it', async () => {
    const h = hooked();
    await put(key(1), 1);
    const big = taken(await reserve(key(1), 9));
    doubt();
    h.hook = async () => {
      await land(key(1), 9);
      ledger.commit(big, key(1), 9 * U);
    };
    expect(await reserve(key(2), 2, later)).toMatchObject({ reason: 'full' });
    expect(h.lists).toBe(2);
    expect(ledger.used()).toBe(9 * U);
  });

  it('lowers nothing a put in flight holds, and no committed key under one', async () => {
    const h = hooked();
    await put(key(1), 6);
    const p = taken(await reserve(key(1), 2));
    await put(key(2), 4);
    doubt();
    await store.delete([`${P}/${key(1)}`]);
    h.hook = null;
    await reserve(key(3), 1, later);
    expect(h.lists).toBe(2);
    expect(ledger.used()).toBe(10 * U);
    ledger.cancel(p);
  });

  it('does not forget a put that landed while a raising listing read its key, with another still in flight on it', async () => {
    const h = hooked();
    await put(key(1), 1);
    const large = taken(await reserve(key(1), 9, NOW + DAY - 1));
    taken(await reserve(key(1), 1, NOW + DAY - 1));
    h.hook = async () => {
      await land(key(1), 9);
      ledger.commit(large, key(1), 9 * U);
    };
    expect(await reserve(key(2), 5, NOW + DAY)).toMatchObject({ reason: 'full', usedBytes: 9 * U });
  });

  it('stays in doubt when the doubt came while it was listed', async () => {
    const h = hooked();
    await put(key(1), 10);
    doubt();
    h.hook = doubt;
    await reserve(key(2), 1, later);
    await reserve(key(2), 1, later + RECHECK_MS);
    expect(h.lists).toBe(3);
    await reserve(key(2), 1, later + 2 * RECHECK_MS);
    expect(h.lists).toBe(3);
  });

  it.each(['starts', 'ends'])('is listed again when a wipe %s beside the first listing', async (what) => {
    const h = hooked();
    await land(key(1), 2);
    const early = what === 'ends' ? ledger.beginWipe(NOW) : 0;
    h.hook = () => {
      if (what === 'ends') ledger.finishWipe(early, false);
      else ledger.beginWipe(NOW);
    };
    expect((await reserve(key(2), 1)).ok).toBe(true);
    expect(h.lists).toBe(2);
  });

  it('is listed again when a lapsed put settles beside the listing', async () => {
    const h = hooked();
    h.hook = () => ledger.commit(99, key(1), 2 * U);
    expect((await reserve(key(2), 1)).ok).toBe(true);
    expect(h.lists).toBe(2);
  });

  it('is not trusted over a delete that began and ended, or only ended, while it was listed', async () => {
    const h = hooked();
    await put(key(1), 8);
    const d = ledger.beginDelete(key(1), NOW + DAY);
    h.hook = async () => {
      await store.delete([`${P}/${key(1)}`]);
      ledger.finishDelete(d, key(1));
    };
    expect((await reserve(key(2), 10, NOW + DAY)).ok).toBe(true);
  });

  it('is asked every day by a listing that may raise, however many rechecks ran between', async () => {
    const h = hooked();
    await put(key(1), 5);
    await land(key('unknown'), 9);
    for (let t = 1; t < 4; t++) {
      doubt();
      await reserve(key(2), 6, NOW + t * 6 * HOUR);
    }
    expect(h.lists).toBe(4);
    expect(ledger.used()).toBe(5 * U);
    expect(await reserve(key(2), 5, NOW + DAY)).toMatchObject({ reason: 'full', usedBytes: 14 * U });
  });

  it('takes no put while a listing that may raise runs, whatever the clock of the put', async () => {
    const h = hooked();
    await put(key(1), 10);
    await del(key(1));
    let beside: Promise<Reserved> | null = null;
    let answered = false;
    h.hook = async () => {
      beside = reserve(key(2), 1, NOW + DAY - 1).then((r) => ((answered = true), r));
      await new Promise((r) => setTimeout(r, 5));
      expect(answered).toBe(false);
    };
    await reserve(key(3), 1, NOW + DAY);
    expect((await beside!).ok).toBe(true);
  });

  it('writes an overlap once a row, however many operations follow', async () => {
    let writes = 0;
    const storage = sqliteStorage();
    const list = listingOf(store);
    ledger = new VaultLedger(
      {
        ...storage,
        sql: {
          exec(q, ...b) {
            const before = Number(storage.sql.exec('SELECT total_changes() AS n').toArray()[0]!.n);
            const out = storage.sql.exec(q, ...b);
            writes += Number(storage.sql.exec('SELECT total_changes() AS n').toArray()[0]!.n) - before;
            return out;
          },
        },
      },
      list,
    );
    for (let i = 0; i < 200; i++) ledger.fail(taken(await reserve(key(1), 1)), NOW);
    writes = 0;
    for (let i = 0; i < 20; i++) await del(key(1));
    expect(writes).toBeLessThan(20 * 20);
  });

  it('is not trusted over a delete that settled while it was listed', async () => {
    await put(key(1), 8);
    const list = listingOf(store);
    let hook: (() => Promise<void>) | null = async () => {
      hook = null;
      await del(key(1), NOW + DAY);
    };
    const storage = sqliteStorage();
    ledger = new VaultLedger(storage, async (o) => {
      const page = await list(o);
      await hook?.();
      return page;
    });
    expect((await reserve(key(2), 10, NOW + DAY)).ok).toBe(true);
  });
});

describe('at random', () => {
  const mulberry32 = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };

  // Every step of an operation is a step of its own, so any two interleave: a put reserves, lands, then settles or dies
  // (its Worker gone) before or after landing; a delete and a wipe act between their begin and their finish; the
  // listing's pages run operations between them. A put lands only before its deadline, as the route makes it.
  it.each(Array.from({ length: Number(process.env.SEEDS ?? 20) }, (_, i) => i + 1))('never counts less than the store holds, nor lets it past the limit (seed %i)', async (seed) => {
    const next = mulberry32(seed);
    const rnd = (n: number) => Math.floor(next() * n);
    const seen = { full: 0, wipes: 0, wipesBeside: 0, diedLanded: 0, midListing: 0, overlapped: 0 };
    interface Op { kind: 'put' | 'delete' | 'wipe'; id: number; k: string; units: number; at: number; acted: boolean }
    let ops: Op[] = [];
    let now = NOW;
    let midListing = 0;
    const page = listingOf(store, 2);
    ledger = new VaultLedger(sqliteStorage(), async (o) => {
      const answer = await page(o);
      midListing++;
      for (let i = rnd(3); i > 0; i--) {
        seen.midListing++;
        if (rnd(3) === 0) void tryPut(); // not awaited: one the listing holds up answers after it
        else step(true);
      }
      await Promise.resolve();
      midListing--;
      return answer;
    });
    const set = (k: string, units: number) => store.objects.set(`${P}/${k}`, { bytes: new Uint8Array(units * U), etag: 'e', uploaded: new Date(now) });
    const limits = { bytes: 10 * U, uploadsPerDay: 1e9, listsPerDay: 2 };
    const check = () => {
      // What the ledger says once it has listed the prefix for the first time.
      expect(ledger.used()).toBeGreaterThanOrEqual(held());
      expect(held()).toBeLessThanOrEqual(10 * U);
    };
    function tryPut(): Promise<void> {
      const k = key(rnd(5));
      const units = 1 + rnd(6);
      const at = now;
      if (ops.some((o) => o.k === k)) seen.overlapped++;
      return reserve(k, units, at, limits).then((r) => {
        if (r.ok) ops.push({ kind: 'put', id: r.id, k, units, at, acted: false });
        else seen.full++;
      });
    }
    /** Everything but a put. */
    function step(quiet: boolean) {
      const roll = rnd(10);
      if (roll < 2) {
        const k = key(rnd(5));
        ops.push({ kind: 'delete', id: ledger.beginDelete(k, now), k, units: 0, at: now, acted: false });
      } else if (roll < 3 && rnd(3) === 0) {
        seen.wipes++;
        if (ops.some((o) => o.kind === 'put')) seen.wipesBeside++;
        ops.push({ kind: 'wipe', id: ledger.beginWipe(now), k: '*', units: 0, at: now, acted: false });
      } else if (ops.length) {
        const i = rnd(ops.length);
        const op = ops[i]!;
        if (!op.acted && rnd(8) > 0) {
          if (op.kind === 'put') {
            if (now - op.at > VAULT_PUT_DEADLINE_MS) {
              ledger.fail(op.id, now);
              ops.splice(i, 1);
            } else set(op.k, op.units);
          } else if (op.kind === 'delete') store.objects.delete(`${P}/${op.k}`);
          else store.objects.clear();
          op.acted = true;
        } else {
          ops.splice(i, 1);
          const died = rnd(4) === 0;
          if (op.kind === 'put') {
            if (died && op.acted) seen.diedLanded++;
            if (!died && op.acted) ledger.commit(op.id, op.k, op.units * U);
            else if (!died) {
              if (rnd(2)) ledger.cancel(op.id);
              else ledger.fail(op.id, now);
            }
          } else if (!died && op.kind === 'delete') {
            if (op.acted) ledger.finishDelete(op.id, op.k);
            else ledger.fail(op.id, now);
          } else if (!died) ledger.finishWipe(op.id, op.acted);
        }
      }
      if (!quiet && !midListing) check();
    }
    await reserve(key('first'), 0, now, limits).then((r) => r.ok && ledger.cancel(r.id));
    for (let i = 0; i < 1_500; i++) {
      now += rnd(120_000);
      if (rnd(10) < 4) await tryPut();
      else step(false);
      if (ops.length > 12) ops = ops.slice(-12); // the rest died
      check();
    }
    for (const [what, n] of Object.entries(seen)) expect(n, what).toBeGreaterThan(5);
  });
});
