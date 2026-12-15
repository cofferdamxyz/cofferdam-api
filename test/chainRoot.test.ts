// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { AccountMovedError, accountRootOf, chainRootOf } from '../src/services/accountSuccession.js';

const OLD = '0x' + 'a'.repeat(40);
const NEW = '0x' + 'b'.repeat(40);
const port = {
  record: async () => undefined,
  previousOf: async (a: string) => (a === NEW ? OLD : null),
  successorOf: async (a: string) => (a === OLD ? NEW : null),
};

describe('chainRootOf (a meter keyed on a moved chain’s root)', () => {
  it('answers the root itself where accountRootOf refuses it as moved', async () => {
    await expect(accountRootOf({}, OLD, port as never, 0)).rejects.toBeInstanceOf(AccountMovedError);
    expect(await chainRootOf({}, OLD, port as never)).toBe(OLD);
  });

  it('walks a successor back to the root, and answers an unchained account as itself', async () => {
    expect(await chainRootOf({}, NEW.toUpperCase().replace('0X', '0x'), port as never)).toBe(OLD);
    expect(await chainRootOf({}, '0x' + 'c'.repeat(40), port as never)).toBe('0x' + 'c'.repeat(40));
  });
});
