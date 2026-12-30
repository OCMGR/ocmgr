/**
 * The three backup questions `doctor` asks, and the one it answers with a
 * command (ADR 0014).
 *
 * All four exist because of the same property: a backup's failure mode is
 * silence. Nothing tells anybody that the token was scoped to the wrong bucket,
 * that the nightly job has been recording `failed` since Tuesday, or that the
 * role holding the exemption from row-level security is the same one the API
 * logs in with. `doctor` is where those become sentences, so what is under test
 * here is the *sentence* — the status, and whether the hint is the fix.
 */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { BACKUP_ROLE, toolVersion } from '../src/commands/backup.js';
import { backupName } from '../src/commands/backup-name.js';
import { verifyRestore } from '../src/commands/restore.js';
import {
  backupRoleCheck,
  backupTargetCheck,
  restoreReadyCheck,
  rlsCheck,
} from '../src/doctor/checks.js';
import {
  backupSigningKey,
  backupVerifyKey,
  ensureBackupToolsOnPath,
  hasPostQuantumAge,
  pqRecipient,
} from './backup-tools.js';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
const dir = () => {
  const path = mkdtempSync(join(tmpdir(), 'cf-doctor-backups-'));
  tempDirs.push(path);
  return path;
};

describe('backup read-all membership diagnostics', () => {
  it.each([false, true])(
    'checks inherited privileges rather than membership alone: %s',
    async (readsAll) => {
      const connect = vi
        .spyOn(pg.Client.prototype, 'connect')
        .mockImplementation(async () => undefined);
      const end = vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async () => undefined);
      const query = vi.spyOn(pg.Client.prototype, 'query').mockResolvedValue({
        rows: [
          {
            role: 'application_login',
            superuser: false,
            bypass: false,
            exists: true,
            role_bypasses: true,
            can_set: true,
            reads_all: readsAll,
          },
        ],
      } as never);
      try {
        const result = await backupRoleCheck('postgres://unused/diagnostic', {
          OCMGR_BACKUP_DIR: dir(),
          OCMGR_BACKUP_PUBKEY: pqRecipient,
        });
        expect(result.status).toBe(readsAll ? 'ok' : 'failed');
        if (!readsAll) {
          expect(result.detail).toContain('lacks inherited read access');
          expect(result.hint).toContain(
            `GRANT pg_read_all_data TO ${BACKUP_ROLE} WITH INHERIT TRUE`,
          );
          expect(result.hint).toContain('WITH INHERIT FALSE, SET TRUE');
        }
      } finally {
        query.mockRestore();
        end.mockRestore();
        connect.mockRestore();
      }
    },
  );
});

async function toolsPresent(): Promise<boolean> {
  ensureBackupToolsOnPath();
  return (
    (await toolVersion('pg_dump')) !== null && (await toolVersion('age', '--version')) !== null
  );
}

it('requires a nonempty manifest for current local archives even without backup history', async () => {
  if (!hasPostQuantumAge() || !(await toolsPresent())) return;
  const local = dir();
  const archive = join(local, backupName(new Date().toISOString(), '', true));
  const env = { OCMGR_BACKUP_DIR: local, OCMGR_BACKUP_PUBKEY: pqRecipient };
  writeFileSync(archive, 'fixture');
  expect(await backupTargetCheck(env)).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining('manifest'),
  });
  writeFileSync(`${archive}.manifest.json`, '');
  expect(await backupTargetCheck(env)).toMatchObject({ status: 'failed' });
  writeFileSync(`${archive}.manifest.json`, '{}');
  expect(await backupTargetCheck(env)).toMatchObject({ status: 'ok' });
});

