import type { TenantDb, Tx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import type { TestDatabase } from '../../db/test/harness.js';

/** A database/scheduler clock independent of JavaScript's worker clock. */
export async function schedulerClock(t: TestDatabase, now: () => Date): Promise<TenantDb> {
  // Only this wrapper's transactions see the replacement. Production queries,
  // grants and RLS still run against Postgres, including time-relative filters.
  await t.pool.query(`
    create schema if not exists scheduler_clock;
    create or replace function scheduler_clock.now() returns timestamptz
      language sql stable as $$
        select current_setting('test.scheduler_now')::timestamptz
      $$;
    create or replace function scheduler_clock.clock_timestamp() returns timestamptz
      language sql stable as $$ select scheduler_clock.now() $$;
    grant usage on schema scheduler_clock to ocmgr_app, ocmgr_sweeper;
  `);
  const setClock = async (tx: Tx) => {
    await tx.execute(sql`select set_config('test.scheduler_now', ${now().toISOString()}, true)`);
    await tx.execute(sql`set local search_path = scheduler_clock, public, pg_catalog`);
  };
  return {
    ...t.db,
    tenant: (workspaceId, run) =>
      t.db.tenant(workspaceId, async (tx) => {
        await setClock(tx);
        return run(tx);
      }),
    sweeper: (run) =>
      t.db.sweeper(async (tx) => {
        await setClock(tx);
        return run(tx);
      }),
  };
}
