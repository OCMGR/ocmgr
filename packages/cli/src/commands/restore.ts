/**
 * `ocmgr restore` and `ocmgr restore-test` — the half of ADR 0014
 * that makes the other half true.
 *
 * A backup nobody has restored is not a backup; it is a file with a hopeful
 * name. Worse, the two ways a dump can be useless are both invisible from the
 * outside: it can fail to restore at all, and it can restore *perfectly* while
 * being a copy of a database that was already missing rows. The manifest
 * `ocmgr backup` writes exists so the second one is checkable, and this
 * file is what checks it.
 *
 * Three decisions worth stating.
 *
 * **`restore-test` makes its own database and drops it.** Not a container, not
 * a second server: `create database`, restore into it, ask it the five
 * questions below, `drop database`. It runs on the same cluster the backup came
 * from, which is the one place a restore is guaranteed to have the roles the
 * policies name — those are cluster-wide and no dump carries them — and it is
 * also the only shape that works unattended, weekly, on a machine nobody logs
 * in to.
 *
 * **The private key never lands on disk if it can be helped.** `age -d -i -`
 * takes the identity on standard input while the ciphertext is a file
 * argument, so the key travels through a pipe rather than through a temporary
 * file somebody's backup then picks up.
 *
 * **The five checks are the ones that fail silently.** A restore that errors is
 * loud and needs no test. What a weekly job has to catch is the quiet kind:
 * migrations that landed at a different head, tables that came back short,
 * row-level security that did not survive the round trip (the whole tenancy
 * boundary is `FORCE ROW LEVEL SECURITY` plus a policy, and `pg_restore
 * --no-privileges` is one flag away from dropping half of it), and a
 * `ocmgr_app` that cannot actually read a workspace's rows through the
 * GUC. The last one is the only check that proves the restored database would
 * *serve*, rather than merely contain, the community. The fifth check unwraps
 * restored workspace keys and decrypts their vault canaries: a successful age
 * decryption does not prove that OCMGR_MASTER_KEYS can open connector credentials.
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, writeSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import {
  APP_ROLE,
  AUTH_ROLE,
  databaseClient,
  databasePool,
  KEY_RESOLVER_ROLE,
  REDACTOR_ROLE,
  SWEEPER_ROLE,
} from '@ocmgr/db';
import { RestoreHistoryMetadata, SAFE_BACKUP_ERROR, safeRestoreDetails } from '@ocmgr/engine';
import type { Command } from 'commander';
import type pg from 'pg';
import { databaseUrl } from '../context.js';
import { rlsCheck, vaultCheck } from '../doctor/checks.js';
import { CliError } from '../errors.js';
import {
  type BackupManifest,
  backupDir,
  describeDatabase as describe,
  majorVersion,
  pgDumpConnection,
  resolveDumpRole,
  tableRowCounts,
  toolVersion,
} from './backup.js';
import { readIdentity } from './backup-identity.js';

export { readIdentity } from './backup-identity.js';

import {
  backupVerificationConfigured,
  parseBackupManifest,
  verifyRemoteBackupManifest,
} from './backup-manifest.js';
import { backupNameMatcher, isLegacyDump, newestLocalDump } from './backup-name.js';
import { checkOutpostOwnership, restoreOutpostOwners } from './backup-outpost.js';
import { recordBackupRun } from './backup-runs.js';
import {
  downloadObject,
  newestDump,
  parseS3Url,
  type S3Target,
  s3TargetFromEnv,
} from './backup-s3.js';
import {
  restoreAnalyticsOwners,
  safeMemberSearchRole,
  verifyAnalyticsOwners,
} from './restore-analytics.js';
import { type GlobalOptions, withOutput } from './shared.js';

/** Which dump is being restored, where its bytes are, and what it claims. */
export interface DumpSource {
  /** A local path, whatever it was before. */
  path: string;
  /** Where it came from, for the report. */
  origin: string;
  manifest: BackupManifest | null;
  encrypted: boolean;
  /** The manifest's signature was checked. False for every local file. */
  authenticated: boolean;
  /** Deletes the temporary copy, if this was fetched from a bucket. */
  cleanup(): Promise<void>;
}

/** Anything a v1 or v2 manifest is missing, filled in as "we do not know". */
function readManifest(text: string): BackupManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError('CONFIG', 'The backup manifest contains invalid JSON.');
  }
  return parseBackupManifest(parsed);
}

async function verifyArchive(
  path: string,
  manifest: BackupManifest | null,
  requireManifest: boolean,
): Promise<void> {
  const archive = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    throw new CliError('NOT_FOUND', `${path} is not a file`, 'Check the restore source path.');
  });
  if (!archive.isFile() || archive.size === 0)
    throw new CliError('CONFIG', 'The restore source must be a nonempty regular file.');
  if (manifest === null) {
    if (requireManifest)
      throw new CliError('CONFIG', 'The selected backup manifest is no longer available.');
    return;
  }
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  if (bytes !== manifest.bytes)
    throw new CliError('CONFIG', 'The backup size differs from its manifest.');
  if (hash.digest('hex') !== manifest.sha256.toLowerCase()) {
    throw new CliError('CONFIG', 'The backup SHA-256 differs from its manifest.');
  }
}

