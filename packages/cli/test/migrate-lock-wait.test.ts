/**
 * `ocmgr migrate` waiting for another replica must not stall that replica.
 *
 * Two replicas boot together and both run `ocmgr migrate`. The command takes
 * an advisory lock of its own around the run (so the Outpost password is
 * applied under it too) before `runMigrations` takes `ocmgr:migrations`. The
 * replica holding it reaches an online migration's `CREATE INDEX
 * CONCURRENTLY`, which waits for every transaction whose snapshot is older than
 * its own. A second `ocmgr migrate` blocked inside `pg_advisory_lock()` is
 * such a transaction, and it is waiting for the first: Postgres detects the
 * cycle and aborts the index build, which is a failed boot. Both
 * `runMigrations` and the command's outer lock must poll for the lock without
 * holding a waiting transaction.
 *
 * Here the holder is a plain session doing what the first replica does, and
 * the waiter is the real binary.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';

/** The key `ocmgr migrate` holds around the whole run (commands/admin.ts). */
const COMMAND_LOCK_KEY = 8_842_001;

describe.skipIf(databaseUrl() === null)('ocmgr migrate waiting for the lock', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    expect(existsSync(CLI_BIN)).toBe(true);
    t = await freshDatabase();
  }, 300_000);

  afterAll(async () => {
    await t?.close();
  });

  it('holds no snapshot the holder’s online index build would wait for', async () => {
    const holder = await t.pool.connect();
    let exited: Promise<{ code: number | null; stderr: string }> | undefined;
    try {
      await holder.query('select pg_advisory_lock($1)', [COMMAND_LOCK_KEY]);
      await holder.query('create table migrate_command_lock_probe (a int)');
      const child = spawn(process.execPath, [CLI_BIN, 'migrate', '--json'], {
        env: { ...process.env, OCMGR_WORKSPACE: undefined, DATABASE_URL: t.url },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      exited = new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr })));
      // Until the command is queued behind the lock: its session is connected
      // and asking for it.
      const deadline = Date.now() + 60_000;
      for (;;) {
        const { rows } = await holder.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where datname = current_database() and pid <> pg_backend_pid()
              and query ilike '%advisory_lock%'`,
        );
        if ((rows[0]?.n ?? 0) > 0) break;
        if (Date.now() > deadline) throw new Error('ocmgr migrate never asked for the lock');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      await holder.query(
        'create index concurrently migrate_command_lock_probe_a on migrate_command_lock_probe (a)',
      );
      const { rows } = await holder.query<{ valid: boolean }>(
        `select indisvalid as valid from pg_index
          where indexrelid = 'migrate_command_lock_probe_a'::regclass`,
      );
      expect(rows[0]?.valid).toBe(true);
    } finally {
      await holder.query('select pg_advisory_unlock($1)', [COMMAND_LOCK_KEY]);
      holder.release();
    }
    const result = await exited;
    expect(result?.code, result?.stderr).toBe(0);
  }, 120_000);
});
