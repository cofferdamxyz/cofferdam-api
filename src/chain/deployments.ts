// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Contract deployments per chain: Base Sepolia's in full, Base mainnet's empty
 * (workspace decision 0080; `DEPLOYMENTS_BY_CHAIN` at the end).
 *
 * **Source of truth.** Vendored from
 * `base-contracts/deployments/baseSepolia.json` (this workspace),
 * which is updated by the deploy scripts in `base-contracts/scripts/`.
 *
 * Re-vendor (manually for now) when a new contract deploys. A later
 * session will auto-generate this file from the canonical JSON; for
 * Session 1 we accept the small duplication so the Worker stays
 * dependency-free with respect to the contracts package.
 */

import type { Address, Hex } from 'viem';

/**
 * The runtime code of a factory's accounts (`services/accountCode.ts`): the
 * values its paymaster holds as `ACCOUNT_CODE_HASH`, `ACCOUNT_CODE_SIZE` and
 * `MASK_OFFSETS` (uint16s packed from the low bits), derived by
 * `base-contracts/scripts/lib/paymaster.ts`.
 */
export interface AccountCode {
  /** keccak256 of the runtime code with the words at `maskOffsets` zeroed. */
  readonly hash: Hex;
  /** Bytes. */
  readonly size: number;
  /** Byte offsets of the per-account 32-byte words. */
  readonly maskOffsets: readonly number[];
}

export interface ContractDeployment {
  /** EIP-55 checksum address. */
  readonly address: Address;
  /** Tx hash of the deploy. */
  readonly txHash?: `0x${string}`;
  /** ISO-8601 timestamp when the deploy mined. */
  readonly deployedAt?: string;
  /** Deployer EOA. */
  readonly deployer?: Address;
  /**
   * Authority tier of an authority-module singleton. Mirrors the on-chain
   * `Tier` enum (`None, LowUntrusted, LowManaged, High, Partner`; decision
   * 0016 retired LowUntrusted from the module registry). Absent for
   * non-authority contracts.
   */
  readonly tier?: 'High' | 'Partner' | 'LowManaged';
  /** Authority `kind()` discriminator (e.g. `passkey`, `session`, `polis_sso`). */
  readonly kind?: string;
  /** WebAuthn authority only: whether assertions must carry the UV bit (always true). */
  readonly requireUserVerification?: boolean;
  /**
   * An account factory alone: the code its accounts run, and an earlier
   * factory's after it where this generation's modules still serve those
   * accounts. A factory without it serves no session (`chain_unsupported`).
   * `'caller_checks'` is a local fork's (`services/testRelay.ts`), whose one
   * reader, the pepper route, proves the account's origin itself.
   */
  readonly accountCodes?: readonly AccountCode[] | 'caller_checks';
}

/** Base Sepolia chain id. */
export const BASE_SEPOLIA_CHAIN_ID = 84532 as const;

/**
 * All Cofferdam-relevant contracts deployed on Base Sepolia.
 *
 * Includes the v2 identity rail (SelfAttesterRegistry + NullifierRegistry)
 * and the v2 native account-abstraction (passkey-authority) stack
 * (CofferdamAccountFactory4337 + CofferdamPaymaster + the
 * PasskeyAuthority / WebAuthnPasskeyAuthority / SessionKeyAuthority
 * singletons), against which
 * `POST /v1/session/verify-attestation?checkOnChain` resolves a session
 * attestation's passkey to an active on-chain authority.
 */
