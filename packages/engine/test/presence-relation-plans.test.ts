/** DATABASE_PERFORMANCE_BENCHMARK=1 records the 1,200-member matrix in TMPDIR. */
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
import { listPresence } from '../src/presence.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const window = { from: '2026-09-01', to: '2026-09-02' };
const presence = (tx: TenantTx) => listPresence(tx, { ...window, limit: 100 });

const tables = [
  'members',
  'identities',
  'activity_events',
  'member_profiles',
  'presence_days',
] as const;
const size = 1200;
function text(q: string | SQLWrapper): string {
  return typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
}
interface Plan {
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
function work(p: Plan): number {
  return (
    (p['Actual Rows'] +
      (p['Rows Removed by Filter'] ?? 0) +
      (p['Rows Removed by Join Filter'] ?? 0)) *
      p['Actual Loops'] +
    (p.Plans ?? []).reduce((sum, child) => sum + work(child), 0)
  );
}

function profileWork(p: Plan): number {
  return (
    (p['Relation Name'] === 'member_profiles'
      ? (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops']
      : 0) + (p.Plans ?? []).reduce((sum, c) => sum + profileWork(c), 0)
  );
}
describe.skipIf(databaseUrl() === null)(
  'presence with independently stale relation statistics',
  () => {
    let t: TestDatabase;
    const measurements: { name: string; elapsed: number; planMs?: number; work?: number }[] = [];
    async function seed(count = size): Promise<string> {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const conn = await seedConnection(tx);
        await tx.execute(
          sql`insert into members(id) select gen_random_uuid() from generate_series(1,${count})`,
        );
        await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
        select ${conn}::uuid,'github',m.id::text||':'||n,m.id from members m cross join generate_series(1,2)n`);
        await tx.execute(sql`insert into member_profiles(member_id,attrs) select id,
        jsonb_build_object('name','Person','email','private@example.test','location_city','London','location_country','United Kingdom') from members where id<>(select id from members order by id limit 1)`);
        await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
        select connection_id,id::text,id,'comment','2026-09-01T00:00:00Z'::timestamptz from identities`);
      });
      await t.superuser.query(
        "insert into presence_days(workspace_id,connection_id,identity_id,day,basis) select workspace_id,connection_id,id,day::date,'daily_active' from identities cross join(values('2026-09-01'),('2026-09-02'))d(day) where workspace_id=$1",
        [ws],
      );
      return ws;
    }
    beforeAll(async () => {
      t = await freshDatabase();
      await t.superuser.query(
        tables.map((table) => `alter table ${table} set(autovacuum_enabled=false)`).join(';'),
      );
      await seed();
      await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
    });
    afterAll(async () => {
      await t?.close();
      if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1')
        writeFileSync(
          join(tmpdir(), 'ocmgr-presence-relation-performance.json'),
          JSON.stringify(measurements, null, 2),
        );
    });

