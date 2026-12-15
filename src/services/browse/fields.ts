// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The field refusal (workspace decision 0136 C3.5, C3.10 and rule 1): `type` is refused on a password field, on
 * `autocomplete` `current-password`, `new-password`, `one-time-code` and every `cc-*`, on a field named or labelled like
 * a card, CVV, IBAN, national ID or one-time code, and on a file input; a click on a file input is refused too (no
 * upload). The refusal is mechanical, read from the node the driver reported, never the model's choice.
 */

import type { AxNode } from './driver.js';

export type FieldRefusal = 'login' | 'card' | 'file';

const LOGIN_AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code']);
const LOGIN_WORDS = /\b(?:pass(?:word|wd|code)?|senha|contrase(?:ñ|n)a|otp|one[\s-]?time|2fa|mfa|verification[\s-]?code|c(?:ó|o)digo\s+de\s+verifica|totp|pin)\b/i;
const CARD_WORDS =
  /\b(?:card[\s_-]?(?:number|no|num)|cc[\s_-]?(?:number|num|exp|csc)|credit[\s_-]?card|debit[\s_-]?card|cart(?:ã|a)o|tarjeta|cvv2?|cvc2?|csc|security[\s_-]?code|expir(?:y|ation)|iban|routing[\s_-]?number|account[\s_-]?number|sort[\s_-]?code|ssn|social[\s_-]?security|cpf|cnpj|rg|passport|passaporte|pasaporte|national[\s_-]?id|tax[\s_-]?id|dni|nif)\b/i;

/** Why `type` may not go into this node, or null when it may. */
export function refuseType(node: AxNode): FieldRefusal | null {
  const type = node.inputType?.toLowerCase();
  if (type === 'file') return 'file';
  if (type === 'password') return 'login';
  const ac = (node.autocomplete ?? '').toLowerCase().split(/\s+/);
  if (ac.some((t) => LOGIN_AUTOCOMPLETE.has(t))) return 'login';
  if (ac.some((t) => t.startsWith('cc-'))) return 'card';
  const words = [node.fieldName, node.label, node.name].filter((s): s is string => typeof s === 'string').join(' ').replace(/[_-]+/g, ' ');
  if (CARD_WORDS.test(words)) return 'card';
  if (LOGIN_WORDS.test(words)) return 'login';
  return null;
}

/** Why a click on this node is refused, or null: a file input would open an upload. */
export function refuseClick(node: AxNode): FieldRefusal | null {
  return node.inputType?.toLowerCase() === 'file' ? 'file' : null;
}

/** Whether the page is a sign-in wall: it shows a password field (C3.5: the run ends `needs_you` with `login_wanted`). */
export function isLoginWall(nodes: readonly AxNode[]): boolean {
  return nodes.some((n) => n.inputType?.toLowerCase() === 'password' || (n.autocomplete ?? '').toLowerCase().split(/\s+/).includes('current-password'));
}
