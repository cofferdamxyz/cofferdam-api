// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * POST /v1/handles/succession — the handles map follows an account to its
 * successor in the current generation (workspace decisions 0025 Layer A and
 * 0114, Q2).
 *
 *   Body: `{ statement, signature }`: `@cofferdam/sdk` `serializeSuccession`
 *   of the statement `NativeAccountProvider.signSuccession` signs, and that
 *   signature (the previous account's ERC-1271 form).
 *   200 { ok: true, result: 'moved' | 'already' | 'no_identity' }
 *
 * The statement is self-authenticating (`services/succession.ts` checks it on
 * Base), so there is no session: the successor may not be deployed yet. The
 * app posts it right after the move, before the new account calls any handle
 * route; a new account that already minted an identity holding a handle keeps
 * it (`successor_taken`, 409).
 *
 * Errors: 400 bad_request | no_previous_generation | stale |
 * not_current_generation | not_a_high (also an address with no account, or an
 * unknown authority) | bad_signature | not_same_genesis, 409 successor_taken,
 * 409 succession_conflict (either account is in another succession), 429 rate_limited,
 * 503 chain_unavailable | succession_unavailable | succession_store_unprovisioned | handles_db_unavailable |
 * handles_db_unprovisioned | handles_map_key_unprovisioned.
 *
 * The global brake and the per-IP ceiling run first; the account's own bucket,
 * `handles-succession:<previous>` (apart from the handle writes' bucket, so a
 * stranger's junk statements never spend the account's), only once the
 * statement checks.
 */

import { Hono } from 'hono';
import { getAddress, isAddress, type Address, type Hex } from 'viem';

import { getBaseSepoliaClient } from '../chain/client.js';
import { DEFAULT_BASE_SEPOLIA_RPC_URL } from '../chain/chains.js';
import { BASE_SEPOLIA_CHAIN_ID } from '../chain/deployments.js';
import { SEPOLIA_GENERATIONS, type PlaneGeneration } from '../chain/generations.js';
import type { Env } from '../env.js';
import { forgetRoots, successionPortOf, type AccountSuccessionPort } from '../services/accountSuccession.js';
import { D1HandleRegistry } from '../services/handles/registry.js';
import { mapKeysOf } from '../services/handles/mapKey.js';
import { ERC1271_MAGIC, SuccessionError, checkSuccession, parseSuccessionBody, type SuccessionChain } from '../services/succession.js';

const ABI = [
  {
    type: 'function',
    name: 'getAuthority',
    stateMutability: 'view',
    inputs: [{ name: 'authorityId', type: 'uint256' }],
    outputs: [
      { name: 'module', type: 'address' },
      { name: 'tier', type: 'uint8' },
      { name: 'active', type: 'bool' },
      { name: 'config', type: 'bytes' },
    ],
  },
  {
    type: 'function',
    name: 'isValidSignature',
    stateMutability: 'view',
    inputs: [
      { name: 'digest', type: 'bytes32' },
      { name: 'sig', type: 'bytes' },
    ],
    outputs: [{ name: '', type: 'bytes4' }],
  },
  {
    type: 'function',
    name: 'getAddress',
    stateMutability: 'view',
    inputs: [
      { name: 'initialModule', type: 'address' },
      { name: 'initialConfig', type: 'bytes' },
      {
        name: 'initialPermission',
        type: 'tuple',
        components: [
          { name: 'targets', type: 'address[]' },
          { name: 'selectors', type: 'bytes4[]' },
          { name: 'codeHashes', type: 'bytes32[]' },
          { name: 'codeSelectors', type: 'bytes4[]' },
          { name: 'valueCap', type: 'uint256' },
          { name: 'expiry', type: 'uint48' },
        ],
      },
      { name: 'salt', type: 'bytes32' },
    ],
    outputs: [{ name: '', type: 'address' }],
  },
] as const;

const NO_PERMISSION = { targets: [], selectors: [], codeHashes: [], codeSelectors: [], valueCap: 0n, expiry: 0 } as const;

/** A read that the chain answered with a refusal (a revert, or an address with no code), not a node failure. */
function refused(err: unknown): boolean {
  return err instanceof Error && /revert|returned no data|zero data/i.test(err.message);
}

/** Base Sepolia through viem: the reads `checkSuccession` makes. */
export function rpcSuccessionChain(env: Env): SuccessionChain {
  const client = getBaseSepoliaClient(env.BASE_SEPOLIA_RPC_URL ?? DEFAULT_BASE_SEPOLIA_RPC_URL);
  return {
    async authority(account, authorityId) {
      try {
        const [module, tier, active, config] = await client.readContract({ address: account, abi: ABI, functionName: 'getAuthority', args: [authorityId] });
        return { module, tier, active, config };
      } catch (err) {
        // No account there, or no such authority: not a High, never a retry.
        if (refused(err)) return { module: '0x0000000000000000000000000000000000000000', tier: 0, active: false, config: '0x' };
        throw err;
      }
    },
    async isValidSignature(account, digest, signature) {
      try {
        const magic = await client.readContract({ address: account, abi: ABI, functionName: 'isValidSignature', args: [digest, signature] });
        return magic.toLowerCase() === ERC1271_MAGIC;
      } catch (err) {
        // A revert (a malformed signature) is a refusal; a node error is not.
        if (refused(err)) return false;
        throw err;
      }
    },
    async derive(factory, module, config, salt) {
      return client.readContract({ address: factory, abi: ABI, functionName: 'getAddress', args: [module, config, NO_PERMISSION, salt] });
    },
  };
}

export interface HandlesSuccessionDeps {
  now(): number;
  chain(env: Env): SuccessionChain;
  registry(env: Env): D1HandleRegistry | null;
  /** The account successions (`services/accountSuccession.ts`), or null when `ACCOUNT_SUCCESSION_DO` is unbound. */
  successions(env: Env): AccountSuccessionPort | null;
  generations: readonly PlaneGeneration[];
}

export const defaultHandlesSuccessionDeps: HandlesSuccessionDeps = {
  now: () => Date.now(),
  chain: rpcSuccessionChain,
  registry: (env) => (env.HANDLES_DB ? new D1HandleRegistry(env.HANDLES_DB) : null),
  successions: successionPortOf,
  generations: SEPOLIA_GENERATIONS,
};

async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    return !(await rl.limit({ key })).success;
  } catch {
    return false;
  }
}

