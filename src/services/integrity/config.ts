// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * App Integrity's settings, read from the env. Off, and every route a 404,
 * unless `INTEGRITY_ENABLED` is exactly `"true"` and the secret and at least one
 * platform's app are set. Outside development and staging only Apple's
 * production environment counts; any other or an unset `ENVIRONMENT` is
 * production.
 */

import type { AppAttestEnvironment } from './appAttest.js';

export interface IntegrityEnv {
  ENVIRONMENT?: string;
  INTEGRITY_ENABLED?: string;
  /** Secret, 32 characters or more: seals challenges and certificates. Rotating it makes every phone attest again. */
  INTEGRITY_KEY?: string;
  /** `<team id>.<bundle id>`, comma separated. */
  INTEGRITY_IOS_APP_IDS?: string;
  /** The Android package. */
  INTEGRITY_ANDROID_PACKAGE?: string;
  /** SHA-256 of the signing certificates allowed, lower-case hex, comma separated. */
  INTEGRITY_ANDROID_SIGNERS?: string;
}

export interface IntegrityConfig {
  readonly secret: string;
  readonly iosAppIds: readonly string[];
  readonly iosEnvironments: readonly AppAttestEnvironment[];
  readonly androidPackage: string | null;
  readonly androidSigners: readonly string[];
}

/**
 * The debug certificate React Native's template publishes, key included, which
 * the Android builds are signed with today: anyone can sign with it, so it
 * vouches for nothing and counts on development and staging alone.
 */
const PUBLIC_DEBUG_SIGNER = 'fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c';

const list = (raw: string | undefined, shape: RegExp): string[] => (raw ?? '').split(',').map((s) => s.trim()).filter((s) => shape.test(s));

/** The settings, or null while App Integrity is off or not fully set. */
export function integrityConfigOf(env: IntegrityEnv): IntegrityConfig | null {
  if (env.INTEGRITY_ENABLED !== 'true' || !env.INTEGRITY_KEY || env.INTEGRITY_KEY.length < 32) return null;
  const iosAppIds = list(env.INTEGRITY_IOS_APP_IDS, /^[A-Z0-9]{10}\.[A-Za-z0-9.-]{1,155}$/);
  const test = env.ENVIRONMENT === 'development' || env.ENVIRONMENT === 'staging';
  const androidSigners = list(env.INTEGRITY_ANDROID_SIGNERS, /^[0-9a-f]{64}$/).filter((s) => test || s !== PUBLIC_DEBUG_SIGNER);
  const name = env.INTEGRITY_ANDROID_PACKAGE?.trim() ?? '';
  const androidPackage = androidSigners.length > 0 && /^[A-Za-z0-9_.]{1,255}$/.test(name) ? name : null;
  if (iosAppIds.length === 0 && !androidPackage) return null;
  return {
    secret: env.INTEGRITY_KEY,
    iosAppIds,
    iosEnvironments: test ? ['production', 'development'] : ['production'],
    androidPackage,
    androidSigners,
  };
}

/** An Android app as a certificate names it: a signer taken off the list stops its certificates at once. */
export const androidApp = (packageName: string, signer: string): string => `${packageName}:${signer}`;

/** The apps and levels a certificate may name under these settings. */
export function acceptedOf(config: IntegrityConfig): { apps: string[]; levels: string[] } {
  return {
    apps: [...config.iosAppIds, ...(config.androidPackage ? config.androidSigners.map((s) => androidApp(config.androidPackage!, s)) : [])],
    levels: [...config.iosEnvironments, 'tee', 'strongbox'],
  };
}
