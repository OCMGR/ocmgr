import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destinationsWithStats } from '../src/delivery-stats.js';
import { DELIVERY_STATS_CACHE_CAPACITY, DeliveryStatsCache } from '../src/delivery-stats-cache.js';
import { createOutpostClient, type EventsClient } from '../src/outpost.js';

const now = new Date('2026-10-20T12:00:00Z');
const point = (destination: string, status: string, day: string, count: unknown, code = '') => ({
  timeBucket: new Date(day),
  dimensions: { destination_id: destination, status, code },
  metrics: { count },
});
const complete = (data: ReturnType<typeof point>[]) => ({ data, metadata: { truncated: false } });
function client() {
  return {
    destinations: vi.fn(async () => [{ id: 'd1' }, { id: 'd2' }, { id: 'unused' }]),
    attemptMetrics: vi.fn(async () => complete([])),
    lastDeliveredAt: vi.fn(async (_ws: string, _id: string): Promise<string | null> => null),
    attempts: vi.fn(() => {
      throw new Error('Never page attempts for statistics');
    }),
  };
}

describe('destination delivery statistics', () => {
  it('uses one tenant aggregate for multiple destinations and preserves rolling counts and UTC days', async () => {
    const fake = client();
    fake.attemptMetrics.mockResolvedValue(
      complete([
        point('d1', 'failed', '2026-10-13', 3, '500'), // oldest partial day: counts only
        point('d1', 'failed', '2026-10-19', 2, '500'),
        point('d1', 'success', '2026-10-20', 250_000, '200'),
        point('d2', 'failed', '2026-10-20', 4, 'dns_error'),
        point('d2', 'failed', '2026-10-20', 1, 'unsafe private message@example.com'),
        point('d2', 'failed', '2026-10-20', 2, ''),
        point('deleted', 'success', '2026-10-20', 8),
      ]),
    );
    fake.lastDeliveredAt.mockImplementation(async (_ws, id) =>
      id === 'd1' ? '2026-09-01T00:00:00.000Z' : null,
    );
    const rows = await destinationsWithStats(fake as unknown as EventsClient, 'workspace', 7, now);
    expect(fake.attemptMetrics).toHaveBeenCalledExactlyOnceWith('workspace', 7, now);
    expect(fake.attempts).not.toHaveBeenCalled();
    expect(rows[0]?.deliveryStats).toMatchObject({
      windowDays: 7,
      lastDeliveredAt: '2026-09-01T00:00:00.000Z',
      counts: { delivered: 250_000, failed: 5, skipped: 0, held: 0 },
      byReason: [{ status: 'failed', reason: '500', count: 5 }],
    });
    expect(rows[0]?.deliveryStats?.days).toEqual([
      ...['14', '15', '16', '17', '18'].map((day) => ({
        date: `2026-10-${day}`,
        delivered: 0,
        failed: 0,
      })),
      { date: '2026-10-19', delivered: 0, failed: 2 },
      { date: '2026-10-20', delivered: 250_000, failed: 0 },
    ]);
    expect(rows[1]?.deliveryStats?.byReason).toEqual([
      { status: 'failed', reason: 'dns_error', count: 4 },
      { status: 'failed', reason: 'unknown', count: 3 },
    ]);
    expect(rows[2]?.deliveryStats?.counts).toEqual({
      delivered: 0,
      failed: 0,
      skipped: 0,
      held: 0,
    });
  });
  it('starts metrics and all latest-success lookups concurrently, and keeps counts if a lookup fails', async () => {
    const fake = client();
    const finishes: ((value: string | null) => void)[] = [];
    fake.lastDeliveredAt.mockImplementation(() => new Promise((resolve) => finishes.push(resolve)));
    const result = destinationsWithStats(fake as unknown as EventsClient, 'w', 1, now);
    await vi.waitFor(() => expect(finishes).toHaveLength(3));
    expect(fake.attemptMetrics).toHaveBeenCalledTimes(1);
    for (const finish of finishes) finish(null);
    expect((await result).every((row) => row.deliveryStats?.lastDeliveredAt === null)).toBe(true);
    fake.lastDeliveredAt.mockRejectedValue(new Error('unavailable'));
    expect(
      (await destinationsWithStats(fake as unknown as EventsClient, 'w', 1, now))[0]?.deliveryStats,
    ).toMatchObject({ lastDeliveredAt: null });
  });
  it('lists destinations with null statistics on metrics failure', async () => {
    const fake = client();
    fake.attemptMetrics.mockRejectedValue(new Error('unavailable'));
    expect(await destinationsWithStats(fake as unknown as EventsClient, 'w', 1, now)).toEqual([
      { id: 'd1', deliveryStats: null, deliveryDegraded: true },
      { id: 'd2', deliveryStats: null, deliveryDegraded: true },
      { id: 'unused', deliveryStats: null, deliveryDegraded: true },
    ]);
  });
  it.each([
    { data: [], metadata: { truncated: true } },
    { data: [] },
    complete([point('d1', 'success', '2026-10-20', -1)]),
    complete([point('d1', 'success', '2026-10-20', '2')]),
    complete([point('d1', 'pending', '2026-10-20', 2)]),
    complete([point('d1', 'success', '2026-10-20T12:00:00Z', 2)]),
    complete([point('d1', 'success', '2026-10-12', 2)]),
  ])('refuses incomplete or unrepresentable metrics: %j', async (metrics) => {
    const fake = client();
    fake.attemptMetrics.mockResolvedValue(metrics as ReturnType<typeof complete>);
    expect(
      (await destinationsWithStats(fake as unknown as EventsClient, 'w', 7, now))[0]?.deliveryStats,
    ).toBeNull();
  });
  it('does not request metrics for an empty list', async () => {
    const fake = client();
    fake.destinations.mockResolvedValue([]);
    expect(await destinationsWithStats(fake as unknown as EventsClient, 'w', 7, now)).toEqual([]);
    expect(fake.attemptMetrics).not.toHaveBeenCalled();
  });
});

