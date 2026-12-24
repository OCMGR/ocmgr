import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { recordActivityContexts } from '../src/activity-contexts.js';
import { communityNetwork, networkPlanRecovery } from '../src/network.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('network admission and full-graph scores', () => {
  let t: TestDatabase;
  let ws: string;
  interface Plan {
    'Shared Hit Blocks': number;
    'Shared Read Blocks': number;
    'CTE Name'?: string;
    'Actual Loops': number;
    'Rows Removed by Join Filter'?: number;
    Plans?: Plan[];
  }
  async function explainSnapshot(workspace: string, measured: ReturnType<typeof measurePool>) {
    const query = measured.statements.find((s) => s.text.startsWith('with scopes as'));
    if (!query) throw new Error('missing network snapshot');
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role ocmgr_app');
      await client.query("select set_config('app.workspace_id',$1,true)", [workspace]);
      if (measured.statements.some((s) => s.text.includes("set_config('enable_nestloop','off'")))
        await client.query(
          "select set_config('enable_nestloop','off',true), set_config('jit','off',true)",
        );
      const result = await client.query(
        `explain (analyze, buffers, format json) ${query.text}`,
        query.values,
      );
      return result.rows[0]['QUERY PLAN'][0].Plan as Plan;
    } finally {
      await client.query('rollback');
      client.release();
    }
  }
  function nodes(plan: Plan): Plan[] {
    return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
  }
  beforeAll(async () => {
    t = await freshDatabase();
    for (const table of ['identities', 'activity_events', 'activity_contexts']) {
      await t.superuser.query(`alter table ${table} set (autovacuum_enabled = false)`);
      await t.superuser.query(`analyze ${table}`);
    }
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const members = await tx
        .insert(schema.members)
        .values(Array.from({ length: 1001 }, () => ({ status: 'active' as const })))
        .returning({ id: schema.members.id });
      const identities = await tx
        .insert(schema.identities)
        .values(
          members.map((member, index) => ({
            connectionId,
            memberId: member.id,
            sourceKind: 'github' as const,
            externalId: String(index),
          })),
        )
        .returning();
      const activityRows = identities.flatMap((identity, index) => [
        {
          connectionId,
          identityId: identity.id,
          externalId: `root:${index}`,
          type: 'comment',
          payload: { networkVisibility: 'public', index },
          occurredAt: new Date('2026-10-25T00:00:00Z'),
        },
        ...(index < 1000
          ? [
              {
                connectionId,
                identityId: identity.id,
                externalId: `reply:${index}`,
                type: 'comment',
                payload: { networkVisibility: 'public', index },
                occurredAt: new Date(
                  index === 999 ? '2026-10-26T00:00:00Z' : '2026-10-25T00:00:00Z',
                ),
              },
            ]
          : []),
      ]);
      const activities = await tx.insert(schema.activityEvents).values(activityRows).returning();
      await recordActivityContexts(
        tx,
        connectionId,
        activities.map((activity) => ({
          id: activity.id,
          context: {
            version: 1,
            contentKey: activity.externalId,
            ...(activity.externalId.startsWith('reply:')
              ? {
                  response: {
                    kind: 'reply' as const,
                    targetContentKey: `root:${Number(activity.externalId.slice(6)) + 1}`,
                  },
                }
              : {}),
          },
        })),
      );
    });
  });
  afterAll(async () => t?.close());
  it('scores all 1000 admitted members before selecting one displayed bridge', async () => {
    expect(await t.db.tenant(ws, networkPlanRecovery)).toBe(true);
    const start = performance.now();
    const graph = await t.db.tenant(ws, (tx) =>
      communityNetwork(tx, {
        since: '2026-10-01T00:00:00Z',
        until: '2026-10-26T00:00:00Z',
        includeTeam: true,
        rankBy: 'bridges',
        limit: 1,
      }),
    );
    const elapsed = performance.now() - start;
    expect(graph.totalNodes).toBe(1000);
    expect(graph.totalEdges).toBe(999);
    expect(graph.nodes).toHaveLength(1);
    expect(graph.bridges.status).toBe('exact');
    expect(graph.nodes[0]?.betweenness).toBeCloseTo(0.5005005, 6);
    expect(graph.edges).toEqual([]);
    if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1') {
      console.log(`network: 1000 nodes / 999 pairs, one displayed, ${elapsed.toFixed(0)}ms`);
      expect(elapsed).toBeLessThan(5000);
    }
  });
  it('keeps SQL degree rankings when adding one node crosses the exact score limit', async () => {
    const graph = await t.db.tenant(ws, (tx) =>
      communityNetwork(tx, {
        since: '2026-10-01T00:00:00Z',
        until: '2026-10-27T00:00:00Z',
        includeTeam: true,
        rankBy: 'bridges',
        limit: 2,
      }),
    );
    expect(graph.totalNodes).toBe(1001);
    expect(graph.bridges.status).toBe('unavailable');
    expect(graph.nodes).toHaveLength(2);
    expect(graph.nodes.every((node) => node.connections === 2 && node.betweenness === null)).toBe(
      true,
    );
  });
  it('retains ordinary plans after statistics catch up and for an empty tenant', async () => {
    for (const table of ['identities', 'activity_events', 'activity_contexts'])
      await t.superuser.query(`analyze ${table}`);
    expect(await t.db.tenant(ws, networkPlanRecovery)).toBe(false);
    const empty = await seedWorkspace(t.system);
    expect(await t.db.tenant(empty, networkPlanRecovery)).toBe(false);
    const measured = measurePool(t.pool);
    const graph = await createDb(measured.pool).tenant(ws, (tx) =>
      communityNetwork(tx, {
        since: '2026-10-01T00:00:00Z',
        until: '2026-10-26T00:00:00Z',
        includeTeam: true,
        limit: 1,
      }),
    );
    expect(graph.totalNodes).toBe(1000);
    expect(
      measured.statements.some((s) => s.text.includes("set_config('enable_nestloop','off'")),
    ).toBe(false);
    if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1') {
      // A nested loop over the other 999 replies for each row discards
      // nearly a million pairs even though this graph is a simple chain.
      const plan = await explainSnapshot(ws, measured);
      const discarded = nodes(plan).reduce(
        (n, node) => n + (node['Rows Removed by Join Filter'] ?? 0) * node['Actual Loops'],
        0,
      );
      expect(discarded).toBeLessThan(100_000);
    }
  });
  it.runIf(process.env.DATABASE_PERFORMANCE_BENCHMARK === '1')(
    'measures the dense admitted boundary',
    async () => {
      const denseWs = await seedWorkspace(t.system);
      await t.db.tenant(denseWs, async (tx) => {
        const connectionId = await seedConnection(tx);
        const members = await tx
          .insert(schema.members)
          .values(Array.from({ length: 1000 }, () => ({ status: 'active' as const })))
          .returning({ id: schema.members.id });
        const identities = await tx
          .insert(schema.identities)
          .values(
            members.map((m, index) => ({
              connectionId,
              memberId: m.id,
              sourceKind: 'github' as const,
              externalId: String(index),
            })),
          )
          .returning();
        for (let start = 0; start < identities.length; start += 50) {
          const activities = await tx
            .insert(schema.activityEvents)
            .values(
              identities.slice(start, start + 50).flatMap((identity, offset) => {
                const index = start + offset;
                return Array.from({ length: 11 }, (_, step) => ({
                  connectionId,
                  identityId: identity.id,
                  externalId:
                    step === 0 ? `root:${index}` : `reply:${index}:${(index + step) % 1000}`,
                  type: 'comment',
                  payload: { networkVisibility: 'public' },
                  occurredAt: new Date('2026-10-25T00:00:00Z'),
                }));
              }),
            )
            .returning();
          await recordActivityContexts(
            tx,
            connectionId,
            activities.map((activity) => ({
              id: activity.id,
              context: {
                version: 1,
                contentKey: activity.externalId,
                ...(activity.externalId.startsWith('reply:')
                  ? {
                      response: {
                        kind: 'reply' as const,
                        targetContentKey: `root:${activity.externalId.split(':')[2]}`,
                      },
                    }
                  : {}),
              },
            })),
          );
        }
      });
      expect(await t.db.tenant(denseWs, networkPlanRecovery)).toBe(true);
      const measured = measurePool(t.pool);
      const start = performance.now();
      const graph = await createDb(measured.pool).tenant(denseWs, (tx) =>
        communityNetwork(tx, {
          since: '2026-10-01T00:00:00Z',
          until: '2026-10-26T00:00:00Z',
          includeTeam: true,
          rankBy: 'bridges',
          limit: 10,
        }),
      );
      const elapsed = performance.now() - start;
      console.log(`network: 1000 nodes / 10000 pairs, ten displayed, ${elapsed.toFixed(0)}ms`);
      expect(graph.totalNodes).toBe(1000);
      expect(graph.totalEdges).toBe(10000);
      expect(graph.bridges.status).toBe('exact');
      expect(elapsed).toBeLessThan(5000);
      const plan = await explainSnapshot(denseWs, measured);
      const blocks = plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
      console.log(`network dense snapshot: ${blocks} shared blocks`);
      expect(blocks).toBeLessThan(100_000);
    },
  );
  it.runIf(process.env.DATABASE_PERFORMANCE_BENCHMARK === '1')(
    'computes coverage once for a workspace with many connections',
    async () => {
      const workspace = await seedWorkspace(t.system);
      await t.db.tenant(workspace, async (tx) => {
        const connection = await seedConnection(tx);
        await tx.execute(sql`insert into connections(kind,name)
          select 'github','Empty '||n from generate_series(1,99)n`);
        await tx.execute(sql`with person as (
            insert into members(id) values(gen_random_uuid()) returning id
          ), account as (
            insert into identities(connection_id,source_kind,external_id,member_id)
            select ${connection},'github','author',id from person returning id
          )
          insert into activity_events(connection_id,external_id,identity_id,type,payload,ref,occurred_at)
          select ${connection},n::text,id,'comment','{"networkVisibility":"public"}','https://forum.example.org/public/comments/thread/4352/'||n,'2026-10-25'
          from account cross join generate_series(1,20000)n`);
      });
      const measured = measurePool(t.pool);
      const db = createDb(measured.pool);
      const graph = await db.tenant(workspace, (tx) =>
        communityNetwork(tx, {
          since: '2026-10-01T00:00:00Z',
          until: '2026-10-26T00:00:00Z',
          includeTeam: true,
        }),
      );

      expect(graph.coverage.activities).toBe(20000);
      expect(graph.sources.filter((s) => s.activities === 0)).toHaveLength(99);
      expect(graph.sources.find((s) => s.activities)).toMatchObject({
        activities: 20000,
        withContext: 0,
        responses: 0,
        unresolved: 0,
      });
      // A snapshot never returns provider URLs. Including them in the
      // materialized window can spill even this modest fixture to disk.
      const snapshot = measured.statements.find((s) => s.text.startsWith('with scopes as'));
      expect(snapshot?.text).not.toContain('a.ref');
      const plan = await explainSnapshot(workspace, measured);
      const scans = nodes(plan).filter((n) => n['CTE Name'] === 'selected');
      expect(scans.length).toBeGreaterThan(0);
      for (const scan of scans) expect(scan['Actual Loops']).toBeLessThanOrEqual(1);
    },
  );
});
