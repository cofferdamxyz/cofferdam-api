// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
import { DurableObject } from 'cloudflare:workers';
import { createPublicClient, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import type { Env } from '../env.js';
import { submitUserOperation } from '../routes/aa.js';
import { generation, parseGenesis, relay } from './policy.js';

interface PixelEnv {
  PIXEL_RELAY_KEY?: Hex;
  PIXEL_GATE: DurableObjectNamespace<PixelGate>;
  PIXEL_ATTESTER: { health(): Promise<string>; verifyGenesis(sender: Address, hash: Hex, config: Hex, assertion: Hex): Promise<boolean> };
}
const rpcUrl = 'https://sepolia.base.org';
const hashAbi = parseAbi(['function getUserOpHash((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)) view returns (bytes32)']);
const refuse = (status: number) => Response.json({ ok: false, error: 'dev_relay_refused' }, { status });

// One durable admission counter for the dedicated key. Charge before sending,
// including uncertain sends. No automatic retries at the HTTP boundary.
export class PixelGate extends DurableObject<PixelEnv> {
  private busy = false;
  override async fetch(request: Request): Promise<Response> {
    if (this.busy) return refuse(429);
    this.busy = true;
    try {
      const privateKey = this.env.PIXEL_RELAY_KEY;
      if (!privateKey || privateKeyToAccount(privateKey).address !== relay) return refuse(503);
      const day = new Date().toISOString().slice(0, 10);
      const budget = await this.ctx.storage.get<{day: string; count: number}>('budget');
      const count = budget?.day === day ? budget.count : 0;
      if (count >= 3) return refuse(429);
      let parsed;
      try { parsed = parseGenesis(await request.json()); } catch { return refuse(400); }
      const { op, config, assertion } = parsed;
      const client = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) });
      if (await client.getChainId() !== 84532) return refuse(503);
      const hash = await client.readContract({
        address: generation.entryPoint, abi: hashAbi, functionName: 'getUserOpHash',
        args: [[op.sender, op.nonce, op.initCode, op.callData, op.accountGasLimits, op.preVerificationGas,
          op.gasFees, op.paymasterAndData, op.signature]],
      });
      if (await this.env.PIXEL_ATTESTER.verifyGenesis(op.sender, hash, config, assertion) !== true) return refuse(403);
      // Explicit lane overrides the ordinary signer. No ordinary bindings or fallback keys.
      const outcome = await submitUserOperation({} as Env, op, async () => {
        await this.ctx.storage.put('budget', { day, count: count + 1 });
      }, 20_000, { chainId: 84532, entryPoint: generation.entryPoint, rpcUrl,
        signer: { kind: 'key', privateKey, address: relay } }, (work) => this.ctx.waitUntil(work));
      return Response.json({ ok: true, ...outcome }, { status: 202 });
    } catch { return refuse(503); }
    finally { this.busy = false; }
  }
}

// Service binding only. No ordinary API handler, public routes or previews.
export default {
  async fetch(request: Request, env: PixelEnv): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/health') {
      try {
        const attester = (await env.PIXEL_ATTESTER.health()) === generation.id;
        const configured = Boolean(attester && env.PIXEL_GATE && env.PIXEL_RELAY_KEY &&
          privateKeyToAccount(env.PIXEL_RELAY_KEY).address === relay);
        return Response.json({ generation: generation.id, attester, configured }, { status: configured ? 200 : 503 });
      } catch { return refuse(503); }
    }
    if (request.method !== 'POST' || path !== '/v1/aa/user-operation') return refuse(404);
    const length = Number(request.headers.get('content-length'));
    if (!Number.isInteger(length) || length <= 0 || length > 32768) return refuse(413);
    if (!env.PIXEL_RELAY_KEY || !env.PIXEL_ATTESTER || !env.PIXEL_GATE) return refuse(503);
    return env.PIXEL_GATE.get(env.PIXEL_GATE.idFromName(generation.id)).fetch(request);
  },
};
