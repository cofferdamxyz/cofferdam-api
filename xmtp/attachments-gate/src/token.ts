// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A Privacy Pass token as the gate reads it (RFC 9577 `PrivateToken`, token type 2: RSABSSA-SHA384-PSS-Deterministic
 * over 2048-bit keys; workspace decision 0093, rule 4): exactly 354 bytes, its challenge the attachment issuer's
 * (`ATTACHMENT_ISSUER_NAME`, no redemption context, no origin info, the one challenge every phone blinds under, so
 * tokens are bought ahead of need), its key one of a live epoch's class keys, its signature valid under that key.
 */

import { Token } from '@cloudflare/privacypass-ts/lib/src/auth_scheme/private_token.js';
import { BLIND_RSA, BlindRSAMode, Origin } from '@cloudflare/privacypass-ts/lib/src/pub_verif_token.js';

import { ATTACHMENT_ISSUER_NAME } from '../../../src/services/attachments/classes.js';
import { fromB64url, sha256, toHex, type GateKey } from './keys.js';

/** token_type (2) + nonce (32) + challenge digest (32) + token key id (32) + authenticator (256). */
export const TOKEN_BYTES = 2 + 32 + 32 + 32 + 256;

const origin = new Origin(BlindRSAMode.PSS);

let challengeDigest: Promise<string> | null = null;

/** SHA-256 of the one challenge attachment tokens are made under, hex. */
export function attachmentChallengeDigest(): Promise<string> {
  challengeDigest ??= sha256(origin.createTokenChallenge(ATTACHMENT_ISSUER_NAME, new Uint8Array(0)).serialize()).then(toHex);
  return challengeDigest;
}

/** The token of `Authorization: PrivateToken token=<base64url>`, or null. */
export function readAuthorization(header: string | null): Uint8Array | null {
  const m = /^PrivateToken\s+token="?([A-Za-z0-9_-]+={0,2})"?\s*$/.exec(header ?? '');
  if (!m) return null;
  try {
    return fromB64url(m[1]!.replace(/=+$/, ''));
  } catch {
    return null;
  }
}

export type TokenCheck =
  | { ok: true; key: GateKey; spentKey: string }
  | { ok: false; error: 'token_malformed' | 'token_challenge' | 'token_key' | 'token_invalid' };

/**
 * Checks a token: shape, challenge, a live key the gate knows, then the signature. `lookup` finds a key by its id;
 * `spentKey` is SHA-256 of the nonce and key id, what the spent table keeps.
 */
export async function checkToken(bytes: Uint8Array, lookup: (keyId: string) => Promise<GateKey | null>, now: number): Promise<TokenCheck> {
  if (bytes.length !== TOKEN_BYTES || bytes[0] !== 0 || bytes[1] !== 2) return { ok: false, error: 'token_malformed' };
  let token: Token;
  try {
    token = Token.deserialize(BLIND_RSA, bytes);
  } catch {
    return { ok: false, error: 'token_malformed' };
  }
  const { nonce, tokenKeyId } = token.authInput;
  if (toHex(token.authInput.challengeDigest) !== (await attachmentChallengeDigest())) return { ok: false, error: 'token_challenge' };
  const key = await lookup(toHex(tokenKeyId));
  if (!key || now < key.notBefore || now >= key.notAfter) return { ok: false, error: 'token_key' };
  let valid: boolean;
  try {
    valid = await origin.verify(token, key.publicKey);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, error: 'token_invalid' };
  const both = new Uint8Array(nonce.length + tokenKeyId.length);
  both.set(nonce);
  both.set(tokenKeyId, nonce.length);
  return { ok: true, key, spentKey: toHex(await sha256(both)) };
}
