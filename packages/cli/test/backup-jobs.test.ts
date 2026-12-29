/**
 * The two schedules, run as the worker runs them (ADR 0014).
 *
 * The interesting cases are not "does pg_dump work" — `restore.test.ts` proves
 * that end to end — but the three things a *scheduled* backup has to get right
 * and that nobody would notice for a month if it did not: an instance with
 * nowhere to write records a skip rather than failing every night, a failure
 * leaves a row saying so, and the hourly mini-dump does not quietly delete last
 * night's full backup by counting it against its own retention.
 */
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';

/** A path under a *file*: mkdir fails with ENOTDIR at once on every platform (not `/proc`, which hangs Node's recursive mkdir on Linux). */
async function unwritable(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cf-job-file-'));
  tempDirs.push(dir);
  const file = join(dir, 'a-file');
  await writeFile(file, '');
  return file;
}

import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { backupOps, SAFE_BACKUP_ERROR } from '@ocmgr/engine';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { backupAndRecord, runBackup } from '../src/commands/backup.js';
import { BACKUP_CRON, BACKUP_DECISIONS_CRON, backupJobs } from '../src/commands/backup-jobs.js';
import { backupSigningKey, backupTools, pqRecipient } from './backup-tools.js';

const tools = backupTools();

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Run {
  kind: string;
  status: string;
  file: string | null;
  target: string | null;
  off_machine: boolean;
  error: string | null;
}

describe('the shape of the two jobs', () => {
  const jobs = backupJobs({ connectionString: 'postgres://nowhere/none' });

  it('are system jobs on singleton queues that never retry', () => {
    for (const job of [jobs.nightly, jobs.decisions]) {
      // A backup has no workspace: it spans every one of them, and `db.tenant`
      // could not read past RLS to take it even if it had one.
      expect(job.tenant).toBe(false);
      // Two pg_dumps of the same database racing for the same file name is
      // what `singleton` is here to prevent.
      expect(job.queue?.policy).toBe('singleton');
      // A bucket refusing a credential will refuse it three more times.
      expect(job.queue?.retryLimit).toBe(0);
      expect(job.work?.localConcurrency).toBe(1);
    }
    expect(jobs.nightly.name).toBe('system.backup');
    expect(jobs.decisions.name).toBe('system.backup_decisions');
  });

  it('run nightly and hourly, and the full dump may take hours', () => {
    expect(BACKUP_CRON).toBe('0 3 * * *');
    expect(BACKUP_DECISIONS_CRON).toMatch(/^\d+ \* \* \* \*$/);
    expect(jobs.nightly.queue?.expireInSeconds).toBeGreaterThanOrEqual(3600);
  });
});

