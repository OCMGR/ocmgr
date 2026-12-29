/**
 * The round trip, for real: dump a database, encrypt it, restore it into a
 * database made for the purpose, and check the restored one against the
 * manifest (ADR 0014).
 *
 * Nothing here is stubbed. `pg_dump` and `pg_restore` are the shipped binaries,
 * `age` does the encrypting and the decrypting, the scratch database is created
 * and dropped on the same Postgres every other suite uses, and the checks read
 * the restored catalogue. A mocked restore would prove that this file agrees
 * with itself, which is the one thing that was never in doubt.
 *
 * The tests that matter most are the two failures: a manifest that says there
 * should be one more row than there is, and a database whose row-level security
 * did not survive. Both restore *successfully* — that is the point — and both
 * have to come back as a red report rather than a green one.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { type BackupManifest, pgDumpConnection, runBackup } from '../src/commands/backup.js';
import {
  readIdentity,
  requireRestoreRoles,
  resolveDump,
  runRestoreTest,
  verifyRestore,
} from '../src/commands/restore.js';
import {
  backupSigningKey,
  backupTools,
  backupVerifyKey,
  hasPostQuantumAge,
} from './backup-tools.js';
import { dockerAvailable, type Minio, startMinio } from './minio.js';

const tools = backupTools();

/** A key pair made by the same `age` that will be asked to decrypt with it. */
function ageKeypair(args: string[] = []): { recipient: string; identity: string } {
  const r = spawnSync('age-keygen', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`age-keygen failed: ${r.stderr}`);
  const identity = /^AGE-SECRET-KEY-\S+$/m.exec(r.stdout)?.[0];
  const recipient = /age1[0-9a-z]{20,}/.exec(`${r.stdout}${r.stderr}`)?.[0];
  if (identity === undefined || recipient === undefined) {
    throw new Error('age-keygen produced no native key pair');
  }
  return { recipient, identity };
}

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('finding the age identity', () => {
  it('takes the key itself', async () => {
    const key = 'AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ';
    expect(await readIdentity(key, {})).toBe(`${key}\n`);
    expect(await readIdentity(undefined, { OCMGR_BACKUP_PRIVKEY: key })).toBe(`${key}\n`);
  });

  it('takes a path to the file age-keygen wrote', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cf-key-'));
    tempDirs.push(dir);
    const path = join(dir, 'backup-key.txt');
    await writeFile(path, '# created: 2026-09-09\nAGE-SECRET-KEY-1ABC\n');
    expect(await readIdentity(path, {})).toContain('AGE-SECRET-KEY-1ABC');
  });

  it('says which of the two ways to give it went wrong', async () => {
    await expect(readIdentity(undefined, {})).rejects.toThrow(/no age identity was given/);
    await expect(readIdentity('/no/such/key', {})).rejects.toThrow(/neither a key nor a readable/);
    const dir = await mkdtemp(join(tmpdir(), 'cf-key-'));
    tempDirs.push(dir);
    const pub = join(dir, 'public-half');
    // The mistake worth naming: the public half cannot decrypt anything.
    await writeFile(pub, 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq\n');
    await expect(readIdentity(pub, {})).rejects.toThrow(/holds no age identity/);
  });
});

