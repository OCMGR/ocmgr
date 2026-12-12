import { createDb, schema } from '@ocmgr/db';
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
          payload: { networkVisibility: 'public' },
          occurredAt: new Date('2026-10-25T00:00:00Z'),
        },
        ...(index < 1000
          ? [
              {
                connectionId,
                identityId: identity.id,
                externalId: `reply:${index}`,
                type: 'comment',
                payload: { networkVisibility: 'public' },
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
      const query = measured.statements.find((s) => s.text.startsWith('with scopes as'));
      if (!query) throw new Error('missing network snapshot statement');
      const client = await t.pool.connect();
      try {
        await client.query('begin');
        await client.query('set local role ocmgr_app');
        await client.query("select set_config('app.workspace_id',$1,true)", [denseWs]);
        await client.query(
          "select set_config('enable_nestloop','off',true), set_config('jit','off',true)",
        );
        const result = await client.query(
          `explain (analyze, buffers, format json) ${query.text}`,
          query.values,
        );
        const plan = result.rows[0]['QUERY PLAN'][0].Plan;
        const blocks = plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
        console.log(`network dense snapshot: ${blocks} shared blocks`);
        expect(blocks).toBeLessThan(100_000);
      } finally {
        await client.query('rollback');
        client.release();
      }
    },
  );
});
