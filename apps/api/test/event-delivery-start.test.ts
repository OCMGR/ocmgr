import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import {
  createOutpostClient,
  eventsDeliverySince,
  markBeforeDeliveryUnpublished,
} from '@ocmgr/events';
import { directContext, StartEventDeliveryOutput, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { describe, expect, it } from 'vitest';
import { seedWorkspace } from '../../../packages/db/test/harness.js';
import { fakeDeliveryServer } from '../../../packages/events/test/fake-server.js';
import { insertPublicationFixtures } from '../../../packages/events/test/publication-fixture.js';
import { apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('B14 event delivery', () => {
  it('probes before registration, starts concurrently and idempotently, and sends no history', async () => {
    const fake = await fakeDeliveryServer();
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const h = await apiHarness({ eventsClient: () => client });
    const start = () =>
      h.json('/v1/events/delivery/start', { method: 'POST', token: h.adminToken, body: '{}' });
    try {
      const other = await seedWorkspace(h.t.system, 'other');
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.insert(schema.outboundEvents).values({ topic: 'member.created', payload: {} }),
      );
      fake.fail(503);
      const failed = StartEventDeliveryOutput.parse(await start());
      expect(failed).toMatchObject({ configured: true, ok: false, eventsDeliverySince: null });
      expect(failed.detail).toBeTruthy();
      expect(JSON.stringify(failed)).not.toContain('SECRET-MARKER');
      expect(
        (await h.t.superuser.query('select * from ops.events_delivery_state')).rows,
      ).toHaveLength(0);
      fake.fail(0);
      const results = await Promise.all([start(), start()]);
      expect(results[0]).toEqual(results[1]);
      const started = StartEventDeliveryOutput.parse(results[0]);
      expect(started).toMatchObject({
        configured: true,
        ok: true,
        eventsDeliverySince: expect.any(String),
      });
      expect(await start()).toEqual(started);
      expect(
        await TOOL_DEFINITIONS.start_event_delivery.handler(
          directContext({
            db: h.t.db,
            workspaceId: h.workspaceId,
            adminEnabled: true,
            writeEnabled: true,
            eventsClient: () => client,
          }),
          {},
        ),
      ).toEqual(started);
      expect(await h.t.db.tenant(other, eventsDeliverySince)).toBeNull();
      expect(
        (await h.t.superuser.query('select * from ops.events_delivery_state')).rows,
      ).toHaveLength(1);
      // The normal sweep can relabel the pre-boundary row, without spending an attempt.
      await h.t.db.tenant(h.workspaceId, markBeforeDeliveryUnpublished);
      const history = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select({
            attempts: schema.outboundPublications.attempts,
            published: schema.outboundPublications.publishedAt,
            held: schema.outboundPublications.unpublishedAt,
          })
          .from(schema.outboundPublications),
      );
      expect(history).toEqual([{ attempts: 0, published: null, held: expect.any(Date) }]);
      fake.fail(503);
      expect(await start()).toMatchObject({
        configured: true,
        ok: false,
        eventsDeliverySince: started.eventsDeliverySince,
      });
      expect(fake.calls.some((call) => call.path === '/publish')).toBe(false);
      expect(fake.calls.every((call) => call.path === '/healthz')).toBe(true);
    } finally {
      await h.close();
      await fake.close();
    }
  });

  it('returns the unconfigured default without registering a boundary', async () => {
    const h = await apiHarness({ eventsClient: () => null });
    try {
      expect(
        await h.json('/v1/events/delivery/start', {
          method: 'POST',
          token: h.adminToken,
          body: '{}',
        }),
      ).toEqual({ configured: false, ok: false, eventsDeliverySince: null });
      expect(
        (await h.t.superuser.query('select * from ops.events_delivery_state')).rows,
      ).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('counts pending and held history in admin ops using recorded age and tenant isolation', async () => {
    const h = await apiHarness();
    try {
      const ops = () =>
        h.json<{
          events: {
            pending: number;
            unpublished: number;
            oldestWaitingSeconds: number | null;
            oldestPendingSeconds: number | null;
          };
        }>('/v1/ops', { token: h.adminToken });
      expect((await ops()).events).toMatchObject({
        pending: 0,
        unpublished: 0,
        oldestWaitingSeconds: null,
      });
      const other = await seedWorkspace(h.t.system, 'other');
      await h.t.db.tenant(other, (tx) =>
        tx
          .insert(schema.outboundEvents)
          .values({ topic: 'member.created', payload: {}, createdAt: new Date('2000-01-01') }),
      );
      const now = Date.now();
      await h.t.db.tenant(h.workspaceId, (tx) =>
        insertPublicationFixtures(tx, [
          {
            topic: 'member.created',
            payload: {},
            createdAt: new Date(now - 3600_000),
            occurredAt: new Date('2000-01-01'),
          },
          {
            topic: 'member.created',
            payload: {},
            createdAt: new Date(now - 7200_000),
            unpublishedAt: new Date(),
          },
          {
            topic: 'member.created',
            payload: {},
            createdAt: new Date(now - 10800_000),
            publishedAt: new Date(),
          },
        ]),
      );
      const { events } = await ops();
      expect(events).toMatchObject({ pending: 1, unpublished: 1 });
      expect(events.oldestWaitingSeconds).toBeGreaterThanOrEqual(7200);
      expect(events.oldestWaitingSeconds).toBeLessThan(7260);
      expect(events.oldestPendingSeconds).toBeLessThan(3660);
      expect((await h.request('/v1/ops', { token: h.readToken })).status).toBe(403);
    } finally {
      await h.close();
    }
  });

  it('filters literal topic prefixes before pagination and leaves the opt-in backlog global', async () => {
    const h = await apiHarness();
    try {
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.insert(schema.outboundEvents).values(
          ['segment.member_entered', 'segment.member_left', 'member.created'].map((topic) => ({
            topic,
            payload: {},
          })),
        ),
      );
      const read = (query: string) =>
        h.json<{
          events: { id: string; topic: string }[];
          nextCursor?: string;
          summary?: { pending: number };
        }>(`/v1/events?${query}`, { token: h.readToken });
      const first = await read('topic_prefix=segment.&limit=1&after=0&summary=true');
      expect(first.events).toHaveLength(1);
      expect(first.events[0]?.topic).toMatch(/^segment\./);
      expect(first.summary?.pending).toBe(3);
      const second = await read(
        `topic_prefix=segment.&limit=1&after=${encodeURIComponent(first.nextCursor ?? '')}`,
      );
      expect(second.events).toHaveLength(1);
      expect(second.events[0]?.id).not.toBe(first.events[0]?.id);
      expect(second.nextCursor).toBeUndefined();
      for (const prefix of ['segment%', 'segment_', 'segment\\', "' OR true --"])
        expect((await read(`topic_prefix=${encodeURIComponent(prefix)}`)).events).toEqual([]);
      const invalid = await h.request('/v1/events?topic=member.created&topic_prefix=member.', {
        token: h.readToken,
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: { code: 'USAGE' } });
    } finally {
      await h.close();
    }
  });

  it('joins only workspace topics and applies inclusive attempt time filtering before pagination', async () => {
    const fake = await fakeDeliveryServer();
    const client = createOutpostClient({ url: fake.url, apiKey: 'test-key' });
    const h = await apiHarness({ eventsClient: () => client });
    try {
      const own = randomUUID(),
        foreign = randomUUID(),
        missing = randomUUID();
      const other = await seedWorkspace(h.t.system, 'other');
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .insert(schema.outboundEvents)
          .values({ id: own, topic: 'member.created', payload: { private: 'PRIVATE-MARKER' } }),
      );
      await h.t.db.tenant(other, (tx) =>
        tx
          .insert(schema.outboundEvents)
          .values({ id: foreign, topic: 'member.updated', payload: {} }),
      );
      const since = '2026-10-01T00:00:00.000Z';
      const attempt = (id: string, event: string, time: string) => ({
        id,
        event_id: event,
        tenant_id: h.workspaceId,
        destination_id: 'dest',
        status: 'failed',
        code: '503',
        time,
      });
      fake.attempts.push(
        ...Array.from({ length: 20 }, (_, i) =>
          attempt(`old_${i}`, own, '2026-09-30T23:59:59.000Z'),
        ),
        attempt('own', own, since),
        attempt('foreign', foreign, since),
        attempt('missing', missing, since),
      );
      const page = await h.json<{
        attempts: { id: string; topic: string | null }[];
        nextCursor?: string;
      }>(`/v1/events/attempts?since=${since}&status=failed`, { token: h.readToken });
      expect(page.attempts.map((a) => [a.id, a.topic])).toEqual([
        ['own', 'member.created'],
        ['foreign', null],
        ['missing', null],
      ]);
      expect(page.nextCursor).toBeUndefined();
      expect(JSON.stringify(page)).not.toMatch(/PRIVATE-MARKER|SECRET-MARKER/);
      for (const [id, topic] of [
        ['own', 'member.created'],
        ['foreign', null],
        ['missing', null],
      ])
        expect(await h.json(`/v1/events/attempts/${id}`, { token: h.readToken })).toMatchObject({
          id,
          topic,
        });
      expect(
        (await h.request('/v1/events/attempts?since=bad', { token: h.readToken })).status,
      ).toBe(400);
    } finally {
      await h.close();
      await fake.close();
    }
  });
});
