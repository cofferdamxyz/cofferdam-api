// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** The account code check (`services/accountCode.ts`), against a real account's code on Base Sepolia. */

import { readFileSync } from 'node:fs';

import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { DEPLOYMENTS_BY_CHAIN, SEPOLIA_DEPLOYMENTS, type AccountCode } from '../src/chain/deployments.js';
import { runsAccountCode } from '../src/services/accountCode.js';

/** An account the factory deployed, and its code as the public node gave it (2026-12-01). */
const real = JSON.parse(readFileSync(new URL('./fixtures/account/baseSepolia.json', import.meta.url), 'utf8')) as { account: Address; code: Hex };
const PINS = SEPOLIA_DEPLOYMENTS.CofferdamAccountFactory4337.accountCodes;
const OTHER: Address = '0x2222222222222222222222222222222222222222';

const put = (code: Hex, byte: number, hex: string): Hex => `0x${code.slice(2, 2 + byte * 2)}${hex}${code.slice(2 + byte * 2 + hex.length)}`;
const word = (hex: string) => hex.padStart(64, '0');
/** The factory's account at another address: its own two words and the rest the same. */
const at = (account: Address): Hex => put(put(real.code, 19446, word(account.slice(2).toLowerCase())), 19500, 'cd'.repeat(32));
const flip = (code: Hex, byte: number) => put(code, byte, code.slice(2 + byte * 2, 4 + byte * 2) === '00' ? '01' : '00');

describe("an account's code", () => {
  it("is ours for a real account and for the factory's account at any other address", () => {
    expect(runsAccountCode(real.code, real.account, PINS)).toBe(true);
    expect(runsAccountCode(real.code, real.account.toLowerCase() as Address, PINS)).toBe(true);
    expect(runsAccountCode(`0x${real.code.slice(2).toUpperCase()}`, real.account, PINS)).toBe(true);
    expect(runsAccountCode(at(OTHER), OTHER, PINS)).toBe(true);
  });

  it('is not ours with one byte changed, cut, added to, or empty', () => {
    for (const byte of [0, 1_000, 19_445, 19_478, 19_499, 19_532, 20_340]) expect(runsAccountCode(flip(real.code, byte), real.account, PINS)).toBe(false);
    expect(runsAccountCode(real.code.slice(0, -2) as Hex, real.account, PINS)).toBe(false);
    expect(runsAccountCode(`${real.code}00`, real.account, PINS)).toBe(false);
    expect(runsAccountCode('0x', real.account, PINS)).toBe(false);
  });

  it('is not ours when it names another account: the code of an EOA delegating to a real one, as a node might resolve it', () => {
    expect(runsAccountCode(real.code, OTHER, PINS)).toBe(false);
    // As the node answers it today: EIP-7702's designator.
    expect(runsAccountCode(`0xef0100${real.account.slice(2).toLowerCase()}`, OTHER, PINS)).toBe(false);
  });

  it('is not ours for a forwarder or a minimal proxy of a real account', () => {
    const target = real.account.slice(2).toLowerCase();
    expect(runsAccountCode(`0x365f5f375f5f365f73${target}5afa3d5f5f3e3d5ff3`, OTHER, PINS)).toBe(false);
    expect(runsAccountCode(`0x363d3d373d3d3d363d73${target}5af43d82803e903d91602b57fd5bf3`, OTHER, PINS)).toBe(false);
  });

  it("takes an earlier factory's code too where the table keeps it, and nothing without a pin", () => {
    const older: AccountCode = { hash: `0x${'11'.repeat(32)}`, size: 16_414, maskOffsets: [10, 60] };
    expect(runsAccountCode(real.code, real.account, [older, ...PINS])).toBe(true);
    expect(runsAccountCode(real.code, real.account, [older])).toBe(false);
    expect(runsAccountCode(real.code, real.account, [])).toBe(false);
  });

  it('is pinned for every factory the plane serves: never left to a caller outside a fork', () => {
    for (const table of Object.values(DEPLOYMENTS_BY_CHAIN)) {
      const factory = table.CofferdamAccountFactory4337;
      if (!factory) continue;
      expect(Array.isArray(factory.accountCodes)).toBe(true);
      for (const pin of factory.accountCodes as readonly AccountCode[]) {
        expect(pin.hash).toMatch(/^0x[0-9a-f]{64}$/);
        expect(pin.maskOffsets.length).toBeGreaterThan(0);
        for (const o of pin.maskOffsets) expect(o + 32).toBeLessThanOrEqual(pin.size);
      }
    }
  });
});
