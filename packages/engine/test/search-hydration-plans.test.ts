import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import {
  asAppRoleWithoutTenant,
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { searchMembers } from '../src/query.js';
import { encodeCursor } from '../src/query-helpers.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

interface Plan {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: Plan[];
}
function rowsRead(plan: Plan, relation: string): number {
  return (
    (plan['Relation Name'] === relation
      ? (plan['Actual Rows'] + (plan['Rows Removed by Filter'] ?? 0)) * plan['Actual Loops']
      : 0) + (plan.Plans ?? []).reduce((sum, child) => sum + rowsRead(child, relation), 0)
  );
}
function text(query: string | SQLWrapper): string {
  return typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql;
}
it.skipIf(databaseUrl() === null)(
  'bounds maximum search hydration while preserving cursors, offsets, missing profiles and identity aggregates',
  async () => {
    const t = await freshDatabase();
    const size = 3000;
    try {
      await t.superuser.query(
        'alter table members set(autovacuum_enabled=false); alter table identities set(autovacuum_enabled=false); alter table member_profiles set(autovacuum_enabled=false)',
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        const ids = await t.db.tenant(ws, async (tx) => {
          const conn = await seedConnection(tx);
          await tx.execute(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1,${size})`,
          );
          const own = (
            await tx.execute<{ id: string }>(sql`select id from members order by id`)
          ).rows.map((r) => r.id);
          const last = own.at(-1);
          if (!last) throw Error('Missing member');
          await tx.execute(sql`insert into member_profiles(member_id,attrs)
          select id,jsonb_build_object('name','Person','company','Acme','email','private@example.test') from members where id<>${last}::uuid`);
          await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id,first_seen,last_seen)
          select ${conn}::uuid,'github',id::text||':'||n,id,'2026-01-01'::timestamptz+n*interval '1 hour',
          '2026-09-01'::timestamptz+n*interval '1 hour' from members cross join generate_series(1,2)n where id<>${last}::uuid`);
          return own;
        });
        return { ws, ids };
      };
      const current = await seed();
      await t.superuser.query('analyze members; analyze identities; analyze member_profiles');
      const unseen = await seed();
      for (const fixture of [current, unseen])
        await t.db.tenant(fixture.ws, async (tx) => {
          const capture = vi.spyOn(tx, 'execute');
          const first = await searchMembers(tx, { limit: 1000 });
          const queries = capture.mock.calls.map(([q]) => q);
          capture.mockRestore();
          expect(first.limit).toBe(200);
          expect(first.total).toBe(size);
          expect(first.members.map((m) => m.memberId)).toEqual(fixture.ids.slice(0, 200));
          expect(
            first.members.every(
              (m) =>
                m.identityCount === 2 &&
                m.sources.join() === 'github' &&
                m.firstSeen === '2026-01-01T01:00:00.000Z',
            ),
          ).toBe(true);
          expect(JSON.stringify(first)).not.toContain('private@example.test');
          const pageQuery = queries.find((q) => text(q).includes('from page m'));
          if (!pageQuery || typeof pageQuery === 'string') throw Error('Missing page query');
          if (benchmark) {
            const plan = (
              await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain(analyze,buffers,format json) ${pageQuery.getSQL()}`,
              )
            ).rows[0]?.['QUERY PLAN'][0]?.Plan;
            if (!plan) throw Error('Missing plan');
            expect(rowsRead(plan, 'identities')).toBeLessThanOrEqual(402);
            expect(rowsRead(plan, 'member_profiles')).toBeLessThanOrEqual(402);
          }
          if (!first.nextCursor) throw Error('Missing next cursor');
          const second = await searchMembers(tx, { limit: 200, cursor: first.nextCursor });
          expect(second.members.map((m) => m.memberId)).toEqual(fixture.ids.slice(200, 400));
          const late = await searchMembers(tx, { limit: 200, cursor: encodeCursor(size - 200) });
          expect(late.members.map((m) => m.memberId)).toEqual(fixture.ids.slice(-200));
          expect(late.nextCursor).toBeUndefined();
          expect(late.members.at(-1)).toMatchObject({
            memberId: fixture.ids.at(-1),
            identityCount: 0,
            sources: [],
          });
          expect(late.members.at(-1)?.name).toBeUndefined();
          const filtered = await searchMembers(tx, {
            company: 'Acme',
            limit: 200,
            cursor: encodeCursor(size - 201),
          });
          expect(filtered.total).toBe(size - 1);
          expect(filtered.members.map((m) => m.memberId)).toEqual(fixture.ids.slice(-201, -1));
          expect((await searchMembers(tx, { query: 'Absent' })).members).toEqual([]);
        });
    } finally {
      await t.close();
    }
  },
  60000,
);

it.skipIf(databaseUrl() === null)(
  'isolates search candidates and uses every GIN arm as the actual non-superuser definer',
  async () => {
    const t = await freshDatabase();
    const size = benchmark ? 35000 : 6000;
    try {
      const fixtures: { ws: string; ids: string[] }[] = [];
      for (let tenant = 0; tenant < 2; tenant++) {
        const ws = await seedWorkspace(t.system);
        const ids = await t.db.tenant(ws, async (tx) => {
          // Populating the benchmark also builds four GIN indexes per row.
          if (benchmark) await tx.execute(sql`set local statement_timeout = '120s'`);
          await tx.execute(sql`insert into members(id)
            select gen_random_uuid() from generate_series(1,${size})`);
          await tx.execute(sql`insert into member_profiles(member_id, attrs)
            select id, jsonb_build_object('name', 'Person ' || id, 'handle', 'user-' || id,
              'email', jsonb_build_array(id || '@example.test')) from members`);
          const selected = (
            await tx.execute<{ id: string }>(sql`select id from members order by id limit 6`)
          ).rows.map((r) => r.id);
          for (const [n, id] of selected.entries()) {
            const attrs = [
              { company: 'quartzneedle' },
              { name: 'prefixquartzneedlesuffix' },
              { handle: ['prefixquartzneedlesuffix'] },
              { email: ['quartzneedle@example.test'] },
              {},
              {},
            ][n];
            const why =
              n >= 4
                ? {
                    handle: {
                      considered: [
                        {
                          value: 'prefixquartzneedlesuffix',
                          lost_on: n === 4 ? 'priority' : 'source_cleared',
                        },
                      ],
                    },
                  }
                : {};
            await tx.execute(sql`update member_profiles
              set attrs=${JSON.stringify(attrs)}::jsonb, why=${JSON.stringify(why)}::jsonb
              where member_id=${id}::uuid`);
          }
          return selected.slice(0, 5);
        });
        fixtures.push({ ws, ids });
      }
      // Flush GIN pending lists and collect statistics, without disabling scans.
      await t.superuser.query('vacuum analyze public.member_profiles');
      const signature = 'public.member_search_candidates(text,text,text,text,text)';
      const metadata = await t.pool.query(
        `select p.prosrc, p.prosecdef, p.provolatile,
        p.proconfig, r.rolname, r.rolcanlogin, r.rolsuper, r.rolbypassrls,
        has_function_privilege('ocmgr_app', p.oid, 'EXECUTE') as app_execute,
        exists(select 1 from aclexplode(p.proacl) acl where acl.grantee=0
          and acl.privilege_type='EXECUTE') as public_execute,
        pg_has_role('ocmgr_app', r.oid, 'MEMBER') as app_member,
        pg_has_role(current_user, r.oid, 'USAGE') as owner_inherits
        from pg_proc p join pg_roles r on r.oid=p.proowner where p.oid=$1::regprocedure`,
        [signature],
      );
      expect(metadata.rows[0]).toMatchObject({
        prosecdef: true,
        provolatile: 's',
        proconfig: ['search_path=pg_catalog, pg_temp'],
        rolname: 'ocmgr_member_search',
        rolcanlogin: false,
        rolsuper: false,
        rolbypassrls: false,
        app_execute: true,
        public_execute: false,
        app_member: false,
        owner_inherits: false,
      });
      const source: unknown = metadata.rows[0]?.prosrc;
      if (typeof source !== 'string') throw new Error('missing function body');
      const body = source
        .replace(/\bq\b/g, '$1')
        .replace(/\bcontains_pattern\b/g, '$2')
        .replace(/\bemail_element_pattern\b/g, '$3')
        .replace(/\bemail_exact_pattern\b/g, '$4')
        .replace(/\bconsidered_pattern\b/g, '$5::text');
      const args = [
        'quartzneedle',
        '%quartzneedle%',
        '%"quartzneedle@example.test"%',
        'quartzneedle@example.test',
        '%quartzneedle%',
      ];
      const call = sql`select distinct id from public.member_search_candidates(
        ${args[0]}::text, ${args[1]}::text, ${args[2]}::text, ${args[3]}::text, ${args[4]}::text) c(id) order by id`;
      for (const fixture of fixtures) {
        await t.db.tenant(fixture.ws, async (tx) => {
          expect((await tx.execute<{ id: string }>(call)).rows.map((r) => r.id)).toEqual(
            [...fixture.ids].sort(),
          );
          const currentOnly = await tx.execute<{
            id: string;
          }>(sql`select distinct id from public.member_search_candidates(
            ${args[0]}::text, ${args[1]}::text, ${args[2]}::text, ${args[3]}::text) c(id) order by id`);
          expect(currentOnly.rows.map((r) => r.id)).toEqual(fixture.ids.slice(0, 4).sort());
          // Even arbitrary patterns cannot select another tenant.
          const all = await tx.execute<{ id: string }>(sql`select distinct id
            from public.member_search_candidates('', '%', '%', '%') c(id)`);
          const own = (await tx.execute<{ id: string }>(sql`select id from members`)).rows;
          // Members with no name, handle or email and an empty vector match no
          // arm, so the candidates are a subset of this tenant, never a superset.
          const mine = new Set(own.map((r) => r.id));
          expect(all.rows.length).toBeGreaterThan(0);
          expect(all.rows.filter((r) => !mine.has(r.id))).toEqual([]);
        });
        const client = await t.pool.connect();
        try {
          await client.query('begin');
          await client.query('set local role ocmgr_member_search');
          await client.query("select set_config('app.workspace_id', $1, true)", [fixture.ws]);
          await client.query('set local search_path=pg_catalog');
          // EXPLAIN the stored function body under its actual owner, not a
          // superuser approximation that would hide a FORCE RLS regression.
          const plan = await client.query(`explain(analyze,buffers,format json) ${body}`, args);
          const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
          expect(root).toBeDefined();
          const serialized = JSON.stringify(root);
          for (const index of [
            'search',
            'name_trgm',
            'handle_trgm',
            'email_trgm',
            'considered_handle_trgm',
          ])
            expect(serialized, index).toContain(`member_profiles_${index}_idx`);
          expect(serialized).toContain('Bitmap Index Scan');
          const actual = await client.query(body, args);
          expect(
            [...new Set(actual.rows.map((r: { member_id: string }) => r.member_id))].sort(),
          ).toEqual([...fixture.ids].sort());
          if (benchmark) {
            expect(
              (root['Shared Hit Blocks'] ?? 0) + (root['Shared Read Blocks'] ?? 0),
            ).toBeLessThan(2000);
          }
        } finally {
          await client.query('rollback');
          client.release();
        }
      }
      const compiledCall = new PgDialect().sqlToQuery(call);
      await asAppRoleWithoutTenant(t.pool, async (client) => {
        expect((await client.query(compiledCall.sql, compiledCall.params)).rows).toEqual([]);
        await client.query("select set_config('app.workspace_id', '', true)");
        expect((await client.query(compiledCall.sql, compiledCall.params)).rows).toEqual([]);
      });
      // Login/migration owner must still see no profiles without a tenant.
      expect((await t.pool.query('select member_id from public.member_profiles')).rows).toEqual([]);
      const privileges = await t.pool.query(`select
        has_table_privilege('ocmgr_member_search','public.members','SELECT') as members,
        has_table_privilege('ocmgr_member_search','public.member_profiles','INSERT') as insert,
        has_table_privilege('ocmgr_member_search','public.member_profiles','UPDATE') as update,
        has_table_privilege('ocmgr_member_search','public.member_profiles','DELETE') as delete,
        has_column_privilege('ocmgr_member_search','public.member_profiles','updated_at','SELECT') as updated,
        has_schema_privilege('ocmgr_member_search','public','CREATE') as create`);
      expect(privileges.rows).toEqual([
        {
          members: false,
          insert: false,
          update: false,
          delete: false,
          updated: false,
          create: false,
        },
      ]);
    } finally {
      await t.close();
    }
  },
  benchmark ? 300000 : 120000,
);
