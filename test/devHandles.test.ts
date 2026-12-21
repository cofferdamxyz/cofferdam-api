// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.js';
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
import worker from '../src/dev/handles.js';

const call = (path: string, method = 'GET', env = {} as Env) =>
  worker.fetch(new Request('http://127.0.0.1:18085/v1/handles/' + path, { method }), env);

describe('private handle boundary', () => {
  it('rejects unrelated routes, query strings and wrong verbs', async () => {
    expect((await call('search')).status).toBe(404);
    expect((await call('rename', 'POST')).status).toBe(404);
    expect((await call('hold')).status).toBe(404);
    expect((await call('sample/available?q=x')).status).toBe(403);
  });
  it('refuses unconfigured and production environments', async () => {
    expect((await call('sample/available')).status).toBe(503);
    expect((await call('claim', 'POST', { ENVIRONMENT: 'production' } as Env)).status).toBe(503);
  });
});
