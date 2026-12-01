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
 * chain; the anchor's record is the row's, not frozen and with no change
 * pending; the meta-address is the record's current one, and no identity had
 * its spending key first; the address is P = S + h·G's account under the
 * configured factory; both keys signed, over the plane's own role, account,
 * anchor, person, provider, reference, mode and chains; it expires within ten
 * minutes and its nonce is taken once.
 *
 * **So it proves an address under the handle's published meta-address, and not
 * that the caller can spend from it.** No one ever proves the spending key (a
 * claim signs a meta-address, not S), so a person could publish a key they do
 * not hold, their own or a stranger's, and have a ramp pay it: the money is
 * then whoever holds that key's, or no one's. `RegisterAddress` has the same
 * gap; proving S once per meta-address closes both, and is 0086's to rule. Nor
 * does it check that h is the hash of r·V or the index unused: the SDK's signer
 * checks the first.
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

import { zeroAddress, type Address, type Hex } from 'viem';

import type { Env } from '../../env.js';
import { anchorRecordReader, CHANGE_KIND, type AnchorRecord } from '../handles/anchor.js';
import { anchorAddressOf, HANDLES_CHAIN_ID, REQUEST_MAX_AHEAD_S, skipsGate } from '../handles/config.js';
import { mapKeysOf, type MapKeys } from '../handles/mapKey.js';
import { D1HandleRegistry } from '../handles/registry.js';
import { FIXTURE_ONE_TIME_FACTORY, isRegistrationOf, oneTimeFactoryOf, splitMetaAddress, type OneTimeFactory } from '../handles/stealth.js';
import type { HandleRow } from '../handles/store.js';
import { pseudonymKey, workPseudonym } from '../work/pseudonym.js';
import { compressedKeyAddress, RAMP_ROLE, rampLinkSigner, rampPerson, readRampProof, type RampLinkMessage } from './link.js';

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
  /** The plane's row is behind the anchor: the handle's routes follow it, then the phone signs again. */
  | 'handle_behind'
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
 * the handles) has no role, and its source is `own` or `pay`. Whoever builds it:
 * - keeps the identity and the handle as these tags only, and the secrets
 *   sealed, as `watched_addresses` does (the review of 2026-11-19, M3);
 * - is handed no provider, reference, person or order, and keeps none, so it
 *   and the ramp's orders stay unjoinable;
 * - refuses an address it holds under another role or source, or as anyone's
 *   account: the first writer keeps it, and only the same identity again is true;
 * - says nothing of income: an address's class comes from what settles there.
 */
export interface RampAddressMap {
  /** Whether the address is this identity's funding address from now on; false when it is anything else's. Throws when it cannot be written. */
  link(input: RampAddress): Promise<boolean>;
}

export interface RampAddress {
  /** `MapKeys.tag('watch-identity', …)` and `('watch-handle', …)`, never the values. */
  identityTag: string;
  handleTag: string;
  address: Address;
  chainId: number;
  ephemeralPublicKey: Hex;
  sharedSecretHash: Hex;
  metaAddress: Hex;
}

export function rampAddressMapOf(_env: Env): RampAddressMap | null {
  return null;
}

export interface RampLinkDeps {
  /** The chain the handle registry and its anchor are on. */
  handlesChainId: number;
  anchor: Address | null;
  factory: OneTimeFactory | null;
  /** 0082's install proof, which a handle-scoped request needs, is waived (Sepolia staging only). */
  installProofWaived: boolean;
  identityOf(account: Address): Promise<string | null>;
  rowsOf(identity: string): Promise<HandleRow[]>;
  record(handleId: Hex): Promise<AnchorRecord>;
  /** Whether a registrar's advance of the record is queued or sent. */
  advancePending(handleId: Hex): Promise<boolean>;
  /** Whether another identity published this spending key before this one. */
  spendingKeyTaken(identity: string, spendingKey: Hex): Promise<boolean>;
  personOf(account: Address, provider: string): Promise<Hex>;
  tag: MapKeys['tag'];
  takeNonce(nonce: string, expiresAtMs: number): Promise<boolean>;
  map: RampAddressMap | null;
}

