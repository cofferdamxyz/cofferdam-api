// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The env shim for computer use (workspace decision 0136 C8, C10 step 3): the one place a browser is asked for. It
 * answers "unavailable" unless `COMPUTER_USE` is exactly `"on"`, the `BROWSER_RUN` service binding is present and a
 * driver factory exists, in that order, so the flag-off path never touches the binding. The real factory is `rpcDriver`:
 * the browser itself (`puppeteerDriver.ts`) runs in the Worker `cofferdam-browser` (`browser/`), which holds the only
 * `BROWSER` binding (the founder, 2026-12-15), and the plane drives it over Workers RPC (`remote.ts`).
 */

import type { Env } from '../../env.js';
import { COMPUTER_USE_FLAG, X402_PAYMENTS_FLAG, flagOn } from './contract.js';
import type { BrowserDriver } from './driver.js';
import type { BrowserRunBinding } from './remote.js';
import { rpcDriver } from './rpcDriver.js';

export type DriverFactory = (binding: BrowserRunBinding) => BrowserDriver;

/** The real driver's factory: Browser Run in `cofferdam-browser`, over the `BROWSER_RUN` service binding. */
export const REAL_DRIVER: DriverFactory | null = rpcDriver;

export type BrowserAvailability = { ok: true; driver: BrowserDriver } | { ok: false; reason: 'flag_off' | 'unbound' | 'no_driver' };

type BrowseEnv = Pick<Env, 'COMPUTER_USE' | 'BROWSER_RUN'>;

/** A fresh driver for one run, or why there is none. The flag is read first; the binding is never read with it off. */
export function browserFor(env: BrowseEnv, factory: DriverFactory | null = REAL_DRIVER): BrowserAvailability {
  if (!flagOn(env[COMPUTER_USE_FLAG])) return { ok: false, reason: 'flag_off' };
  const binding = env.BROWSER_RUN;
  if (!binding) return { ok: false, reason: 'unbound' };
  if (!factory) return { ok: false, reason: 'no_driver' };
  return { ok: true, driver: factory(binding) };
}

/** The two flags as the executor reads them before each action (the kill switch, C2.4). */
export function browseFlags(env: Pick<Env, 'COMPUTER_USE' | 'X402_PAYMENTS'>): { computerUse: unknown; x402Payments: unknown } {
  return { computerUse: env[COMPUTER_USE_FLAG], x402Payments: env[X402_PAYMENTS_FLAG] };
}
