import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditedEventsClient } from '../src/audit.js';
import { ErasedEventRetryError } from '../src/availability.js';
import { destinationsWithStats } from '../src/delivery-stats.js';
import { DestinationConfigError, DestinationError } from '../src/destinations.js';
import { redactDeliveryFields } from '../src/logging.js';
import {
  createOutpostClient,
  type EventsClient,
  OutpostConfigError,
  publishCurrent,
} from '../src/outpost.js';
import { fakeDeliveryServer } from './fake-server.js';

describe('native destinations through HTTP', () => {
  let fake: Awaited<ReturnType<typeof fakeDeliveryServer>>;
  let client: EventsClient;
  beforeEach(async () => {
    fake = await fakeDeliveryServer();
    client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
  });
  afterEach(async () => {
    await fake.close();
  });
  const input = {
    type: 'webhook' as const,
    topics: '*' as const,
    config: {
      url: 'https://example.com/hook',
      custom_headers: '{"Authorization":"SECRET-MARKER"}',
    },
  };
  it('sends explicit header removals only to merging webhook providers', async () => {
    const { destination } = await client.createDestination('w1', input);
    const headers = () => {
      const saved = fake.tenants.get('w1')?.get(destination.id)?.config as {
        custom_headers: string;
      };
      return JSON.parse(saved.custom_headers);
    };
    await client.updateDestination('w1', destination.id, {
      config: { custom_headers: '{"X-Old":"old","X-Keep":"before"}' },
    });
    expect(headers()).toEqual({ 'X-Old': 'old', 'X-Keep': 'before' });
    fake.useWebhookHeaderMerging();
    await client.updateDestination('w1', destination.id, {
      config: { custom_headers: '{"X-Keep":"after"}' },
    });
    expect(headers()).toEqual({ 'X-Old': null, 'X-Keep': 'after' });
  });
  it('clears every saved header for an empty map on a merging webhook provider', async () => {
    const { destination } = await client.createDestination('w1', {
      ...input,
      config: { ...input.config, custom_headers: '{"X-Old":"old","X-Keep":"before"}' },
    });
    fake.useWebhookHeaderMerging();
    // An empty value cleared the map before v1.11; it must not become a USAGE refusal.
    await client.updateDestination('w1', destination.id, { config: { custom_headers: '' } });
    const saved = fake.tenants.get('w1')?.get(destination.id)?.config as { custom_headers: string };
    expect(JSON.parse(saved.custom_headers)).toEqual({ 'X-Old': null, 'X-Keep': null });
  });
  it('rejects whitespace instead of clearing saved webhook headers', async () => {
    const { destination } = await client.createDestination('w1', input);
    fake.useWebhookHeaderMerging();
    await expect(
      client.updateDestination('w1', destination.id, { config: { custom_headers: '   ' } }),
    ).rejects.toBeInstanceOf(DestinationConfigError);
    expect(fake.tenants.get('w1')?.get(destination.id)?.config).toMatchObject(input.config);
  });
  it.each([
    ['text that is not a JSON object', '{SECRET-MARKER', /Invalid webhook header map/],
    ['a name with a space', '{"bad header":"SECRET-MARKER"}', /"bad header" is not a header name/],
    ['a name the service sets', '{"Content-Type":"SECRET-MARKER"}', /"Content-Type" is set by/],
    ['an empty value', '{"X-Key":""}', /"X-Key" needs a value/],
    ['a line break in a value', '{"X-Key":"SECRET-MARKER\\n"}', /"X-Key" has a line break/],
  ])('refuses %s before the delivery service sees it', async (_name, custom_headers, message) => {
    const create = client.createDestination('w1', {
      ...input,
      config: { ...input.config, custom_headers },
    });
    await expect(create).rejects.toBeInstanceOf(DestinationConfigError);
    await expect(create).rejects.toThrow(message);
    await expect(create).rejects.not.toThrow(/SECRET-MARKER/);
    expect(fake.tenants.get('w1')?.size ?? 0).toBe(0);
    const { destination } = await client.createDestination('w1', input);
    await expect(
      client.updateDestination('w1', destination.id, { config: { custom_headers } }),
    ).rejects.toThrow(message);
  });
  it('does not advertise or silently accept secret headers the SDK cannot serialize', async () => {
    fake.useWebhookHeaderMerging();
    const webhook = (await client.destinationTypes()).find((t) => t.type === 'webhook');
    expect(webhook?.credentialFields).toEqual([]);
    await expect(
      client.createDestination('w1', {
        ...input,
        credentials: { custom_headers: '{"X-Key":"test"}' },
      }),
    ).rejects.toBeInstanceOf(DestinationConfigError);
  });
  it('keeps workspace portals available and cleans only legacy agent destinations', async () => {
    const created = await client.createDestination('portal-workspace', input);
    const original = structuredClone(
      fake.tenants.get('portal-workspace')?.get(created.destination.id),
    );
    const id = `sub_${'a'.repeat(64)}`;
    fake.tenants
      .get('portal-workspace')
      ?.set(id, { ...original, id, metadata: { mcp_subscription: 'true' } });
    await expect(client.portalUrl('portal-workspace')).resolves.toBe('https://portal.test/signed');
    expect(fake.tenants.get('portal-workspace')?.has(id)).toBe(false);
    expect(fake.tenants.get('portal-workspace')?.get(created.destination.id)).toEqual(original);
  });
  it('creates, reads, updates, disables, enables and archives without deleting history', async () => {
    expect(await client.health()).toEqual({ ok: true });
    await client.ensureTenant('w1');
    await client.ensureTenant('w1');
    expect(fake.calls.filter((c) => c.path === '/tenants/w1')).toHaveLength(1);
    expect(await client.destinationTypes()).toHaveLength(3);
    const created = await client.createDestination('w1', input);
    expect(created.signingSecret).toBeTruthy();
    const id = created.destination.id;
    expect(JSON.stringify(await client.destination('w1', id))).not.toContain(created.signingSecret);
    expect(JSON.stringify(await client.destinations('w1'))).not.toContain('SECRET-MARKER');
    expect(created.destination.topics).toEqual(['*']);
    expect(created.destination).toMatchObject({
      name: 'example.com',
      status: 'active',
      deliveryState: 'Awaiting events',
    });
    // Destinations made in an operator portal may predate our URL validation.
    const legacy = fake.tenants.get('w1')?.get(id);
    if (!legacy) throw new Error('Missing fake destination');
    legacy.config = {
      url: 'https://legacy:SECRET-MARKER@example.com/hook?key=SECRET-MARKER#private',
    };
    expect((await client.destination('w1', id)).target).toBe('https://example.com/hook');

    expect(
      (await client.updateDestination('w1', id, { topics: ['member.created'] })).topics,
    ).toEqual(['member.created']);
    const off = await client.setDestinationEnabled('w1', id, false);
    expect(off.disabledAt).toBeTruthy();
    expect(off).toMatchObject({ status: 'off', deliveryState: 'Off' });
    // Switched off is not archived.
    expect(off.archivedAt).toBeNull();
    expect((await client.setDestinationEnabled('w1', id, true)).disabledAt).toBeNull();
    expect((await client.rotateWebhookSecret('w1', id)).signingSecret).not.toBe(
      created.signingSecret,
    );
    await expect(client.portalUrl('w1')).resolves.toBe('https://portal.test/signed');
    expect(await client.deleteDestination('w1', id)).toEqual({ success: true });
    const archived = await client.destination('w1', id);
    expect(archived).toMatchObject({ status: 'archived', deliveryState: 'Archived' });
    await client.deleteDestination('w1', id);
    expect((await client.destination('w1', id)).archivedAt).toBe(archived.archivedAt);
    expect(archived.disabledAt).toBeTruthy();
    expect(archived.archivedAt).toBeTruthy();
    expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(false);
    // Enabling it again brings it back as a live destination.
    const restored = await client.setDestinationEnabled('w1', id, true);
    expect(restored.disabledAt).toBeNull();
    expect(restored.archivedAt).toBeNull();
    await expect(client.destination('w2', id)).rejects.toMatchObject({ statusCode: 404 });
  });
  /*
   * An id the service says it does not have is NOT_FOUND to the
   * caller; a bare 404 (a proxy's page, a wrong path prefix on the service
   * URL) is not that, and keeps the service-failure answer with a hint about
   * the URL.
   */
  it('tells a missing destination apart from a 404 the service did not explain', async () => {
    await client.ensureTenant('w1');
    const missing = await client.destination('w1', 'no-such-id').catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(DestinationError);
    expect(missing).toMatchObject({ statusCode: 404, notFound: true });
    const elsewhere = await client
      .retry('w1', 'no-such-event', (await client.createDestination('w1', input)).destination.id)
      .catch((e: unknown) => e);
    expect(elsewhere).toMatchObject({
      notFound: true,
      message: expect.stringContaining('no accepted delivery'),
      hint: expect.stringContaining('publish_events'),
    });
    fake.plainNotFound(true);
    const proxied = await client.destination('w-unknown', 'x').catch((e: unknown) => e);
    expect(proxied).toMatchObject({ statusCode: 404, notFound: false });
    expect((proxied as DestinationError).hint).toMatch(/URL setting/);
  });
  it('refuses a generic JSON 404 at a mis-pathed OUTPOST_URL', async () => {
    const wrong = createOutpostClient({ url: `${fake.url}/wrong-prefix`, apiKey: 'test-key' });
    for (const read of [
      () => wrong.destination('w1', 'missing'),
      () => wrong.boundary?.('w1', { disable: false }),
    ]) {
      const error = await Promise.resolve()
        .then<unknown>(() => read())
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OutpostConfigError);
      expect((error as Error).message).toContain('OUTPOST_URL');
    }
    // Even a working health endpoint must not validate a broken API path.
    fake.failApi(404);
    expect((await client.health()).ok).toBe(true);
    await expect(client.destination('w1', 'missing')).rejects.toBeInstanceOf(OutpostConfigError);
  });
  it('validates topics before making any network call', async () => {
    await expect(
      client.createDestination('w1', { ...input, topics: ['made.up'] }),
    ).rejects.toThrow();
    expect(fake.calls).toEqual([]);
  });
  it('refuses empty topics on webhook creation and update before any network call', async () => {
    await expect(client.createDestination('w1', { ...input, topics: [] })).rejects.toThrow();
    await expect(client.updateDestination('w1', 'webhook', { topics: [] })).rejects.toThrow(
      'Choose at least one topic',
    );
    expect(fake.calls).toEqual([]);
  });
  it('publishes, inspects minimal attempts, scopes retries and reports consecutive failures', async () => {
    const { destination } = await client.createDestination('w1', input);
    await client.publish({
      id: 'e1',
      workspaceId: 'w1',
      topic: 'member.created',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    });
    const page = await client.attempts('w1', {
      destinationId: destination.id,
      eventId: 'e1',
      status: 'success',
    });
    expect(page.attempts).toHaveLength(1);
    expect(
      JSON.stringify(
        await client.attempt('w1', page.attempts[0]?.id ?? '', { includeResponse: true }),
      ),
    ).not.toContain('SECRET-MARKER');
    await expect(
      client.attempt('w2', page.attempts[0]?.id ?? '', { includeResponse: false }),
    ).rejects.toThrow();
    expect(await client.retry('w1', 'e1', destination.id)).toEqual({ success: true });
    const other = await client.createDestination('w2', input);
    await expect(client.retry('w2', 'e1', other.destination.id)).rejects.toThrow();
    expect(fake.calls.filter((c) => c.path === '/retry')).toHaveLength(1);
    fake.attempts.unshift({ ...fake.attempts[0], status: 'failed' });
    expect((await client.destination('w1', destination.id)).recentFailures).toBe(1);
  });
  it('reads publication data after setup and reauthorizes replay of a retained pointer', async () => {
    const { destination } = await client.createDestination('w1', input);
    const event = {
      id: 'retained-pointer',
      workspaceId: 'w1',
      destinationId: destination.id,
      topic: 'member.created',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    };
    await client.publish(event);
    // A destination write invalidates the publication list before this setup.
    await client.updateDestination('w1', destination.id, { topics: ['member.created'] });
    const before = fake.calls.length;
    let reads = 0;
    const sent = await publishCurrent(client, 'w1', async () => {
      const last = fake.calls.at(-1);
      if (++reads === 1) {
        expect(last).toEqual({ method: 'GET', path: '/tenants/w1/destinations' });
        return { ...event, replay: true, retryFailed: true };
      }
      expect(last).toEqual({ method: 'POST', path: '/publish' });
      return null;
    });
    expect(reads).toBe(2);
    expect(sent).toBeNull();
    expect(
      fake.calls
        .slice(before)
        .filter((call) => call.method === 'POST')
        .map((call) => call.path),
    ).toEqual(['/publish']);
  });
  it('checks local retry eligibility after both service reads and preserves the refusal', async () => {
    const { destination } = await client.createDestination('w1', input);
    const eventId = 'event-for-retry';
    await client.publish({
      id: eventId,
      workspaceId: 'w1',
      topic: 'member.created',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    });
    const audited = auditedEventsClient(
      client,
      async () => {
        throw new Error('Only an accepted retry is audited');
      },
      { type: 'system' },
    );
    const before = fake.calls.length;
    const refused = new ErasedEventRetryError(eventId, null);
    await expect(
      audited.retry('w1', eventId, destination.id, async () => {
        expect(fake.calls.slice(before).map((call) => call.path)).toEqual([
          `/tenants/w1/destinations/${destination.id}`,
          `/events/${eventId}`,
        ]);
        throw refused;
      }),
    ).rejects.toBe(refused);
    expect(fake.calls.slice(before).every((call) => call.method === 'GET')).toBe(true);
  });
  it('degrades attempt-history errors on destination list and detail reads', async () => {
    const { destination } = await client.createDestination('w1', input);
    fake.attempts.unshift({
      id: 'failed',
      tenant_id: 'w1',
      destination_id: destination.id,
      event_id: 'e1',
      status: 'failed',
      time: new Date().toISOString(),
      code: '500',
    });
    expect(await client.destination('w1', destination.id)).toMatchObject({
      recentFailures: 1,
      lastAttemptStatus: 'failed',
    });
    fake.failAttempts(503);
    for (const read of [
      () => client.destinations('w1'),
      () => client.destination('w1', destination.id),
      () => destinationsWithStats(client, 'w1'),
    ]) {
      const result = await read();
      for (const row of Array.isArray(result) ? result : [result])
        expect(row).toMatchObject({
          recentFailures: null,
          lastAttemptStatus: null,
          deliveryDegraded: true,
        });
    }
  });

  it('redacts schema-sensitive config in reads and production worker log fields', async () => {
    const d = await client.createDestination('w1', {
      type: 'rabbitmq',
      topics: '*',
      credentials: { username: 'user', password: 'SECRET-MARKER' },
      config: { server_url: 'SECRET-MARKER.host:5672', exchange: 'events' },
    });
    expect(JSON.stringify(d)).not.toContain('SECRET-MARKER');
    // serve and worker serialize this same redactor's result before logging.
    const output = JSON.stringify(
      redactDeliveryFields({
        nested: { server_url: 'SECRET-MARKER', serverUrl: 'SECRET-MARKER' },
        credentials: { secret: 'SECRET-MARKER' },
        signingSecret: 'SECRET-MARKER',
      }),
    );
    expect(output).not.toContain('SECRET-MARKER');
    expect(output).toContain('[REDACTED]');
  });
  it('maps service failures to safe errors without reflecting credentials or vendor text', async () => {
    fake.fail(400);
    await expect(client.destinations('w1')).rejects.toMatchObject({
      statusCode: 400,
      message: 'Event delivery service refused the request (400).',
    });
    await expect(
      client.publish({
        id: 'e',
        workspaceId: 'w1',
        topic: 'member.created',
        data: {},
        createdAt: new Date().toISOString(),
        occurredAt: new Date(),
      }),
    ).rejects.toMatchObject({ retryable: false });
  });
  it('refuses bad fields as the caller’s mistake, before asking the service', async () => {
    const before = fake.calls.length;
    for (const bad of [
      { ...input, config: { ...input.config, colour: 'blue' } },
      { ...input, config: { url: 'not a url' } },
      { ...input, config: { url: 'ftp://example.com/hook' } },
      { ...input, config: { url: 'https://user:pw@example.com/hook' } },
      { type: 'rabbitmq' as const, topics: '*' as const, config: { exchange: 'events' } },
    ])
      await expect(client.createDestination('w1', bad)).rejects.toBeInstanceOf(
        DestinationConfigError,
      );
    expect(fake.calls.slice(before).some((c) => c.method === 'POST')).toBe(false);
  });
  it('refuses rotating the secret of a destination that has none as the caller’s mistake', async () => {
    const queue = await client.createDestination('w1', {
      type: 'rabbitmq',
      topics: '*',
      credentials: { username: 'user', password: 'secret' },
      config: { server_url: 'broker.example:5672', exchange: 'events' },
    });
    const before = fake.calls.length;
    await expect(client.rotateWebhookSecret('w1', queue.destination.id)).rejects.toBeInstanceOf(
      DestinationConfigError,
    );
    expect(fake.calls.slice(before).some((c) => c.method !== 'GET')).toBe(false);
  });
  it('refuses a scheme at create and at update, names the fix, and labels the field', async () => {
    const withScheme = client.createDestination('w1', {
      type: 'rabbitmq',
      topics: '*',
      credentials: { username: 'user', password: 'secret' },
      config: { server_url: 'amqp://broker.example:5672', exchange: 'events' },
    });
    await expect(withScheme).rejects.toBeInstanceOf(DestinationConfigError);
    await expect(withScheme).rejects.toMatchObject({ hint: expect.stringContaining('host:port') });
    const ok = await client.createDestination('w1', {
      type: 'rabbitmq',
      topics: '*',
      credentials: { username: 'user', password: 'secret' },
      config: { server_url: 'broker.example:5672', exchange: 'events' },
    });
    await expect(
      client.updateDestination('w1', ok.destination.id, {
        config: { server_url: 'amqps://broker.example' },
      }),
    ).rejects.toBeInstanceOf(DestinationConfigError);
    const types = await client.destinationTypes();
    const rabbit = types.find((t) => t.type === 'rabbitmq');
    expect(rabbit?.configFields.find((f) => f.key === 'server_url')?.label).toBe(
      'Server host:port',
    );
  });
  it('accepts 1.6 embedded destinations without credentials and withholds their config', async () => {
    const { destination } = await client.createDestination('w1', input);
    await client.publish({
      id: 'v16',
      workspaceId: 'w1',
      topic: 'member.created',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    });
    const attempt = fake.attempts[0];
    if (!attempt) throw new Error('Missing attempt');
    attempt.destination = {
      id: destination.id,
      tenant_id: 'w1',
      disabled_at: null,
      updated_at: new Date().toISOString(),
      target: 'example.com',
      type: 'webhook',
      topics: '*',
      created_at: new Date().toISOString(),
      config: { url: 'https://example.com', custom_headers: 'SECRET-MARKER' },
    };
    const page = await client.attempts('w1', {});
    expect(page.attempts).toHaveLength(1);
    expect(JSON.stringify(page)).not.toMatch(/SECRET-MARKER|credentials|custom_headers/);
    expect(
      await client.attempt('w1', page.attempts[0]?.id ?? '', { includeResponse: true }),
    ).toEqual(page.attempts[0]);
    // Global endpoints keep history after deletion upstream too.
    fake.tenants.get('w1')?.delete(destination.id);
    expect((await client.attempts('w1', { destinationId: destination.id })).attempts).toHaveLength(
      1,
    );
    expect(fake.calls.some((c) => /destinations\/[^/]+\/attempts/.test(c.path))).toBe(false);
  });
  it('validates internal page limits and safely propagates 1.6 cursor errors', async () => {
    for (const pageLimit of [0, -1, 1001, 1.5, Number.NaN])
      await expect(client.attempts('w1', { pageLimit })).rejects.toBeInstanceOf(
        DestinationConfigError,
      );
    expect(fake.calls).toEqual([]);
    await expect(client.attempts('w1', { cursor: 'invalid' })).rejects.toMatchObject({
      statusCode: 400,
      notFound: false,
      message: 'Event delivery service refused the request (400).',
    });
  });
  it('handles all 1.6 retry errors without leaking upstream response text', async () => {
    const { destination } = await client.createDestination('w1', input);
    await client.publish({
      id: 'e16',
      workspaceId: 'w1',
      topic: 'member.created',
      data: {},
      createdAt: new Date().toISOString(),
      occurredAt: new Date(),
    });
    for (const [status, message] of [
      [404, 'event not found'],
      [404, 'destination not found'],
      [400, 'Destination is disabled'],
      [400, 'destination does not match event'],
      [400, 'event has no attempt for this destination'],
    ] as const) {
      fake.failRetry(status, `${message} SECRET-MARKER`);
      const error = await client.retry('w1', 'e16', destination.id).catch((e) => e);
      expect(error).toBeInstanceOf(DestinationError);
      expect(error).toMatchObject({ statusCode: status, notFound: status === 404 });
      expect(error.message).not.toContain('SECRET-MARKER');
      expect(error.hint).not.toContain('SECRET-MARKER');
    }
  });
  it('allows the admin webhook secret update omitted from upstream form metadata, but no rotation controls', async () => {
    const { destination } = await client.createDestination('w1', input);
    const secret = 'replacement-secret';
    const updated = await client.updateDestination('w1', destination.id, {
      credentials: { secret },
    });
    expect(JSON.stringify(updated)).not.toContain(secret);
    expect(fake.tenants.get('w1')?.get(destination.id)?.credentials).toMatchObject({ secret });
    await expect(
      client.updateDestination('w1', destination.id, { credentials: { previous_secret: secret } }),
    ).rejects.toBeInstanceOf(DestinationConfigError);
  });
});

