import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createUsageWriter,
  USAGE_RECEIPT_PRUNE_BATCH,
  USAGE_RECEIPT_PRUNE_BATCHES,
} from '../src/usage.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

describe.skipIf(databaseUrl() === null)('usage receipt retention', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  const seed = async (oldCount: number) => {
    const workspaceId = await seedWorkspace(t.system);
    const eventId = randomUUID();
    await t.db.tenant(workspaceId, (tx) =>
      tx.execute(sql`insert into outbound_events (id, topic, payload)
        values (${eventId}::uuid, 'member.updated', '{}')`),
    );
    // Seed aged evidence directly; production writes use the scoped owner.
    await t.superuser.query(
      `insert into destination_usage_receipts (workspace_id,event_id,destination_id,sent_at)
       select $1, $2, n::text, now() - interval '92 days'
       from generate_series(1, $3::int) n`,
      [workspaceId, eventId, oldCount],
    );
    return { workspaceId, eventId };
  };
  const count = async (workspaceId: string) =>
    (
      await t.db.tenant(workspaceId, (tx) =>
        tx.execute<{ n: number }>(sql`select count(*)::int n from destination_usage_receipts`),
      )
    ).rows[0]?.n;

  it.each([false, true])(
    'enforces the exact database-clock boundary with tenant GUC=%s',
    async (guc) => {
      const { workspaceId, eventId } = await seed(0);
      const client = await t.pool.connect();
      try {
        // One transaction fixes now(), including the microsecond boundary.
        await client.query('begin');
        await client.query("select set_config('app.workspace_id', $1, true)", [workspaceId]);
        const inserted = await client.query<{ destination_id: string; eligible: boolean }>(
          `insert into destination_usage_receipts (workspace_id,event_id,destination_id,sent_at)
         select $1, $2, delta::text, now() - interval '90 days' + delta
         from unnest(array[interval '-1 microsecond', interval '0', interval '1 microsecond', interval '90 days']) delta
         returning destination_id, sent_at < now() - interval '90 days' as eligible`,
          [workspaceId, eventId],
        );
        await client.query("select set_config('app.workspace_id', $1, true)", [
          guc ? workspaceId : '',
        ]);
        await client.query('set local role ocmgr_sweeper');
        // Deliberately no age predicate: RLS must resist a mistaken cutoff.
        const removed = await client.query(
          'delete from destination_usage_receipts where workspace_id=$1 returning destination_id',
          [workspaceId],
        );
        expect(removed.rows).toEqual(
          inserted.rows
            .filter((row) => row.eligible)
            .map(({ destination_id }) => ({ destination_id })),
        );
        expect(removed.rowCount).toBe(1);
        expect(
          (
            await client.query(
              'select count(sent_at)::int n from destination_usage_receipts where workspace_id=$1',
              [workspaceId],
            )
          ).rows,
        ).toEqual([{ n: guc ? 3 : 0 }]);
      } finally {
        await client.query('rollback');
        client.release();
      }
    },
  );

  it('grants only receipt keys/clock reads and DELETE, never app DELETE or sweeper writes', async () => {
    const { workspaceId, eventId } = await seed(1);
    const columns = await t.pool.query(`select column_name from information_schema.column_privileges
      where grantee='ocmgr_sweeper' and table_schema='public' and table_name='destination_usage_receipts'
      and privilege_type='SELECT' order by column_name`);
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'destination_id',
      'event_id',
      'sent_at',
      'workspace_id',
    ]);
    await expect(
      t.db.tenant(workspaceId, (tx) => tx.execute(sql`delete from destination_usage_receipts`)),
    ).rejects.toThrow();
    await expect(
      t.db.sweeper((tx) => tx.execute(sql`update destination_usage_receipts set sent_at=now()`)),
    ).rejects.toThrow();
    await expect(
      t.db.sweeper((tx) =>
        tx.execute(
          sql`insert into destination_usage_receipts values (${workspaceId}::uuid, ${eventId}::uuid, 'new', now())`,
        ),
      ),
    ).rejects.toThrow();
    expect(
      (
        await t.pool.query(
          `select permissive from pg_policies where tablename='destination_usage_receipts' and policyname='usage_receipt_retention_bound'`,
        )
      ).rows,
    ).toEqual([{ permissive: 'RESTRICTIVE' }]);
  });

  it('stops at the batch cap, resumes next rollup, and ignores a future caller clock for retention', async () => {
    const cap = USAGE_RECEIPT_PRUNE_BATCH * USAGE_RECEIPT_PRUNE_BATCHES;
    const { workspaceId, eventId } = await seed(cap + 1);
    const other = await seed(1);
    await t.superuser.query(
      `insert into destination_usage_receipts values ($1, $2, 'recent', now() - interval '89 days')`,
      [workspaceId, eventId],
    );
    // A caller clock in the future must not expire retained daily totals.
    await t.superuser.query(
      `insert into usage_days (workspace_id, day, metric, count)
      values ($1, (now() at time zone 'UTC')::date - interval '24 months', 'events_out', 17),
             ($1, (now() at time zone 'UTC')::date - interval '26 months', 'events_out', 18)`,
      [workspaceId],
    );
    const writer = createUsageWriter(t.pool);
    const future = new Date('2200-01-01T00:00:00Z');
    await writer.rollup(workspaceId, future);
    expect(await count(workspaceId)).toBe(2);
    expect(await count(other.workspaceId)).toBe(1);
    await writer.rollup(workspaceId, future);
    expect(await count(workspaceId)).toBe(1);
    expect(await count(other.workspaceId)).toBe(1);
    expect(
      (
        await t.superuser.query(
          `select count::int as count from usage_days where workspace_id=$1 and day < current_date`,
          [workspaceId],
        )
      ).rows,
    ).toEqual([{ count: 17 }]);
    expect(
      (
        await t.db.tenant(workspaceId, (tx) =>
          tx.execute(sql`select destination_id from destination_usage_receipts`),
        )
      ).rows,
    ).toEqual([{ destination_id: 'recent' }]);
  });

  it('keeps the rollup and earlier batches committed when a later batch fails', async () => {
    const { workspaceId, eventId } = await seed(USAGE_RECEIPT_PRUNE_BATCH);
    await t.superuser.query(
      `insert into destination_usage_receipts values ($1, $2, 'fail-retention', now() - interval '91 days')`,
      [workspaceId, eventId],
    );
    await t.pool.query(`create function fail_usage_retention() returns trigger language plpgsql as $$
      begin raise exception 'injected retention failure'; end $$;
      create trigger fail_usage_retention before delete on destination_usage_receipts
      for each row when (old.destination_id = 'fail-retention') execute function fail_usage_retention()`);
    const writer = createUsageWriter(t.pool);
    try {
      await expect(writer.rollup(workspaceId)).rejects.toThrow();
      // A later transaction sees both the completed rollup and the first batch.
      expect(await count(workspaceId)).toBe(1);
      expect(
        (
          await t.db.tenant(workspaceId, (tx) =>
            tx.execute<{ n: number }>(sql`select count(*)::int n from usage_days`),
          )
        ).rows[0]?.n,
      ).toBe(12);
    } finally {
      await t.pool.query(
        'drop trigger fail_usage_retention on destination_usage_receipts; drop function fail_usage_retention()',
      );
    }
    await writer.rollup(workspaceId);
    expect(await count(workspaceId)).toBe(0);
  });
});