let instance = 0;
function transport() {
  const requests: Request[] = [];
  const hanging = new Set<string>();
  const failed = new Map<string, number>();
  const replies = new Map<string, unknown>();
  const destination = {
    id: 'd1',
    type: 'webhook',
    topics: ['member.created'],
    config: { url: 'https://receiver.example/hook' },
    credentials: {},
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    disabled_at: null,
  };
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    const url = new URL(request.url);
    if (hanging.has(url.pathname))
      return new Promise<Response>((_, reject) =>
        request.signal.addEventListener('abort', () => reject(request.signal.reason), {
          once: true,
        }),
      );
    if (failed.has(url.pathname))
      return Response.json(
        { message: 'query too broad or unavailable' },
        { status: failed.get(url.pathname) ?? 503 },
      );
    if (replies.has(url.pathname)) return Response.json(replies.get(url.pathname));
    if (url.pathname.endsWith('/metrics/attempts'))
      return Response.json({ data: [], metadata: { truncated: false } });
    if (url.pathname.endsWith('/attempts')) return Response.json({ models: [], pagination: {} });
    if (url.pathname.endsWith('/destination-types'))
      return Response.json([{ type: 'webhook', config_fields: [], credential_fields: [] }]);
    return Response.json(destination);
  });
  const config = { url: `https://stats-${instance++}.example`, apiKey: 'test' };
  return {
    requests,
    hanging,
    failed,
    replies,
    client: () => createOutpostClient(config),
  };
}

