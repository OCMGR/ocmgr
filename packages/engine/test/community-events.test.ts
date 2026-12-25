import { CommunityEvent, type Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runQuery } from '../src/analytics.js';
import { runBackfill } from '../src/backfill.js';
import { redactMember } from '../src/redact.js';

const event = CommunityEvent.parse({
  externalId: 'event-1',
  threadRef: 'fixture:event:1',
  title: 'Community gathering',
  startsAt: '2026-09-01T12:00:00Z',
  endsAt: null,
  timezone: 'UTC',
  venue: 'online',
  platform: 'zoom',
  url: null,
  status: 'scheduled',
});
const fixture: Connector = {
  name: 'fixture-events',
  source: 'generic',
  configSchema: z.record(z.string(), z.unknown()),
  cursorSchema: z.unknown(),
  setup: { inputs: [], humanSteps: [], verify: { description: 'Fixture' } },
  async verify() {
    return { ok: true, message: 'Fixture', details: {} };
  },
  async discover() {
    return [];
  },
  async backfill(ctx) {
    return {
      fragments: [],
      events: [event],
      nextCursor: null,
      stats: {},
      activities: [
        {
          connectionId: ctx.connectionId,
          ingestRunId: ctx.ingestRunId,
          source: 'generic',
          externalId: 'registration-1',
          identityExternalId: 'person-1',
          type: 'event_registered',
          occurredAt: '2026-08-31T12:00:00Z',
          payload: { thread_ref: event.threadRef, title: event.title },
        },
      ],
    };
  },
};
describe.skipIf(databaseUrl() === null)('community event pages', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  it('upserts event state, joins registrations by thread, and survives personal erasure', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
    const first = await runBackfill(t.db, ws, connection, fixture, {});
    expect(first.activityEvents).toBe(1);
    event.title = 'Moved gathering';
    event.startsAt = '2026-09-02T12:00:00.06405700000Z';
    const replay = await runBackfill(t.db, ws, connection, fixture, {});
    expect(replay.activityEvents).toBe(0);
    const rows = await runQuery(t.db, ws, {
      sql: 'select e.title, e.starts_at, count(a.activity_id)::int as registrations from analytics.events e left join analytics.activity a on a.thread_id=e.thread_id group by e.title,e.starts_at',
    });
    expect(rows.rows).toEqual([
      { title: 'Moved gathering', starts_at: '2026-09-02T12:00:00.064Z', registrations: 1 },
    ]);
    const memberId = await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.communityEvents)).toHaveLength(1);
      const [identity] = await tx.select().from(schema.identities);
      if (!identity) throw new Error('missing identity');
      return identity.memberId;
    });
    await redactMember(t.db, ws, { memberId, reason: 'fixture erasure' });
    expect(
      (await runQuery(t.db, ws, { sql: 'select count(*)::int as n from analytics.events' })).rows,
    ).toEqual([{ n: 1 }]);
    expect(
      (await runQuery(t.db, ws, { sql: 'select count(*)::int as n from analytics.activity' })).rows,
    ).toEqual([{ n: 0 }]);
    const other = await seedWorkspace(t.system);
    expect((await runQuery(t.db, other, { sql: 'select * from analytics.events' })).rows).toEqual(
      [],
    );
  });
});
