// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * An attestation in, a certificate out (`token.ts`). No account is named and
 * nothing is kept. A replayed attestation buys nothing: its certificate names
 * a key the replayer does not hold.
 */

import { verifyAppAttestation } from './appAttest.js';
import { attestHash } from './assertion.js';
import { fromBase64Url, type Bytes } from './bytes.js';
import { androidApp, type IntegrityConfig } from './config.js';
import { refuse } from './errors.js';
import { verifyKeyAttestation } from './keyAttestation.js';
import type { RevocationList } from './revocation.js';
import { openChallenge, sealCertificate } from './token.js';

export const MAX_ATTEST_BODY = 32 * 1024;
const MAX_CERT = 8 * 1024;

export async function attest(
  body: unknown,
  config: IntegrityConfig,
  revocation: RevocationList,
  now: number,
): Promise<{ certificate: string; expiresAt: number; platform: 'ios' | 'android' }> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse('body');
  const b = body as Record<string, unknown>;
  const challenge = await attestHash(await openChallenge(config.secret, b.challenge, now));

  if (b.platform === 'ios') {
    if (Object.keys(b).some((k) => !['platform', 'challenge', 'keyId', 'attestation'].includes(k))) return refuse('body');
    const keyId = fromBase64Url(b.keyId, 32);
    const object = fromBase64Url(b.attestation, 16 * 1024);
    if (!keyId || keyId.length !== 32 || !object) return refuse('body');
    const key = await verifyAppAttestation(object, keyId, challenge, { appIds: config.iosAppIds, environments: config.iosEnvironments }, now);
    return { ...(await sealCertificate(config.secret, { platform: 'ios', point: key.point, app: key.appId, level: key.environment }, now)), platform: 'ios' };
  }

  if (b.platform === 'android') {
    if (Object.keys(b).some((k) => !['platform', 'challenge', 'chain'].includes(k))) return refuse('body');
    if (!config.androidPackage) return refuse('app_id');
    if (!Array.isArray(b.chain) || b.chain.length < 4 || b.chain.length > 5) return refuse('body');
    const chain: Bytes[] = b.chain.map((c: unknown) => fromBase64Url(c, MAX_CERT) ?? refuse('body'));
    const key = await verifyKeyAttestation(
      chain,
      challenge,
      { packageName: config.androidPackage, signingDigests: config.androidSigners, isRevoked: await revocation.isRevoked(now) },
      now,
    );
    return { ...(await sealCertificate(config.secret, { platform: 'android', point: key.point, app: androidApp(config.androidPackage, key.signer), level: key.securityLevel }, now)), platform: 'android' };
  }
  return refuse('body');
}
