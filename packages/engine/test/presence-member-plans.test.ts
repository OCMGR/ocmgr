import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { listPresence } from '../src/presence.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

interface Plan {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
}
function totalWork(plan: Plan): number {
  return (
    (plan['Actual Rows'] +
      (plan['Rows Removed by Filter'] ?? 0) +
      (plan['Rows Removed by Join Filter'] ?? 0)) *
      plan['Actual Loops'] +
    (plan.Plans ?? []).reduce((sum, child) => sum + totalWork(child), 0)
  );
}
function memberRows(plan: Plan): number {
  return (
    (plan['Relation Name'] === 'members'
      ? (plan['Actual Rows'] + (plan['Rows Removed by Filter'] ?? 0)) * plan['Actual Loops']
      : 0) + (plan.Plans ?? []).reduce((sum, child) => sum + memberRows(child), 0)
  );
}
function text(q: string | SQLWrapper): string {
  return typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
}
it.skipIf(databaseUrl() === null)(
  'bounds stale single-member presence without changing broad plans, day deduplication, contribution or team filters',
  async () => {
    const t = await freshDatabase();
    const size = 2500;
    const reports: unknown[] = [];
    try {
      await t.superuser.query(
        'alter table members set(autovacuum_enabled=false);alter table identities set(autovacuum_enabled=false);alter table member_profiles set(autovacuum_enabled=false);alter table presence_days set(autovacuum_enabled=false);alter table activity_events set(autovacuum_enabled=false)',
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        const fixture = await t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx);
          const otherConnection = await seedConnection(tx);
          await tx.execute(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1,${size})`,
          );
          await tx.execute(
            sql`insert into member_profiles(member_id,attrs) select id,jsonb_build_object('name','Person') from members`,
          );
          await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
          select case when n=1 then ${connection}::uuid else ${otherConnection}::uuid end,'github',id::text||':'||n,id from members cross join generate_series(1,2)n`);
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
          select connection_id,id::text||':'||kind,id,kind,'2026-09-01T00:00:00Z' from identities cross join(values('comment'),('joined'))k(kind)`);
          const [member, teamMember] = (
            await tx.execute<{ id: string }>(sql`select id from members order by id desc limit 2`)
          ).rows;
          if (!member || !teamMember) throw Error('Missing members');
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
            select connection_id,id::text||':old:'||n,id,'comment','2010-01-01'::timestamptz+n*interval '1 minute'
            from identities cross join generate_series(1,${benchmark ? 1000 : 20})n
            where member_id=${member.id}::uuid`);
          const [tag] = await tx
            .insert(schema.tags)
            .values({ name: 'team' })
            .returning({ id: schema.tags.id });
          if (!tag) throw Error('Missing tag');
          await tx.insert(schema.memberTags).values({ tagId: tag.id, memberId: teamMember.id });
          return { ws, connection, member: member.id, teamMember: teamMember.id };
        });
        // Fixture loading bypasses the independently tested presence write guard.
        await t.superuser.query(
          "insert into presence_days(workspace_id,connection_id,identity_id,day,basis) select workspace_id,connection_id,id,day::date,'daily_active' from identities cross join(values('2026-09-01'),('2026-09-02'))d(day) where workspace_id=$1",
          [ws],
        );
        await t.superuser.query(
          "insert into presence_days(workspace_id,connection_id,identity_id,day,basis) select workspace_id,connection_id,id,'2010-01-01'::date+n,'daily_active' from identities cross join generate_series(1,$3::int)n where workspace_id=$1 and member_id=$2",
          [ws, fixture.member, benchmark ? 1000 : 20],
        );
        await t.superuser.query(
          "insert into presence_days(workspace_id,connection_id,identity_id,day,basis,first_at,last_at,redacted_at) select workspace_id,connection_id,id,'2026-09-02','event','2026-09-02','2026-09-02',now() from identities where workspace_id=$1 and member_id=$2",
          [ws, fixture.member],
        );
        return fixture;
      };
      const tables = [
        'members',
        'identities',
        'member_profiles',
        'presence_days',
        'activity_events',
      ];
      await seed();
      for (const [state, stale] of [
        ['healthy', []],
        ['all stale', tables],
        ['identities stale', ['identities']],
        ['presence stale', ['presence_days']],
        ['activities stale', ['activity_events']],
        ['reanalyzed', []],
      ] as const) {
        await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
        const fixture = await seed();
        const current = tables.filter((table) => !(stale as readonly string[]).includes(table));
        if (current.length)
          await t.superuser.query(current.map((table) => `analyze ${table}`).join(';'));
        const recovered = stale.length > 0;
        await t.db.tenant(fixture.ws, async (tx) => {
          const window = { from: '2026-09-01', to: '2026-09-02' };
          const capture = vi.spyOn(tx, 'execute');
          const own = await listPresence(tx, { ...window, memberId: fixture.member });
          const queries = capture.mock.calls.map(([q]) => q);
          capture.mockRestore();
          expect(own.days).toHaveLength(4);
          expect(own.days.every((d) => d.daysVisited === 2 && d.contributions === 1)).toBe(true);
          expect(own.days.every((d) => d.bases.join() === 'daily_active')).toBe(true);
          expect(own.perDay).toEqual([
            { day: '2026-09-01', members: 1 },
            { day: '2026-09-02', members: 1 },
          ]);
          const page = queries.find((q) => text(q).includes('select s.*,'));
          if (!page || typeof page === 'string') throw Error('Missing query');
          expect(text(page).includes('select m.* from members m')).toBe(recovered);
          // Evaluate with the same settings the function uses, then let transaction
          // rollback/commit restore these local test settings.
          if (recovered)
            await tx.execute(
              sql`select set_config('enable_nestloop','off',true),set_config('jit','off',true)`,
            );
          const plan = (
            await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
              sql`explain(analyze,buffers,format json) ${page.getSQL()}`,
            )
          ).rows[0]?.['QUERY PLAN'][0];
          const root = plan?.Plan;
          if (!root) throw Error('Missing plan');
          if (benchmark) {
            reports.push({ state, plan });
            expect(totalWork(root)).toBeLessThan(1000);
            expect(root['Shared Hit Blocks'] + root['Shared Read Blocks']).toBeLessThan(500);
            expect(memberRows(root)).toBeLessThan(size * 4);
          }
          await tx.execute(
            sql`select set_config('enable_nestloop','on',true),set_config('jit','on',true)`,
          );
          const connection = await listPresence(tx, {
            ...window,
            memberId: fixture.member,
            connectionId: fixture.connection,
            limit: 1,
          });
          expect(connection.days).toHaveLength(1);
          if (!connection.nextCursor) throw Error('Missing cursor');
          const next = await listPresence(tx, {
            ...window,
            memberId: fixture.member,
            connectionId: fixture.connection,
            limit: 1,
            cursor: connection.nextCursor,
          });
          expect(next.days).toHaveLength(1);
          expect(next.days[0]?.day).not.toBe(connection.days[0]?.day);
          expect(next.perDay).toBeUndefined();
          expect(
            (await listPresence(tx, { ...window, memberId: fixture.member, quiet: true })).days,
          ).toEqual([]);
          expect(
            (await listPresence(tx, { ...window, memberId: fixture.member, minDays: 3 })).days,
          ).toEqual([]);
          expect(
            (await listPresence(tx, { ...window, memberId: fixture.teamMember })).days,
          ).toEqual([]);
          expect(
            (await listPresence(tx, { ...window, memberId: fixture.teamMember, includeTeam: true }))
              .days,
          ).toHaveLength(4);
          const broadCapture = vi.spyOn(tx, 'execute');
          const broad = await listPresence(tx, { ...window, connectionId: fixture.connection });
          const broadQueries = broadCapture.mock.calls.map(([q]) => text(q));
          broadCapture.mockRestore();
          expect(broad.perDay).toEqual([
            { day: '2026-09-01', members: size - 1 },
            { day: '2026-09-02', members: size - 1 },
          ]);
          expect(broadQueries.some((q) => q.includes('select m.* from members m'))).toBe(false);
        });
      }
    } finally {
      if (benchmark)
        writeFileSync(join(tmpdir(), 'ocmgr-presence-member-plans.json'), JSON.stringify(reports));
      await t.close();
    }
  },
  60000,
);