describe.skipIf(databaseUrl() === null || !tools.all)('backup → restore → check', () => {
  let t: TestDatabase;
  let dir: string;
  /** The superuser on the fresh database: a dump has to read past FORCE RLS. */
  let url: string;
  let workspaceId: string;
  let connectionId: string;

  beforeAll(async () => {
    t = await freshDatabase();
    const cluster = new URL(databaseUrl() as string);
    cluster.pathname = `/${t.name}`;
    url = cluster.toString();
    dir = await mkdtemp(join(tmpdir(), 'cf-restore-'));
    tempDirs.push(dir);
    workspaceId = await seedWorkspace(t.system);
    // Something to lose: three identities, which become members, which is what
    // the tenant read at the end counts.
    await t.db.tenant(workspaceId, async (tx) => {
      connectionId = await seedConnection(tx);
      for (const handle of ['ada', 'grace', 'katherine']) {
        await seedIdentity(tx, connectionId, { externalId: handle });
      }
    });
    const secondWorkspace = await seedWorkspace(t.system);
    await t.db.tenant(secondWorkspace, (tx) => seedConnection(tx));
  }, 300_000);
  afterAll(async () => {
    await t?.close();
  });

  const cases = hasPostQuantumAge()
    ? [
        { kind: 'classic', flags: ['-pq=false'] },
        { kind: 'post-quantum', flags: ['-pq'] },
      ]
    : [{ kind: 'classic', flags: [] }];
  it.each(cases)(
    'restores a $kind encrypted dump into a scratch database and checks it out',
    async ({ kind, flags }) => {
      const { recipient, identity } = ageKeypair(flags);
      expect(recipient.startsWith('age1pq1')).toBe(kind === 'post-quantum');
      const overridden = new URL(url);
      overridden.searchParams.set('host', overridden.hostname);
      overridden.searchParams.set('port', overridden.port);
      overridden.hostname = 'unused-authority.invalid';
      overridden.port = '5433';
      const backup = await runBackup(overridden.toString(), { dir, recipient, s3: null });
      expect(backup.manifest.encrypted).toBe(true);
      expect(backup.manifest.rows.identities).toBe(3);
      const actual = new URL(url);
      const expectedSource = `${actual.hostname}:${actual.port}${actual.pathname}`;
      expect(backup.manifest.source).toBe(expectedSource);
      expect(JSON.parse(await readFile(backup.manifestPath, 'utf8')).source).toBe(expectedSource);

      const result = await runRestoreTest(url, { spec: backup.path, privkey: identity }, {});
      expect(result.checks.find((c) => c.name === 'vault')).toMatchObject({
        ok: true,
        status: 'skipped',
        detail: 'No stored workspace keys and no master keys configured',
      });
      for (const check of result.checks) {
        expect([check.name, check.ok, check.detail]).toEqual([check.name, true, check.detail]);
      }
      expect(result.ok).toBe(true);
      // Every check ADR 0014 asks for, by name, so a future refactor cannot
      // quietly drop one and stay green.
      expect(result.checks.map((c) => c.name).sort()).toEqual([
        'migrations',
        'rls',
        'row_counts',
        'tenant_read',
        'vault',
      ]);
      expect(result.checks.find((c) => c.name === 'tenant_read')?.detail).toMatch(
        /reads 3 members with the GUC and 0 without/,
      );

      const { rows } = await t.superuser.query<{ n: number }>(
        'select count(*)::int as n from pg_database where datname = $1',
        [result.scratch],
      );
      expect(rows[0]?.n).toBe(0);
    },
    300_000,
  );

  it('requires the search owner only for archives containing the definer', async () => {
    const role = `restore_check_${randomUUID().replaceAll('-', '')}`;
    const password = randomUUID();
    const target = new URL(url);
    target.username = role;
    target.password = password;
    await t.superuser.query(`create role ${role} login password '${password}'`);
    try {
      const { recipient, identity } = ageKeypair();
      const backup = await runBackup(url, { dir, recipient, s3: null });
      const source = await resolveDump(backup.path);
      await expect(requireRestoreRoles(target.toString(), source, `${identity}\n`)).rejects.toThrow(
        /ocmgr_member_search/,
      );
      await t.superuser.query(`grant ocmgr_member_search to ${role} with inherit true, set true`);
      await expect(requireRestoreRoles(target.toString(), source, `${identity}\n`)).rejects.toThrow(
        /ocmgr_member_search/,
      );
      await t.superuser.query(`grant ocmgr_member_search to ${role} with inherit false, set true`);
      await expect(
        requireRestoreRoles(target.toString(), source, `${identity}\n`),
      ).resolves.toBeUndefined();
      await t.superuser.query(`revoke ocmgr_member_search from ${role}`);
      const older = join(dir, 'without-search.dump');
      const connection = pgDumpConnection(url);
      const dump = spawnSync(
        'pg_dump',
        [
          ...connection.args,
          '--format=custom',
          '--schema-only',
          '--table=public.members',
          `--file=${older}`,
        ],
        { env: { ...process.env, ...connection.env }, encoding: 'utf8' },
      );
      expect(dump.stderr).toBe('');
      expect(dump.status).toBe(0);
      await expect(
        requireRestoreRoles(target.toString(), await resolveDump(older), null),
      ).resolves.toBeUndefined();
    } finally {
      await t.superuser.query(`drop role ${role}`);
    }
  }, 300_000);

  it('is red when the manifest says there should be more rows than there are', async () => {
    const backup = await runBackup(url, { dir, recipient: null, s3: null });
    const lied = join(dir, 'lied.dump');
    await copyFile(backup.path, lied);
    const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as BackupManifest;
    manifest.rows.identities = (manifest.rows.identities ?? 0) + 1;
    await writeFile(`${lied}.manifest.json`, JSON.stringify(manifest));

    const result = await runRestoreTest(url, { spec: lied });
    expect(result.ok).toBe(false);
    const counts = result.checks.find((c) => c.name === 'row_counts');
    expect(counts?.ok).toBe(false);
    expect(counts?.detail).toMatch(/identities 3 ≠ 4/);
    // The restore itself worked, which is exactly why this check exists.
    expect(result.checks.find((c) => c.name === 'migrations')?.ok).toBe(true);
  }, 300_000);

  it('requires a row count for every restored public table, including in legacy manifests', async () => {
    const { manifest } = await runBackup(url, { dir, recipient: null, s3: null });
    const { identities, ...withoutIdentities } = manifest.rows;
    expect(identities).toBe(3);
    for (const [version, rows] of [
      [2, withoutIdentities],
      [1, {}],
    ] as const) {
      const report = await verifyRestore(url, {
        ...manifest,
        version,
        snapshot: version === 2,
        rows,
      });
      expect(report.ok).toBe(false);
      expect(report.checks.find((check) => check.name === 'row_counts')).toMatchObject({
        ok: false,
        detail: expect.stringContaining(
          version === 2 ? 'identities absent from manifest' : 'absent from manifest',
        ),
      });
    }
  }, 300_000);

  it('is red when row-level security did not survive the restore', async () => {
    const backup = await runBackup(url, { dir, recipient: null, s3: null });
    const result = await runRestoreTest(url, { spec: backup.path, keepScratch: true });
    expect(result.ok).toBe(true);
    const scratch = new URL(url);
    scratch.pathname = `/${result.scratch}`;
    try {
      // What a careless `pg_restore` — or a hand-edited dump — can leave
      // behind: the table is there, the policy is there, and FORCE is not, so
      // the owner reads every workspace and nothing says a word.
      const client = new (await import('pg')).default.Client({
        connectionString: scratch.toString(),
      });
      await client.connect();
      try {
        // Compare the full inventory with what the migrations assigned. This
        // also detects a new restricted object missing from the restore.
        const owners = `select n.nspname, c.relname as name, r.rolname
                          from pg_class c join pg_namespace n on c.relnamespace = n.oid
                          join pg_roles r on r.oid = c.relowner
                         where n.nspname in ('analytics', 'analytics_private')
                           and c.relkind in ('v','m')
                        union all
                        select n.nspname, p.proname, r.rolname
                          from pg_proc p join pg_namespace n on p.pronamespace = n.oid
                          join pg_roles r on r.oid = p.proowner
                         where n.nspname in ('analytics', 'analytics_private')
                            or (n.nspname = 'public' and p.proname in
                                ('member_search_candidates', 'team_email_candidates'))
                         order by 1, 2`;
        expect((await client.query(owners)).rows).toEqual((await t.superuser.query(owners)).rows);
        await client.query('begin');
        await client.query('set local role ocmgr_analyst');
        await client.query("select set_config('app.workspace_id', $1, true)", [workspaceId]);
        expect(
          (await client.query('select connection_id from analytics.connections')).rows,
        ).toEqual([{ connection_id: connectionId }]);
        await client.query('rollback');
        await client.query('alter table members no force row level security');
      } finally {
        await client.end();
      }

      const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as BackupManifest;
      const report = await verifyRestore(scratch.toString(), manifest);
      expect(report.ok).toBe(false);
      const rls = report.checks.find((c) => c.name === 'rls');
      expect(rls?.ok).toBe(false);
      expect(rls?.detail).toMatch(/members/);
    } finally {
      await t.superuser.query(`drop database if exists "${result.scratch}" with (force)`);
    }
  }, 300_000);

  it('exempts the auth tables from the RLS check, and only those', async () => {
    // The list the check trusts is the schema's own, so this is a guard against
    // the two drifting rather than a second copy of it.
    expect([...schema.AUTH_TABLES]).toContain('auth_session');
    expect([...schema.AUTH_TABLES]).not.toContain('members');
  });
});

