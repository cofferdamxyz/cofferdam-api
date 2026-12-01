// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The KYC core serialized per identity (workspace decision 0103 rules 2 and
 * 9), as `KycDO` runs it: one object holds every record, so a profile id and
 * a uniqueness tag belong to one identity, and two calls for one identity
 * never overlap, so two starts open one profile at the provider.
 *
 * Every method answers data, never an exception: a custom error class does
 * not survive the Durable Object's RPC, and a person's value must not ride in
 * one. A failure carries a code, field names or an error's name.
 *
 * The form passes through this object's memory and is never stored. A start
 * whose answer never came keeps its idempotency key in memory, so the next
 * try is the same request to the provider; only an object restart between the
 * two can leave a profile no record names, which holds no identity data.
 */

import { CdpKeyError } from '../cdp/auth.js';
import { CdpApiError } from '../cdp/client.js';
import {
  applyKycHint,
  checkAward,
  checkFunding,
  forgetKyc,
  KycConfigError,
  refreshKyc,
  resetKyc,
  startKyc,
  submitKyc,
  type CheckpointResult,
  type KycDeps,
  type KycOutcome,
  type StartInput,
} from './core.js';
import { KycInputError, type KycAdapterId, type KycNext, type KycRequestContext, type KycStatus } from './types.js';

export type KycFailure =
  | { ok: false; error: 'input'; code: string; fields: string[]; detail?: string }
  /** A missing or refused configuration: `name` says which, for the log only. */
  | { ok: false; error: 'unconfigured'; name: string }
  /** The provider, or the store, did not answer as it should. */
  | { ok: false; error: 'unavailable'; name: string };

/** What the app may know of an identity's check: never the provider's profile id. */
export interface KycAnswer {
  status: KycStatus | 'none';
  adapter: KycAdapterId | null;
  taxIdCountry: string | null;
  updatedAt: number | null;
  next: KycNext;
}

export type KycReply = { ok: true; answer: KycAnswer } | KycFailure;

export type Checkpoint = 'funding' | 'award';

/** The engine as the Worker reaches it, through the Durable Object or directly in the tests. */
export interface KycPort {
  start(identity: string, input: StartInput, ctx: KycRequestContext): Promise<KycReply>;
  /** `form` is the person's form as JSON text, parsed inside and dropped. */
  submit(identity: string, form: string, ctx: KycRequestContext): Promise<KycReply>;
  status(identity: string): Promise<KycReply>;
  reset(identity: string, ctx: KycRequestContext): Promise<KycReply>;
  forget(identity: string): Promise<{ ok: true; removed: boolean } | KycFailure>;
  /** A webhook delivery the Worker verified. */
  hint(adapter: KycAdapterId, profileId: string): Promise<{ ok: true; applied: boolean } | KycFailure>;
  check(point: Checkpoint, identity: string): Promise<CheckpointResult>;
}

/** Calls waiting for one identity before the next is refused as busy. */
export const KYC_MAX_WAITING = 8;

const NO_ANSWER: KycAnswer = { status: 'none', adapter: null, taxIdCountry: null, updatedAt: null, next: { kind: 'none' } };

function answerOf(out: KycOutcome | null): KycAnswer {
  if (!out) return NO_ANSWER;
  const { record, next } = out;
  return { status: record.status, adapter: record.adapter, taxIdCountry: record.taxIdCountry, updatedAt: record.updatedAt, next };
}

const CODE = /^[a-z0-9_]{1,64}$/;
const code = (v: string | undefined) => (v !== undefined && CODE.test(v) ? v : undefined);

export function kycFailureOf(err: unknown): KycFailure {
  if (err instanceof KycInputError) return { ok: false, error: 'input', code: err.code, fields: err.fields, ...(code(err.detail) ? { detail: err.detail } : {}) };
  // Both messages are ours: they name a variable or a key's shape, never a value.
  if (err instanceof KycConfigError || err instanceof CdpKeyError) return { ok: false, error: 'unconfigured', name: err.message };
  if (err instanceof CdpApiError) return { ok: false, error: 'unavailable', name: `cdp_${err.status}_${code(err.errorType) ?? 'error'}` };
  return { ok: false, error: 'unavailable', name: err instanceof Error ? err.name : typeof err };
}

