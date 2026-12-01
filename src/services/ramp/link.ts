// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The ramp-link statement (workspace decision 0100 rule 5; PROPOSED, not
 * frozen): what a person's phone signs before a ramp sends money to a one-time
 * funding address, read strictly and recovered. Byte for byte cofferdam-sdk's
 * `identity/rampLink.ts`; `test/fixtures/ramp/rampLink.json` is its shared
 * fixture.
 *
 * One EIP-712 type in a domain of its own, on the chain the money lands on.
 * Two keys sign it, the handle key and the address's ephemeral key (0083 rule 3
 * as 0086 amends it for a self-derived address). Neither is the spending key,
 * and the ephemeral one ties nothing to the address by itself (the SDK's
 * `rampLink.ts` says why).
 */

import { secp256k1 } from '@noble/curves/secp256k1';
import { recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { publicKeyToAddress } from 'viem/accounts';

export const RAMP_LINK_DOMAIN_NAME = 'CofferdamRampLink';
export const RAMP_LINK_DOMAIN_VERSION = '1';

/** What the address is for: the one role there is. */
export const RAMP_ROLE = 'funding';

export const RAMP_LINK_TYPES = {
  RampLink: [
    { name: 'role', type: 'string' },
    { name: 'account', type: 'address' },
    { name: 'ephemeralPublicKey', type: 'bytes' },
    { name: 'sharedSecretHash', type: 'bytes32' },
    { name: 'metaAddress', type: 'bytes' },
    { name: 'handleChainId', type: 'uint64' },
    { name: 'anchor', type: 'address' },
    { name: 'handleId', type: 'bytes32' },
    { name: 'serial', type: 'uint64' },
    { name: 'person', type: 'bytes32' },
    { name: 'provider', type: 'string' },
    { name: 'providerRef', type: 'string' },
    { name: 'test', type: 'bool' },
    { name: 'nonce', type: 'bytes32' },
    { name: 'expiresAt', type: 'uint64' },
  ],
} as const;

/** What of the statement the phone sends; the rest is the plane's own (the role, the account, the anchor, the person, the provider, its reference, the mode, the chains). */
export interface RampProof {
  ephemeralPublicKey: Hex;
  sharedSecretHash: Hex;
  metaAddress: Hex;
  handleId: Hex;
  serial: number;
  nonce: Hex;
  expiresAt: number;
  handleSignature: Hex;
  ephemeralSignature: Hex;
}

export interface RampLinkMessage extends Omit<RampProof, 'handleSignature' | 'ephemeralSignature'> {
  role: typeof RAMP_ROLE;
  account: Address;
  handleChainId: number;
  anchor: Address;
  person: Hex;
  provider: string;
  providerRef: string;
  test: boolean;
}

const HEX32 = /^0x[0-9a-f]{64}$/;
const SHAPE: Readonly<Record<keyof RampProof, RegExp | 'uint'>> = {
  ephemeralPublicKey: /^0x0[23][0-9a-f]{64}$/,
  sharedSecretHash: HEX32,
  metaAddress: /^0x0[23][0-9a-f]{64}0[23][0-9a-f]{64}$/,
  handleId: HEX32,
  serial: 'uint',
  nonce: HEX32,
  expiresAt: 'uint',
  handleSignature: /^0x[0-9a-f]{130}$/,
  ephemeralSignature: /^0x[0-9a-f]{130}$/,
};

/** The proof, or null unless it is exactly its fields, each of its shape (lower-case hex). */
export function readRampProof(v: unknown): RampProof | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const sent = v as Record<string, unknown>;
  const names = Object.keys(SHAPE) as (keyof RampProof)[];
  if (Object.keys(sent).length !== names.length) return null;
  for (const name of names) {
    const value = Object.hasOwn(sent, name) ? sent[name] : undefined;
    const shape = SHAPE[name];
    const ok = shape === 'uint' ? typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 : typeof value === 'string' && shape.test(value);
    if (!ok) return null;
  }
  return sent as unknown as RampProof;
}

const HALF_N = secp256k1.Point.CURVE().n / 2n;

/** The signer of a statement, or null for a signature that is malformed or not in its one form (low s, v 27 or 28). */
export async function rampLinkSigner(chainId: number, message: RampLinkMessage, signature: Hex): Promise<Address | null> {
  const v = signature.slice(-2);
  if ((v !== '1b' && v !== '1c') || BigInt(`0x${signature.slice(66, 130)}`) > HALF_N) return null;
  try {
    return await recoverTypedDataAddress({
      domain: { name: RAMP_LINK_DOMAIN_NAME, version: RAMP_LINK_DOMAIN_VERSION, chainId },
      types: RAMP_LINK_TYPES,
      primaryType: 'RampLink',
      message: { ...message, handleChainId: BigInt(message.handleChainId), serial: BigInt(message.serial), expiresAt: BigInt(message.expiresAt) },
      signature,
    });
  } catch {
    return null;
  }
}

/** The address of a compressed public key, or null when it is no point. */
export function compressedKeyAddress(key: Hex): Address | null {
  try {
    const raw = secp256k1.Point.fromHex(key.slice(2)).toBytes(false);
    return publicKeyToAddress(`0x${Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('')}`);
  } catch {
    return null;
  }
}

const enc = new TextEncoder();

/** Domain separation, versioned: the pseudonym's key, for another use of it (`work/pseudonym.ts` has its own). */
const PERSON_DOMAIN = 'cofferdam-ramp-person-v1';

/**
 * What the statement carries in place of an account's Work pseudonym: HMAC of
 * it for one provider, under the pseudonym's own key. The plane answers it to
 * its own account (`/v1/onramp/link`) and keeps the pseudonym. It joins to no
 * listing, and two providers' do not join.
 */
export async function rampPerson(key: string, provider: string, pseudonym: string): Promise<Hex> {
  const hmac = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, enc.encode(`${PERSON_DOMAIN}\u0000${provider}\u0000${pseudonym}`)));
  return `0x${Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
