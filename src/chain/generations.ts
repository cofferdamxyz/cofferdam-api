// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The account generations the plane serves on Base Sepolia (workspace
 * decisions 0025 and 0114): each its own EntryPoint, factory and paymaster,
 * current first. Accounts are immutable, so a new EntryPoint or factory is a
 * new generation with new addresses; the previous one stays listed so its
 * accounts can still move their balances out (decision 0025 Layer A),
 * sponsored by their own paymaster through their own EntryPoint.
 *
 * Mirrors `base-contracts/deployments/baseSepolia.json` through
 * `SEPOLIA_DEPLOYMENTS`, and the SDK's `ACCOUNT_GENERATIONS`; the three move
 * together when a generation is deployed (`docs/runbooks/sepolia-deploys.md`).
 */

import type { Address } from 'viem';

import { SEPOLIA_DEPLOYMENTS } from './deployments.js';
import { ENTRY_POINT_V07, ENTRY_POINT_V09, type RelayGeneration } from '../services/userOp.js';

/** A generation the relay serves, with the WebAuthn module its accounts' genesis uses. */
export interface PlaneGeneration extends RelayGeneration {
  /** The High (WebAuthn) genesis module: the succession check derives addresses with it. */
  readonly passkeyModule: Address;
}

/** Base Sepolia's generations, current first. */
export const SEPOLIA_GENERATIONS: readonly PlaneGeneration[] = [
  {
    id: 'base-sepolia-2',
    entryPoint: ENTRY_POINT_V09,
    factory: SEPOLIA_DEPLOYMENTS.CofferdamAccountFactory4337.address,
    paymaster: SEPOLIA_DEPLOYMENTS.CofferdamRelayPaymaster.address,
    passkeyModule: SEPOLIA_DEPLOYMENTS.WebAuthnPasskeyAuthority.address,
  },
  {
    id: 'base-sepolia-1',
    entryPoint: ENTRY_POINT_V07,
    factory: SEPOLIA_DEPLOYMENTS.CofferdamAccountFactory4337V07.address,
    paymaster: SEPOLIA_DEPLOYMENTS.CofferdamPaymaster.address,
    passkeyModule: SEPOLIA_DEPLOYMENTS.WebAuthnPasskeyAuthority.address,
  },
];

/** The generation accounts are created in now. */
export function currentGeneration(generations: readonly PlaneGeneration[] = SEPOLIA_GENERATIONS): PlaneGeneration {
  const g = generations[0];
  if (!g) throw new Error('no account generation listed');
  return g;
}
