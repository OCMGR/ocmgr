/**
 * Apply the generated migrations under `migrations/` using the Drizzle journal.
 * Bookkeeping lives in `drizzle.__drizzle_migrations`. Safe to run repeatedly.
 */
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import type { Pool, PoolClient } from 'pg';
import { applyJobIndex, JOB_INDEX_MARKER } from './job-indexes.js';

/** Absolute path to this package's migrations folder (works from src and dist). */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../migrations', import.meta.url));

/**
 * Work a merged migration needs done first and cannot do itself, keyed by that
 * migration's journal timestamp (`when`, which never changes once merged). It
 * runs inside the migration's own transaction, before its first statement, so
 * the two commit or roll back together, and a crash between them repeats both.
 * A merged migration's SQL is never edited (a self-hoster may already have
 * applied it); any additional guard belongs here instead. Returning 'skip'
 * records the migration as applied without running it, for one whose effect was
 * withdrawn after it shipped. It must be idempotent, and it may not be
 * registered for a `-- ocmgr:no-transaction` migration, which has no
 * transaction to share: the runner refuses that.
 * `migration-runner.test.ts` checks every key names a merged, transactional
 * migration with the tag written beside it.
 */
export const MIGRATION_PRECONDITIONS: ReadonlyMap<
  number,
  { tag: string; run: (client: PoolClient) => Promise<undefined | 'skip'> }
> = new Map([
  [1790541524431, { tag: '0129_analytics_months_from_days', run: populateDailyActivity }],
  // 0385 made each erasure clear every Needs attention note in the workspace,
  // and 0386 cleared the notes from before past ones. Erasure now leaves notes
  // in place, so an install that has not run them never does: with 0385 alone,
  // an erasure before 0387 commits would still clear them.
  [1798026476580, { tag: '0385_attention_note_erasure', run: async () => 'skip' }],
  [1798028133910, { tag: '0386_attention_note_repair', run: async () => 'skip' }],
]);

/**
 * 0129 rebuilds `analytics_private.member_months` *from*
 * `analytics_private.daily_activity`. A daily rollup that exists but holds no
 * data — refreshed `WITH NO DATA`, or restored without its data — cannot be
 * read at all ("has not been populated"), so the upgrade would stop at 0129
 * and the app container, which migrates before it serves, would not start.
 * Populate it first, the way `analytics_private.refresh()` does:
 * as its owner, under the analytics advisory lock. A populated rollup, or an
 * install without one, is left exactly as it is.
 */
async function populateDailyActivity(client: PoolClient): Promise<undefined> {
  const { rows } = await client.query<{ populated: boolean }>(
    `select relispopulated as populated from pg_class
      where oid = to_regclass('analytics_private.daily_activity')`,
  );
  if (rows[0]?.populated !== false) return;
  await client.query('select pg_advisory_xact_lock(20260916, 0)');
  await client.query('set local role ocmgr_sweeper');
  await client.query('refresh materialized view analytics_private.daily_activity');
  await client.query('reset role');
}

/** How often a migrator that found the lock taken asks again. */
export const MIGRATION_LOCK_POLL_MS = 200;

/**
 * Take the migration lock, waiting *between* statements rather than inside one.
 *
 * A session blocked in `pg_advisory_lock()` is running a statement, and a
 * running statement holds a snapshot. `CREATE INDEX CONCURRENTLY` waits for
 * every transaction whose snapshot is older than its own, so the replica that
 * holds the lock and is building an online migration's index waits for the
 * replica waiting for the lock — which is waiting for it. Postgres reports
 * that as a deadlock and aborts the build. Two replicas booting together can
 * then keep aborting each other's index builds across retries. Polling
 * `pg_try_advisory_lock` leaves the waiter idle, with no snapshot, between
 * attempts.
 */
async function acquireMigrationLock(client: PoolClient): Promise<void> {
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock(hashtext('ocmgr:migrations')) as locked",
    );
    if (rows[0]?.locked === true) return;
    await new Promise((resolve) => setTimeout(resolve, MIGRATION_LOCK_POLL_MS));
  }
}

