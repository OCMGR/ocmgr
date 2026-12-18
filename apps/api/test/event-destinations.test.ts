import { schema } from '@ocmgr/db';
import { classifyError, configureEgress } from '@ocmgr/engine';
import {
  createOutpostClient,
  DestinationError,
  markBeforeDeliveryUnpublished,
  recordEvent,
  recordEventsDeliverySince,
} from '@ocmgr/events';
import { TOOLS_BY_NAME, type ToolContext } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { fakeDeliveryServer } from '../../../packages/events/test/fake-server.js';
import { exemptFromGate } from '../src/billing-gate.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const mutations = [
  [
    'POST',
    '/v1/destinations',
    { type: 'webhook', topics: '*', config: { url: 'https://example.com/hook' } },
  ],
  ['PATCH', '/v1/destinations/id', { topics: '*' }],
  ['DELETE', '/v1/destinations/id', undefined],
  ['POST', '/v1/destinations/id/enable', {}],
  ['POST', '/v1/destinations/id/disable', {}],
  ['POST', '/v1/destinations/id/rotate-secret', {}],
  ['POST', '/v1/destinations/id/test', {}],
  ['POST', '/v1/events/event/retry', { destinationId: 'id' }],
  ['POST', '/v1/events/delivery/start', {}],
  ['POST', '/v1/events/publish', { since: '2026-09-13T00:00:00Z', dry_run: true }],
] as const;
it('classifies safe delivery failures as CONNECTOR', () => {
  expect(classifyError(new DestinationError(400))).toMatchObject({ code: 'CONNECTOR' });
});
it('classifies every destination mutation as a billable write', () => {
  for (const [method, path] of mutations) expect(exemptFromGate(method, path)).toBe(false);
});
it('requires admin in MCP before any network call, and refuses hosted portals', async () => {
  const client = vi.fn();
  const context = { adminEnabled: false, eventsClient: client } as unknown as ToolContext;
  for (const name of [
    'send_destination_test',
    'create_destination',
    'update_destination',
    'delete_destination',
    'enable_destination',
    'disable_destination',
    'rotate_destination_secret',
    'retry_event_delivery',
    'publish_events',
    'start_event_delivery',
  ]) {
    await expect(TOOLS_BY_NAME.get(name)?.handler(context, {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  }
  await expect(
    TOOLS_BY_NAME.get('create_destinations_portal')?.handler(
      { ...context, adminEnabled: true, billingMode: 'polar' },
      {},
    ),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(client).not.toHaveBeenCalled();
});
/** Run `fn` with these process variables set (or removed), then put them back. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (next: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(vars);
  try {
    return await fn();
  } finally {
    apply(saved);
  }
}
it('follows OCMGR_QUEUE_DESTINATIONS, not billing mode, for webhooksOnly', async () => {
  const context = {
    billingMode: 'polar',
    eventsClient: () => ({ destinationTypes: async () => [] }),
  } as unknown as ToolContext;
  const tool = TOOLS_BY_NAME.get('list_destination_types');
  for (const [vars, webhooksOnly] of [
    [{ OCMGR_EGRESS_PRIVATE: 'deny', OCMGR_QUEUE_DESTINATIONS: undefined }, true],
    [{ OCMGR_EGRESS_PRIVATE: 'deny', OCMGR_QUEUE_DESTINATIONS: 'deny' }, true],
    [{ OCMGR_EGRESS_PRIVATE: 'deny', OCMGR_QUEUE_DESTINATIONS: 'allow' }, false],
    [{ OCMGR_EGRESS_PRIVATE: 'allow', OCMGR_QUEUE_DESTINATIONS: undefined }, false],
    [{ OCMGR_EGRESS_PRIVATE: 'allow', OCMGR_QUEUE_DESTINATIONS: 'deny' }, true],
  ] as const)
    await withEnv({ OCMGR_HOSTED: undefined, OCMGR_BILLING: undefined, ...vars }, async () =>
      expect(await tool?.handler(context, {}), JSON.stringify(vars)).toMatchObject({
        webhooksOnly,
      }),
    );
});
describe.skipIf(databaseUrl() === null)('native destination REST', () => {
  let h: ApiHarness;
  let fake: Awaited<ReturnType<typeof fakeDeliveryServer>>;
  beforeAll(async () => {
    fake = await fakeDeliveryServer();
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    h = await apiHarness({ auth: true, eventsClient: () => client });
  });
  afterAll(async () => {
    await h?.close();
    await fake?.close();
  });
  it('changes state without history and degrades GET/list while the attempt store stalls', async () => {
    const fake = await fakeDeliveryServer();
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const h = await apiHarness({ auth: true, eventsClient: () => client });
    onTestFinished(async () => {
      await h.close();
      await fake.close();
    });
    const created = await h.request('/v1/destinations', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        type: 'webhook',
        topics: '*',
        config: { url: 'https://example.com/slow-log' },
      }),
    });
    const { destination } = (await created.json()) as { destination: { id: string } };
    fake.stallReads((path) => path === '/attempts' || path === '/metrics/attempts');
    try {
      for (const action of ['disable', 'enable']) {
        const before = fake.calls.length;
        const response = await h.request(`/v1/destinations/${destination.id}/${action}`, {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify({ ...(action === 'enable' ? { held: 'skip' } : {}) }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          deliveryDegraded: true,
          recentFailures: null,
        });
        expect(
          fake.calls
            .slice(before)
            .every(
              (call) =>
                !['/attempts', '/metrics/attempts', '/destination-types'].includes(call.path),
            ),
        ).toBe(true);
      }
      for (const path of [`/v1/destinations/${destination.id}`, '/v1/destinations']) {
        const response = await h.request(path);
        expect(response.status).toBe(200);
        const body = (await response.json()) as Record<string, unknown>;
        const row = Array.isArray(body.destinations)
          ? body.destinations.find((d: { id: string }) => d.id === destination.id)
          : body;
        expect(row).toMatchObject({
          deliveryDegraded: true,
          recentFailures: null,
          lastAttemptStatus: null,
        });
      }
    } finally {
      fake.stallReads();
    }
  });
  it('accepts header objects, rejects routine options on webhooks and traces compatibility attempts', async () => {
    const fake = await fakeDeliveryServer();
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const h = await apiHarness({ auth: true, eventsClient: () => client });
    onTestFinished(async () => {
      await h.close();
      await fake.close();
    });
    const response = await h.request('/v1/destinations', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        type: 'webhook',
        topics: ['commonroom.contact'],
        config: { url: 'https://example.com/hook', custom_headers: { 'X-Community': 'example' } },
      }),
    });
    expect(response.status).toBe(200);
    const created = (await response.json()) as { destination: { id: string } };
    const id = created.destination.id;
    expect(
      (
        await h.request(`/v1/destinations/${id}`, {
          method: 'PATCH',
          token: h.adminToken,
          body: JSON.stringify({ filters: {} }),
        })
      ).status,
    ).toBe(400);
    const test = await h.request(`/v1/destinations/${id}/test`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(test.status).toBe(400);
    expect(JSON.stringify(await test.json())).toContain('Claude routine');
    await h.t.db.tenant(h.workspaceId, (tx) =>
      recordEventsDeliverySince(tx, new Date('2000-01-01')),
    );
    const event = await h.t.db.tenant(h.workspaceId, (tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: {
          member_id: crypto.randomUUID(),
          sources: ['github'],
          profile: { name: 'Traceable' },
        },
      }),
    );
    expect(
      (
        await h.request('/v1/events/publish', {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify({ event_id: event.id }),
        })
      ).status,
    ).toBe(200);
    const attempts = await h.json<{
      attempts: { id: string; eventId: string; topic: string; originalEventId: string }[];
    }>(`/v1/events/attempts?destinationId=${id}`);
    expect(attempts.attempts).toContainEqual(
      expect.objectContaining({
        eventId: `${event.id}.commonroom`,
        topic: 'commonroom.contact',
        originalEventId: event.id,
      }),
    );
    const attempt = attempts.attempts.find((row) => row.eventId.endsWith('.commonroom'));
    if (!attempt) throw new Error('Missing compatibility attempt');
    expect(
      await h.json(`/v1/events/attempts/${attempt.id}`, { token: h.adminToken }),
    ).toMatchObject({
      topic: 'commonroom.contact',
      originalEventId: event.id,
    });
    for (const ref of [event.id, `${event.id}.commonroom`]) {
      expect(await h.json(`/v1/events/context/${ref}`)).toMatchObject({ eventId: event.id });
    }
    expect((await h.request('/v1/events?topic=member.tagd')).status).toBe(400);
  });

  it('creates, tests and reads routine destinations without Outpost or returning tokens', async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const h = await apiHarness({
      auth: true,
      eventsClient: () => null,
    });
    onTestFinished(() => h.close());
    const before = fake.calls.length;
    const create = await h.request('/v1/destinations', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        type: 'claude_routine',
        topics: [],
        config: { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire' },
        credentials: { token: 'TEST-ROUTINE-SECRET' },
      }),
    });
    expect(create.status).toBe(200);
    const result = (await create.json()) as {
      destination: { id: string; type: string; topics: string[] };
    };
    expect(result.destination.type).toBe('claude_routine');
    expect(result.destination.topics).toEqual([]);
    for (const topics of [['member.created'], []]) {
      const edited = await h.request(`/v1/destinations/${result.destination.id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ topics }),
      });
      expect(edited.status).toBe(200);
      expect(await edited.json()).toMatchObject({ topics });
    }

    expect(JSON.stringify(result)).not.toContain('TEST-ROUTINE-SECRET');
    const listed = await h.request('/v1/destinations?window_days=30', { token: h.readToken });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      configured: false,
      destinations: [{ id: result.destination.id, type: 'claude_routine', deliveryStats: null }],
    });
    const test = await h.request(`/v1/destinations/${result.destination.id}/test`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(test.status).toBe(200);
    const { eventId } = (await test.json()) as { eventId: string };
    expect(fake.calls).toHaveLength(before);
    const outbox = await h.request(
      `/v1/events/outbox?channel=routine&status=waiting&destinationId=${result.destination.id}&limit=1`,
      { token: h.readToken },
    );
    expect(outbox.status).toBe(200);
    expect(await outbox.json()).toMatchObject({
      deliveries: [
        { destinationId: result.destination.id, eventId, status: 'waiting', channel: 'routine' },
      ],
    });
    expect(
      (await h.request('/v1/events/outbox?cursor=not-a-cursor', { token: h.readToken })).status,
    ).toBe(400);
    const history = await h.request(`/v1/events/attempts?destinationId=${result.destination.id}`, {
      token: h.readToken,
    });
    expect(await history.json()).toMatchObject({
      attempts: [{ eventId, deliveryStatus: 'pending' }],
    });
    for (const query of ['', `?eventId=${eventId}`, '?status=failed']) {
      if (query === '?status=failed') {
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx.update(schema.routineDeliveries).set({ status: 'failed', errorCode: 'http_401' }),
        );
      }
      const response = await h.request(`/v1/events/attempts${query}`, { token: h.readToken });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ attempts: [{ eventId }] });
    }
    const mcp = await h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      token: h.readToken,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_delivery_attempts', arguments: { eventId } },
      }),
    });
    expect(mcp.status).toBe(200);
    const mcpBody = await mcp.text();
    expect(mcpBody).not.toContain('isError');
    expect(mcpBody).toContain(eventId);
    const volume = await h.request('/v1/destinations/volume', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ topics: ['member.created'] }),
    });
    expect(volume.status).toBe(200);
    expect(await volume.json()).toMatchObject({
      eventsLast7Days: expect.any(Number),
      highVolume: expect.any(Boolean),
    });
    const read = await h.request(`/v1/destinations/${result.destination.id}`, {
      token: h.readToken,
    });
    expect(await read.text()).not.toContain('TEST-ROUTINE-SECRET');
    await h.request(`/v1/destinations/${result.destination.id}/disable`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    await h.request(`/v1/destinations/${result.destination.id}`, {
      method: 'DELETE',
      token: h.adminToken,
    });
    const archived = await h.json<{ archivedAt: string }>(
      `/v1/destinations/${result.destination.id}`,
      { token: h.adminToken },
    );
    const beforeDisable = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.auditEvents),
    );
    expect(
      await h.json(`/v1/destinations/${result.destination.id}/disable`, {
        method: 'POST',
        token: h.adminToken,
        body: '{}',
      }),
    ).toMatchObject({ archivedAt: archived.archivedAt });
    const audit = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    expect(audit).toEqual(beforeDisable);
    expect(JSON.stringify(audit)).not.toContain('TEST-ROUTINE-SECRET');
  });
  it('hands the hosted MCP endpoint the same events client as /v1, so list_destinations says configured', async () => {
    const response = await h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_destinations', arguments: {} },
      }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain('Event delivery is not configured');
    expect(text).toContain('"configured":true');
  });
  it('rejects write credentials on every mutation', async () => {
    for (const [method, path, body] of mutations)
      expect(
        (await h.request(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) })).status,
      ).toBe(403);
  });
  it('requires same-origin CSRF on every browser mutation', async () => {
    const cookies = await h.signIn?.('owner@destination.test', {
      workspaceId: h.workspaceId,
      role: 'owner',
    });
    if (!cookies) throw new Error('No browser session');
    for (const [method, path, body] of mutations)
      expect(
        (
          await h.request(path, {
            method,
            cookies,
            origin: 'https://attacker.test',
            ...(body ? { body: JSON.stringify(body) } : {}),
          })
        ).status,
      ).toBe(403);
  });
  it('lists unpublished history and shares admin replay counts with MCP, validating the date', async () => {
    const since = '2026-09-13T00:00:00Z';
    const event = await h.t.db.tenant(h.workspaceId, (tx) =>
      recordEvent(tx, {
        topic: 'member.merged',
        occurredAt: new Date(since),
        data: {
          member_id: crypto.randomUUID(),
          merged_member_ids: [crypto.randomUUID()],
          method: 'review',
        },
      }),
    );
    // Recorded on the 13th by a workspace that existed then; delivery switched
    // on on the 26th. The boundary compares when rows were recorded.
    await h.t.superuser.query('update workspaces set created_at = $2 where id = $1', [
      h.workspaceId,
      '2026-09-01T00:00:00Z',
    ]);
    await h.t.superuser.query('update outbound_events set created_at = $2 where id = $1', [
      event.id,
      since,
    ]);
    await h.t.superuser.query('update outbound_publications set created_at = $2 where id = $1', [
      event.id,
      since,
    ]);
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      await recordEventsDeliverySince(tx, new Date('2026-09-26T00:00:00Z'));
      await markBeforeDeliveryUnpublished(tx);
    });
    const retry = await h.request(`/v1/events/${event.id}/retry`, {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ destinationId: 'des_1' }),
    });
    expect(retry.status).toBe(400);
    const retryError = (await retry.json()) as { error: { code: string; hint: string } };
    expect(retryError).toMatchObject({
      error: { code: 'USAGE', hint: expect.stringContaining('POST /v1/events/publish') },
    });
    expect(retryError.error.hint).toContain('dry_run');
    expect(retryError.error.hint).not.toContain('--');
    const page = await h.json<{
      events: { status: string; lastError: string }[];
      eventsDeliverySince: string;
    }>('/v1/events?status=unpublished', { token: h.readToken });
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({
      status: 'unpublished',
      lastError: 'recorded before delivery was switched on',
    });
    expect(page.eventsDeliverySince).toBe('2026-09-26T00:00:00.000Z');
    const input = { since, dry_run: true };
    const dry = await h.json('/v1/events/publish', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify(input),
    });
    expect(dry).toMatchObject({ matched: 1, unpublished: 1, touched: 0, dryRun: true });
    const mcp = await TOOLS_BY_NAME.get('publish_events')?.handler(
      {
        adminEnabled: true,
        workspaceId: h.workspaceId,
        eventsClient: () => createOutpostClient({ url: fake.url, apiKey: 'test-key' }),
        run: (fn) => h.t.db.tenant(h.workspaceId, fn),
      } as ToolContext,
      input,
    );
    expect(mcp).toEqual(dry);
    expect(
      (
        await h.request('/v1/events/publish', {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify({ since: 'not-a-date', dry_run: true }),
        })
      ).status,
    ).toBe(400);
    expect(
      await h.json('/v1/events/publish', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({ since }),
      }),
    ).toMatchObject({ published: 1, touched: 1, unpublished: 1 });
  });
  it('creates with admin, reads with read, and never persists or returns a later secret', async () => {
    const created = await h.json<{ signingSecret: string; destination: { id: string } }>(
      '/v1/destinations',
      { method: 'POST', token: h.adminToken, body: JSON.stringify(mutations[0][2]) },
    );
    expect(created.signingSecret).toBeTruthy();
    for (const path of [
      '/v1/destinations',
      `/v1/destinations/${created.destination.id}`,
      '/v1/destinations/types',
      '/v1/events/attempts',
    ]) {
      const res = await h.request(path, { token: h.readToken });
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain(created.signingSecret);
    }
    // The destination's own row; creating the fixture's connections records
    // rows of their own (`connection.created`), which are not this test's.
    const rows = (
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents))
    ).filter((r) => r.action.startsWith('destination.'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'destination.created',
      subjects: { destinationId: created.destination.id },
    });
    expect(rows[0]?.actorId).toBeTruthy();
    expect(JSON.stringify(rows)).not.toContain(created.signingSecret);
  });
  it('audits each admin mutation once, with identifiers and counts only, and no rejected writes', async () => {
    const before = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    const created = await h.json<{ signingSecret: string; destination: { id: string } }>(
      '/v1/destinations',
      {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({
          type: 'webhook',
          topics: '*',
          config: {
            url: 'https://example.com/hook',
            custom_headers: '{"Authorization":"SECRET-MARKER"}',
          },
        }),
      },
    );
    const id = created.destination.id;
    const secrets = [created.signingSecret, 'SECRET-MARKER'];
    for (const [method, suffix, body] of [
      ['PATCH', '', { topics: '*' }],
      ['POST', '/disable', {}],
      ['POST', '/enable', {}],
      ['POST', '/rotate-secret', {}],
      ['DELETE', '', undefined],
    ] as const) {
      const response = await h.request(`/v1/destinations/${id}${suffix}`, {
        method,
        token: h.adminToken,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(response.status).toBe(200);
      const result = (await response.json()) as { signingSecret?: string };
      if (result.signingSecret) secrets.push(result.signingSecret);
    }
    expect(
      (
        await h.request('/v1/destinations/portal', {
          method: 'POST',
          token: h.adminToken,
          body: '{}',
        })
      ).status,
    ).toBe(200);
    const archived = await h.json<{ archivedAt: string }>(`/v1/destinations/${id}`, {
      token: h.adminToken,
    });
    const disabled = await h.json<{ archivedAt: string }>(`/v1/destinations/${id}/disable`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(disabled.archivedAt).toBe(archived.archivedAt);
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    await client.publish({
      createdAt: new Date().toISOString(),
      id: 'audit-event',
      workspaceId: h.workspaceId,
      topic: 'member.created',
      data: {},
      occurredAt: new Date(),
    });
    await h.json('/v1/events/audit-event/retry', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ destinationId: id }),
    });
    expect(
      (
        await h.request('/v1/destinations/missing/disable', {
          method: 'POST',
          token: h.adminToken,
          body: '{}',
        })
      ).status,
    ).not.toBe(200);
    const all = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    const old = new Set(before.map((r) => r.id));
    const rows = all.filter((r) => !old.has(r.id));
    expect(rows.map((r) => r.action).sort()).toEqual(
      [
        'destination.created',
        'destination.updated',
        'destination.disabled',
        'destination.enabled',
        'destination.held_skipped',
        'destination.secret_rotated',
        'destination.archived',
        'destination.delivery_retried',
        'destination.portal_created',
      ].sort(),
    );
    for (const row of rows) {
      expect(row.actorId).toBeTruthy();
      expect(row.before).toBeNull();
      expect(row.after).toBeNull();
      if (row.action === 'destination.held_skipped') {
        // Re-enabling an empty hold without a choice records the default skip.
        expect(row.subjects).toEqual({ destinationId: id, holdId: expect.any(String), count: 0 });
        continue;
      }
      expect(
        Object.keys(row.subjects as object).every((key) =>
          ['destinationId', 'eventId'].includes(key),
        ),
      ).toBe(true);
    }
    for (const secret of [...secrets, 'https://portal.test/signed'])
      expect(JSON.stringify(rows)).not.toContain(secret);
  });
  it('keeps workspace portal issuance available and removes legacy agent destinations', async () => {
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const created = await client.createDestination(h.workspaceId, {
      type: 'webhook',
      topics: '*',
      config: { url: 'https://example.com/test' },
    });
    const row = fake.tenants.get(h.workspaceId)?.get(created.destination.id);
    if (!row) throw new Error('Missing test destination');
    row.metadata = { mcp_subscription: 'true', mcp_event: 'activity.created' };
    const response = await h.request('/v1/destinations/portal', {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(fake.tenants.get(h.workspaceId)?.has(created.destination.id)).toBe(false);
    expect(
      (
        await h.request('/v1/destinations/portal', {
          method: 'POST',
          token: h.adminToken,
          body: '{}',
        })
      ).status,
    ).toBe(200);
  });
  it('offers, creates and enables queue destinations under deny only with OCMGR_QUEUE_DESTINATIONS=allow', async () => {
    const rabbit = {
      type: 'aws_sqs',
      topics: '*',
      config: { queue_url: 'https://sqs.eu-west-1.amazonaws.com/1/q' },
      credentials: { key: 'k', secret: 's' },
    };
    // Deny as a hosted process runs it: the delivery service's origin admitted at startup.
    configureEgress('deny', { admit: { events: fake.url } });
    onTestFinished(() => configureEgress('allow'));
    for (const [value, allowed] of [
      ['allow', true],
      ['deny', false],
      [undefined, false],
    ] as const)
      await withEnv({ OCMGR_EGRESS_PRIVATE: 'deny', OCMGR_QUEUE_DESTINATIONS: value }, async () => {
        const types = await h.json<{ types: { type: string }[]; webhooksOnly: boolean }>(
          '/v1/destinations/types',
          { token: h.readToken },
        );
        expect(types.webhooksOnly, String(value)).toBe(!allowed);
        expect(types.types.map((t) => t.type).includes('aws_sqs'), String(value)).toBe(allowed);
        expect(types.types.map((t) => t.type).includes('rabbitmq'), String(value)).toBe(true);
        const created = await h.request('/v1/destinations', {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify(rabbit),
        });
        expect(created.status, String(value)).toBe(allowed ? 200 : 400);
        if (allowed) {
          const { destination } = (await created.json()) as { destination: { id: string } };
          for (const action of ['disable', 'enable'])
            expect(
              (
                await h.request(`/v1/destinations/${destination.id}/${action}`, {
                  method: 'POST',
                  token: h.adminToken,
                  body: '{}',
                })
              ).status,
            ).toBe(200);
        } else {
          expect(await created.json()).toMatchObject({ error: { code: 'USAGE' } });
        }
        // The portal can create any type, and stays closed under deny either way.
        const portal = await h.request('/v1/destinations/portal', {
          method: 'POST',
          token: h.adminToken,
          body: '{}',
        });
        expect(portal.status, String(value)).toBe(400);
      });
  });
});
