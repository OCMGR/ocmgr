/**
 * Whole-community team sets find team-domain addresses through
 * `team_email_candidates` (migration 0345) and recheck them under RLS. The
 * candidates may only narrow which sightings are rechecked: every member the
 * per-member test calls team must still be team in the set form, whatever
 * spelling of the domain's dots was stored. With DATABASE_PERFORMANCE_BENCHMARK=1,
 * check both the definer's index lookup and the caller's bounded recheck.
 */
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { DEFAULT_WORKSPACE_SETTINGS, isTeamMemberSetSql, isTeamMemberSql } from '../src/team.js';
import { getWorkspaceSettings } from '../src/team-state.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

describe.skipIf(databaseUrl() === null)('team-domain candidates', () => {
  let t: TestDatabase;
  let ws: string;
  const candidateIds = new Map<string, string[]>();
  const settings = { ...DEFAULT_WORKSPACE_SETTINGS, teamDomains: ['staff.example'] };
  // value_norm, field, verified, redacted -> expected team
  const sightings: [string, 'email' | 'commit_email', boolean, boolean, boolean][] = [
    ['ada@staff.example', 'email', true, false, true],
    ['bo@staff.example.', 'email', true, false, true],
    ['cy@staff。example', 'email', true, false, true],
    ['di@staff．example', 'commit_email', true, false, true],
    ['ed@staff.example', 'email', false, false, false],
    ['fi@staff.example', 'email', true, true, false],
    ['gu@notstaff.example', 'email', true, false, false],
    ['ha@staff.example.org', 'email', true, false, false],
    // Stored case is folded by the team test, so by the lookup too.
    ['io@STAFF．Example｡', 'email', true, false, true],
    ['jo@elsewhere@staff.example', 'commit_email', true, false, true],
    ['ki@staff.example..', 'email', true, false, false],
    ['staff.example', 'email', true, false, false],
  ];

  beforeAll(async () => {
    t = await freshDatabase();
    // Another tenant's staff-domain address must stay out of this one's set.
    const other = await seedWorkspace(t.system);
    ws = await seedWorkspace(t.system);
    for (const workspace of [other, ws])
      await t.db.tenant(workspace, async (tx) => {
        const candidates: string[] = [];
        candidateIds.set(workspace, candidates);
        const c = await seedConnection(tx, 'slack');
        const run = await seedIngestRun(tx, c);
        const rows = workspace === ws ? sightings : [sightings[0] as (typeof sightings)[0]];
        for (const [i, [value, field, verified, redacted, team]] of rows.entries()) {
          const [member] = await tx.insert(schema.members).values({}).returning();
          if (!member) throw new Error('missing member');
          const [identity] = await tx
            .insert(schema.identities)
            .values({
              connectionId: c,
              sourceKind: 'slack',
              externalId: `u${i}`,
              memberId: member.id,
            })
            .returning();
          if (!identity) throw new Error('missing identity');
          // The candidate boundary deliberately includes unverified/redacted
          // addresses; only the caller's recheck excludes them from staff.
          if (team || ['ed@staff.example', 'fi@staff.example'].includes(value))
            candidates.push(identity.id);
          await tx.execute(sql`insert into observations(identity_id, ingest_run_id, field, value,
              value_norm, verified, observed_at, redacted_at)
            values (${identity.id}, ${run}, ${field}, ${value}, ${value}, ${verified}, now(),
              ${redacted ? sql`now()` : sql`null`})`);
        }
        // Plenty of community addresses, so a scan would show in the plan.
        if (!benchmark) return;
        await tx.execute(sql`with m as (insert into members(id)
            select gen_random_uuid() from generate_series(1, 2000) returning id),
          i as (insert into identities(connection_id, source_kind, external_id, member_id)
            select ${c}::uuid, 'slack', 'c-' || m.id, m.id from m returning id)
          insert into observations(identity_id, ingest_run_id, field, value, value_norm, verified, observed_at)
          select id, ${run}::uuid, 'email', id || '@community.example', id || '@community.example', true, now()
          from i`);
      });
    if (benchmark) await t.superuser.query('analyze');
  }, 120_000);
  afterAll(async () => t?.close());

  it('returns only this tenant’s candidate ids directly, before any RLS recheck', async () => {
    for (const [workspace, expected] of candidateIds) {
      const rows = await t.db.tenant(
        workspace,
        async (tx) =>
          (
            await tx.execute<{ id: string }>(sql`select id from
            public.team_email_candidates(array['staff.example', 'staff.example.']) c(id)
            order by id`)
          ).rows,
      );
      expect(rows).toEqual([...expected].sort().map((id) => ({ id })));
    }
  });

  it('agrees with the per-member test on every stored spelling', async () => {
    const rows = await t.db.tenant(
      ws,
      async (tx) =>
        (
          await tx.execute<{ value: string; correlated: boolean; grouped: boolean }>(sql`
          select o.value_norm as value,
            ${isTeamMemberSql(settings, sql`m.id`)} as correlated,
            ${isTeamMemberSetSql(settings, sql`m.id`)} as grouped
          from members m
          join identities i on i.member_id = m.id
          join observations o on o.identity_id = i.id
          where o.value_norm not like '%@community.example'`)
        ).rows,
    );
    expect(rows).toHaveLength(sightings.length);
    for (const [value, , , , team] of sightings) {
      const row = rows.find((r) => r.value === value);
      expect(row, value).toEqual({ value, correlated: team, grouped: team });
    }
  });

  it('rechecks withholding and newest-decides trust with loaded and ad hoc settings', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      await tx.execute(sql`update workspace_settings set team_domains = array['staff.example']`);
      const expected = new Map<string, boolean>();
      for (const [kind, config, flags, team] of [
        ['vanilla', {}, [true], false],
        ['vanilla', { trustEmailConfirmed: true }, [true], true],
        ['slack', { connector: 'slack-export' }, [true, false], false],
        ['slack', { connector: 'slack-export' }, [false, true], true],
        ['slack', {}, [true, false], false],
        ['slack', { connector: 'slack' }, [true, false], true],
      ] as const) {
        const [connection] = await tx
          .insert(schema.connections)
          .values({ kind, name: `${kind}-${expected.size}`, config })
          .returning();
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!connection || !member) throw new Error('missing fixture');
        const run = await seedIngestRun(tx, connection.id);
        const [identity] = await tx
          .insert(schema.identities)
          .values({
            connectionId: connection.id,
            sourceKind: kind,
            externalId: `u${expected.size}`,
            memberId: member.id,
          })
          .returning();
        if (!identity) throw new Error('missing identity');
        for (const field of ['email', 'commit_email'] as const)
          for (const [index, verified] of flags.entries())
            await tx.insert(schema.observations).values({
              identityId: identity.id,
              ingestRunId: run,
              field,
              value: 'ada@STAFF。example.',
              valueNorm: 'ada@STAFF。example.',
              verified,
              observedAt: new Date(`2026-01-0${index + 1}T00:00:00Z`),
            });
        expected.set(member.id, team);
      }
      // Even when both fields and multiple runs of verification match, the
      // definer must hand the RLS recheck only one candidate per identity.
      const candidates = await tx.execute<{ id: string }>(sql`
        select id from public.team_email_candidates(array['staff.example.']) c(id)`);
      expect(candidates.rows).toHaveLength(expected.size);
      expect(new Set(candidates.rows.map((row) => row.id)).size).toBe(expected.size);
      for (const reading of [settings, await getWorkspaceSettings(tx)]) {
        const { rows } = await tx.execute<{
          id: string;
          correlated: boolean;
          grouped: boolean;
        }>(sql`
          select m.id, ${isTeamMemberSql(reading)} as correlated,
            ${isTeamMemberSetSql(reading)} as grouped from members m`);
        expect(rows).toHaveLength(expected.size);
        for (const row of rows)
          expect(row).toEqual({
            id: row.id,
            correlated: expected.get(row.id),
            grouped: expected.get(row.id),
          });
      }
    });
  });

  it.skipIf(!benchmark)(
    'reads only the candidates’ observations, not the workspace’s',
    async () => {
      type Plan = {
        'Node Type': string;
        'Relation Name'?: string;
        'Actual Rows': number;
        'Actual Loops': number;
        'Rows Removed by Filter'?: number;
        Plans?: Plan[];
      };
      const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
      const plan = await t.db.tenant(ws, async (tx) => {
        const { rows } = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain (analyze, format json)
          select count(*) from members m where ${isTeamMemberSetSql(settings, sql`m.id`)}`,
        );
        return rows[0]?.['QUERY PLAN'][0]?.Plan as Plan;
      });
      const reads = nodes(plan).filter((n) => n['Relation Name'] === 'observations');
      expect(reads.length).toBeGreaterThan(0);
      for (const n of reads) {
        expect(n['Node Type']).not.toBe('Seq Scan');
        expect(
          (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'],
        ).toBeLessThanOrEqual(sightings.length);
      }
      // A SECURITY DEFINER body is opaque to the caller's EXPLAIN. Inspect the
      // stored body as its real owner too, so a hidden full scan cannot pass.
      const { rows } = await t.pool.query<{ prosrc: string }>(
        "select prosrc from pg_proc where oid = 'public.team_email_candidates(text[])'::regprocedure",
      );
      const body = rows[0]?.prosrc;
      if (!body) throw new Error('missing candidate body');
      const client = await t.pool.connect();
      try {
        await client.query('begin');
        await client.query('set local role ocmgr_member_search');
        await client.query('set local search_path = pg_catalog, pg_temp');
        await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
        const inner = await client.query(
          `explain (analyze, format json) ${body.replace(/\bdomains\b/g, '$1::text[]')}`,
          [['staff.example', 'staff.example.']],
        );
        const lookup = nodes(inner.rows[0]['QUERY PLAN'][0].Plan);
        expect(JSON.stringify(lookup)).toContain('observations_team_domain_idx');
        expect(
          lookup
            .filter((n) => n['Relation Name'] === 'observations')
            .some((n) => n['Node Type'] === 'Seq Scan'),
        ).toBe(false);
      } finally {
        await client.query('rollback');
        client.release();
      }
    },
  );

  it('is not callable by the analyst and answers nothing without a workspace', async () => {
    await expect(
      t.db.analyst(ws, (tx) =>
        tx.execute(sql`select * from public.team_email_candidates(array['staff.example'])`),
      ),
    ).rejects.toThrow();
    // A fresh session distinguishes an unset GUC from an empty one, and runs
    // the entry point with app privileges rather than as a superuser.
    const client = new pg.Client({ connectionString: t.url });
    await client.connect();
    try {
      await client.query('set role ocmgr_app');
      const call =
        "select count(*)::int as n from public.team_email_candidates(array['staff.example'])";
      expect((await client.query(call)).rows).toEqual([{ n: 0 }]);
      await client.query("select set_config('app.workspace_id', '', false)");
      expect((await client.query(call)).rows).toEqual([{ n: 0 }]);
    } finally {
      await client.end();
    }
  });

  it('has only the intended owner, grants, return type and observation columns', async () => {
    const { rows } = await t.pool.query(`select p.prosecdef, p.provolatile, p.proconfig,
      p.prorettype::regtype::text as result_type, p.proretset, r.rolname,
      r.rolcanlogin, r.rolsuper, r.rolbypassrls,
      pg_has_role(current_user, r.oid, 'USAGE') as owner_inherits,
      pg_has_role('ocmgr_app', r.oid, 'MEMBER') as app_member,
      has_function_privilege('ocmgr_app', p.oid, 'EXECUTE') as app_execute,
      has_function_privilege('ocmgr_redactor', p.oid, 'EXECUTE') as redactor_execute,
      has_function_privilege('ocmgr_analyst', p.oid, 'EXECUTE') as analyst_execute,
      exists(select 1 from aclexplode(p.proacl) a where a.grantee = 0
        and a.privilege_type = 'EXECUTE') as public_execute
      from pg_proc p join pg_roles r on r.oid = p.proowner
      where p.oid = 'public.team_email_candidates(text[])'::regprocedure`);
    expect(rows).toEqual([
      {
        prosecdef: true,
        provolatile: 's',
        proconfig: ['search_path=pg_catalog, pg_temp'],
        result_type: 'uuid',
        proretset: true,
        rolname: 'ocmgr_member_search',
        rolcanlogin: false,
        rolsuper: false,
        rolbypassrls: false,
        owner_inherits: false,
        app_member: false,
        app_execute: true,
        redactor_execute: true,
        analyst_execute: false,
        public_execute: false,
      },
    ]);
    const columns = await t.pool.query(`select attname from pg_attribute
      where attrelid = 'public.observations'::regclass and attnum > 0 and not attisdropped
        and has_column_privilege('ocmgr_member_search', attrelid, attnum, 'SELECT')
      order by attname`);
    expect(columns.rows.map((row) => row.attname)).toEqual([
      'field',
      'identity_id',
      'value_norm',
      'workspace_id',
    ]);
    const privileges = await t.pool.query(`select
      has_table_privilege('ocmgr_member_search', 'public.observations', 'INSERT,UPDATE,DELETE') as writes,
      has_schema_privilege('ocmgr_member_search', 'public', 'CREATE') as creates`);
    expect(privileges.rows).toEqual([{ writes: false, creates: false }]);
  });
});
