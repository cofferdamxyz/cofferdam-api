// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The chat's prepare tools (the founder, 2026-12-24: one model answers every turn and calls the tools itself). Each
 * fills in one screen of the app and changes nothing: the person confirms there (workspace decision 0024). Code, never
 * the model, decides what money may be on it (`written.ts`): the amount and the person paid must be in the person's own
 * messages, and the coin is read from them. Whatever fails is left empty and asked for.
 *
 * They are the chat's own, not the gateway's: they hold the conversation, call nothing and end at the app's `action`
 * event, so no agent, card or connector is offered them.
 */

import type { JsonSchema } from '@cofferdam/tools';

import { scheduleDay, type ChatLanguage } from './router.js';
import { checkAmount, checkRecipient, type DropReason, type PersonWords } from './written.js';

/** A recipient the app can open Send for (cofferdam-app `src/lib/actions.ts` `HANDLE`); any other name it drops. */
const HANDLE = /^[a-z0-9][a-z0-9._-]{1,31}$/i;

interface PrepareSpec {
  action: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  /** The fields a screen is of little use without: missing, the card is partial and the assistant asks. */
  needs: readonly string[];
}

const NEVER = 'Fills in a screen for the user to check. Never sends, pays or changes anything; the person confirms in the app.';
const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });
const AMOUNT: JsonSchema = { type: 'number', description: 'The amount exactly as the user wrote it, never converted. Leave it out when they gave none. The app reads the currency itself.' };

/** One tool per screen, each with only the fields its screen takes; none has a field for a coin. */
export const PREPARE_TOOLS: Readonly<Record<string, PrepareSpec>> = {
  prepare_send: {
    action: 'send',
    title: 'Prepare Send',
    description: `Prepare the Send screen to pay or send money to someone (send, pay, transfer; manda, envia, paga; envía, paga). ${NEVER}`,
    inputSchema: object({ amount: AMOUNT, recipient: { type: 'string', maxLength: 64, description: 'The name or handle of the person who gets the money, as the user wrote it. Leave it out when they named nobody.' } }),
    needs: ['amount', 'recipient'],
  },
  prepare_add_money: {
    action: 'add_money',
    title: 'Prepare Add money',
    description: `Prepare the Add money screen to top up the user's own account (add, deposit; adicionar, depositar; recargar). ${NEVER}`,
    inputSchema: object({ amount: AMOUNT }),
    needs: ['amount'],
  },
  prepare_document_search: {
    action: 'find_document',
    title: 'Prepare a document search',
    description: `Prepare a search in the documents the user keeps in the app (a passport, a certificate, a contract). ${NEVER}`,
    inputSchema: object({ query: { type: 'string', minLength: 1, maxLength: 80, description: 'What to search for, in a few words' } }, ['query']),
    needs: [],
  },
  prepare_payments: {
    action: 'filter_activity',
    title: 'Prepare the payments list',
    description: `Prepare the list of past payments when the user asks to see it. ${NEVER}`,
    inputSchema: object({
      app: { type: 'string', maxLength: 40, description: 'The app the payments came from, only if named' },
      month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$', description: 'The month, as YYYY-MM, only if named' },
    }),
    needs: [],
  },
  prepare_cv_import: { action: 'import_cv', title: 'Prepare CV import', description: `Prepare the screen that imports or updates a CV or resume. ${NEVER}`, inputSchema: object({}), needs: [] },
  prepare_document_add: { action: 'add_document', title: 'Prepare adding a document', description: `Prepare the screen that adds or scans a new document. ${NEVER}`, inputSchema: object({}), needs: [] },
  prepare_looking_for: {
    action: 'looking_for',
    title: 'Prepare Looking for work',
    description: `Prepare the screen that turns the user's own job search on or off, or changes where they can work; not for a question about jobs. ${NEVER}`,
    inputSchema: object({}),
    needs: [],
  },
  prepare_message: { action: 'message', title: 'Prepare a message', description: `Prepare a new text message to a friend or a contact (tell someone something), not a payment. ${NEVER}`, inputSchema: object({}), needs: [] },
  prepare_group: { action: 'create_group', title: 'Prepare a group', description: `Prepare the screen that creates a group chat. ${NEVER}`, inputSchema: object({}), needs: [] },
  prepare_schedule: {
    action: 'my_schedule',
    title: 'Prepare the schedule',
    description: `Prepare the user's own schedule on screen when they ask to see or open it; to answer a question about it, read it instead. ${NEVER}`,
    inputSchema: object({
      view: { type: 'string', enum: ['next', 'day', 'week', 'month'], description: 'next for the next shift, else the span they asked for' },
      date: { type: 'string', maxLength: 20, description: 'The day the user named, in English: today, tomorrow or a weekday; YYYY-MM-DD only when they wrote a date' },
    }),
    needs: [],
  },
  prepare_job: {
    action: 'post_job',
    title: 'Prepare a job draft',
    description: `Open hiring: find a worker for work the user wants done. Use it for a request for a worker, for a message that is itself a job ad or vacancy, pasted or in a line, and for a follow-up on that search (try again, any closer?). Not for a user who looks for work. It ends at a draft. ${NEVER}`,
    inputSchema: object({ job: { type: 'string', enum: ['same', 'new'], description: 'same: the job they asked about before; new: another one' } }),
    needs: [],
  },
};

