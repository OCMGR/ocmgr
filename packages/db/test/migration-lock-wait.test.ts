/**
 * A migrator waiting for the migration lock must not stall the one holding it.
 *
 * Two replicas boot together and both run `ocmgr migrate`. One holds
 * `ocmgr:migrations` and reaches an online migration's
 * `CREATE INDEX CONCURRENTLY`, which waits for every transaction whose snapshot
 * is older than its own. A waiter blocked inside `pg_advisory_lock()` is such a
 * transaction, and it is waiting for the builder: Postgres detects the cycle
 * and aborts the index build. Here the holder is a plain session doing what
 * the first replica's runner does, and the waiter is the real runner.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { databaseUrl, freshDatabase, type TestDatabase } from './harness.js';

describe.skipIf(databaseUrl() === null)('a migrator waiting for the lock', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase({ migrationsFolder: MIGRATIONS_FOLDER });
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  it('holds no snapshot the holder’s online index build would wait for', async () => {
    const holder = await t.pool.connect();
    let waiting: Promise<void> | undefined;
    try {
      await holder.query("select pg_advisory_lock(hashtext('ocmgr:migrations'))");
      await holder.query('create table migration_lock_probe (a int)');
      waiting = runMigrations(t.pool);
      // Long enough for the second runner to be queued behind the lock.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await holder.query(
        'create index concurrently migration_lock_probe_a on migration_lock_probe (a)',
      );
      const { rows } = await holder.query<{ valid: boolean }>(
        `select indisvalid as valid from pg_index
          where indexrelid = 'migration_lock_probe_a'::regclass`,
      );
      expect(rows[0]?.valid).toBe(true);
    } finally {
      await holder.query("select pg_advisory_unlock(hashtext('ocmgr:migrations'))");
      holder.release();
      await waiting;
    }
  }, 30_000);
});

// A private fixture journal; no shipped migration or tenant data is changed.
async function migrationFixture(statement: string, when: number) {
  const dir = await mkdtemp(join(tmpdir(), 'ocmgr-ddl-lock-'));
  await mkdir(join(dir, 'meta'));
  await writeFile(
    join(dir, 'meta/_journal.json'),
    JSON.stringify({
      entries: [{ idx: 0, when, tag: 'probe', breakpoints: true }],
    }),
  );
  await writeFile(join(dir, 'probe.sql'), statement);
  return dir;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForQueuedAlter(pool: pg.Pool, table: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const { rows } = await pool.query<{ waiting: boolean }>(
      `select exists (select 1 from pg_locks where relation = $1::regclass
      and mode = 'AccessExclusiveLock' and not granted) as waiting`,
      [table],
    );
    if (rows[0]?.waiting) return;
    if (Date.now() > deadline) throw new Error('ALTER never queued');
    await pause(20);
  }
}

describe.skipIf(databaseUrl() === null)('migration DDL behind a long reader', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase({ migrationsFolder: MIGRATIONS_FOLDER });
    await t.pool.query('create table ddl_lock_probe as select generate_series(1, 1000000) as id');
  }, 120_000);
  afterAll(async () => {
    await t?.close();
  });

  it.each([false, true])(
    'releases a queued ALTER before the 10-second reader finishes (online=%s)',
    async (online) => {
      const dir = await migrationFixture(
        `${online ? '-- ocmgr:no-transaction\n' : ''}ALTER TABLE ddl_lock_probe ADD COLUMN ${online ? 'online_note' : 'note'} text;`,
        9000000000000 + Number(online),
      );
      const holder = await t.pool.connect();
      let migration: Promise<void> | undefined;
      let sleeping: Promise<unknown> | undefined;
      try {
        await holder.query('begin');
        await holder.query('select id from ddl_lock_probe limit 1');
        sleeping = holder.query('select pg_sleep(10)').then(() => holder.query('commit'));
        await pause(2000);
        migration = runMigrations(t.pool, dir);
        // Observe the actual queued ACCESS EXCLUSIVE request before the probe.
        await waitForQueuedAlter(t.pool, 'ddl_lock_probe');
        await pause(500);
        const started = performance.now();
        await t.pool.query('select id from ddl_lock_probe limit 1');
        const elapsed = performance.now() - started;
        console.log(
          `1M-row / 10s reader probe: online=${online}, trivial reader waited ${elapsed.toFixed(0)} ms`,
        );
        await migration;
        expect(elapsed).toBeLessThan(3000);
        expect(
          (
            await t.pool.query(
              `select ${online ? 'online_note' : 'note'} from ddl_lock_probe limit 1`,
            )
          ).rows,
        ).toHaveLength(1);
      } finally {
        await sleeping;
        await holder.query('rollback');
        holder.release();
        await migration;
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('releases earlier DDL locks during backoff and replays the transaction atomically', async () => {
    await t.pool.query('create table ddl_first (id int)');
    await t.pool.query('create table ddl_second (id int)');
    const dir = await migrationFixture(
      'ALTER TABLE ddl_first ADD COLUMN note text;--> statement-breakpoint\nALTER TABLE ddl_second ADD COLUMN note text;',
      9000000000002,
    );
    const holder = await t.pool.connect();
    let migration: Promise<void> | undefined;
    let sleeping: Promise<unknown> | undefined;
    try {
      await holder.query('begin');
      await holder.query('select * from ddl_second');
      sleeping = holder.query('select pg_sleep(5)').then(() => holder.query('commit'));
      migration = runMigrations(t.pool, dir);
      await waitForQueuedAlter(t.pool, 'ddl_second');
      await pause(500);
      const started = performance.now();
      await t.pool.query('select id from ddl_first');
      expect(performance.now() - started).toBeLessThan(3000);
      await migration;
      // ADD COLUMN is deliberately not idempotent: replay must first undo it.
      await t.pool.query('select note from ddl_first');
      await t.pool.query('select note from ddl_second');
      expect(
        (
          await t.pool.query(
            'select * from drizzle.__drizzle_migrations where created_at = 9000000000002',
          )
        ).rows,
      ).toHaveLength(1);
    } finally {
      await sleeping;
      await holder.query('rollback');
      holder.release();
      await migration;
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('lets a concurrent index wait beyond the DDL timeout and restores the inherited setting', async () => {
    const dir = await migrationFixture(
      '-- ocmgr:no-transaction\nCREATE UNIQUE INDEX CONCURRENTLY ddl_lock_probe_id ON ddl_lock_probe (id);',
      9000000000003,
    );
    const pool = new pg.Pool({ connectionString: t.url, max: 1 });
    const holder = await t.pool.connect();
    let migration: Promise<unknown> | undefined;
    try {
      await pool.query("set lock_timeout = '37ms'");
      await holder.query('begin');
      // A concurrent build must wait for this writer before its first scan.
      await holder.query('update ddl_lock_probe set id = id where id = 1');
      const started = performance.now();
      migration = runMigrations(pool, dir).then(
        () => undefined,
        (error: unknown) => error,
      );
      await pause(2500);
      await holder.query('commit');
      expect(await migration).toBeUndefined();
      expect(performance.now() - started).toBeGreaterThan(2500);
      expect((await pool.query('show lock_timeout')).rows[0]?.lock_timeout).toBe('37ms');
      const { rows } = await pool.query(
        "select indisvalid from pg_index where indexrelid = 'ddl_lock_probe_id'::regclass",
      );
      expect(rows[0]?.indisvalid).toBe(true);
    } finally {
      await holder.query('rollback');
      holder.release();
      await migration;
      await pool.end();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('replays a transactional migration Postgres chose as a deadlock victim', async () => {
    await t.pool.query('create table ddl_dead_a (id int)');
    await t.pool.query('create table ddl_dead_b (id int)');
    const dir = await migrationFixture(
      'LOCK TABLE ddl_dead_a IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint\nALTER TABLE ddl_dead_b ADD COLUMN note text;',
      9000000000004,
    );
    // The other session takes the same two tables in the other order. It
    // checks for a deadlock last, so the migration is the one Postgres aborts.
    const holder = await t.superuser.connect();
    let migration: Promise<unknown> | undefined;
    try {
      await holder.query("set deadlock_timeout = '10s'");
      await holder.query('begin');
      await holder.query('select * from ddl_dead_b');
      migration = runMigrations(t.pool, dir).then(
        () => undefined,
        (error: unknown) => error,
      );
      await waitForQueuedAlter(t.pool, 'ddl_dead_b');
      await holder.query('select * from ddl_dead_a');
      await holder.query('commit');
      expect(await migration).toBeUndefined();
      await t.pool.query('select note from ddl_dead_b');
      expect(
        (
          await t.pool.query(
            'select * from drizzle.__drizzle_migrations where created_at = 9000000000004',
          )
        ).rows,
      ).toHaveLength(1);
    } finally {
      await holder.query('rollback');
      holder.release();
      await migration;
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
