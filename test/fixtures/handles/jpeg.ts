// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A tiny JPEG for the handle photo's tests, built segment by segment: SOI,
 * APP0 (JFIF), optional EXIF (APP1) and comment segments that carry `SECRET`,
 * a quantisation table, the frame (SOF0 by default) at the size asked, a
 * Huffman table, the scan header, `scan` bytes of entropy-coded data, EOI.
 */

export const SECRET = 'GPS 52.37N 4.89E Ana iPhone';

const seg = (marker: number, body: number[]) => [0xff, marker, ((body.length + 2) >> 8) & 0xff, (body.length + 2) & 0xff, ...body];
const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));

export function jpeg(o: { width?: number; height?: number; sof?: number; exif?: boolean; comment?: boolean; scan?: number } = {}): Uint8Array {
  const { width = 16, height = 16, sof = 0xc0, exif = true, comment = true, scan = 64 } = o;
  const bytes = [
    0xff, 0xd8,
    ...seg(0xe0, [...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...(exif ? seg(0xe1, [...ascii('Exif'), 0, 0, ...ascii(SECRET)]) : []),
    ...(comment ? seg(0xfe, ascii(SECRET)) : []),
    ...seg(0xdb, [0, ...Array<number>(64).fill(1)]),
    ...seg(sof, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0]),
    ...seg(0xc4, [0, 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    ...seg(0xda, [1, 1, 0, 0, 0x3f, 0]),
    ...Array<number>(scan).fill(0x2a),
    0xff, 0xd9,
  ];
  return Uint8Array.from(bytes);
}

export const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
export const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
