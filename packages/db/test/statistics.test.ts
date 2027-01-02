import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { refreshStatistics, STATISTICS_REFRESH_ROWS } from '../src/statistics.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

describe.skipIf(databaseUrl() === null)('refreshStatistics', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      'alter table members set (autovacuum_enabled = false); alter table tags set (autovacuum_enabled = false); analyze',
    );
  });
  afterAll(async () => {
    await t?.close();
  });
  const add = async (ws: string, rows: number) => {
    await t.db.tenant(ws, (tx) =>
      tx.execute(
        sql`insert into members(id) select gen_random_uuid() from generate_series(1, ${rows}::int)`,
      ),
    );
    // The count of changed rows is reported when a session goes idle.
    for (const pool of [t.pool, t.pool, t.pool, t.pool])
      await pool.query('select pg_stat_force_next_flush()');
  };
  const estimate = async (ws: string) => {
    const { rows } = await t.superuser.query(
      'explain (format json) select 1 from members where workspace_id = $1',
      [ws],
    );
    return rows[0]['QUERY PLAN'][0].Plan['Plan Rows'] as number;
  };

  it('refreshes a table only once enough of its rows have changed', async () => {
    const first = await seedWorkspace(t.system);
    await add(first, STATISTICS_REFRESH_ROWS - 1);
    expect(await refreshStatistics(t.pool)).toEqual([]);
    const arriving = await seedWorkspace(t.system);
    await add(arriving, 500);
    const before = await estimate(arriving);
    expect(await refreshStatistics(t.pool)).toEqual(['public.members']);
    expect(before).toBeLessThan(50);
    expect(await estimate(arriving)).toBeGreaterThan(400);
    expect(await refreshStatistics(t.pool)).toEqual([]);
  });
  it('stops between tables when its job is cancelled', async () => {
    await add(await seedWorkspace(t.system), STATISTICS_REFRESH_ROWS);
    expect(await refreshStatistics(t.pool, { signal: AbortSignal.abort() })).toEqual([]);
  });
});