export const SEPOLIA_DEPLOYMENTS = {
  /**
   * Self.xyz Groth16 verifier for the `vc_and_disclose` circuit (21 public
   * signals, E_PASSPORT). Vendored byte-identical from
   * `self/contracts/contracts/verifiers/disclose/Verifier_vc_and_disclose.sol`.
   *
   * This is a REAL verifier: `NullifierRegistry.verifyAndBind` performs a
   * genuine Groth16 check, not a trusted attestation. It supersedes the earlier
   * `MockGroth16Verifier` (which accepted any proof) at
   * `0x442f9584BBBFC9987d7220659bA84B20Fab24136`.
   */
  Verifier_vc_and_disclose: {
    address: '0x26fBC868344AF4E99874edFd0E3756EcC2359bEb',
  },
  /**
   * Escrow factory — deploys one spot escrow per job via CREATE2
   * (`createSpotEscrow(token, policy, salt)`, the token from the factory's
   * allowlist: MockUSDC and pBRL on Sepolia; redeployed 2026-11-26, workspace
   * decision 0100 question 7). This is the entry point; individual escrows are
   * not pre-deployed.
   */
  EscrowFactory: {
    address: '0x431f869275bb0da7CF5050Ac8c87f7C7E495cB66',
  },
  /**
   * A single spot-escrow instance. NOTE: the shipped architecture is
   * CREATE2-per-job via `EscrowFactory` above, so this is *not* a singleton
   * every job routes through — it is one deployed instance (demo/reference).
   * Resolve per-job addresses with `predictSpotEscrowAddress(policy, salt)`.
   */
  CofferdamSpotEscrow: {
    address: '0x7aDB70d319262fF4660163a62868aaBa0050475f',
  },
  /**
   * v2 — allow-list of trusted Self TEE attester ECDSA addresses.
   *
   * Owner: deployer (`0x2c8A01e971d7C51B3B78f9F08c57c45584D96AB2`).
   * Sole trusted attester: `0x2dFDdE621680A270cC01E8D9D729f25a46Bdae59`, whose
   * private key is the `ATTESTER_PRIVATE_KEY` Cloudflare secret on
   * `cofferdam-attester`. Deliberately NOT the deployer key — the deployer is
   * verified `isTrustedAttester == false` so a leaked deploy key cannot mint
   * bind attestations.
   *
   * Rotation is contract-free — use `base-contracts/scripts/rotate-self-attester.ts`,
   * which does `addAttester(new)` then `removeAttester(old)` idempotently. A
   * rotation must update three places or the Worker signs unusable proofs:
   * this registry, the Cloudflare secret, and `cofferdam-attester/.dev.vars`.
   * Retired: `0x9c93145AF6b37755844C572e7F73408f3fB95c75`,
   * `0x621e5fdA698E928af5bBF825d14B92f9A0229B4a`.
   */
  SelfAttesterRegistry: {
    address: '0x8F3fF40Aa7Eb46b9AB214229D8f7833bbC47ae08',
  },
  /**
   * v2 — one-shot Self.xyz nullifier ↔ account binding. Wired to
   * `Verifier_vc_and_disclose` and `SelfAttesterRegistry` above.
   *
   * Verified on-chain at deploy time:
   *   expectedScope   = 9385173979550103756914225592429331034074493553395666193753061396908251355773
   *                     (Poseidon of `cofferdam.xyz` × `cofferdam-bind-v1`;
   *                      must equal `SelfApp.scope` in cofferdam-app)
   *   selfDestChainId = 42220 (Self's `SelfApp.chainID`, NOT Base's 84532)
   *
   * Both are immutable, so changing either means redeploying and re-binding
   * every user. `cofferdam-attester`'s `NULLIFIER_REGISTRY_ADDRESS` must match
   * this exactly or `signBind` rejects with `REGISTRY_NOT_ALLOWED`.
   *
   * v2 (2026-10-14, decision 0022): `rebind` moves a bound nullifier to a new
   * account on a fresh proof, `rebindDelay` 0 on Sepolia. v3 (same day,
   * decision 0023) keeps that surface and adds `provenNullifier` and
   * `recoveryMessageHash`, which `CofferdamAccount4337.recoverHigh` checks a
   * fresh proof against. The v1 registry
   * `0x2843F55C9E1491a6d47F65f041E68F96E3aeB3d4` is retired; its bindings were
   * not migrated, those accounts bind fresh here. v2
   * `0xC4931d4492a9E7124735dd040890BC2cc427505F` was retired before it held a
   * binding.
   */
  NullifierRegistry: {
    address: '0xF025204964A355D3125CF15Bd606B8CFc92FbDB6',
  },
  /** ERC-4337 EntryPoint v0.9, the current account generation's (workspace decision 0114, 2026-12-02). */
  EntryPoint: {
    address: '0x433709009B8330FDa32311DF1C2AFA402eD8D009',
  },
  /** ERC-4337 EntryPoint v0.7, the previous generation's (`CofferdamAccountFactory4337V07`). */
  EntryPointV07: {
    address: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
  },
  /** Mock USDC token for Base Sepolia testing. */
  MockUSDC: {
    address: '0x8c05Df95F91De2D70e0436B774fc9D1f86FF1f51',
  },
  /**
   * BRS on Base Sepolia: Pods' test token pBRL (18 decimals), not ours; only
   * Pods' staging sandbox mints it. On the escrow factory's allowlist
   * (workspace decision 0100 question 7), recorded as `BRS` in
   * `deployments/baseSepolia.json` since the redeploy of 2026-11-26.
   */
  BRS: {
    address: '0x9762f60740142cF11C0F32C6e24cd3e86016C0f2',
  },

  // ── Account layer (decisions 0016 and 0023), deployed on Base Sepolia 2026-10-14 ──
  // deploy-auth.ts from CofferdamDev, which owns both registries and the
  // paymaster on testnet. The factory pins the NullifierRegistry above,
  // `RECOVERY_DELAY` 0 and `PROBATION_PERIOD` 600 seconds. Accounts created
  // through the pre-0016 factory (`0x35CeBf87…1F3D`) and the decision 0016
  // factory of the same day (`0xC0F4EEd3…bF3E`) are orphaned, not migrated.

  /**
   * The current generation's CREATE2 factory (workspace decision 0114): EntryPoint v0.9, deployed 2026-12-02 by
   * base-contracts `deploy-account-generation.ts` from CofferdamDev; pins the NullifierRegistry above, both registries
   * below, `RECOVERY_DELAY` 0 and `PROBATION_PERIOD` 600, as the previous factory does.
   */
  CofferdamAccountFactory4337: {
    address: '0x925E02964EE5F18A05B6Ee720bD8029919A1343E',
    // This factory's account code (its CofferdamRelayPaymaster pins the same), then the previous generation's: the
    // modules are the same singletons, so sessions of the previous generation's accounts still check until they move.
    accountCodes: [
      { hash: '0xdf9e892853d3a177032ceba52501eaa2646cadf708f4aca33373e59de4b34496', size: 20687, maskOffsets: [19785, 19839] },
      { hash: '0x60d36d9c25d50ef94e52e7026774a011cec3a1e35da94dd453b6c55f35b3a644', size: 20341, maskOffsets: [19446, 19500] },
    ],
  },
  /**
   * The previous generation's factory (EntryPoint v0.7, deployed 2026-10-14): its accounts move their balances to the
   * current generation (decision 0025 Layer A), sponsored by `CofferdamPaymaster` below. Read on chain 2026-12-01:
   * every account it had deployed (7) runs the second account code above.
   */
  CofferdamAccountFactory4337V07: {
    address: '0xbfe7c71A3D423316bc8B7C40858eC6B9736847E2',
  },
  /** Authority modules an account may install (`MODULE_REGISTRY` of the factory). */
  CofferdamModuleRegistry: {
    address: '0x5b437804978116fECe00DC1c983C9aDa24d4A8Ad',
  },
  /**
   * Keys that co-sign first-High enrolment, Partner recovery and hard
   * recovery. The ceremony attester
   * `0xC912bFE0AD345035606182c23495b6883AA0934D` (cofferdam-attester
   * `signCeremony`) is listed from the constructor. This generation's
   * accounts verify the co-sign as EIP-191; the production generation's verify
   * EIP-712 with the registry as `verifyingContract` (workspace decision 0090
   * item 5). The attester's `CEREMONY_REGISTRY_ADDRESS` must equal it.
   */
  CofferdamCeremonyAttesterRegistry: {
    address: '0x44A2B59d5D39f773C2e65469e0Dd3217E53823Af',
  },
  /**
   * The previous (v0.7) generation's paymaster: sponsors only ops the plane's relayer submits for an account of
   * `CofferdamAccountFactory4337V07` (decision 0071; redeployed 2026-11-04); owner-only withdrawals (decision 0014).
   * It keeps a deposit for the moves out of that generation.
   */
  CofferdamPaymaster: {
    address: '0x706eD953bd3172D8B1B2875ccba1F3eAa1eDB548',
  },
  /**
   * The current (v0.9) generation's paymaster (workspace decision 0114 Q4), deployed 2026-12-02: owned by the test Safe
   * below from its first block, sponsoring only the relayer `0x8b5A…4176` for accounts of the current factory, under
   * 0.002 ETH an op.
   */
  CofferdamRelayPaymaster: {
    address: '0x2Bb8278ff796969c790ec72ABBA19019b0f528D7',
  },
  /**
   * High-tier platform-passkey authority (WebAuthn assertion), pinned to the
   * `cofferdam.xyz` RP. The module the RN app registers (signature scheme
   * `webauthn`); the session-attestation verifier maps `alg === 'webauthn'`
   * to this address.
   */
  WebAuthnPasskeyAuthority: {
    address: '0xd62c4deDeD3E2fEF52c8733aa1c899C7714a87C5',
    tier: 'High',
    kind: 'passkey',
    requireUserVerification: true,
  },
  /**
   * High-tier RAW P-256 passkey authority (bare `r||s` over the digest, used
   * by the software DeterministicPasskeySigner). Testnet only: mainnet does
   * not list it. The verifier maps `alg === 'p256'` to this address.
   */
  PasskeyAuthority: {
    address: '0xcc5ef249E501127fBD43c26ee4ea943aC743Af33',
    tier: 'High',
    kind: 'passkey',
  },
  /** Partner tier: the user's passkey on a partner app's RP, scoped by a `Permission`. */
  PartnerPasskeyAuthority: {
    address: '0xf1a9E1c2411DeaBA6F45630754dB1824779eC129',
    tier: 'Partner',
    kind: 'partner_passkey',
  },
  /** Managed tier: employer bridge ECDSA key (enterprise SSO / Polis), scoped by a `Permission`. */
  SessionKeyAuthorityLowManaged: {
    address: '0x7c6801603C34FEc9D13c350388f35920FdD8bb6E',
    tier: 'LowManaged',
    kind: 'polis_sso',
  },
  /**
   * The handle anchor (workspace decision 0086), deployed 2026-11-20 at block 61532195 from base-contracts
   * `9c312a1`. Listed here as the mirror of `deployments/baseSepolia.json`; the handle routes and the relay read it
   * from `HANDLE_ANCHOR_ADDRESS` in `wrangler.jsonc`, which must equal it.
   */
  CofferdamHandleAnchor: {
    address: '0x8b346614EBC7eE242eCB2Bb5F04D9CBF91ed1aA8',
    txHash: '0x6d704f856c60a347dbbe0428a01b4816a39cfb2c475d5a8b937db487fb6c56ae',
    deployer: '0x2c8A01e971d7C51B3B78f9F08c57c45584D96AB2',
  },
  /**
   * The test Safe (v1.4.1, the CofferdamDev key, threshold 1) that owns the handle anchor from its first block;
   * `CofferdamHandleAnchorSafe` in `deployments/baseSepolia.json` names the same address.
   */
  CofferdamSafe: {
    address: '0x48fDe2B5aF92BF4BE2Cc82DE71e7a87774CFF735',
  },
  /**
   * One-time account factory (workspace decisions 0059, 0063, 0083 rule 4, 0086 rule 5, 0139), deployed 2026-12-16
   * at block 72738892 pinned to EntryPoint v0.9. Mirrors `deployments/baseSepolia.json`; `ONE_TIME_FACTORY` and
   * `ONE_TIME_INIT_CODE_HASH` in `wrangler.jsonc` must match this address and its `INIT_CODE_HASH`.
   */
  CofferdamOneTimeAccountFactory: {
    address: '0x19d57AF6Dc6CBc833EBBc58a06Cc4DCBBF84F945',
    txHash: '0x6114e5350bcac728821fe567a8a2dacddea22c5fa31354bf092dd30cc90617ba',
    deployer: '0x2c8A01e971d7C51B3B78f9F08c57c45584D96AB2',
    accountCodes: [
      { hash: '0xcf01a6cafd74eddf9c4bfd9e0e0316f70a2c0e565f406791752e3f3405305733', size: 45, maskOffsets: [] },
    ],
  },
  /** Immutable `CofferdamOneTimeAccount` implementation contract every clone from the factory delegates to. */
  CofferdamOneTimeAccountImplementation: {
    address: '0x8b74E9869F9d79dED9f6c86979D1BD9fCfEC8cB1',
  },
  /**
   * `CofferdamRelayPaymaster` instance sponsoring `CofferdamOneTimeAccount` clones (`CLONE_RUNTIME_CODE_HASH`,
   * 45 bytes, `maskOffsets = []`), deployed 2026-12-16 at block 72773133; owned by the test Safe, relayer
   * `0x8b5A…4176`, 0.002 ETH max per op, funded with 0.02 ETH on EntryPoint v0.9.
   */
  CofferdamOneTimeRelayPaymaster: {
    address: '0xd23c25Ee317dB522a572Db423E2AC76c70585C9a',
    txHash: '0x8870be3aebe3d1622a8124133d5ecaf3cdf294c677ee37c36dc7bbd7b0b995df',
    deployer: '0x2c8A01e971d7C51B3B78f9F08c57c45584D96AB2',
  },
} as const satisfies Record<string, ContractDeployment>;

