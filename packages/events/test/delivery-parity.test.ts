import { expect, it } from 'vitest';
import { DestinationCreateInput } from '../src/destinations.js';
import { createOutpostClient } from '../src/outpost.js';
import { fakeDeliveryServer } from './fake-server.js';

it('wildcards exclude compatibility topics, including old destinations, and explicit compatibility subscriptions still work', async () => {
  const fake = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const wildcard = await client.createDestination(
      'w1',
      DestinationCreateInput.parse({
        type: 'webhook',
        topics: '*',
        config: { url: 'https://example.com/hook' },
      }),
    );
    const compat = await client.createDestination(
      'w1',
      DestinationCreateInput.parse({
        type: 'webhook',
        topics: ['commonroom.contact'],
        config: { url: 'https://example.com/hook' },
      }),
    );
    // Simulate a wildcard destination and a future topic missing from an expanded list.
    const stored = fake.tenants.get('w1')?.get(wildcard.destination.id);
    if (!stored) throw new Error('missing destination');
    stored.topics = '*';
    await client.publish({
      id: 'native',
      workspaceId: 'w1',
      topic: 'member.created',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    });
    await client.publish({
      id: 'compat',
      workspaceId: 'w1',
      topic: 'commonroom.contact',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    });
    expect(
      (await client.attempts('w1', { destinationId: wildcard.destination.id })).attempts.map(
        (a) => a.eventId,
      ),
    ).toEqual(['native']);
    expect(
      (await client.attempts('w1', { destinationId: compat.destination.id })).attempts.map(
        (a) => a.eventId,
      ),
    ).toEqual(['compat']);
    await expect(
      client.updateDestination('w1', wildcard.destination.id, { filters: {} }),
    ).rejects.toThrow('only for Claude');
  } finally {
    await fake.close();
  }
});
