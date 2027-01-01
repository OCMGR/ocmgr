import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

describe.skipIf(databaseUrl() === null)('feedback retention', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });

  const seed = `insert into agent_feedback(type, impact, message, surface, created_at)
    select 'bug', 'none', 'm', 'cli', now() - interval '1 year' + delta
    from unnest(array[interval '-1 microsecond', interval '0', interval '1 microsecond', interval '1 year']) delta
    returning id, created_at < now() - interval '1 year' as eligible`;

  /** One transaction fixes now(), including the microsecond boundary. */
  const rolledBack = async <T>(
    work: (query: (text: string) => Promise<Record<string, unknown>[]>) => Promise<T>,
  ) => {
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role ocmgr_app');
      await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
      return await work(async (text) => (await client.query(text)).rows);
    } finally {
      await client.query('rollback');
      client.release();
    }
  };

  it.each([
    ['with', true],
    ['without', false],
  ])('reads and deletes only feedback older than one year, %s a tenant GUC', async (_, guc) => {
    const { inserted, read, removed } = await rolledBack(async (query) => {
      const inserted = await query(seed);
      await query('set local role ocmgr_sweeper');
      if (!guc) await query("select set_config('app.workspace_id', '', true)");
      const read = await query('select id from agent_feedback');
      return { inserted, read, removed: await query('delete from agent_feedback returning id') };
    });
    expect(read).toEqual(removed);
    expect(removed).toEqual(inserted.filter((r) => r.eligible).map(({ id }) => ({ id })));
    expect(removed).toHaveLength(1);
  });

  it('lets the sweeper read only the id and the date', async () => {
    const { rows } = await t.superuser.query<{ name: string }>(
      `select attname as name from pg_attribute
       where attrelid = 'agent_feedback'::regclass and attnum > 0 and not attisdropped
         and has_column_privilege('ocmgr_sweeper', attrelid, attnum, 'SELECT') order by attname`,
    );
    expect(rows.map((r) => r.name)).toEqual(['created_at', 'id']);
  });

  it.each([
    ['change old feedback', 'update agent_feedback set message = message'],
    ['delete old feedback', 'delete from agent_feedback'],
    ['empty the table', 'truncate agent_feedback'],
  ])('lets nobody else %s, not even the owner', async (_, statement) => {
    await expect(
      rolledBack(async (query) => {
        await query(seed);
        await query(statement);
      }),
    ).rejects.toThrow(/permission denied/);
    const client = await t.superuser.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
      await client.query(seed);
      await expect(client.query(statement)).rejects.toThrow('agent_feedback is history');
    } finally {
      await client.query('rollback');
      client.release();
    }
  });
});
