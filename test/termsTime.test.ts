// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { keccak256, stringToHex } from 'viem';
import { describe, expect, it } from 'vitest';

import { checkTermsTime, readTermsTime } from '../src/services/escrows/termsTime.js';

// The bytes and hash pinned in cofferdam-app `src/lib/work/terms.test.ts` (`makeJobTerms` with an end, 2026-12-14).
const PINNED_TERMS =
  '{"cofferdam":"terms","v":1,"task":"Repair a wooden deck","scope":"onsite","pay":{"amount":"120000000","token":"USDC"},"mode":"instant","start":"2026-12-20T09:00:00-03:00","end":"2026-12-20T13:00:00-03:00","credential":null,"language":"Portuguese","thread":"0x16bbf26e2c25cdff12e6037c918a97c3820cdbaa9ab67ae8ac61fbf0c5392599"}';
const PINNED_HASH = '0x30ffb1bce56558fb68725783efbc4b36825e1238ceb39e55f0acfe52cffd8316';

const START = Date.UTC(2026, 11, 20, 12) / 1000; // 09:00 at -03:00
const escrow = { jobStartTime: BigInt(START), checkOutTimeout: 86_400 };

describe("a job's time: the terms' start and end against the escrow", () => {
  it('hashes the shared text as the phone does and reads its time', () => {
    expect(keccak256(stringToHex(PINNED_TERMS))).toBe(PINNED_HASH);
    expect(readTermsTime(PINNED_TERMS)).toEqual({ start: START, end: START + 4 * 3_600 });
  });

  it('reads terms without an end, or without a start, and refuses what is out of shape', () => {
    expect(readTermsTime(JSON.stringify({ start: '2026-12-20T12:00:00.000Z' }))).toEqual({ start: START, end: null });
    expect(readTermsTime(JSON.stringify({ start: null }))).toEqual({ start: null, end: null });
    expect(readTermsTime(JSON.stringify({ start: null, end: '2026-12-20T13:00:00Z' }))).toBeNull();
    expect(readTermsTime(JSON.stringify({ start: '2026-12-20' }))).toBeNull();
    expect(readTermsTime(JSON.stringify({ start: '2026-12-20T09:00:00' }))).toBeNull();
    expect(readTermsTime(JSON.stringify({ start: 1766232000 }))).toBeNull();
    expect(readTermsTime('not json')).toBeNull();
  });

  it('passes a start ahead that the escrow holds, with an end inside the check-out window', () => {
    expect(checkTermsTime(PINNED_TERMS, escrow, START - 60)).toBeNull();
    expect(checkTermsTime(JSON.stringify({ start: null }), { jobStartTime: 0n, checkOutTimeout: 86_400 }, START)).toBeNull();
  });

  it('refuses another start, a length out of the window, and a start already past', () => {
    expect(checkTermsTime(PINNED_TERMS, { ...escrow, jobStartTime: BigInt(START + 1) }, START - 60)).toBe('terms_time');
    expect(checkTermsTime(PINNED_TERMS, { ...escrow, jobStartTime: 0n }, START - 60)).toBe('terms_time');
    expect(checkTermsTime(PINNED_TERMS, { ...escrow, checkOutTimeout: 3_600 }, START - 60)).toBe('length');
    expect(checkTermsTime(PINNED_TERMS, escrow, START)).toBe('start_passed');
    expect(checkTermsTime('{}x', escrow, START - 60)).toBe('terms_time');
  });
});
