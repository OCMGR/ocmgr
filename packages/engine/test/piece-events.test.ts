/**
 * Zoom and Calendly community events reach `analytics.events`
 * through the piece mappings, and the event-scorecard recipe counts them beside
 * Luma's — the same `community_events` table, the same thread join.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeRuntime } from '../../pieces/host/test/breadth-fakes.js';
import { runQuery } from '../src/analytics.js';
import { runBackfill } from '../src/backfill.js';
import { createConnection } from '../src/connections.js';

const scorecard = readFileSync(
  new URL(
    '../../../deploy/claude-plugin/skills/community-metrics/sql/event-scorecard.sql',
    import.meta.url,
  ),
  'utf8',
);

const zoom = fakeRuntime((url) => {
  if (url === '/users/me/webinars')
    return {
      status: 200,
      body: {
        next_page_token: '',
        webinars: [
          {
            id: 85746065432,
            topic: 'Community call',
            start_time: '2026-09-10T17:00:00Z',
            timezone: 'UTC',
          },
        ],
      },
    };
  if (url === '/webinars/85746065432/registrants')
    return {
      status: 200,
      body: {
        next_page_token: '',
        registrants: [
          {
            id: 'r1',
            email: 'ada@example.com',
            first_name: 'Ada',
            create_time: '2026-09-01T00:00:00Z',
          },
          {
            id: 'r2',
            email: 'bob@example.com',
            first_name: 'Bob',
            create_time: '2026-09-02T00:00:00Z',
          },
        ],
      },
    };
  if (url === '/past_webinars/85746065432/participants')
    return {
      status: 200,
      body: {
        next_page_token: '',
        participants: [
          { id: 'z1', registrant_id: 'r1', name: 'Ada', join_time: '2026-09-10T17:01:00Z' },
        ],
      },
    };
  return undefined;
});

const calendly = fakeRuntime((url) => {
  if (url === '/scheduled_events')
    return {
      status: 200,
      body: {
        collection: [
          {
            uri: 'https://api.calendly.com/scheduled_events/EV-1',
            name: 'Office hours',
            status: 'active',
            start_time: '2026-09-08T15:00:00Z',
            end_time: '2026-09-08T15:30:00Z',
            location: { type: 'google_conference' },
          },
        ],
        pagination: { next_page_token: null },
      },
    };
  if (url === '/scheduled_events/EV-1/invitees')
    return {
      status: 200,
      body: {
        collection: [
          {
            uri: 'https://api.calendly.com/scheduled_events/EV-1/invitees/INV-1',
            email: 'grace@example.com',
            name: 'Grace Hopper',
            status: 'active',
            created_at: '2026-09-01T09:00:00Z',
          },
        ],
        pagination: { next_page_token: null },
      },
    };
  return undefined;
});

describe.skipIf(databaseUrl() === null)('piece community events in the event scorecard', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `events:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    for (const [kind, runtime, config, credentials] of [
      ['piece:zoom', zoom, {}, { access_token: 'token' }],
      [
        'piece:calendly',
        calendly,
        {
          user: 'https://api.calendly.com/users/U-1',
          organization: 'https://api.calendly.com/organizations/O-1',
        },
        { apiKey: 'token' },
      ],
    ] as const) {
      const connector = createPieceConnector(pieceMapping(kind), runtime) as unknown as Connector;
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind, config, credentials }, connector),
      );
      await runBackfill(t.db, ws, connection.id, connector, credentials);
    }
    // A Luma event in the same week, written the way the native connector does.
    await t.db.tenant(ws, async (tx) => {
      const [luma] = await tx
        .insert(schema.connections)
        .values({ kind: 'luma', name: 'Calendar' })
        .returning();
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!luma || !member) throw new Error('seed missing');
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId: luma.id,
          externalId: 'g1',
          sourceKind: 'luma',
          memberId: member.id,
        })
        .returning();
      if (!identity) throw new Error('identity missing');
      await tx.insert(schema.communityEvents).values({
        connectionId: luma.id,
        externalId: 'evt-1',
        threadRef: 'luma:event:evt-1',
        title: 'Meetup',
        startsAt: new Date('2026-09-09T18:00:00Z'),
        venue: 'in_person',
        status: 'scheduled',
      });
      await tx.insert(schema.activityEvents).values({
        connectionId: luma.id,
        identityId: identity.id,
        externalId: 'reg-g1',
        type: 'event_registered',
        threadRef: 'luma:event:evt-1',
        occurredAt: new Date('2026-09-02T00:00:00Z'),
      });
    });
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it('exposes Zoom and Calendly events through analytics.events beside Luma', async () => {
    // A piece connection's kind is `generic` with the piece in its config, so
    // that is the `source` column; the event and its thread are what join.
    const r = await runQuery(t.db, ws, {
      sql: 'select source, title, venue, platform, status from analytics.events order by title',
      params: {},
    });
    expect(r.rows).toEqual([
      {
        source: 'generic',
        title: 'Community call',
        venue: 'online',
        platform: 'zoom',
        status: 'scheduled',
      },
      { source: 'luma', title: 'Meetup', venue: 'in_person', platform: null, status: 'scheduled' },
      {
        source: 'generic',
        title: 'Office hours',
        venue: 'online',
        platform: 'google_conference',
        status: 'scheduled',
      },
    ]);
    const joined = await runQuery(t.db, ws, {
      sql: `select e.title, a.type, count(*)::int as n from analytics.events e
        join analytics.activity a on a.thread_id = e.thread_id
        group by e.title, a.type order by e.title, a.type`,
      params: {},
    });
    expect(joined.rows).toEqual([
      { title: 'Community call', type: 'event_attended', n: 1 },
      { title: 'Community call', type: 'event_registered', n: 2 },
      { title: 'Meetup', type: 'event_registered', n: 1 },
      { title: 'Office hours', type: 'event_registered', n: 1 },
    ]);
  });

  // `source` is `generic` for every piece; `connector` tells
  // Zoom's events from Calendly's, on events and on connections alike.
  it('tells pieces apart by connector, where source says generic', async () => {
    const events = await runQuery(t.db, ws, {
      sql: 'select connector, count(*)::int as n from analytics.events group by connector order by connector',
      params: {},
    });
    expect(events.rows).toEqual([
      { connector: 'luma', n: 1 },
      { connector: 'piece:calendly', n: 1 },
      { connector: 'piece:zoom', n: 1 },
    ]);
    const connections = await runQuery(t.db, ws, {
      sql: `select c.source, c.connector from analytics.connections c
        where c.connection_id in (select connection_id from analytics.events) order by c.connector`,
      params: {},
    });
    expect(connections.rows).toEqual([
      { source: 'luma', connector: 'luma' },
      { source: 'generic', connector: 'piece:calendly' },
      { source: 'generic', connector: 'piece:zoom' },
    ]);
  });

  it('counts their registrations and attendance in the event scorecard', async () => {
    const r = await runQuery(t.db, ws, {
      sql: scorecard,
      params: { 1: '2026-09-07', 2: '2026-09-14' },
    });
    expect(r.rows).toEqual([
      {
        week: '2026-09-07',
        venue: 'in_person',
        events: 1,
        registrations: 1,
        attendees: 0,
        attendance_rate: 0,
      },
      {
        week: '2026-09-07',
        venue: 'online',
        events: 2,
        registrations: 3,
        attendees: 1,
        attendance_rate: 0.3333,
      },
    ]);
  });
});
