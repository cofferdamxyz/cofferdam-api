// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The plane's side of the one notifications pipeline (workspace decision 0131): an event goes to the push relay's named
 * entrypoint `Events` over the service binding `PUSH_EVENTS`, naming the sealed address a phone gave, the kind and at
 * most an opaque id the plane made. The plane never sees a token; a push carries nothing of the job. Without the
 * binding nothing is sent, and a send that fails never fails the request that caused it.
 */

/** The kinds the relay knows (its `EVENT_KINDS`). */
export type PushKind = 'job_offer' | 'job_chosen' | 'job_award_ending' | 'job_unfilled' | 'agent_result';
export type PushOutcome = 'delivered' | 'gone' | 'retry' | 'rejected';

/** The relay's `Events` entrypoint as the binding exposes it. */
export interface PushEventsBinding {
  send(sealed: string, kind: string, ref?: string | null): Promise<string>;
}

export type Notifier = (sealed: string, kind: PushKind, ref?: string | null) => Promise<PushOutcome>;

/** A sealed address as the relay's `/v1/seal` makes it: the part after `/v1/d/`. */
const SEALED = /^[A-Za-z0-9_-]{40,1900}$/;
export const isSealedAddress = (v: unknown): v is string => typeof v === 'string' && SEALED.test(v);

/** The env's notifier, or null without the binding. */
export function envNotifier(env: { PUSH_EVENTS?: PushEventsBinding }): Notifier | null {
  const binding = env.PUSH_EVENTS;
  if (!binding) return null;
  return async (sealed, kind, ref = null) => {
    try {
      const outcome = await binding.send(sealed, kind, ref);
      return outcome === 'delivered' || outcome === 'gone' || outcome === 'rejected' ? outcome : 'retry';
    } catch {
      return 'retry';
    }
  };
}