describe('a host that replaces the global Response', () => {
  it('still reads a missing subscription as not found', async () => {
    const fake = await fakeDeliveryServer();
    const native = globalThis.Response;
    // What @hono/node-server does: a subclass the native fetch result is not an instance of.
    class HostResponse extends native {}
    Object.defineProperty(globalThis, 'Response', { value: HostResponse, configurable: true });
    try {
      const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
      await expect(
        client.deleteMcpDestination?.(`mcp_${'b'.repeat(64)}`, `sub_${'c'.repeat(64)}`),
      ).resolves.toBeUndefined();
    } finally {
      Object.defineProperty(globalThis, 'Response', { value: native, configurable: true });
      await fake.close();
    }
  });
});

describe('destination preview validation', () => {
  it('uses real checks and makes only reads, including missing destinations and events', async () => {
    const fake = await fakeDeliveryServer();
    try {
      const { DestinationPreviewComplete } = await import('../src/outpost.js');
      const config = { url: fake.url, apiKey: 'test-key' };
      const real = createOutpostClient(config);
      const preview = createOutpostClient(config, { previewDestinationMutations: true });
      const input = {
        type: 'webhook' as const,
        topics: '*' as const,
        config: { url: 'https://example.com/hook' },
      };
      const created = await real.createDestination('preview', input);
      const id = created.destination.id;
      await real.publish({
        id: 'preview-event',
        workspaceId: 'preview',
        topic: 'member.created',
        data: {},
        createdAt: new Date().toISOString(),
        occurredAt: new Date(),
      });
      const before = fake.calls.length;
      for (const call of [
        () => preview.createDestination('preview', input),
        () => preview.updateDestination('preview', id, { topics: ['member.created'] }),
        () => preview.deleteDestination('preview', id),
        () => preview.setDestinationEnabled('preview', id, true),
        () => preview.rotateWebhookSecret('preview', id),
        () => preview.portalUrl('preview'),
        () => preview.retry('preview', 'preview-event', id),
      ])
        await expect(call()).rejects.toBeInstanceOf(DestinationPreviewComplete);
      for (const client of [real, preview]) {
        await expect(
          client.createDestination('preview', { ...input, config: { bogus: 'bad' } }),
        ).rejects.toBeInstanceOf(DestinationConfigError);
        await expect(client.retry('preview', 'unknown-event', id)).rejects.toBeInstanceOf(
          DestinationError,
        );
        await expect(
          client.updateDestination('preview', 'missing', { topics: ['member.created'] }),
        ).rejects.toBeInstanceOf(DestinationError);
      }
      expect(fake.calls.slice(before).every((call) => call.method === 'GET')).toBe(true);
      expect(await real.destination('preview', id)).toMatchObject({
        topics: ['*'],
        disabledAt: null,
      });
    } finally {
      await fake.close();
    }
  });
});
