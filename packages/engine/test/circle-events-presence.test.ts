import { readFileSync } from 'node:fs';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chatActivity } from '../../connectors/circle/src/chat.js';
import {
  CircleConfig,
  CircleCursor,
  STATE_KEY,
  scope,
} from '../../connectors/circle/src/config.js';
import { createCircleConnector } from '../../connectors/circle/src/index.js';
import {
  communityEvent,
  content,
  memberPresence,
  rsvp,
} from '../../connectors/circle/src/parse.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runQuery } from '../src/analytics.js';
import { ingest } from '../src/ingest.js';
import { communityNetwork } from '../src/network.js';
import { configurePresence, listPresence } from '../src/presence.js';
import { redactMember } from '../src/redact.js';

const at = '2026-09-01T10:00:00.000Z';
describe.skipIf(databaseUrl() === null)('Circle events and presence through ingestion', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('deduplicates selected chat roots/replies and excludes restricted context from the public network', async () => {
    const ws = await seedWorkspace(t.system);
    const fixture = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'circle');
      const config = CircleConfig.parse({
        communityId: '123',
        monthlyRequestBudget: 100,
        headlessMemberId: '10',
        chatEnabled: true,
        chatAccessCheck: { spaceId: '20', roomUuid: '78491644-48b5-4c66-9248-fb4287e5dcf9' },
      });
      await tx
        .update(schema.connections)
        .set({ config })
        .where(eq(schema.connections.id, connectionId));
      const ctx = {
        connectionId,
        ingestRunId: await seedIngestRun(tx, connectionId),
        config,
        credentials: {},
        now: () => at,
      };
      const make = (id: number, parent_message_id: number | null, user: string) =>
        chatActivity(
          ctx,
          {
            id,
            parent_message_id,
            chat_room_uuid: config.chatAccessCheck?.roomUuid,
            sent_at: at,
            body: 'private-message-never-retain',
            sender: { name: 'private-preview' },
          },
          user,
        );
      const root = make(60, null, '30'),
        reply = make(61, 60, '40');
      if (!root || !reply) throw new Error('missing chat fixture');
      const input = {
        connectionId,
        ingestRunId: ctx.ingestRunId,
        fragments: [],
        activities: [root, reply],
      };
      await ingest(tx, input);
      const before = await tx.select().from(schema.activityEvents);
      await ingest(tx, input);
      expect(await tx.select().from(schema.activityEvents)).toEqual(before);
      expect(before).toHaveLength(2);
      expect(before.map((a) => a.threadRef)).toEqual(['circle:chat:60', 'circle:chat:60']);
      expect(before.every((a) => a.occurredAt.toISOString() === at)).toBe(true);
      const contexts = await tx.select().from(schema.activityContexts);
      // Restricted source context must never enter the public network's companion table.
      expect(contexts).toHaveLength(0);
      expect(before.find((a) => a.type === 'reply')?.payload).toMatchObject({
        parentMessageId: '60',
      });
      expect(JSON.stringify([before, contexts])).not.toMatch(
        /private-message-never-retain|private-preview/,
      );
      const graph = await communityNetwork(tx, {
        since: '2026-09-01T00:00:00Z',
        until: '2026-09-02T00:00:00Z',
      });
      expect(graph.totalEdges).toBe(0);
      expect(graph.totalNodes).toBe(0);
      const identities = await tx.select().from(schema.identities);
      const author = identities.find((i) => i.externalId === '123:user:40');
      if (!author) throw new Error('missing chat author');
      return { input, memberId: author.memberId };
    });
    await redactMember(t.db, ws, {
      memberId: fixture.memberId,
      reason: 'disposable selected-chat test',
    });
    await t.db.tenant(ws, async (tx) => {
      const before = await tx.select().from(schema.activityEvents);
      expect(before.find((a) => a.externalId === '123:chat-message:61')?.payload).toBeNull();
      await ingest(tx, fixture.input);
      expect(await tx.select().from(schema.activityEvents)).toEqual(before);
    });
  });

  it('pins Circle presence, uses the existing opt-in and excludes contributions, unknown accounts and erased accounts', async () => {
    const ws = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'circle');
      await tx
        .update(schema.connections)
        .set({ config: { communityId: '123', monthlyRequestBudget: 100 } })
        .where(eq(schema.connections.id, connectionId));
      expect(await configurePresence(tx, { connectionId, enabled: true })).toMatchObject({
        mode: 'circle',
        enabled: true,
      });
      const [configured] = await tx.select().from(schema.connections);
      const ctx = {
        connectionId,
        ingestRunId: await seedIngestRun(tx, connectionId),
        credentials: {},
        now: () => at,
        config: CircleConfig.parse(configured?.config),
      };
      expect((await tx.select().from(schema.presenceSources))[0]?.nextPollAt).toBeNull();
      const signal = memberPresence(ctx, { community_id: 123, user_id: 30, last_seen_at: at });
      if (!signal) throw new Error('missing signal');
      const input = {
        connectionId,
        ingestRunId: ctx.ingestRunId,
        fragments: [],
        activities: [],
        presence: [signal],
      };
      expect((await ingest(tx, input)).presence).toMatchObject({ changed: 0, unknown: 1 });
      await ingest(tx, {
        ...input,
        fragments: [
          {
            source: 'circle',
            connectionId,
            ingestRunId: ctx.ingestRunId,
            externalId: signal.externalId,
            field: 'name',
            value: 'Fixture',
            observedAt: at,
            verified: false,
          },
        ],
      });
      expect((await ingest(tx, input)).presence).toMatchObject({ changed: 0, unknown: 0 });
      expect(await tx.select().from(schema.presenceDays)).toHaveLength(1);
      expect(await tx.select().from(schema.activityEvents)).toHaveLength(0);
      expect((await listPresence(tx, { from: '2026-09-01', to: '2026-09-01' })).days).toMatchObject(
        [{ contributions: 0, bases: ['last_seen'] }],
      );
      await configurePresence(tx, { connectionId, enabled: false });
      expect((await tx.select().from(schema.connections))[0]?.config.presenceEnabled).toBe(false);
      expect((await ingest(tx, input)).presence?.changed).toBe(0);
      const [identity] = await tx.select().from(schema.identities);
      if (!identity) throw new Error('missing identity');
      return { connectionId, memberId: identity.memberId, input };
    });
    await redactMember(t.db, ws, { memberId: data.memberId, reason: 'Circle presence fixture' });
    await t.db.tenant(ws, async (tx) => {
      await configurePresence(tx, { connectionId: data.connectionId, enabled: true });
      expect((await ingest(tx, data.input)).presence).toMatchObject({ changed: 0, erased: 1 });
      expect((await listPresence(tx, { from: '2026-09-01', to: '2026-09-01' })).days).toEqual([]);
    });
    const other = await seedWorkspace(t.system);
    await expect(
      t.db.tenant(other, (tx) =>
        configurePresence(tx, { connectionId: data.connectionId, enabled: true }),
      ),
    ).rejects.toThrow('Connection not found');
  });

  it('promotes a legacy Circle push source without moving its host or scheduling a new poller', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'circle');
      await tx
        .insert(schema.presenceSources)
        .values({ connectionId, mode: 'push', enabled: true, host: 'example.circle.so' });
      expect(await configurePresence(tx, { connectionId, enabled: true })).toMatchObject({
        mode: 'circle',
        host: 'example.circle.so',
      });
      await expect(
        configurePresence(tx, { connectionId, enabled: true, host: 'other.circle.so' }),
      ).rejects.toThrow(/fixed/);
    });
  });

  it('refreshes event metadata and repairs legacy null event threads on replay without duplicating history', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'circle');
      const ctx = {
        connectionId,
        ingestRunId: await seedIngestRun(tx, connectionId),
        credentials: {},
        now: () => at,
        config: CircleConfig.parse({ communityId: '123', monthlyRequestBudget: 100 }),
      };
      const raw = {
        id: 5,
        space: { id: 4, community_id: 123 },
        name: 'Fixture event',
        user_id: 30,
        created_at: at,
        starts_at: at,
        location_type: 'virtual',
        url: 'https://example.circle.so/c/events/fixture',
      };
      const e = communityEvent(ctx, raw);
      const created = content(ctx, raw, 'events');
      const registered = rsvp(
        ctx,
        { id: 9, event_id: 5, rsvp_status: 'yes', rsvp_date: at },
        '30',
        '5',
      );
      if (!e || !created || !registered) throw new Error('invalid fixture');
      const input = {
        connectionId,
        ingestRunId: ctx.ingestRunId,
        fragments: [],
        activities: [...created.activities, ...registered.activities],
        events: [e],
      };
      expect((await ingest(tx, input)).activityEvents).toBe(2);
      await tx.update(schema.activityEvents).set({ threadRef: null });
      await tx.update(schema.communityEvents).set({ status: 'cancelled' });
      const changed = communityEvent(ctx, {
        ...raw,
        user_id: null,
        name: 'Moved fixture',
        starts_at: '2026-09-02T10:00:00Z',
      });
      if (!changed) throw new Error('invalid changed fixture');
      expect((await ingest(tx, { ...input, events: [changed] })).activityEvents).toBe(0);
      expect((await tx.select().from(schema.activityEvents)).map((a) => a.threadRef)).toEqual([
        'circle:event:5',
        'circle:event:5',
      ]);
      expect(await tx.select().from(schema.communityEvents)).toMatchObject([
        { title: 'Moved fixture', status: 'cancelled', startsAt: new Date('2026-09-02T10:00:00Z') },
      ]);
    });
  });
  it('counts only explicit yes RSVPs in real event reports without rewriting source activity types', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'circle');
      const ctx = {
        connectionId,
        ingestRunId: await seedIngestRun(tx, connectionId),
        credentials: {},
        now: () => at,
        config: CircleConfig.parse({ communityId: '123', monthlyRequestBudget: 100 }),
      };
      const event = communityEvent(ctx, {
        id: 5,
        space: { community_id: 123 },
        name: 'Report fixture',
        starts_at: at,
        location_type: 'virtual',
      });
      if (!event) throw new Error('missing fixture event');
      const activities = ['yes', 'no', 'maybe'].flatMap(
        (status, i) =>
          rsvp(
            ctx,
            { id: i + 1, event_id: 5, rsvp_status: status, rsvp_date: at },
            String(i + 30),
            '5',
          )?.activities ?? [],
      );
      expect(activities).toHaveLength(3);
      await ingest(tx, {
        connectionId,
        ingestRunId: ctx.ingestRunId,
        fragments: [],
        activities,
        events: [event],
      });
      const identities = await tx.select().from(schema.identities);
      for (const identity of identities) {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('missing member');
        await tx
          .update(schema.identities)
          .set({ memberId: member.id })
          .where(eq(schema.identities.id, identity.id));
      }
      const identity = identities[0];
      if (!identity) throw new Error('missing identity');
      await tx.insert(schema.activityEvents).values({
        connectionId,
        identityId: identity.id,
        externalId: 'legacy-unknown-rsvp',
        type: 'event_rsvp',
        threadRef: 'circle:event:5',
        occurredAt: new Date(at),
        payload: { eventId: '5' },
      });
    });
    const flags = await runQuery(t.db, ws, {
      sql: 'select type, is_event_registration, count(*)::int as n from analytics.activity group by type, is_event_registration order by is_event_registration',
    });
    expect(flags.rows).toEqual([
      { type: 'event_rsvp', is_event_registration: false, n: 3 },
      { type: 'event_rsvp', is_event_registration: true, n: 1 },
    ]);
    const recipe = (name: string) =>
      readFileSync(
        new URL(
          `../../../deploy/claude-plugin/skills/community-metrics/sql/${name}.sql`,
          import.meta.url,
        ),
        'utf8',
      );
    const eventReport = await runQuery(t.db, ws, {
      sql: recipe('event-scorecard'),
      params: { 1: '2026-08-31', 2: '2026-09-07' },
    });
    expect(eventReport.rows).toEqual([
      {
        week: '2026-08-31',
        venue: 'online',
        events: 1,
        registrations: 1,
        attendees: 0,
        attendance_rate: 0,
      },
    ]);
    const weekly = await runQuery(t.db, ws, {
      sql: recipe('weekly-scorecard'),
      params: { 1: '2026-08-31', 2: 'No cohort' },
    });
    expect(
      weekly.rows.find((row) => row.line === 'events' && row.venue === 'online'),
    ).toMatchObject({ total: 1, registrations: 1, attendees: 0 });
    // A delayed workflow confirmation counts against the event's week.
    // The earlier zero-attendance control also checks RSVP alone isn't attendance.
    await t.db.tenant(ws, async (tx) => {
      const [connection] = await tx.select().from(schema.connections);
      if (!connection) throw new Error('missing Circle connection');
      await ingest(tx, {
        connectionId: connection.id,
        ingestRunId: await seedIngestRun(tx, connection.id),
        fragments: [],
        activities: [],
        attendance: [
          {
            externalId: '123:user:30',
            eventId: '5',
            spaceId: '20',
            observedAt: '2026-09-10T12:00:00Z',
            occurredAt: null,
            basis: 'circle_attended_live_event_workflow',
          },
        ],
      });
    });
    for (const [name, end] of [
      ['event-scorecard', '2026-09-07'],
      ['weekly-scorecard', 'No cohort'],
    ] as const) {
      const report = await runQuery(t.db, ws, {
        sql: recipe(name),
        params: { 1: '2026-08-31', 2: end },
      });
      const online = report.rows.find((row) => row.venue === 'online');
      expect(online).toMatchObject({ registrations: 1, attendees: 1 });
      expect(Number(online?.attendance_rate)).toBe(1);
    }
    const other = await seedWorkspace(t.system);
    expect(
      (
        await runQuery(t.db, other, {
          sql: recipe('event-scorecard'),
          params: { 1: '2026-08-31', 2: '2026-09-07' },
        })
      ).rows,
    ).toEqual([]);
  });
  it('counts each member by their latest RSVP to the event, so yes then no is no registration', async () => {
    const ws = await seedWorkspace(t.system);
    const earlier = '2026-08-20T10:00:00.000Z',
      later = '2026-08-21T10:00:00.000Z';
    // [member's user id, Circle RSVP id, answers in order]
    const answers: Array<[string, number, Array<[string, string]>]> = [
      [
        '30',
        1,
        [
          ['yes', earlier],
          ['no', later],
        ],
      ],
    ];
    const seed = async (rows: typeof answers) =>
      t.db.tenant(ws, async (tx) => {
        const [existing] = await tx.select().from(schema.connections);
        const connectionId = existing?.id ?? (await seedConnection(tx, 'circle'));
        const ctx = {
          connectionId,
          ingestRunId: await seedIngestRun(tx, connectionId),
          credentials: {},
          now: () => at,
          config: CircleConfig.parse({ communityId: '123', monthlyRequestBudget: 100 }),
        };
        const event = communityEvent(ctx, {
          id: 5,
          space: { community_id: 123 },
          name: 'Report fixture',
          starts_at: at,
          location_type: 'virtual',
        });
        if (!event) throw new Error('missing fixture event');
        await ingest(tx, {
          connectionId,
          ingestRunId: ctx.ingestRunId,
          fragments: [],
          activities: rows.flatMap(([user, id, changes]) =>
            changes.flatMap(
              ([status, date]) =>
                rsvp(ctx, { id, event_id: 5, rsvp_status: status, rsvp_date: date }, user, '5')
                  ?.activities ?? [],
            ),
          ),
          events: [event],
        });
        for (const identity of await tx.select().from(schema.identities)) {
          if (identity.memberId) continue;
          const [member] = await tx.insert(schema.members).values({}).returning();
          if (!member) throw new Error('missing member');
          await tx
            .update(schema.identities)
            .set({ memberId: member.id })
            .where(eq(schema.identities.id, identity.id));
        }
      });
    const recipe = (name: string) =>
      readFileSync(
        new URL(
          `../../../deploy/claude-plugin/skills/community-metrics/sql/${name}.sql`,
          import.meta.url,
        ),
        'utf8',
      );
    const counts = async () => ({
      scorecard: (
        await runQuery(t.db, ws, {
          sql: recipe('event-scorecard'),
          params: { 1: '2026-08-31', 2: '2026-09-07' },
        })
      ).rows[0]?.registrations,
      weekly: (
        await runQuery(t.db, ws, {
          sql: recipe('weekly-scorecard'),
          params: { 1: '2026-08-31', 2: 'No cohort' },
        })
      ).rows.find((row) => row.line === 'events')?.registrations,
    });
    await seed(answers);
    expect(await counts()).toEqual({ scorecard: 0, weekly: 0 });
    // The flag still describes the row; only the recipes read the latest.
    const flags = await runQuery(t.db, ws, {
      sql: 'select count(*)::int as n from analytics.activity where is_event_registration',
    });
    expect(flags.rows).toEqual([{ n: 1 }]);

    // Changing back counts once, and somebody else's answers are their own.
    await seed([
      ['30', 1, [['yes', '2026-08-22T10:00:00.000Z']]],
      [
        '31',
        2,
        [
          ['no', earlier],
          ['yes', later],
        ],
      ],
      [
        '32',
        3,
        [
          ['yes', earlier],
          ['maybe', later],
        ],
      ],
    ]);
    expect(await counts()).toEqual({ scorecard: 2, weekly: 2 });
  });
  describe('when a Circle RSVP stops being a yes', () => {
    const before = '2026-08-20T10:00:00.000Z';
    const statusless = (externalId: string, user: string) => ({
      source: 'circle' as const,
      externalId,
      identityExternalId: `123:user:${user}`,
      type: 'event_rsvp',
      occurredAt: before,
      payload: { eventId: '5' },
    });
    const fixture = async (startsAt = at) => {
      const ws = await seedWorkspace(t.system);
      const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx, 'circle'));
      const config = CircleConfig.parse({ communityId: '123', monthlyRequestBudget: 100 });
      const read = async (input: {
        attendees?: Record<string, unknown>[];
        answers?: Array<[string, number, string, string]>;
        extra?: ReturnType<typeof statusless>[];
        rosters?: Array<{
          threadRef: string;
          readAt: string;
          listed: Array<{ externalId: string; status: string | null }>;
        }>;
      }) =>
        t.db.tenant(ws, async (tx) => {
          const ctx = {
            connectionId,
            ingestRunId: await seedIngestRun(tx, connectionId),
            credentials: {},
            now: () => at,
            config,
          };
          const event = communityEvent(ctx, {
            id: 5,
            space: { community_id: 123 },
            name: 'Report fixture',
            starts_at: startsAt,
            location_type: 'virtual',
          });
          if (!event) throw new Error('missing fixture event');
          const page =
            input.attendees &&
            (await createCircleConnector({
              fetch: async () =>
                Response.json({
                  page: 1,
                  per_page: 100,
                  has_next_page: false,
                  records: input.attendees,
                }),
            }).backfill(
              {
                ...ctx,
                credentials: { token: 'fixture-token' },
                pieceStore: { [STATE_KEY]: { communityId: '123', memberUsers: { '3': '31' } } },
              },
              CircleCursor.parse({
                scope: scope(config),
                phase: 'attendees',
                page: 1,
                eventIds: ['5'],
              }),
            ));
          const rosters = page?.eventRosters ?? input.rosters;
          await ingest(tx, {
            connectionId,
            ingestRunId: ctx.ingestRunId,
            fragments: page?.fragments ?? [],
            activities: [
              ...(page?.activities ?? []),
              ...(input.answers ?? []).flatMap(
                ([user, id, status, date]) =>
                  rsvp(ctx, { id, event_id: 5, rsvp_status: status, rsvp_date: date }, user, '5')
                    ?.activities ?? [],
              ),
              ...(input.extra ?? []).map((activity) => ({ ...activity, connectionId })),
            ],
            events: [event],
            ...(rosters ? { eventRosters: rosters } : {}),
          });
          for (const identity of await tx.select().from(schema.identities)) {
            if (identity.memberId) continue;
            const [member] = await tx.insert(schema.members).values({}).returning();
            if (!member) throw new Error('missing member');
            await tx
              .update(schema.identities)
              .set({ memberId: member.id })
              .where(eq(schema.identities.id, identity.id));
          }
        });
      const recipe = (name: string) =>
        readFileSync(
          new URL(
            `../../../deploy/claude-plugin/skills/community-metrics/sql/${name}.sql`,
            import.meta.url,
          ),
          'utf8',
        );
      const counts = async () => ({
        scorecard: (
          await runQuery(t.db, ws, {
            sql: recipe('event-scorecard'),
            params: { 1: '2026-08-31', 2: '2026-09-07' },
          })
        ).rows[0]?.registrations,
        weekly: (
          await runQuery(t.db, ws, {
            sql: recipe('weekly-scorecard'),
            params: { 1: '2026-08-31', 2: 'No cohort' },
          })
        ).rows.find((row) => row.line === 'events')?.registrations,
      });
      const roster = (...listed: string[]) => ({
        threadRef: 'circle:event:5',
        readAt: before,
        listed: listed.map((user) => ({ externalId: `123:user:${user}`, status: 'yes' })),
      });
      return { ws, connectionId, read, counts, roster };
    };
    const both = (n: number) => ({ scorecard: n, weekly: n });

    it('lets a later no win a tied time, because Circle may keep rsvp_date on a change', async () => {
      const f = await fixture();
      await f.read({ answers: [['30', 1, 'yes', before]] });
      expect(await f.counts()).toEqual(both(1));
      await f.read({ answers: [['30', 1, 'no', before]] });
      expect(await f.counts()).toEqual(both(0));
    });

    it.each([false, true])(
      'keeps the latest same-page status in completed rosters and both scorecards (reversed %s)',
      async (reverse) => {
        const f = await fixture();
        const attendee = { event_id: 5, community_member_id: 3, contact_type: 'CommunityMember' };
        const rows = [
          { ...attendee, id: 3, rsvp_status: 'yes', rsvp_date: before },
          { ...attendee, id: 4, rsvp_status: 'no', rsvp_date: at },
        ];
        const attendees = reverse ? rows.reverse() : rows;
        await f.read({ attendees });
        await f.read({ attendees });
        expect(await f.counts()).toEqual(both(0));
        expect(
          await t.db.tenant(f.ws, (tx) => tx.select().from(schema.activityEvents)),
        ).toHaveLength(2);
        expect(
          await t.db.tenant(f.ws, (tx) => tx.select().from(schema.eventRsvpObservations)),
        ).toEqual([]);
      },
    );
    it('still lets a later yes win a tied time, and a yes outrank a statusless legacy row', async () => {
      const f = await fixture();
      await f.read({ answers: [['30', 1, 'no', before]] });
      await f.read({ answers: [['30', 2, 'yes', before]] });
      expect(await f.counts()).toEqual(both(1));
      // In one page there is no observation order, so the source's own time decides.
      await f.read({
        answers: [
          ['31', 3, 'yes', at],
          ['31', 3, 'no', before],
        ],
      });
      expect(await f.counts()).toEqual(both(2));

      // A legacy row says nothing about the answer, whichever order they arrive in.
      const legacy = await fixture();
      await legacy.read({ extra: [statusless('legacy-before', '40')] });
      await legacy.read({ answers: [['40', 4, 'yes', before]] });
      await legacy.read({ answers: [['41', 5, 'yes', before]] });
      await legacy.read({ extra: [statusless('legacy-after', '41')] });
      expect(await legacy.counts()).toEqual(both(2));
    });

    it('records a withdrawal when a complete roster no longer lists a yes, append-only', async () => {
      const f = await fixture();
      await f.read({
        answers: [
          ['30', 1, 'yes', before],
          ['31', 2, 'yes', before],
        ],
      });
      const activity = () => t.db.tenant(f.ws, (tx) => tx.select().from(schema.activityEvents));
      const rows = await activity();
      await f.read({ rosters: [f.roster('31')] });
      expect(await f.counts()).toEqual(both(1));
      // The history stands: nothing rewritten, no invented activity or event time.
      expect(await activity()).toEqual(rows);
      const observed = () =>
        t.db.tenant(f.ws, (tx) => tx.select().from(schema.eventRsvpObservations));
      const first = await observed();
      expect(first).toMatchObject([
        { threadRef: 'circle:event:5', rsvpStatus: 'withdrawn', basis: 'circle_roster_absent' },
      ]);
      // Reading the same roster again says nothing new.
      await f.read({ rosters: [f.roster('31')] });
      expect(await observed()).toEqual(first);
    });

    it('counts a withdrawn member again once a roster lists them, even with the same RSVP key', async () => {
      const f = await fixture();
      await f.read({ answers: [['30', 1, 'yes', before]] });
      await f.read({ rosters: [f.roster()] });
      expect(await f.counts()).toEqual(both(0));
      // Same id and date: ingestion drops it as a replay, so only the roster can say.
      await f.read({ answers: [['30', 1, 'yes', before]], rosters: [f.roster('30')] });
      expect(await f.counts()).toEqual(both(1));
      await f.read({ answers: [['30', 1, 'yes', before]], rosters: [f.roster('30')] });
      const rows = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.eventRsvpObservations));
      expect(rows.map((row) => row.rsvpStatus).sort()).toEqual(['withdrawn', 'yes']);
    });

    it('leaves a yes counted after a partial or failed read, which reports no roster', async () => {
      const f = await fixture();
      await f.read({ answers: [['30', 1, 'yes', before]] });
      await f.read({});
      expect(await f.counts()).toEqual(both(1));
    });

    it('withdraws only before the precise event start within the same millisecond', async () => {
      const f = await fixture('2026-09-01T11:00:00.621756+01:00');
      await f.read({ answers: [['30', 1, 'yes', before]] });
      const read = (readAt: string) => f.read({ rosters: [{ ...f.roster(), readAt }] });
      await read('2026-09-01T10:00:00.621756Z');
      expect(await f.counts()).toEqual(both(1));
      await read('2026-09-01T10:00:00.6217559Z');
      expect(await f.counts()).toEqual(both(0));
    });

    it('leaves registrations alone when the roster was read after the event started', async () => {
      const f = await fixture();
      await f.read({ answers: [['30', 1, 'yes', before]] });
      await f.read({ rosters: [{ ...f.roster(), readAt: at }] });
      expect(await f.counts()).toEqual(both(1));
      await f.read({ rosters: [{ ...f.roster(), readAt: '2026-09-02T10:00:00.000Z' }] });
      expect(await f.counts()).toEqual(both(1));
    });

    it('leaves a roster alone for an event it does not know, or a listed no-answer row', async () => {
      const f = await fixture();
      await f.read({ answers: [['30', 1, 'yes', before]] });
      await f.read({ rosters: [{ ...f.roster(), threadRef: 'circle:event:999' }] });
      await f.read({
        rosters: [
          {
            threadRef: 'circle:event:5',
            readAt: before,
            listed: [{ externalId: '123:user:30', status: null }],
          },
        ],
      });
      expect(await f.counts()).toEqual(both(1));
    });

    it('keeps team out of the registered count, and counts a merged member while one account is on the roster', async () => {
      const f = await fixture();
      await f.read({
        answers: [
          ['30', 1, 'yes', before],
          ['31', 2, 'yes', before],
          ['32', 3, 'yes', before],
        ],
      });
      await t.db.tenant(f.ws, async (tx) => {
        const accounts = await tx.select().from(schema.identities);
        const by = (id: string) => accounts.find((a) => a.externalId === `123:user:${id}`);
        const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
        const staff = by('30')?.memberId;
        if (!tag || !staff) throw new Error('missing fixture');
        await tx.insert(schema.memberTags).values({ memberId: staff, tagId: tag.id });
        const merged = by('31')?.memberId;
        const twin = by('32');
        if (!merged || !twin) throw new Error('missing fixture');
        await tx
          .update(schema.identities)
          .set({ memberId: merged })
          .where(eq(schema.identities.id, twin.id));
      });
      expect(await f.counts()).toEqual(both(1));
      await f.read({ rosters: [f.roster('30', '32')] });
      expect(await f.counts()).toEqual(both(1));
      await f.read({ rosters: [f.roster('30')] });
      expect(await f.counts()).toEqual(both(0));
    });

    it('erases the observation with the member, and forbids rewriting one', async () => {
      const f = await fixture();
      await f.read({ answers: [['30', 1, 'yes', before]] });
      await f.read({ rosters: [f.roster()] });
      await expect(
        t.db.tenant(f.ws, (tx) =>
          tx.update(schema.eventRsvpObservations).set({ rsvpStatus: 'yes' }),
        ),
      ).rejects.toThrow();
      await expect(
        t.db.tenant(f.ws, (tx) => tx.delete(schema.eventRsvpObservations)),
      ).rejects.toThrow();
      const other = await seedWorkspace(t.system);
      expect(
        await t.db.tenant(other, (tx) => tx.select().from(schema.eventRsvpObservations)),
      ).toEqual([]);
      const [identity] = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.identities));
      if (!identity?.memberId) throw new Error('missing fixture');
      await redactMember(t.db, f.ws, { memberId: identity.memberId, reason: 'Synthetic erasure' });
      expect(
        await t.db.tenant(f.ws, (tx) => tx.select().from(schema.eventRsvpObservations)),
      ).toMatchObject([{ threadRef: null, rsvpStatus: null, basis: null, observedAt: null }]);
      expect(await f.counts()).toEqual(both(0));
    });
  });
});
