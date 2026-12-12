/** Compatibility activity columns must stay bounded when one tenant's statistics lag. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { contactPage } from '../../../apps/api/src/v2/contacts.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { memberActivityCounts } from '../src/v2-queries.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 2000 : 160;
const tables = ['members', 'member_profiles', 'identities', 'activity_events'];
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const settings = sql`select current_setting('jit') jit,current_setting('enable_nestloop') nestloop`;

it.skipIf(databaseUrl() === null)(
  'bounds actual selected and sorted v2 count callers across independent statistics',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const reports: unknown[] = [];
    const seed = async (n = size) => {
      const ws = await seedWorkspace(t.system);
      const ids = await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        await tx.execute(
          sql`insert into members(id)select gen_random_uuid()from generate_series(1,${n})`,
        );
        await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
        select ${c}::uuid,'github',id::text||':'||g,id from members cross join generate_series(1,3)g`);
        await tx.execute(sql`insert into member_profiles(member_id,attrs)
        select id,jsonb_build_object('name',case when row_number()over(order by id)<=10 then 'Selected' else 'Other' end)from members`);
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
        select connection_id,id,id::text,'comment',now()-interval '1 day' from identities`);
        return (await tx.execute<{ id: string }>(sql`select id from members order by id`)).rows.map(
          (r) => r.id,
        );
      });
      return { ws, ids, n };
    };
    try {
      await t.superuser.query(
        tables.map((x) => `alter table ${x} set(autovacuum_enabled=false)`).join(';'),
      );
      for (const state of [
        'never analyzed',
        'healthy',
        'unseen',
        ...tables,
        'reanalyzed',
        'tiny',
        'empty',
      ]) {
        if (state !== 'never analyzed') await t.superuser.query('analyze');
        const f = await seed(state === 'tiny' ? 1 : state === 'empty' ? 0 : size);
        if (state === 'healthy' || state === 'reanalyzed') await t.superuser.query('analyze');
        if (tables.includes(state))
          await t.superuser.query(
            tables
              .filter((x) => x !== state)
              .map((x) => `analyze ${x}`)
              .join(';'),
          );
        for (const mode of [
          'selected-one',
          'selected-page',
          'selected-large',
          'default',
          'counts',
          'sort-counts',
          'sort-latest',
          'selective',
          'absent',
        ] as const) {
          measured.statements.length = 0;
          const start = performance.now();
          await db.tenant(f.ws, async (tx) => {
            await tx.execute(
              sql`${benchmark ? sql`set local statement_timeout='5s';` : sql``}set local jit=on;set local enable_nestloop=on`,
            );
            if (mode.startsWith('selected-')) {
              const selected = f.ids.slice(
                0,
                mode === 'selected-one' ? 1 : mode === 'selected-page' ? 25 : 200,
              );
              const counts = await memberActivityCounts(tx, selected);
              expect([...counts.keys()].sort()).toEqual(selected);
              expect(
                [...counts.values()].every((c) => Object.values(c).every((n) => n === 3)),
              ).toBe(true);
            } else {
              const sorted = mode === 'sort-counts' || mode === 'sort-latest';
              const filter =
                mode === 'selective' ? 'Selected' : mode === 'absent' ? 'Absent' : undefined;
              const page = await contactPage(tx, {
                limit: 25,
                offset: 0,
                direction: 'desc',
                publicUrl: 'https://example.test',
                cols: new Set(mode === 'default' ? [] : ['activitycountall']),
                wantsRecordCount: true,
                ...(filter ? { query: filter } : {}),
                ...(sorted
                  ? { sort: mode === 'sort-counts' ? 'activity_count_all' : 'latest_activity' }
                  : {}),
              });
              const expected =
                mode === 'absent' ? [] : mode === 'selective' ? f.ids.slice(0, 10) : f.ids;
              expect(page.recordCount).toBe(expected.length);
              expect(page.contacts.map((c) => c.id)).toEqual(
                (sorted ? [...expected] : [...expected].reverse())
                  .slice(0, 25)
                  .map((id) => `c_${id}`),
              );
              if (mode !== 'default')
                expect(page.contacts.every((c) => c.activityCountAll === 3)).toBe(true);
            }
            expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
          });
          const ms = performance.now() - start;
          const statements = [...measured.statements];
          if (mode === 'default')
            expect(statements.some((q) => q.text.includes('activity_events'))).toBe(false);
          const recovered = statements.some((q) =>
            q.text.includes("set_config('enable_nestloop','off'"),
          );
          if (
            state === 'tiny' ||
            state === 'empty' ||
            state === 'healthy' ||
            state === 'reanalyzed'
          )
            expect(recovered).toBe(false);
          const plans: unknown[] = [];
          if (benchmark)
            for (const q of statements.filter(
              (q) => q.text.includes('activityCountAll') && !q.text.startsWith('explain'),
            )) {
              const plan = await t.db.tenant(f.ws, async (tx) => {
                await tx.execute(sql`set local statement_timeout='5s'`);
                if (recovered)
                  await tx.execute(sql`set local enable_nestloop=off;set local jit=off`);
                return (
                  await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                    sql`explain(analyze,buffers,format json) ${bind(q.text, q.values)}`,
                  )
                ).rows[0]?.['QUERY PLAN'][0]?.Plan;
              });
              if (!plan) throw Error('Missing count plan');
              const work = nodes(plan).reduce(
                (sum, n) =>
                  sum +
                  (n['Actual Rows'] +
                    (n['Rows Removed by Filter'] ?? 0) +
                    (n['Rows Removed by Join Filter'] ?? 0)) *
                    n['Actual Loops'],
                0,
              );
              const buffers = plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
              expect(work, `${state}/${mode} whole plan work`).toBeLessThan(size * 100);
              expect(buffers, `${state}/${mode} whole plan buffers`).toBeLessThan(size * 30);
              plans.push({ work, buffers, plan });
            }
          reports.push({ state, mode, ms, recovered, statements: statements.length, plans });
        }
      }
      // Retained legacy tombstones and redacted twins must also be hidden on
      // the recovered paths, not just on the tiny ordinary-plan API fixtures.
      await t.superuser.query('analyze');
      const erasedFixture = await seed();
      const [erased, holder] = erasedFixture.ids;
      if (!erased || !holder) throw Error('Missing erasure control members');
      measured.statements.length = 0;
      await db.tenant(erasedFixture.ws, async (tx) => {
        const twin = (
          await tx.execute<{ id: string }>(
            sql`select id from identities where member_id=${holder}::uuid order by id limit 1`,
          )
        ).rows[0]?.id;
        if (!twin) throw Error('Missing twin account');
        await tx.execute(sql`insert into audit_events(actor_type,action,subjects)
        values('system','member.redacted',jsonb_build_object('memberId',${erased}::text,'twinIdentityIds',jsonb_build_array(${twin}::text)))`);
        const counts = await memberActivityCounts(tx, [erased, holder]);
        expect(counts.has(erased)).toBe(false);
        expect(counts.get(holder)?.activityCountAll).toBe(2);
        const page = await contactPage(tx, {
          limit: 25,
          offset: 0,
          direction: 'asc',
          sort: 'activity_count_all',
          cols: new Set(['activitycountall']),
          wantsRecordCount: true,
          publicUrl: 'https://example.test',
        });
        expect(page.recordCount).toBe(size - 1);
        expect(page.contacts[0]).toMatchObject({ id: `c_${holder}`, activityCountAll: 2 });
        expect(page.contacts.some((c) => c.id === `c_${erased}`)).toBe(false);
      });
      expect(
        measured.statements.some((q) => q.text.includes("set_config('enable_nestloop','off'")),
      ).toBe(true);
    } finally {
      if (benchmark)
        writeFileSync(
          join(tmpdir(), 'commonfolk-v2-activity-count-performance.json'),
          JSON.stringify(reports, null, 2),
        );
      await t.close();
    }
  },
  180000,
);
