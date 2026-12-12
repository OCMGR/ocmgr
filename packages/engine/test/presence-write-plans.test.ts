import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { configurePresence, recordPresence } from '../src/presence.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: Plan[];
}
const work = (p: Plan): number =>
  (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops'] +
  (p.Plans ?? []).reduce((sum, child) => sum + work(child), 0);

it.skipIf(databaseUrl() === null)(
  'keeps presence ownership lookups bounded and tenant-specific on a reused backend',
  async () => {
    const t = await freshDatabase();
    const pool = new pg.Pool({ connectionString: t.url, max: 1 });
    const measured = measurePool(pool);
    const db = createDb(measured.pool);
    try {
      await t.superuser.query('alter table identities set(autovacuum_enabled=false)');
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        const conn = await db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx);
          await configurePresence(tx, { connectionId: connection, enabled: true });
          await tx.execute(
            sql`insert into members(id)select gen_random_uuid()from generate_series(1,8000)`,
          );
          await tx.execute(
            sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${connection}::uuid,'github',id::text,id from members`,
          );
          return connection;
        });
        const rows = await db.tenant(
          ws,
          async (tx) =>
            (
              await tx.execute<{ id: string; external_id: string }>(
                sql`select id,external_id from(select id,external_id,row_number()over(order by member_id)n from identities)i where n%16=0`,
              )
            ).rows,
        );
        const otherConnection = await db.tenant(ws, (tx) => seedConnection(tx));
        return { ws, conn, rows, otherConnection };
      };
      const current = await seed();
      await t.superuser.query('analyze identities');
      const unseen = await seed();
      const config = (
        await t.superuser.query<{ proconfig: string[]; prosecdef: boolean }>(
          "select proconfig,prosecdef from pg_proc where oid='presence_days_guard()'::regprocedure",
        )
      ).rows[0];
      expect(config).toEqual({
        proconfig: ['plan_cache_mode=force_generic_plan'],
        prosecdef: false,
      });
      let backend: number | undefined;
      const written = new Set<string>();
      for (const fixture of [unseen, current, unseen]) {
        const own = fixture.rows.at(-1);
        if (!own) throw Error('Missing identity');
        const other = fixture === unseen ? current : unseen;
        const foreign = other.rows[0];
        if (!foreign) throw Error('Missing foreign identity');
        await db.tenant(fixture.ws, async (tx) => {
          const pid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid()pid`)).rows[0]
            ?.pid;
          backend ??= pid;
          expect(pid).toBe(backend);
          if (benchmark) {
            // Explain the same parameterised predicate as the function, without reducing
            // an unseen workspace to a literal estimate during this check.
            await tx.execute(sql`set local plan_cache_mode=force_generic_plan`);
            await tx.execute(sql`prepare presence_owner_test(uuid,uuid,uuid)as
       select 1 from(select connection_id from identities where workspace_id=$1 and id=$2 offset 0)owner where connection_id=$3`);
            const literal = (id: string) => {
              if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('Invalid fixture UUID');
              return sql.raw(`'${id}'`);
            };
            const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
              sql`explain(analyze,buffers,format json)execute presence_owner_test(${literal(fixture.ws)},${literal(own.id)},${literal(fixture.conn)})`,
            );
            await tx.execute(sql`deallocate presence_owner_test`);
            const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
            if (!root) throw Error('Missing guard plan');
            expect(work(root)).toBeLessThan(10);
          }
          for (const caller of ['auto', 'force_custom_plan']) {
            await tx.execute(sql`select set_config('plan_cache_mode',${caller},true)`);
            const records = fixture.rows.map((r) => ({
              externalId: r.external_id,
              day: caller === 'auto' ? '2026-09-01' : '2026-09-02',
              basis: 'daily_active' as const,
            }));
            measured.statements.length = 0;
            const result = await recordPresence(tx, fixture.conn, records, { historical: true });
            expect(result.received).toBe(500);
            const key = `${fixture.ws}:${caller}`;
            expect(result.changed).toBe(written.has(key) ? 0 : 500);
            written.add(key);
            const insert = measured.statements.find((s) =>
              s.text.startsWith('insert into "presence_days"'),
            );
            if (!insert) throw Error('Missing production presence insert');
            if (benchmark) {
              const query = sql.join(
                insert.text
                  .split(/\$(\d+)/)
                  .map((part, index) =>
                    index % 2 ? sql`${sql.param(insert.values[Number(part) - 1])}` : sql.raw(part),
                  ),
                sql``,
              );
              const replayPlan = await tx.execute<{
                'QUERY PLAN': {
                  Plan: { 'Shared Hit Blocks': number };
                  Triggers: { 'Trigger Name': string; Calls: number }[];
                }[];
              }>(sql`explain(analyze,buffers,format json)${query}`);
              const replayRoot = replayPlan.rows[0]?.['QUERY PLAN'][0];
              expect(
                replayRoot?.Triggers.find((t) => t['Trigger Name'] === 'presence_days_guard')
                  ?.Calls,
              ).toBe(500);
              // This is the actual ORM insert on replay: before-insert guards still
              // run, and buffer work includes their lookups. A retained-tenant scan
              // per signal would exceed this budget by two orders of magnitude.
              expect(replayRoot?.Plan['Shared Hit Blocks']).toBeLessThan(50000);
            }

            expect(result.unknown).toBe(0);
            expect(result.erased).toBe(0);
            expect(
              (await recordPresence(tx, fixture.conn, records, { historical: true })).changed,
            ).toBe(0);
            expect((await tx.execute(sql`show plan_cache_mode`)).rows[0]?.plan_cache_mode).toBe(
              caller,
            );
            await expect(
              tx.transaction((inner) =>
                inner.insert(schema.presenceDays).values({
                  connectionId: fixture.otherConnection,
                  identityId: own.id,
                  day: '2026-09-03',
                  basis: 'daily_active',
                }),
              ),
            ).rejects.toMatchObject({
              cause: { code: 'P0001', message: 'Presence identity must belong to its connection' },
            });
            await expect(
              tx.transaction((inner) =>
                inner.insert(schema.presenceDays).values({
                  connectionId: fixture.conn,
                  identityId: foreign.id,
                  day: '2026-09-03',
                  basis: 'daily_active',
                }),
              ),
            ).rejects.toMatchObject({
              cause: { code: 'P0001', message: 'Presence identity must belong to its connection' },
            });
            expect((await tx.execute(sql`show plan_cache_mode`)).rows[0]?.plan_cache_mode).toBe(
              caller,
            );
          }
        });
      }
      expect((await pool.query('show plan_cache_mode')).rows[0]?.plan_cache_mode).toBe('auto');
    } finally {
      await pool.end();
      await t.close();
    }
  },
  60000,
);
