import type { TenantDb } from '@ocmgr/db';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, DEEP_HEALTH_CACHE_MS } from '../src/app.js';
import { RateLimiter } from '../src/rate-limit.js';
import { parseTrustProxy } from '../src/trusted-proxy.js';

afterEach(() => vi.useRealTimers());

it('coalesces and caches deep health snapshots, including failures', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  let finish: () => void = () => {};
  const keyResolution = vi.fn(async () => {});
  const queueHealth = vi.fn(async () => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    throw new Error('unavailable');
  });
  const app = createApp({ db: { keyResolution } as unknown as TenantDb, queueHealth });
  const first = app.request('/healthz?deep=1');
  const second = app.request('/healthz?deep=1');
  await vi.waitFor(() => expect(queueHealth).toHaveBeenCalledOnce());
  finish();
  expect((await first).status).toBe(503);
  expect((await second).status).toBe(503);
  expect((await app.request('/healthz?deep=1')).status).toBe(503);
  expect(keyResolution).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(DEEP_HEALTH_CACHE_MS);
  const refreshed = app.request('/healthz?deep=1');
  await vi.waitFor(() => expect(queueHealth).toHaveBeenCalledTimes(2));
  finish();
  expect((await refreshed).status).toBe(503);
  expect((await app.request('/healthz')).status).toBe(200);
  expect(keyResolution).toHaveBeenCalledTimes(3);
});

it('charges cached deep checks to the shared anonymous per-IP budget', async () => {
  const keyResolution = vi.fn(async () => {});
  const app = createApp({
    db: { keyResolution } as unknown as TenantDb,
    trustProxy: parseTrustProxy('1'),
    limiter: new RateLimiter({ limit: 1, intervalSeconds: 3600 }),
  });
  const request = (ip: string, path = '/healthz?deep=1') =>
    app.request(path, { headers: { 'x-forwarded-for': ip } });
  expect((await request('192.0.2.1')).status).toBe(200);
  expect((await request('192.0.2.1')).status).toBe(429);
  expect((await request('192.0.2.2')).status).toBe(200);
  expect(keyResolution).toHaveBeenCalledOnce();
  expect((await request('192.0.2.1', '/healthz')).status).toBe(200);
});

it('keeps client diagnostics request-specific and reports draining immediately', async () => {
  let draining = false;
  const app = createApp({
    db: { keyResolution: vi.fn(async () => {}) } as unknown as TenantDb,
    isDraining: () => draining,
    trustProxy: parseTrustProxy('1'),
  });
  expect((await app.request('/healthz?deep=1')).status).toBe(200);
  for (const ip of ['192.0.2.1', '192.0.2.2']) {
    const response = await app.request('/healthz?deep=1&whoami=1', {
      headers: { 'x-forwarded-for': ip },
    });
    expect(await response.json()).toMatchObject({ client: { ip } });
  }
  draining = true;
  const response = await app.request('/healthz?deep=1');
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ status: 'draining' });
});

it('renders request and rate-limit headers separately from the shared snapshot', async () => {
  const app = createApp({
    db: { keyResolution: vi.fn(async () => {}) } as unknown as TenantDb,
    limiter: new RateLimiter({ limit: 2, intervalSeconds: 3600 }),
  });
  for (const [id, remaining] of [
    ['first', '1'],
    ['second', '0'],
  ]) {
    const response = await app.request('/healthz?deep=1', {
      headers: { 'x-request-id': id ?? '' },
    });
    expect(response.headers.get('x-request-id')).toBe(id);
    expect(response.headers.get('x-ratelimit-remaining')).toBe(remaining);
  }
});
