import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listActivity } from '../src/query.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

interface Plan {
  'Relation Name'?: string;
  'CTE Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  Plans?: Plan[];
}

function nodes(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

describe.skipIf(databaseUrl() === null)('activity page tag display', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('reads long-thread assignments once while retaining event and connection boundaries', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const actor = await seedIdentity(tx, connection);
      const otherConnection = await seedConnection(tx);
      const otherActor = await seedIdentity(tx, otherConnection);
      await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,thread_ref)
        select ${connection}::uuid,${actor.id}::uuid,n::text,'comment',now()-n*interval '1 second','long-thread'
        from generate_series(1,10000)n`);
      const events = await tx
        .insert(schema.activityEvents)
        .values([
          {
            connectionId: connection,
            identityId: actor.id,
            externalId: 'standalone',
            type: 'comment',
            occurredAt: new Date(),
          },
          {
            connectionId: otherConnection,
            identityId: otherActor.id,
            externalId: 'other-connection',
            type: 'comment',
            occurredAt: new Date(),
            threadRef: 'long-thread',
          },
        ])
        .returning();
      const [standalone, other] = events;
      if (!standalone || !other) throw new Error('events missing');
      // An external thread reference can equal a standalone event UUID. The
      // subject discriminator must keep their two tag sets separate.
      const [collision] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: connection,
          identityId: actor.id,
          externalId: 'thread-reference-collision',
          type: 'comment',
          occurredAt: new Date(),
          threadRef: standalone.id,
        })
        .returning();
      if (!collision) throw new Error('collision event missing');
      const tags = await tx
        .insert(schema.tags)
        .values([
          { name: 'beta' },
          { name: 'Alpha' },
          { name: 'Other' },
          { name: 'Deleted', deletedAt: new Date() },
          { name: 'Removed' },
        ])
        .returning();
      const [beta, alpha, separate, deleted, removed] = tags;
      if (!beta || !alpha || !separate || !deleted || !removed) throw new Error('tags missing');
      await tx.execute(sql`insert into activity_tags(activity_event_id,tag_id)
        select id,${beta.id}::uuid from activity_events where connection_id=${connection}::uuid
          and thread_ref='long-thread' and external_id like '%00'`);
      await tx.insert(schema.activityTags).values([
        { activityEventId: standalone.id, tagId: alpha.id },
        { activityEventId: standalone.id, tagId: beta.id },
        { activityEventId: standalone.id, tagId: deleted.id },
        { activityEventId: standalone.id, tagId: removed.id, removedAt: new Date() },
        { activityEventId: other.id, tagId: separate.id },
        { activityEventId: collision.id, tagId: separate.id },
      ]);
      return { standalone: standalone.id, other: other.id, collision: collision.id };
    });
    await t.superuser.query('analyze activity_events; analyze activity_tags; analyze tags');
    await t.db.tenant(ws, async (tx) => {
      const calls = vi.spyOn(tx, 'execute');
      const page = await listActivity(tx, { limit: 25, team: false });
      const dialect = new PgDialect();
      const query = calls.mock.calls
        .map(([q]) => (typeof q === 'string' ? sql.raw(q) : q.getSQL()))
        .find((q) => dialect.sqlToQuery(q).sql.includes('cursor_occurred_at'));
      calls.mockRestore();
      if (!query) throw new Error('activity page statement missing');
      if (benchmark) {
        const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain(analyze,buffers,format json) ${query}`,
        );
        const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
        if (!plan) throw new Error('activity plan missing');
        const eventRows = nodes(plan).filter((node) => node['Relation Name'] === 'activity_events');
        // 100 tagged events plus the displayed page, rather than the 10,000-event
        // thread or the 100 assignments being fetched again for every page row.
        expect(
          eventRows.reduce((n, node) => n + node['Actual Rows'] * node['Actual Loops'], 0),
        ).toBeLessThan(1000);
      }
      expect(page.events).toHaveLength(25);
      for (const event of page.events) {
        expect(event.tags).toEqual(
          event.id === seeded.standalone
            ? ['Alpha', 'beta']
            : event.id === seeded.other || event.id === seeded.collision
              ? ['Other']
              : ['beta'],
        );
      }
      const empty = await listActivity(tx, { since: '2999-01-01T00:00:00Z' });
      expect(empty.events).toEqual([]);
    });
  });

  it('does not materialize unrelated tagged subjects for a page of distinct threads', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const actor = await seedIdentity(tx, connection);
      const [tag] = await tx.insert(schema.tags).values({ name: 'Selected' }).returning();
      if (!tag) throw new Error('tag missing');
      await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at,thread_ref)
        select ${connection}::uuid,${actor.id}::uuid,n::text,'comment',now()-n*interval '1 second',n::text
        from generate_series(1,10000)n`);
      await tx.execute(sql`insert into activity_tags(activity_event_id,tag_id)
        select id,${tag.id}::uuid from activity_events where external_id like '%0'`);
    });
    await t.superuser.query('analyze activity_events; analyze activity_tags; analyze tags');
    await t.db.tenant(ws, async (tx) => {
      const calls = vi.spyOn(tx, 'execute');
      const page = await listActivity(tx, { limit: 25, team: false });
      const dialect = new PgDialect();
      const query = calls.mock.calls
        .map(([q]) => (typeof q === 'string' ? sql.raw(q) : q.getSQL()))
        .find((q) => dialect.sqlToQuery(q).sql.includes('cursor_occurred_at'));
      calls.mockRestore();
      if (!query) throw new Error('activity page statement missing');
      if (benchmark) {
        const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain(analyze,buffers,format json) ${query}`,
        );
        const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
        if (!plan) throw new Error('activity plan missing');
        const eventRows = nodes(plan).filter((node) => node['Relation Name'] === 'activity_events');
        expect(
          eventRows.reduce((n, node) => n + node['Actual Rows'] * node['Actual Loops'], 0),
        ).toBeLessThan(250);
      }
      expect(page.events).toHaveLength(25);
      expect(page.events.map((event) => event.tags)).toEqual(
        Array.from({ length: 25 }, (_, index) => ((index + 1) % 10 === 0 ? ['Selected'] : [])),
      );
    });
  });
});
