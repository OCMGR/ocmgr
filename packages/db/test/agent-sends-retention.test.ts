import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

/**
 * The sweeper's DELETE on the two hand-send tables is bounded even when its
 * session carries a tenant GUC: a PERMISSIVE retention policy alone would be
 * ORed with tenant_isolation and let it delete fresh rows (migration 0215).
 */
describe.skipIf(databaseUrl() === null)('hand-send retention bounds', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });

  const asSweeperWithGuc = async (
    seed: (
      query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
    ) => Promise<{ id: unknown; eligible: boolean }[]>,
    table: string,
  ) => {
    // One transaction fixes now(), including the microsecond boundary.
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role ocmgr_app');
      await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
      const inserted = await seed((text, values) => client.query(text, values));
      await client.query('set local role ocmgr_sweeper');
      // The GUC is still set: tenant_isolation alone would admit every row.
      const removed = await client.query(`delete from ${table} returning id`);
      return { inserted, removed: removed.rows };
    } finally {
      await client.query('rollback');
      client.release();
    }
  };

  it('agent_member_sends: only notes older than seven days, whatever the GUC', async () => {
    const { inserted, removed } = await asSweeperWithGuc(async (query) => {
      const [member] = (await query('insert into members default values returning id')).rows;
      return (
        await query(
          `insert into agent_member_sends(id, subscription_id, principal, member_id, note, created_at)
           select gen_random_uuid(), 'sub_x', 'api:x', $1, 'n', now() - interval '7 days' + delta
           from unnest(array[interval '-1 microsecond', interval '0', interval '1 microsecond', interval '7 days']) delta
           returning id, created_at < now() - interval '7 days' as eligible`,
          [member?.id],
        )
      ).rows as { id: unknown; eligible: boolean }[];
    }, 'agent_member_sends');
    expect(removed).toEqual(inserted.filter((r) => r.eligible).map((r) => ({ id: r.id })));
    expect(removed).toHaveLength(1);
  });

  it('agent_member_sends: organisation sends are bounded by the same seven days', async () => {
    const { inserted, removed } = await asSweeperWithGuc(async (query) => {
      const [member] = (await query('insert into members default values returning id')).rows;
      return (
        await query(
          `insert into agent_member_sends(id, subscription_id, principal, member_id, organisation_id, note, created_at)
           select gen_random_uuid(), 'sub_x', 'api:x',
                  case when n % 2 = 0 then $1::uuid end,
                  case when n % 2 = 1 then gen_random_uuid() end,
                  'n', now() - interval '7 days' + delta
           from unnest(array[interval '-1 microsecond', interval '0', interval '1 microsecond', interval '7 days']) with ordinality as d(delta, n)
           returning id, created_at < now() - interval '7 days' as eligible`,
          [member?.id],
        )
      ).rows as { id: unknown; eligible: boolean }[];
    }, 'agent_member_sends');
    expect(removed).toEqual(inserted.filter((r) => r.eligible).map((r) => ({ id: r.id })));
    expect(removed).toHaveLength(1);
  });

  it('agent_member_sends: exactly one subject, and an activity only with a member', async () => {
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role ocmgr_app');
      await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
      const [member] = (await client.query('insert into members default values returning id'))
        .rows as { id: string }[];
      const attempt = async (columns: string, values: unknown[]) => {
        await client.query('savepoint s');
        try {
          await client.query(
            `insert into agent_member_sends(id, subscription_id, principal, ${columns})
             values (gen_random_uuid(), 'sub_x', 'api:x', ${values.map((_, i) => `$${i + 1}`).join(', ')})`,
            values,
          );
          await client.query('release savepoint s');
          return 'ok';
        } catch (error) {
          await client.query('rollback to savepoint s');
          return (error as { constraint?: string }).constraint;
        }
      };
      const org = '00000000-0000-4000-8000-000000000001';
      const activity = '00000000-0000-4000-8000-000000000002';
      expect(await attempt('member_id', [member?.id])).toBe('ok');
      expect(await attempt('member_id, activity_id', [member?.id, activity])).toBe('ok');
      expect(await attempt('organisation_id', [org])).toBe('ok');
      expect(await attempt('note', ['neither'])).toBe('agent_member_sends_one_subject');
      expect(await attempt('member_id, organisation_id', [member?.id, org])).toBe(
        'agent_member_sends_one_subject',
      );
      expect(await attempt('organisation_id, activity_id', [org, activity])).toBe(
        'agent_member_sends_one_subject',
      );
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('routine_deliveries: only history finished over thirty days ago, whatever the GUC', async () => {
    const { inserted, removed } = await asSweeperWithGuc(async (query) => {
      await query(
        `insert into routine_destinations(id, url, topics, token_enc)
         values ('cr_bound', 'https://api.anthropic.com/v1/claude_code/routines/trig_x/fire', '{member.created}', '\\x00')`,
      );
      return (
        await query(
          `insert into routine_deliveries(id, destination_id, event_id, status, finished_at)
           select 'rd_' || gen_random_uuid(), 'cr_bound', gen_random_uuid()::text, 'success',
                  now() - interval '30 days' + delta
           from unnest(array[interval '-1 microsecond', interval '0', interval '1 microsecond', interval '30 days']) delta
           returning id, finished_at < now() - interval '30 days' as eligible`,
        )
      ).rows as { id: unknown; eligible: boolean }[];
    }, 'routine_deliveries');
    expect(removed).toEqual(inserted.filter((r) => r.eligible).map((r) => ({ id: r.id })));
    expect(removed).toHaveLength(1);
  });

  it('the sweeper reads only dispatch age and send identifiers', async () => {
    const { rows } = await t.superuser.query<{ name: string; readable: boolean }>(
      `select attname as name, has_column_privilege('ocmgr_sweeper', attrelid, attnum, 'SELECT') as readable
       from pg_attribute where attrelid = 'workflow_dispatches'::regclass and attnum > 0 and not attisdropped`,
    );
    expect(
      rows
        .filter((r) => r.readable)
        .map((r) => r.name)
        .sort(),
    ).toEqual(['created_at', 'event_key', 'id', 'workspace_id']);
    expect(rows.filter((r) => !r.readable).map((r) => r.name)).toEqual(
      expect.arrayContaining(['tenant', 'destination_id', 'transport_id', 'definition_id']),
    );
  });

  it.each([
    ['with', true],
    ['without', false],
  ])(
    'agent_member_sends: a send a workflow dispatch names stays, %s a tenant GUC',
    async (_, guc) => {
      // Erasure reaches workflow history only through the send (migration 0363's
      // trigger), so the send must outlive the seven days while a dispatch names it.
      const other = await seedWorkspace(t.system);
      const client = await t.pool.connect();
      try {
        await client.query('begin');
        await client.query('set local role ocmgr_app');
        await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
        const [member] = (await client.query('insert into members default values returning id'))
          .rows as { id: string }[];
        const sends = (
          await client.query(
            `insert into agent_member_sends(id, subscription_id, principal, member_id, note, created_at)
           select gen_random_uuid(), 'sub_x', 'api:x', $1, 'n', now() - interval '8 days'
           from generate_series(1, 2) returning id`,
            [member?.id],
          )
        ).rows as { id: string }[];
        const [held, free] = sends;
        await client.query(
          `insert into workflow_dispatches(definition_id, tenant, destination_id, event_key, transport_id)
         values (gen_random_uuid(), 'workspace', 'sub_x', $1, 'tr_x')`,
          [held?.id],
        );
        // An identical event key in a different workspace cannot hold our second send.
        await client.query("select set_config('app.workspace_id', $1, true)", [other]);
        await client.query(
          `insert into workflow_dispatches(definition_id, tenant, destination_id, event_key, transport_id)
           values (gen_random_uuid(), 'workspace', 'sub_x', $1, 'tr_x')`,
          [free?.id],
        );
        await client.query("select set_config('app.workspace_id', $1, true)", [guc ? ws : '']);
        await client.query('set local role ocmgr_sweeper');
        expect((await client.query('select id from workflow_dispatches')).rows).toHaveLength(2);
        expect((await client.query('delete from workflow_dispatches returning id')).rows).toEqual(
          [],
        );
        const removed = await client.query('delete from agent_member_sends returning id');
        expect(removed.rows).toEqual([{ id: free?.id }]);
        // The batch the job runs skips the held row instead of choosing it again.
        const candidates = await client.query(
          `select s.id from agent_member_sends s where s.created_at < now() - interval '7 days'
           and not exists (select 1 from workflow_dispatches w where w.workspace_id = s.workspace_id and w.event_key = s.id::text)`,
        );
        expect(candidates.rows).toEqual([]);
      } finally {
        await client.query('rollback');
        client.release();
      }
    },
  );

  it('both bounds are RESTRICTIVE', async () => {
    const policies = await t.pool.query(
      `select tablename, policyname, permissive, cmd from pg_policies
       where policyname in ('agent_member_sends_retention_bound', 'routine_deliveries_retention_bound')
       order by policyname`,
    );
    expect(policies.rows).toEqual([
      {
        tablename: 'agent_member_sends',
        policyname: 'agent_member_sends_retention_bound',
        permissive: 'RESTRICTIVE',
        cmd: 'DELETE',
      },
      {
        tablename: 'routine_deliveries',
        policyname: 'routine_deliveries_retention_bound',
        permissive: 'RESTRICTIVE',
        cmd: 'DELETE',
      },
    ]);
  });
});
