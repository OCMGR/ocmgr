import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createOutpostClient, SIGNAL_TOPICS } from '../src/outpost.js';
import { fakeDeliveryServer } from './fake-server.js';

it('only sends operational events to the targeted isolated Outpost endpoint', async () => {
  const server = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: server.url, apiKey: 'test-key' });
    const native = randomUUID();
    const signal = 'signal_' + randomUUID().replaceAll('-', '');
    const create = (tenant: string) =>
      client.createDestination(tenant, {
        type: 'webhook',
        topics: '*',
        config: { url: 'https://example.com/hook' },
      });
    const ordinary = await create(native);
    const privateHook = await create(signal);
    expect(privateHook.signingSecret).toBeTruthy();
    expect(server.tenants.get(native)?.get(ordinary.destination.id)?.topics).not.toContain(
      'attention.opened',
    );
    expect(server.tenants.get(signal)?.get(privateHook.destination.id)?.topics).toEqual([
      ...SIGNAL_TOPICS,
    ]);
    const input = {
      id: randomUUID(),
      workspaceId: signal,
      topic: 'attention.opened',
      data: { test: true },
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    };
    await expect(client.publish({ ...input, workspaceId: native })).rejects.toThrow();
    await expect(client.publish(input)).rejects.toThrow();
    await client.publish({ ...input, destinationId: privateHook.destination.id });
    expect(server.attempts).toHaveLength(1);
    expect(server.attempts[0]).toMatchObject({
      tenant_id: signal,
      destination_id: privateHook.destination.id,
      event_id: input.id,
    });
    const receipt = await client.attempts(signal, {
      eventId: input.id,
      destinationId: privateHook.destination.id,
    });
    expect(receipt.attempts[0]?.status).toBe('success');
  } finally {
    await server.close();
  }
});
