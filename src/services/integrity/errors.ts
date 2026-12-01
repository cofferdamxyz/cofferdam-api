// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** A refusal of App Integrity: a code, and never a value of the request. */
export class IntegrityError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'IntegrityError';
  }
}

export function refuse(code: string): never {
  throw new IntegrityError(code);
}