export type ContractName = keyof typeof SEPOLIA_DEPLOYMENTS;

/** Base mainnet chain id. */
export const BASE_MAINNET_CHAIN_ID = 8453 as const;

/** The chains the plane knows (workspace decision 0080): Base Sepolia, and Base mainnet behind a var. */
export type PlaneChainId = typeof BASE_SEPOLIA_CHAIN_ID | typeof BASE_MAINNET_CHAIN_ID;

/**
 * A contract the plane may read on some chain: today's Sepolia names, plus the
 * decision 0080 identity registry (`CofferdamIdentityRegistry`, base-contracts
 * PR #21), which takes the place of `NullifierRegistry` on mainnet.
 */
export type DeploymentName = ContractName | 'CofferdamIdentityRegistry';

/** One chain's deployments. A name a chain lacks is a path the plane refuses on that chain. */
export type ChainDeployments = Readonly<Partial<Record<DeploymentName, ContractDeployment>>>;

/**
 * Base mainnet: empty on purpose (workspace decision 0080 (2)). Today's
 * contracts never go to mainnet; the throwaway test generation `zkp-test-1`
 * (M2, live since 2026-11-15) never enters the plane's defaults, and the
 * mainnet test relay reaches it only through its own switches
 * (`services/testRelay.ts`); the production generation (M5) is deployed once,
 * by the Ledger, and owned by the Safe. Until a chain has
 * the contract a path needs, that path answers `chain_unsupported` there, with
 * the mainnet switch on or off.
 */
export const BASE_MAINNET_DEPLOYMENTS: ChainDeployments = {};

/** Every chain's deployments, by chain id. */
export const DEPLOYMENTS_BY_CHAIN: Readonly<Record<PlaneChainId, ChainDeployments>> = {
  [BASE_SEPOLIA_CHAIN_ID]: SEPOLIA_DEPLOYMENTS,
  [BASE_MAINNET_CHAIN_ID]: BASE_MAINNET_DEPLOYMENTS,
};

/**
 * The authority module a session attestation's signature scheme must resolve
 * to on a chain: `webauthn` assertions are verified by
 * `WebAuthnPasskeyAuthority`, raw `p256` signatures by the test-only
 * `PasskeyAuthority`. Null where the chain has none (mainnet has no `p256`).
 */
export function passkeyModuleFor(deployments: ChainDeployments, alg: 'webauthn' | 'p256'): Address | null {
  return deployments[alg === 'webauthn' ? 'WebAuthnPasskeyAuthority' : 'PasskeyAuthority']?.address ?? null;
}
