import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DESTINATION_CACHE_TTL_MS,
  invalidatePublicationDestinations,
  type PublicationDestination,
  publicationDestinations,
} from '../src/destination-cache.js';
import { apiBase, createOutpostClient } from '../src/outpost.js';
import { fakeDeliveryServer } from './fake-server.js';

afterEach(() => vi.restoreAllMocks());
const publish = (client: ReturnType<typeof createOutpostClient>, workspaceId: string) =>
  client.publish({
    id: randomUUID(),
    workspaceId,
    topic: 'member.created',
    data: {},
    createdAt: new Date().toISOString(),
    occurredAt: new Date(),
  });
it('coalesces reads, isolates keys, expires exactly at five seconds and retries failed reads', async () => {
  let now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const key = randomUUID();
  const load = vi.fn(async (): Promise<PublicationDestination[]> => []);
  await Promise.all(Array.from({ length: 8 }, () => publicationDestinations(key, load)));
  expect(load).toHaveBeenCalledTimes(1);
  now += DESTINATION_CACHE_TTL_MS - 1;
  await publicationDestinations(key, load);
  expect(load).toHaveBeenCalledTimes(1);
  now++;
  await publicationDestinations(key, load);
  expect(load).toHaveBeenCalledTimes(2);
  await publicationDestinations(`${key}/other-workspace`, load);
  expect(load).toHaveBeenCalledTimes(3);
  invalidatePublicationDestinations(key);
  load.mockRejectedValueOnce(Error('unavailable'));
  await expect(publicationDestinations(key, load)).rejects.toThrow('unavailable');
  await publicationDestinations(key, load);
  expect(load).toHaveBeenCalledTimes(5);
});
it('does not return or cache an in-flight list invalidated by a write', async () => {
  const key = randomUUID();
  let finish: (value: PublicationDestination[]) => void = () => {};
  const stale = new Promise<PublicationDestination[]>((resolve) => {
    finish = resolve;
  });
  const current = [
    { id: 'new', type: 'webhook', topics: ['commonroom.contact'] },
  ] as PublicationDestination[];
  const load = vi.fn().mockReturnValueOnce(stale).mockResolvedValue(current);
  const pending = publicationDestinations(key, load);
  invalidatePublicationDestinations(key);
  finish([]);
  expect(await pending).toEqual(current);
  expect(await publicationDestinations(key, load)).toEqual(current);
  expect(load).toHaveBeenCalledTimes(2);
});
it('bounds idle workspace entries', async () => {
  const prefix = randomUUID(),
    load = vi.fn(async () => []);
  for (let i = 0; i <= 1000; i++) await publicationDestinations(`${prefix}/${i}`, load);
  await publicationDestinations(`${prefix}/0`, load);
  expect(load).toHaveBeenCalledTimes(1002);
});
it('shares publication metadata across clients and invalidates every ordinary destination write', async () => {
  const fake = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const otherClient = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const ws = randomUUID();
    const created = await client.createDestination(ws, {
      type: 'webhook',
      topics: ['member.created'],
      config: { url: 'https://example.com' },
    });
    const id = created.destination.id;
    const lists = () =>
      fake.calls.filter((c) => c.method === 'GET' && c.path === `/tenants/${ws}/destinations`)
        .length;
    await publish(client, ws);
    const initial = lists();
    await Promise.all([publish(client, ws), publish(otherClient, ws.toUpperCase())]);
    expect(lists()).toBe(initial);
    const cached = await publicationDestinations(`${apiBase(fake.url)}\0${ws}`, async () => {
      throw Error('not cached');
    });
    expect(JSON.stringify(cached)).not.toContain('credentials');
    expect(JSON.stringify(cached)).not.toContain('https://example.com');
    const mutations = [
      () =>
        otherClient.updateDestination(ws, id, { topics: ['member.created', 'commonroom.contact'] }),
      () => otherClient.setDestinationEnabled(ws, id, false),
      () => otherClient.setDestinationEnabled(ws, id, true),
      () => otherClient.rotateWebhookSecret(ws, id),
      () => otherClient.deleteDestination(ws, id),
      () => otherClient.setDestinationEnabled(ws, id, true),
      () =>
        otherClient.createDestination(ws, {
          type: 'webhook',
          topics: '*',
          config: { url: 'https://example.com/second' },
        }),
    ];
    for (const mutation of mutations) {
      const before = lists();
      await mutation();
      await publish(client, ws);
      expect(lists()).toBe(before + 1);
    }
    // A failed remote write must invalidate too (the far end may have committed).
    fake.failApi(400);
    await expect(
      otherClient.updateDestination(ws, id, { topics: ['member.created'] }),
    ).rejects.toThrow();
    fake.failApi(0);
    // This failure happened in the preliminary GET, before any write: explicitly
    // exercise the actual write boundary by intercepting the update response.
    const fetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (method === 'PATCH')
        return new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } });
      return fetch(input, init);
    });
    await expect(
      otherClient.updateDestination(ws, id, { topics: ['member.created'] }),
    ).rejects.toThrow();
    vi.restoreAllMocks();
    const before = lists();
    await publish(client, ws);
    expect(lists()).toBe(before + 1);
  } finally {
    await fake.close();
  }
});
it('invalidates internal wildcard rewrites, principal destination deletion and tenant deletion', async () => {
  const fake = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const ws = randomUUID();
    const created = await client.createDestination(ws, {
      type: 'webhook',
      topics: ['member.created'],
      config: { url: 'https://example.com' },
    });
    const raw = fake.tenants.get(ws)?.get(created.destination.id);
    if (!raw) throw Error('missing destination');
    raw.topics = '*'; // Portal edit, outside the SDK's write invalidation.
    await publish(client, ws);
    const load = vi.fn(async () => []);
    await publicationDestinations(`${apiBase(fake.url)}\0${ws}`, load);
    expect(load).toHaveBeenCalledOnce(); // Rewrite invalidated the list that found it.

    const tenant = `mcp_${randomUUID()}`;
    await client.ensureTenant(tenant);
    const key = `${apiBase(fake.url)}\0${tenant}`;
    const list = vi.fn(async () => []);
    await publicationDestinations(key, list);
    await client.deleteMcpDestination?.(tenant, 'sub_absent');
    await publicationDestinations(key, list);
    expect(list).toHaveBeenCalledTimes(2);
    await client.deleteMcpTenant?.(tenant);
    await publicationDestinations(key, list);
    expect(list).toHaveBeenCalledTimes(3);
  } finally {
    await fake.close();
  }
});
