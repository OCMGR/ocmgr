import { schema, TENANT_STATEMENT_TIMEOUT } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { parse, type Statement, toSql } from 'pgsql-ast-parser';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { describeAnalytics, refreshAnalytics, runQuery } from '../src/analytics.js';
import {
  ANALYTICS_VIEW_COLUMNS,
  ANALYTICS_VIEWS,
  AnalyticsQueryError,
  validateQuery,
} from '../src/analytics-guard.js';
import { resultCsv } from '../src/analytics-reports.js';
import { classifyError } from '../src/errors.js';
import { listMembers } from '../src/members-list.js';
import { recomputeProfiles } from '../src/profiles.js';
import { setWorkspaceSettings } from '../src/team.js';

describe.skipIf(databaseUrl() === null)('analytics execution', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      await seedIdentity(tx, c, { activity: 3 });
      await refreshAnalytics(tx);
    });
  });
  afterAll(async () => t?.close());
  it('masks address-shaped member facts in automatic query and report results', async () => {
    const result = await runQuery(t.db, ws, {
      sql: 'select $1::text as display_name, $2::text as bio',
      params: { 1: 'grace.hopper@navy.mil', 2: 'Contact 用户@例子.公司' },
    });
    expect(result.rows).toEqual([
      { display_name: 'g***@navy.mil', bio: 'Contact 用***@例子.公司' },
    ]);
  });
  it('preserves exact signed numeric CSV cells while keeping numeric-looking text as text', async () => {
    const result = await runQuery(t.db, ws, {
      sql: `select (-42)::integer as signed, '-9007199254740993'::bigint as wide,
            '-42.2500'::numeric as fraction, 42::bigint as positive, '-42'::text as label`,
    });
    expect(resultCsv(result)).toBe(`signed,wide,fraction,positive,label
-42,-9007199254740993,-42.2500,42,"'-42"
`);
  });

  it('binds parameters, never executes their content', async () => {
    const value = "'; select pg_sleep(6); --";
    const r = await runQuery(t.db, ws, { sql: 'select $1::text as value', params: { 1: value } });
    expect(r.rows).toEqual([{ value }]);
  });
  it('refuses oversized rows before transferring their values to the application', async () => {
    const query = `select ${Array.from({ length: 500 }, (_, i) => `$1::text as v${i}`).join(',')}`;
    await expect(
      runQuery(t.db, ws, { sql: query, params: { 1: 'x'.repeat(10000) } }).then(() => 'accepted'),
    ).rejects.toThrow(/result.*budget/i);
  });
  it('truncates by combined bytes, as the row cap does, rather than refusing', async () => {
    // Ten rows of ~500.5 KB serialized: the first seven fit 4 MB. A 10,000-row detail read of
    // ordinary rows is a truncated answer, not an error.
    const projection = Array.from({ length: 50 }, (_, i) => `$1::text as v${i}`).join(',');
    const query = Array(10).fill(`select ${projection}`).join(' union all ');
    const r = await runQuery(t.db, ws, { sql: query, params: { 1: 'x'.repeat(10000) } });
    expect(r.truncated).toBe(true);
    expect(r.rows.length).toBe(7);
    expect(Buffer.byteLength(JSON.stringify(r.rows))).toBeLessThanOrEqual(4_000_000);
    expect(r.columns.map((c) => c.name)).toEqual(Array.from({ length: 50 }, (_, i) => `v${i}`));
    expect(Object.keys(r.rows[0] ?? {})).toHaveLength(50);
    const small = await runQuery(t.db, ws, { sql: 'select 1 as n', params: {} });
    expect(small).toMatchObject({ rows: [{ n: 1 }], truncated: false });
    await expect(
      runQuery(t.db, ws, { sql: 'select 1 as __ocmgr_result_bytes_truncated', params: {} }),
    ).rejects.toThrow(/distinct name/);
  });
  it('reads a dollar sign inside a string literal as text', async () => {
    /*
     * The binder tokenises the regenerated SQL and preserves quoted strings
     * exactly, so a `$` inside one is text — including `$1`, beside a real
     * parameter of that number. This query must run with the string intact.
     */
    expect((await runQuery(t.db, ws, { sql: "select 'a$b' as value" })).rows).toEqual([
      { value: 'a$b' },
    ]);
    const both = await runQuery(t.db, ws, {
      sql: "select 'a$1b' as literal, $1::text as bound",
      params: { 1: 'x' },
    });
    expect(both.rows).toEqual([{ literal: 'a$1b', bound: 'x' }]);
  });
  it('reports SQL type names in query results and the described views', async () => {
    const r = await runQuery(t.db, ws, {
      sql: 'select member_id, first_seen, sources, is_team from analytics.members',
    });
    expect(r.columns).toEqual([
      { name: 'member_id', type: 'uuid' },
      { name: 'first_seen', type: 'timestamp with time zone' },
      { name: 'sources', type: 'text[]' },
      { name: 'is_team', type: 'boolean' },
    ]);
    const description = await describeAnalytics(t.db, ws);
    expect(description.views.find((v) => v.name === 'analytics.members')?.columns).toEqual(
      expect.arrayContaining(r.columns.map((c) => ({ ...c, definition: expect.any(String) }))),
    );
    expect(description.views.flatMap((v) => v.columns).every((c) => !/^\d+$/.test(c.type))).toBe(
      true,
    );
    expect(
      (await runQuery(t.db, ws, { sql: 'select count(*) as n from analytics.members' })).columns,
    ).toEqual([{ name: 'n', type: 'bigint' }]);
  });
  it('lists only account sources for a member, as the member page does', async () => {
    const own = await seedWorkspace(t.system);
    const connections = [
      { kind: 'github', name: 'acme', config: { connector: 'github' } },
      { kind: 'generic', name: 'Webhook', config: { connector: 'generic' } },
      { kind: 'generic', name: 'api:clay', config: { provenance: 'api:clay' } },
      { kind: 'generic', name: 'Manual', config: { connector: 'generic', manual: true } },
      { kind: 'enrichment', name: 'enrichment:pdl', config: { provenance: 'enrichment:pdl' } },
      { kind: 'self', name: 'manual', config: { provenance: 'manual' } },
      // A configured source may carry a provenance-like name.
      { kind: 'csv', name: 'api:list', config: { connector: 'csv' } },
      { kind: 'github', name: 'manual', config: { connector: 'github' } },
      { kind: 'csv', name: 'enrichment:list', config: { connector: 'csv' } },
      { kind: 'slack', name: 'no selector', config: {} },
      // A JSON null is the same as no value.
      { kind: 'generic', name: 'api:null', config: { connector: null } },
      { kind: 'slack', name: 'ordinary', config: { connector: null, manual: null } },
    ] as const;
    const listed = await t.db.tenant(own, async (tx) => {
      const everything = await tx
        .insert(schema.members)
        .values({})
        .returning({ id: schema.members.id });
      for (const connection of connections) {
        const [row] = await tx
          .insert(schema.connections)
          .values(connection)
          .returning({ id: schema.connections.id });
        const [alone] = await tx
          .insert(schema.members)
          .values({})
          .returning({ id: schema.members.id });
        for (const member of [everything[0], alone])
          await tx.insert(schema.identities).values({
            connectionId: row?.id as string,
            sourceKind: connection.kind,
            externalId: `${connection.name}:${member?.id}`,
            memberId: member?.id as string,
          });
      }
      return (await listMembers(tx, { limit: 50 })).members.map((m) => [m.memberId, m.sources]);
    });
    const { rows } = await runQuery(t.db, own, {
      sql: 'select member_id, sources from analytics.members',
    });
    const reported = rows.map((row) => [row.member_id, row.sources]);
    expect(reported).toHaveLength(connections.length + 1);
    expect(new Map(reported as [string, string[]][])).toEqual(
      new Map(listed as [string, string[]][]),
    );
    expect(rows.map((row) => String(row.sources)).sort()).toEqual([
      ...['', '', '', '', ''],
      ...['csv', 'csv', 'csv,generic,github,slack'],
      ...['generic', 'github', 'github', 'slack', 'slack'],
    ]);
  });
  /*
   * The guard resolves every qualified name against these lists without a
   * database, so they must be exactly what the views return: a
   * migration that changes an analytics view fails here until
   * ANALYTICS_VIEW_COLUMNS is changed with it.
   */
  it.each(ANALYTICS_VIEWS)('knows the columns of analytics.%s exactly', async (view) => {
    const fields = await t.db.analyst(ws, async (tx) =>
      (await tx.execute(sql.raw(`select * from analytics.${view} limit 0`))).fields.map(
        (f) => f.name,
      ),
    );
    expect(fields).toEqual(ANALYTICS_VIEW_COLUMNS[view]);
  });
  /*
   * And the names it derives for a CTE's or subquery's columns must be the
   * names PostgreSQL gives them. A name the guard omits only refuses a query;
   * one it adds that PostgreSQL does not would let `t.name` through as a
   * function call on t's whole row, so every rule is checked here.
   */
  it.each([
    "select member_id, m.first_seen, count(*) over (), coalesce(last_seen, first_seen), nullif(1, 2), greatest(1, 2), least(1, 2), now(), current_date, current_timestamp, lower(display_name), upper('x'), length('x'), trim(' x '), substring('abc', 1, 2), date_trunc('month', first_seen), date_part('year', first_seen), extract(year from first_seen) from analytics.members m",
    "select abs(-1), round(1.5), floor(1.5), ceil(1.5), ceiling(1.5), row_number() over (order by member_id), 1 + 1, -1, true, null, 'x', not is_team, is_team is null, 1 between 0 and 2, 1 in (1, 2), array['a'] from analytics.members",
    "select first_seen::date, count(*)::int, 1::int, 1::integer, 1::int4, 2::bigint, 2::int8, 1::numeric(10, 2), 1::decimal, 1::float, 1::float4, 1::float8, 1::real, true::boolean, true::bool, 'x'::text, now()::timestamptz, now()::timestamp, '1 day'::interval, member_id::uuid, '2020-01-01'::date from analytics.members group by first_seen, member_id",
    'select case when is_team then 1 else 2 end, case when is_team then 1 end, case when is_team then member_id else organisation_id end, (select max(day) from analytics.daily_activity), (select count(*) as n from analytics.tags) from analytics.members',
    "select 1::double precision, cast(1 as double precision), '2026-01-01'::timestamp with time zone, '2026-01-01'::timestamp(3) with time zone, '2026-01-01'::timestamp without time zone, first_seen::timestamp with time zone, now()::timestamp without time zone from analytics.members",
    'select * from analytics.members m join analytics.activity a using (member_id)',
    'select a.*, m.* from analytics.members m join analytics.activity a on a.member_id = m.member_id',
    'select * from (select member_id, is_team, 1 + 1 from analytics.members) z(a)',
    'select * from analytics.tags t(x, y)',
    'select member_id as x from analytics.members union all select member_id from analytics.activity',
    'with c as (select count(*) from analytics.members), s as (select * from analytics.segments) select * from c, s',
    'select (select 1 + 1)::int, (select 1 + 1)::text, case when is_team then 1 else (select 1 + 1) end, (select max(day) from analytics.daily_activity)::text from analytics.members',
  ])('derives the column names PostgreSQL gives %s', async (source) => {
    const derived = validateQuery(source).columns.map((c) => c ?? '?column?');
    const fields = await t.db.analyst(ws, async (tx) =>
      (await tx.execute(sql.raw(`select * from (${source}) as q limit 0`))).fields.map(
        (f) => f.name,
      ),
    );
    expect(derived).toEqual(fields);
  });
  /*
   * Schema-qualified columns: each one the guard accepts runs,
   * with the type of the view's own column, so PostgreSQL read it as that
   * column (a name it read as functional notation, or resolved against a
   * relation without that column, would be another type or an error). Each
   * one it refuses PostgreSQL also refuses, or reads as a function call.
   */
  it.each([
    ['select analytics.members.member_id from analytics.members', ['uuid']],
    ['select analytics.tags.* from analytics.tags', ['uuid', 'text', 'text']],
    ['select analytics.members.is_team from analytics.members, analytics.members x', ['boolean']],
    [
      'with members as (select 1 as z) select (select analytics.members.member_id from members) from analytics.members',
      ['uuid'],
    ],
    [
      'select (select analytics.members.first_seen from analytics.members m limit 1) from analytics.members',
      ['timestamp with time zone'],
    ],
    [
      'select count(*)::int as n from analytics.members join analytics.activity on analytics.members.member_id = analytics.activity.member_id',
      ['integer'],
    ],
  ])('runs the schema-qualified column %s as a column', async (source, types) => {
    const r = await runQuery(t.db, ws, { sql: source });
    expect(r.columns.map((c) => c.type)).toEqual(types);
  });
  it.each([
    ['select analytics.members.to_json from analytics.members', 'json'],
    ['select analytics.members.member_id from analytics.members m', 'error'],
    ['select analytics.members.member_id from analytics.members as members', 'error'],
    [
      'with members as (select 1 as member_id) select analytics.members.member_id from members',
      'error',
    ],
  ])('refuses %s, which PostgreSQL refuses or reads as a call', async (source, postgres) => {
    expect(() => validateQuery(source)).toThrow(AnalyticsQueryError);
    const direct = await t.db
      .analyst(
        ws,
        async (tx) =>
          (await tx.execute(sql.raw(`select pg_typeof((${source} limit 1))::text as type`))).rows[0]
            ?.type,
      )
      .catch(() => 'error');
    expect(direct).toBe(postgres);
  });
  /*
   * A union's trailing ORDER BY / LIMIT is ambiguous in the parser's tree and
   * is refused. The accepted forms must return exactly what PostgreSQL returns
   * for the SQL as written, rows and order both.
   */
  it.each([
    'select 2 as x union all select 1 order by 1',
    'select 1 as x union all select 2 union all select 3 limit 1',
    "select member_id::text as id from analytics.members union all select 'zzz' order by 1 desc",
  ])('refuses %s rather than ordering one arm', async (source) => {
    await expect(runQuery(t.db, ws, { sql: source })).rejects.toThrow(
      /wrap the union in a subquery/,
    );
  });
  it.each([
    'select * from (select 2 as x union all select 1 union all select 3) u order by x',
    'select * from (select 2 as x union all select 1 union all select 3) u order by 1 desc limit 2',
    'select * from (select 2 as x union all select 1 union all select 3) u order by x offset 1',
    '(select x from (select 2 as x union all select 1) s order by 1 limit 1) union all select 3',
    'with a as (select 1 as x) select * from (select x from a union all select 2 union all select 0) u order by u.x desc',
    "select * from (select member_id::text as id from analytics.members union all select 'zzz' union all select '000') u order by id desc limit 2",
  ])('runs %s with the rows and order PostgreSQL gives it', async (source) => {
    const guarded = await runQuery(t.db, ws, { sql: source });
    const direct = await t.db.analyst(ws, async (tx) => (await tx.execute(sql.raw(source))).rows);
    expect(guarded.rows).toEqual(direct);
    expect(guarded.rows.length).toBeGreaterThan(1);
  });
  /*
   * A union whose right arm is a union of the other kind. The
   * parser gives `a union all (b union c)` and `a union all b union c` one
   * tree, and the regenerated SQL is the flat one. The grouped example
   * `select 1 union all (select 1 union select 2)` would return two rows rather
   * than three. The guard cannot tell the forms apart, so both are refused.
   */
  it('shows the flat and grouped mixed unions share a tree the regenerated SQL cannot serve both ways', async () => {
    const grouped = 'select 1 as x union all (select 1 union select 2)';
    const flat = 'select 1 as x union all select 1 union select 2';
    const [a] = parse(grouped);
    const [b] = parse(flat);
    const regenerated = toSql.statement(a as Statement);
    expect(toSql.statement(b as Statement)).toBe(regenerated);
    const rows = (source: string) =>
      t.db.analyst(ws, async (tx) => (await tx.execute(sql.raw(source))).rows.length);
    expect(await rows(grouped)).toBe(3);
    expect(await rows(flat)).toBe(2);
    expect(await rows(regenerated)).toBe(2);
  });
  it.each([
    'select 1 as x union all (select 1 union select 2)',
    'select 1 as x union all select 1 union select 2',
    'select 1 as x union (select 1 union all select 1)',
    'select 1 as x union select 1 union all select 1',
    'select * from (select 1 as x union all (select 1 union select 2)) u',
    'with u as (select 1 as x union all (select 1 union select 2)) select u.x from u',
    "select member_id::text as id from analytics.members union all (select 'a' union select 'a')",
  ])('refuses %s rather than regrouping it', async (source) => {
    await expect(runQuery(t.db, ws, { sql: source })).rejects.toThrow(
      /Mixing UNION and UNION ALL is ambiguous/,
    );
  });
  it.each([
    '(select 1 as x union all select 1) union select 2',
    'select 1 as x union all select * from (select 1 union select 2) u',
    'select 1 as x union all (select 1 union all select 2)',
    'select 1 as x union (select 1 union select 2)',
    'select 1 as x union all select 1 union all select 2',
    'select 1 as x union all (select 1 as x union select 2) union all select 1',
    '(select 1 as x union select 1) union all select 1',
    "select * from ((select member_id::text as id from analytics.members union all select 'a') union select 'a') u",
  ])('runs %s with the rows PostgreSQL gives it', async (source) => {
    const byValue = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort();
    const guarded = await runQuery(t.db, ws, { sql: source });
    const direct = await t.db.analyst(ws, async (tx) => (await tx.execute(sql.raw(source))).rows);
    expect(byValue(guarded.rows)).toEqual(byValue(direct));
    expect(guarded.rows.length).toBeGreaterThan(1);
  });
  it('caps rows with an honest truncation flag', async () => {
    const r = await runQuery(t.db, ws, { sql: 'select * from analytics.activity', limit: 2 });
    expect(r.rows).toHaveLength(2);
    expect(r.truncated).toBe(true);
    expect(r.columns.length).toBeGreaterThan(0);
  });
  it('rollups equal direct aggregation', async () => {
    const a = await runQuery(t.db, ws, {
      sql: 'select sum(count)::int as n from analytics.daily_activity',
    });
    const b = await runQuery(t.db, ws, {
      sql: 'select count(*)::int as n from analytics.activity',
    });
    expect(a.rows).toEqual(b.rows);
  });
  it('rolls daily buckets into exact UTC months and still applies current tenant and erasure boundaries', async () => {
    const workspace = await seedWorkspace(t.system);
    const neighbour = await seedWorkspace(t.system);
    let member = '';
    for (const tenant of [workspace, neighbour]) {
      await t.db.tenant(tenant, async (tx) => {
        const connection = await seedConnection(tx);
        const first = await seedIdentity(tx, connection);
        const second = await seedIdentity(tx, connection);
        if (tenant === workspace) member = first.memberId;
        // Two accounts contribute to one member/month, which must stay distinct.
        await tx.execute(
          sql`update identities set member_id=${first.memberId}::uuid where id=${second.id}::uuid`,
        );
        const instants = [
          '2026-01-31 23:59:59.999999+00',
          '2026-02-01 00:00:00+00',
          '2026-02-01 00:00:00.000001+00',
          '2026-03-01 00:30:00+01',
          '2026-03-01 00:00:00+00',
        ];
        for (const identity of [first, second]) {
          for (const [n, instant] of instants.entries()) {
            await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
              values(${connection}::uuid,${`${identity.id}:${n}`},${identity.id}::uuid,'comment',${instant}::timestamptz)`);
          }
        }
      });
    }
    await t.db.tenant(workspace, async (tx) => {
      await tx.execute(sql`set local timezone = 'Pacific/Honolulu'`);
      await refreshAnalytics(tx);
    });
    const months = () =>
      runQuery(t.db, workspace, {
        sql: 'select member_id, active_month::text as month from analytics.member_months order by active_month',
      });
    expect((await months()).rows).toEqual([
      { member_id: member, month: '2026-01-01' },
      { member_id: member, month: '2026-02-01' },
      { member_id: member, month: '2026-03-01' },
    ]);
    await t.db.tenant(workspace, (tx) =>
      tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'member.redacted',
        subjects: { memberId: member },
      }),
    );
    // Erasure is projected immediately, even before another rollup refresh.
    expect((await months()).rows).toEqual([]);
    const security = await t.superuser.query(`select
      pg_get_userbyid(p.relowner) as public_owner,
      pg_get_userbyid(r.relowner) as private_owner,
      p.reloptions,
      has_table_privilege('ocmgr_analyst','analytics.member_months','SELECT') as public_read,
      has_table_privilege('ocmgr_analyst','analytics_private.member_months','SELECT') as private_read,
      has_schema_privilege('ocmgr_analytics','analytics','CREATE') as public_create,
      has_schema_privilege('ocmgr_sweeper','analytics_private','CREATE') as private_create
      from pg_class p cross join pg_class r
      where p.oid='analytics.member_months'::regclass and r.oid='analytics_private.member_months'::regclass`);
    expect(security.rows[0]).toMatchObject({
      public_owner: 'ocmgr_analytics',
      private_owner: 'ocmgr_sweeper',
      reloptions: ['security_barrier=true'],
      public_read: true,
      private_read: false,
      public_create: false,
      private_create: false,
    });
  });
  it('refuses expensive plans before execution', async () => {
    // Price disk reads high in this transaction to exercise a real expensive
    // EXPLAIN without allocating a billion-row fixture.
    const expensiveDb: typeof t.db = {
      ...t.db,
      analyst: (workspaceId, fn) =>
        t.db.analyst(workspaceId, async (tx) => {
          await tx.execute(sql`set local seq_page_cost = 1000000`);
          await tx.execute(sql`set local random_page_cost = 1000000`);
          return fn(tx);
        }),
    };
    await expect(
      runQuery(expensiveDb, ws, { sql: 'select * from analytics.activity' }),
    ).rejects.toThrow(/cost/);
    await expect(
      runQuery(
        expensiveDb,
        ws,
        { sql: 'select * from analytics.activity' },
        { agentPseudonymous: true },
      ),
    ).rejects.toThrow(/100,000/);
  });
  it('evaluates team tags and the personal gate live, and rebuild refreshes rollups', async () => {
    const member = await t.db.tenant(ws, async (tx) => {
      const [m] = await tx.select().from(schema.members);
      if (!m) throw new Error('missing member');
      await tx.insert(schema.memberProfiles).values({ memberId: m.id, attrs: { name: 'Ada' } });
      const [tag] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!tag) throw new Error('missing tag');
      await tx.insert(schema.memberTags).values({ memberId: m.id, tagId: tag.id });
      return m.id;
    });
    let r = await runQuery(t.db, ws, {
      sql: 'select is_team, display_name from analytics.members',
    });
    expect(r.rows).toEqual([{ is_team: true, display_name: null }]);
    await t.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { eventsIncludePersonalData: true }));
    r = await runQuery(t.db, ws, { sql: 'select display_name from analytics.members' });
    expect(r.rows).toEqual([{ display_name: 'Ada' }]);
    r = await runQuery(t.db, ws, {
      sql: 'select count(*)::int as n from analytics.members where not is_team',
    });
    expect(r.rows).toEqual([{ n: 0 }]);
    await t.db.tenant(ws, async (tx) => {
      const [i] = await tx.select().from(schema.identities);
      if (!i) throw new Error('missing identity');
      await tx.insert(schema.activityEvents).values({
        identityId: i.id,
        connectionId: i.connectionId,
        externalId: 'rebuild-proof',
        type: 'message',
        occurredAt: new Date(),
      });
      await recomputeProfiles(tx, 'all');
    });
    // Graph commit does not do the instance-wide refresh under its fence.
    expect(
      (
        await runQuery(t.db, ws, {
          sql: 'select sum(count)::int as n from analytics.daily_activity',
        })
      ).rows,
    ).toEqual([{ n: 3 }]);
    await t.db.tenant(ws, refreshAnalytics);
    r = await runQuery(t.db, ws, {
      sql: 'select sum(count)::int as n from analytics.daily_activity',
    });
    expect(r.rows).toEqual([{ n: 4 }]);
    await t.db.tenant(ws, (tx) =>
      tx
        .insert(schema.auditEvents)
        .values({ actorType: 'system', action: 'member.redacted', subjects: { memberId: member } }),
    );
    r = await runQuery(t.db, ws, { sql: 'select * from analytics.daily_activity' });
    expect(r.rows).toEqual([]);
  });
  /*
   * The rollups are one store for the whole instance, so the refresh must not
   * be a statement every analytics read in every workspace waits behind, and
   * must not inherit a budget sized for one community's transaction.
   */
  it('refreshes on a budget of its own, without locking readers out', async () => {
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql.raw("set local statement_timeout = '2s'"));
      await refreshAnalytics(tx);
      const after = await tx.execute(sql.raw('show statement_timeout'));
      expect(Object.values(after.rows[0] ?? {})[0]).toBe(TENANT_STATEMENT_TIMEOUT);
    });
    let commit = () => {};
    let refreshed = () => {};
    const held = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const locked = new Promise<void>((resolve) => {
      refreshed = resolve;
    });
    // Holds the refresh's lock open until `commit`; plain REFRESH would hold
    // AccessExclusiveLock here and the analyst read would die of its own 5 s
    // timeout instead of returning.
    const refreshing = t.db.tenant(ws, async (tx) => {
      await refreshAnalytics(tx);
      refreshed();
      await held;
    });
    await locked;
    try {
      const r = await runQuery(t.db, ws, {
        sql: 'select count(*)::int as n from analytics.daily_activity',
      });
      expect(r.rows).toHaveLength(1);
    } finally {
      commit();
      await refreshing;
    }
  }, 20000);
  /*
   * A caller's SQL is the one thing here Postgres answers *about the request*.
   * Reporting these as `DATABASE` would tell the reader to check connectivity
   * instead of preserving the hint that explains how to correct the query.
   */
  it('reports the caller’s own SQL as the caller’s, with the hint attached', async () => {
    for (const bad of [
      {
        sql: 'select count(*) as n from analytics.members where first_seen > $1',
        params: { 1: 'notadate' },
      },
      { sql: 'select 1/0 as n' },
      { sql: 'select nosuchcolumn as n from analytics.members' },
    ]) {
      const error = await runQuery(t.db, ws, bad).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(AnalyticsQueryError);
      const classified = classifyError(error);
      expect(classified.code).toBe('USAGE');
      expect(classified.hint).toMatch(/describe_analytics/);
    }
    expect(classifyError(new AnalyticsQueryError('refused')).hint).toMatch(/describe_analytics/);
  });
  it('query cannot change the tenant GUC', async () => {
    await expect(
      runQuery(t.db, ws, {
        sql: "select set_config('app.workspace_id',$1,true)",
        params: { 1: ws },
      }),
    ).rejects.toThrow();
    const r = await t.db.tenant(ws, (tx) => tx.execute(sql`select count(*) from public.members`));
    expect(r.rows[0]?.count).toBe('1');
  });
});
