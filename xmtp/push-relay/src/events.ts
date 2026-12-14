// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * Events from the plane (workspace decision 0131): the plane's job events, and later ones, reach a phone through the
 * same sealed address the XMTP backend delivers to. The plane calls the named entrypoint `Events` over a service
 * binding; no public route answers it, since the custom domain reaches only the default `fetch`.
 *
 * A push wakes, it does not tell: it carries the event's kind and at most an opaque id the plane made (an offer's
 * handle), never a task, a pay, a place or a person. The alert is one fixed line per kind in the language the phone
 * sealed (English for a seal from before it); the phone reads what happened from the plane when it opens.
 *
 * Nothing is stored and nothing is logged, as for messages.
 */

import { WorkerEntrypoint } from 'cloudflare:workers';

import { toHex, utf8 } from './b64.js';
import type { Env } from './index.js';
import { sendApnsEvent, sendFcmEvent, type FetchLike, type Outcome } from './providers.js';
import { loadKeyRing, unseal, type AlertLang, type DeliveryRecord } from './seal.js';

export const EVENT_KINDS = ['job_offer', 'job_chosen', 'job_award_ending', 'job_unfilled', 'agent_result'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** The fixed alert per kind and language: nothing of the event, only that there is one. */
export const EVENT_ALERTS: Record<EventKind, Record<AlertLang, { title: string; body: string }>> = {
  job_offer: {
    en: { title: 'Cofferdam', body: 'You have a new job offer.' },
    pt: { title: 'Cofferdam', body: 'Você tem uma nova oferta de trabalho.' },
    es: { title: 'Cofferdam', body: 'Tienes una nueva oferta de trabajo.' },
  },
  job_chosen: {
    en: { title: 'Cofferdam', body: 'A worker accepted your job. Award it to start.' },
    pt: { title: 'Cofferdam', body: 'Alguém aceitou seu trabalho. Atribua para começar.' },
    es: { title: 'Cofferdam', body: 'Alguien aceptó tu trabajo. Asígnalo para empezar.' },
  },
  job_award_ending: {
    en: { title: 'Cofferdam', body: 'Your job offer ends in two hours. Award it before then.' },
    pt: { title: 'Cofferdam', body: 'Sua oferta de trabalho termina em duas horas. Atribua antes disso.' },
    es: { title: 'Cofferdam', body: 'Tu oferta de trabajo termina en dos horas. Asígnala antes.' },
  },
  job_unfilled: {
    en: { title: 'Cofferdam', body: 'No one took your job. Offer it again or get your money back.' },
    pt: { title: 'Cofferdam', body: 'Ninguém aceitou seu trabalho. Ofereça de novo ou receba seu dinheiro de volta.' },
    es: { title: 'Cofferdam', body: 'Nadie tomó tu trabajo. Ofrécelo de nuevo o recupera tu dinero.' },
  },
  // A routine of one of the person's agents finished (workspace decision 0133 rule 6 (a)); the id is the agent's.
  agent_result: {
    en: { title: 'Cofferdam', body: 'Your agent finished a run. Open it to see the result.' },
    pt: { title: 'Cofferdam', body: 'Seu agente terminou uma execução. Abra para ver o resultado.' },
    es: { title: 'Cofferdam', body: 'Tu agente terminó una ejecución. Ábrelo para ver el resultado.' },
  },
};

/** An event as the push carries it: the kind and the plane's opaque id, nothing else. */
export interface PushEvent {
  kind: EventKind;
  ref: string | null;
}

/** The plane's opaque ids are short and URL-safe (an offer's `O…`); anything else is refused. */
const REF = /^[A-Za-z0-9_-]{1,64}$/;
const SEALED = /^[A-Za-z0-9_-]{40,1900}$/;

export function readEvent(kind: unknown, ref: unknown): PushEvent | null {
  if (typeof kind !== 'string' || !(EVENT_KINDS as readonly string[]).includes(kind)) return null;
  if (ref !== null && ref !== undefined && (typeof ref !== 'string' || !REF.test(ref))) return null;
  return { kind: kind as EventKind, ref: typeof ref === 'string' ? ref : null };
}

/** Dedupes the provider's retries of one event without a stable id per job: a hash of the kind, the id and the token. */
export async function eventCollapseId(record: DeliveryRecord, event: PushEvent): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(`cofferdam-event:${event.kind}:${event.ref ?? ''}:${record.token}`)));
  return toHex(digest).slice(0, 32);
}

const keyRings = new Map<string, Promise<Map<number, CryptoKey>>>();
const ringOf = (env: Env) => {
  const json = env.SEAL_KEYS ?? '';
  let ring = keyRings.get(json);
  if (!ring) keyRings.set(json, (ring = loadKeyRing(json)));
  return ring;
};

/**
 * Sends one event to one sealed address. `gone` tells the plane to delete the address (the app was removed, or no key
 * opens it); `retry` that a later event may get through; `rejected` that this one never will.
 */
export async function sendEvent(
  env: Env,
  sealed: string,
  kind: unknown,
  ref: unknown,
  fetcher: FetchLike,
  nowS = Math.floor(Date.now() / 1000),
): Promise<Outcome> {
  const event = readEvent(kind, ref);
  if (!event || typeof sealed !== 'string' || !SEALED.test(sealed)) return 'rejected';
  const record = await unseal(sealed, await ringOf(env));
  if (!record) return 'gone';
  if (env.PUSH_RL) {
    // The same bucket as messages: one token's pushes count together, however they came.
    const provider = record.platform === 'ios' ? 'apns' : 'fcm';
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(`cofferdam-push-token:${provider}:${record.token}`)));
    if (!(await env.PUSH_RL.limit({ key: toHex(digest).slice(0, 32) })).success) return 'retry';
  }
  const alert = EVENT_ALERTS[event.kind][record.lang ?? 'en'];
  const collapseId = await eventCollapseId(record, event);
  return record.platform === 'ios'
    ? sendApnsEvent(record, event, alert, collapseId, env, fetcher, nowS)
    : sendFcmEvent(record, event, alert, collapseId, env, fetcher, nowS);
}

/** The plane's door: reachable over a service binding only (`entrypoint: "Events"`). */
export class Events extends WorkerEntrypoint<Env> {
  async send(sealed: string, kind: string, ref: string | null = null): Promise<Outcome> {
    try {
      return await sendEvent(this.env, sealed, kind, ref, (u, init) => fetch(u, init));
    } catch {
      return 'retry';
    }
  }
}
