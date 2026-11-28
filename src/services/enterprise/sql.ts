// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The slice of a Postgres client the enterprise stores use, so one store runs on
 * `pg` through Hyperdrive (build plan C1, not bound yet) and on PGlite in the
 * tests (`test/fixtures/enterprise/pglite.ts`). Parameters are always bound
 * (`$1`, `$2`, …), never interpolated.
 */
export interface SqlQueryable {
  query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<{ rows: R[] }>;
}

export interface SqlClient extends SqlQueryable {
  /** Runs `fn` in one transaction: committed when it resolves, rolled back when it throws. */
  transaction<T>(fn: (tx: SqlQueryable) => Promise<T>): Promise<T>;
}

/**
 * An account address (0x and 40 hex digits) alone or inside a longer string: the
 * pattern the schema's `opaque_ref` domain refuses. A 32-byte `companyAnchor` (64
 * hex digits) does not match.
 */
export const ADDRESS_LIKE = /0x[0-9a-f]{40}(?![0-9a-f])/i;

/** Throws when an opaque reference is empty, too long, or carries an address. */
export function assertOpaqueRef(field: string, value: string): void {
  if (typeof value !== 'string' || value.length < 1 || value.length > 200) {
    throw new EnterpriseInputError('bad_ref', `${field} must be 1 to 200 characters`);
  }
  if (ADDRESS_LIKE.test(value)) throw new EnterpriseInputError('address_in_ref', `${field} must never carry an address`);
}

export class EnterpriseInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'EnterpriseInputError';
  }
}

/** A timestamptz cell as a Date (`pg` and PGlite both answer Date; a string is parsed). */
export function asDate(v: unknown): Date {
  if (v instanceof Date) return v;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new Error('bad timestamp cell');
  return d;
}

export function asDateOrNull(v: unknown): Date | null {
  return v == null ? null : asDate(v);
}

/** An int4 or int8 cell as a number (an int8 may arrive as a bigint or a string). */
export function asInt(v: unknown): number {
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('bad integer cell');
  return n;
}
