// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The handle photo's one check (the founder, 2026-12-02): the plane keeps only
 * the 16 x 16 JPEG the app makes for its profile card (cofferdam-app
 * `src/lib/profile/avatar.ts`, THUMB_SIZE 16, THUMB_MAX_BYTES 2048), never a
 * clear photo. The phone blurs it on screen; at 16 pixels a side there is
 * nothing sharper to give away.
 *
 * `readPhoto` takes base64 with no `data:` prefix, decodes it to at most 2,048
 * bytes, and walks the JPEG's segments up to the scan: a start of image, then a
 * baseline, extended or progressive frame (SOF0, SOF1, SOF2) of 16 x 16 before
 * the scan, and no other frame type. Every APP1 to APP13, APP15 and comment
 * segment before the first scan (EXIF, XMP, ICC, a maker's notes, an embedded
 * thumbnail: where encoders write them) is dropped, so no metadata a phone
 * wrote is published; APP0 (JFIF) and APP14 (Adobe's colour transform) stay,
 * since a decoder reads them. From the first scan on the bytes are kept as
 * sent (whatever they hold, the size bounds them). The answer is the kept
 * bytes in base64, or null for anything else.
 */

/** The most bytes the photo decodes to: the app's THUMB_MAX_BYTES. */
export const PHOTO_MAX_BYTES = 2048;
/** The photo's side in pixels: the app's THUMB_SIZE. */
export const PHOTO_SIDE = 16;
/** The longest base64 text of PHOTO_MAX_BYTES bytes. */
export const PHOTO_MAX_CHARS = Math.ceil(PHOTO_MAX_BYTES / 3) * 4;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** SOF0, SOF1, SOF2: the frames the check reads. */
const READ_FRAMES = new Set([0xc0, 0xc1, 0xc2]);
/** Every other start of frame (lossless, hierarchical, arithmetic): refused. 0xc4 (DHT), 0xc8 (JPG) and 0xcc (DAC) are not frames. */
const OTHER_FRAMES = new Set([0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
/** Segments dropped before the photo is kept: APP1 to APP13, APP15, COM. */
const dropped = (marker: number) => (marker >= 0xe1 && marker <= 0xef && marker !== 0xee) || marker === 0xfe;

function decode(b64: string): Uint8Array | null {
  if (b64.length === 0 || b64.length > PHOTO_MAX_CHARS || !BASE64.test(b64)) return null;
  try {
    return Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

function encode(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The photo to keep, in base64, or null when the input is not a 16 x 16 JPEG of at most 2,048 bytes. */
export function readPhoto(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const bytes = decode(raw);
  if (!bytes || bytes.length > PHOTO_MAX_BYTES || bytes.length < 4) return null;
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  let framed = false;
  let at = 2;
  while (at < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    // Fill bytes (0xff runs) may precede a marker.
    let m = at + 1;
    while (m < bytes.length && bytes[m] === 0xff) m++;
    if (m >= bytes.length) return null;
    const marker = bytes[m]!;
    const seg = m + 1;
    // A marker with no length: RSTn and TEM never come before the scan; SOI again and EOI end it unframed.
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) return null;
    if (seg + 2 > bytes.length) return null;
    const length = (bytes[seg]! << 8) | bytes[seg + 1]!;
    if (length < 2 || seg + length > bytes.length) return null;
    const end = seg + length;

    if (OTHER_FRAMES.has(marker)) return null;
    if (READ_FRAMES.has(marker)) {
      // Frame header: length (2), precision (1), height (2), width (2), components (1), …
      if (framed || length < 8) return null;
      const height = (bytes[seg + 3]! << 8) | bytes[seg + 4]!;
      const width = (bytes[seg + 5]! << 8) | bytes[seg + 6]!;
      if (height !== PHOTO_SIDE || width !== PHOTO_SIDE) return null;
      framed = true;
    }
    if (marker === 0xda) {
      // The scan: everything from here on is entropy-coded data and later segments, kept as sent.
      if (!framed) return null;
      kept.push(bytes.subarray(at));
      break;
    }
    if (!dropped(marker)) kept.push(bytes.subarray(at, end));
    at = end;
  }
  if (!framed || at >= bytes.length) return null;

  const out = new Uint8Array(kept.reduce((n, k) => n + k.length, 0));
  let o = 0;
  for (const k of kept) {
    out.set(k, o);
    o += k.length;
  }
  return encode(out);
}