async function localManifest(path: string): Promise<BackupManifest | null> {
  try {
    return readManifest(await readFile(`${path}.manifest.json`, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Work out which dump is meant, fetching it when it is in a bucket.
 *
 * The spec is a local path, an `s3://bucket/key`, or nothing at all — and
 * nothing at all is the case the nightly and weekly jobs use: the newest object
 * under the configured prefix, or, on an instance with no bucket, the newest
 * file in the backup directory. Preferring the bucket is deliberate: the local
 * directory on the hosted stack is ephemeral, so a `restore-test` that quietly
 * tested the local copy would be testing the copy that does not matter.
 */
export async function resolveDump(
  spec: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DumpSource> {
  if (spec !== undefined && !spec.startsWith('s3://')) return fromLocalPath(spec);
  const target = s3TargetFromEnv(env);
  if (spec !== undefined) {
    const { bucket, prefix: key } = parseS3Url(spec);
    if (target === null || target.bucket !== bucket) {
      throw new CliError(
        'CONFIG',
        `${spec} names a bucket this instance has no credentials for`,
        'Set OCMGR_BACKUP_S3_URL to that bucket (and the AWS_* credentials) before restoring from it.',
      );
    }
    return fetchFromBucket(target, key, env, false);
  }

  if (target !== null) {
    const newest = await newestDump(target);
    if (newest === null) {
      throw new CliError(
        'NOT_FOUND',
        `no dump under s3://${target.bucket}/${target.prefix}`,
        'Run `ocmgr backup` first, or name a dump to restore. An empty bucket after a month of nightly backups is the failure this command exists to find.',
      );
    }
    return fetchFromBucket(target, newest.key, env, !isLegacyDump(newest.key));
  }

  const dir = backupDir(env);
  // Hourly decisions dumps contain data only and cannot restore an instance.
  const entries = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw new CliError(
      'CONFIG',
      'Could not list the local backup directory.',
      'Check that OCMGR_BACKUP_DIR (default: OCMGR_DATA_DIR/backups) points to a directory the restore process can read.',
    );
  });
  const newest = await newestLocalDump(dir, entries);
  if (newest === undefined) {
    throw new CliError(
      'NOT_FOUND',
      `no dump in ${dir} and no OCMGR_BACKUP_S3_URL`,
      'Run `ocmgr backup` first, or pass the path of a dump to restore.',
    );
  }
  return fromLocalPath(join(dir, newest), !isLegacyDump(newest));
}

async function fromLocalPath(path: string, requireManifest = false): Promise<DumpSource> {
  const manifest = await localManifest(path);
  await verifyArchive(path, manifest, requireManifest);
  return {
    path,
    origin: path,
    manifest,
    encrypted: path.endsWith('.age'),
    authenticated: false,
    cleanup: async () => {},
  };
}

async function fetchFromBucket(
  target: S3Target,
  key: string,
  env: NodeJS.ProcessEnv,
  requireManifest: boolean,
): Promise<DumpSource> {
  const dir = await mkdtemp(join(tmpdir(), 'ocmgr-restore-'));
  const path = join(dir, basename(key));
  try {
    await downloadObject(target, key, path);
    let manifest: BackupManifest | null = null;
    const manifestPath = `${path}.manifest.json`;
    try {
      await downloadObject(target, `${key}.manifest.json`, manifestPath);
      manifest = readManifest(await readFile(manifestPath, 'utf8'));
    } catch (err) {
      // A dump with no manifest beside it still restores; it just cannot be
      // *checked*, and `verifyRestore` says so rather than passing vacuously.
      if (!(err instanceof CliError && err.code === 'NOT_FOUND')) throw err;
    }
    // Whoever can write the archive can write its manifest too, so the two
    // agreeing proves nothing. Authenticate the manifest before age or
    // pg_restore reads the archive: a dump is SQL that runs as the restoring role.
    const authenticated = verifyRemoteBackupManifest(
      manifest,
      { bucket: target.bucket, key },
      env.OCMGR_BACKUP_VERIFY_KEYS,
    );
    await verifyArchive(path, manifest, requireManifest);
    return {
      path,
      origin: `s3://${target.bucket}/${key}`,
      manifest,
      encrypted: key.endsWith('.age'),
      authenticated,
      cleanup: () => rm(dir, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

/**
 * `age -d -i - dump | pg_restore`, or `pg_restore dump` when it is plaintext.
 *
 * `--no-owner` and deliberately *not* `--no-privileges`: the restoring role
 * owns what it restores, but the GRANTs in the dump are the only thing that
 * lets `ocmgr_app` read the restored database at all (see the same note in
 * `backup.ts`). That is why `requireRestoreRoles` runs first.
 */
export async function pgRestore(
  targetUrl: string | null,
  source: DumpSource,
  identity: string | null,
): Promise<{ warnings: string[] }> {
  // With no target, read the entire archive to SQL on discarded stdout.
  // Unlike listing its header, this also checks decryption and data blocks.
  const connection =
    targetUrl === null ? { args: ['--file=-'], env: {} } : pgDumpConnection(targetUrl);
  return runPgRestore(connection, source, identity);
}

async function runPgRestore(
  connection: { args: string[]; env: NodeJS.ProcessEnv },
  source: DumpSource,
  identity: string | null,
  onEntry?: (entry: string) => void,
): Promise<{ warnings: string[] }> {
  const args = ['--no-owner', ...connection.args];

  const restore = spawn('pg_restore', identity === null ? [...args, source.path] : args, {
    env: { ...process.env, ...connection.env },
    stdio: [identity === null ? 'ignore' : 'pipe', onEntry ? 'pipe' : 'ignore', 'pipe'],
  });
  if (onEntry && restore.stdout) createInterface({ input: restore.stdout }).on('line', onEntry);
  let stderr = '';
  restore.stderr?.setEncoding('utf8');
  restore.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });

  // A rejected parameter can cause thousands of secondary failures. The
  // last few lines then name an unrelated object. Keep the error count,
  // but avoid quoting SQL or archive contents in the compatibility hint.
  function failureHint(): string {
    if (/ERROR:\s+unrecognized (?:configuration )?parameter /i.test(stderr)) {
      const version = source.manifest?.serverVersion.match(/^\d+\.\d+\b/)?.[0];
      const count = stderr.match(/errors ignored on restore: \d+/)?.[0];
      return [
        'The target PostgreSQL server rejected a parameter from the dump.',
        version
          ? `Match the source server version (${version}), including the minor release.`
          : 'Match the source server version, including the minor release.',
        'Retry with a fresh database.',
        count && `pg_restore reported “${count}”.`,
      ]
        .filter(Boolean)
        .join(' ');
    }
    return stderr.trim() === ''
      ? 'Check the target database is empty and reachable.'
      : stderr.trim().split('\n').slice(-4).join(' ');
  }

  // Listen before starting decryption: pg_restore can reject a connection or
  // archive before age exits, and close/error events cannot be replayed later.
  const restored = new Promise<void>((resolve, reject) => {
    restore.on('error', reject);
    restore.on('close', (code) => {
      if (code === 0) return resolve();
      reject(new CliError('DATABASE', `pg_restore exited ${code ?? 1}`, failureHint()));
    });
  });
  // A child closing its input is reported by its exit status. An EPIPE on
  // these pipes must not become an uncaught process-wide stream error.
  restore.stdin?.on('error', () => {});
  let age: ReturnType<typeof spawn> | undefined;
  try {
    let decrypted: Promise<void> = Promise.resolve();
    if (identity !== null) {
      age = spawn('age', ['--decrypt', '--identity', '-', source.path], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let ageErr = '';
      age.stderr?.setEncoding('utf8');
      age.stderr?.on('data', (chunk: string) => {
        ageErr += chunk;
      });
      decrypted = new Promise<void>((resolve, reject) => {
        age?.on('error', reject);
        age?.on('close', (code) => {
          if (code === 0) return resolve();
          reject(
            new CliError(
              'CONFIG',
              'age could not decrypt this dump',
              ageErr.includes('no identity matched')
                ? 'The key given is not the one this dump was encrypted to. The manifest records the recipient it used — compare it with the public half of the key you have.'
                : ageErr.trim().split('\n').slice(-2).join(' '),
            ),
          );
        });
      });
      age.stdin?.on('error', () => {});
      age.stdin?.end(identity);
      // --list may finish after the header. Drain the rest so age can verify
      // the stream and exit even after pg_restore has closed its input.
      if (onEntry) restore.stdin?.once('close', () => age?.stdout?.resume());
      age.stdout?.pipe(restore.stdin as NodeJS.WritableStream);
    }
    await Promise.all([restored, decrypted]);
  } catch (error) {
    restore.kill('SIGTERM');
    age?.kill('SIGTERM');
    throw error;
  }
  /*
   * pg_restore's exit code, and the one thing it is easy to assume wrongly.
   *
   * It keeps going past errors it can ignore — a GRANT to a role that is not
   * there, an object that already exists — and reports them as `errors ignored
   * on restore: N`. What it does *not* do, on PostgreSQL 12 and later, is exit
   * 0 having done so: `n_errors` becomes the exit status, so the branch above
   * has already thrown and the count is in the hint. `restore-safety.test.ts`
   * pins that, because the whole of this file's promise rests on it and a
   * release that changed it would otherwise turn every half-restore into a
   * green report with some warnings.
   */
  // What is left is the genuinely recoverable kind — a comment on something it
  // skipped — and belongs in the report rather than in a log nobody keeps.
  return { warnings: stderr.trim() === '' ? [] : stderr.trim().split('\n').slice(0, 20) };
}

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail: string;
  hint?: string;
}

export interface VerifyReport {
  ok: boolean;
  checks: VerifyCheck[];
}

const ok = (name: string, detail: string): VerifyCheck => ({ name, ok: true, detail });
const failed = (name: string, detail: string, hint: string): VerifyCheck => ({
  name,
  ok: false,
  detail,
  hint,
});

/** Read the same rows as the dump writer, without lending that role to other checks. */
async function withRestoreReader<T>(
  pool: pg.Pool,
  role: string | null,
  read: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin isolation level repeatable read read only');
    if (role !== null) await client.query(`set local role ${role}`);
    return await read(client);
  } finally {
    await client.query('rollback').catch(() => undefined);
    client.release(client.getTransactionStatus() !== 'I');
  }
}

async function withVerifyPool<T>(url: string, verify: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const pool = databasePool({ connectionString: url, max: 2, connectionTimeoutMillis: 10_000 });
  /*
   * The caller drops this database `with (force)` the moment this returns, and
   * `pool.end()` below only *sends* each client's Terminate: a backend that is
   * killed before it has read that byte answers with a FATAL on the socket,
   * which pg emits as an `error` on a client the pool has already stopped
   * listening to — an unhandled error on a run that did everything right.
   */
  pool.on('error', () => undefined);
  pool.on('connect', (client) => client.on('error', () => undefined));
  try {
    return await verify(pool);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/**
 * The five questions to ask a restored database, and the report is all five.
 *
 * Exported because `doctor --verify-restore` is the same thing pointed at a
 * database somebody restored by hand: the checks belong here, beside the
 * command that makes the scratch database, rather than in `doctor`'s own list
 * where they would need a manifest nothing else there has.
 */
export async function verifyRestore(
  url: string,
  manifest: BackupManifest | null,
  env: NodeJS.ProcessEnv = process.env,
  outpostRole?: string,
): Promise<VerifyReport> {
  return withVerifyPool(url, async (pool) => {
    const checks: VerifyCheck[] = [];
    const { role } = await resolveDumpRole(pool);
    // 1. Migrations.
    const applied = await withRestoreReader(pool, role, (client) =>
      client.query<{ n: number }>('select count(*)::int as n from drizzle.__drizzle_migrations'),
    ).catch(() => null);
    if (applied === null) {
      checks.push(
        failed(
          'migrations',
          'the restored database has no drizzle.__drizzle_migrations table',
          'Either the dump was taken before `ocmgr migrate` ever ran, or pg_restore skipped the `drizzle` schema. A database with no migration record cannot be upgraded by the next release.',
        ),
      );
    } else if (manifest !== null && applied.rows[0]?.n !== manifest.migrations) {
      checks.push(
        failed(
          'migrations',
          `${applied.rows[0]?.n} migrations restored, ${manifest.migrations} in the manifest`,
          'The restore did not bring back every migration row, which means the next `ocmgr migrate` would try to re-apply migrations this database already has.',
        ),
      );
    } else {
      checks.push(
        ok(
          'migrations',
          `${applied.rows[0]?.n} applied${manifest === null ? '' : ', as the manifest says'}`,
        ),
      );
    }

    // 2. Row counts, per table, against the manifest.
    const rows = await withRestoreReader(pool, role, tableRowCounts);
    if (manifest === null) {
      checks.push(
        failed(
          'row_counts',
          `no manifest, so ${Object.keys(rows).length} tables restored with nothing to compare them against`,
          'A dump restores its own contents by definition; only the manifest can say whether those contents are what the database held. Keep the `.manifest.json` beside the dump.',
        ),
      );
    } else {
      const wrong: string[] = [];
      for (const [table, expected] of Object.entries(manifest.rows)) {
        const got = rows[table];
        if (got === undefined) wrong.push(`${table} missing (expected ${expected})`);
        else if (got !== expected) wrong.push(`${table} ${got} ≠ ${expected}`);
      }
      // Every full-backup writer, including v1, counts every ordinary public
      // table. A missing entry leaves that table's restored rows unverified.
      for (const table of Object.keys(rows)) {
        if (!Object.hasOwn(manifest.rows, table)) wrong.push(`${table} absent from manifest`);
      }
      if (wrong.length > 0) {
        checks.push(
          failed(
            'row_counts',
            wrong.slice(0, 10).join(', ') +
              (wrong.length > 10 ? ` (+${wrong.length - 10} more)` : ''),
            manifest.snapshot === false
              ? 'This manifest was counted outside the dump’s own snapshot (the server would not export one), so a busy instance can differ by a few rows without anything being wrong. Re-run the backup on a connection that is not behind a transaction pooler to get an exact yardstick.'
              : 'The restored public tables and their counts must match the manifest. Check that this manifest came from this backup.',
          ),
        );
      } else {
        const total = Object.values(rows).reduce((a, b) => a + b, 0);
        checks.push(
          ok(
            'row_counts',
            `${Object.keys(manifest.rows).length} tables, ${total} rows, every count matching`,
          ),
        );
      }
    }

    // 3. Apply the same ENABLE, FORCE and tenant policy checks as doctor.
    let rls: VerifyCheck = await rlsCheck(pool);
    const wrongOwners = await verifyAnalyticsOwners(pool);
    if (wrongOwners.length)
      rls = failed(
        'rls',
        [!rls.ok && rls.detail, `Unsafe database object ownership: ${wrongOwners.join(', ')}`]
          .filter(Boolean)
          .join('. '),
        'Restore with ocmgr restore before serving this database. Analytics and member search require their restricted object owners.',
      );
    try {
      await checkOutpostOwnership(pool, manifest, outpostRole, false);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      rls = failed(
        'rls',
        [!rls.ok && rls.detail, error.message].filter(Boolean).join('. '),
        error.hint ?? '',
      );
    }
    checks.push(rls);

    // 4. The canary: can `ocmgr_app` read one workspace, and only one?
    checks.push(await canaryRead(pool, role));

    // 5. Restored ciphertext must open with the separately backed-up master keys.
    // Use this restored pool, never the source database; pass the caller's env.
    checks.push(await vaultCheck(pool, env));
    return { ok: checks.every((c) => c.ok), checks };
  });
}

/**
 * A read through the whole tenancy machinery, as the role that serves it.
 *
 * Everything above is catalogue metadata: a policy can exist and still not be
 * what anybody thought it was. This is the only check that makes the restored
 * database behave — `SET ROLE ocmgr_app`, set the GUC, count a workspace's
 * members — and it also asserts the other half of ADR 0004: with no GUC set,
 * the same query returns nothing at all.
 */
async function canaryRead(pool: pg.Pool, role: string | null): Promise<VerifyCheck> {
  const name = 'tenant_read';
  try {
    return await withRestoreReader(pool, role, async (client) => {
      const { rows } = await client.query<{ workspace_id: string; n: number }>(
        `select workspace_id, count(*)::int as n from members group by 1 order by 2 desc limit 1`,
      );
      const top = rows[0];
      if (top === undefined) {
        return ok(
          name,
          'no members in this database, so there is nothing a tenant read could return',
        );
      }
      await client.query(`set local role ${APP_ROLE}`);
      const blind = await client.query<{ n: number }>('select count(*)::int as n from members');
      await client.query(`select set_config('app.workspace_id', $1, true)`, [top.workspace_id]);
      const scoped = await client.query<{ n: number }>('select count(*)::int as n from members');

      if (blind.rows[0]?.n !== 0) {
        return failed(
          name,
          `${blind.rows[0]?.n} members are visible to ${APP_ROLE} with no workspace set`,
          'RLS is not applying to the app role in the restored database. A missing GUC must yield zero rows, never all of them (ADR 0004).',
        );
      }
      if (scoped.rows[0]?.n !== top.n) {
        return failed(
          name,
          `${scoped.rows[0]?.n} of ${top.n} members visible with the workspace set`,
          'The policy is on, and it is hiding rows that belong to the workspace being read. A restored database that serves nothing is as bad as one that serves everything.',
        );
      }
      return ok(name, `${APP_ROLE} reads ${scoped.rows[0]?.n} members with the GUC and 0 without`);
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return failed(
      name,
      `could not read as ${APP_ROLE}: ${message}`,
      `The restoring role must be a member of ${APP_ROLE} to run this check — it is on any cluster the migrations built, because that is how \`db.tenant\` works.`,
    );
  }
}

/**
 * Say when nothing vouched for what is in a dump. A local file is never checked,
 * so with verify keys set that has to be said too: the operator who set them
 * expects a refusal, and copying the dump down first would skip it in silence.
 */
export function signatureNote(
  dump: { origin: string; authenticated: boolean },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (dump.authenticated) return null;
  if (dump.origin.startsWith('s3://'))
    return `The signature on ${dump.origin} was not checked, because OCMGR_BACKUP_VERIFY_KEYS is not set. Anybody who can write to the bucket could have replaced it.`;
  if (backupVerificationConfigured(env.OCMGR_BACKUP_VERIFY_KEYS))
    return `The signature on ${dump.origin} was not checked: OCMGR_BACKUP_VERIFY_KEYS applies only to a backup read from the bucket. Restore from its s3:// URL to have it checked.`;
  return null;
}

/**
 * When the dump was taken. An older signed backup is still a genuine one, so if
 * somebody deletes the newer ones, its date is the only thing that shows it.
 */
export function takenNote(
  manifest: Pick<BackupManifest, 'startedAt'> | null,
  now = Date.now(),
): string | null {
  if (manifest === null) return null;
  const hours = Math.max(0, Math.round((now - Date.parse(manifest.startedAt)) / 3_600_000));
  return `This backup was taken at ${manifest.startedAt} (${hours < 48 ? `${hours} hour(s)` : `${Math.floor(hours / 24)} days`} ago).`;
}

export interface RestoreTestResult extends VerifyReport {
  /** The database that was made and dropped. */
  scratch: string;
  dump: string;
  manifest: BackupManifest | null;
  /** The dump came from a bucket and its manifest's signature was checked. */
  authenticated: boolean;
  warnings: string[];
  /** Hourly overlay proof when an archive was supplied, with that archive's own signature check. */
  decisions?: import('./restore-decisions.js').DecisionOverlayResult & {
    dump: string;
    authenticated: boolean;
  };
  /** Seconds from `create database` to `drop database`. */
  seconds: number;
}

/**
 * Restore the newest dump into a database made for the purpose, check it, drop
 * it. Non-zero exit on any mismatch is the caller's job; `ok` is the answer.
 */
interface RestoreTestOptions {
  spec?: string;
  privkey?: string;
  keepScratch?: boolean;
  decisions?: string;
  outpostRole?: string;
}

export async function runRestoreTest(
  url: string,
  options: RestoreTestOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<RestoreTestResult> {
  await requireTool('pg_restore');
  const source = await resolveDump(options.spec, env);
  await refuseDecisionsArchive(source);
  try {
    return await testResolvedDump(url, source, options, env);
  } finally {
    await source.cleanup();
  }
}

/** Keep cleanup around preparation too: keys, binaries and connections can fail. */
async function testResolvedDump(
  url: string,
  source: DumpSource,
  options: RestoreTestOptions,
  env: NodeJS.ProcessEnv,
): Promise<RestoreTestResult> {
  const identity = source.encrypted ? await readIdentity(options.privkey, env) : null;
  if (identity !== null) await requireTool('age', '--version');

  const started = Date.now();
  // Several containers can start in the same millisecond under the same PID.
  const scratch = `ocmgr_restore_test_${randomUUID().replaceAll('-', '')}_${process.pid}`;
  const admin = databaseClient({ connectionString: url, connectionTimeoutMillis: 10_000 });
  // This connection is idle while pg_restore uses its own socket. A server
  // restart or idle-session timeout must not become an unhandled error event
  // that skips cleanup of the decrypted scratch database.
  admin.on('error', () => undefined);
  try {
    await admin.connect();
  } catch (error) {
    await admin.end().catch(() => undefined);
    throw error;
  }
  const creation = admin.query(`create database "${scratch}"`);
  const dropCreatedDatabase = async (): Promise<void> => {
    const statement = `drop database if exists "${scratch}" with (force)`;
    try {
      await admin.query(statement);
      return;
    } catch {
      // A disconnected Client cannot reconnect. Only retry the idempotent
      // DROP for the scratch database this run successfully created.
    }
    // An immediate reconnect can hit the same brief outage. Give the
    // connection one more chance without repeating the restore.
    for (const wait of [0, 2_000]) {
      if (wait) await delay(wait);
      const recovery = databaseClient({ connectionString: url, connectionTimeoutMillis: 10_000 });
      recovery.on('error', () => undefined);
      try {
        await recovery.connect();
        await recovery.query(statement);
        return;
      } catch {
        // Every attempt needs its own connection, even after a lost reply.
      } finally {
        await recovery.end().catch(() => undefined);
      }
    }
    throw new CliError(
      'DATABASE',
      `restore-test could not drop scratch database "${scratch}"`,
      'The scratch database may still contain restored personal data. Reconnect to the same Postgres cluster and drop this database before considering the restore test complete.',
    );
  };
  // A signal can arrive while CREATE is pending. Only its successful reply
  // authorizes cleanup. A duplicate name belongs to a different run, and a
  // lost reply can only leave an empty database since no restore has started.
  let cleanup: Promise<void> | undefined;
  const dropScratch = () => (cleanup ??= creation.then(dropCreatedDatabase, () => undefined));
  /*
   * A `finally` covers a throw and covers nothing else.
   *
   * Between `create database` and `drop database` there is a full, decrypted,
   * unencrypted-at-rest copy of every workspace on the production cluster. A
   * Ctrl-C at a terminal, or the SIGTERM a container gets when the deploy that
   * started this rolls, skips the `finally` entirely and leaves that copy
   * behind under a name nothing will ever look at again — growing a database
   * per interrupted run until somebody notices the disk. So the signals get the
   * same cleanup, synchronously enough to finish before the process goes.
   */
  let interrupted = false;
  const dropOnSignal = (signal: NodeJS.Signals) => {
    if (interrupted) return;
    interrupted = true;
    void dropScratch()
      .catch((err: unknown) => {
        // Synchronously, because the next thing that happens is the signal.
        // A drop that failed here is the one outcome this handler exists to
        // prevent, and a swallowed error leaves whoever finds the database
        // with no idea why it is there.
        const message = err instanceof Error ? err.message : String(err);
        try {
          writeSync(2, `restore-test: could not drop "${scratch}" on ${signal}: ${message}\n`);
        } catch {
          // A full pipe is not a reason to keep the process alive.
        }
      })
      .finally(() => {
        process.removeListener('SIGINT', dropOnSignal);
        process.removeListener('SIGTERM', dropOnSignal);
        process.kill(process.pid, signal);
      });
  };
  process.on('SIGINT', dropOnSignal);
  process.on('SIGTERM', dropOnSignal);
  try {
    await creation.catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      throw new CliError(
        'CONFIG',
        `could not create the scratch database: ${message}`,
        'restore-test makes a database on the same server and drops it afterwards, so the role in DATABASE_URL needs CREATEDB. `ALTER ROLE <role> CREATEDB;` from a superuser, once.',
      );
    });
    if (interrupted) throw new CliError('DATABASE', 'Scratch restore interrupted during creation.');
    /*
     * PUBLIC holds CONNECT on a new database, so for the minute or two this
     * exists every login role on the cluster can open it — including the ones
     * this project deliberately keeps narrow, and any other tenant of a shared
     * managed instance. The restored tables still force RLS, which is what the
     * check below proves; this is the belt to that pair of braces, and it costs
     * one statement.
     */
    await admin.query(`revoke connect on database "${scratch}" from public`);
    const scratchUrl = withDatabase(url, scratch);
    const { warnings } = await pgRestore(scratchUrl, source, identity);
    await restoreAnalyticsOwners(scratchUrl);
    await restoreOutpostOwners(scratchUrl, source.manifest, options.outpostRole);
    const report = await verifyRestore(scratchUrl, source.manifest, env, options.outpostRole);
    let decisions: RestoreTestResult['decisions'];
    if (options.decisions !== undefined && report.ok) {
      const archive = await resolveDump(options.decisions, env);
      try {
        const { overlayDecisions } = await import('./restore-decisions.js');
        const key = archive.encrypted ? await readIdentity(options.privkey, env) : null;
        decisions = {
          ...(await overlayDecisions(scratchUrl, archive, key)),
          dump: archive.origin,
          authenticated: archive.authenticated,
        };
        // Reapplying the archive must be idempotent after the member rebuild.
        const again = await overlayDecisions(scratchUrl, archive, key);
        const ok = again.tables.every((t) => t.inserted === 0 && t.updated === 0);
        // The hourly archive can replace the nightly workspace keys and canaries.
        const vault = await withVerifyPool(scratchUrl, (pool) => vaultCheck(pool, env));
        report.checks = report.checks.map((check) => (check.name === 'vault' ? vault : check));
        report.checks.push({
          name: 'decisions',
          ok,
          detail: ok
            ? 'Hourly archive applied and a second application changed no decision rows'
            : 'Hourly archive changed decision rows on its second application',
        });
        report.ok = vault.ok && ok;
      } finally {
        await archive.cleanup();
      }
    }
    return {
      ...report,
      ...(decisions === undefined ? {} : { decisions }),
      scratch,
      dump: source.origin,
      manifest: source.manifest,
      authenticated: source.authenticated,
      warnings,
      seconds: Math.round((Date.now() - started) / 1000),
    };
  } finally {
    try {
      if (options.keepScratch !== true) {
        // `with (force)` because the verification's own pool may not have let go
        // yet, and a scratch database left behind is a disk that fills up on the
        // week nobody reads the report.
        await dropScratch();
      }
    } finally {
      process.removeListener('SIGINT', dropOnSignal);
      process.removeListener('SIGTERM', dropOnSignal);
      await admin.end().catch(() => undefined);
    }
  }
}

/**
 * The cluster has to know the roles the dump's grants and policies name.
 *
 * Roles are cluster-wide and no dump carries them: `pg_dump` never emits
 * `CREATE ROLE`. Restoring onto a Postgres that has never run ocmgr's
 * migrations therefore produces one error per GRANT and per policy — dozens of
 * them, scrolling past, ending in a database that looks restored and cannot be
 * served. Asking first turns that into one sentence with the fix in it, and the
 * fix is a pleasing one: migrate a throwaway database on the same cluster,
 * because the roles it creates are shared by every database on it.
 */
export async function requireRestoreRoles(
  url: string,
  source: DumpSource,
  identity: string | null,
): Promise<void> {
  const needed = [APP_ROLE, REDACTOR_ROLE, KEY_RESOLVER_ROLE, SWEEPER_ROLE, AUTH_ROLE];
  const client = databaseClient({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const { rows } = await client.query<{ rolname: string; usable: boolean }>(
      `select r.rolname, pg_catalog.pg_has_role(current_user, r.oid, 'SET')
        and (${safeMemberSearchRole}) as usable from pg_catalog.pg_roles r where r.rolname = any($1::text[])`,
      [[...needed, 'ocmgr_member_search']],
    );
    const missing = needed.filter((r) => !rows.some((row) => row.rolname === r));
    if (missing.length) {
      throw new CliError(
        'CONFIG',
        `this cluster is missing ${missing.join(', ')}, which the dump’s grants and policies name`,
        'Roles are cluster-wide and no pg_dump carries them. Make them once, on this cluster, by migrating a throwaway database: `createdb cf_roles && DATABASE_URL=postgres://…/cf_roles ocmgr migrate` — then restore, and drop the throwaway.',
      );
    }
    if (rows.some((r) => r.rolname === 'ocmgr_member_search' && r.usable)) return;
  } finally {
    await client.end().catch(() => undefined);
  }
  // Old archives can predate indexed search. Inspect the actual archive,
  // including manifestless dumps, before writing anything to the target.
  let needsSearchRole = false;
  await runPgRestore({ args: ['--list'], env: {} }, source, identity, (entry) => {
    if (
      /^\d+; \d+ \d+ FUNCTION public (?:member_search_candidates|team_email_candidates)\(/.test(
        entry,
      )
    )
      needsSearchRole = true;
  });
  if (needsSearchRole) {
    throw new CliError(
      'CONFIG',
      'This backup requires a restricted ocmgr_member_search role that the restore user can SET.',
      'A non-superuser restore login needs SET TRUE and INHERIT FALSE for this role. Check its memberships, or provision it by migrating a throwaway database on the target cluster as the restore user.',
    );
  }
}

async function requireTool(command: string, arg = '--version'): Promise<void> {
  const version = await toolVersion(command, arg);
  if (version !== null) return;
  throw new CliError(
    'CONFIG',
    `${command} is not on PATH`,
    command === 'age'
      ? 'This dump is encrypted and `age` is what decrypts it: `apt-get install age`, `brew install age`. The shipped image carries it.'
      : 'Install the PostgreSQL client tools matching the server major version (`apt-get install postgresql-client-17`, `brew install libpq`). The shipped image carries them.',
  );
}

/**
 * A private key belongs in the environment or in a file, never in the argument
 * vector.
 *
 * `--privkey AGE-SECRET-KEY-1…` is the obvious way to type this and puts the
 * one secret that decrypts every backup into the shell's history file and into
 * `ps` for everybody with a login on the machine — the same reason
 * `pgDumpConnection` goes to the trouble of moving the database password into
 * `PGPASSWORD`. Both alternatives are already supported, so this refuses rather
 * than warns: a warning about a secret that has already been typed is a
 * warning about something that has already happened.
 */
function refusePrivkeyOnTheCommandLine(value: string | undefined): void {
  if (value === undefined || !value.startsWith('AGE-SECRET-KEY-')) return;
  throw new CliError(
    'USAGE',
    '--privkey was given the key itself, which puts it in your shell history and in `ps`',
    'Point --privkey at the file `age-keygen -o` wrote, or put the key in OCMGR_BACKUP_PRIVKEY — both reach the same place and neither is visible to another user on this machine. If it has already been run, treat that key as exposed: it decrypts every backup ever taken with its public half.',
  );
}

/** Validate before fetching a dump or handing credentials to a database client. */
export function validateDatabaseUrl(value: string, flag: string): void {
  try {
    const url = new URL(value);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
      throw new Error('not a PostgreSQL destination');
    }
    // Validate encoding and the same destination settings pg_restore will use.
    for (const component of [url.username, url.password, url.pathname]) {
      decodeURIComponent(component);
    }
    pgDumpConnection(value);
  } catch {
    // Never echo the supplied URL: it may contain the database password.
    throw new CliError(
      'USAGE',
      `${flag} must be a valid postgres:// or postgresql:// database URL`,
      'Use postgres://user:password@host:5432/database, with URL-encoded credentials.',
    );
  }
}

export function registerRestore(program: Command): void {
  program
    .command('restore')
    .option('--dry-run', 'Validate the archive and destination without restoring data')
    .description('Restore a dump into a database you name. Never into this one by accident')
    .argument(
      '[dump]',
      'A path, or an s3:// URL. Omitted: the newest dump in the bucket, or in the backup directory',
    )
    .requiredOption('--into <database-url>', 'The database to restore into. It should be empty')
    .option('--outpost-role <name>', 'Local role that should own restored Outpost delivery tables')
    .option(
      '--privkey <path>',
      'The file holding the age identity; defaults to $OCMGR_BACKUP_PRIVKEY. The key itself is refused here — it would land in your shell history',
    )
    .option(
      '--force',
      'Restore into a database that already has ocmgr tables in it. Not with --decisions, which applies only to a database entirely older than the archive',
    )
    .option(
      '--decisions',
      'The dump is an hourly ocmgr-decisions-… archive: apply it to a database restored from the nightly dump it follows, with the app stopped; refused if the database has activity after the archive. The archive wins for every decision row it holds; nothing is deleted',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            into: string;
            outpostRole?: string;
            privkey?: string;
            force?: boolean;
            decisions?: boolean;
          },
          dump: string | undefined,
        ) => {
          refusePrivkeyOnTheCommandLine(opts.privkey);
          validateDatabaseUrl(opts.into, '--into');
          if (opts.decisions === true && dump === undefined) {
            throw new CliError(
              'USAGE',
              '--decisions needs the archive to apply',
              'Name the hourly archive — a path, or an s3:// URL ending in ocmgr-decisions-…dump.age — after restoring the nightly dump it follows with `ocmgr restore <nightly> --into <url>`.',
            );
          }
          if (opts.decisions === true && opts.force === true) {
            throw new CliError(
              'USAGE',
              '--force cannot be used with --decisions',
              'An hourly archive is applied only to a database entirely older than it (the nightly dump it follows, freshly restored, with the app stopped), and on that database the archive wins for every decision row. On a database with activity after the archive there is no safe way to apply it, so there is no override: restore the nightly into a new database and apply the archive there.',
            );
          }
          await requireTool('pg_restore');
          const source = await resolveDump(dump);
          if (opts.decisions !== true) await refuseDecisionsArchive(source);
          for (const note of [takenNote(source.manifest), signatureNote(source)])
            if (note !== null) out.note(note);
          try {
            const identity = source.encrypted ? await readIdentity(opts.privkey) : null;
            if (identity !== null) await requireTool('age', '--version');
            if (opts.decisions === true) {
              // Loaded only for an overlay: a plain restore needs none of it.
              const { overlayDecisions } = await import('./restore-decisions.js');
              const result = await overlayDecisions(opts.into, source, identity, {
                dryRun: opts.dryRun === true,
              });
              const erased = result.tables.reduce((n, t) => n + t.erased, 0);
              if (erased > 0)
                out.note(
                  `${erased} archived row(s) are about a person this database has erased, and were not applied.`,
                );
              const skipped = result.tables.reduce((n, t) => n + t.skipped, 0);
              const kept = result.tables.reduce((n, t) => n + t.notInArchive, 0);
              if (skipped > 0)
                out.note(
                  `${skipped} archived row(s) name a member, identity or workspace this database does not have, and were not applied.`,
                );
              if (kept > 0)
                out.note(
                  `${kept} row(s) here are not in the archive (removed after the nightly dump, or newer than the archive) and were left in place.`,
                );
              out.note(
                result.dryRun
                  ? `Dry run: nothing was written to ${describe(opts.into)}.`
                  : `Applied ${source.origin} to ${describe(opts.into)}. Next, against it, once per workspace (profiles, organisations and segments are derived from the members the restored links make): ${result.next.join('; ')}`,
              );
              out.result({
                dump: source.origin,
                into: describe(opts.into),
                authenticated: source.authenticated,
                ...result,
              });
              return;
            }
            await requireRestoreRoles(opts.into, source, identity);
            await refuseNonEmpty(opts.into, opts.force === true);
            if (opts.dryRun === true) {
              await pgRestore(null, source, identity);
              out.result({
                dryRun: true,
                dump: source.origin,
                into: describe(opts.into),
                encrypted: source.encrypted,
                manifest: source.manifest,
                authenticated: source.authenticated,
              });
              return;
            }
            const { warnings } = await pgRestore(opts.into, source, identity);
            await restoreAnalyticsOwners(opts.into);
            await restoreOutpostOwners(opts.into, source.manifest, opts.outpostRole);
            const report = await verifyRestore(
              opts.into,
              source.manifest,
              process.env,
              opts.outpostRole,
            );
            for (const check of report.checks) {
              if (!check.ok) out.note(`${check.name}: ${check.detail} — ${check.hint ?? ''}`);
            }
            out.note(
              report.ok
                ? `Restored ${source.origin} into ${describe(opts.into)}, and it checks out against the manifest.`
                : `Restored ${source.origin} into ${describe(opts.into)}, but the checks above did not pass. Read them before pointing anything at this database.`,
            );
            out.result({
              dump: source.origin,
              into: describe(opts.into),
              authenticated: source.authenticated,
              warnings,
              ...report,
            });
            if (!report.ok) process.exitCode = 1;
          } finally {
            await source.cleanup();
          }
        },
      ),
    );

  program
    .command('restore-test')
    .option('--outpost-role <name>', 'Local role that should own restored Outpost delivery tables')
    .option('--dry-run', 'Inspect the archive without creating the temporary restore database')
    .description(
      'Restore the newest dump into a scratch database, check it against its manifest, and drop it',
    )
    .argument('[dump]', 'A path or an s3:// URL; omitted, the newest dump this instance can find')
    .option(
      '--privkey <path>',
      'The file holding the age identity; defaults to $OCMGR_BACKUP_PRIVKEY. The key itself is refused here — it would land in your shell history',
    )
    .option(
      '--decisions <archive>',
      'Also apply this hourly archive and verify an idempotent second overlay',
    )
    .option('--keep-scratch', 'Leave the scratch database behind, to look at what failed')
    .action(
      withOutput(
        async (out, opts: GlobalOptions & RestoreTestOptions, dump: string | undefined) => {
          refusePrivkeyOnTheCommandLine(opts.privkey);
          const url = databaseUrl();
          if (opts.dryRun === true) {
            const source = await resolveDump(dump);
            await source.cleanup();
            out.result({
              dryRun: true,
              dump: source.origin,
              manifest: source.manifest,
              authenticated: source.authenticated,
            });
            return;
          }
          const startedAt = new Date();
          const result = await runRestoreTest(url, {
            ...(dump === undefined ? {} : { spec: dump }),
            ...(opts.privkey === undefined ? {} : { privkey: opts.privkey }),
            ...(opts.keepScratch === true ? { keepScratch: true } : {}),
            ...(opts.decisions === undefined ? {} : { decisions: opts.decisions }),
            ...(opts.outpostRole === undefined ? {} : { outpostRole: opts.outpostRole }),
          }).catch(async (error: unknown) => {
            // A rejected archive or failed scratch restore has no verification
            // report, but it still supersedes the last proof in instance ops.
            await recordBackupRun(url, {
              kind: 'restore_test',
              status: 'failed',
              startedAt,
              error: SAFE_BACKUP_ERROR,
            }).catch(() => undefined);
            throw error;
          });
          /*
           * The proof goes in the same table the backups do (migration 0040),
           * so `GET /v1/ops` can answer both halves of the only question that
           * matters: when did this last back up, and when did anybody last
           * check that the backup is a database.
           */
          const recorded = await recordBackupRun(url, {
            kind: 'restore_test',
            status: result.ok ? 'ok' : 'failed',
            startedAt,
            ...RestoreHistoryMetadata.parse(result.manifest ?? {}),
            // Shared history is metadata only. The operator's terminal result
            // below retains the full manifest, source and actionable diagnostics.
            details: safeRestoreDetails({ checks: result.checks, seconds: result.seconds }) ?? {},
            error: result.ok ? null : SAFE_BACKUP_ERROR,
          });
          if (recorded.error !== null) {
            out.note(
              `The restore test ran, but ops.backup_runs was not written: ${recorded.error}`,
            );
          }
          for (const check of result.checks) {
            out.note(`${check.ok ? 'ok    ' : 'FAILED'} ${check.name}: ${check.detail}`);
            if (!check.ok && check.hint !== undefined) out.note(`       ${check.hint}`);
          }
          for (const note of [
            takenNote(result.manifest),
            signatureNote({ origin: result.dump, authenticated: result.authenticated }),
            result.decisions === undefined
              ? null
              : signatureNote({
                  origin: result.decisions.dump,
                  authenticated: result.decisions.authenticated,
                }),
          ])
            if (note !== null) out.note(note);
          out.note(
            result.ok
              ? `${result.dump} restores, and the restored database is the one the manifest describes (${result.seconds}s).`
              : `${result.dump} restored, but verification failed. Read the failed checks before using this database.`,
          );
          out.result(result);
          if (!result.ok) process.exitCode = 1;
        },
      ),
    );
}

/**
 * An hourly archive holds decision rows and no schema, so restoring one as
 * though it were the nightly dump fails on its first table, in pg_restore's
 * words. Say which of the two it is before anything is written.
 */
async function refuseDecisionsArchive(source: DumpSource): Promise<void> {
  const name = source.manifest?.file ?? basename(source.origin);
  if (!backupNameMatcher('decisions')(name)) return;
  await source.cleanup();
  throw new CliError(
    'USAGE',
    `${name} is an hourly decisions archive, which has no schema and cannot make a database on its own`,
    'Restore the nightly dump it follows first (`ocmgr restore <nightly> --into <url>`), then apply this one with `ocmgr restore <archive> --decisions --into <url>`.',
  );
}

/** A restore over a database that already holds a community is not a restore. */
async function refuseNonEmpty(url: string, force: boolean): Promise<void> {
  if (force) return;
  const client = databaseClient({ connectionString: url, connectionTimeoutMillis: 10_000 });
  await client.connect().catch((err: unknown) => {
    throw new CliError(
      'DATABASE',
      `could not reach ${describe(url)}`,
      err instanceof Error ? err.message : String(err),
    );
  });
  try {
    const { rows } = await client.query<{ n: number }>(
      `select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'`,
    );
    const n = rows[0]?.n ?? 0;
    if (n > 0) {
      throw new CliError(
        'CONFLICT',
        `${describe(url)} already has ${n} tables in public`,
        'Restore into an empty database — `createdb ocmgr_restored` — and point DATABASE_URL at it when it checks out. `--force` restores anyway, over whatever is there, which pg_restore will half-do and half-refuse.',
      );
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Exported for the `restore --into` guard's own test, and for nothing else. */
export const _internals = { describe, withDatabase, majorVersion };
