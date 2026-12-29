import { configureEgress } from '@ocmgr/egress';
import { afterEach, expect, it, vi } from 'vitest';
import { createOutpostClient, OutpostConfigError, outpostConfig } from '../src/outpost.js';
import { fakeDeliveryServer } from './fake-server.js';

afterEach(() => {
  configureEgress('allow');
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('rechecks between SDK requests within one publication and on a later retry', async () => {
  const client = createOutpostClient({ url: 'https://delivery.example', apiKey: 'test-key' });
  const request = vi.fn(async () => {
    configureEgress('deny');
    return new Response(JSON.stringify({ id: 'w1', created_at: new Date().toISOString() }), {
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', request);
  const publish = () =>
    client.publish({
      id: 'e1',
      workspaceId: 'w1',
      topic: 'member.created',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    });
  await expect(publish()).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1); // Tenant upsert completed; publish was refused.
  expect(request).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ redirect: 'error' }),
  );
  await expect(publish()).rejects.toBeInstanceOf(OutpostConfigError);
  expect(request).toHaveBeenCalledTimes(1);
});

it('refuses construction and configured hosted delivery without an admitted origin', () => {
  expect(outpostConfig({ OCMGR_HOSTED: '1' })).toBeNull();
  expect(() =>
    outpostConfig({
      OUTPOST_URL: 'http://outpost:3333',
      OUTPOST_API_KEY: 'private',
      OCMGR_HOSTED: '1',
    }),
  ).toThrow(OutpostConfigError);
  configureEgress('deny');
  expect(() => createOutpostClient({ url: 'http://outpost:3333', apiKey: 'private' })).toThrow(
    'The event delivery service is not the origin this process admitted while private egress is denied',
  );
});

it('rechecks every existing client operation after the process policy changes', async () => {
  const fake = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    await client.ensureTenant('w1');
    const before = fake.calls.length;
    configureEgress('deny');
    const operations = [
      () => client.assertMcpDelivery?.(),
      () => client.ensureTenant('w1'), // Previously cached too.
      () => client.deleteMcpTenant?.('mcp_test') ?? Promise.resolve(),
      () =>
        client.upsertMcpDestination?.('w1', {
          id: 'sub_test',
          principal: 'api:test',
          name: 'member.created',
          url: 'https://example.com',
          secret: 'test',
          filter: null,
          expiresAt: new Date(),
        }) ?? Promise.resolve(),
      () => client.deleteMcpDestination?.('w1', 'sub_test') ?? Promise.resolve(),
      () => client.mcpDestinationIds?.('w1') ?? Promise.resolve(),
      () =>
        client.publish({
          id: 'e1',
          workspaceId: 'w1',
          topic: 'member.created',
          data: {},
          createdAt: new Date().toISOString(),
          occurredAt: new Date(),
        }),
      () => client.publishCurrent?.('w1', async () => null),
      () => client.hasCommonRoomDestination?.('w1'),
      () => client.destinations('w1'),
      () => client.destinationTypes(),
      () => client.attemptMetrics('w1', 7, new Date()),
      () => client.lastDeliveredAt('w1', 'd1'),
      () => client.disabledDestinations?.('w1'),
      () => client.destination('w1', 'd1'),
      () =>
        client.createDestination('w1', {
          type: 'webhook',
          topics: '*',
          config: { url: 'https://example.com' },
        }),
      () => client.updateDestination('w1', 'd1', {}),
      () => client.deleteDestination('w1', 'd1'),
      () => client.assertDestinationEnableable?.('w1', 'd1') ?? Promise.resolve(),
      () => client.setDestinationEnabled('w1', 'd1', true),
      () => client.setDestinationFence('w1', 'd1', null),
      () => client.attempts('w1', {}),
      () => client.attempt('w1', 'a1', { includeResponse: false }),
      () => client.retry('w1', 'e1', 'd1'),
      () => client.rotateWebhookSecret('w1', 'd1'),
      () => client.portalUrl('w1'),
      () => client.health(),
      () => client.boundary?.('w1', { disable: true }) ?? Promise.resolve(),
    ];
    expect(operations).toHaveLength(Object.keys(client).length);
    for (const operation of operations)
      await expect(operation()).rejects.toBeInstanceOf(OutpostConfigError);
    expect(fake.calls).toHaveLength(before);
    configureEgress('allow');
    expect(await client.health()).toEqual({ ok: true });
  } finally {
    await fake.close();
  }
});

it('rechecks egress before using a cached Common Room destination list', async () => {
  const request = vi.fn(async (input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return new Response(
      JSON.stringify(
        url.pathname.endsWith('/destinations')
          ? []
          : { id: 'w1', created_at: new Date().toISOString() },
      ),
      {
        headers: { 'content-type': 'application/json' },
      },
    );
  });
  vi.stubGlobal('fetch', request);
  const client = createOutpostClient({ url: 'https://delivery.example', apiKey: 'test-key' });
  expect(await client.hasCommonRoomDestination?.('w1')).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
  expect(await client.hasCommonRoomDestination?.('w1')).toBe(false);
  expect(request).toHaveBeenCalledTimes(2); // Both tenant and destinations are cached.
  configureEgress('deny');
  await expect(client.hasCommonRoomDestination?.('w1')).rejects.toBeInstanceOf(OutpostConfigError);
  expect(request).toHaveBeenCalledTimes(2);
});