describe('real Outpost SDK with fake HTTP and timers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it('decodes real SDK metric buckets and an all-history latest success into the existing output', async () => {
    const f = transport();
    f.replies.set('/api/v1/metrics/attempts', {
      data: [
        {
          time_bucket: '2026-10-20T00:00:00Z',
          dimensions: { destination_id: 'd1', status: 'success', code: '200' },
          metrics: { count: 250_000 },
        },
      ],
      metadata: { truncated: false, row_count: 1, row_limit: 100000, granularity: '1d' },
    });
    f.replies.set('/api/v1/attempts', {
      models: [
        {
          id: 'attempt',
          tenant_id: 'w',
          destination_id: 'd1',
          status: 'success',
          time: '2026-10-20T11:59:59Z',
        },
      ],
      pagination: {},
    });
    const sdk = {
      ...f.client(),
      destinations: async () => [{ id: 'd1' }],
    } as unknown as EventsClient;
    const rows = await destinationsWithStats(sdk, 'w', 7, now);
    expect(rows[0]?.deliveryStats).toMatchObject({
      counts: { delivered: 250_000, failed: 0 },
      lastDeliveredAt: '2026-10-20T11:59:59.000Z',
    });
    expect(rows[0]?.deliveryStats?.days.at(-1)).toEqual({
      date: '2026-10-20',
      delivered: 250_000,
      failed: 0,
    });
    expect(f.requests).toHaveLength(2);
  });
  it('sends the exact metrics filters, shares flights across clients, and caches for 60 seconds', async () => {
    const f = transport();
    const a = f.client();
    const b = f.client();
    const upper = 'AAAA0000-0000-4000-8000-000000000001';
    await Promise.all([
      a.attemptMetrics(upper, 7, now),
      b.attemptMetrics(upper.toLowerCase(), 7, now),
    ]);
    expect(f.requests).toHaveLength(1);
    const query = new URL(f.requests[0]?.url ?? '').searchParams;
    expect(query.get('filters[tenant_id]')).toBe(upper.toLowerCase());
    expect(query.get('time[start]')).toBe('2026-10-13T12:00:00.000Z');
    expect(query.get('time[end]')).toBe(now.toISOString());
    expect(query.get('granularity')).toBe('1d');
    expect(query.get('measures')).toBe('count');
    expect(query.getAll('dimensions')).toEqual(['destination_id', 'status', 'code']);
    await vi.advanceTimersByTimeAsync(59_999);
    await b.attemptMetrics(upper, 7, now);
    expect(f.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await b.attemptMetrics(upper, 7, now);
    expect(f.requests).toHaveLength(2);
    await b.attemptMetrics('other', 7, now);
    expect(f.requests).toHaveLength(3);
    await b.attemptMetrics(upper, 1, now);
    expect(f.requests).toHaveLength(4);
    await b.attemptMetrics(upper, 7, new Date('2026-10-21T00:00:00Z'));
    expect(f.requests).toHaveLength(5);
  });
  it('uses only success/limit=1 for latest delivery and shares its 60-second cache', async () => {
    const f = transport();
    await Promise.all([
      f.client().lastDeliveredAt('w', 'd1'),
      f.client().lastDeliveredAt('w', 'd1'),
    ]);
    expect(f.requests).toHaveLength(1);
    const query = new URL(f.requests[0]?.url ?? '').searchParams;
    expect(query.get('status')).toBe('success');
    expect(query.get('limit')).toBe('1');
    expect(query.get('destination_id')).toBe('d1');
    expect(query.has('next')).toBe(false);
    await f.client().lastDeliveredAt('w', 'd1');
    expect(f.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await f.client().lastDeliveredAt('w', 'd1');
    expect(f.requests).toHaveLength(2);
  });
  it('aborts the actual SDK HTTP requests at two seconds, without a retry', async () => {
    const f = transport();
    f.hanging.add('/api/v1/metrics/attempts');
    f.hanging.add('/api/v1/attempts');
    const client = f.client();
    const results = Promise.allSettled([
      client.attemptMetrics('w', 7, now),
      client.lastDeliveredAt('w', 'd1'),
      client.lastDeliveredAt('w', 'd2'),
    ]);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(f.requests).toHaveLength(3);
    expect(f.requests.every((r) => !r.signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect((await results).every((r) => r.status === 'rejected')).toBe(true);
    expect(f.requests.every((r) => r.signal.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([false, true])(
    'returns the list after the budget with metrics timeout=%s',
    async (metricsTimeout) => {
      const f = transport();
      f.hanging.add('/api/v1/attempts');
      if (metricsTimeout) f.hanging.add('/api/v1/metrics/attempts');
      const fake = client();
      const result = destinationsWithStats(
        { ...f.client(), destinations: fake.destinations } as unknown as EventsClient,
        'w',
        7,
        now,
      );
      await vi.advanceTimersByTimeAsync(2_000);
      const rows = await result;
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        if (metricsTimeout) expect(row.deliveryStats).toBeNull();
        else
          expect(row.deliveryStats).toMatchObject({
            lastDeliveredAt: null,
            counts: { delivered: 0, failed: 0 },
          });
      }
      expect(f.requests).toHaveLength(4);
      expect(f.requests.filter((r) => r.signal.aborted)).toHaveLength(metricsTimeout ? 4 : 3);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it.each([400, 503])(
    'returns null statistics on HTTP %s without retrying or caching the failure',
    async (status) => {
      const f = transport();
      f.failed.set('/api/v1/metrics/attempts', status);
      const fake = client();
      const sdk = { ...f.client(), destinations: fake.destinations } as unknown as EventsClient;
      expect(
        (await destinationsWithStats(sdk, 'w', 7, now)).every((r) => r.deliveryStats === null),
      ).toBe(true);
      expect(f.requests).toHaveLength(4);
      f.failed.clear();
      expect(
        (await destinationsWithStats(sdk, 'w', 7, now)).every((r) => r.deliveryStats !== null),
      ).toBe(true);
      expect(f.requests).toHaveLength(5);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it.each(['enable', 'disable', 'update', 'delete'] as const)(
    'invalidates every tenant entry on %s',
    async (operation) => {
      const f = transport();
      const a = f.client();
      const b = f.client();
      await a.attemptMetrics('w', 7, now);
      await a.lastDeliveredAt('w', 'd1');
      await a.lastDeliveredAt('w', 'd2');
      await a.attemptMetrics('other', 7, now);
      await {
        enable: () => a.setDestinationEnabled('w', 'd1', true),
        disable: () => a.setDestinationEnabled('w', 'd1', false),
        update: () => a.updateDestination('w', 'd1', { topics: ['member.created'] }),
        delete: () => a.deleteDestination('w', 'd1'),
      }[operation]();
      const before = f.requests.length;
      await b.attemptMetrics('w', 7, now);
      await b.lastDeliveredAt('w', 'd1');
      await b.lastDeliveredAt('w', 'd2');
      expect(f.requests).toHaveLength(before + 3);
      await b.attemptMetrics('other', 7, now);
      expect(f.requests).toHaveLength(before + 3);
    },
  );
  it('fences invalidated and timed-out flights from filling the cache later', async () => {
    const cache = new DeliveryStatsCache<number>();
    let finish: (value: number) => void = () => {};
    const first = cache.read(
      'w',
      'k',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(0);
    cache.invalidate('w');
    await cache.read('w', 'k', async () => 2);
    finish(1);
    await first;
    expect(await cache.read('w', 'k', async () => 3)).toBe(2);
    const timeout = cache.read(
      'w',
      'late',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const rejected = expect(timeout).rejects.toThrow('budget');
    await vi.advanceTimersByTimeAsync(2_000);
    await rejected;
    finish(4);
    expect(await cache.read('w', 'late', async () => 5)).toBe(5);
  });
  it('bounds entries across tenants with LRU eviction', async () => {
    const cache = new DeliveryStatsCache<number>();
    for (let i = 0; i < DELIVERY_STATS_CACHE_CAPACITY; i++)
      await cache.read(`w${i}`, 'k', async () => i);
    const load = vi.fn(async () => -1);
    expect(await cache.read('w0', 'k', load)).toBe(0);
    await cache.read('overflow', 'k', load);
    expect(await cache.read('w0', 'k', load)).toBe(0);
    expect(await cache.read('w1', 'k', load)).toBe(-1);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it('uses the injected clock for freshness independently of request timers', async () => {
    const cache = new DeliveryStatsCache<number>();
    let time = 0;
    const load = vi.fn(async () => 1);
    const clock = () => time;
    await cache.read('w', 'k', load, clock);
    time = 59_999;
    await cache.read('w', 'k', load, clock);
    expect(load).toHaveBeenCalledTimes(1);
    time++;
    await cache.read('w', 'k', load, clock);
    expect(load).toHaveBeenCalledTimes(2);
  });
  it('refuses new keys at capacity without evicting or duplicating pending requests', async () => {
    const cache = new DeliveryStatsCache<number>();
    const load = vi.fn(() => new Promise<number>(() => {}));
    const flights = Array.from({ length: DELIVERY_STATS_CACHE_CAPACITY }, (_, i) =>
      cache.read(`w${i}`, 'k', load),
    );
    flights.push(cache.read('w0', 'k', load));
    const results = Promise.allSettled(flights);
    await expect(cache.read('overflow', 'k', load)).rejects.toThrow('busy');
    expect(load).toHaveBeenCalledTimes(DELIVERY_STATS_CACHE_CAPACITY);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await results).every((result) => result.status === 'rejected')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