const STATUS = {
  bad_request: 400,
  no_previous_generation: 400,
  stale: 400,
  not_current_generation: 400,
  not_a_high: 400,
  bad_signature: 400,
  not_same_genesis: 400,
  chain_unavailable: 503,
} as const satisfies Record<SuccessionError['code'], number>;

export function createHandlesSuccessionRoutes(deps: HandlesSuccessionDeps = defaultHandlesSuccessionDeps) {
  const routes = new Hono<{ Bindings: Env }>();
  routes.post('/succession', async (c) => {
    if (await overLimit(c.env.HANDLES_GLOBAL_RL, 'handles-write:global')) return c.json({ ok: false, error: 'rate_limited' }, 429);
    const ip = c.req.header('cf-connecting-ip');
    if (ip && (await overLimit(c.env.HANDLES_IP_RL, `handles-write-ip:${ip}`))) return c.json({ ok: false, error: 'rate_limited' }, 429);
    try {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        throw new SuccessionError('bad_request', 'Invalid JSON body');
      }
      const { statement, signature } = parseSuccessionBody(body);
      const registry = deps.registry(c.env);
      if (!registry) return c.json({ ok: false, error: 'handles_db_unprovisioned' }, 503);
      const keys = await mapKeysOf(c.env.HANDLES_MAP_KEY);
      if (!keys) return c.json({ ok: false, error: 'handles_map_key_unprovisioned' }, 503);
      const from = await checkSuccession(
        deps.chain(c.env),
        deps.generations,
        BASE_SEPOLIA_CHAIN_ID,
        statement,
        signature as Hex,
        Math.floor(deps.now() / 1000),
      );
      if (await overLimit(c.env.HANDLES_ACCOUNT_RL, `handles-succession:${statement.previous.toLowerCase()}`)) {
        return c.json({ ok: false, error: 'rate_limited' }, 429);
      }
      // The succession first: the account root every other record keys on (decision 0114). Written once; a repeat
      // answers `already`, a second successor for one account `conflict`.
      const successions = deps.successions(c.env);
      if (!successions) return c.json({ ok: false, error: 'succession_store_unprovisioned' }, 503);
      let recorded;
      try {
        recorded = await successions.record(statement.previous, statement.successor, deps.now());
      } catch (err) {
        console.warn(JSON.stringify({ event: 'account_succession', error: err instanceof Error ? err.name : typeof err }));
        return c.json({ ok: false, error: 'succession_unavailable' }, 503);
      }
      if (recorded === 'conflict') {
        return c.json({ ok: false, error: 'succession_conflict', message: 'one of the accounts is already in another succession' }, 409);
      }
      forgetRoots();
      let result;
      try {
        result = await registry.succeed(
          await keys.tag('account', statement.previous as Address),
          await keys.tag('account', statement.successor as Address),
        );
      } catch (err) {
        console.warn(JSON.stringify({ event: 'handles_succession', error: err instanceof Error ? err.name : typeof err }));
        return c.json({ ok: false, error: 'handles_db_unavailable' }, 503);
      }
      console.log(JSON.stringify({ event: 'handles_succession', from: from.id, recorded, result }));
      if (result === 'successor_taken') {
        return c.json({ ok: false, error: 'successor_taken', message: 'the new account already holds a handle of its own', recorded }, 409);
      }
      return c.json({ ok: true, result, recorded });
    } catch (err) {
      if (err instanceof SuccessionError) return c.json({ ok: false, error: err.code, message: err.message }, STATUS[err.code]);
      throw err;
    }
  });
  /**
   * GET /v1/handles/succession/:account → `{ ok, successor }`: the account that
   * succeeds `:account`, or null. Public: the move between them is a public
   * transfer on Base. A linked phone, whose record pins its old account, asks
   * it and then checks on Base that its own passkey is an authority of the
   * successor before it follows.
   */
  routes.get('/succession/:account', async (c) => {
    if (await overLimit(c.env.HANDLES_GLOBAL_RL, 'handles-read:global')) return c.json({ ok: false, error: 'rate_limited' }, 429);
    const ip = c.req.header('cf-connecting-ip');
    if (ip && (await overLimit(c.env.HANDLES_IP_RL, `handles-read-ip:${ip}`))) return c.json({ ok: false, error: 'rate_limited' }, 429);
    const account = c.req.param('account');
    if (!isAddress(account, { strict: false })) return c.json({ ok: false, error: 'bad_request' }, 400);
    const successions = deps.successions(c.env);
    if (!successions) return c.json({ ok: false, error: 'succession_store_unprovisioned' }, 503);
    try {
      const successor = await successions.successorOf(account);
      return c.json({ ok: true, successor: successor ? getAddress(successor) : null });
    } catch {
      return c.json({ ok: false, error: 'succession_unavailable' }, 503);
    }
  });

  return routes;
}

export const handlesSuccessionRoutes = createHandlesSuccessionRoutes();