/**
 * The bucket-only restore: nothing on this disk, everything from
 * the bucket. `restore-test` with no argument has to find the newest dump, pull
 * it down with its manifest, and check it.
 */
describe.skipIf(!dockerAvailable() || databaseUrl() === null || !tools.all)(
  'restore-test, from the bucket, with nothing local',
  () => {
    let t: TestDatabase;
    let minio: Minio;
    let dir: string;
    let url: string;

    beforeAll(async () => {
      t = await freshDatabase();
      const cluster = new URL(databaseUrl() as string);
      cluster.pathname = `/${t.name}`;
      url = cluster.toString();
      minio = await startMinio(`cf-${randomUUID().slice(0, 8)}`, 'nightly');
      dir = await mkdtemp(join(tmpdir(), 'cf-restore-s3-'));
      tempDirs.push(dir);
      const workspaceId = await seedWorkspace(t.system);
      await t.db.tenant(workspaceId, async (tx) => {
        await seedIdentity(tx, await seedConnection(tx), { externalId: 'ada' });
      });
    }, 300_000);
    afterAll(async () => {
      minio?.stop();
      await t?.close();
    });

    it('finds the newest dump in the bucket and proves it restores', async () => {
      const { recipient, identity } = ageKeypair();
      const env = { ...minio.env, OCMGR_BACKUP_DIR: '/nonexistent' };
      const trusting = { ...env, OCMGR_BACKUP_VERIFY_KEYS: backupVerifyKey };

      // An instance with no signing key keeps its backups and can restore them.
      const before = await runBackup(url, { dir, recipient, s3: minio.target }, env);
      expect(before.manifest).toMatchObject({ version: 2, remote: { verified: true } });
      expect(before.manifest.signature).toBeUndefined();
      expect(await runRestoreTest(url, { privkey: identity }, env)).toMatchObject({
        ok: true,
        authenticated: false,
      });
      await expect(runRestoreTest(url, { privkey: identity }, trusting)).rejects.toThrow(
        'This backup is not signed',
      );

      const backup = await runBackup(
        url,
        { dir, recipient, s3: minio.target },
        { ...env, OCMGR_BACKUP_SIGNING_KEY: backupSigningKey },
      );
      expect(backup.manifest.remote?.verified).toBe(true);

      const result = await runRestoreTest(url, { privkey: identity }, trusting);
      expect(result.dump).toBe(`s3://${minio.target.bucket}/${backup.manifest.remote?.key}`);
      expect(result).toMatchObject({ ok: true, authenticated: true });
      expect(backup.manifest.remote?.bucket).toBe(minio.target.bucket);
    }, 300_000);

    it('says so when the key is not the one the dump was encrypted to', async () => {
      const other = ageKeypair();
      await expect(
        runRestoreTest(
          url,
          { privkey: other.identity },
          { ...minio.env, OCMGR_BACKUP_VERIFY_KEYS: backupVerifyKey },
        ),
      ).rejects.toThrow(/could not decrypt/);
    }, 300_000);
  },
);
