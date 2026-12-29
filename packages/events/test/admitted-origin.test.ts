/**
 * Hosted delivery under private-egress deny.
 *
 * The events client reaches the one origin admitted at startup and nothing
 * else private; the destinations it manages are limited to the transports the
 * delivery egress boundary covers; and the webhook URL a tenant supplies is a
 * tenant path, so the delivery service's own origin is refused there like any
 * other private address.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { configureEgress } from '@ocmgr/egress';
import { afterEach, expect, it } from 'vitest';
import { DestinationEgressError } from '../src/destinations.js';
import { createOutpostClient, OutpostEgressDeniedError, outpostConfig } from '../src/outpost.js';
import { fakeDeliveryServer } from './fake-server.js';

afterEach(() => configureEgress('allow'));

const published = {
  id: 'e1',
  workspaceId: 'w1',
  topic: 'member.created',
  data: {},
  createdAt: new Date().toISOString(),
  occurredAt: new Date(),
};

it('reaches a loopback delivery service under deny when OUTPOST_URL is the admitted origin', async () => {
  const fake = await fakeDeliveryServer();
  try {
    configureEgress('deny', { admit: { events: fake.url } });
    const env = { OUTPOST_URL: fake.url, OUTPOST_API_KEY: 'test-key', OCMGR_HOSTED: '1' };
    const config = outpostConfig(env);
    expect(config?.url).toBe(fake.url);
    const client = createOutpostClient(config as { url: string; apiKey: string });
    expect(await client.health()).toEqual({ ok: true });
    await client.publish(published);
    // Under deny, the workspace's destinations are checked before its first publish.
    expect(fake.calls.map((c) => c.path)).toEqual([
      '/healthz',
      '/tenants/w1',
      '/tenants/w1/destinations',
      '/publish',
    ]);
  } finally {
    await fake.close();
  }
});

it('is refused when OUTPOST_URL names another loopback port than the admitted one', async () => {
  const admitted = await fakeDeliveryServer();
  const other = await fakeDeliveryServer();
  try {
    configureEgress('deny', { admit: { events: admitted.url } });
    const env = { OUTPOST_URL: other.url, OUTPOST_API_KEY: 'test-key' };
    expect(() => outpostConfig(env)).toThrow(OutpostEgressDeniedError);
    expect(() => createOutpostClient({ url: other.url, apiKey: 'test-key' })).toThrow(
      OutpostEgressDeniedError,
    );
    expect(other.calls).toEqual([]);
    expect(admitted.calls).toEqual([]);
  } finally {
    await admitted.close();
    await other.close();
  }
});

it('refuses a redirect from the admitted origin to another private host', async () => {
  const target = await fakeDeliveryServer();
  const redirector = createServer((_req, res) => {
    res.writeHead(307, { location: `${target.url}/api/v1/healthz` });
    res.end();
  });
  await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`;
  try {
    configureEgress('deny', { admit: { events: url } });
    const client = createOutpostClient({ url, apiKey: 'test-key' });
    expect((await client.health()).ok).toBe(false);
    expect(target.calls).toEqual([]);
  } finally {
    await new Promise((r) => redirector.close(r));
    await target.close();
  }
});

it('limits destinations under deny to the transports the boundary covers', async () => {
  const fake = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    // Created while private egress was allowed: a queue transport.
    const queue = await client.createDestination('w1', {
      type: 'aws_sqs',
      topics: '*',
      config: { queue_url: 'https://sqs.eu-west-1.amazonaws.com/1/q' },
      credentials: { key: 'k', secret: 's' },
    });
    expect((await client.destinationTypes()).map((t) => t.type)).toEqual([
      'webhook',
      'rabbitmq',
      'aws_sqs',
    ]);

    configureEgress('deny', { admit: { events: fake.url } });
    // RabbitMQ tunnels through the egress proxy, so it stays on offer.
    expect((await client.destinationTypes()).map((t) => t.type)).toEqual(['webhook', 'rabbitmq']);
    const refusal = (reason: DestinationEgressError['reason']) =>
      expect.objectContaining({ name: 'DestinationEgressError', reason });

    await expect(
      client.createDestination('w1', {
        type: 'aws_sqs',
        topics: '*',
        config: { queue_url: 'https://sqs.eu-west-1.amazonaws.com/1/q' },
        credentials: { key: 'k', secret: 's' },
      }),
    ).rejects.toEqual(refusal('type'));
    const id = queue.destination.id;
    await expect(client.updateDestination('w1', id, { topics: '*' })).rejects.toEqual(
      refusal('type'),
    );
    await expect(client.setDestinationEnabled('w1', id, true)).rejects.toEqual(refusal('type'));
    await expect(client.retry('w1', 'e1', id)).rejects.toEqual(refusal('type'));
    // Disabling is how an operator stops it, and stays allowed.
    expect((await client.setDestinationEnabled('w1', id, false)).disabledAt).not.toBeNull();
    await expect(client.portalUrl('w1')).rejects.toEqual(refusal('portal'));
  } finally {
    await fake.close();
  }
});

it('offers RabbitMQ under deny and refuses a private broker before asking the service', async () => {
  const fake = await fakeDeliveryServer();
  try {
    configureEgress('deny', { admit: { events: fake.url } });
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const rabbit = (server_url: string) => ({
      type: 'rabbitmq' as const,
      topics: '*' as const,
      config: { server_url, exchange: 'events' },
      credentials: { username: 'u', password: 'p' },
    });
    const before = fake.calls.length;
    for (const server of [
      '10.0.0.5:5672',
      '127.0.0.1:5672',
      '[fdaa::1]:5672',
      '169.254.169.254:5672',
      'localhost:5672',
      'broker.example:5672/vhost',
    ])
      await expect(client.createDestination('w-rabbit', rabbit(server)), server).rejects.toEqual(
        expect.objectContaining({
          name: server.includes('/') ? 'DestinationConfigError' : 'DestinationEgressError',
        }),
      );
    expect(fake.calls.slice(before).some((c) => c.method === 'POST')).toBe(false);
    const ok = await client.createDestination('w-rabbit', rabbit('93.184.215.14:5672'));
    await expect(
      client.updateDestination('w-rabbit', ok.destination.id, {
        config: { server_url: '10.0.0.6:5672' },
      }),
    ).rejects.toEqual(
      expect.objectContaining({ name: 'DestinationEgressError', reason: 'address' }),
    );
    expect(
      (await client.setDestinationEnabled('w-rabbit', ok.destination.id, true)).disabledAt,
    ).toBeNull();
  } finally {
    await fake.close();
  }
});

it('requires a public HTTPS webhook URL on the deny tenant path', async () => {
  const fake = await fakeDeliveryServer();
  try {
    configureEgress('deny', { admit: { events: fake.url } });
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    for (const url of [
      `${fake.url.replace('http:', 'https:')}/api/v1/publish`,
      'https://127.0.0.1:9/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://[fdaa:0:1::3]:8080/',
    ])
      await expect(
        client.createDestination('w1', { type: 'webhook', topics: '*', config: { url } }),
        url,
      ).rejects.toBeInstanceOf(DestinationEgressError);
    await expect(
      client.createDestination('w1', {
        type: 'webhook',
        topics: '*',
        config: {
          url: 'http://93.184.215.14/hooks/ocmgr',
          custom_headers: '{"Authorization":"SECRET-MARKER"}',
        },
      }),
    ).rejects.toMatchObject({
      name: 'DestinationConfigError',
      message: expect.stringMatching(/must use HTTPS/),
    });
    expect(fake.tenants.has('w1')).toBe(false);
    // A public literal needs no DNS, so this does not reach the network.
    const created = await client.createDestination('w1', {
      type: 'webhook',
      topics: '*',
      config: { url: 'https://93.184.215.14/hooks/ocmgr' },
    });
    expect(created.signingSecret).toBeTruthy();
    await expect(
      client.updateDestination('w1', created.destination.id, {
        config: { url: 'http://93.184.215.14/hook' },
      }),
    ).rejects.toMatchObject({
      name: 'DestinationConfigError',
      message: expect.stringMatching(/must use HTTPS/),
    });
    expect(fake.tenants.get('w1')?.get(created.destination.id)?.config).toMatchObject({
      url: 'https://93.184.215.14/hooks/ocmgr',
    });
  } finally {
    await fake.close();
  }
});

it('blocks legacy HTTP webhooks even when private egress is allowed and permits HTTPS repair', async () => {
  const fake = await fakeDeliveryServer();
  try {
    configureEgress('allow');
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const input = {
      type: 'webhook' as const,
      topics: '*' as const,
      config: { url: 'http://example.com/hook' },
    };
    await expect(client.createDestination('w1', input)).rejects.toThrow(/must use HTTPS/);
    const url = 'https://example.com/hook';
    const {
      destination: { id },
    } = await client.createDestination('w1', { ...input, config: { url } });
    const legacy = fake.tenants.get('w1')?.get(id);
    if (!legacy) throw new Error('Missing fake destination');
    legacy.config = input.config;
    await expect(
      client.updateDestination('w1', id, {
        config: { custom_headers: '{"Authorization":"marker"}' },
      }),
    ).rejects.toThrow(/must use HTTPS/);
    await expect(client.retry('w1', 'e1', id)).rejects.toThrow(/must use HTTPS/);
    await client.publish(published);
    expect(legacy.disabled_at).toBeTruthy();
    await expect(client.publish({ ...published, destinationId: id, replay: true })).rejects.toThrow(
      /must use HTTPS/,
    );
    await expect(client.setDestinationEnabled('w1', id, true)).rejects.toThrow(/must use HTTPS/);
    // Another process repairs the URL while this one still holds the old answer.
    legacy.config = { url };
    await expect(
      client.publish({ ...published, destinationId: id, replay: true }),
    ).resolves.toBeDefined();
    legacy.config = input.config;
    await client.updateDestination('w1', id, { config: { url } });
    expect((await client.setDestinationEnabled('w1', id, true)).disabledAt).toBeNull();
  } finally {
    await fake.close();
  }
});

it('says what to do without naming the engine behind it', () => {
  for (const reason of ['type', 'address', 'portal'] as const) {
    const error = new DestinationEgressError(reason);
    expect(`${error.message} ${error.hint}`).not.toMatch(/outpost/i);
    expect(error.hint).toMatch(/\S/);
  }
});

it('disables a queue destination left over from before deny before it publishes anything to it', async () => {
  const fake = await fakeDeliveryServer();
  try {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    // Created while private egress was allowed.
    const queue = await client.createDestination('w-left-over', {
      type: 'aws_sqs',
      topics: '*',
      config: { queue_url: 'https://sqs.eu-west-1.amazonaws.com/1/q' },
      credentials: { key: 'k', secret: 's' },
    });
    const hook = await client.createDestination('w-left-over', {
      type: 'webhook',
      topics: '*',
      config: { url: 'https://93.184.215.14/hooks/ocmgr' },
    });

    configureEgress('deny', { admit: { events: fake.url } });
    const denied = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    await denied.publish({ ...published, id: 'e-left-over', workspaceId: 'w-left-over' });
    const byId = new Map(
      (await denied.destinations('w-left-over')).map((d) => [d.id, d.disabledAt]),
    );
    expect(byId.get(queue.destination.id)).not.toBeNull();
    expect(byId.get(hook.destination.id)).toBeNull();
    // The event reached the webhook and never the queue.
    const attempts = (await denied.attempts('w-left-over', {})).attempts;
    expect(attempts.map((a) => a.destinationId)).toEqual([hook.destination.id]);
  } finally {
    await fake.close();
  }
});

it('does not publish when it cannot check the workspace’s destinations under deny', async () => {
  const calls: string[] = [];
  const failing = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.method === 'PUT') {
      res.end('{"id":"w-unchecked"}');
      return;
    }
    res.statusCode = 500;
    res.end('{}');
  });
  await new Promise<void>((resolve) => failing.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(failing.address() as AddressInfo).port}`;
  try {
    configureEgress('deny', { admit: { events: url } });
    const client = createOutpostClient({ url, apiKey: 'test-key' });
    await expect(
      client.publish({ ...published, id: 'e-unchecked', workspaceId: 'w-unchecked' }),
    ).rejects.toMatchObject({ name: 'OutpostPublishError' });
    expect(calls.some((c) => c.includes('/publish'))).toBe(false);
  } finally {
    await new Promise((r) => failing.close(r));
  }
});

it('permits queue transports under deny when the operator allows them, and keeps the portal closed', async () => {
  const fake = await fakeDeliveryServer();
  const saved = process.env.OCMGR_QUEUE_DESTINATIONS;
  process.env.OCMGR_QUEUE_DESTINATIONS = 'allow';
  try {
    configureEgress('deny', { admit: { events: fake.url } });
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    expect((await client.destinationTypes()).map((t) => t.type)).toEqual([
      'webhook',
      'rabbitmq',
      'aws_sqs',
    ]);
    const queue = await client.createDestination('w-queues', {
      type: 'aws_sqs',
      topics: '*',
      config: { queue_url: 'https://sqs.eu-west-1.amazonaws.com/1/q' },
      credentials: { key: 'k', secret: 's' },
    });
    const id = queue.destination.id;
    await client.setDestinationEnabled('w-queues', id, false);
    expect((await client.setDestinationEnabled('w-queues', id, true)).disabledAt).toBeNull();
    // Not disabled behind the operator's back before a publish.
    await client.publish({ ...published, id: 'e-queues', workspaceId: 'w-queues' });
    expect((await client.destination('w-queues', id)).disabledAt).toBeNull();
    await client.retry('w-queues', 'e-queues', id);
    await expect(client.portalUrl('w-queues')).rejects.toBeInstanceOf(DestinationEgressError);
  } finally {
    if (saved === undefined) delete process.env.OCMGR_QUEUE_DESTINATIONS;
    else process.env.OCMGR_QUEUE_DESTINATIONS = saved;
    await fake.close();
  }
});