const no = (reason: RampRefusal): RampVerdict => ({ proven: false, reason });
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The statement's check, every input of it the plane's own but the proof. A throw is a failure to check, never a pass. */
export function statementVerifier(deps: RampLinkDeps): RampVerifier {
  return {
    async verify(claim) {
      const { factory, map, anchor } = deps;
      if (claim.chainId !== deps.handlesChainId || !anchor || !factory || same(factory.address, FIXTURE_ONE_TIME_FACTORY.address) || !deps.installProofWaived || !map) return no('unbuilt');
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
      // Another holding of the label is another handle; the same one, moved on chain, is a row that has not followed.
      if (record.serial !== proof.serial || same(record.owner, zeroAddress)) return no('no_handle');
      if (!same(record.owner, row.owner) || !same(record.metaAddress, row.metaAddress)) return no('handle_behind');
      if (record.pendingKind !== CHANGE_KIND.None || record.frozenUntil > nowS || (await deps.advancePending(proof.handleId))) return no('handle_changing');
      if (!same(record.metaAddress, proof.metaAddress)) return no('not_derived');
      const meta = splitMetaAddress(proof.metaAddress);
      if (!meta || (await deps.spendingKeyTaken(identity, meta.spending))) return no('not_derived');
      if (!isRegistrationOf(claim.destination, proof.metaAddress, proof.sharedSecretHash, factory)) return no('not_derived');

      const { handleSignature, ephemeralSignature, ...signed } = proof;
      const message: RampLinkMessage = {
        ...signed,
        role: RAMP_ROLE,
        account: claim.destination,
        handleChainId: deps.handlesChainId,
        anchor,
        person: await deps.personOf(claim.account, claim.provider),
        provider: claim.provider,
        providerRef: claim.providerRef,
        test: claim.test,
      };
      const ephemeral = compressedKeyAddress(proof.ephemeralPublicKey);
      // One key is not two.
      if (same(ephemeral, record.owner)) return no('bad_signature');
      if (!same(await rampLinkSigner(claim.chainId, message, handleSignature), record.owner) || !ephemeral || !same(await rampLinkSigner(claim.chainId, message, ephemeralSignature), ephemeral)) {
        return no('bad_signature');
      }
      // Taken once, and only by a statement that holds, so a stranger spends nobody's.
      if (!(await deps.takeNonce(proof.nonce, proof.expiresAt * 1000))) return no('replayed');
      const linked = await map.link({
        identityTag: await deps.tag('watch-identity', identity),
        handleTag: await deps.tag('watch-handle', proof.handleId),
        address: claim.destination,
        chainId: claim.chainId,
        ephemeralPublicKey: proof.ephemeralPublicKey,
        sharedSecretHash: proof.sharedSecretHash,
        metaAddress: proof.metaAddress,
      });
      return linked === true ? { proven: true } : no('not_derived');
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

/** The account's commitment in a provider's statement, or null without `WORK_PSEUDONYM_KEY`. */
export async function rampPersonOf(env: Pick<Env, 'WORK_PSEUDONYM_KEY'>, account: string, provider: string): Promise<Hex | null> {
  const key = pseudonymKey(env.WORK_PSEUDONYM_KEY);
  return key ? rampPerson(key, provider, await workPseudonym(key, account)) : null;
}

/** The statement's verifier from the env, or null while a part of it is missing. */
export async function statementVerifierOf(env: Env, map: RampAddressMap | null = rampAddressMapOf(env)): Promise<RampVerifier | null> {
  const keys = await mapKeysOf(env.HANDLES_MAP_KEY);
  const db = env.HANDLES_DB;
  if (!map || !keys || !db || !pseudonymKey(env.WORK_PSEUDONYM_KEY)) return null;
  const registry = new D1HandleRegistry(db);
  const anchor = anchorAddressOf(env);
  const reader = anchorRecordReader(env, anchor);
  return statementVerifier({
    handlesChainId: HANDLES_CHAIN_ID,
    anchor,
    factory: oneTimeFactoryOf(env),
    installProofWaived: skipsGate(env, 'install-proof'),
    identityOf: async (account) => registry.identityOf(await keys.tag('account', account)),
    rowsOf: (identity) => registry.rowsOf(identity),
    record: async (handleId) => {
      if (!reader) throw new Error('anchor unconfigured');
      return reader(handleId);
    },
    advancePending: (handleId) => registry.advancePending(handleId),
    spendingKeyTaken: (identity, spendingKey) => registry.spendingKeyTaken(identity, spendingKey),
    personOf: async (account, provider) => {
      const person = await rampPersonOf(env, account, provider);
      if (!person) throw new Error('pseudonym key unprovisioned');
      return person;
    },
    takeNonce: (nonce, expiresAtMs) => registry.takeNonce(nonce, expiresAtMs),
    tag: (domain, value) => keys.tag(domain, value),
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
