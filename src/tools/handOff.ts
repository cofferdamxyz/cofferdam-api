// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `hand_off(intent)`: what an agent answers when the person must act in the
 * Cofferdam app (decision 0085's ruling (b): the connector holds no key and
 * its sessions get no signer, so anything that needs a signature, moves value
 * or accepts work ends as a hand-off; 0106 rule 7). The tool returns the
 * intent and a link to the app, nothing else: no amount, no recipient, no
 * job, no address. The card draws the link and a QR code made in the card
 * itself (build plan B2, the hand-off card).
 */

import type { JsonSchema } from './schema.js';
import type { ToolDef } from './types.js';

/** What a person does in the app, never through an agent. */
export const HAND_OFF_INTENTS = {
  fund_job: 'Fund the job in the Cofferdam app',
  award_job: 'Choose the worker in the Cofferdam app',
  accept_job: 'Accept the job in the Cofferdam app',
  check_out: 'Check the job out and release the pay in the Cofferdam app',
  send: 'Send money in the Cofferdam app',
  add_money: 'Add money in the Cofferdam app',
  withdraw: 'Withdraw in the Cofferdam app',
  approve_role_grant: 'Approve the role grant with a High passkey in the Cofferdam app',
} as const;

export type HandOffIntent = keyof typeof HAND_OFF_INTENTS;

/**
 * The app link for an intent. It carries the intent's name only.
 *
 * TODO(0085): the link format is open (decision 0085; `docs/architecture/job-card.md`,
 * The handoff): the app declares no universal link yet, drops a link's
 * fragment and refuses one over 1,024 characters. This is the one function to
 * change when the founder rules it; until then the link is a placeholder on
 * `id.cofferdam.xyz`, which hands off to the app.
 */
export function appLink(intent: HandOffIntent): string {
  return `https://id.cofferdam.xyz/handoff/${intent}`;
}

export interface HandOff {
  card: 'hand_off';
  v: 1;
  intent: HandOffIntent;
  title: string;
  link: string;
}

const INPUT: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['intent'],
  properties: {
    intent: {
      type: 'string',
      enum: Object.keys(HAND_OFF_INTENTS),
      description: 'What the person must do in the Cofferdam app.',
    },
  },
};

export const HAND_OFF_SCHEMA: JsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['card', 'v', 'intent', 'title', 'link'],
  properties: {
    card: { const: 'hand_off' },
    v: { const: 1 },
    intent: { enum: Object.keys(HAND_OFF_INTENTS) },
    title: { type: 'string' },
    link: { type: 'string', pattern: '^https://' },
  },
};

export const handOff: ToolDef<{ intent: HandOffIntent }, HandOff> = {
  name: 'hand_off',
  title: 'Hand off to the Cofferdam app',
  description:
    'Gives the person a link to finish a step in the Cofferdam app: funding a job, choosing or accepting a worker, checking a job out, sending, adding or withdrawing money, or approving a role grant. Use it whenever the person asks for one of these. It never performs the step, never carries an amount, a recipient or an address, and never signs: the person does that in the app with their passkey.',
  mark: 'read',
  budget: 'none',
  card: 'hand_off',
  audience: 'signed_in',
  inputSchema: INPUT,
  outputSchema: HAND_OFF_SCHEMA,
  run(_ctx, input) {
    const title = HAND_OFF_INTENTS[input.intent];
    const link = appLink(input.intent);
    return Promise.resolve({ ok: true, value: { card: 'hand_off', v: 1, intent: input.intent, title, link }, text: `${title}: ${link}` });
  },
};
