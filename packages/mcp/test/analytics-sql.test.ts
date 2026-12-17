import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { schema } from '@ocmgr/db';
import {
  AnalyticsDescription,
  configurePresence,
  pushPresence,
  QueryResult,
  refreshAnalytics,
} from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { createMcpServer } from '../src/server.js';

const guide = readFileSync(
  new URL('../../../test/fixtures/site/analytics-sql.md', import.meta.url),
  'utf8',
);
const views = [...guide.matchAll(/^\| `([a-z_]+)` \|/gm)].map(([, name]) => `analytics.${name}`);

describe.skipIf(databaseUrl() === null)('Analytics with SQL guide over read-only MCP', () => {
  let t: TestDatabase;
  let server: ReturnType<typeof createMcpServer>;
  const client = new Client({ name: 'sql-guide', version: '1' });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return result.structuredContent;
  };
  const query = async (sql: string) => QueryResult.parse(await call('run_query', { sql }));

  beforeAll(async () => {
    t = await freshDatabase();
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const author = await seedIdentity(tx, connectionId, { externalId: 'author', activity: 2 });
      const reader = await seedIdentity(tx, connectionId);
      await seedIdentity(tx, connectionId); // A member with no activity at all.
      const staff = await seedIdentity(tx, connectionId, { activity: 1 });
      const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!tag) throw new Error('Missing team tag');
      await tx.insert(schema.memberTags).values({ memberId: staff.memberId, tagId: tag.id });
      await tx.insert(schema.activityEvents).values({
        connectionId,
        identityId: reader.id,
        type: 'joined',
        externalId: 'join',
        occurredAt: new Date(),
      });
      await configurePresence(tx, { connectionId, enabled: true });
      await pushPresence(tx, {
        connectionId,
        records: [
          {
            externalId: 'author',
            day: new Date().toISOString().slice(0, 10),
            basis: 'daily_active',
          },
        ],
      });
      // The same person contributes through a second account and registers for an event.
      const circle = await seedConnection(tx, 'circle');
      const [account] = await tx
        .insert(schema.identities)
        .values({
          connectionId: circle,
          sourceKind: 'circle',
          externalId: 'rsvp',
          memberId: author.memberId,
        })
        .returning();
      if (!account) throw new Error('Missing Circle account');
      await tx.insert(schema.activityEvents).values({
        connectionId: circle,
        identityId: account.id,
        externalId: 'rsvp',
        type: 'event_rsvp',
        threadRef: 'meetup',
        payload: { rsvpStatus: 'yes' },
        occurredAt: new Date(),
      });
      await refreshAnalytics(tx);
    });
    server = createMcpServer(directContext({ db: t.db, workspaceId: ws, writeEnabled: false }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
  });
  afterAll(async () => {
    await client.close();
    await server?.close();
    await t?.close();
  });

  it('lists exactly the documented views and can query every column with the described type', async () => {
    const description = AnalyticsDescription.parse(await call('describe_analytics'));
    expect(description.views.map((v) => v.name).sort()).toEqual([...views].sort());
    for (const view of description.views) {
      const result = await query(`select * from ${view.name} limit 1`);
      expect(result.columns, view.name).toEqual(
        view.columns.map(({ name, type }) => ({ name, type })),
      );
      for (const c of view.columns) expect(c.definition, view.name).not.toBe(c.name);
    }
    const usage = description.views.find((v) => v.name === 'analytics.usage_days');
    expect(usage?.columns.find((c) => c.name === 'count')?.definition).toContain('usage metric');
  });

  it('distinguishes presence, current RSVPs and all activity from contributions', async () => {
    expect((await query('select basis from analytics.presence')).rows).toEqual([
      { basis: 'daily_active' },
    ]);
    expect((await query('select is_registered from analytics.event_rsvps')).rows).toEqual([
      { is_registered: true },
    ]);
    expect(
      (await query('select sum(count)::int as n from analytics.daily_activity where not is_team'))
        .rows,
    ).toEqual([{ n: 4 }]);
    expect(
      (
        await query(
          'select sum(contributions)::int as n from analytics.contribution_days where not is_team',
        )
      ).rows,
    ).toEqual([{ n: 3 }]);
  });

  it('runs the published member count, joins and ordered union', async () => {
    const example = guide.match(/^\{ "name": "run_query".+$/m)?.[0];
    if (!example) throw new Error('Missing run_query example in the SQL guide');
    const request = JSON.parse(example);
    expect(await call(request.name, request.arguments)).toMatchObject({
      rows: [{ people: 3 }],
      truncated: false,
    });
    const examples = [...guide.matchAll(/```sql\n([\s\S]*?)\n```/g)];
    expect(examples).toHaveLength(3);
    const rows = [];
    for (const match of examples) rows.push((await query(match[1] ?? '')).rows);
    expect(rows).toEqual([
      [{ members: 1 }],
      [{ members: 2 }],
      [{ source: 'circle' }, { source: 'github' }],
    ]);
  });
});
