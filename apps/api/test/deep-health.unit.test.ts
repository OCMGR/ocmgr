import type { TenantDb } from '@ocmgr/db';
import type { EventsClient } from '@ocmgr/events';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, DEEP_HEALTH_CACHE_MS, DEEP_HEALTH_CHECK_BUDGET_MS } from '../src/app.js';
import { RateLimiter } from '../src/rate-limit.js';
import { parseTrustProxy } from '../src/trusted-proxy.js';
import { VERSION } from '../src/version.js';

afterEach(() => vi.useRealTimers());

it.each(['/healthz', '/healthz?deep=1', '/healthz?whoami=1', '/healthz?deep=1&whoami=1'])(
  'preserves the database-unreachable response at %s',
  async (path) => {
    const app = createApp({
      db: {
        keyResolution: async () => {
          throw new Error('SECRET-MARKER');
        },
      } as unknown as TenantDb,
      eventsClient: () => ({ health: async () => ({ ok: true }) }) as unknown as EventsClient,
      queueHealth: async () => {
        throw new Error('queue unavailable');
      },
    });
    const response = await app.request(path);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'error',
      database: 'unreachable',
      version: VERSION,
    });
  },
);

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

const never = () => new Promise<never>(() => {});
it.each(['outpost', 'queue', 'database', 'all'] as const)(
  'bounds a stalled %s check and starts all deep checks concurrently',
  async (slow) => {
    vi.useFakeTimers();
    const keyResolution = vi.fn(slow === 'database' || slow === 'all' ? never : async () => {});
    const health = vi.fn(slow === 'outpost' || slow === 'all' ? never : async () => ({ ok: true }));
    const queueHealth = vi.fn(
      slow === 'queue' || slow === 'all' ? never : async () => ({ status: 'ok' as const }),
    );
    const requestLog = vi.fn();
    const app = createApp({
      requestLog,
      db: { keyResolution } as unknown as TenantDb,
      eventsClient: () => ({ health }) as unknown as EventsClient,
      queueHealth: queueHealth as unknown as NonNullable<
        Parameters<typeof createApp>[0]['queueHealth']
      >,
    });
    let done = false;
    const pending = Promise.resolve(app.request('/healthz?deep=1')).then((r) => {
      done = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(keyResolution).toHaveBeenCalledOnce();
    expect(health).toHaveBeenCalledOnce();
    expect(queueHealth).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(DEEP_HEALTH_CHECK_BUDGET_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;
    expect(response.status).toBe(slow === 'outpost' ? 200 : 503);
    const body = (await response.json()) as {
      timedOutChecks: string[];
      latencyMs: number;
      outpost?: { ok: boolean; detail: string };
    };
    if (slow === 'database' || slow === 'all') {
      expect(body).toEqual({ status: 'error', database: 'unreachable', version: VERSION });
    } else {
      expect(body.timedOutChecks).toEqual([slow]);
      expect(body.latencyMs).toBe(DEEP_HEALTH_CHECK_BUDGET_MS);
      if (slow === 'outpost') {
        expect(body.outpost).toEqual({ ok: false, detail: 'timed out' });
        expect(requestLog.mock.calls.filter(([m]) => m === 'healthz outpost failing')).toEqual([
          ['healthz outpost failing', { req_id: expect.any(String), error: 'timed out' }],
        ]);
      }
    }
    expect(vi.getTimerCount()).toBe(0);
    expect((await app.request('/healthz?deep=1')).status).toBe(response.status);
    expect(health).toHaveBeenCalledOnce();
  },
);

it('reports a rejected Outpost probe without failing deep health or leaking its error', async () => {
  const requestLog = vi.fn();
  const app = createApp({
    requestLog,
    db: { keyResolution: async () => {} } as unknown as TenantDb,
    eventsClient: () =>
      ({
        health: async () => {
          throw new Error('SECRET-MARKER');
        },
      }) as unknown as EventsClient,
  });
  const response = await app.request('/healthz?deep=1');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    outpost: { ok: false, detail: 'unavailable' },
    queue: 'not in this process',
  });
  expect(requestLog).toHaveBeenCalledWith(
    'healthz outpost failing',
    expect.objectContaining({ error: 'Error' }),
  );
  expect(JSON.stringify(requestLog.mock.calls)).not.toContain('SECRET-MARKER');
});

it('bounds deep diagnostics with whoami while keeping the caller data request-specific', async () => {
  vi.useFakeTimers();
  const app = createApp({
    db: { keyResolution: async () => {} } as unknown as TenantDb,
    queueHealth: never,
    trustProxy: parseTrustProxy('1'),
  });
  const pending = app.request('/healthz?deep=1&whoami=1', {
    headers: { 'x-forwarded-for': '192.0.2.1' },
  });
  await vi.advanceTimersByTimeAsync(DEEP_HEALTH_CHECK_BUDGET_MS);
  const response = await pending;
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    timedOutChecks: ['queue'],
    client: { ip: '192.0.2.1' },
  });
});
