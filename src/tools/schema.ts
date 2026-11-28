// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The subset of JSON Schema the tool layer writes (`src/tools/`, workspace
 * build plan B3): every tool's `inputSchema` and `outputSchema` is published
 * to MCP clients as written here, and the same schema checks a call's
 * arguments before the tool runs, so what a client is told and what the plane
 * accepts cannot drift. The tests check every result's `structuredContent`
 * against its `outputSchema` with the same function.
 *
 * Supported: `type` (one or a list), `enum`, `const`, `properties`,
 * `required`, `additionalProperties: false`, `items`, `minItems`, `maxItems`,
 * `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`, `description`.
 * Anything else is a programming error the tests catch (`unsupportedKeys`).
 */

export type JsonType = 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null';

export interface JsonSchema {
  type?: JsonType | JsonType[];
  description?: string;
  enum?: readonly (string | number | boolean | null)[];
  const?: string | number | boolean | null;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: false;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
}

const KNOWN = new Set([
  'type',
  'description',
  'enum',
  'const',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
]);

/** Keys of a schema (and its children) this validator does not read: a schema must have none. */
export function unsupportedKeys(schema: JsonSchema, path = '$'): string[] {
  const out: string[] = [];
  for (const k of Object.keys(schema)) if (!KNOWN.has(k)) out.push(`${path}.${k}`);
  for (const [name, child] of Object.entries(schema.properties ?? {})) out.push(...unsupportedKeys(child, `${path}.${name}`));
  if (schema.items) out.push(...unsupportedKeys(schema.items, `${path}[]`));
  return out;
}

function typeOf(v: unknown): JsonType | 'undefined' | 'other' {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number') return Number.isFinite(v) ? (Number.isInteger(v) ? 'integer' : 'number') : 'other';
  if (typeof v === 'object') return 'object';
  return v === undefined ? 'undefined' : 'other';
}

function typeMatches(want: JsonType, got: ReturnType<typeof typeOf>): boolean {
  return want === got || (want === 'number' && got === 'integer');
}

/**
 * The first violation of `schema` by `value`, as a JSON path and a short
 * reason, or null when the value conforms. The reason never quotes the value:
 * arguments may carry a hirer's words, which never reach a log.
 */
export function violation(schema: JsonSchema, value: unknown, path = '$'): string | null {
  const got = typeOf(value);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(t, got))) return `${path}: expected ${types.join(' or ')}`;
  }
  if (schema.const !== undefined && value !== schema.const) return `${path}: not the expected value`;
  if (schema.enum && !schema.enum.includes(value as never)) return `${path}: not one of the allowed values`;
  if (got === 'string') {
    const s = value as string;
    if (schema.minLength != null && s.length < schema.minLength) return `${path}: shorter than ${schema.minLength}`;
    if (schema.maxLength != null && s.length > schema.maxLength) return `${path}: longer than ${schema.maxLength}`;
    if (schema.pattern != null && !new RegExp(schema.pattern, 'u').test(s)) return `${path}: not in the expected format`;
  }
  if (got === 'integer' || got === 'number') {
    const n = value as number;
    if (schema.minimum != null && n < schema.minimum) return `${path}: under ${schema.minimum}`;
    if (schema.maximum != null && n > schema.maximum) return `${path}: over ${schema.maximum}`;
  }
  if (got === 'array') {
    const a = value as unknown[];
    if (schema.minItems != null && a.length < schema.minItems) return `${path}: fewer than ${schema.minItems} items`;
    if (schema.maxItems != null && a.length > schema.maxItems) return `${path}: more than ${schema.maxItems} items`;
    if (schema.items) {
      for (let i = 0; i < a.length; i++) {
        const v = violation(schema.items, a[i], `${path}[${i}]`);
        if (v) return v;
      }
    }
  }
  if (got === 'object') {
    const o = value as Record<string, unknown>;
    for (const k of schema.required ?? []) if (!Object.hasOwn(o, k) || o[k] === undefined) return `${path}.${k}: required`;
    for (const [k, v] of Object.entries(o)) {
      // Own properties only: a key such as `constructor` or `__proto__` must not find Object's members as its schema.
      const child = schema.properties && Object.hasOwn(schema.properties, k) ? schema.properties[k] : undefined;
      if (!child) {
        if (schema.additionalProperties === false) return `${path}.${k}: not allowed`;
        continue;
      }
      if (v === undefined) continue;
      const bad = violation(child, v, `${path}.${k}`);
      if (bad) return bad;
    }
  }
  return null;
}
