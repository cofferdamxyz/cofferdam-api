// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Activity service — ERC-20 Transfer events of one activity token for a wallet
 * address. The routes take the token by address (`token=0x…`, the coin the
 * app's revolver is on, workspace decision 0100 question 7); the plane serves
 * only the tokens of `ACTIVITY_TOKENS`, and the chain's first entry (USDC) when
 * none is named.
 *
 * - Base Sepolia (84532): for a webhook-fed token (`webhookFed`, MockUSDC
 *   today), the plane's own record, fed by a Coinbase Developer Platform
 *   onchain webhook (`activityStore.ts`, workspace decision 0032), once
 *   `ACTIVITY_INDEX_FROM_BLOCK` and the `ACTIVITY_DO` binding are set. Blocks
 *   older than the subscription, every request while the store is off, and
 *   every token no webhook feeds (pBRL) come from chunked `eth_getLogs` scans
 *   (`activityScan.ts`): the public node caps one call at 201 blocks, so scans
 *   run in 200-block chunks within a per-request call budget. SQD Portal's
 *   base-sepolia dataset is not real-time, so it cannot serve recent testnet
 *   activity.
 * - Base Mainnet (8453): SQD Portal Stream API (real-time dataset, 7-day
 *   lookback). The public Portal is rate-limited; a configured API key is
 *   sent as a Bearer token for paid access;
 *   on 429/529/502/503 or a network failure the same query runs as a chunked
 *   RPC scan (on BASE_RPC_URL when mainnet is enabled), and Portal is skipped
 *   for `Retry-After`.
 *
 * RPC refusals surface as errors (502 on the route), never as an empty list,
 * so the app keeps its cache instead of showing no activity.
 */

import { createPublicClient, http, parseAbiItem } from 'viem';
import { base, baseSepolia } from 'viem/chains';

import {
  MAX_LOG_CALLS,
  PUBLIC_LOG_RANGE,
  scanBackward,
  scanForwardHasTransfer,
  type LogReader,
  type TransferLog,
} from './activityScan.js';
import type { ActivityStore, StoredTransfer } from './activityStore.js';
import { SEPOLIA_DEPLOYMENTS } from '../chain/deployments.js';

/** A token the activity routes report on. */
export interface ActivityToken {
  symbol: string;
  /** EIP-55 address. */
  address: `0x${string}`;
  /** The token's on-chain decimals; `valueFormatted` divides by 10^decimals. */
  decimals: number;
  /**
   * Whether the CDP webhook feeds the `ActivityDO` store with this token's
   * transfers. Only such a token is read from the store; any other is scanned.
   * Flip it only once the webhook's subscription filters on the contract too.
   */
  webhookFed?: boolean;
}

/**
 * The tokens the activity routes serve, per chain; the first is the default
 * (USDC), served when a request names no token. A table rather than any
 * address a caller sends: the plane never scans arbitrary contracts. Adding a
 * token is one line here (the app's own table is cofferdam-app
 * `src/lib/tokens.ts`).
 */
export const ACTIVITY_TOKENS: Readonly<Record<number, readonly ActivityToken[]>> = {
  84532: [
    // MockUSDC (base-contracts/deployments/baseSepolia.json), fed by the CDP webhook.
    { symbol: 'USDC', address: SEPOLIA_DEPLOYMENTS.MockUSDC.address, decimals: 6, webhookFed: true },
    // Pods' pBRL, BRS's stand-in on Base Sepolia (18 decimals), fed by its own CDP subscription (the founder,
    // 2026-11-26). Both subscriptions are created together, so ACTIVITY_INDEX_FROM_BLOCK covers both.
    { symbol: 'pBRL', address: '0x9762f60740142cF11C0F32C6e24cd3e86016C0f2', decimals: 18, webhookFed: true },
  ],
  8453: [
    // Native Circle USDC.
    { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
    // BRS, Nora's Brazilian real stablecoin.
    { symbol: 'BRS', address: '0x0000006238e3C7797Ae71827da303560bae1B125', decimals: 6 },
  ],
};

/** The default token of a chain (USDC); an unknown chain falls back to Base Sepolia's, as before tokens. */
export function defaultActivityToken(chainId: number): ActivityToken {
  return ACTIVITY_TOKENS[chainId]?.[0] ?? ACTIVITY_TOKENS[84532]![0]!;
}

/** The table's token at `address` on `chainId` (any case), or null when the plane does not serve it. */
export function findActivityToken(chainId: number, address: string): ActivityToken | null {
  const wanted = address.toLowerCase();
  return ACTIVITY_TOKENS[chainId]?.find((t) => t.address.toLowerCase() === wanted) ?? null;
}

/** Whether the CDP webhook's transfers of `address` on `chainId` belong in the store. */
export function isWebhookFedToken(chainId: number, address: string): boolean {
  return findActivityToken(chainId, address)?.webhookFed === true;
}

/** Chains whose activity the webhook-fed store records: those with a webhook-fed token. */
export const STORE_CHAINS = new Set(
  Object.entries(ACTIVITY_TOKENS)
    .filter(([, tokens]) => tokens.some((t) => t.webhookFed))
    .map(([chainId]) => Number(chainId)),
);

/** Whether a request for `token` reads the store (a webhook-fed token, the store bound and indexing). */
function readsStore(chainId: number, token: ActivityToken, opts: ActivityOptions): boolean {
  return STORE_CHAINS.has(chainId) && token.webhookFed === true && opts.store != null && opts.indexFromBlock != null;
}

/** ERC-20 Transfer event signature: keccak256("Transfer(address,address,uint256)"). */
const TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** Default lookback window in seconds (7 days). */
const LOOKBACK_SECONDS = 7 * 24 * 60 * 60;
const MAX_RESULTS = 50;

/** Portal dataset slugs per chain; the default URL and the override check derive from them. */
const PORTAL_DATASETS: Record<number, string> = {
  84532: 'base-sepolia',
  8453: 'base-mainnet',
};

/** Default Portal base URLs per chain. */
const DEFAULT_PORTAL_URLS: Record<number, string> = Object.fromEntries(
  Object.entries(PORTAL_DATASETS).map(([chainId, slug]) => [chainId, `https://portal.sqd.dev/datasets/${slug}`]),
);

/** Chain IDs that use the RPC fallback (Portal not real-time). */
const RPC_FALLBACK_CHAINS = new Set([84532]);

/**
 * The Portal URL for a chain. `SQD_PORTAL_URL` overrides the default only for
 * the chain whose dataset it names (`…/datasets/base-mainnet` serves 8453 and
 * nothing else), so a Sepolia value in the deployment can never send a
 * `chainId=8453` request to the Sepolia dataset. Exported for its tests.
 */
export function portalUrlFor(chainId: number, override?: string): string {
  const slug = PORTAL_DATASETS[chainId];
  if (override && slug && override.includes(`/${slug}`)) return override;
  return DEFAULT_PORTAL_URLS[chainId] || DEFAULT_PORTAL_URLS[84532]!;
}

/** Portal refused for capacity or availability; the caller falls back to RPC. */
class PortalUnavailableError extends Error {}

/** `rate_limit_error` (429/529) and `availability_error` (502/503) are retryable; the rest are not. */
const PORTAL_RETRYABLE_STATUSES = new Set([429, 502, 503, 529]);
const PORTAL_DEFAULT_BACKOFF_SECONDS = 5;

/** Per-isolate circuit breaker: skip Portal until `Retry-After` has elapsed. */
let portalBackoffUntil = 0;

async function portalFetch(url: string, init?: RequestInit, apiKey?: string): Promise<Response> {
  if (Date.now() < portalBackoffUntil) {
    throw new PortalUnavailableError('Portal backoff active');
  }
  let res: Response;
  try {
    const headers = new Headers(init?.headers);
    if (apiKey) headers.set('Authorization', `Bearer ${apiKey}`);
    res = await fetch(url, { ...init, headers });
  } catch {
    throw new PortalUnavailableError('Portal transport unavailable');
  }
  if (PORTAL_RETRYABLE_STATUSES.has(res.status)) {
    const retryAfter = Number(res.headers.get('Retry-After'));
    const seconds = retryAfter > 0 ? retryAfter : PORTAL_DEFAULT_BACKOFF_SECONDS;
    portalBackoffUntil = Date.now() + seconds * 1000;
    throw new PortalUnavailableError(`Portal HTTP ${res.status}`);
  }
  return res;
}

/** Run a Portal query; on capacity/availability refusal run the RPC equivalent instead. */
async function withRpcFallback<T>(portal: () => Promise<T>, rpc: () => Promise<T>): Promise<T> {
  try {
    return await portal();
  } catch (err) {
    if (!(err instanceof PortalUnavailableError)) throw err;
    console.warn('activity: Portal unavailable; falling back to RPC');
    return rpc();
  }
}

export interface ActivityTx {
  hash: string;
  direction: 'in' | 'out';
  from: string;
  to: string;
  value: string;
  valueFormatted: number;
  tokenAddress: string;
  blockNumber: number;
  timestamp: number;
  logIndex: number;
}

/** Result of getActivity: txs + cursor for pagination. */
export interface ActivityResult {
  transactions: ActivityTx[];
  /** Pass as `toBlock` for the next (older) page; null when there is nothing older. */
  cursor: number | null;
  /** Newest block the answer covers; the app keeps it as its next `sinceBlock`. */
  headBlock?: number;
}

/** Options shared by the activity reads. */
export interface ActivityOptions {
  /** RPC endpoint for the chain (Sepolia override or configured per-chain URL). */
  rpcUrl?: string;
  /** Secret SQD Portal credential for mainnet; never logged or returned. */
  portalApiKey?: string;
  /** Inclusive block span per `eth_getLogs` call (default 200, the public node's cap). */
  logRange?: number;
  /** Webhook-fed store, used for `STORE_CHAINS` when `indexFromBlock` is set. */
  store?: ActivityStore;
  /** First block the store is complete from (the subscription's start). */
  indexFromBlock?: number;
  /** The token to report on (an `ACTIVITY_TOKENS` entry); the chain's default when absent. */
  token?: ActivityToken;
  /** A log reader in place of viem's over `rpcUrl` (the tests'). */
  logReader?: (token: ActivityToken) => LogReader;
}

function toActivityTx(
  t: { hash: string; logIndex: number; blockNumber: number; timestamp: number; from: string; to: string; value: bigint | string },
  addr: string,
  token: ActivityToken,
): ActivityTx {
  const value = BigInt(t.value);
  return {
    hash: t.hash,
    direction: t.from === addr ? 'out' : 'in',
    from: t.from,
    to: t.to,
    value: value.toString(),
    valueFormatted: Number(value) / 10 ** token.decimals,
    tokenAddress: token.address.toLowerCase(),
    blockNumber: t.blockNumber,
    timestamp: t.timestamp,
    logIndex: t.logIndex,
  };
}

const TRANSFER_EVENT = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

/**
 * The log reader for `token`: the tests' when given, else viem over the chain's RPC. Exported for `my_payments`
 * (`tools/run/personSources.ts`), which scans what the record lacks with the same reader and scan helpers.
 */
export function readerFor(chainId: number, token: ActivityToken, opts: ActivityOptions): LogReader {
  return opts.logReader ? opts.logReader(token) : viemReader(chainId, opts.rpcUrl, token);
}

/** A `LogReader` over viem for one token contract. */
function viemReader(chainId: number, rpcUrl: string | undefined, token: ActivityToken): LogReader {
  const client = createPublicClient({ chain: chainId === 8453 ? base : baseSepolia, transport: http(rpcUrl) });
  return {
    head: async () => Number(await client.getBlockNumber()),
    blockTimestamp: async (block) => Number((await client.getBlock({ blockNumber: BigInt(block) })).timestamp),
    transfers: async (fromBlock, toBlock): Promise<TransferLog[]> => {
      const logs = await client.getLogs({
        address: token.address,
        event: TRANSFER_EVENT,
        fromBlock: BigInt(fromBlock),
        toBlock: BigInt(toBlock),
      });
      const out: TransferLog[] = [];
      for (const log of logs) {
        if (!log.args.from || !log.args.to || log.args.value == null || !log.transactionHash) continue;
        // Base logs carry `blockTimestamp` (an OP Stack extension); older nodes may not.
        const ts = (log as { blockTimestamp?: bigint | string }).blockTimestamp;
        out.push({
          hash: log.transactionHash,
          logIndex: Number(log.logIndex ?? 0),
          blockNumber: Number(log.blockNumber ?? 0),
          timestamp: ts != null ? Number(BigInt(ts)) : 0,
          from: log.args.from.toLowerCase(),
          to: log.args.to.toLowerCase(),
          value: log.args.value,
        });
      }
      return out;
    },
  };
}

/** Parsed Portal block response (NDJSON, one per line). */
interface PortalBlock {
  header: { number: number; timestamp: number };
  logs?: Array<{
    address: string;
    topics: string[];
    data: string;
    logIndex: number;
    transactionHash: string;
  }>;
}

/** Pad a 20-byte address to a 32-byte topic (left-padded with zeros). */
function padAddressToTopic(addr: string): string {
  return '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
}

/** Resolve a Unix timestamp (seconds) to a block number via Portal.
 * If the dataset hasn't indexed up to the requested timestamp (e.g. archival-
 * only datasets that lag behind chain head), retries with progressively older
 * timestamps before falling back to genesis. */
async function resolveBlockAtTimestamp(
  portalBase: string,
  timestamp: number,
  apiKey?: string,
): Promise<number> {
  // Try the requested timestamp, then step back in 7-day increments.
  for (let attempt = 0; attempt < 4; attempt++) {
    const ts = timestamp - attempt * LOOKBACK_SECONDS;
    const res = await portalFetch(`${portalBase}/timestamps/${ts}/block`, undefined, apiKey);
    if (res.ok) {
      const data = (await res.json()) as { block_number: number };
      return data.block_number;
    }
    if (res.status !== 404) {
      throw new Error(`Portal timestamp resolve HTTP ${res.status}`);
    }
    // 404 → dataset hasn't reached this timestamp, try older.
  }
  // All attempts failed — scan from genesis.
  return 0;
}

export interface ActivityCheckResult {
  hasNew: boolean;
  latestBlock: number;
}

/**
 * Lightweight check for new ERC-20 Transfer events since a given block.
 * Queries Portal with minimal fields (block number only) from `sinceBlock + 1`
 * to head. Returns whether any new txs exist and the latest block seen.
 *
 * Used by the app for reconciliation: if no new txs, the app serves from its
 * local AsyncStorage cache instead of fetching the full activity list.
 */
export async function checkActivity(
  portalUrl: string | undefined,
  address: string,
  sinceBlock: number,
  chainId: number = 84532,
  opts: ActivityOptions = {},
): Promise<ActivityCheckResult> {
  const token = opts.token ?? defaultActivityToken(chainId);
  if (readsStore(chainId, token, opts)) {
    const latest = await opts.store!.latestBlock(chainId, address, token.address);
    return { hasNew: latest > sinceBlock, latestBlock: Math.max(latest, sinceBlock) };
  }
  if (RPC_FALLBACK_CHAINS.has(chainId)) {
    return checkActivityViaRpc(address, sinceBlock, chainId, token, opts);
  }
  // RPC falls back to the chain's configured URL where available.
  return withRpcFallback(
    () => checkActivityViaPortal(portalUrl, address, sinceBlock, chainId, token, opts.portalApiKey),
    () => checkActivityViaRpc(address, sinceBlock, chainId, token, { rpcUrl: opts.rpcUrl, logRange: opts.logRange, logReader: opts.logReader }),
  );
}

/** RPC-based check: chunked `eth_getLogs` from `sinceBlock + 1` to head. */
async function checkActivityViaRpc(
  address: string,
  sinceBlock: number,
  chainId: number,
  token: ActivityToken,
  opts: ActivityOptions,
): Promise<ActivityCheckResult> {
  const reader = readerFor(chainId, token, opts);
  const latestBlock = await reader.head();
  const hasNew = await scanForwardHasTransfer(reader, address, {
    from: sinceBlock + 1,
    to: latestBlock,
    range: opts.logRange,
    maxCalls: MAX_LOG_CALLS,
  });
  return { hasNew, latestBlock };
}

/** Portal-based check (mainnet). */
async function checkActivityViaPortal(
  portalUrl: string | undefined,
  address: string,
  sinceBlock: number,
  chainId: number,
  token: ActivityToken,
  apiKey?: string,
): Promise<ActivityCheckResult> {
  const portalBase = portalUrlFor(chainId, portalUrl);
  const addr = address.toLowerCase();
  const paddedAddr = padAddressToTopic(addr);
  const contract = token.address.toLowerCase();

  const body = {
    type: 'evm' as const,
    fromBlock: sinceBlock + 1,
    fields: { block: { number: true } },
    logs: [
      { address: [contract], topic0: [TRANSFER_TOPIC], topic1: [paddedAddr] },
      { address: [contract], topic0: [TRANSFER_TOPIC], topic2: [paddedAddr] },
    ],
  };

  let latestBlock = sinceBlock;
  let hasNew = false;

  let currentFrom = sinceBlock + 1;
  const MAX_ITERATIONS = 10;

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const res = await portalFetch(`${portalBase}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, fromBlock: currentFrom }),
    }, apiKey);

    if (res.status === 204) break;
    if (!res.ok) {
      throw new Error(`Portal stream HTTP ${res.status}: ${await res.text()}`);
    }

    const text = await res.text();
    const lines = text.trim().split('\n').filter(Boolean);
    if (lines.length === 0) break;

    for (const line of lines) {
      const block = JSON.parse(line) as PortalBlock;
      latestBlock = Math.max(latestBlock, block.header.number);
      if (block.logs && block.logs.length > 0) {
        hasNew = true;
      }
    }

    if (hasNew) break;

    const lastLine = lines[lines.length - 1];
    if (!lastLine) break;
    const lastBlock = (JSON.parse(lastLine) as PortalBlock).header.number;
    currentFrom = lastBlock + 1;
  }

  return { hasNew, latestBlock };
}

export async function getActivity(
  portalUrl: string | undefined,
  address: string,
  limit: number = 10,
  fromBlock?: number,
  chainId: number = 84532,
  opts: ActivityOptions = {},
  toBlock?: number,
): Promise<ActivityResult> {
  const token = opts.token ?? defaultActivityToken(chainId);
  if (readsStore(chainId, token, opts)) {
    const storeOpts = { ...opts, store: opts.store!, indexFromBlock: opts.indexFromBlock! };
    return getActivityWithStore(address, limit, fromBlock, chainId, token, storeOpts, toBlock);
  }
  // A token no webhook feeds is scanned, never read from the store: the store
  // holds none of its transfers, and an empty answer would read as none.
  if (RPC_FALLBACK_CHAINS.has(chainId)) {
    return getActivityViaRpc(address, limit, fromBlock, chainId, token, opts, toBlock);
  }
  return withRpcFallback(
    () => getActivityViaPortal(portalUrl, address, limit, fromBlock, chainId, token, toBlock, opts.portalApiKey),
    () => getActivityViaRpc(address, limit, fromBlock, chainId, token, { rpcUrl: opts.rpcUrl, logRange: opts.logRange, logReader: opts.logReader }, toBlock),
  );
}

/**
 * Store first: the webhook-fed record covers blocks from `indexFromBlock`;
 * older blocks, and the rest of a short page, come from a chunked RPC scan.
 */
async function getActivityWithStore(
  address: string,
  limit: number,
  fromBlock: number | undefined,
  chainId: number,
  token: ActivityToken,
  opts: ActivityOptions & { store: ActivityStore; indexFromBlock: number },
  toBlock?: number,
): Promise<ActivityResult> {
  const addr = address.toLowerCase();
  const cap = Math.min(limit, MAX_RESULTS);
  const lower = Math.max(0, fromBlock ?? 0);
  const upper = toBlock != null && toBlock >= 0 ? toBlock : null;

  let stored: StoredTransfer[] = [];
  if (upper == null || upper >= opts.indexFromBlock) {
    stored = (await opts.store.list(chainId, addr, token.address, cap, upper)).filter(
      (t) => t.blockNumber >= Math.max(lower, opts.indexFromBlock),
    );
  }
  const txs = stored.map((t) => toActivityTx(t, addr, token));
  const latest = upper == null ? await opts.store.latestBlock(chainId, addr, token.address) : undefined;
  const headBlock = latest != null ? Math.max(latest, opts.indexFromBlock) : undefined;

  if (txs.length >= cap) {
    return { transactions: txs, cursor: txs[txs.length - 1]!.blockNumber, headBlock };
  }
  const rpcUpper = Math.min(upper ?? Number.MAX_SAFE_INTEGER, opts.indexFromBlock - 1);
  if (rpcUpper < lower) {
    return { transactions: txs, cursor: null, headBlock };
  }
  const older = await getActivityViaRpc(addr, cap - txs.length, lower, chainId, token, opts, rpcUpper);
  return { transactions: [...txs, ...older.transactions], cursor: older.cursor, headBlock };
}

/**
 * RPC activity: walks back from `toBlock` (or head) in `logRange`-block chunks
 * within the call budget; the cursor resumes below the last chunk scanned.
 */
async function getActivityViaRpc(
  address: string,
  limit: number,
  fromBlock: number | undefined,
  chainId: number,
  token: ActivityToken,
  opts: ActivityOptions,
  toBlockOverride?: number,
): Promise<ActivityResult> {
  const addr = address.toLowerCase();
  const reader = readerFor(chainId, token, opts);
  const head = await reader.head();
  const upper = toBlockOverride != null && toBlockOverride >= 0 ? Math.min(toBlockOverride, head) : head;

  const { matches, cursor } = await scanBackward(reader, addr, {
    upper,
    lower: fromBlock != null && fromBlock >= 0 ? fromBlock : 0,
    limit: Math.min(limit, MAX_RESULTS),
    range: opts.logRange ?? PUBLIC_LOG_RANGE,
    maxCalls: MAX_LOG_CALLS,
  });
  return {
    transactions: matches.map((t) => toActivityTx(t, addr, token)),
    cursor,
    headBlock: toBlockOverride == null ? head : undefined,
  };
}

/**
 * Portal-based activity fetch for Mainnet (real-time dataset).
 * 7-day lookback via Portal's timestamp-to-block resolver.
 */
async function getActivityViaPortal(
  portalUrl: string | undefined,
  address: string,
  limit: number,
  fromBlock: number | undefined,
  chainId: number,
  token: ActivityToken,
  toBlockOverride?: number,
  apiKey?: string,
): Promise<ActivityResult> {
  const portalBase = portalUrlFor(chainId, portalUrl);
  const addr = address.toLowerCase();
  const paddedAddr = padAddressToTopic(addr);
  const contract = token.address.toLowerCase();

  const startBlock =
    fromBlock != null && fromBlock >= 0
      ? fromBlock
      : await resolveBlockAtTimestamp(
          portalBase,
          Math.floor(Date.now() / 1000) - LOOKBACK_SECONDS,
          apiKey,
        );

  const baseBody = {
    type: 'evm' as const,
    fields: {
      block: { number: true, timestamp: true },
      log: {
        address: true,
        topics: true,
        data: true,
        logIndex: true,
        transactionHash: true,
      },
    },
    logs: [
      { address: [contract], topic0: [TRANSFER_TOPIC], topic1: [paddedAddr] },
      { address: [contract], topic0: [TRANSFER_TOPIC], topic2: [paddedAddr] },
    ],
  };

  const transfers: Array<{
    hash: string;
    from: string;
    to: string;
    data: string;
    blockNumber: number;
    timestamp: number;
    logIndex: number;
  }> = [];

  let currentFrom = startBlock;
  const cap = Math.min(limit, MAX_RESULTS);
  const MAX_ITERATIONS = 50;

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const body: Record<string, unknown> = { ...baseBody, fromBlock: currentFrom };
    if (toBlockOverride != null && toBlockOverride >= 0) {
      body.toBlock = toBlockOverride;
    }

    const res = await portalFetch(`${portalBase}/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, apiKey);

    if (res.status === 204) break;
    if (!res.ok) {
      throw new Error(`Portal stream HTTP ${res.status}: ${await res.text()}`);
    }

    const text = await res.text();
    const lines = text.trim().split('\n').filter(Boolean);
    if (lines.length === 0) break;

    let lastBlock = currentFrom - 1;

    for (const line of lines) {
      const block = JSON.parse(line) as PortalBlock;
      lastBlock = block.header.number;

      if (!block.logs) continue;

      for (const log of block.logs) {
        if (!log.topics || log.topics.length < 3) continue;
        const from = '0x' + (log.topics[1] ?? '').slice(-40).toLowerCase();
        const to = '0x' + (log.topics[2] ?? '').slice(-40).toLowerCase();

        transfers.push({
          hash: log.transactionHash ?? '',
          from,
          to,
          data: log.data ?? '0x0',
          blockNumber: block.header.number,
          timestamp: block.header.timestamp ?? 0,
          logIndex: log.logIndex ?? 0,
        });
      }
    }

    currentFrom = lastBlock + 1;
    if (transfers.length >= cap * 2) break;
    // Stop if we've passed the toBlock cursor.
    if (toBlockOverride != null && lastBlock >= toBlockOverride) break;
  }

  transfers.sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex);

  const seen = new Set<string>();
  const unique = transfers.filter((t) => {
    const key = `${t.hash}:${t.logIndex}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const capped = unique.slice(0, cap);

  const result: ActivityTx[] = capped.map((t) => toActivityTx({ ...t, value: BigInt(t.data) }, addr, token));

  const cursor = result.length > 0 ? result[result.length - 1]!.blockNumber : null;
  return { transactions: result, cursor };
}