/** A screen as the turn opens it. */
export interface PreparedScreen {
  action: string;
  fields: Record<string, unknown>;
  /** The fields the screen needs that are still empty: the assistant asks for them. */
  missing: string[];
  /** Why the first field the model gave was left out; never its value. */
  dropped: DropReason | 'recipient_not_handle' | null;
}

/** Fill in one screen from the model's arguments, already fitted to the tool's schema. */
export function prepareScreen(tool: string, args: Record<string, unknown>, w: PersonWords): PreparedScreen {
  const spec = PREPARE_TOOLS[tool]!;
  const fields: Record<string, unknown> = {};
  let dropped: PreparedScreen['dropped'] = null;
  for (const [k, v] of Object.entries(args)) {
    if (v === null || v === undefined || v === '') continue;
    if (k === 'amount') {
      const r = checkAmount(v as number, w);
      if (r.ok) Object.assign(fields, { amount: r.amount, currency: r.currency });
      else dropped ??= r.reason;
    } else if (k === 'recipient') {
      const r = checkRecipient(v as string, w);
      if (!r.ok) dropped ??= r.reason;
      else if (!HANDLE.test(r.recipient)) dropped ??= 'recipient_not_handle';
      else fields.recipient = r.recipient;
    } else if (k === 'date') {
      const day = scheduleDay(v);
      if (day) fields.date = day;
    } else fields[k] = v;
  }
  // A named day with no view asks about that day, as the routed turn reads it.
  if (spec.action === 'my_schedule' && fields.date !== undefined) fields.view ??= 'day';
  return { action: spec.action, fields, missing: spec.needs.filter((k) => fields[k] === undefined), dropped };
}

const TO: Record<ChatLanguage, string> = { en: 'to', pt: 'para', es: 'para' };
const CONFIRM: Record<ChatLanguage, string> = {
  en: 'Nothing has been sent. Check the details and confirm there.',
  pt: 'Nada foi enviado. Confira os detalhes e confirme lá.',
  es: 'No se ha enviado nada. Revisa los detalles y confirma allí.',
};

/** The line above a Send or Add money screen, written by code so that it can never state another amount. */
export function moneyLine(s: PreparedScreen, label: string, language: ChatLanguage): string {
  const parts = [
    s.fields.amount !== undefined ? `${String(s.fields.amount)} ${String(s.fields.currency)}` : '',
    s.fields.recipient !== undefined ? `${TO[language]} @${String(s.fields.recipient)}` : '',
  ].filter(Boolean);
  return `${label}${parts.length ? `: ${parts.join(' ')}` : ''}. ${CONFIRM[language]}`;
}
