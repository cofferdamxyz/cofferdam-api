// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { secp256k1 } from '@noble/curves/secp256k1';
import { getAddress, keccak256, toHex, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import {
  FIXTURE_ONE_TIME_FACTORY,
  isRegistrationOfAny,
  oneTimeAccount,
  oneTimeFactoriesOf,
  stealthSigner,
  type OneTimeFactory,
} from '../src/services/handles/stealth.js';

const OT1: OneTimeFactory = {
  address: getAddress('0x19d57AF6Dc6CBc833EBBc58a06Cc4DCBBF84F945'),
  initCodeHash: ('0x' + '11'.repeat(32)) as Hex,
};
const OT2: OneTimeFactory = {
  address: getAddress('0x00000000000000000000000000000000000009f2'),
  initCodeHash: ('0x' + '22'.repeat(32)) as Hex,
};

describe('oneTimeFactoriesOf & isRegistrationOfAny', () => {
  it('returns OT2 + OT1 when both are valid, rejects partial OT2 or fixture placeholder', () => {
    expect(oneTimeFactoriesOf({})).toEqual([FIXTURE_ONE_TIME_FACTORY]);
    expect(oneTimeFactoriesOf({ ONE_TIME_OT2_FACTORY: OT2.address })).toBeNull();
    expect(
      oneTimeFactoriesOf({
        ONE_TIME_OT2_FACTORY: FIXTURE_ONE_TIME_FACTORY.address,
        ONE_TIME_OT2_INIT_CODE_HASH: OT2.initCodeHash,
      }),
    ).toBeNull();
    expect(
      oneTimeFactoriesOf({
        ONE_TIME_FACTORY: OT1.address,
        ONE_TIME_INIT_CODE_HASH: OT1.initCodeHash,
        ONE_TIME_OT2_FACTORY: OT2.address,
        ONE_TIME_OT2_INIT_CODE_HASH: OT2.initCodeHash,
      }),
    ).toEqual([OT2, OT1]);
  });

  it('accepts OT2 and historical OT1 accounts while rejecting raw scheme-1 EOAs', () => {
    const spendPub = toHex(secp256k1.getPublicKey(new Uint8Array(32).fill(7), true));
    const viewPub = toHex(secp256k1.getPublicKey(new Uint8Array(32).fill(9), true));
    const metaAddress = `0x${spendPub.slice(2)}${viewPub.slice(2)}`;
    const h = keccak256('0x1234');
    const signer = stealthSigner(spendPub as Hex, h)!;
    const ot1Account = oneTimeAccount(signer, OT1);
    const ot2Account = oneTimeAccount(signer, OT2);

    expect(isRegistrationOfAny(ot2Account, metaAddress, h, [OT2, OT1])).toBe(true);
    expect(isRegistrationOfAny(ot1Account, metaAddress, h, [OT2, OT1])).toBe(true);
    // Raw scheme-1 EOA signer is never registered as a one-time account (0086/0141 boundary).
    expect(isRegistrationOfAny(signer as Address, metaAddress, h, [OT2, OT1])).toBe(false);
  });
});