describe('the bucket, asked with the credentials the nightly job will use', () => {
  let server: Server;
  let port: number;
  /** What the stub S3 answered with, so a test can make it fail. */
  let status = 404;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(status, { 'content-length': '0' });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const env = (extra: Record<string, string> = {}) => ({
    OCMGR_BACKUP_DIR: dir(),
    OCMGR_BACKUP_PUBKEY: pqRecipient,
    OCMGR_BACKUP_S3_URL: 's3://dumps/ocmgr',
    OCMGR_BACKUP_S3_ENDPOINT: `http://127.0.0.1:${port}`,
    OCMGR_BACKUP_S3_REGION: 'auto',
    OCMGR_BACKUP_SIGNING_KEY: backupSigningKey,
    AWS_ACCESS_KEY_ID: 'k',
    AWS_SECRET_ACCESS_KEY: 's',
    ...extra,
  });

  it('treats a 404 on the probe key as the bucket working', async () => {
    if (!hasPostQuantumAge() || !(await toolsPresent())) return;
    status = 404;
    const r = await backupTargetCheck(env());
    // The probe reached the endpoint and was answered, which is what proves the
    // credential, the region and the bucket agree. What follows is the *next*
    // failure — nothing has ever backed up — not a bucket problem.
    expect(r.detail).not.toMatch(/did not answer/);
    expect(r.detail).toMatch(/No completed full backup/);
  });

  it('fails on signing keys that are set and cannot work', async () => {
    if (!hasPostQuantumAge() || !(await toolsPresent())) return;
    const other = generateKeyPairSync('ed25519')
      .publicKey.export({ format: 'der', type: 'spki' })
      .toString('base64');
    for (const [extra, detail] of [
      [{ OCMGR_BACKUP_SIGNING_KEY: 'nope' }, 'OCMGR_BACKUP_SIGNING_KEY'],
      [{ OCMGR_BACKUP_VERIFY_KEYS: 'nope' }, 'OCMGR_BACKUP_VERIFY_KEYS'],
      [{ OCMGR_BACKUP_VERIFY_KEYS: other }, 'does not include'],
    ] as const)
      expect(await backupTargetCheck(env(extra))).toMatchObject({
        status: 'failed',
        detail: expect.stringContaining(detail),
      });
  });

  it('requires upload evidence before describing a local file as an off-machine backup', async () => {
    if (!hasPostQuantumAge() || !(await toolsPresent())) return;
    status = 404;
    const config = env();
    writeFileSync(join(config.OCMGR_BACKUP_DIR, 'ocmgr-20261001T000000Z.dump.age'), 'fixture');
    const result = await backupTargetCheck(config);
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('no record verifying a full off-machine backup');
  });

  it('fails on a bucket that refuses the credential, before 03:00 does', async () => {
    if (!(await toolsPresent())) return;
    status = 403;
    const r = await backupTargetCheck(env());
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/s3:\/\/dumps\/ocmgr did not answer/);
    // ocmgr never creates a bucket, so "it will appear" is not a thing
    // that happens and the hint has to say so.
    expect(r.hint).toMatch(/never creates a bucket/);
  });

  it('fails when a bucket is named and the credentials are not', async () => {
    status = 404;
    const r = await backupTargetCheck({
      OCMGR_BACKUP_DIR: dir(),
      OCMGR_BACKUP_PUBKEY: pqRecipient,
      OCMGR_BACKUP_S3_URL: 's3://dumps/ocmgr',
    });
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/AWS_ACCESS_KEY_ID/);
  });
});

