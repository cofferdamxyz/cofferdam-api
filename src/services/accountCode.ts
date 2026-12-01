// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether an account runs the account code of one of our factories, read from
 * the code alone: the check the paymaster makes on chain (workspace decision
 * 0071). Accounts of one factory differ in two words only, the immutables
 * OpenZeppelin's EIP712 writes into the code (the account's own address and its
 * domain separator), so those are zeroed and the rest is hashed.
 *
 * What it proves is what the account costs. A contract can answer as an account
 * of ours would for a few tens of thousands of gas (a forwarder of a real
 * account, or an EOA delegating to one); this code has to be deployed whole,
 * 4.2M gas at the least, about what the factory's own account costs (4.4M). It does not
 * prove the factory deployed it: the same code can be deployed with storage of
 * its deployer's choosing, at the same price, and grants its deployer nothing a
 * real account would not (`pepper/provenance.ts` proves the factory too).
 */

import { keccak256, type Address, type Hex } from 'viem';

import type { AccountCode } from '../chain/deployments.js';

const WORD = 64; // hex characters

function runs(code: string, account: string, pin: AccountCode): boolean {
  if (code.length !== pin.size * 2) return false;
  let masked = code;
  let own = false;
  for (const offset of pin.maskOffsets) {
    const at = offset * 2;
    // Its own address sits in one of the words: code read through a delegation names another.
    if (code.slice(at, at + WORD) === account.padStart(WORD, '0')) own = true;
    masked = masked.slice(0, at) + '0'.repeat(WORD) + masked.slice(at + WORD);
  }
  return own && keccak256(`0x${masked}`) === pin.hash;
}

/** `code` is the account's runtime code as the node answered it. */
export function runsAccountCode(code: Hex, account: Address, pins: readonly AccountCode[]): boolean {
  const hex = code.slice(2).toLowerCase();
  const own = account.slice(2).toLowerCase();
  return pins.some((pin) => runs(hex, own, pin));
}
