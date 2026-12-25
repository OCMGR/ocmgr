/**
 * The three ways `restore` and `restore-test` leave something behind (ADR 0014).
 *
 * None of them is about whether a restore works — `restore.test.ts` is that —
 * and all three are about what is true on the machine afterwards. A scratch
 * database is a decrypted copy of every workspace; a private key on a command
 * line is in the shell's history file for ever; a `pg_restore` that ignored
 * forty-seven errors and exited 0 is a database somebody is about to point
 * `DATABASE_URL` at.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { runBackup } from '../src/commands/backup.js';
import { runRestoreTest } from '../src/commands/restore.js';
import { backupTools } from './backup-tools.js';

const BIN = join(import.meta.dirname, '..', 'dist', 'bin.js');
const tools = backupTools();

function cli(args: string[], env: Record<string, string | undefined> = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: undefined, OCMGR_WORKSPACE: undefined, ...env },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe.skipIf(databaseUrl() === null)('a private key is not a command-line argument', () => {
  it('refuses the key itself on --privkey, on both commands', () => {
    const key = `AGE-SECRET-KEY-1${'Q'.repeat(50)}`;
    for (const args of [
      ['restore', '--into', 'postgres://nowhere/none', '--privkey', key],
      ['restore-test', '--privkey', key],
    ]) {
      const r = cli([...args, '--json'], { DATABASE_URL: 'postgres://nowhere/none' });
      const error = JSON.parse(r.stderr.trim().split('\n').pop() ?? '{}') as {
        error: { code: string; message: string; hint: string };
      };
      // USAGE, not CONNECTOR: nothing was attempted, which is the point — it
      // refuses before the key can reach a child process's argv too.
      expect(error.error.code).toBe('USAGE');
      expect(r.code).toBe(2);
      expect(error.error.message).toMatch(/shell history/);
      expect(error.error.hint).toMatch(/OCMGR_BACKUP_PRIVKEY/);
      // And the refusal must not helpfully quote the thing it is refusing.
      expect(`${r.stderr}${r.stdout}`).not.toContain(key);
    }
  });

  /**
   * `--decisions` has no override: an hourly archive applies only to a
   * database entirely older than it. Applying it over newer rows could bring
   * erased people back.
   */
  it('refuses --force with --decisions before reading anything', () => {
    const r = cli(
      [
        'restore',
        '/nonexistent/ocmgr-decisions-20261004T000000Z.dump',
        '--decisions',
        '--force',
        '--into',
        'postgres://nowhere/none',
        '--json',
      ],
      { DATABASE_URL: 'postgres://nowhere/none' },
    );
    const error = JSON.parse(r.stderr.trim().split('\n').pop() ?? '{}') as {
      error: { code: string; message: string; hint: string };
    };
    expect(error.error.code).toBe('USAGE');
    expect(r.code).toBe(2);
    expect(error.error.message).toBe('--force cannot be used with --decisions');
    expect(error.error.hint).toMatch(/no override/);
  });

  it('says an hourly archive is not a database, before touching one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cf-hourly-'));
    const path = join(dir, 'ocmgr-decisions-20261004T000000Z.dump');
    await writeFile(path, 'PGDMP');
    for (const args of [
      ['restore', path, '--into', 'postgres://nowhere/none'],
      ['restore-test', path],
    ]) {
      const r = cli([...args, '--json'], { DATABASE_URL: 'postgres://nowhere/none' });
      const error = JSON.parse(r.stderr.trim().split('\n').pop() ?? '{}') as {
        error: { code: string; message: string; hint: string };
      };
      expect(error.error.code).toBe('USAGE');
      expect(error.error.message).toContain('is an hourly decisions archive');
      expect(error.error.hint).toContain('--decisions --into <url>');
    }
  });

  it('still takes the path to the file age-keygen wrote', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cf-privkey-'));
    const path = join(dir, 'backup-key.txt');
    await writeFile(path, `AGE-SECRET-KEY-1${'Q'.repeat(50)}\n`);
    // It gets past the argv check and fails on the database instead, which is
    // the next thing it would do.
    const r = cli(['restore-test', '--privkey', path, '--json'], {
      DATABASE_URL: 'postgres://nowhere:1/none',
    });
    expect(r.stderr).not.toMatch(/shell history/);
  });
});

