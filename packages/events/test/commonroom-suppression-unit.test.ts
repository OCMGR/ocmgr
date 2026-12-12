import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createOutpostClient, publishCurrent } from '../src/outpost.js';

// Exercise the real SDK and its HTTP serialization without binding a local port.
function transport() {
  const destinations: Record<string, unknown>[] = [];
  const calls: { method: string; path: string }[] = [];
  const delivered: string[] = [];
  const ws = randomUUID();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname.replace('/api/v1', '');
    calls.push({ method: request.method, path });
    const body = ['POST', 'PATCH', 'PUT'].includes(request.method) ? await request.text() : '';
    const data = body ? JSON.parse(body) : {};
    let response: unknown;
    if (path === `/tenants/${ws}`) response = { id: ws, created_at: new Date().toISOString() };
    else if (path === `/tenants/${ws}/destinations`) response = destinations;
    else if (path.startsWith(`/tenants/${ws}/destinations/`)) {
      const destination = destinations.find((d) => path.endsWith(`/${d.id}`));
      if (!destination) throw Error('Unknown destination');
      Object.assign(destination, data);
      response = destination;
    } else if (path === '/publish') {
      for (const d of destinations) {
        if (!d.disabled_at && (d.topics === '*' || (d.topics as string[]).includes(data.topic)))
          delivered.push(String(d.id));
      }
      response = { id: data.id, duplicate: false, destination_ids: delivered };
    } else throw Error(`Unexpected request ${request.method} ${path}`);
    return new Response(JSON.stringify(response), {
      status: path === '/publish' ? 202 : 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const add = (topics: string[] | '*', extra: Record<string, unknown> = {}) => {
    const d = {
      id: randomUUID(),
      type: 'webhook',
      topics,
      config: { url: 'https://example.com' },
      credentials: { secret: 'test' },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      disabled_at: null,
      ...extra,
    };
    destinations.push(d);
    return d;
  };
  return {
    ws,
    add,
    calls,
    delivered,
    client: createOutpostClient({ url: 'https://delivery.example', apiKey: 'test-key' }),
  };
}
afterEach(() => vi.restoreAllMocks());
it('pins the other-process subscription gap to exactly the five-second TTL', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const t = transport();
  const interested = () => t.client.hasCommonRoomDestination?.(t.ws);
  expect(await interested()).toBe(false);
  // Outpost portal / another process: no same-process write invalidation.
  t.add(['commonroom.contact']);
  now = 5999;
  expect(await interested()).toBe(false);
  expect(t.calls.filter((c) => c.path.endsWith('/destinations'))).toHaveLength(1);
  now = 6000;
  expect(await interested()).toBe(true);
  expect(t.calls.filter((c) => c.path.endsWith('/destinations'))).toHaveLength(2);
});
it.each([
  { topics: '*' as const },
  { topics: ['member.created'] },
  { topics: ['commonroom.contact'], disabled_at: new Date().toISOString() },
  { topics: ['commonroom.contact'], metadata: { ocmgr_archived_at: new Date().toISOString() } },
  { topics: ['commonroom.contact'], metadata: { ocmgr_native_topics: 'true' } },
  { topics: ['commonroom.contact'], metadata: { mcp_subscription: 'true' } },
  { topics: ['commonroom.contact'], id: 'sub_subscription' },
])('does not count a non-subscriber: %j', async ({ topics, ...extra }) => {
  const t = transport();
  t.add(topics, extra);
  expect(await t.client.hasCommonRoomDestination?.(t.ws)).toBe(false);
});
it('reads fresh and repairs a portal wildcard before re-reading or sending a copy', async () => {
  const t = transport();
  const subscriber = t.add(['commonroom.activity']);
  expect(await t.client.hasCommonRoomDestination?.(t.ws)).toBe(true);
  const wildcard = t.add('*');
  const read = vi.fn(async () => {
    expect(wildcard.topics).not.toBe('*');
    expect(t.calls.filter((c) => c.path.endsWith('/destinations'))).toHaveLength(2);
    return {
      id: 'event.commonroom',
      workspaceId: t.ws,
      topic: 'commonroom.activity',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    };
  });
  await publishCurrent(t.client, t.ws, read, { freshDestinations: true });
  expect(read).toHaveBeenCalledOnce();
  expect(t.delivered).toEqual([subscriber.id]);
});
it('also refreshes and repairs portal wildcards for direct recovery publication', async () => {
  const t = transport();
  expect(await t.client.hasCommonRoomDestination?.(t.ws)).toBe(false);
  const wildcard = t.add('*');
  await t.client.publish({
    id: 'replay.commonroom',
    workspaceId: t.ws,
    topic: 'commonroom.contact',
    data: {},
    createdAt: new Date().toISOString(),
    occurredAt: new Date(),
    replay: true,
  });
  expect(wildcard.topics).not.toBe('*');
  expect(t.delivered).toEqual([]);
});
