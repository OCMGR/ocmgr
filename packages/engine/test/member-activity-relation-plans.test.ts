import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TenantTx } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listMembers } from '../src/members-list.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
const settings = sql`select current_setting('jit') jit,current_setting('enable_nestloop') nestloop`;
const tables = ['members', 'identities', 'activity_events', 'member_profiles'];
interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((sum, c) => sum + work(c), 0);

describe.skipIf(databaseUrl() === null)('member aggregate relation statistics', () => {
  let t: TestDatabase;
  const results: unknown[] = [];
  async function seed(size = 1000, events = 5) {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      await tx.execute(sql`with seeded as(insert into members(id)select gen_random_uuid()from generate_series(1,${size})returning id)
        insert into identities(connection_id,source_kind,external_id,member_id)select ${conn}::uuid,'github',id::text,id from seeded`);
      await tx.execute(
        sql`insert into member_profiles(member_id,attrs)select id,jsonb_build_object('name',case when row_number()over(order by id)<=10 then 'Selected' else 'Other' end)from members`,
      );
      await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
        select ${conn}::uuid,id::text||':'||n,id,'comment',now()-n*interval '1 hour' from identities cross join generate_series(1,${events})n`);
    });
    return ws;
  }
  async function mixedWorkspace() {
    await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
    const ws = await seed();
    await t.superuser.query('analyze members');
    return ws;
  }
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      tables.map((table) => `alter table ${table} set(autovacuum_enabled=false)`).join(';'),
    );
    await seed();
  });
  afterAll(async () => {
    await t?.close();
    if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1')
      writeFileSync(
        join(tmpdir(), 'ocmgr-member-activity-relation-performance.json'),
        JSON.stringify(results, null, 2),
      );
  });
  it.each(['current', 'all stale', 'members current'] as const)(
    'bounds broad/narrow/empty pages with %s statistics',
    async (state) => {
      await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
      const ws = await seed();
      if (state === 'current')
        await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
      if (state === 'members current') {
        await t.superuser.query('analyze members');
      }
      const ids = await t.db.tenant(ws, async (tx) =>
        (await tx.execute<{ id: string }>(sql`select id from members order by id`)).rows.map(
          (r) => r.id,
        ),
      );
      // One transaction per page: a transaction shares its estimates,
      // and each page here asserts what it probes on its own.
      for (const sort of ['most_active', 'impact'] as const)
        for (const query of [undefined, 'Selected', 'Absent']) {
          await t.db.tenant(ws, async (tx) => {
            await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
            const capture = vi.spyOn(tx, 'execute');
            const start = performance.now();
            const result = await listMembers(tx, {
              sort,
              ...(query === undefined ? {} : { query }),
              include: ['activity'],
              limit: 5,
            });
            const ms = performance.now() - start;
            const queries = capture.mock.calls.map(([q]) => q);
            capture.mockRestore();
            expect(result.total).toBe(query === 'Absent' ? 0 : query ? 10 : 1000);
            expect(result.members.map((r) => r.memberId)).toEqual(
              query === 'Absent' ? [] : ids.slice(0, 5),
            );
            expect(result.members.every((r) => r.activityCount === 5)).toBe(true);
            expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
            if (state === 'members current')
              expect(queries.some((q) => text(q).includes('member_activity_sample'))).toBe(
                query !== 'Absent',
              );
            const page = queries.find((q) => text(q).includes('picked as materialized'));
            if (!page || typeof page === 'string') throw Error('Missing page');
            const recovery = queries.some((q) =>
              text(q).includes("set_config('enable_nestloop','off'"),
            );
            if (benchmark) {
              if (recovery) await tx.execute(sql`set local jit=off;set local enable_nestloop=off`);
              const plan = await tx.execute<{
                'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
              }>(sql`explain(analyze,buffers,format json) ${page}`);
              const root = plan.rows[0]?.['QUERY PLAN'][0];
              if (!root) throw Error('Missing plan');
              expect(work(root.Plan)).toBeLessThan(250000);
              results.push({
                state,
                sort,
                query: query ?? 'all',
                ms,
                planMs: root['Execution Time'],
                work: work(root.Plan),
              });
              await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
            }
            if (result.nextCursor) {
              const next = await listMembers(tx, {
                sort,
                ...(query === undefined ? {} : { query }),
                include: ['activity'],
                limit: 5,
                cursor: result.nextCursor,
              });
              expect(next.members.map((r) => r.memberId)).toEqual(ids.slice(5, 10));
              expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
            }
          });
        }
    },
  );
  it.each([
    ['on', 'on'],
    ['on', 'off'],
    ['off', 'on'],
    ['off', 'off'],
  ] as const)('restores mixed-statistics jit=%s/nestloop=%s', async (jit, nestloop) => {
    const mixed = await mixedWorkspace();
    await t.db.tenant(mixed, async (tx) => {
      await tx.execute(
        sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
      );
      const ids = (
        await tx.execute<{ id: string }>(sql`select id from members order by id limit 1`)
      ).rows.map((r) => r.id);
      for (const sort of ['most_active', 'impact'] as const) {
        expect(
          (await listMembers(tx, { sort, memberIds: ids })).members.map((r) => r.memberId),
        ).toEqual(ids);
        expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
      }
    });
  });
  it('preserves page SQL failure and rolls back caller settings with the savepoint', async () => {
    const mixed = await mixedWorkspace();
    await t.db.tenant(mixed, async (tx) => {
      await tx.execute(sql`set local jit=on;set local enable_nestloop=on`);
      await expect(
        tx.transaction(async (inner) => {
          const tenant = Object.assign(inner, { workspaceId: mixed }) as TenantTx;
          const broken = new Proxy(tenant, {
            get(target, key, receiver) {
              if (key === 'execute')
                return (q: string | SQLWrapper) =>
                  target.execute(text(q).includes('picked as materialized') ? sql`select 1/0` : q);
              return Reflect.get(target, key, receiver);
            },
          });
          await listMembers(broken, { sort: 'most_active' });
        }),
      ).rejects.toMatchObject({ cause: { code: '22012' } });
      expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
      expect((await listMembers(tx, { sort: 'impact' })).total).toBe(1000);
    });
  });
  it.each([0, 1])('retains default plans for a genuinely tiny %i-member tenant', async (count) => {
    const ws = await seed(count, 0);
    await t.db.tenant(ws, async (tx) => {
      const capture = vi.spyOn(tx, 'execute');
      const result = await listMembers(tx, { sort: 'most_active' });
      const queries = capture.mock.calls.map(([q]) => text(q));
      capture.mockRestore();
      expect(result.total).toBe(count);
      expect(queries.some((q) => q.includes('set_config('))).toBe(false);
      expect(queries.some((q) => q.includes('member_activity_sample'))).toBe(count === 1);
    });
  });
});
