import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshStatistics, STATISTICS_REFRESH_ROWS } from '../src/statistics.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

describe.skipIf(databaseUrl() === null)('refreshStatistics', () => {
  let t: TestDatabase;
  beforeEach(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      'alter table members set (autovacuum_enabled = false); alter table tags set (autovacuum_enabled = false); analyze',
    );
  });
  afterEach(async () => {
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

  it('leaves a locked table for the next pass without reporting it', async () => {
    await add(await seedWorkspace(t.system), STATISTICS_REFRESH_ROWS);
    const blocker = await t.superuser.connect();
    try {
      await blocker.query('begin; lock members in share update exclusive mode');
      expect(await refreshStatistics(t.pool)).toEqual([]);
    } finally {
      await blocker.query('rollback');
      blocker.release();
    }
    expect(await refreshStatistics(t.pool)).toEqual(['public.members']);
  });

  it('names a table the login cannot analyse', async () => {
    await add(await seedWorkspace(t.system), STATISTICS_REFRESH_ROWS);
    await t.pool.query('set role ocmgr_app');
    try {
      const onFailure = vi.fn();
      await expect(refreshStatistics(t.pool, { onFailure })).rejects.toThrow(
        /public.members.*permission denied/,
      );
      expect(onFailure).toHaveBeenCalledWith(['public.members (permission denied)']);
    } finally {
      await t.pool.query('reset role');
    }
    expect(await refreshStatistics(t.pool)).toEqual(['public.members']);
  });

  it('bounds each ANALYZE, finishes the list and names all the tables that failed', async () => {
    await add(await seedWorkspace(t.system), STATISTICS_REFRESH_ROWS);
    const client = await t.pool.connect();
    await client.query(`
      create table gone_a(workspace_id int) with (autovacuum_enabled = false);
      create table gone_b(workspace_id int) with (autovacuum_enabled = false);
      insert into gone_a select generate_series(1, 3000);
      insert into gone_b select * from gone_a;
      select pg_stat_force_next_flush();
      set statement_timeout = '45min'; set vacuum_cost_delay = '4ms'`);
    const query = client.query.bind(client);
    const settings = `select current_setting('statement_timeout') as timeout,
                             current_setting('vacuum_cost_delay') as delay`;
    const during: unknown[] = [];
    // Drop the first two tables after selection, just before Postgres opens them.
    const spy = vi.spyOn(client, 'query').mockImplementation((async (
      text: string,
      values?: unknown[],
    ) => {
      if (text.startsWith('analyze ')) {
        during.push((await query(settings)).rows[0]);
        if (text.endsWith('public.gone_a')) await t.superuser.query('drop table gone_a');
        if (text.endsWith('public.gone_b')) await t.superuser.query('drop table gone_b');
      }
      return query(text, values);
    }) as typeof client.query);
    client.release();
    try {
      await expect(refreshStatistics(t.pool)).rejects.toThrow(/public.gone_a.*public.gone_b/);
    } finally {
      spy.mockRestore();
    }
    expect(during).toEqual(Array(3).fill({ timeout: '5min', delay: '2ms' }));
    expect((await t.pool.query(settings)).rows[0]).toEqual({ timeout: '45min', delay: '4ms' });
    expect(await refreshStatistics(t.pool)).toEqual([]);
  });

  it('samples once more when an import commits after the first sample', async () => {
    await add(await seedWorkspace(t.system), STATISTICS_REFRESH_ROWS);
    const arriving = await seedWorkspace(t.system);
    const count = async () => {
      const { rows } = await t.superuser.query(
        "select analyze_count::int as n from pg_stat_user_tables where relid = 'members'::regclass",
      );
      return rows[0].n;
    };
    const waiting = async () => {
      const { rows } = await t.superuser.query(`
        select from pg_locks l join pg_stat_activity a using (pid)
         where a.datname = current_database() and a.query ilike 'analyze%members'
           and l.relation = 'pg_statistic'::regclass and not l.granted
           and l.mode = 'RowExclusiveLock'`);
      return rows.length > 0;
    };
    const before = await count();
    const blocker = await t.superuser.connect();
    // ANALYZE writes pg_statistic after sampling, before it clears the changed-row count.
    await blocker.query('begin; lock pg_catalog.pg_statistic in share mode');
    const pass = refreshStatistics(t.pool).catch((error: unknown) => error);
    try {
      await expect.poll(waiting, { timeout: 10_000 }).toBe(true);
      await add(arriving, STATISTICS_REFRESH_ROWS);
    } finally {
      await blocker.query('rollback');
      blocker.release();
    }
    expect(await pass).toEqual(['public.members']);
    expect(await count()).toBe(before + 2);
    expect(await estimate(arriving)).toBeGreaterThan(1500);
    expect(await refreshStatistics(t.pool)).toEqual([]);
  });

  it('stops between tables when its job is cancelled', async () => {
    await add(await seedWorkspace(t.system), STATISTICS_REFRESH_ROWS);
    expect(await refreshStatistics(t.pool, { signal: AbortSignal.abort() })).toEqual([]);
  });
});
