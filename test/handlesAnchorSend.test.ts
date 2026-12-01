import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, parseTransaction, type Address, type Hex } from 'viem';

import { anchorTransaction, HANDLE_ANCHOR_ABI, RegistrarBudgetStop, RegistrarSendUncertain, rpcAnchorChain } from '../src/services/handles/anchor.js';

// The relay's real send path, through viem against a stubbed node: on 2026-11-22 it signed a contract creation with
// no code for every claim (simulateContract's request, handed to prepareTransactionRequest, lost `to` and the call
// data), and the in-memory anchor of handlesWrite.test.ts never reaches this path.

const ANCHOR = '0x8b346614EBC7eE242eCB2Bb5F04D9CBF91ed1aA8' as Address;
// Hardhat's public test key #2, never a real key.
const REGISTRAR_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const HANDLE = `0x${'ab'.repeat(32)}` as Hex;
const OWNER = '0x000000000000000000000000000000000000dEaD' as Address;
const META = `0x02${'11'.repeat(32)}03${'22'.repeat(32)}` as Hex;
const SIG = `0x${'33'.repeat(65)}` as Hex;

type Failure = { code: number; message: string } | 'http';
/** `fail` gives a method a JSON-RPC error, or `http` an HTTP failure; `raws` one per raw send. */
function stubNode(fail: Record<string, Failure> = {}, raws: Failure[] = []): { raw: Hex[] } {
  const seen = { raw: [] as Hex[] };
  // Base's node has no `eth_fillTransaction`; viem tries it first and prepares the transaction itself.
  const errors: typeof fail = { eth_fillTransaction: { code: -32601, message: 'the method eth_fillTransaction does not exist/is not available' }, ...fail };
  const answer = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case 'eth_chainId':
        return '0x14a34';
      case 'eth_call':
        return '0x';
      case 'eth_getTransactionCount':
        return '0x2';
      case 'eth_estimateGas':
        return '0x30000';
      case 'eth_maxPriorityFeePerGas':
        return '0x3b9aca00';
      case 'eth_gasPrice':
        return '0x3b9aca00';
      case 'eth_getBlockByNumber':
        return { number: '0x1', baseFeePerGas: '0x3b9aca00', timestamp: '0x1', transactions: [] };
      case 'eth_sendRawTransaction':
        seen.raw.push(params[0] as Hex);
        return `0x${'cd'.repeat(32)}`;
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { id: number; method: string; params: unknown[] } | { id: number; method: string; params: unknown[] }[];
    const method = Array.isArray(body) ? '' : body.method;
    // One answer per raw send, then the gas estimate fails too.
    if (method === 'eth_sendRawTransaction' && raws.length) {
      errors.eth_sendRawTransaction = raws.shift()!;
      if (!raws.length) errors.eth_estimateGas = { code: -32000, message: 'insufficient funds for gas * price + value' };
    }
    const failing = Array.isArray(body) ? undefined : errors[body.method];
    if (failing === 'http') return new Response('502 Bad Gateway', { status: 502 });
    const one = (r: { id: number; method: string; params: unknown[] }) => {
      const error = errors[r.method];
      return { jsonrpc: '2.0', id: r.id, ...(error ? { error } : { result: answer(r.method, r.params) }) };
    };
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)), { headers: { 'content-type': 'application/json' } });
  });
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the anchor send', () => {
  it('encodes the call into a transaction to the anchor', () => {
    const tx = anchorTransaction(ANCHOR, { functionName: 'applyChange', args: [HANDLE] });
    expect(tx.to).toBe(ANCHOR);
    expect(decodeFunctionData({ abi: HANDLE_ANCHOR_ABI, data: tx.data })).toMatchObject({ functionName: 'applyChange', args: [HANDLE] });
  });

  it('signs the claim to the anchor with its call data, never a contract creation', async () => {
    const node = stubNode();
    const chain = rpcAnchorChain({ HANDLE_REGISTRAR_KEY: REGISTRAR_KEY, BASE_SEPOLIA_RPC_URL: 'https://node.test' } as never, ANCHOR);
    expect(chain).not.toBeNull();
    await chain!.send({ functionName: 'claim', args: [HANDLE, OWNER, META, 1_800_000_000n, SIG, SIG] });

    expect(node.raw).toHaveLength(1);
    const tx = parseTransaction(node.raw[0]!);
    expect(tx.to?.toLowerCase()).toBe(ANCHOR.toLowerCase());
    expect(tx.chainId).toBe(84532);
    const call = decodeFunctionData({ abi: HANDLE_ANCHOR_ABI, data: tx.data! });
    expect(call.functionName).toBe('claim');
    expect(call.args?.[0]).toBe(HANDLE);
  });

  // The registrar's budget (workspace decision 0090 item 11) counts what may have gone out, and nothing else.
  describe('the daily budget', () => {
    function budgeted() {
      const days = { calls: 0 };
      const ns = {
        idFromName: (name: string) => name,
        get: () => ({
          admit: () => Promise.resolve(days.calls >= 2 ? { allowed: false, calls: days.calls, gasWei: '0', alert: null } : { allowed: true, calls: ++days.calls, gasWei: '0', alert: null }),
          release: () => Promise.resolve(void days.calls--),
        }),
      };
      const chain = rpcAnchorChain({ HANDLE_REGISTRAR_KEY: REGISTRAR_KEY, BASE_SEPOLIA_RPC_URL: 'https://node.test', KEY_BUDGET_DO: ns } as never, ANCHOR)!;
      return { days, send: () => chain.send({ functionName: 'applyChange', args: [HANDLE] }) };
    }

    it('counts a send that went out, and refuses at the hard stop', async () => {
      stubNode();
      const b = budgeted();
      await b.send();
      await b.send();
      expect(b.days.calls).toBe(2);
      await expect(b.send()).rejects.toBeInstanceOf(RegistrarBudgetStop);
      expect(b.days.calls).toBe(2);
    });

    it('gives the place back when the node refuses the gas estimate or the bytes, as with an empty registrar', async () => {
      const broke = { code: -32000, message: 'insufficient funds for gas * price + value' };
      for (const method of ['eth_estimateGas', 'eth_sendRawTransaction']) {
        const node = stubNode({ [method]: broke });
        const b = budgeted();
        for (let i = 0; i < 5; i++) await expect(b.send()).rejects.not.toBeInstanceOf(RegistrarBudgetStop);
        expect(b.days.calls).toBe(0);
        expect(node.raw).toHaveLength(0);
      }
    });

    it('keeps the place when an unanswered send is followed by a nonce clash whose re-sign fails', async () => {
      vi.useFakeTimers();
      try {
        stubNode({}, ['http', { code: -32000, message: 'nonce too low' }]);
        const b = budgeted();
        const sent = expect(b.send()).rejects.toBeInstanceOf(RegistrarSendUncertain);
        await vi.advanceTimersByTimeAsync(10_000);
        await sent;
        expect(b.days.calls).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the place, and says so, when the send may have gone out', async () => {
      vi.useFakeTimers();
      try {
        stubNode({ eth_sendRawTransaction: 'http' });
        const b = budgeted();
        const sent = expect(b.send()).rejects.toBeInstanceOf(RegistrarSendUncertain);
        await vi.advanceTimersByTimeAsync(10_000);
        await sent;
        expect(b.days.calls).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