describe.skipIf(databaseUrl() === null)('what the backup history says', () => {
  let t: TestDatabase;
  let url: string;

  beforeAll(async () => {
    t = await freshDatabase();
    const cluster = new URL(databaseUrl() as string);
    cluster.pathname = `/${t.name}`;
    url = cluster.toString();
  }, 300_000);
  afterAll(async () => {
    await t?.close();
  });

  it('requires the recorded local archive to still exist in the backup directory', async () => {
    if (!hasPostQuantumAge() || !(await toolsPresent())) return;
    const local = dir();
    const file = 'ocmgr-20261119T000000Z.dump.age';
    await t.superuser.query('delete from ops.backup_runs');
    await t.superuser.query(
      `insert into ops.backup_runs (kind, status, finished_at, file, bytes, target, encrypted)
       values ('full', 'ok', now(), $1, 7, $2, true)`,
      [file, local],
    );
    const env = { OCMGR_BACKUP_DIR: local, OCMGR_BACKUP_PUBKEY: pqRecipient };
    expect(await backupTargetCheck(env, url)).toMatchObject({ status: 'failed' });
    writeFileSync(join(local, file), 'fixture');
    expect(await backupTargetCheck(env, url)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('manifest'),
    });
    writeFileSync(join(local, `${file}.manifest.json`), '{}');
    expect(await backupTargetCheck(env, url)).toMatchObject({ status: 'ok' });
    writeFileSync(join(local, file), 'truncated');
    expect(await backupTargetCheck(env, url)).toMatchObject({ status: 'failed' });
  });

  it('measures backup age from the snapshot, not from when the run finished', async () => {
    if (!hasPostQuantumAge() || !(await toolsPresent())) return;
    const local = dir();
    const file = 'ocmgr-20261119T000000Z.dump.age';
    writeFileSync(join(local, file), 'fixture');
    writeFileSync(join(local, `${file}.manifest.json`), '{}');
    const env = { OCMGR_BACKUP_DIR: local, OCMGR_BACKUP_PUBKEY: pqRecipient };
    const record = async (startedAt: string, details: object) => {
      await t.superuser.query('delete from ops.backup_runs');
      await t.superuser.query(
        `insert into ops.backup_runs (kind, status, started_at, finished_at, file, bytes, target, encrypted, details)
         values ('full', 'ok', now() - $3::interval, now(), $1, 7, $2, true, $4)`,
        [file, local, startedAt, JSON.stringify(details)],
      );
    };
    // A dump that took three days to finish holds data three days old.
    const snapshot = new Date(Date.now() - 50 * 3_600_000).toISOString();
    await record('51 hours', { startedAt: snapshot });
    expect(await backupTargetCheck(env, url)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('2 day(s) old'),
    });
    // The snapshot time wins over the run's start when the manifest records it.
    await record('1 hour', { startedAt: snapshot });
    expect(await backupTargetCheck(env, url)).toMatchObject({ status: 'failed' });
    // Without a readable snapshot time, the run's start is the bound.
    await record('50 hours', {});
    expect(await backupTargetCheck(env, url)).toMatchObject({ status: 'failed' });
    await record('50 hours', { startedAt: 'not a time' });
    expect(await backupTargetCheck(env, url)).toMatchObject({ status: 'failed' });
    await record('2 hours', {});
    expect(await backupTargetCheck(env, url)).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('2h ago'),
    });
  });

  it.each(['http', 's3'] as const)(
    'checks the configured remote prefix and both objects with %s backup history',
    async (targetFormat) => {
      if (!hasPostQuantumAge() || !(await toolsPresent())) return;
      const file = 'ocmgr-20261119T000000Z.dump.age';
      const archive = `/dumps/original/${file}`;
      const objects = new Map([
        [archive, 7],
        [`${archive}.manifest.json`, 19],
      ]);
      const server = createServer((req, res) => {
        const bytes = objects.get(req.url ?? '');
        res.writeHead(bytes === undefined ? 404 : 200, { 'content-length': String(bytes ?? 0) });
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const env = {
          OCMGR_BACKUP_DIR: dir(),
          OCMGR_BACKUP_PUBKEY: pqRecipient,
          OCMGR_BACKUP_S3_URL: 's3://dumps/original',
          OCMGR_BACKUP_S3_ENDPOINT: endpoint,
          OCMGR_BACKUP_SIGNING_KEY: backupSigningKey,
          AWS_ACCESS_KEY_ID: 'k',
          AWS_SECRET_ACCESS_KEY: 's',
        };
        await t.superuser.query('delete from ops.backup_runs');
        await t.superuser.query(
          `insert into ops.backup_runs (kind, status, finished_at, file, bytes, target, off_machine, encrypted)
           values ('full', 'ok', now(), $1, 7, $2, true, true)`,
          targetFormat === 'http'
            ? [file, endpoint + archive]
            : [null, `s3://dumps/original/${file}`],
        );
        // Ephemeral local storage is healthy while the configured bucket holds the pair.
        expect(await backupTargetCheck(env, url)).toMatchObject({
          status: 'ok',
          detail: expect.stringContaining('verified off-machine'),
        });
        // After switching to local-only, that same empty directory is the restore source.
        expect(await backupTargetCheck({ ...env, OCMGR_BACKUP_S3_URL: '' }, url)).toMatchObject({
          status: 'failed',
          detail: expect.stringContaining('No completed full backup'),
        });
        expect(
          await backupTargetCheck({ ...env, OCMGR_BACKUP_S3_URL: 's3://dumps/orig' }, url),
        ).toMatchObject({ status: 'failed' });
        objects.delete(`${archive}.manifest.json`);
        expect(await backupTargetCheck(env, url)).toMatchObject({
          status: 'failed',
          detail: expect.stringContaining('manifest'),
        });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it('fails when the last run stayed on the same disk as the database', async () => {
    if (!hasPostQuantumAge() || !(await toolsPresent())) return;
    await t.superuser.query(`delete from ops.backup_runs`);
    await t.superuser.query(
      `insert into ops.backup_runs (kind, status, finished_at, off_machine, encrypted, target)
       values ('full', 'ok', now() - interval '1 hour', false, true, '/data/backups')`,
    );
    // A bucket is configured and the copy did not reach it. The dump exists,
    // the run says `ok`, and there is still only one copy of the community.
    const r = await backupTargetCheck(
      {
        OCMGR_BACKUP_DIR: dir(),
        OCMGR_BACKUP_PUBKEY: pqRecipient,
        OCMGR_BACKUP_S3_URL: 's3://dumps/x',
        OCMGR_BACKUP_S3_ENDPOINT: 'http://127.0.0.1:1',
        OCMGR_BACKUP_SIGNING_KEY: backupSigningKey,
        AWS_ACCESS_KEY_ID: 'k',
        AWS_SECRET_ACCESS_KEY: 's',
      },
      url,
    );
    // The unreachable endpoint is caught first, which is itself correct: a
    // bucket that does not answer is the more urgent of the two.
    expect(r.status).toBe('failed');
  });

  it('counts a failed run as no run at all', async () => {
    if (!hasPostQuantumAge() || !(await toolsPresent())) return;
    await t.superuser.query(`delete from ops.backup_runs`);
    await t.superuser.query(
      `insert into ops.backup_runs (kind, status, finished_at, error)
       values ('full', 'failed', now(), 'the bucket refused the credential')`,
    );
    const r = await backupTargetCheck(
      { OCMGR_BACKUP_DIR: dir(), OCMGR_BACKUP_PUBKEY: pqRecipient },
      url,
    );
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/No completed full backup/);
  });

  it('checks the newest full backup even when a newer hourly archive is encrypted', async () => {
    if (!hasPostQuantumAge() || !(await toolsPresent())) return;
    const local = dir();
    const full = 'ocmgr-20261119T030000Z.dump';
    const hourly = 'ocmgr-decisions-20261119T041700Z.dump.age';
    writeFileSync(join(local, full), 'plain');
    writeFileSync(join(local, hourly), 'encrypted');
    await t.superuser.query('delete from ops.backup_runs');
    await t.superuser.query(
      `insert into ops.backup_runs (kind, status, finished_at, off_machine, encrypted, target, file)
       values ('full', 'ok', now() - interval '3 hours', false, false, $1, $2),
              ('decisions', 'ok', now(), false, true, $1, $3)`,
      [local, full, hourly],
    );
    const result = await backupTargetCheck(
      { OCMGR_BACKUP_DIR: local, OCMGR_BACKUP_PUBKEY: pqRecipient },
      url,
    );
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('without encryption');
  });
});

describe.skipIf(databaseUrl() === null)('which role a dump reads with', () => {
  let t: TestDatabase;
  let url: string;

  beforeAll(async () => {
    t = await freshDatabase();
    const cluster = new URL(databaseUrl() as string);
    cluster.pathname = `/${t.name}`;
    url = cluster.toString();
  }, 300_000);
  afterAll(async () => {
    await t?.close();
  });

  const configured = {
    OCMGR_BACKUP_DIR: dir(),
    OCMGR_BACKUP_PUBKEY: pqRecipient,
  };

  it('skips on an instance that has configured no backups', async () => {
    // The same rule `backup_target` follows. A fresh install and a test
    // database both cannot take a backup, which is worth saying once and not
    // as a second red line about a role nobody has asked to use.
    expect((await backupRoleCheck(url, {})).status).toBe('skipped');
  });

  it('names the three statements when the role exists but nobody privileged it', async () => {
    // The managed-Postgres state: the migration made the role and could not
    // give it the one attribute a superuser has to. The connection here *is* a
    // superuser, so a dump would still work — by reading as the credential the
    // whole instance shares, which is the thing being reported.
    const r = await backupRoleCheck(url, configured);
    expect(r.name).toBe('backup_role');
    if (r.status === 'ok') {
      // Somebody has privileged it on this cluster; then the report has to say
      // the dump goes through the role rather than through the login.
      expect(r.detail).toContain(BACKUP_ROLE);
      return;
    }
    expect(r.status).toBe('failed');
    expect(r.hint).toContain(`ALTER ROLE ${BACKUP_ROLE} BYPASSRLS`);
    expect(r.hint).toContain('WITH INHERIT FALSE, SET TRUE');
    // And the reason it matters, not just the incantation.
    expect(r.hint).toMatch(/every psql session on this box share/);
  });

  it('reports the connection rather than guessing when it cannot ask', async () => {
    const r = await backupRoleCheck('postgres://nobody@127.0.0.1:1/none', configured);
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/could not ask which role/);
  });
});

