// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * `hand_off(intent)`'s runner (spec: `@cofferdam/tools` `catalogue/handOff.ts`; workspace decision 0134 rule 3): what
 * an agent answers when the person must act in the Cofferdam app (decision 0085's ruling (b); 0106 rule 7). It returns
 * the intent and a link to the app, nothing else: no amount, no recipient, no job, no address. The intents are the
 * package's one action vocabulary (`actions.ts`).
 */

import { HAND_OFF_INTENTS, type HandOffIntent } from '@cofferdam/tools/actions';
import { handOffText, type HandOff } from '@cofferdam/tools/catalogue/handOff';

import type { ToolRunner } from '../types.js';

/**
 * The app link for an intent. It carries the intent's name only.
 *
 * TODO(0085): the link format is open (decision 0085; `docs/architecture/job-card.md`, The handoff): the app declares
 * no universal link yet, drops a link's fragment and refuses one over 1,024 characters. This is the one function to
 * change when the founder rules it; until then the link is a placeholder on `id.cofferdam.xyz`, which hands off to the
 * app.
 */
export function appLink(intent: HandOffIntent): string {
  return `https://id.cofferdam.xyz/handoff/${intent}`;
}

export const runHandOff: ToolRunner<{ intent: HandOffIntent }, HandOff> = (_ctx, input) => {
  const value: HandOff = { card: 'hand_off', v: 1, intent: input.intent, title: HAND_OFF_INTENTS[input.intent], link: appLink(input.intent) };
  return Promise.resolve({ ok: true, value, text: handOffText(value) });
};
