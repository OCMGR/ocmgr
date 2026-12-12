/** Opt-in: DATABASE_PERFORMANCE_BENCHMARK=1 vitest run test/analytics-refresh-performance.test.ts */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { refreshAnalytics } from '../src/analytics.js';

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'analytics refresh performance',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });
    it('compares month aggregation from events and daily buckets', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        await tx.execute(sql`with seeded as (insert into members(id) select gen_random_uuid() from generate_series(1,1000) returning id)
        insert into identities(connection_id,source_kind,external_id,member_id)
        select ${c}::uuid,'github',id::text,id from seeded`);
        await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
        select ${c}::uuid,i.id::text || ':' || n,i.id,'comment',now() - n * interval '1 hour'
        from identities i cross join generate_series(1,100) n`);
      });
      await t.superuser.query('analyze activity_events');
      await t.db.tenant(ws, refreshAnalytics);
      await t.superuser.query('analyze analytics_private.daily_activity');
      const results: unknown[] = [];
      await t.db.sweeper(async (tx) => {
        const queries = {
          before: sql`select distinct workspace_id,identity_id,date_trunc('month',occurred_at at time zone 'UTC')::date as active_month from activity_events`,
          after: sql`select distinct workspace_id,identity_id,date_trunc('month',day::timestamp)::date as active_month from analytics_private.daily_activity`,
        };
        const before = await tx.execute(queries.before);
        const after = await tx.execute(queries.after);
        expect(new Set(after.rows.map((r) => JSON.stringify(r)))).toEqual(
          new Set(before.rows.map((r) => JSON.stringify(r))),
        );
        for (let repeat = 0; repeat < 3; repeat++)
          for (const [version, query] of Object.entries(queries)) {
            const result = await tx.execute(sql`explain(analyze,buffers,format json) ${query}`);
            results.push({ version, plan: result.rows[0] });
          }
      });
      writeFileSync(
        join(tmpdir(), 'ocmgr-analytics-refresh-performance.json'),
        JSON.stringify(results, null, 2),
      );
    });
  },
);