    it.each([
      ['healthy', []],
      ['all stale', [...tables]],
      ['members current', ['identities', 'activity_events', 'member_profiles', 'presence_days']],
      ['identities and profiles stale', ['identities', 'member_profiles']],
      ['activities and profiles stale', ['activity_events', 'member_profiles']],
      ['identities stale', ['identities']],
      ['activities stale', ['activity_events']],
      ['presence stale', ['presence_days']],
      ['profiles stale', ['member_profiles']],
    ] as const)('bounds actual presence work when %s', async (name, stale) => {
      await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
      const ws = await seed();
      const current = tables.filter((table) => !(stale as readonly string[]).includes(table));
      if (current.length)
        await t.superuser.query(current.map((table) => `analyze ${table}`).join(';'));
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const start = performance.now();
        const result = await presence(tx);
        const elapsed = performance.now() - start;
        const queries = capture.mock.calls.map(([q]) => q);
        capture.mockRestore();
        const recovery = queries.some((q) =>
          text(q).includes("set_config('enable_nestloop','off'"),
        );
        expect(recovery).toBe(name !== 'healthy' && name !== 'profiles stale');
        expect(result.days).toHaveLength(100);
        expect(result.days.every((d) => d.daysVisited === 2 && d.contributions === 2)).toBe(true);
        expect(result.perDay).toEqual([
          { day: '2026-09-01', members: size },
          { day: '2026-09-02', members: size },
        ]);
        expect(JSON.stringify(result)).not.toContain('private@example.test');
        // Page and chart must share the daily activity and presence read.
        expect(queries.filter((q) => text(q).includes('with daily as'))).toHaveLength(1);
        const snapshot = queries.find((q) => text(q).includes('select s.*,'));
        if (!snapshot || typeof snapshot === 'string') throw Error('Missing presence page');
        if (benchmark) {
          // Replay the captured production statement with precisely its execution settings.
          if (recovery)
            await tx.execute(
              sql`select set_config('enable_nestloop','off',true),set_config('jit','off',true)`,
            );
          const explained = await tx.execute<{
            'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
          }>(sql`explain(analyze,buffers,format json) ${snapshot}`);
          const plan = explained.rows[0]?.['QUERY PLAN'][0];
          if (!plan) throw Error('Missing actual plan');
          expect(work(plan.Plan)).toBeLessThan(size * 100);
          expect(profileWork(plan.Plan)).toBeLessThanOrEqual(101);
          measurements.push({
            name,
            elapsed,
            planMs: plan['Execution Time'],
            work: work(plan.Plan),
          });
        }
      });
      await t.db.tenant(ws, async (tx) => {
        const rows = (
          await tx.execute<{ id: string }>(sql`select id from members order by id desc limit 1`)
        ).rows;
        const memberId = rows[0]?.id;
        if (!memberId) throw Error('missing member');
        const missing = (
          await tx.execute<{ id: string }>(
            sql`select m.id from members m left join member_profiles p on p.member_id=m.id where p.member_id is null limit 1`,
          )
        ).rows[0];
        if (!missing) throw Error('missing profile-less fixture');
        expect(
          (await listPresence(tx, { ...window, memberId: missing.id })).days.every(
            (d) => d.name === null,
          ),
        ).toBe(true);
        const first = await listPresence(tx, { ...window, memberId, limit: 1 });
        expect(first.days).toHaveLength(1);
        expect(first.perDay).toEqual([
          { day: '2026-09-01', members: 1 },
          { day: '2026-09-02', members: 1 },
        ]);
        if (!first.nextCursor) throw Error('missing cursor');
        const next = await listPresence(tx, {
          ...window,
          memberId,
          limit: 1,
          cursor: first.nextCursor,
        });
        expect(next.days).toHaveLength(1);
        expect(next.perDay).toBeUndefined();
        expect(next.days[0]?.day).not.toBe(first.days[0]?.day);
        expect((await listPresence(tx, { ...window, memberId, quiet: true })).days).toEqual([]);
        expect((await listPresence(tx, { ...window, memberId, minDays: 3 })).days).toEqual([]);
      });
    });

    it.each([0, 1])('does not recover a genuinely tiny %i-member tenant', async (count) => {
      const ws = await seed(count);
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const result = await presence(tx);
        const queries = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(result.days).toHaveLength(count * 2);
        expect(queries.some((q) => q.includes('presence_relation_sample'))).toBe(true);
        expect(queries.some((q) => q.includes("set_config('enable_nestloop','off'"))).toBe(false);
      });
    });

    it.each([
      ['on', 'on'],
      ['on', 'off'],
      ['off', 'on'],
      ['off', 'off'],
    ] as const)(
      'restores caller jit=%s and nestloop=%s after related-table recovery',
      async (jit, nestloop) => {
        // Recreate mixed statistics after later matrix rows analyzed earlier tenants.
        await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
        const mixed = await seed();
        await t.superuser.query('analyze members');
        await t.db.tenant(mixed, async (tx) => {
          await tx.execute(
            sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
          );
          expect((await presence(tx)).days).toHaveLength(100);
          expect(
            (
              await tx.execute(
                sql`select current_setting('jit') jit,current_setting('enable_nestloop') nestloop`,
              )
            ).rows,
          ).toEqual([{ jit, nestloop }]);
        });
      },
    );
    it('preserves SQL failure and rolls back related-table settings with the caller savepoint', async () => {
      await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
      const mixed = await seed();
      await t.superuser.query('analyze members');
      await t.db.tenant(mixed, async (tx) => {
        await tx.execute(
          sql`select set_config('jit','on',true),set_config('enable_nestloop','on',true)`,
        );
        await expect(
          tx.transaction(async (inner) => {
            const tenant = Object.assign(inner, { workspaceId: tx.workspaceId }) as TenantTx;
            const broken = new Proxy(tenant, {
              get(target, key, receiver) {
                if (key === 'execute')
                  return (q: string | SQLWrapper) =>
                    target.execute(text(q).includes('select s.*,') ? sql`select 1/0` : q);
                return Reflect.get(target, key, receiver);
              },
            });
            await presence(broken);
          }),
        ).rejects.toMatchObject({ cause: { code: '22012' } });
        expect(
          (
            await tx.execute(
              sql`select current_setting('jit') jit,current_setting('enable_nestloop') nestloop`,
            )
          ).rows,
        ).toEqual([{ jit: 'on', nestloop: 'on' }]);
        expect((await presence(tx)).days).toHaveLength(100);
      });
    });
  },
);