describe.skipIf(databaseUrl() === null || !tools.all)('what restore-test leaves behind', () => {
  let t: TestDatabase;
  let url: string;
  let dir: string;

  beforeAll(async () => {
    t = await freshDatabase();
    const cluster = new URL(databaseUrl() as string);
    cluster.pathname = `/${t.name}`;
    url = cluster.toString();
    dir = await mkdtemp(join(tmpdir(), 'cf-restore-safety-'));
  }, 300_000);
  afterAll(async () => {
    await t?.close();
  });

  it('does not let the rest of the cluster connect to the scratch copy', async () => {
    const backup = await runBackup(url, { dir, recipient: null, s3: null });
    const result = await runRestoreTest(url, { spec: backup.path, keepScratch: true });
    try {
      expect(result.ok).toBe(true);
      // PUBLIC has CONNECT on a new database by default, so for the length of
      // the test every login role on the cluster could open a decrypted copy of
      // every workspace. RLS still applies inside it — that is what the
      // `tenant_read` check proves — and this is the other half.
      const { rows } = await t.superuser.query<{ ok: boolean }>(
        `select has_database_privilege('public', $1, 'CONNECT') as ok`,
        [result.scratch],
      );
      expect(rows[0]?.ok).toBe(false);
    } finally {
      await t.superuser.query(`drop database if exists "${result.scratch}" with (force)`);
    }
  }, 300_000);

  it('drops the scratch database when the process is interrupted', async () => {
    const backup = await runBackup(url, { dir, recipient: null, s3: null });
    const scratchNames = async () => {
      const { rows } = await t.superuser.query<{ datname: string }>(
        `select datname from pg_database where datname like 'ocmgr_restore_test_%'`,
      );
      return rows.map((r) => r.datname);
    };
    const before = await scratchNames();

    /*
     * A test-sized restore can create and drop its scratch database between
     * two polls, so hold that window open. A pg_restore shim first on PATH
     * answers `--version` for the reachability probe, then waits for its parent
     * to exit before doing anything else. The scratch database therefore stays
     * until the interrupt lands, independently of timing.
     */
    const shimDir = await mkdtemp(join(tmpdir(), 'cf-pg-restore-shim-'));
    const realPgRestore = spawnSync('sh', ['-c', 'command -v pg_restore'], {
      encoding: 'utf8',
    }).stdout.trim();
    expect(realPgRestore).not.toBe('');
    const shim = join(shimDir, 'pg_restore');
    await writeFile(
      shim,
      [
        '#!/bin/sh',
        `for a in "$@"; do [ "$a" = "--version" ] && exec "${realPgRestore}" "$@"; done`,
        'i=0',
        'while [ $i -lt 600 ] && kill -0 "$PPID" 2>/dev/null; do sleep 0.1; i=$((i+1)); done',
        // The parent is gone: it was interrupted, which is the case under test,
        // and restoring into a database it has just dropped would only be noise.
        'kill -0 "$PPID" 2>/dev/null || exit 143',
        `exec "${realPgRestore}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    // A subprocess, because the thing under test is a signal handler: it has to
    // be a real SIGINT arriving at a real process, not a function call.
    const child = spawn(process.execPath, [BIN, 'restore-test', backup.path, '--json'], {
      env: {
        ...process.env,
        DATABASE_URL: url,
        PATH: [shimDir, process.env.PATH ?? ''].join(delimiter),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Attached now, not after the wait: a child that finished first would
    // otherwise never deliver `close` and the test would hang rather than fail.
    const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
    // Keep the child's output so a failed assertion can report the reason
    // from the process doing the restore.
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.stdout?.resume();

    // Interrupt it once the scratch database actually exists, rather than after
    // a guessed number of milliseconds. That is the window this is about, and
    // waiting for it is what stops the test passing because it interrupted a
    // process that had not created anything yet.
    // Identify this child's database by the pid in its name: other suites
    // create scratch databases on the same cluster. Allow sixty seconds for
    // Node startup and a connection while parallel suites load the runner.
    const mine = (n: string) => n.endsWith(`_${child.pid}`);
    let made: string[] = [];
    for (let i = 0; i < 600 && made.length === 0; i++) {
      made = (await scratchNames()).filter((n) => !before.includes(n) && mine(n));
      if (made.length === 0) await new Promise((r) => setTimeout(r, 100));
    }
    expect(made.length).toBe(1);
    child.kill('SIGINT');
    await closed;

    /*
     * A `finally` does not run on a signal, so a signal handler must remove
     * the decrypted copy of every workspace from the production cluster.
     *
     * The assertion is about *this* run's database by name, not about the
     * cluster being empty of them: `restore.test.ts` runs in parallel on the
     * same Postgres and legitimately holds one of its own for the length of a
     * test.
     *
     * And it is a wait with a deadline, not a look. The handler awaits its
     * `drop database` before re-raising the signal, so by the time `close`
     * arrives the drop has been *answered* — but on PostgreSQL 16 and later a
     * drop is two transactions (the row is first marked invalid and committed,
     * then removed), the removal forces an immediate checkpoint, and `with
     * (force)` may first have to wait out a backend it terminated. On a
     * cluster that nine suites are sharing, the moment the child's process
     * slot is reaped and the moment `pg_database` stops listing the name are
     * not the same moment, and this test is about the second one. Thirty
     * seconds is the deadline; the guarantee being tested is that the name
     * goes, not that it goes before the scheduler gets round to us.
     */
    let remaining = await scratchNames();
    const deadline = Date.now() + 30_000;
    while (remaining.includes(made[0] as string) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      remaining = await scratchNames();
    }
    expect(
      remaining,
      `the scratch database survived the interrupt (child exit ${String(child.exitCode)}, signal ${String(child.signalCode)}); child stderr:\n${stderr}`,
    ).not.toContain(made[0]);
  }, 300_000);
});

describe.skipIf(databaseUrl() === null || !tools.all)('a restore that hit errors', () => {
  let t: TestDatabase;
  let url: string;
  let dir: string;

  beforeAll(async () => {
    t = await freshDatabase();
    const cluster = new URL(databaseUrl() as string);
    cluster.pathname = `/${t.name}`;
    url = cluster.toString();
    dir = await mkdtemp(join(tmpdir(), 'cf-restore-errors-'));
  }, 300_000);
  afterAll(async () => {
    await t?.close();
  });

  it('is a failure, and says how many errors it ignored', async () => {
    const backup = await runBackup(url, { dir, recipient: null, s3: null });
    /*
     * Restore twice into the same database. The second run collides with
     * everything the first created, and `pg_restore` does not stop: it reports
     * each collision, carries on, and prints `errors ignored on restore: N`.
     *
     * The exit code must be non-zero. Otherwise `restore` would report success
     * for a database missing objects, and `verifyRestore` only catches the
     * subset that lost rows: a dropped GRANT can leave a full but unservable
     * database.
     */
    const target = `cf_twice_${Date.now()}`;
    await t.superuser.query(`create database "${target}"`);
    try {
      const into = new URL(url);
      into.pathname = `/${target}`;
      const run = () =>
        spawnSync(
          process.execPath,
          [BIN, 'restore', backup.path, '--into', into.toString(), '--force', '--json'],
          { encoding: 'utf8', env: { ...process.env, DATABASE_URL: url } },
        );
      const first = run();
      expect(first.status).toBe(0);
      const second = run();
      expect(second.status).not.toBe(0);
      const error = JSON.parse(second.stderr.trim().split('\n').pop() ?? '{}') as {
        error: { code: string; message: string };
      };
      expect(error.error.code).toBe('DATABASE');
      expect(error.error.message).toMatch(/pg_restore exited [1-9]/);
      // And the count reaches the operator rather than only the exit status.
      expect(second.stderr).toMatch(/errors ignored on restore: \d+/);
    } finally {
      await t.superuser.query(`drop database if exists "${target}" with (force)`);
    }
  }, 300_000);
});
