import type { TenantDb } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';

it.each(['', '?deep=1', '?whoami=1', '?deep=1&whoami=1'])(
  'withdraws /healthz%s without touching dependencies',
  async (query) => {
    let draining = false;
    const keyResolution = vi.fn().mockResolvedValue(undefined);
    const queueHealth = vi.fn().mockResolvedValue({ status: 'ok', reasons: [] });
    const app = createApp({
      db: { keyResolution } as unknown as TenantDb,
      isDraining: () => draining,
      queueHealth,
    });
    expect((await app.request(`/healthz${query}`)).status).toBe(200);
    keyResolution.mockClear();
    queueHealth.mockClear();
    draining = true;
    const response = await app.request(`/healthz${query}`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'draining', version: expect.any(String) });
    expect(keyResolution).not.toHaveBeenCalled();
    expect(queueHealth).not.toHaveBeenCalled();
  },
);
