// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `KycDO`: one SQLite-backed Durable Object per environment, with every KYC record
 * (workspace decision 0103 rules 2 and 9). One object, not one per identity,
 * so a provider's profile and a uniqueness tag belong to one identity; calls
 * for one identity run one at a time (`kyc/engine.ts`). It stores
 * `{adapter, profileId, status, taxIdCountry, updatedAt}` under the identity's
 * keyed hash and, with question 16's flag, tax id tags; a person's form passes
 * through memory only. SOC 2 critical data.
 */

import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env.js';
import { kycDepsOf } from './kyc/config.js';
import type { CheckpointResult } from './kyc/core.js';
import { createKycEngine, type Checkpoint, type KycFailure, type KycPort, type KycReply, type KycStartInput } from './kyc/engine.js';
import { migrateKycTables, sqlKycStore } from './kyc/store.js';
import type { KycAdapterId, KycRequestContext } from './kyc/types.js';

export class KycDO extends DurableObject<Env> implements KycPort {
  readonly #engine: KycPort;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrateKycTables(this.ctx.storage.sql);
    });
    this.#engine = createKycEngine(() => kycDepsOf(this.env, sqlKycStore(this.ctx.storage.sql)));
  }

  async start(identity: string, input: KycStartInput, ctx: KycRequestContext): Promise<KycReply> {
    return this.#engine.start(identity, input, ctx);
  }

  async submit(identity: string, form: string, ctx: KycRequestContext): Promise<KycReply> {
    return this.#engine.submit(identity, form, ctx);
  }

  async status(identity: string): Promise<KycReply> {
    return this.#engine.status(identity);
  }

  async reset(identity: string, ctx: KycRequestContext): Promise<KycReply> {
    return this.#engine.reset(identity, ctx);
  }

  async forget(identity: string): Promise<{ ok: true; removed: boolean } | KycFailure> {
    return this.#engine.forget(identity);
  }

  async hint(adapter: KycAdapterId, profileId: string): Promise<{ ok: true; applied: boolean } | KycFailure> {
    return this.#engine.hint(adapter, profileId);
  }

  async check(point: Checkpoint, identity: string): Promise<CheckpointResult> {
    return this.#engine.check(point, identity);
  }
}
