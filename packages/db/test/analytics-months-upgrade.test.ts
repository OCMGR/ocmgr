/**
 * Upgrading through migration 0129 when the daily analytics
 * rollup exists but holds no data.
 *
 * 0129 rebuilds `analytics_private.member_months` from
 * `analytics_private.daily_activity`. Reading a materialized view that was
 * never populated is an error, so without the runner's precondition the
 * upgrade would stop at 0129 and prevent the app container from starting,
 * since it migrates before it serves. The guard populates the daily rollup
 * inside 0129's own transaction, so the monthly rollup it builds reflects the
 * activity that exists rather than nothing.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

/** A copy of the migrations whose journal stops at `lastIdx`. */
async function migrationsUpTo(lastIdx: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cf-migrations-'));
  await cp(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= lastIdx);
  await writeFile(journalPath, JSON.stringify(journal, null, 2));
  return dir;
}

describe.skipIf(databaseUrl() === null)('0129 over an unpopulated daily rollup', () => {
  let t: TestDatabase;
  let folder: string;
  let ws: string;
  beforeAll(async () => {
    folder = await migrationsUpTo(128);
    t = await freshDatabase({ migrationsFolder: folder });
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      await tx.execute(sql`with m as (insert into members default values returning id),
        i as (insert into identities(connection_id,source_kind,external_id,member_id)
              select ${conn}::uuid,'github','ada',id from m returning id)
        insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
        select ${conn}::uuid,'e'||n,i.id,'comment','2026-08-15T12:00:00Z'::timestamptz + n*interval '20 days'
        from i cross join generate_series(0,1) n`);
    });
    // The state the guard exists for: the rollup exists and holds no data.
    await t.superuser.query(
      'refresh materialized view analytics_private.daily_activity with no data',
    );
  }, 120_000);
  afterAll(async () => {
    await t?.close();
    if (folder) await rm(folder, { recursive: true, force: true });
  });

  it('populates the daily rollup first, then builds months from the activity that exists', async () => {
    const populated = async () =>
      (
        await t.superuser.query<{ populated: boolean }>(
          `select relispopulated as populated from pg_class
            where oid = 'analytics_private.daily_activity'::regclass`,
        )
      ).rows[0]?.populated;
    expect(await populated()).toBe(false);

    await runMigrations(t.pool);

    expect(await populated()).toBe(true);
    const months = await t.superuser.query<{ active_month: string }>(
      `select active_month::text from analytics_private.member_months
        where workspace_id = $1 order by active_month`,
      [ws],
    );
    // August and September: never silently empty while the activity exists.
    expect(months.rows.map((r) => r.active_month)).toEqual(['2026-08-01', '2026-09-01']);
    const journal = await t.superuser.query<{ n: number }>(
      'select count(*)::int as n from drizzle.__drizzle_migrations where created_at = $1',
      [1790541524431],
    );
    expect(journal.rows[0]?.n).toBe(1);

    // The first refresh afterwards still reads daily before monthly: new
    // activity reaches the monthly rollup through the daily one.
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
        select connection_id,'late',id,'comment','2026-10-02T00:00:00Z' from identities limit 1`);
      await tx.execute(sql`select analytics_private.refresh()`);
    });
    const after = await t.superuser.query<{ active_month: string }>(
      `select active_month::text from analytics_private.member_months
        where workspace_id = $1 order by active_month`,
      [ws],
    );
    expect(after.rows.map((r) => r.active_month)).toEqual([
      '2026-08-01',
      '2026-09-01',
      '2026-10-01',
    ]);

    // Idempotent: a second run applies nothing and leaves the rollups alone.
    await runMigrations(t.pool);
    expect(await populated()).toBe(true);
  });
});