class Busy extends Error {
  override name = 'KycBusy';
}

/** `deps` is read once and kept; a configuration that throws is read again on the next call. */
export function createKycEngine(deps: () => Promise<KycDeps>): KycPort {
  let ready: Promise<KycDeps> | null = null;
  const depsOnce = () =>
    (ready ??= deps().catch((err: unknown) => {
      ready = null;
      throw err;
    }));

  const queues = new Map<string, { tail: Promise<unknown>; waiting: number }>();
  /** Runs `fn` after every earlier call for this identity has settled. */
  async function serialized<T>(identity: string, fn: () => Promise<T>): Promise<T> {
    const q = queues.get(identity) ?? { tail: Promise.resolve(), waiting: 0 };
    if (q.waiting >= KYC_MAX_WAITING) throw new Busy();
    queues.set(identity, q);
    q.waiting++;
    const run = q.tail.then(fn, fn);
    q.tail = run.catch(() => undefined);
    try {
      return await run;
    } finally {
      if (--q.waiting === 0) queues.delete(identity);
    }
  }

  async function outcome(identity: string, fn: (d: KycDeps) => Promise<KycOutcome | null>): Promise<KycReply> {
    try {
      const d = await depsOnce();
      return { ok: true, answer: answerOf(await serialized(identity, () => fn(d))) };
    } catch (err) {
      return kycFailureOf(err);
    }
  }

  /** The idempotency key of a start whose answer never came, by identity and country. */
  const openStarts = new Map<string, { country: string; key: string }>();

  return {
    start(identity, input, ctx) {
      return outcome(identity, async (d) => {
        const open = openStarts.get(identity);
        const reused = open?.country === input.taxIdCountry;
        const attempt = async (key: string): Promise<KycOutcome> => {
          openStarts.set(identity, { country: input.taxIdCountry, key });
          try {
            const out = await startKyc(d, identity, input, { ...ctx, idempotencyKey: key });
            openStarts.delete(identity);
            return out;
          } catch (err) {
            // Only an unanswered call may have opened a profile we cannot name; a refusal opened none.
            if (!(err instanceof CdpApiError && err.retryable)) openStarts.delete(identity);
            throw err;
          }
        };
        if (!reused) return attempt(crypto.randomUUID());
        try {
          return await attempt(open.key);
        } catch (err) {
          // The key no longer fits the request (the person's IP changed, or the provider's window passed): a new one.
          if (err instanceof KycInputError && err.code === 'provider_refused') return attempt(crypto.randomUUID());
          throw err;
        }
      });
    },

    submit(identity, form, ctx) {
      return outcome(identity, (d) => {
        let input: unknown;
        try {
          input = JSON.parse(form);
        } catch {
          // Never the parser's own message: it quotes the text.
          throw new KycInputError('bad_body');
        }
        return submitKyc(d, identity, input, ctx);
      });
    },

    status: (identity) => outcome(identity, (d) => refreshKyc(d, identity)),

    reset: (identity, ctx) => outcome(identity, (d) => resetKyc(d, identity, ctx)),

    async forget(identity) {
      try {
        const d = await depsOnce();
        return { ok: true, removed: await serialized(identity, () => forgetKyc(d, identity)) };
      } catch (err) {
        return kycFailureOf(err);
      }
    },

    async hint(adapter, profileId) {
      try {
        const d = await depsOnce();
        const identity = await d.store.identityOf(adapter, profileId);
        if (!identity) return { ok: true, applied: false };
        return { ok: true, applied: await serialized(identity, () => applyKycHint(d, adapter, profileId)) };
      } catch (err) {
        return kycFailureOf(err);
      }
    },

    async check(point, identity) {
      try {
        const d = await depsOnce();
        return await serialized(identity, () => (point === 'award' ? checkAward(d, identity) : checkFunding(d, identity)));
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
    },
  };
}
