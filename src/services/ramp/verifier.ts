// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a ramp's destination is the caller's (workspace decision 0100 rule
 * 5), for any ramp: the check `onramp/destination.ts` stands on. It is the only
 * check on where the money goes, since a session and its proof do not cover the
 * body.
 *
 * **The statement** (`link.ts`), for a self-derived one-time address. What the
 * plane checks: the handle is the session account's identity's, active and on
 * chain, and the anchor's record is the same owner and serial, not frozen and
 * with no change pending; the meta-address is the record's current one; the
 * address is P = S + h·G's account under the configured factory; both keys
 * signed, over the plane's own account, person, provider, reference and chain;
 * it expires within ten minutes and its nonce is taken once. What it cannot
 * check: that h is the hash of r·V, and that the address is at the next unused
 * index. Neither lets anyone but the owner of the spending key move the money.
 *
 * **It is shut today**, in every environment: the handle registry is Base
 * Sepolia's while a ramp pays on Base, no one-time factory is configured (the
 * fixture's is refused: an account under it can never be spent from), and the
 * address map takes no ramp address (`RampAddressMap`).
 *
 * **The staging lane** (rule 5's build order: "the Sepolia lane may use the
 * canonical account for testing only"): with `RAMP_CANONICAL_TEST="true"`,
 * under development or staging only, a test order may name the session's own
 * account, and the slow session is the proof. It tells the provider that
 * account's address, so only test accounts belong in it.
 */

import type { Address, Hex } from 'viem';

import type { Env } from '../../env.js';
import type { AnchorRecord } from '../handles/anchor.js';
import { anchorAddressOf, HANDLES_CHAIN_ID, REQUEST_MAX_AHEAD_S, skipsGate } from '../handles/config.js';
import { CHANGE_KIND, rpcAnchorChain } from '../handles/anchor.js';
import { mapKeysOf } from '../handles/mapKey.js';
import { D1HandleRegistry } from '../handles/registry.js';
import { FIXTURE_ONE_TIME_FACTORY, isRegistrationOf, oneTimeFactoryOf, type OneTimeFactory } from '../handles/stealth.js';
import type { HandleRow } from '../handles/store.js';
import { pseudonymKey, workPseudonym } from '../work/pseudonym.js';
import { compressedKeyAddress, rampLinkSigner, rampPerson, readRampProof, type RampLinkMessage } from './link.js';

export interface RampClaim {
  provider: string;
  /** The reference as sent to the provider, so a test one never proves a live order. */
  providerRef: string;
  /** The session's account. */
  account: Address;
  destination: Address;
  /** The chain the money lands on. */
  chainId: number;
  /** Whether the order charges nobody. */
  test: boolean;
  /** As the phone sent it. */
  proof: unknown;
  /** Milliseconds. */
  now: number;
}

export type RampRefusal =
  | 'no_proof'
  | 'expired'
  | 'no_handle'
  | 'handle_changing'
  | 'not_derived'
  | 'bad_signature'
  | 'replayed'
  /** The lane cannot verify anything yet: the chain, the factory, the install proof or the address map. */
  | 'unbuilt';

export type RampVerdict = { proven: true } | { proven: false; reason: RampRefusal };

export interface RampVerifier {
  verify(claim: RampClaim): Promise<RampVerdict>;
}

/**
 * Where a proven address is written: decision 0083 R10's map, with role
 * `funding` and source `ramp`. Unbuilt: `watched_addresses` (migration 0002 of
 * the handles) has no role, and its source is `own` or `pay`.
 */
export interface RampAddressMap {
  /** Whether the address is this identity's from now on; false when another's. Throws when it cannot be written. */
  link(input: { identity: string; handleId: Hex; address: Address; message: RampLinkMessage; chainId: number }): Promise<boolean>;
}

export function rampAddressMapOf(_env: Env): RampAddressMap | null {
  return null;
}

export interface RampLinkDeps {
  /** The chain the handle registry and its anchor are on. */
  handlesChainId: number;
  factory: OneTimeFactory | null;
  /** 0082's install proof, which a handle-scoped request needs, is waived (Sepolia staging only). */
  installProofWaived: boolean;
  identityOf(account: Address): Promise<string | null>;
  rowsOf(identity: string): Promise<HandleRow[]>;
  record(handleId: Hex): Promise<AnchorRecord>;
  personOf(account: Address): Promise<Hex>;
  takeNonce(nonce: string, expiresAtMs: number): Promise<boolean>;
  map: RampAddressMap | null;
}

const no = (reason: RampRefusal): RampVerdict => ({ proven: false, reason });
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The statement's check, every input of it the plane's own but the proof. A throw is a failure to check, never a pass. */
export function statementVerifier(deps: RampLinkDeps): RampVerifier {
  return {
    async verify(claim) {
      const { factory, map } = deps;
      if (claim.chainId !== deps.handlesChainId || !factory || same(factory.address, FIXTURE_ONE_TIME_FACTORY.address) || !deps.installProofWaived || !map) return no('unbuilt');
      const proof = readRampProof(claim.proof);
      if (!proof) return no('no_proof');
      const nowS = Math.floor(claim.now / 1000);
      if (proof.expiresAt <= nowS || proof.expiresAt > nowS + REQUEST_MAX_AHEAD_S) return no('expired');
      // Never the canonical account, whatever a proof says (decision 0059).
      if (same(claim.destination, claim.account)) return no('not_derived');

      const identity = await deps.identityOf(claim.account);
      const row = identity ? (await deps.rowsOf(identity)).find((r) => same(r.handleId, proof.handleId)) : undefined;
      if (!identity || !row || row.identity !== identity || row.state !== 'active' || !row.onchain || row.serial !== proof.serial || !row.owner) return no('no_handle');
      const record = await deps.record(proof.handleId);
      if (!same(record.owner, row.owner) || record.serial !== proof.serial) return no('no_handle');
      if (record.pendingKind !== CHANGE_KIND.None || record.frozenUntil > nowS) return no('handle_changing');
      if (!same(record.metaAddress, proof.metaAddress)) return no('not_derived');
      if (!isRegistrationOf(claim.destination, proof.metaAddress, proof.sharedSecretHash, factory)) return no('not_derived');

      const { handleSignature, ephemeralSignature, ...signed } = proof;
      const message: RampLinkMessage = { ...signed, account: claim.destination, person: await deps.personOf(claim.account), provider: claim.provider, providerRef: claim.providerRef };
      const ephemeral = compressedKeyAddress(proof.ephemeralPublicKey);
      if (!same(await rampLinkSigner(claim.chainId, message, handleSignature), record.owner) || !ephemeral || !same(await rampLinkSigner(claim.chainId, message, ephemeralSignature), ephemeral)) {
        return no('bad_signature');
      }
      // Taken once, and only by a statement that holds, so a stranger spends nobody's.
      if (!(await deps.takeNonce(proof.nonce, proof.expiresAt * 1000))) return no('replayed');
      return (await map.link({ identity, handleId: proof.handleId, address: claim.destination, message, chainId: claim.chainId })) === true ? { proven: true } : no('not_derived');
    },
  };
}

/** Whether the staging lane is on: the flag, and an environment it is allowed in. */
export function canonicalTestLane(env: Pick<Env, 'ENVIRONMENT' | 'RAMP_CANONICAL_TEST'>): boolean {
  return env.RAMP_CANONICAL_TEST === 'true' && (env.ENVIRONMENT === 'development' || env.ENVIRONMENT === 'staging');
}

/** Whether a claim is the staging lane's: a test order to the session's own account, with no proof beside it. */
export function isCanonicalTest(env: Pick<Env, 'ENVIRONMENT' | 'RAMP_CANONICAL_TEST'>, claim: RampClaim): boolean {
  return canonicalTestLane(env) && claim.test && same(claim.destination, claim.account) && claim.proof === undefined;
}

/** The account's commitment in the statement, or null without `WORK_PSEUDONYM_KEY`. */
export async function rampPersonOf(env: Pick<Env, 'WORK_PSEUDONYM_KEY'>, account: string): Promise<Hex | null> {
  const key = pseudonymKey(env.WORK_PSEUDONYM_KEY);
  return key ? rampPerson(await workPseudonym(key, account)) : null;
}

/** The statement's verifier from the env, or null while a part of it is missing. */
async function statementVerifierOf(env: Env): Promise<RampVerifier | null> {
  const map = rampAddressMapOf(env);
  const keys = await mapKeysOf(env.HANDLES_MAP_KEY);
  const db = env.HANDLES_DB;
  if (!map || !keys || !db || !pseudonymKey(env.WORK_PSEUDONYM_KEY)) return null;
  const registry = new D1HandleRegistry(db);
  return statementVerifier({
    handlesChainId: HANDLES_CHAIN_ID,
    factory: oneTimeFactoryOf(env),
    installProofWaived: skipsGate(env, 'install-proof'),
    identityOf: async (account) => registry.identityOf(await keys.tag('account', account)),
    rowsOf: (identity) => registry.rowsOf(identity),
    record: async (handleId) => {
      const chain = rpcAnchorChain(env, anchorAddressOf(env));
      if (!chain) throw new Error('anchor unconfigured');
      return chain.record(handleId);
    },
    personOf: async (account) => {
      const person = await rampPersonOf(env, account);
      if (!person) throw new Error('pseudonym key unprovisioned');
      return person;
    },
    takeNonce: (nonce, expiresAtMs) => registry.takeNonce(nonce, expiresAtMs),
    map,
  });
}

/** Every lane this deployment has, or null when it has none: the route then refuses before anything else. */
export async function rampVerifierOf(env: Env): Promise<RampVerifier | null> {
  const statement = await statementVerifierOf(env);
  const canonical = canonicalTestLane(env);
  if (!statement && !canonical) return null;
  return {
    verify(claim) {
      if (isCanonicalTest(env, claim)) return Promise.resolve({ proven: true });
      return statement ? statement.verify(claim) : Promise.resolve(no('unbuilt'));
    },
  };
}
