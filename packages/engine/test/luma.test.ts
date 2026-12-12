import { createLumaConnector, LumaConfig, parseLumaWebhook } from '@ocmgr/connector-luma';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eventRow, fakeLuma, guestRow } from '../../connectors/luma/test/fake-luma.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runQuery } from '../src/analytics.js';
import { runBackfill } from '../src/backfill.js';
import { ingest } from '../src/ingest.js';

// The fake's events end on 2026-09-21; a pinned clock keeps them live (unsettled).
const now = () => new Date('2026-09-30T12:00:00Z');
describe.skipIf(databaseUrl() === null)('Luma contract through ingestion', () => {
  let t: TestDatabase;
  let fake: Awaited<ReturnType<typeof fakeLuma>>;
  beforeAll(async () => {
    t = await freshDatabase();
    fake = await fakeLuma();
  });
  afterAll(async () => {
    await fake?.close();
    await t?.close();
  });
  it('ingests three events with paged guests, replays without new facts, and updates only event state', async () => {
    const ws = await seedWorkspace(t.system);
    const c = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({ kind: 'luma', name: 'Calendar', config: LumaConfig.parse({ pageSize: 1 }) })
        .returning();
      if (!row) throw new Error('no connection');
      return row.id;
    });
    const connector = createLumaConnector({
      fetch: fake.fetch,
      sleep: async () => {},
    }) as unknown as Connector;
    const run = () => runBackfill(t.db, ws, c, connector, { apiKey: 'fake-key' }, { now });
    const first = await run();
    expect(first.activityEvents).toBe(6);
    // g1, g2 and g3 registered; g4 is an unanswered host invitation and is nobody.
    expect(first.identitiesCreated).toBe(3);
    const snapshot = await t.db.tenant(ws, async (tx) => ({
      activities: await tx.select().from(schema.activityEvents),
      observations: await tx.select().from(schema.observations),
    }));
    expect(JSON.stringify(snapshot)).not.toContain('PRIVATE');
    expect(JSON.stringify(snapshot)).not.toContain('g4@example.test');
    const replay = await run();
    expect(replay.activityEvents).toBe(0);
    expect(replay.observations).toBe(0);
    expect(replay.identitiesCreated).toBe(0);
    const event = fake.events[0];
    if (!event) throw new Error('no event');
    event.name = 'Renamed';
    event.start_at = '2026-09-22T19:00:00Z';
    // Polling rewrites venue, so it can correct a stored `unknown` location.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.communityEvents)
        .set({ venue: 'unknown', platform: 'unknown' })
        .where(eq(schema.communityEvents.externalId, 'evt-1')),
    );
    event.location_type = 'unknown';
    await run();
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx.select().from(schema.communityEvents);
      expect(rows).toHaveLength(3);
      expect(rows.find((e) => e.externalId === 'evt-1')).toMatchObject({
        title: 'Renamed',
        startsAt: new Date('2026-09-22T19:00:00Z'),
        venue: 'online',
        platform: 'unknown',
      });
      expect(await tx.select().from(schema.activityEvents)).toEqual(snapshot.activities);
      expect(await tx.select().from(schema.observations)).toEqual(snapshot.observations);
    });
    expect(
      (
        await runQuery(t.db, ws, {
          sql: 'select count(*)::int as n from analytics.activity a join analytics.events e on e.thread_id=a.thread_id',
        })
      ).rows,
    ).toEqual([{ n: 6 }]);
  });
  it('resumes 101 tied-timestamp guests across committed pages and deduplicates replay and routing', async () => {
    const paged = await fakeLuma();
    try {
      paged.events.splice(0, paged.events.length, eventRow('evt-pagination'));
      paged.guests.clear();
      // Every timestamp ties across both page boundaries. Inclusive watermarks
      // must not drop the 51st or 101st guest when the completed walk repeats.
      paged.guests.set(
        'evt-pagination',
        Array.from({ length: 101 }, (_, i) => guestRow(`page-${i}`)),
      );
      const ws = await seedWorkspace(t.system);
      const c = await t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .insert(schema.connections)
          .values({
            kind: 'luma',
            name: 'Pagination fixture',
            config: LumaConfig.parse({ pageSize: 50 }),
          })
          .returning();
        if (!row) throw new Error('no connection');
        return row.id;
      });
      const routed: string[] = [];
      // A fresh connector for each invocation models a worker restart: only
      // the committed database cursor/store may supply the continuation.
      const run = (options: { pages?: number; cursor?: unknown } = {}) =>
        runBackfill(
          t.db,
          ws,
          c,
          createLumaConnector({
            fetch: paged.fetch,
            sleep: async () => {},
          }) as unknown as Connector,
          { apiKey: 'fake-key' },
          {
            now,
            pages: 10,
            ...options,
            onActivityEvents: async (ids) => {
              routed.push(...ids);
            },
          },
        );
      const events = await run({ pages: 1 });
      expect(events.nextCursor).toMatchObject({ stream: 'registered_at', after: null });
      const first = await run({ pages: 1 });
      expect(first).toMatchObject({
        identitiesCreated: 50,
        activityEvents: 100,
        done: false,
        nextCursor: { after: '50' },
      });
      // Repeat a page whose commit succeeded but whose acknowledgement was lost.
      const repeated = await run({
        pages: 1,
        cursor: JSON.parse(JSON.stringify(events.nextCursor)),
      });
      expect(repeated).toMatchObject({
        identitiesCreated: 0,
        observations: 0,
        activityEvents: 0,
        nextCursor: { after: '50' },
      });
      const second = await run({ pages: 1 });
      expect(second).toMatchObject({
        identitiesCreated: 50,
        activityEvents: 100,
        nextCursor: { after: '100' },
      });
      const last = await run({ pages: 1 });
      expect(last).toMatchObject({
        identitiesCreated: 1,
        activityEvents: 2,
        nextCursor: { stream: 'checked_in_at', after: null },
      });
      expect(await run()).toMatchObject({
        identitiesCreated: 0,
        observations: 0,
        activityEvents: 0,
        done: true,
      });
      const snapshot = () =>
        t.db.tenant(ws, async (tx) => ({
          activities: await tx
            .select()
            .from(schema.activityEvents)
            .orderBy(schema.activityEvents.id),
          observations: await tx.select().from(schema.observations).orderBy(schema.observations.id),
        }));
      const before = await snapshot();
      expect(before.activities).toHaveLength(202);
      expect(new Set(before.activities.map((row) => row.externalId)).size).toBe(202);
      expect(routed).toHaveLength(202);
      expect(new Set(routed).size).toBe(202);
      expect(JSON.stringify(before)).not.toContain('PRIVATE');
      expect(await run({ cursor: null })).toMatchObject({
        identitiesCreated: 0,
        observations: 0,
        activityEvents: 0,
        done: true,
      });
      expect(await snapshot()).toEqual(before);
      expect(routed).toHaveLength(202);
      const registrationPages = paged.requests.filter(
        (url) =>
          url.pathname.endsWith('/guests/list') &&
          url.searchParams.get('sort_column') === 'registered_at',
      );
      expect(registrationPages.map((url) => url.searchParams.get('pagination_cursor'))).toEqual([
        null,
        null,
        '50',
        '100',
        null,
        '50',
        '100',
      ]);
      expect(
        registrationPages.every((url) => url.searchParams.get('pagination_limit') === '50'),
      ).toBe(true);
    } finally {
      await paged.close();
    }
  });

  it('recovers a later online join even when registration was seen and checked-in rows lead the feed', async () => {
    const ws = await seedWorkspace(t.system);
    const c = await t.db.tenant(ws, (tx) => seedConnection(tx, 'luma'));
    fake.guests.set('evt-2', [
      guestRow('online', { event_tickets: [], joined_at: null }),
      guestRow('checked'),
    ]);
    const connector = createLumaConnector({
      fetch: fake.fetch,
      sleep: async () => {},
    }) as unknown as Connector;
    await runBackfill(t.db, ws, c, connector, { apiKey: 'fake-key' }, { now });
    fake.guests.set('evt-2', [
      guestRow('online', { event_tickets: [], joined_at: '2026-09-22T00:00:00Z' }),
      guestRow('checked'),
    ]);
    expect(
      (await runBackfill(t.db, ws, c, connector, { apiKey: 'fake-key' }, { now })).activityEvents,
    ).toBe(1);
  });
  it('applies a deleted-event cancellation without regressing metadata, including same-page folds and separate sources', async () => {
    const ws = await seedWorkspace(t.system);
    const otherWorkspace = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'luma');
      const otherConnection = await seedConnection(tx, 'luma');
      const context = {
        connectionId,
        ingestRunId: await seedIngestRun(tx, connectionId),
        config: LumaConfig.parse({}),
        credentials: { apiKey: 'fake' },
        webhookVerified: true,
        now: () => now().toISOString(),
      };
      const old = eventRow('same-event');
      const current = {
        ...old,
        name: 'Current title',
        start_at: '2026-10-02T12:00:00Z',
        end_at: '2026-10-02T13:00:00Z',
        location_type: 'offline',
        url: 'https://luma.com/current',
      };
      const latest =
        parseLumaWebhook(context, { type: 'event.created', data: current }).events ?? [];
      const connector = createLumaConnector({
        // The calendar still exists. Only the cancelled event is absent.
        fetch: fake.fetch,
        sleep: async () => {},
      });
      const cancelled = await connector.handleWebhook?.(context, {
        method: 'POST',
        url: 'https://example.test',
        headers: {},
        rawBody: JSON.stringify({ type: 'event.canceled', data: old }),
      });
      if (!cancelled?.events) throw new Error('Missing cancellation');
      const write = (events: typeof latest, id = connectionId) =>
        ingest(tx, {
          connectionId: id,
          ingestRunId: context.ingestRunId,
          fragments: [],
          activities: [],
          events,
        });
      await write(latest, otherConnection);
      await write(latest);
      await write(cancelled.events);
      const expected = {
        title: 'Current title',
        startsAt: new Date(current.start_at),
        endsAt: new Date(current.end_at),
        venue: 'in_person',
        url: current.url,
        status: 'cancelled',
      };
      const read = async (id = connectionId) =>
        (
          await tx
            .select()
            .from(schema.communityEvents)
            .where(eq(schema.communityEvents.connectionId, id))
        )[0];
      expect(await read()).toMatchObject(expected);
      await write(cancelled.events);
      expect(await read()).toMatchObject(expected);
      expect(await read(otherConnection)).toMatchObject({
        title: 'Current title',
        status: 'scheduled',
      });
      // A later normal snapshot has no cancellation authority; either order in
      // one page retains its current metadata and the explicit cancellation.
      for (const events of [
        [...latest, ...cancelled.events],
        [...cancelled.events, ...latest],
      ]) {
        await write(events);
        expect(await read()).toMatchObject(expected);
      }
      const lateGuest = await connector.handleWebhook?.(context, {
        method: 'POST',
        url: 'https://example.test',
        headers: {},
        rawBody: JSON.stringify({
          type: 'guest.registered',
          data: { ...guestRow('old'), event: old },
        }),
      });
      await write(lateGuest?.events ?? []);
      expect(await read()).toMatchObject(expected);
      const unseen = await seedConnection(tx, 'luma');
      await write(cancelled.events, unseen);
      expect(await read(unseen)).toMatchObject({ title: old.name, status: 'cancelled' });
    });
    expect(
      await t.db.tenant(otherWorkspace, (tx) => tx.select().from(schema.communityEvents)),
    ).toEqual([]);
  });
  /*
   * The row is the durable record of a cancellation. Luma's
   * listing and its other webhooks cannot say an event was cancelled, so
   * nothing they send can bring it back as scheduled: not a listing with
   * `since` widened years back, not a late `event.updated`, not a re-listing.
   */
  it('keeps a cancelled event cancelled whatever Luma lists or sends later', async () => {
    const ws = await seedWorkspace(t.system);
    const old = { ...eventRow('evt-old'), start_at: '2016-03-02T18:00:00Z', end_at: null };
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx, 'luma'));
    const context = {
      connectionId,
      ingestRunId: '00000000-0000-4000-8000-000000000002',
      config: LumaConfig.parse({ pageSize: 50, since: '2015-01-01' }),
      credentials: { apiKey: 'fake-key' },
      now: () => now().toISOString(),
    };
    const write = (events: unknown) =>
      t.db.tenant(ws, async (tx) => {
        const ingestRunId = await seedIngestRun(tx, connectionId);
        await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [],
          activities: [],
          events: events as never,
        });
        return (
          await tx
            .select({ status: schema.communityEvents.status, title: schema.communityEvents.title })
            .from(schema.communityEvents)
            .where(eq(schema.communityEvents.externalId, 'evt-old'))
        )[0];
      });
    const listing = createLumaConnector({
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === '/v1/events/guests/list')
          return Response.json({ entries: [], has_more: false });
        return Response.json({ entries: [{ ...old, name: 'Relisted' }], has_more: false });
      },
      sleep: async () => {},
    });
    expect(
      await write(parseLumaWebhook(context, { type: 'event.updated', data: old }).events),
    ).toEqual({
      status: 'scheduled',
      title: old.name,
    });
    expect(
      await write(parseLumaWebhook(context, { type: 'event.canceled', data: old }).events),
    ).toEqual({
      status: 'cancelled',
      title: old.name,
    });
    // A widened listing re-lists it: renamed, still cancelled.
    const page = await listing.backfill(context, null);
    expect(await write(page.events)).toEqual({ status: 'cancelled', title: 'Relisted' });
    // A late event.updated, and a guest webhook carrying the event, the same.
    expect(
      await write(
        parseLumaWebhook(context, { type: 'event.updated', data: { ...old, name: 'Late' } }).events,
      ),
    ).toEqual({ status: 'cancelled', title: 'Late' });
    expect(
      await write(
        parseLumaWebhook(context, {
          type: 'guest.registered',
          data: { ...guestRow('late'), event: old },
        }).events,
      ),
    ).toEqual({ status: 'cancelled', title: old.name });
    // Only a source that says so may un-cancel: the flag is opt-in.
    const { cancellationKnown: _unknown, ...said } = page.events?.[0] ?? {};
    expect(await write([{ ...said, status: 'scheduled' }])).toEqual({
      status: 'scheduled',
      title: 'Relisted',
    });
  });
});
