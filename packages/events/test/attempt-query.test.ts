import { afterEach, expect, it, vi } from 'vitest';
import { createOutpostClient } from '../src/outpost.js';

afterEach(() => vi.unstubAllGlobals());

it('serializes supported attempt filters and ordering, and discards other tenants and payloads', async () => {
  const tenant = 'mcp_owner';
  const row = {
    id: 'attempt_latest',
    tenant_id: tenant,
    destination_id: 'sub_quiet',
    event_id: 'event',
    status: 'success',
    time: '2026-12-05T00:00:00Z',
    response_data: { body: 'PRIVATE-RESPONSE' },
    event: { id: 'event', data: { secret: 'PRIVATE-EVENT' } },
  };
  const fetcher = vi.fn(async () =>
    Response.json({
      models: [{ ...row, tenant_id: 'mcp_someone_else' }, row],
      pagination: { next: 'opaque-next' },
    }),
  );
  vi.stubGlobal('fetch', fetcher);
  const client = createOutpostClient({ url: 'https://outpost.example', apiKey: 'test-key' });
  const result = await client.attempts(tenant, {
    destinationId: 'sub_quiet',
    status: 'success',
    pageLimit: 1,
    cursor: 'opaque-cursor',
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [input] = fetcher.mock.calls[0] as unknown as [Request | string];
  const url = new URL(input instanceof Request ? input.url : input);
  expect(url.pathname).toBe('/api/v1/attempts');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    tenant_id: tenant,
    destination_id: 'sub_quiet',
    status: 'success',
    limit: '1',
    next: 'opaque-cursor',
    order_by: 'time',
    dir: 'desc',
  });
  expect(result).toMatchObject({
    attempts: [{ id: row.id, destinationId: 'sub_quiet', time: '2026-12-05T00:00:00.000Z' }],
    nextCursor: 'opaque-next',
  });
  expect(result.attempts).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
});

it('keeps precise inclusive attempt cutoffs isolated across concurrent requests', async () => {
  const urls: URL[] = [];
  vi.stubGlobal('fetch', async (input: Request | string | URL) => {
    urls.push(new URL(input instanceof Request ? input.url : input));
    return Response.json({ models: [], pagination: {} });
  });
  const client = createOutpostClient({ url: 'https://outpost.example', apiKey: 'test-key' });
  await Promise.all([
    client.attempts('workspace', { destinationId: 'a', since: '2026-11-03T15:00:00.238267+01:00' }),
    client.attempts('workspace', { destinationId: 'b', since: '2026-11-03T14:00:00.2382671Z' }),
    client.attempts('workspace', {
      destinationId: 'c',
      since: new Date('2026-11-03T14:00:00.238Z'),
    }),
    client.attempts('workspace', { destinationId: 'd' }),
  ]);
  expect(
    Object.fromEntries(
      urls.map(({ searchParams: q }) => [q.get('destination_id'), q.get('time[gte]')]),
    ),
  ).toEqual({
    a: '2026-11-03T14:00:00.238267Z',
    b: '2026-11-03T14:00:00.238268Z',
    c: '2026-11-03T14:00:00.238Z',
    d: null,
  });
});

it('bounds held-page attempt reads to the named event IDs and recording window', async () => {
  const fetcher = vi.fn(async () => Response.json({ models: [], pagination: {} }));
  vi.stubGlobal('fetch', fetcher);
  const client = createOutpostClient({ url: 'https://outpost.example', apiKey: 'test-key' });
  const since = new Date();
  await client.attempts('workspace', {
    destinationId: 'one',
    eventIds: ['a', 'b'],
    since,
    pageLimit: 1000,
  });
  const [input] = fetcher.mock.calls[0] as unknown as [Request | string];
  const url = new URL(input instanceof Request ? input.url : input);
  expect(url.searchParams.getAll('event_id')).toEqual(['a', 'b']);
  expect(url.searchParams.get('tenant_id')).toBe('workspace');
  expect(url.searchParams.get('destination_id')).toBe('one');
  expect(url.searchParams.get('time[gte]')).toBe(since.toISOString());
});

it('discovers auto-disabled destinations without reading attempts or exposing credentials', async () => {
  const now = new Date().toISOString();
  const row = {
    id: 'one',
    type: 'webhook',
    topics: ['member.created'],
    config: { url: 'https://example.test' },
    credentials: { secret: 'PRIVATE' },
    created_at: now,
    updated_at: now,
    disabled_at: now,
  };
  const fetcher = vi.fn(async () =>
    Response.json([row, { ...row, id: 'active', disabled_at: null }, { ...row, id: 'sub_agent' }]),
  );
  vi.stubGlobal('fetch', fetcher);
  const client = createOutpostClient({ url: 'https://outpost.example', apiKey: 'test-key' });
  const rows = await client.disabledDestinations?.('workspace');
  expect(rows?.map((d) => d.id)).toEqual(['one']);
  expect(JSON.stringify(rows)).not.toContain('PRIVATE');
  expect(fetcher).toHaveBeenCalledTimes(1);
});
