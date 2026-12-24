import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { measurePool } from '../../engine/test/measure-pool.js';
import { createAuth, createAuthPool } from '../src/config.js';
import { pruneUnusedClients } from '../src/connectors.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const people = benchmark ? 1000 : 8;
type Plan = {
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  ((p['Actual Rows'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    (p['Actual Loops'] ?? 0) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);

it.skipIf(databaseUrl() === null)(
  'bounds cleanup by candidate clients while preserving retention and consent',
  async () => {
    const t = await freshDatabase(),
      pool = createAuthPool(t.url),
      measured = measurePool(pool);
    const auth = createAuth({
      pool: measured.pool,
      secret: randomUUID(),
      publicUrl: 'https://ocmgr.test',
      createWorkspace: async () => {
        throw new Error('unused');
      },
      log: () => undefined,
    });
    const reports: unknown[] = [];
    const options = { now: new Date('2026-10-15T00:00:00Z'), ttlMs: 86400000 };
    const seedOld = async (n: number) =>
      t.superuser.query(
        "insert into auth_oauth_client(id,client_id,created_at)select 'old-'||n,'old-'||n,timestamptz '2026-10-14T00:00:00Z'-interval '1 millisecond' from generate_series(1,$1::int)n",
        [n],
      );
    try {
      await auth.ready;
      expect(await pruneUnusedClients(auth, options)).toEqual({ deleted: 0 });
      await t.superuser.query(
        'alter table auth_oauth_client set(autovacuum_enabled=false);alter table auth_oauth_consent set(autovacuum_enabled=false);analyze auth_oauth_client;analyze auth_oauth_consent',
      );
      await t.superuser.query(
        "insert into auth_user(id,name,email)select 'person-'||n,'Person','person-'||n||'@example.test' from generate_series(1,$1::int)n",
        [people],
      );
      await t.superuser.query(
        "insert into auth_oauth_client(id,client_id,created_at)select 'app-'||n,'app-'||n,'2026-10-01' from generate_series(1,109)n",
      );
      await t.superuser.query(
        "insert into auth_oauth_consent(id,client_id,user_id,resources,scopes)select 'grant-'||u||'-'||c,'app-'||c,'person-'||u,'[]'::jsonb,'[\"read\"]'::jsonb from generate_series(1,$1::int)u cross join generate_series(1,109)c",
        [people],
      );
      await t.superuser.query(
        "insert into auth_oauth_client(id,client_id,client_discovery_id,created_at)values('cimd','cimd','document','2026-10-01'),('boundary','boundary',null,'2026-10-14T00:00:00Z'),('fresh','fresh',null,'2026-10-15'),('null-user','null-user',null,'2026-10-01')",
      );
      await t.superuser.query(
        "insert into auth_oauth_consent(id,client_id,scopes)values('null-user-grant','null-user','[]'::jsonb)",
      );
      for (const stats of ['unseen', 'healthy']) {
        if (stats === 'healthy')
          await t.superuser.query('analyze auth_oauth_client;analyze auth_oauth_consent');
        for (const count of [0, 1, 10]) {
          await seedOld(count);
          measured.statements.length = 0;
          const start = performance.now();
          expect(await pruneUnusedClients(auth, options)).toEqual({ deleted: count });
          const ms = performance.now() - start;
          expect(measured.statements).toHaveLength(1);
          const q = measured.statements[0];
          if (!q) throw new Error('Missing delete');
          // Replay the actual bound DELETE with equivalent eligible rows to count work, including FK triggers.
          await seedOld(count);
          const bound = sql.join(
            q.text
              .split(/(\$\d+)/)
              .map((p) =>
                /^\$\d+$/.test(p)
                  ? sql`${sql.param(q.values[Number(p.slice(1)) - 1])}`
                  : sql.raw(p),
              ),
            sql``,
          );
          const rows = (await auth.db.execute(sql`explain(analyze,buffers,format json)${bound}`))
            .rows;
          const plan = rows[0]?.['QUERY PLAN'] as { Plan: Plan; 'Execution Time': number }[];
          const p = plan[0];
          if (!p) throw new Error('Missing plan');
          const rowWork = work(p.Plan),
            buffers = (p.Plan['Shared Hit Blocks'] ?? 0) + (p.Plan['Shared Read Blocks'] ?? 0);
          if (benchmark) {
            expect(rowWork).toBeLessThan(5000);
            expect(buffers).toBeLessThan(3000);
          }
          reports.push({ stats, count, ms, rowWork, buffers, plan });
          expect((await auth.db.execute(sql`select id from auth_oauth_client`)).rows).toHaveLength(
            113,
          );
          expect(
            (await auth.db.execute(sql`select count(*)::int n from auth_oauth_consent`)).rows[0]?.n,
          ).toBe(people * 109 + 1);
        }
      }
      // Custom retention remains strict: exactly at the boundary survives, one millisecond later expires.
      expect(
        await pruneUnusedClients(auth, { ...options, now: new Date(options.now.getTime() + 1) }),
      ).toEqual({ deleted: 1 });
      expect(
        (
          await auth.db.execute(
            sql`select id from auth_oauth_client where id in ('cimd','fresh','null-user')`,
          )
        ).rows,
      ).toHaveLength(3);
    } finally {
      writeFileSync(
        join(
          tmpdir(),
          `commonfolk-auth-client-cleanup-plans-${benchmark ? 'benchmark' : 'default'}.json`,
        ),
        JSON.stringify(reports, null, 2),
      );
      await pool.end();
      await t.close();
    }
  },
);
