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
import { communityPulse } from '../src/pulse.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const tables = ['members', 'identities', 'activity_events', 'member_profiles'] as const;
const size = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1' ? 3000 : 1200;
function text(q: string | SQLWrapper): string {
  return typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
}
interface Plan {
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
describe.skipIf(databaseUrl() === null)(
  'pulse with independently stale relation statistics',
  () => {
    let t: TestDatabase;
    let mixed: string;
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
        jsonb_build_object('name','Person','email','private@example.test','location_city','London','location_country','United Kingdom') from members`);
        await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
        select connection_id,id::text,id,'comment',now()-interval '1 hour' from identities`);
      });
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
          join(tmpdir(), 'ocmgr-pulse-relation-performance.json'),
          JSON.stringify(measurements, null, 2),
        );
    });

    it.each([
      ['healthy', []],
      ['all stale', [...tables]],
      ['members current', ['identities', 'activity_events', 'member_profiles']],
      ['identities and profiles stale', ['identities', 'member_profiles']],
      ['activities and profiles stale', ['activity_events', 'member_profiles']],
      ['identities stale', ['identities']],
      ['activities stale', ['activity_events']],
      ['profiles stale', ['member_profiles']],
    ] as const)('bounds actual pulse work when %s', async (name, stale) => {
      await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
      const ws = await seed();
      const current = tables.filter((table) => !(stale as readonly string[]).includes(table));
      if (current.length)
        await t.superuser.query(current.map((table) => `analyze ${table}`).join(';'));
      if (name === 'members current') mixed = ws;
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const start = performance.now();
        const result = await communityPulse(tx);
        const elapsed = performance.now() - start;
        const queries = capture.mock.calls.map(([q]) => q);
        capture.mockRestore();
        const recovery = queries.some((q) =>
          text(q).includes("set_config('enable_nestloop','off'"),
        );
        expect(recovery).toBe(name !== 'healthy' && name !== 'profiles stale');
        expect(result.events).toBe(size * 2);
        expect(result.activeMembers).toBe(size);
        expect(result.mappedMembers).toBe(size);
        expect(result.histogram.reduce((sum, n) => sum + n, 0)).toBe(size * 2);
        expect(result.recentEvents).toHaveLength(6);
        expect(JSON.stringify(result)).not.toContain('private@example.test');
        const snapshot = queries.find((q) => text(q).includes('place_counts'));
        if (!snapshot || typeof snapshot === 'string') throw Error('Missing pulse snapshot');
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
          expect(work(plan.Plan)).toBeLessThan(size * 80);
          measurements.push({
            name,
            elapsed,
            planMs: plan['Execution Time'],
            work: work(plan.Plan),
          });
        }
      });
      await t.db.tenant(ws, async (tx) => {
        const start = performance.now();
        const result = await communityPulse(tx, 'slack');
        measurements.push({ name: `${name}: empty source`, elapsed: performance.now() - start });
        expect(result.events).toBe(0);
        expect(result.recentEvents).toEqual([]);
        expect(result.histogram).toEqual(Array(30).fill(0));
      });
    });

    it.each([0, 1])('does not recover a genuinely tiny %i-member tenant', async (count) => {
      const ws = await seed(count);
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const result = await communityPulse(tx);
        const queries = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(result.events).toBe(count * 2);
        expect(queries.some((q) => q.includes('pulse_relation_sample'))).toBe(true);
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
        mixed = await seed();
        await t.superuser.query('analyze members');
        await t.db.tenant(mixed, async (tx) => {
          await tx.execute(
            sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
          );
          expect((await communityPulse(tx)).events).toBe(size * 2);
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
                    target.execute(text(q).includes('place_counts') ? sql`select 1/0` : q);
                return Reflect.get(target, key, receiver);
              },
            });
            await communityPulse(broken);
          }),
        ).rejects.toMatchObject({ cause: { code: '22012' } });
        expect(
          (
            await tx.execute(
              sql`select current_setting('jit') jit,current_setting('enable_nestloop') nestloop`,
            )
          ).rows,
        ).toEqual([{ jit: 'on', nestloop: 'on' }]);
        expect((await communityPulse(tx)).events).toBe(size * 2);
      });
    });
  },
);

/** DATABASE_PERFORMANCE_BENCHMARK=1 records the 3k-member matrix in TMPDIR. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
