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
import { createConnection, updateConnection } from '../src/connections.js';

const scorecard = readFileSync(
  new URL(
    '../../../deploy/claude-plugin/skills/community-metrics/sql/event-scorecard.sql',
    import.meta.url,
  ),
  'utf8',
);
describe.skipIf(databaseUrl() === null)('Zoom recurrence preserves the series contract', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `zoom:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it('adds only occurrence rows on opt-in and keeps event-scorecard counts and imported IDs stable', async () => {
    const ws = await seedWorkspace(t.system);
    const person = {
      id: 'z1',
      registrant_id: 'r1',
      name: 'Ada',
      join_time: '2026-09-10T17:01:00Z',
    };
    const runtime = fakeRuntime((path) => {
      if (path === '/users/me/webinars')
        return {
          status: 200,
          body: {
            webinars: [
              {
                id: 85746065432,
                type: 9,
                topic: 'Recurring call',
                start_time: '2026-09-10T17:00:00Z',
                timezone: 'UTC',
              },
            ],
          },
        };
      if (path.endsWith('/registrants'))
        return {
          status: 200,
          body: {
            registrants: [
              {
                id: 'r1',
                email: 'ada@example.com',
                first_name: 'Ada',
                create_time: '2026-09-01T00:00:00Z',
              },
            ],
          },
        };
      if (path.endsWith('/instances'))
        return {
          status: 200,
          body: {
            webinars: [
              { uuid: 'earlier==', start_time: '2026-09-03T17:00:00Z' },
              { uuid: 'middle==', start_time: '2026-09-05T17:00:00Z' },
              { uuid: 'latest==', start_time: '2026-09-10T17:00:00Z' },
            ],
          },
        };
      if (path.includes('/earlier%3D%3D/') || path.includes('/middle%3D%3D/'))
        return {
          status: 200,
          body: {
            participants: [
              { ...person, join_time: '2026-09-03T17:01:00Z' },
              { id: 'z2', registrant_id: 'r2', name: 'Bob', join_time: '2026-09-03T17:02:00Z' },
            ],
          },
        };
      return { status: 200, body: { participants: [person, person] } };
    });
    const connector = createPieceConnector(pieceMapping('zoom'), runtime) as unknown as Connector;
    const credentials = { access_token: 'fixture' };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'piece:zoom', config: {}, credentials }, connector),
    );
    const snapshot = () =>
      t.db.tenant(ws, async (tx) => ({
        events: await tx.select().from(schema.communityEvents),
        activities: await tx.select().from(schema.activityEvents),
        identities: await tx.select().from(schema.identities),
      }));
    const score = () =>
      runQuery(t.db, ws, { sql: scorecard, params: { 1: '2026-09-01', 2: '2026-10-01' } });
    await runBackfill(t.db, ws, connection.id, connector, credentials);
    const before = await snapshot(),
      beforeScore = await score();
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: connection.id,
        config: { webinar_attendance: 'all-occurrences' },
        connectorFor: () => connector,
      }),
    );
    await runBackfill(t.db, ws, connection.id, connector, credentials);
    const after = await snapshot();
    expect(after.events.map((e) => e.id)).toEqual(before.events.map((e) => e.id));
    expect(after.identities.map((i) => i.id)).toEqual(
      expect.arrayContaining(before.identities.map((i) => i.id)),
    );
    expect(after.identities).toHaveLength(before.identities.length + 1);
    expect(
      after.activities
        .filter((a) => a.type !== 'session_attended')
        .map((a) => a.id)
        .sort(),
    ).toEqual(expect.arrayContaining(before.activities.map((a) => a.id).sort()));
    for (const activity of before.activities)
      expect(after.activities.find((a) => a.id === activity.id)).toEqual(activity);
    expect(after.activities.filter((a) => a.type === 'session_attended')).toHaveLength(5);
    const olderOnly = after.identities.find((i) => i.externalId === 'registrant:r2');
    expect(olderOnly).toBeDefined();
    expect(
      after.activities.filter((a) => a.identityId === olderOnly?.id && a.type === 'event_attended'),
    ).toHaveLength(1);
    expect(
      after.activities.filter(
        (a) => a.identityId === olderOnly?.id && a.type === 'session_attended',
      ),
    ).toHaveLength(2);
    expect(beforeScore.rows[0]).toMatchObject({ events: 1, registrations: 1, attendees: 1 });
    expect((await score()).rows[0]).toMatchObject({ events: 1, registrations: 1, attendees: 2 });
    for (const selection of ['all-occurrences', 'latest']) {
      await t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: connection.id,
          config: { webinar_attendance: selection },
          connectorFor: () => connector,
        }),
      );
      await runBackfill(t.db, ws, connection.id, connector, credentials);
      expect((await snapshot()).activities.map((a) => a.id).sort()).toEqual(
        after.activities.map((a) => a.id).sort(),
      );
    }
  });
});
