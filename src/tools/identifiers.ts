// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * What no tool takes or answers (workspace decision 0106, rules 4 and 11;
 * decision 0085, rule 6): an account, company or worker address, a nullifier
 * or a passport identifier. Everything a tool answers passes through the
 * customer's AI provider, so the registry scans every argument before a tool
 * runs and every result before it leaves (`registry.ts`), whatever the tool's
 * own code does.
 *
 * The scan is deliberately broad: any `0x` run of 40 hex digits or more (an
 * address, a `bytes32` such as a `companyAnchor`, a nullifier or a proof
 * value in hex) and any run of 40 decimal digits or more (a nullifier as a
 * field element). No tool has a reason to carry either; a company is named by
 * its domain, never its anchor.
 *
 * `streetAddress` is the input-side heuristic for the one thing `draft_job`'s
 * description tells the agent to leave out: a number next to a street word,
 * in English, Portuguese and Spanish. It is a backstop, not a parser; the
 * strict AI Gateway's DLP stays the second shield (decision 0021).
 */

export const HEX_IDENTIFIER = /0x[0-9a-fA-F]{40,}/;
export const DECIMAL_IDENTIFIER = /(?<!\d)\d{40,}(?!\d)/;

/** The JSON path of the first string (or key) that carries an address-like identifier, or null. */
export function findIdentifier(value: unknown, path = '$', seen: Set<unknown> = new Set()): string | null {
  if (typeof value === 'string') return HEX_IDENTIFIER.test(value) || DECIMAL_IDENTIFIER.test(value) ? path : null;
  if (typeof value === 'bigint') return DECIMAL_IDENTIFIER.test(value.toString()) ? path : null;
  if (typeof value === 'number') return null;
  if (!value || typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findIdentifier(value[i], `${path}[${i}]`, seen);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (HEX_IDENTIFIER.test(k) || DECIMAL_IDENTIFIER.test(k)) return `${path}.<key>`;
    const hit = findIdentifier(v, `${path}.${k}`, seen);
    if (hit) return hit;
  }
  return null;
}

// English writes the number first ("123 Main Street", "1200 W 6th St"); "drive" is left out, since a driver's
// job says "a 30 minute drive".
const AFTER_NUMBER = ['street', 'st', 'avenue', 'ave', 'road', 'rd', 'boulevard', 'blvd', 'lane', 'ln', 'terrace', 'highway', 'hwy', 'parkway', 'pkwy'];
// Portuguese and Spanish write the street word first ("Rua Augusta, 1500", "Av. Paulista 1000", "Calle 5 #12-34"),
// and a flat's number follows its abbreviation ("apt 4B", "apto 12", "depto 3"). Words a job uses for other things
// are left out: "apartment", "apartamento" and "departamento" ("clean my apartment 2 times a week"), "largo" (Spanish
// "long"), "carrera", "estrada" and "rodovia" ("a road", as in a driver's job).
const BEFORE_NUMBER = ['rua', 'avenida', 'av', 'travessa', 'alameda', 'praca', 'calle', 'cra', 'avda', 'calzada', 'apt', 'apto', 'depto', 'bloco'];
const NUMBER_THEN_STREET = new RegExp(`(?<![\\p{L}\\p{N}])\\d{1,6}[a-z]?\\s+(?:[\\p{L}\\p{N}'.-]+\\s+){0,2}(?:${AFTER_NUMBER.join('|')})\\.?(?![\\p{L}\\p{N}])`, 'iu');
const STREET_THEN_NUMBER = new RegExp(`(?<![\\p{L}\\p{N}])(?:${BEFORE_NUMBER.join('|')})\\.?\\s+(?:[\\p{L}\\p{N}'.-]+\\s+){0,3}?(?:n[ºo°.]?\\s*|#\\s*)?\\d{1,6}[a-z]?(?![\\p{L}\\p{N}])`, 'iu');

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}+/gu, '');

/** Whether the text looks like it carries a street address (a number beside a street word). */
export function streetAddress(text: string): boolean {
  const t = fold(text).replace(/,/g, ' ');
  return NUMBER_THEN_STREET.test(t) || STREET_THEN_NUMBER.test(t);
}