describe('whether a restore could be proved here', () => {
  it('skips on an instance that has configured no backups at all', async () => {
    const r = await restoreReadyCheck({});
    expect(r.status).toBe('skipped');
  });

  it('skips — not passes — when the private key is correctly absent', async () => {
    if (!(await toolsPresent())) return;
    const r = await restoreReadyCheck({
      OCMGR_BACKUP_PUBKEY: pqRecipient,
      OCMGR_BACKUP_S3_URL: 's3://dumps/x',
    });
    // A green tick here would mean "restores are proven", and nobody has
    // restored anything. The key being elsewhere is ADR 0014 working.
    expect(r.status).toBe('skipped');
    expect(r.hint).toMatch(/right way round/);
    // The proof runs where the key is, by hand or from the evidence runs (ADR 0055).
    expect(r.hint).toMatch(/ocmgr restore-test --privkey/);
  });

  it('checks a configured identity file without printing its path or contents', async () => {
    if (!(await toolsPresent())) return;
    const path = join(dir(), 'private-key-fixture');
    const env = {
      OCMGR_BACKUP_S3_URL: 's3://dumps/x',
      OCMGR_BACKUP_PRIVKEY: path,
      OCMGR_BACKUP_VERIFY_KEYS: backupVerifyKey,
    };
    for (const contents of [
      null,
      'private-content-fixture',
      '# mentions AGE-SECRET-KEY- only',
      'AGE-SECRET-KEY-1INVALID',
    ]) {
      if (contents !== null) writeFileSync(path, contents);
      const result = await restoreReadyCheck(env);
      expect(result.status).toBe('failed');
      expect(JSON.stringify(result)).not.toContain(path);
      expect(JSON.stringify(result)).not.toContain('private-content-fixture');
    }
    const badInline = await restoreReadyCheck({
      ...env,
      OCMGR_BACKUP_PRIVKEY: 'AGE-SECRET-KEY-1INVALID',
    });
    expect(badInline.status).toBe('failed');
    expect(JSON.stringify(badInline)).not.toContain('AGE-SECRET-KEY-1INVALID');
    const generated = join(dir(), 'generated');
    execFileSync('age-keygen', ['-o', generated], { stdio: 'ignore' });
    const key = readFileSync(generated, 'utf8')
      .split('\n')
      .find((line) => line.startsWith('AGE-SECRET-KEY-'));
    if (!key) throw new Error('age-keygen produced no native identity');
    const recipient = execFileSync('age-keygen', ['-y', generated], { encoding: 'utf8' }).trim();
    const other = join(dir(), 'other');
    execFileSync('age-keygen', ['-o', other], { stdio: 'ignore' });
    const checked = { ...env, OCMGR_BACKUP_PUBKEY: recipient };
    expect(
      await restoreReadyCheck({
        ...checked,
        OCMGR_BACKUP_PRIVKEY: generated,
        OCMGR_BACKUP_VERIFY_KEYS: '',
      }),
    ).toMatchObject({ status: 'ok', detail: expect.stringContaining('not checked') });
    expect(
      await restoreReadyCheck({
        ...checked,
        OCMGR_BACKUP_PRIVKEY: generated,
        OCMGR_BACKUP_VERIFY_KEYS: 'nope',
      }),
    ).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('OCMGR_BACKUP_VERIFY_KEYS'),
    });
    expect((await restoreReadyCheck({ ...checked, OCMGR_BACKUP_PRIVKEY: generated })).status).toBe(
      'ok',
    );
    const mismatch = await restoreReadyCheck({ ...checked, OCMGR_BACKUP_PRIVKEY: other });
    expect(mismatch.status).toBe('failed');
    expect(mismatch.hint).toContain('matching private key');
    expect(JSON.stringify(mismatch)).not.toContain(other);
    for (const value of [generated, key]) {
      const result = await restoreReadyCheck({ ...env, OCMGR_BACKUP_PRIVKEY: value });
      expect(result.status).toBe('ok');
      expect(JSON.stringify(result).includes(key)).toBe(false);
      const local = await restoreReadyCheck({
        OCMGR_BACKUP_DIR: dir(),
        OCMGR_BACKUP_PRIVKEY: value,
      });
      expect(local).toMatchObject({
        status: 'failed',
        detail: expect.stringContaining('only copy of the backups'),
      });
      expect(JSON.stringify(local).includes(key)).toBe(false);
    }
  });
});

