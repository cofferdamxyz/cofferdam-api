// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A strict DER reader for the two things App Integrity reads: X.509
 * certificates and Android's key description. Definite, minimal lengths; every
 * byte accounted for; anything else is refused (`der`). It reads attacker's
 * bytes: no recursion of its own, every offset bounded by its parent.
 */

import type { Bytes } from './bytes.js';
import { refuse } from './errors.js';

export interface Tlv {
  /** The identifier's class: 0 universal, 2 context. */
  readonly cls: number;
  readonly constructed: boolean;
  readonly tag: number;
  readonly value: Bytes;
  /** The whole element, header included. */
  readonly raw: Bytes;
}

/** The elements one after another in `bytes`, all of it. */
export function readAll(bytes: Bytes, max = 64): Tlv[] {
  const out: Tlv[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (out.length >= max) refuse('der');
    const tlv = readAt(bytes, at);
    out.push(tlv);
    at += tlv.raw.length;
  }
  return out;
}

/** Exactly one element, filling `bytes`. */
export function readOne(bytes: Bytes): Tlv {
  const tlv = readAt(bytes, 0);
  if (tlv.raw.length !== bytes.length) refuse('der');
  return tlv;
}

function readAt(bytes: Bytes, start: number): Tlv {
  let at = start;
  const byte = (): number => {
    const b = bytes[at];
    if (b === undefined) refuse('der');
    at += 1;
    return b;
  };
  const id = byte();
  let tag = id & 0x1f;
  if (tag === 0x1f) {
    // High-tag-number form: base 128, minimal, at most three digits (Android's tags end at 724).
    tag = 0;
    for (let i = 0; ; i += 1) {
      const b = byte();
      if (i === 0 && b === 0x80) refuse('der');
      if (i >= 3) refuse('der');
      tag = tag * 128 + (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    if (tag < 31) refuse('der');
  }
  let length = byte();
  if (length === 0x80 || length > 0x83) refuse('der');
  if (length > 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i += 1) length = length * 256 + byte();
    if (length < 0x80 || length < 256 ** (count - 1)) refuse('der');
  }
  if (at + length > bytes.length) refuse('der');
  return {
    cls: id >> 6,
    constructed: (id & 0x20) !== 0,
    tag,
    value: bytes.slice(at, at + length),
    raw: bytes.slice(start, at + length),
  };
}

export function isUniversal(tlv: Tlv | undefined, tag: number, constructed = tag === 0x10 || tag === 0x11): tlv is Tlv {
  return tlv !== undefined && tlv.cls === 0 && tlv.tag === tag && tlv.constructed === constructed;
}

export function sequence(tlv: Tlv | undefined, max?: number): Tlv[] {
  if (!isUniversal(tlv, 0x10)) refuse('der');
  return readAll(tlv.value, max);
}

export function set(tlv: Tlv | undefined): Tlv[] {
  if (!isUniversal(tlv, 0x11)) refuse('der');
  return readAll(tlv.value);
}

export function octets(tlv: Tlv | undefined): Bytes {
  if (!isUniversal(tlv, 0x04)) refuse('der');
  return tlv.value;
}

/** A non-negative INTEGER or ENUMERATED, as a bigint. */
export function unsigned(tlv: Tlv | undefined, tag: 0x02 | 0x0a = 0x02): bigint {
  if (!isUniversal(tlv, tag)) refuse('der');
  const v = tlv.value;
  if (v.length === 0 || v.length > 64 || (v[0]! & 0x80) !== 0) refuse('der');
  if (v.length > 1 && v[0] === 0 && (v[1]! & 0x80) === 0) refuse('der');
  return v.reduce((n, b) => (n << 8n) | BigInt(b), 0n);
}

export function smallInt(tlv: Tlv | undefined, tag: 0x02 | 0x0a = 0x02): number {
  const n = unsigned(tlv, tag);
  if (n > 0x7fffffffn) refuse('der');
  return Number(n);
}

export function boolean(tlv: Tlv | undefined): boolean {
  if (!isUniversal(tlv, 0x01) || tlv.value.length !== 1) refuse('der');
  if (tlv.value[0] !== 0x00 && tlv.value[0] !== 0xff) refuse('der');
  return tlv.value[0] === 0xff;
}

/** An OBJECT IDENTIFIER's dotted form. */
export function oid(tlv: Tlv | undefined): string {
  if (!isUniversal(tlv, 0x06) || tlv.value.length === 0 || tlv.value.length > 32) refuse('der');
  const parts: number[] = [];
  let n = 0;
  let open = false;
  for (const b of tlv.value) {
    if (!open && b === 0x80) refuse('der');
    n = n * 128 + (b & 0x7f);
    if (n > 0xffffffff) refuse('der');
    open = (b & 0x80) !== 0;
    if (!open) {
      parts.push(n);
      n = 0;
    }
  }
  if (open) refuse('der');
  const first = parts.shift()!;
  const root = Math.min(2, Math.floor(first / 40));
  return [root, first - root * 40, ...parts].join('.');
}

/** A BIT STRING of whole bytes. */
export function bitString(tlv: Tlv | undefined): Bytes {
  if (!isUniversal(tlv, 0x03) || tlv.value.length < 2 || tlv.value[0] !== 0) refuse('der');
  return tlv.value.slice(1);
}

/** A UTCTime or GeneralizedTime in Zulu, as milliseconds. */
export function time(tlv: Tlv | undefined): number {
  const text = tlv ? new TextDecoder('latin1').decode(tlv.value) : '';
  let m: RegExpMatchArray | null = null;
  if (isUniversal(tlv, 0x17)) {
    m = text.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
    if (m) m[1] = `${Number(m[1]) >= 50 ? '19' : '20'}${m[1]}`;
  } else if (isUniversal(tlv, 0x18)) {
    m = text.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
  }
  if (!m) refuse('der');
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  if (Number.isNaN(ms)) refuse('der');
  return ms;
}
