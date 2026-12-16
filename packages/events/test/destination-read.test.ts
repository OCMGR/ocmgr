import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destinationsWithStats } from '../src/delivery-stats.js';
import * as Outpost from '../src/outpost.js';

// Exercise the real SDK/adapter with a fetch double: no sockets or database.
// A stalled endpoint waits until the SDK cancels its request.
describe('slow Outpost destination reads', () => {
  let client: Outpost.EventsClient;
  const destination = { id: 'd1' };
  let fake: {
    calls: { path: string; method: string }[];
    stallReads: (predicate: (path: string, url: URL) => boolean) => void;
    failReads: (predicate: (path: string) => boolean) => void;
    aborted: string[];
  };
  beforeEach(() => {
    const row = {
      id: destination.id,
      tenant_id: 'w1',
      type: 'webhook',
      topics: ['member.created'],
      config: { url: 'https://example.com/hook' },
      credentials: {},
      disabled_at: null as string | null,
      created_at: '2026-12-16T00:00:00Z',
      updated_at: '2026-12-16T00:00:00Z',
    };
    let stall: (path: string, url: URL) => boolean = () => false;
    let fail = (_path: string) => false;
    const aborted: string[] = [];
    const calls: { path: string; method: string }[] = [];
    fake = {
      calls,
      aborted,
      failReads: (predicate) => {
        fail = predicate;
      },
      stallReads: (predicate) => {
        stall = predicate;
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const path = url.pathname.replace('/api/v1', '');
        calls.push({ path, method: request.method });
        if (fail(path)) return Response.json({ message: 'SECRET-MARKER' }, { status: 400 });
        if (stall(path, url))
          return new Promise<Response>((_, reject) => {
            request.signal.addEventListener(
              'abort',
              () => {
                aborted.push(path);
                reject(request.signal.reason);
              },
              {
                once: true,
              },
            );
          });
        const json = (value: unknown) => Response.json(value);
        if (path === '/destination-types')
          return json([
            {
              type: 'webhook',
              label: 'Webhook',
              credential_fields: [],
              config_fields: [
                { key: 'url', label: 'URL', type: 'text', required: true, sensitive: false },
              ],
            },
          ]);
        if (path === '/attempts') return json({ models: [], pagination: {} });
        if (path === '/metrics/attempts') return json({ data: [], metadata: { truncated: false } });
        if (path === '/tenants/w1') return json({ id: 'w1' });
        if (path === '/tenants/w1/destinations') return json([row, { ...row, id: 'd2' }]);
        if (path === `/tenants/w1/destinations/${row.id}/enable`) row.disabled_at = null;
        else if (path === `/tenants/w1/destinations/${row.id}/disable`)
          row.disabled_at = new Date().toISOString();
        else if (path !== `/tenants/w1/destinations/${row.id}`)
          throw new Error(`Unexpected ${path}`);
        return json(row);
      }),
    );
    // Unique origin keeps process-wide statistics caches independent between tests.
    client = Outpost.createOutpostClient({
      url: `http://outpost-${crypto.randomUUID()}.test`,
      apiKey: 'test-key',
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  it('isolates a stalled attempt-history read from the responsive destination GET', async () => {
    fake.stallReads((path) => path === '/attempts');
    const before = fake.calls.length;
    const started = performance.now();
    const pending = client.destination('w1', destination.id);
    await vi.waitFor(() => expect(fake.calls.some((call) => call.path === '/attempts')).toBe(true));
    expect(fake.calls[before]?.path).toBe(`/tenants/w1/destinations/${destination.id}`);
    const result = await pending;
    expect(fake.aborted).toContain('/attempts');
    expect(result).toMatchObject({
      id: destination.id,
      deliveryDegraded: true,
      recentFailures: null,
      lastAttemptStatus: null,
    });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(fake.calls.slice(before).map((call) => call.path)).toEqual([
      `/tenants/w1/destinations/${destination.id}`,
      '/destination-types',
      '/attempts',
    ]);
  }, 20_000);

  it.each(['/attempts', '/destination-types'])(
    'degrades a failed optional %s read without leaking its error',
    async (path) => {
      fake.failReads((request) => request === path);
      const result = await client.destination('w1', destination.id);
      expect(result.deliveryDegraded).toBe(true);
      if (path === '/attempts') expect(result.recentFailures).toBeNull();
      else expect(result).toMatchObject({ config: {}, target: null });
      expect(JSON.stringify(result)).not.toContain('SECRET-MARKER');
    },
  );

  it('preserves failures of required destination reads and writes', async () => {
    fake.failReads((path) => path === '/tenants/w1/destinations/d1');
    await expect(client.destination('w1', destination.id)).rejects.toMatchObject({
      statusCode: 400,
    });
    fake.failReads((path) => path.endsWith('/enable'));
    await expect(client.setDestinationEnabled('w1', destination.id, true)).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it('enables and disables with only state calls while every optional read is stalled', async () => {
    fake.stallReads((path) =>
      ['/attempts', '/metrics/attempts', '/destination-types'].includes(path),
    );
    const state = Outpost.destinationStateClient(client);
    for (const enabled of [false, true]) {
      const before = fake.calls.length;
      const started = performance.now();
      await state.destination('w1', destination.id);
      const result = await state.setDestinationEnabled('w1', destination.id, enabled);
      expect(result.disabledAt === null).toBe(enabled);
      expect(result).toMatchObject({
        deliveryDegraded: true,
        recentFailures: null,
        lastAttemptStatus: null,
      });
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(fake.calls.slice(before).map((call) => call.path)).toEqual([
        `/tenants/w1/destinations/${destination.id}`,
        `/tenants/w1/destinations/${destination.id}`,
        `/tenants/w1/destinations/${destination.id}/${enabled ? 'enable' : 'disable'}`,
      ]);
    }
  });

  it.each(['history', 'last-success', 'metrics', 'schema'] as const)(
    'lists destinations when %s stalls, with null extras and a degraded flag',
    async (slow) => {
      fake.stallReads((path, url) =>
        slow === 'metrics'
          ? path === '/metrics/attempts'
          : slow === 'schema'
            ? path === '/destination-types'
            : path === '/attempts' &&
              (slow === 'history'
                ? !url.searchParams.has('status')
                : url.searchParams.get('status') === 'success'),
      );
      const started = performance.now();
      const [row] = await destinationsWithStats(client, 'w1');
      expect(row).toMatchObject({ id: destination.id, deliveryDegraded: true });
      if (slow === 'history') expect(row?.recentFailures).toBeNull();
      if (slow === 'metrics') expect(row?.deliveryStats).toBeNull();
      if (slow === 'last-success') expect(row?.deliveryStats?.lastDeliveredAt).toBeNull();
      if (slow === 'schema') expect(row).toMatchObject({ config: {}, target: null });
      expect(performance.now() - started).toBeLessThan(6_000);
    },
    10_000,
  );
});
