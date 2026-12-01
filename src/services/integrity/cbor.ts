// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The part of CBOR App Attest uses: unsigned and negative integers, byte and
 * text strings, arrays and maps, definite lengths only. Everything else
 * (floats, tags, indefinite lengths, duplicate keys) is refused.
 */

import type { Bytes } from './bytes.js';
import { refuse } from './errors.js';

export type Cbor = number | string | Bytes | Cbor[] | Map<number | string, Cbor>;

const MAX_DEPTH = 6;
const MAX_ITEMS = 64;

/** One item filling `bytes`. */
export function decodeCbor(bytes: Bytes): Cbor {
  const [value, end] = decodeCborPrefix(bytes);
  if (end !== bytes.length) refuse('cbor');
  return value;
}

/** The first item of `bytes` and where it ends. */
export function decodeCborPrefix(bytes: Bytes, start = 0): [Cbor, number] {
  let at = start;
  const take = (n: number): Bytes => {
    if (n > bytes.length - at) refuse('cbor');
    const out = bytes.slice(at, at + n);
    at += n;
    return out;
  };
  const item = (depth: number): Cbor => {
    if (depth > MAX_DEPTH) refuse('cbor');
    const head = take(1)[0]!;
    const major = head >> 5;
    const info = head & 0x1f;
    let n = info;
    if (info >= 24) {
      const width = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : 0;
      if (width === 0) refuse('cbor');
      n = take(width).reduce((v, b) => v * 256 + b, 0);
    }
    switch (major) {
      case 0:
        return n;
      case 1:
        return -1 - n;
      case 2:
        return take(n);
      case 3:
        try {
          return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(take(n));
        } catch {
          return refuse('cbor');
        }
      case 4: {
        if (n > MAX_ITEMS) refuse('cbor');
        const out: Cbor[] = [];
        for (let i = 0; i < n; i += 1) out.push(item(depth + 1));
        return out;
      }
      case 5: {
        if (n > MAX_ITEMS) refuse('cbor');
        const out = new Map<number | string, Cbor>();
        for (let i = 0; i < n; i += 1) {
          const key = item(depth + 1);
          if ((typeof key !== 'number' && typeof key !== 'string') || out.has(key)) refuse('cbor');
          out.set(key, item(depth + 1));
        }
        return out;
      }
      default:
        return refuse('cbor');
    }
  };
  const value = item(0);
  return [value, at];
}
