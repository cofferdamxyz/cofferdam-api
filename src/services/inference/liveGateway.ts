// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The voice gateway's address for Google's Live route (workspace decision 0137 rule 7), from the Workers AI binding's
 * gateway, so the plane holds no account id in its config. Here because only `services/inference` touches `env.AI`.
 * The Gemini key travels in the address (`api_key`): the gateway's stored key does not apply to a real-time
 * connection (measured 2026-12-16).
 */

import type { Env } from '../../env.js';

const GOOGLE_PATH = 'ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/** The voice gateway's address for Google's Live route, from the binding (no account id in the config). */
export async function googleLiveUrl(env: Env): Promise<string | null> {
  if (!env.AI || !env.AI_GATEWAY_VOICE_ID) return null;
  try {
    const base = await (env.AI as unknown as { gateway(id: string): { getUrl(p: string): Promise<string> } }).gateway(env.AI_GATEWAY_VOICE_ID).getUrl('google');
    return `${base.replace(/\/$/, '')}/${GOOGLE_PATH}?api_key=${encodeURIComponent(env.GEMINI_LIVE_API_KEY ?? '')}`;
  } catch {
    return null;
  }
}

