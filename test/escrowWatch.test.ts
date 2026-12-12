// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** The dispute watch (workspace decision 0130 rule 12), on node:sqlite with the Work migrations. */

import type { Address } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { recordEscrow, runEscrowWatch, watchEscrows, WATCH_EVERY_MS, type StateReader } from '../src/services/escrows/watch.js';
import { sqliteD1 } from './fixtures/work/d1.js';

const A = '0xdb78c55571118b3799fd370e2c02481675890f01' as Address;
const B = '0x86460a9205b1d78e1cfe6b54066742a14edc24ae' as Address;
const T0 = 1_797_000_000_000;

const reader = (states: Record<string, string | null>): StateReader => async (_chain, escrow) => states[escrow.toLowerCase()] ?? null;

afterEach(() => vi.restoreAllMocks());

describe('the dispute watch', () => {
  it('keeps each escrow once, reads the open ones on Base, flags a new dispute once and ends a finished escrow', async () => {
    const { d1, sqlite } = sqliteD1();
    await recordEscrow(d1, 84532, A, T0);
    await recordEscrow(d1, 84532, A, T0 + 1);
    await recordEscrow(d1, 84532, B, T0);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM job_escrows').get()).toEqual({ n: 2 });

    const first = await watchEscrows(d1, reader({ [A]: 'Disputed', [B]: 'Funded' }), T0 + WATCH_EVERY_MS);
    expect(first).toEqual({ checked: 2, newlyDisputed: 1, openDisputes: 1, finished: 0, unreadable: 0 });

    // Not due again before WATCH_EVERY_MS.
    expect(await watchEscrows(d1, reader({ [A]: 'Disputed', [B]: 'Funded' }), T0 + WATCH_EVERY_MS + 1)).toMatchObject({ checked: 0, openDisputes: 1 });

    // Still disputed: not flagged a second time; the Safe ruled on B's sibling only when it settles.
    const second = await watchEscrows(d1, reader({ [A]: 'Disputed', [B]: 'Released' }), T0 + 2 * WATCH_EVERY_MS);
    expect(second).toEqual({ checked: 2, newlyDisputed: 0, openDisputes: 1, finished: 1, unreadable: 0 });
    const third = await watchEscrows(d1, reader({ [A]: 'Released' }), T0 + 3 * WATCH_EVERY_MS);
    expect(third).toEqual({ checked: 1, newlyDisputed: 0, openDisputes: 0, finished: 1, unreadable: 0 });
    expect(sqlite.prepare('SELECT done, disputed_at FROM job_escrows WHERE escrow = ?').get(A)).toEqual({ done: 1, disputed_at: T0 + WATCH_EVERY_MS });
  });

  it('reads an unreadable escrow again later, and logs counts and the alert, never an address', async () => {
    const { d1 } = sqliteD1();
    await recordEscrow(d1, 84532, A, T0);
    expect(await watchEscrows(d1, reader({}), T0 + WATCH_EVERY_MS)).toMatchObject({ unreadable: 1, checked: 0 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await runEscrowWatch({ WORK_DB: d1 } as never, T0 + 2 * WATCH_EVERY_MS, reader({ [A]: 'Disputed' }));
    const line = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(JSON.parse(line)).toMatchObject({ event: 'escrow_watch', newlyDisputed: 1, openDisputes: 1, alert: 'escrow_disputed' });
    expect(line.toLowerCase()).not.toContain(A.slice(2));
  });

  it('does nothing without WORK_DB', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await runEscrowWatch({} as never, T0, reader({}));
    expect(log).not.toHaveBeenCalled();
  });
});
