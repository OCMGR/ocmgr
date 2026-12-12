import { schema } from '@ocmgr/db';
import { STATISTICS_SQL, TELEMETRY_TABLES } from '@ocmgr/telemetry';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BACKLOG_ROW_CAP,
  OUTBOUND_BACKLOG_SQL,
  sinkBacklog,
} from '../../../packages/cli/src/telemetry-backlog.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../../packages/db/test/harness.js';

describe.skipIf(!databaseUrl())('bounded telemetry reads under production roles', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('counts capped pending work across tenants including stopped rows, but excludes unpublished history', async () => {
    const workspaces = [await seedWorkspace(t.system), await seedWorkspace(t.system)];
    for (const [index, ws] of workspaces.entries())
      await t.db.tenant(ws, async (tx) => {
        // Loading 50k fixtures can exceed the request timeout on a busy CI host.
        // The sampler still installs its own two-second limit on each read.
        await tx.execute(sql`set local statement_timeout = '90s'`);
        const connectionId = await seedConnection(tx);
        const [member] = await tx.insert(schema.members).values({}).returning();
        const [sink] = await tx
          .insert(schema.sinks)
          .values({
            name: 'PRIVATE_CANARY',
            connectionId,
            kind: index ? 'crm' : 'warehouse',
            mapping: 'test',
            enabled: false,
            deletedAt: new Date(),
          })
          .returning();
        await tx.execute(sql`insert into outbound_events (topic, payload, occurred_at, created_at)
        select 'member.updated', '{}'::jsonb, now(), now() - interval '1 hour'
        from generate_series(1, ${index ? 2 : BACKLOG_ROW_CAP + 5})`);
        await tx.execute(sql`update outbound_publications set publish_stopped_at = now()`);
        const history = await tx.execute<{
          id: string;
        }>(sql`insert into outbound_events (topic, payload, occurred_at, created_at)
        values ('member.updated', '{}'::jsonb, now(), now() - interval '1 year') returning id`);
        await tx.execute(sql`update outbound_publications set unpublished_at = now()
          where id = any(${sql.param(history.rows.map((r) => r.id))}::uuid[])`);
        if (!sink || !member) throw new Error('Missing fixture');
        // Generate on the server: 50k rows would exceed the bind-parameter limit.
        await tx.execute(sql`insert into sink_deliveries (sink_id, member_id, event_id, created_at)
        select ${sink.id}::uuid, ${member.id}::uuid, gen_random_uuid(), now() - interval '1 minute'
        from generate_series(1, ${index ? 2 : BACKLOG_ROW_CAP + 5})`);
      });
    const { rows } = await t.db.sweeper((tx) =>
      tx.execute<{ pending: number; oldest: number; workspaces: number; capped: boolean }>(
        OUTBOUND_BACKLOG_SQL,
      ),
    );
    expect(Number(rows[0]?.pending)).toBe(BACKLOG_ROW_CAP + 2);
    expect(rows[0]?.workspaces).toBe(2);
    expect(rows[0]?.capped).toBe(true);
    expect(Number(rows[0]?.oldest)).toBeGreaterThanOrEqual(3600);
    expect(Number(rows[0]?.oldest)).toBeLessThan(3700);
    const sinks = await sinkBacklog(t.db);
    expect(sinks.partial).toBe(true);
    expect(sinks.values.get('warehouse')?.pending).toBe(BACKLOG_ROW_CAP);
    expect(sinks.values.get('crm')?.pending).toBe(2);
    expect(sinks.values.get('warehouse')?.oldest).toBeGreaterThanOrEqual(60);
  });
  it('only opens tenant transactions for workspaces with sinks, and flags an interrupted sample', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      await tx.insert(schema.sinks).values(
        ['one', 'two'].map((name) => ({
          name,
          kind: 'warehouse' as const,
          mapping: 'test',
          connectionId,
        })),
      );
    });
    const visited: string[] = [];
    const db: typeof t.db = {
      ...t.db,
      tenant: (id, run) => {
        visited.push(id);
        return t.db.tenant(id, run);
      },
    };
    const empty = await seedWorkspace(t.system);
    await sinkBacklog(db);
    expect(visited.filter((id) => id === ws)).toHaveLength(1);
    expect(visited).not.toContain(empty);
    visited.length = 0;
    expect((await sinkBacklog(db, () => true)).partial).toBe(true);
    expect(visited).toEqual([]);
  });

  it('reads catalog sizes and single-node replication without tenant data or extra grants', async () => {
    const tables = await t.pool.query(STATISTICS_SQL.tables, [[...TELEMETRY_TABLES]]);
    expect(tables.rows.some((r) => r.table === 'outbound_events' && Number(r.bytes) > 0)).toBe(
      true,
    );
    expect(
      tables.rows.every((r) => (TELEMETRY_TABLES as readonly string[]).includes(r.table)),
    ).toBe(true);
    expect(Number((await t.pool.query(STATISTICS_SQL.database)).rows[0].bytes)).toBeGreaterThan(0);
    const replication = (await t.pool.query(STATISTICS_SQL.replication)).rows[0];
    expect(replication).toMatchObject({ recovery: false, standbys: 0, lag: null });
    expect(Number(replication.start_time)).toBeGreaterThan(0);
  });
});
