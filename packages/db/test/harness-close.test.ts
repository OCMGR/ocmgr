import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from '../src/migrate.js';
import { databaseUrl, freshDatabase, type TestDatabase } from './harness.js';

/**
 * `TestDatabase.close()` is every database-backed suite's teardown.
 * A forced drop can send FATAL 57P01 to a pool client still ending, causing an
 * unhandled error (`close()` in harness.ts has the mechanism). The race needs
 * a backend that has not yet read its Terminate message when the drop signals
 * it. Pausing that backend with SIGSTOP is not portable, so these tests check
 * session draining and error handling separately.
 */
describe.skipIf(databaseUrl() === null)('closing a test database', () => {
  const exists = async (t: TestDatabase) => {
    const admin = new pg.Client({ connectionString: databaseUrl() ?? '' });
    await admin.connect();
    try {
      const { rows } = await admin.query('select 1 from pg_database where datname = $1', [t.name]);
      return rows.length === 1;
    } finally {
      await admin.end();
    }
  };

  it('gives ordinary fixtures isolated writes and the same database privileges and settings as a fresh install', async () => {
    const first = await freshDatabase();
    try {
      await first.pool.query('create table fixture_isolation_probe (id integer)');
      const second = await freshDatabase();
      try {
        expect(
          (await second.pool.query("select to_regclass('fixture_isolation_probe') as probe")).rows,
        ).toEqual([{ probe: null }]);
        const direct = await freshDatabase({ migrationsFolder: MIGRATIONS_FOLDER });
        try {
          // PostgreSQL copies schema objects from a template. Database ACLs and
          // per-database role settings are separate catalog entries.
          const properties = `select datdba, datacl, datcollate, datctype, setrole, setconfig
            from pg_database left join pg_db_role_setting on setdatabase = oid
            where datname = current_database() order by setrole`;
          expect((await second.superuser.query(properties)).rows).toEqual(
            (await direct.superuser.query(properties)).rows,
          );
        } finally {
          await direct.close();
        }
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  });

  it('waits for sessions that are still leaving, so nothing is terminated', async () => {
    const t = await freshDatabase();
    // Idle clients in the harness's own pools, and a session of somebody
    // else's (a pg-boss pool, say) that was asked to end and not awaited.
    await Promise.all([t.pool.query('select 1'), t.pool.query('select 1')]);
    await t.superuser.query('select 1');
    const leaving = new pg.Client({ connectionString: t.url });
    const errors: unknown[] = [];
    leaving.on('error', (error) => errors.push(error));
    await leaving.connect();
    const ended = leaving.end();
    await t.close();
    await ended;
    expect(errors).toEqual([]);
    expect(await exists(t)).toBe(false);
  });

  it('forces a session nobody closed once the wait is over', async () => {
    const t = await freshDatabase();
    const leaked = new pg.Client({ connectionString: t.url });
    const errors: (Error & { code?: string })[] = [];
    leaked.on('error', (error) => errors.push(error));
    await leaked.connect();
    const started = Date.now();
    await t.close({ drainMs: 200 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(await exists(t)).toBe(false);
    // The FATAL first; pg then reports the closed socket as a second error.
    await expect.poll(() => errors[0]?.code).toBe('57P01');
    await leaked.end().catch(() => undefined);
  });
});