describe.skipIf(databaseUrl() === null || !tools.all)('the jobs against a real database', () => {
  let t: TestDatabase;
  let url: string;
  let workspaceId: string;

  const ctx = {
    jobId: 'test',
    jobName: 'system.backup',
    db: undefined as never,
    now: () => new Date(),
    log: () => {},
    enqueue: async () => null,
  };

  const runs = async (): Promise<Run[]> =>
    (
      await t.superuser.query<Run>(
        'select kind, status, file, target, off_machine, error from ops.backup_runs order by finished_at',
      )
    ).rows;

  beforeAll(async () => {
    t = await freshDatabase();
    const cluster = new URL(databaseUrl() as string);
    cluster.pathname = `/${t.name}`;
    url = cluster.toString();
    workspaceId = await seedWorkspace(t.system);
  }, 300_000);
  afterAll(async () => {
    await t?.close();
  });

  it('records a skip, not a failure, when there is nowhere to write', async () => {
    const jobs = backupJobs({
      connectionString: url,
      // No bucket, and a directory that cannot be made: a laptop, a trial, a
      // container with no volume. Supported, and not a page at 3am.
      env: { OCMGR_BACKUP_DIR: join(await unwritable(), 'backups') },
    });
    await jobs.nightly.run({}, ctx);
    const [row] = await runs();
    expect([row?.kind, row?.status]).toEqual(['full', 'skipped']);
    expect(row?.error).toMatch(/not writable/);
  }, 120_000);

  it('records the failure when a backup was configured and did not happen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cf-job-'));
    tempDirs.push(dir);
    const jobs = backupJobs({
      connectionString: url,
      env: {
        OCMGR_BACKUP_DIR: dir,
        // A bucket that does not answer, which is the ordinary way this fails.
        OCMGR_BACKUP_S3_URL: 's3://nowhere/prod',
        OCMGR_BACKUP_S3_ENDPOINT: 'http://127.0.0.1:1',
        OCMGR_BACKUP_PUBKEY: pqRecipient,
        OCMGR_BACKUP_SIGNING_KEY: backupSigningKey,
        AWS_ACCESS_KEY_ID: 'k',
        AWS_SECRET_ACCESS_KEY: 's',
      },
    });
    await expect(jobs.nightly.run({}, ctx)).rejects.toThrow();
    const failed = (await runs()).filter((r) => r.status === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.kind).toBe('full');
  }, 120_000);

  it('records the scheduled backup kind when its destination cannot be resolved', async () => {
    const jobs = backupJobs({
      connectionString: url,
      env: { OCMGR_BACKUP_S3_URL: 's3://fixture' },
    });
    await expect(jobs.decisions.run({}, ctx)).rejects.toThrow(/AWS_ACCESS_KEY_ID/);
    expect((await runs()).at(-1)).toMatchObject({
      kind: 'decisions',
      status: 'failed',
      target: null,
      error: SAFE_BACKUP_ERROR,
    });
  });

  it.each(['nightly', 'decisions'] as const)(
    'records a failed %s backup when a bucket has no encryption recipient',
    async (schedule) => {
      const dir = await mkdtemp(join(tmpdir(), 'cf-job-no-recipient-'));
      tempDirs.push(dir);
      const before = (await runs()).length;
      const jobs = backupJobs({
        connectionString: url,
        env: {
          OCMGR_BACKUP_DIR: dir,
          OCMGR_BACKUP_S3_URL: 's3://fixture/no-recipient',
          OCMGR_BACKUP_S3_ENDPOINT: 'http://127.0.0.1:1',
          AWS_ACCESS_KEY_ID: 'k',
          AWS_SECRET_ACCESS_KEY: 's',
        },
      });
      await expect(jobs[schedule].run({}, ctx)).rejects.toMatchObject({ code: 'CONFIG' });
      const after = await runs();
      expect(after).toHaveLength(before + 1);
      expect(after.at(-1)).toMatchObject({
        kind: schedule === 'nightly' ? 'full' : 'decisions',
        status: 'failed',
        file: null,
        off_machine: false,
        error: SAFE_BACKUP_ERROR,
      });
      expect(await readdir(dir)).toEqual([]);
    },
  );

  it('backs up, records the run, and the two schedules do not prune each other', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cf-job-'));
    tempDirs.push(dir);
    const jobs = backupJobs({ connectionString: url, env: { OCMGR_BACKUP_DIR: dir } });
    await jobs.nightly.run({}, ctx);
    await jobs.decisions.run({}, ctx);

    const files = (await readdir(dir)).filter((f) => f.endsWith('.dump'));
    expect(files.filter((f) => f.startsWith('ocmgr-decisions-'))).toHaveLength(1);
    expect(files.filter((f) => /^ocmgr-\d/.test(f))).toHaveLength(1);

    const ok = (await runs()).filter((r) => r.status === 'ok');
    expect(ok.map((r) => r.kind)).toEqual(['full', 'decisions']);
    // Nothing left the machine: no bucket was configured, and the row says so
    // rather than implying a second copy exists.
    expect(ok.every((r) => r.off_machine === false)).toBe(true);

    /*
     * The hourly job with `keep: 24` shares the directory with the nightly one.
     * A prune that counted every file would delete the full dump as soon as a
     * day of mini-dumps had accumulated — so run the small one again and check
     * the big one is still there.
     */
    await writeFile(join(dir, 'ocmgr-decisions-20200101T000000Z.dump'), 'older');
    await jobs.decisions.run({}, ctx);
    const after = await readdir(dir);
    expect(
      after.filter((f) => /^ocmgr-\d{8}T\d{6}\.\d{6}Z-[0-9a-f]{32}\.dump$/.test(f)),
    ).toHaveLength(1);
  }, 300_000);

  it('dates the archive before a blocked row count can advance the decisions cutoff', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'backup-snapshot-boundary-'));
    const lock = await t.superuser.connect();
    let backup: ReturnType<typeof runBackup> | undefined;
    try {
      await lock.query('begin');
      await lock.query('lock table public.members in access exclusive mode');
      backup = runBackup(url, { dir, recipient: null, s3: null });
      await expect
        .poll(
          async () =>
            (
              await lock.query(
                "select 1 from pg_locks where database = (select oid from pg_database where datname = current_database()) and relation = 'public.members'::regclass and not granted",
              )
            ).rowCount,
          { timeout: 15000 },
        )
        .toBe(1);
      const { rows } = await lock.query<{ cutoff: Date }>('select clock_timestamp() as cutoff');
      await lock.query('commit');
      const result = await backup;
      expect(result.manifest.snapshot).toBe(true);
      expect(rows[0]?.cutoff.getTime()).toBeGreaterThan(Date.parse(result.manifest.startedAt));
    } finally {
      await lock.query('rollback');
      lock.release();
      await backup?.catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }, 300_000);

  it('is what GET /v1/ops reads back', async () => {
    const ops = await t.db.tenant(workspaceId, (tx) => backupOps(tx));
    expect(ops.known).toBe(true);
    // The newest *successful* backup is what the age is measured from, even
    // though the newest row of any kind may be a failure or a skip.
    expect(ops.ageHours).toBe(0);
    expect(ops.last?.kind).toBe('decisions');
    // Nobody has restored anything yet, which is a finding rather than a gap.
    expect(ops.lastRestoreTest).toBeNull();
  }, 60_000);
  it('fails before dumping if the session for the backup lock cannot connect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'backup-lock-failure-'));
    const cause = new Error('lock session connection failed');
    const connect = vi.spyOn(pg.Client.prototype, 'connect').mockImplementationOnce(async () => {
      throw cause;
    });
    try {
      await expect(backupAndRecord(url, { dir, recipient: null, s3: null })).rejects.toBe(cause);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      connect.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(databaseUrl() === null || !tools.all)('two dumps at once', () => {
  it('records the second as skipped rather than running it', async () => {
    const t = await freshDatabase();
    try {
      const cluster = new URL(databaseUrl() as string);
      cluster.pathname = `/${t.name}`;
      const url = cluster.toString();
      const dir = await mkdtemp(join(tmpdir(), 'cf-backup-lock-'));
      tempDirs.push(dir);

      /*
       * The 03:17 case. `system.backup` fires at 03:00 and
       * `system.backup_decisions` seventeen minutes later, so any full dump of
       * a community worth backing up has the hourly one starting underneath
       * it. Each queue is a singleton and they are different queues, so nothing
       * above this stops them; both being started here at once is exactly that
       * collision.
       */
      const [a, b] = await Promise.all([
        backupAndRecord(url, { dir, recipient: null, s3: null }),
        backupAndRecord(url, { dir, recipient: null, s3: null, decisions: true }),
      ]);
      const outcomes = [a.status, b.status].sort();
      expect(outcomes).toEqual(['ok', 'skipped']);
      const skipped = a.status === 'skipped' ? a : b;
      expect(skipped.skipReason).toMatch(/already running/);

      // Skipped, and recorded as skipped — not failed. A backup that stood
      // aside for another backup is not an incident, and a job that failed
      // every night at :17 would train whoever is watching to ignore it.
      const { rows } = await t.superuser.query<{ status: string; error: string | null }>(
        `select status, error from ops.backup_runs order by finished_at`,
      );
      expect(rows.map((r) => r.status).sort()).toEqual(['ok', 'skipped']);

      // And the one that ran is a real dump, not a truncated one that lost a
      // race for the file name.
      const done = a.status === 'ok' ? a : b;
      expect(done.result?.manifest.bytes).toBeGreaterThan(0);
    } finally {
      await t.close();
    }
  }, 300_000);
});

describe.skipIf(databaseUrl() === null)('a database session ended under a running dump', () => {
  it('fails the run and is recorded, without crashing the process it runs in', async () => {
    const t = await freshDatabase();
    const path = process.env.PATH;
    try {
      const cluster = new URL(databaseUrl() as string);
      cluster.pathname = `/${t.name}`;
      const url = cluster.toString();
      const dir = await mkdtemp(join(tmpdir(), 'cf-backup-lost-'));
      tempDirs.push(dir);
      /*
       * A pg_dump that takes its time and then fails, standing in for one whose
       * server restarted under it. The real one is not needed: what is under
       * test is the two sessions `backupAndRecord` holds open while it runs —
       * the advisory lock and the exported snapshot — and the idle pool beside
       * them. Ended by the server, each is an `error` event, which unheard is an
       * uncaught exception that takes `serve --embedded-worker` down at 03:00.
       */
      const bin = await mkdtemp(join(tmpdir(), 'cf-fake-pg-dump-'));
      tempDirs.push(bin);
      await writeFile(
        join(bin, 'pg_dump'),
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 99.0"; exit 0; fi\nsleep 2\nexit 1\n',
      );
      await chmod(join(bin, 'pg_dump'), 0o755);
      process.env.PATH = `${bin}${delimiter}${path ?? ''}`;

      const run = backupAndRecord(url, { dir, recipient: null, s3: null });
      const settled = run.then(
        () => null,
        (err: unknown) => err,
      );
      const deadline = Date.now() + 30_000;
      while (!(await readdir(dir)).some((f) => f.startsWith('ocmgr-'))) {
        if (Date.now() > deadline) throw new Error('the dump never started');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const { rows: ended } = await t.superuser.query<{ ok: boolean }>(
        `select pg_terminate_backend(pid) as ok from pg_stat_activity
          where datname = $1 and pid <> pg_backend_pid()
            and (state = 'idle in transaction' or query like '%pg_try_advisory_lock%')`,
        [t.name],
      );
      expect(ended.length).toBeGreaterThanOrEqual(2);

      const err = await settled;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/pg_dump exited 1/);
      expect(await readdir(dir)).toEqual([]);
      const { rows } = await t.superuser.query<{ status: string }>(
        'select status from ops.backup_runs',
      );
      expect(rows.map((r) => r.status)).toEqual(['failed']);
    } finally {
      process.env.PATH = path;
      await t.close();
    }
  }, 300_000);
});