/**
 * The same wait, for any other session-scoped advisory lock a migrating
 * process holds around {@link runMigrations}. `ocmgr migrate` takes one of its
 * own first, so that the Outpost password is applied under it too; blocked in
 * `pg_advisory_lock()` there, the second replica would hold the snapshot
 * the first one's `CREATE INDEX CONCURRENTLY` waits for, before reaching the
 * polling above.
 */
export async function waitForAdvisoryLock(
  client: Pick<PoolClient, 'query'>,
  key: number,
): Promise<void> {
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>(
      'select pg_try_advisory_lock($1::bigint) as locked',
      [key],
    );
    if (rows[0]?.locked === true) return;
    await new Promise((resolve) => setTimeout(resolve, MIGRATION_LOCK_POLL_MS));
  }
}

/**
 * The runner is environment-free (also used directly by db:migrate and tests).
 * Keep one policy for every caller instead of adding CLI-only tuning: two
 * seconds bounds a queued DDL lock's impact, and five retries cover a typical
 * dump/query finishing. Backoff gives queued application traffic time to drain.
 * These are lock waits, not execution limits; no statement_timeout is added.
 */
const DDL_LOCK_TIMEOUT_MS = 2000;
const DDL_LOCK_RETRIES = 5;
/**
 * A lock wait that gave up (55P03), or one Postgres broke as a deadlock
 * (40P01). Either way the server has already aborted the statement and, in a
 * transactional migration, the whole transaction, so replaying it is the same
 * atomic retry. A deadlock needs a second session taking the same locks in
 * the other order: application traffic during a rolling deploy, or another
 * database's migrator on the cluster-wide role catalog (a CI flake,
 * 2026-12-14, failed a test's migration chain on one).
 */
const RETRYABLE_DDL_ERRORS: Record<string, string> = {
  '55P03': 'lock timeout',
  '40P01': 'deadlock',
};

