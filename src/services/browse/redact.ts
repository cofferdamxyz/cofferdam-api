// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The plane's port of the phone's privacy gate patterns (cofferdam-app `src/lib/privacyGate.ts`, workspace decisions
 * 0024 and 0037) for browsing runs (decision 0136 C3.7 and C4.2). Two uses:
 *
 *  - `redactText`: every browse result, every page title and every ask's text is redacted in place before it enters a
 *    model's messages, a card or the app. Unlike the phone's gate it keeps no originals (nothing is restored) and its
 *    tokens carry no number. An identifier (`findIdentifier`'s shapes) becomes `[ID]` instead of the whole result being
 *    withheld (`gateway.ts` withholds), so a crypto page stays readable.
 *  - `outboundHit`: the URL and body of every request a browsing run lets out pass it; a hit blocks the request.
 *
 * The phone's patterns in their order; the BIC is left out (a page's upper-case words are not a bank code) and the
 * loose phone pattern, which reads any run of 8 to 15 digits as a phone, is applied to text only, never to URLs,
 * where cache busters and timestamps would block ordinary page loads (`LOOSE_PHONE_IN_URLS`).
 */

import { DECIMAL_IDENTIFIER, HEX_IDENTIFIER } from '../../tools/identifiers.js';

export type RedactKind = 'EMAIL' | 'LINK' | 'ID' | 'ACCOUNT' | 'IBAN' | 'PHONE' | 'CARD' | 'DOC';

/** Whether the loose phone pattern also scans outbound URLs. Off: it would block most pages' asset requests. */
export const LOOSE_PHONE_IN_URLS = false;

const digits = (s: string) => s.replace(/\D/g, '');

/** Luhn checksum, so long amounts or ids are not mistaken for card numbers (the phone gate's). */
export function luhn(numberText: string): boolean {
  const d = digits(numberText);
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  return sum % 10 === 0;
}

interface Rule {
  kind: RedactKind;
  pattern: RegExp;
  accept?: (m: string) => boolean;
  /** Applied to page text; outbound checks skip a rule marked false. */
  outbound: boolean;
}

const LOOSE_PHONE: Rule = {
  kind: 'PHONE',
  pattern: /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d[\d\s.-]{6,}\d/g,
  accept: (m) => {
    const n = digits(m).length;
    return n >= 8 && n <= 15 && !/^\d{4}-\d{2}-\d{2}$/.test(m.trim());
  },
  outbound: LOOSE_PHONE_IN_URLS,
};

/** Order matters: the more specific patterns run first (the phone gate's order). */
const RULES: Rule[] = [
  { kind: 'EMAIL', pattern: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, outbound: true },
  { kind: 'LINK', pattern: /\bhttps?:\/\/[^\s"'<>]+/gi, outbound: false },
  { kind: 'ID', pattern: new RegExp(HEX_IDENTIFIER.source, 'g'), outbound: true },
  { kind: 'ID', pattern: new RegExp(DECIMAL_IDENTIFIER.source, 'g'), outbound: true },
  { kind: 'IBAN', pattern: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b/g, outbound: true },
  { kind: 'PHONE', pattern: /\+\d{1,3}(?:[\s.-]?\(?\d{1,5}\)?){2,5}/g, accept: (m) => digits(m).length >= 8 && digits(m).length <= 15, outbound: true },
  { kind: 'CARD', pattern: /\b\d(?:[ .-]?\d){12,18}\b/g, accept: luhn, outbound: true },
  { kind: 'ID', pattern: /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{3}-\d{2}-\d{4}\b/g, outbound: true },
  { kind: 'DOC', pattern: /\b[A-Z]{1,2}\d{6,8}\b/g, outbound: true },
  LOOSE_PHONE,
];

const TOKEN = /^\[[A-Z]+\]$/;

/** The text with every detected value replaced by `[KIND]`. Idempotent. */
export function redactText(text: string): string {
  let out = text;
  for (const rule of RULES) {
    out = out.replace(rule.pattern, (m: string) => {
      if (TOKEN.test(m)) return m;
      if (rule.accept && !rule.accept(m)) return m;
      return `[${rule.kind}]`;
    });
  }
  return out;
}

/** Decodes percent-encoding and `+` so `ana%40example.com` is seen as an email; a malformed escape is kept as written. */
function decoded(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** The kind of the first personal value or identifier in an outbound URL or body, or null (C3.7, rule 6). */
export function outboundHit(url: string, body?: string): RedactKind | null {
  for (const text of [url, decoded(url), ...(body !== undefined ? [body, decoded(body)] : [])]) {
    for (const rule of RULES) {
      if (!rule.outbound) continue;
      const re = new RegExp(rule.pattern.source, rule.pattern.flags.replace('g', ''));
      const m = re.exec(text);
      if (m && (!rule.accept || rule.accept(m[0]))) return rule.kind;
    }
  }
  // A body is text a person or page typed; the loose phone pattern applies there whatever `LOOSE_PHONE_IN_URLS` says.
  if (body !== undefined && !LOOSE_PHONE_IN_URLS) {
    for (const text of [body, decoded(body)]) {
      const re = new RegExp(LOOSE_PHONE.pattern.source);
      const m = re.exec(text);
      if (m && LOOSE_PHONE.accept!(m[0])) return 'PHONE';
    }
  }
  return null;
}