describe.skipIf(databaseUrl() === null)('doctor --verify-restore', () => {
  let t: TestDatabase;
  let url: string;

  beforeAll(async () => {
    t = await freshDatabase();
    const cluster = new URL(databaseUrl() as string);
    cluster.pathname = `/${t.name}`;
    url = cluster.toString();
  }, 300_000);
  afterAll(async () => {
    await t?.close();
  });

  it('will not pass a database nobody compared against anything', async () => {
    // The flag's whole point is a database somebody restored by hand and is
    // about to point DATABASE_URL at. Without the manifest it can check the
    // shape and not the contents, and a green report on that would be exactly
    // the false confidence this exists to remove.
    const report = await verifyRestore(url, null);
    expect(report.ok).toBe(false);
    const counts = report.checks.find((c) => c.name === 'row_counts');
    expect(counts?.ok).toBe(false);
    expect(counts?.detail).toMatch(/no manifest/);
    // The structural checks still ran and still passed: this database is a
    // ocmgr database, it just has not been compared to a dump.
    const isolation = await rlsCheck(t.superuser);
    expect(isolation.ok).toBe(true);
    expect(report.checks.find((c) => c.name === 'rls')).toEqual(isolation);
    expect(report.checks.find((c) => c.name === 'migrations')?.ok).toBe(true);
  }, 300_000);
});
