// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env.js';
import { activityRoutes } from '../src/routes/activity.js';
import type * as ActivityService from '../src/services/activity.js';
import { ActivityRpcError } from '../src/services/activityScan.js';

const reads = vi.hoisted(() => ({ activity: vi.fn(), check: vi.fn() }));

vi.mock('../src/services/activity.js', async (original) => ({
  ...(await original<typeof ActivityService>()),
  getActivity: reads.activity,
  checkActivity: reads.check,
}));

describe('activity upstream errors', () => {
  const address = '0x' + 'a'.repeat(40);
  const url = 'https://provider.example/v2/private-api-key';

  it('keeps the keyed provider URL out of both public error responses', async () => {
    const upstream = new ActivityRpcError(`RPC ${url} refused the request`);
    reads.activity.mockRejectedValueOnce(upstream);
    reads.check.mockRejectedValueOnce(upstream);
    for (const path of ['/', '/check']) {
      const res = await activityRoutes.request(`${path}?address=${address}`, undefined, {} as Env);
      expect(res.status).toBe(502);
      const body = await res.text();
      expect(body).not.toContain(url);
      expect(JSON.parse(body)).toMatchObject({
        ok: false,
        error: path === '/' ? 'activity_fetch_failed' : 'activity_check_failed',
      });
    }
  });

  it('does not expose a non-RPC upstream error either', async () => {
    reads.activity.mockRejectedValueOnce(new Error(`Portal ${url} failed`));
    const res = await activityRoutes.request(`/?address=${address}`, undefined, {} as Env);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: 'activity_fetch_failed' });
  });
});
