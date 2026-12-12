import { afterEach, expect, it, vi } from 'vitest';
import { createOutpostClient } from '../src/outpost.js';
import { fakeDeliveryServer } from './fake-server.js';

const workspace = 'abcdefab-1234-4123-8123-abcdefabcdef';
const upper = workspace.toUpperCase();
afterEach(() => vi.unstubAllGlobals());

it('uses one external tenant for UUID variants without folding opaque tenant IDs', async () => {
  const calls: { path: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const body = await request.text();
    calls.push({ path, body: body ? JSON.parse(body) : null });
    return Response.json(
      path.endsWith('/destinations')
        ? []
        : path.endsWith('/publish')
          ? { id: 'event-1', duplicate: false, destination_ids: [] }
          : { id: path.split('/').pop(), created_at: new Date().toISOString() },
      { status: path.endsWith('/publish') ? 202 : 200 },
    );
  });
  const client = createOutpostClient({ url: 'https://delivery.example', apiKey: 'test-key' });
  await client.ensureTenant(workspace);
  await client.ensureTenant(upper);
  await client.publish({
    id: 'event-1',
    workspaceId: upper,
    topic: 'member.created',
    data: {},
    createdAt: new Date().toISOString(),
    occurredAt: new Date(),
  });
  await client.ensureTenant('OpaqueTenant');
  expect(calls.map((call) => call.path)).toEqual([
    `/api/v1/tenants/${workspace}`,
    `/api/v1/tenants/${workspace}/destinations`,
    '/api/v1/publish',
    '/api/v1/tenants/OpaqueTenant',
  ]);
  expect(calls[2]?.body).toMatchObject({ tenant_id: workspace });
});

it('finds existing destinations and delivers events across workspace UUID spellings', async () => {
  const fake = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const input = {
      type: 'webhook' as const,
      topics: '*' as const,
      config: { url: 'https://example.com/hook' },
    };
    const { destination } = await client.createDestination(workspace, input);
    const id = destination.id;
    expect((await client.destinations(upper)).map((row) => row.id)).toEqual([id]);
    expect((await client.destination(upper, id)).id).toBe(id);
    if (!client.boundary)
      throw new Error('the real Outpost client must provide boundary inspection');
    expect(await client.boundary(upper, { disable: false })).toEqual({
      tenant: true,
      uncovered: [],
    });
    await client.updateDestination(upper, id, { topics: ['member.created'] });
    await client.setDestinationEnabled(upper, id, false);
    await client.setDestinationEnabled(upper, id, true);
    await client.rotateWebhookSecret(upper, id);
    await client.publish({
      id: 'event-1',
      workspaceId: upper,
      topic: 'member.created',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    });
    const page = await client.attempts(upper, {});
    expect(page.attempts).toHaveLength(1);
    expect(
      (await client.attempt(upper, page.attempts[0]?.id ?? '', { includeResponse: false })).id,
    ).toBe(page.attempts[0]?.id);
    expect(await client.retry(upper, 'event-1', id)).toEqual({ success: true });
    await expect(client.portalUrl(upper)).resolves.toBe('https://portal.test/signed');
    await client.deleteDestination(upper, id);
    expect((await client.destination(workspace, id)).disabledAt).toBeTruthy();
    await client.createDestination(upper, input);
    expect([...fake.tenants.keys()]).toEqual([workspace]);
  } finally {
    await fake.close();
  }
});