async function retryLockTimeout(work: () => Promise<void>, label: () => string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await work();
      return;
    } catch (error) {
      const reason =
        error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? RETRYABLE_DDL_ERRORS[error.code]
          : undefined;
      if (reason === undefined || attempt >= DDL_LOCK_RETRIES) throw error;
      const delay = Math.min(250 * 2 ** attempt, 2000);
      // No SQL or error details: migration statements can contain sensitive data.
      console.warn(
        `Migration ${label()}: ${reason}; retry ${attempt + 1}/${DDL_LOCK_RETRIES} in ${delay}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** Only standalone online index operations opt out, never a whole migration. */
function concurrentIndex(statement: string): boolean {
  // Generated SQL can start with the online marker and explanatory comments.
  const sql = statement.replace(/--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\//g, ' ').trimStart();
  return /^(?:CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX|REINDEX\s+(?:\([^)]*\)\s+)?(?:INDEX|TABLE|SCHEMA|DATABASE|SYSTEM))\s+CONCURRENTLY\b/i.test(
    sql,
  );
}

/** An autocommit statement: preserve committed batches and concurrent builds. */
async function onlineStatement(
  client: PoolClient,
  statement: string,
  label: string,
): Promise<void> {
  const { rows } = await client.query<{ lock_timeout: string }>('show lock_timeout');
  const previous = rows[0]?.lock_timeout ?? '0';
  const concurrent = concurrentIndex(statement);
  try {
    // Concurrent builds wait for old transactions/snapshots as part of their
    // normal operation. A timeout can leave an invalid index; do not cancel or
    // retry them here. Their shipped DROP/CREATE pairs recover on the next run.
    await client.query("select set_config('lock_timeout', $1, false)", [
      concurrent ? '0' : `${DDL_LOCK_TIMEOUT_MS}ms`,
    ]);
    if (concurrent) await client.query(statement);
    else
      await retryLockTimeout(
        async () => {
          await client.query(statement);
        },
        () => label,
      );
  } finally {
    await client.query("select set_config('lock_timeout', $1, false)", [previous]);
  }
}

export async function runMigrations(pool: Pool, migrationsFolder?: string): Promise<void> {
  const migrations = readMigrationFiles({
    migrationsFolder: migrationsFolder ?? MIGRATIONS_FOLDER,
  });
  const client = await pool.connect();
  try {
    // Neither this lock nor the CLI's outer advisory lock gets a DDL timeout.
    await acquireMigrationLock(client);
    await onlineStatement(client, 'create schema if not exists drizzle', 'journal schema');
    await onlineStatement(
      client,
      `create table if not exists drizzle.__drizzle_migrations (
      id serial primary key, hash text not null, created_at bigint
    )`,
      'journal table',
    );
    const { rows } = await client.query<{ created_at: string }>(
      'select created_at from drizzle.__drizzle_migrations order by created_at desc limit 1',
    );
    const last = Number(rows[0]?.created_at ?? -1);
    for (const migration of migrations) {
      if (migration.folderMillis <= last) continue;
      const online = /^-- ocmgr:no-transaction\r?\n/.test(migration.sql[0] ?? '');
      const precondition = MIGRATION_PRECONDITIONS.get(migration.folderMillis);
      if (precondition && online)
        throw new Error(
          `Migration ${precondition.tag} runs outside a transaction; its precondition has none to share.`,
        );
      let step = 'precondition';
      const label = () => `${migration.folderMillis} ${step}`;
      const apply = async () => {
        if (!online) await client.query('begin');
        try {
          if (!online) await client.query(`set local lock_timeout = '${DDL_LOCK_TIMEOUT_MS}ms'`);
          step = 'precondition';
          const skip = (await precondition?.run(client)) === 'skip';
          // Breakpoints separate statements; they do not opt out of transactions.
          for (const [index, statement] of (skip ? [] : migration.sql).entries()) {
            if (!statement.trim()) continue;
            step = `statement ${index + 1}`;
            if (JOB_INDEX_MARKER.test(statement)) {
              if (!online) throw new Error('pg-boss job indexes require an online migration');
              await applyJobIndex(client, statement, 'pgboss', (ddl) =>
                onlineStatement(client, ddl, label()),
              );
            } else if (online) await onlineStatement(client, statement, label());
            else await client.query(statement);
          }
          step = 'journal entry';
          await client.query(
            'insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)',
            [migration.hash, migration.folderMillis],
          );
          if (!online) await client.query('commit');
        } catch (error) {
          if (!online) await client.query('rollback');
          throw error;
        }
      };
      if (online) await apply();
      // A lock timeout aborts its transaction. Roll back the *whole*
      // migration before backing off: a savepoint around just that statement
      // would keep earlier DDL's locks, stalling readers throughout the retries.
      // Replaying the transaction retries the failed statement atomically with
      // its precondition, preceding statements and ledger entry.
      else await retryLockTimeout(apply, label);
    }
  } finally {
    try {
      await client.query("select pg_advisory_unlock(hashtext('ocmgr:migrations'))");
    } finally {
      client.release();
    }
  }
}

/** pg-boss creates its schema after application migrations, and owns its table
 * lifecycle. Reconcile only our marked index templates after queue creation.
 * Use the same idle/polled session lock as migrations so concurrent builders
 * cannot deadlock on old snapshots or mistake a live build for an invalid one.
 */
let jobIndexTemplates: string[] | undefined;

export async function reconcileJobIndexes(pool: Pool, schema: string): Promise<void> {
  // Enqueue-only handles can be short-lived. Read the immutable shipped files
  // once per process, not on every webhook's handle creation.
  jobIndexTemplates ??= readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER })
    .flatMap((migration) => migration.sql)
    .filter((statement) => JOB_INDEX_MARKER.test(statement));
  const client = await pool.connect();
  try {
    await acquireMigrationLock(client);
    for (const statement of jobIndexTemplates) {
      await applyJobIndex(client, statement, schema, (ddl) =>
        onlineStatement(client, ddl, 'pg-boss job index'),
      );
    }
  } finally {
    try {
      await client.query("select pg_advisory_unlock(hashtext('ocmgr:migrations'))");
    } finally {
      client.release();
    }
  }
}

/** The role migration 0039 creates for Outpost's delivery logs (ADR 0017). */
export const OUTPOST_ROLE = 'ocmgr_outpost';

/**
 * Give `ocmgr_outpost` the password the operator generated, and let it log
 * in with it.
 *
 * Migration 0039 creates the role `NOLOGIN` with USAGE and CREATE on one
 * schema and nothing else. A password belongs to the install, not to the
 * repository, so it arrives here
 * from `OUTPOST_POSTGRES_PASSWORD` — which `doctor --init --with-events`
 * generates into `deploy/.env`, and which the compose file substitutes into
 * `OUTPOST_POSTGRES_URL`.
 *
 * Called by `ocmgr migrate` while it holds the migration advisory lock, so
 * two replicas booting together apply it once each in turn rather than racing.
 * It is unconditional rather than "only if changed": rotating the password is
 * then editing `deploy/.env` and restarting, with no second command to
 * remember, and `ALTER ROLE` to the value already in place is a no-op the
 * server does not even log.
 *
 * Three things it deliberately does not do.
 *
 * **It never puts the password in a statement.** `set_config` takes it as a
 * bind parameter, and the `ALTER ROLE` is built by `format(… %L)` inside the
 * server, so neither statement text carries it into `pg_stat_activity` or a
 * `log_statement = 'ddl'` log. Postgres stores it as SCRAM-SHA-256.
 *
 * **It never lets the formatted statement reach a log or an error.** PL/pgSQL
 * attaches the *executed* text to any error raised inside `EXECUTE`, so a
 * failure — the role vanishing between the probe and the write, a migrator
 * without ADMIN on it, a `passwordcheck` extension refusing the value, a
 * statement timeout — would print
 * `CONTEXT: SQL statement "alter role ocmgr_outpost with login password '…'"`
 * into the server log at ERROR level (whatever `log_statement` says) and into
 * the exception `ocmgr migrate` reports. The `EXCEPTION` block below
 * re-raises the SQLSTATE and the message without that context, and the two
 * `SET LOCAL`s keep the bind parameter out of a log turned up to
 * `log_statement = 'all'` or `log_min_duration_statement = 0` — best effort,
 * because both are `SUSET` and a CREATEROLE-only migrator may not set them.
 *
 * **It never takes LOGIN away.** An install that starts the `events` profile
 * and later unsets the variable — an upgrade run by hand, a `.env` half
 * rewritten — should not have Outpost's connections start failing on the next
 * restart of the app container. Removing the role's access is
 * `ALTER ROLE ocmgr_outpost NOLOGIN`, deliberately, by somebody who means
 * it.
 */
export async function applyOutpostPassword(pool: Pool, password: string): Promise<void> {
  if (password === '') return;
  const client = await pool.connect();
  try {
    const exists = await client.query<{ n: number }>(
      'select count(*)::int as n from pg_roles where rolname = $1',
      [OUTPOST_ROLE],
    );
    if ((exists.rows[0]?.n ?? 0) === 0) return;
    // An explicit transaction, because `set_config(…, true)` is local to the
    // *statement* outside one — the DO block below would then read an empty
    // setting and set an empty password.
    await client.query('begin');
    try {
      // Best effort, and in this order: a verbose log records bind parameters,
      // and the next statement's bind parameter is the password. Both settings
      // are SUSET, so a migrator that is CREATEROLE rather than superuser
      // cannot set them — which is a quieter log than it wanted, not a reason
      // to refuse to boot. Each attempt is wrapped in a savepoint, because a
      // permission error would otherwise abort the transaction the real work
      // is in.
      for (const quieten of [
        "set local log_statement = 'none'",
        'set local log_min_duration_statement = -1',
      ]) {
        await client.query('savepoint quieten');
        try {
          await client.query(quieten);
          await client.query('release savepoint quieten');
        } catch {
          await client.query('rollback to savepoint quieten');
          await client.query('release savepoint quieten');
        }
      }
      await client.query('select set_config($1, $2, true)', ['ocmgr.outpost_password', password]);
      await client.query(
        `do $$
         begin
           execute format('alter role %I with login password %L',
                          'ocmgr_outpost',
                          current_setting('ocmgr.outpost_password'));
         exception
           when others then
             -- Re-raised without PL/pgSQL's context line, which carries the
             -- formatted statement and therefore the password. The SQLSTATE
             -- and the original message are what an operator needs; the
             -- literal is what nobody needs.
             raise exception using
               errcode = sqlstate,
               message = 'could not set the ocmgr_outpost password: ' || sqlerrm,
               hint = 'The role is created by migration 0039. See https://ocmgr.com/docs/self-hosting/setup, "Outbound events".';
         end $$`,
      );
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    }
  } finally {
    client.release();
  }
}
