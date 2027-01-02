/**
 * `ocmgr backup` — the copy that survives losing the account (ADR 0014).
 *
 * A provider's point-in-time recovery and the compose stack's volume are both the
 * *same* copy as the database: they protect against a bad migration and a bad
 * afternoon, and against nothing that takes the whole account or the whole box
 * with it. This is the other one, and the whole of what makes it a backup
 * rather than a file is that it leaves the machine encrypted and that somebody
 * has restored one.
 *
 * **`pg_dump` is spawned, not reimplemented.** A custom-format dump is
 * `pg_restore`'s input, is selective, compresses, and is a format two decades
 * of operators already know how to hold. Anything written here would be a
 * worse one that only this project can read — the opposite of an exit plan
 * (ADR 0011).
 *
 * **`pgboss.archive` is excluded, data only.** It is the queue's own record of
 * completed jobs; on a busy instance it is most of the bytes and none of the
 * value, and a restore that recreated it would replay nothing. The *table* is
 * still in the dump, so a restore has a schema pg-boss recognises.
 *
 * **Encryption is a pipe, not a step.** The plaintext dump never touches the
 * disk when a recipient is configured: `pg_dump` writes to `age`'s stdin and
 * `age` writes the file. A two-step version leaves a readable copy of every
 * address in the community in a directory somebody forgot about, for however
 * long it takes the second step to finish — and for ever when it fails.
 *
 * **The manifest is what makes a restore checkable.** A dump that restores
 * without error can still be a dump of a database that was already broken, so
 * every run writes the migration head, an exact row count per public table and
 * the ciphertext's SHA-256 beside it — all three taken *in the snapshot the
 * dump was taken in*, so they are a yardstick rather than an approximation.
 * With `OCMGR_BACKUP_SIGNING_KEY` a remote manifest is also signed, by a key the
 * bucket never holds, so replacing both objects cannot replace that yardstick.
 * `ocmgr restore-test` is what compares them, weekly and on demand.
 *
 * **The upload is what makes it a backup.** `OCMGR_BACKUP_S3_URL` sends
 * the ciphertext and its manifest to a bucket and reads the object back with a
 * HEAD; without one the dump is a file on the same disk as the database, which
 * the command says out loud. `backup-s3.ts` is that half. Retention off the
 * machine is a bucket lifecycle rule, not a delete loop here; retention *on*
 * the machine is `--keep`, 14 by default.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  BACKUP_ROLE,
  databaseClient,
  databasePool,
  INSTANT_FORMAT,
  tolerateLostConnections,
} from '@ocmgr/db';
import { SAFE_BACKUP_ERROR } from '@ocmgr/engine';
import type { Command } from 'commander';
import type pg from 'pg';
import {
  type BackupManifest,
  backupSigningConfigured,
  backupSigningKeyProblem,
  signBackupManifest,
} from './backup-manifest.js';

export type { BackupManifest, RemoteCopy } from './backup-manifest.js';

import { databaseUrl } from '../context.js';
import { CliError } from '../errors.js';
import { probeWritable } from '../fs-probe.js';
import {
  backupName,
  backupNameMatcher,
  compareBackupNames,
  localDumpPublication,
} from './backup-name.js';
import { outpostTableOwners } from './backup-outpost.js';
import { type RecordOutcome, recordBackupRun } from './backup-runs.js';
import {
  keyFor,
  objectUrl,
  type S3Target,
  s3TargetFromEnv,
  type UploadResult,
  uploadFile,
} from './backup-s3.js';
import { type GlobalOptions, withOutput } from './shared.js';

/** Data we would restore and immediately throw away. The table itself stays. */
export const EXCLUDED_TABLE_DATA = 'pgboss.archive';

/** How many dumps a directory keeps before the oldest is deleted. */
export const DEFAULT_KEEP = 14;

/**
 * Where dumps go when nothing says otherwise.
 *
 * Under `OCMGR_DATA_DIR` because that is the one directory the image, the
 * compose file and `doctor`'s `data_dir` check all already agree about — and
 * because on the hosted stack it is *ephemeral*, so a backup needs an
 * off-machine destination.
 */
export function backupDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OCMGR_BACKUP_DIR;
  if (explicit !== undefined && explicit !== '') return explicit;
  return join(env.OCMGR_DATA_DIR ?? '/data', 'backups');
}

export interface BackupResult {
  path: string;
  manifestPath: string;
  manifest: BackupManifest;
  /** Files this run deleted to honour `--keep`. */
  pruned: string[];
  /** The archive upload. Verification here covers both the archive and its sidecar. */
  upload: UploadResult | null;
}

/** The resolved host:port/database, without user credentials. */
export function describeDatabase(url: string): string {
  const connection = databaseClient({ connectionString: url });
  return `${connection.host}:${connection.port}/${connection.database}`;
}

/**
 * Exact row counts for every table in `public`, in one query.
 *
 * `pg_stat_user_tables.n_live_tup` is the cheap answer and the wrong one: it is
 * an estimate maintained by the autovacuum daemon, so a manifest built from it
 * would make a restore check that passes on a database missing rows. This runs
 * a real `count(*)` per table through `query_to_xml`, which is one round trip
 * instead of one per table and is exact.
 */
export async function tableRowCounts(
  q: Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>,
): Promise<Record<string, number>> {
  const { rows } = await q.query<{ relname: string; n: string }>(`
    select c.relname,
           (xpath(
              '/row/c/text()',
              query_to_xml(format('select count(*) as c from %I.%I', n.nspname, c.relname),
                           false, true, '')
            ))[1]::text as n
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r'
     order by c.relname
  `);
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.relname] = Number(row.n ?? 0);
  return counts;
}

/** Is this binary on PATH, and what does it say its version is? */
export function toolVersion(command: string, arg = '--version'): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(command, [arg], { stdio: ['ignore', 'pipe', 'ignore'] });
    let text = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      text += chunk.toString();
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? text.trim() : null));
  });
}

/** `pg_dump (PostgreSQL) 17.4` → 17. Null when the string is not one of those. */
export function majorVersion(version: string | null): number | null {
  const m = version === null ? null : /(\d+)\.\d+/.exec(version);
  return m === null ? null : Number(m[1]);
}

/**
 * Refuse before spawning anything, and name the fix.
 *
 * `pg_dump` older than the server is not a warning: it exits with "server
 * version N; pg_dump version M" and writes nothing. The shipped image carries
 * `postgresql-client-17` and `age` for exactly this reason, so a refusal here
 * means the command is being run somewhere else. Finding out before anything is
 * spawned, with the sentence that fixes it, is the difference between a nightly
 * backup that never ran and one that failed loudly on the first attempt.
 */
async function requirePgDump(serverMajor: number): Promise<string> {
  const version = await toolVersion('pg_dump');
  if (version === null) {
    throw new CliError(
      'CONFIG',
      'pg_dump is not on PATH',
      'Install the PostgreSQL client tools matching the server major version — `apt-get install postgresql-client-17`, or `brew install libpq`. The shipped image carries them, so this is a backup being taken from somewhere else: run it inside the container (`docker compose exec app ocmgr backup`), or install them here.',
    );
  }
  const major = majorVersion(version);
  if (major !== null && major < serverMajor) {
    throw new CliError(
      'CONFIG',
      `pg_dump is ${major} and the server is ${serverMajor}`,
      `pg_dump refuses to dump a server newer than itself and writes nothing. Install postgresql-client-${serverMajor}.`,
    );
  }
  return version;
}

/**
 * The read-only, NOLOGIN role a dump is taken as (migration 0042).
 *
 * Re-exported rather than defined: the name is `@ocmgr/db`'s, beside the
 * other roles, because migration 0042 has to agree with it and a second
 * copy here could drift.
 */
export { BACKUP_ROLE };

/** How the dump will read past row-level security, and how good an answer it is. */
export interface DumpRole {
  /** `SET ROLE` to this before dumping, or `null` to dump as the login role. */
  role: string | null;
  /** What made it possible, for the manifest and for `doctor`. */
  via: 'backup_role' | 'bypassrls' | 'superuser';
}

/**
 * Work out how this connection is going to read every row — and prefer the
 * narrow way (ADR 0014, ground rule 3).
 *
 * Every tenant table carries FORCE ROW LEVEL SECURITY, which applies to the
 * table's *owner* too (ADR 0004 — that is the point of FORCE). `pg_dump` runs
 * with `row_security = off`, which asks Postgres to error rather than silently
 * return a subset, so on a connection that neither is a superuser nor holds
 * BYPASSRLS the dump dies partway through with:
 *
 *     query would be affected by row-level security policy for table "activity_events"
 *
 * — after it has already written a header and some tables, so the file left
 * behind looks like a backup. The alternative pg_dump offers,
 * `--enable-row-security`, is *worse*: with no `app.workspace_id` set it dumps
 * every tenant table as empty and exits 0, which is a nightly backup of
 * nothing that nobody notices until the restore.
 *
 * Migration 0042 gives BYPASSRLS to a dedicated NOLOGIN, read-only role with
 * `pg_read_all_data`, granted to the migrator with INHERIT FALSE. An ordinary
 * connection using `DATABASE_URL` does not inherit the exemption. The order of
 * preference is:
 *
 * 1. `SET ROLE ocmgr_backup` — nothing on this connection holds the
 *    exemption until the dump asks for it, and nothing else can.
 * 2. The login role's own BYPASSRLS, on an install that grants it directly
 *    or on a superuser cluster where the migration cannot run. The manifest
 *    records its use, and `doctor` says what it costs.
 * 3. Neither: refuse before spawning anything, and name the fix — two lines
 *    aimed at a role that cannot log in.
 */
export async function resolveDumpRole(pool: Pick<pg.Pool, 'query'>): Promise<DumpRole> {
  const { rows } = await pool.query<{
    role: string;
    superuser: boolean;
    bypass: boolean;
    can_set: boolean;
    role_bypasses: boolean;
    reads_all: boolean;
  }>(
    `select current_user as role,
            r.rolsuper as superuser,
            r.rolbypassrls as bypass,
            coalesce(pg_has_role(current_user, b.oid, 'SET'), false) as can_set,
            coalesce(b.rolbypassrls, false) as role_bypasses,
            coalesce(pg_has_role(b.oid, 'pg_read_all_data', 'USAGE'), false) as reads_all
       from pg_roles r left join pg_roles b on b.rolname = $1 where r.rolname = current_user`,
    [BACKUP_ROLE],
  );
  const row = rows[0];
  // No row at all is a connection whose `current_user` is not in `pg_roles`,
  // which no ordinary Postgres does; treat it as "cannot tell" and let pg_dump
  // be the one to complain, rather than refusing a backup over a catalogue
  // oddity.
  if (row === undefined) return { role: null, via: 'superuser' };
  if (row.can_set && row.role_bypasses) {
    if (row.reads_all) return { role: BACKUP_ROLE, via: 'backup_role' };
    // The same repair `doctor` names: pg_dump would fail on a later schema.
    throw new CliError(
      'CONFIG',
      `${BACKUP_ROLE} bypasses RLS but lacks inherited read access to all schemas`,
      `Existing table grants do not cover schemas created later, including pg-boss. Run \`ocmgr migrate\`; if this remains, once as a superuser: GRANT pg_read_all_data TO ${BACKUP_ROLE} WITH INHERIT TRUE; Keep the login role's membership in ${BACKUP_ROLE} WITH INHERIT FALSE, SET TRUE.`,
    );
  }
  if (row.bypass) return { role: null, via: 'bypassrls' };
  if (row.superuser) return { role: null, via: 'superuser' };
  throw new CliError(
    'CONFIG',
    `${row.role} cannot read past row-level security, so pg_dump would fail partway through`,
    `Every tenant table forces RLS, and that applies to the owner. Migration 0042 makes ${BACKUP_ROLE} for exactly this — a NOLOGIN, read-only role — but only a superuser can hand out the exemption, so run \`ocmgr migrate\` and then, once, as a superuser: ALTER ROLE ${BACKUP_ROLE} BYPASSRLS; GRANT pg_read_all_data TO ${BACKUP_ROLE} WITH INHERIT TRUE; GRANT ${BACKUP_ROLE} TO ${row.role} WITH INHERIT FALSE, SET TRUE; — do not put BYPASSRLS on ${row.role} itself, which is the credential every process here logs in with. And do not reach for pg_dump --enable-row-security: it would exit 0 having dumped every tenant table empty.`,
  );
}

/**
 * A hybrid post-quantum recipient (ML-KEM-768 with X25519, age 1.3+).
 *
 * A dump is the one copy of every tenant's rows that is kept for weeks and sent
 * somewhere else. Encrypted to a classic X25519 key, it can be decrypted later
 * by whoever kept a copy once X25519 falls, which is the whole of the
 * "harvest now, decrypt later" argument. `doctor` fails a classic key;
 * `backup` still takes the dump, because a classic backup beats none.
 */
export function isPostQuantumRecipient(recipient: string): boolean {
  return recipient.startsWith('age1pq1');
}

/**
 * Whether this `age --version` can encrypt to an `age1pq1…` recipient. 1.3 is
 * the first release that reads them natively; Debian bookworm ships 1.1. A
 * version string that names no number (a development build) is let through,
 * and age answers for itself.
 */
export function ageReadsPostQuantum(version: string): boolean {
  const parsed = /(\d+)\.(\d+)/.exec(version);
  if (!parsed) return true;
  const major = Number(parsed[1]);
  const minor = Number(parsed[2]);
  return major > 1 || (major === 1 && minor >= 3);
}

/** Validate the configured encryption tool and recipient before a dump or health check. */
export async function backupRecipientProblem(
  recipient: string,
): Promise<{ detail: string; hint: string } | null> {
  if (!/^age1[0-9a-z]{50,}$/.test(recipient)) {
    return {
      detail: 'OCMGR_BACKUP_PUBKEY is not an age recipient',
      hint: 'Set the public half printed by age-keygen. Keep the private identity on the restore runner.',
    };
  }
  const version = await toolVersion('age');
  if (version === null) {
    return {
      detail: 'a recipient is configured but `age` is not on PATH',
      hint: 'Install age 1.3 or later, or run the backup in the shipped image.',
    };
  }
  if (!isPostQuantumRecipient(recipient)) return null;
  if (!ageReadsPostQuantum(version)) {
    return {
      detail: `OCMGR_BACKUP_PUBKEY is a post-quantum key and age ${version} cannot encrypt to it`,
      hint: 'Install age 1.3 or later, or run the backup in the shipped image.',
    };
  }
  // Let age validate the full native key, including its checksum. The probe
  // receives EOF and discards ciphertext. Only pass a native PQ encoding.
  if (/^age1pq1[ac-hj-np-z02-9]+$/.test(recipient)) {
    const usable = await new Promise<boolean>((resolve) => {
      const probe = spawn('age', ['-r', recipient], { stdio: 'ignore' });
      probe.once('error', () => resolve(false));
      probe.once('close', (code) => resolve(code === 0));
    });
    if (usable) return null;
  }
  return {
    detail: 'age cannot encrypt to the configured post-quantum recipient',
    hint: 'Copy the complete public key from `age-keygen -y backup-key.txt` on the restore runner into OCMGR_BACKUP_PUBKEY.',
  };
}

/**
 * The connection, taken apart so the password can travel in the environment.
 *
 * `pg_dump 'postgres://user:password@host/db'` is the obvious call and puts a
 * password in the argument vector, which `ps` shows to everybody with a shell
 * on the machine — including, on a shared box, everybody who is not supposed to
 * have the database. libpq reads `PGPASSWORD` instead, and the rest of the URL
 * is safe to pass as flags.
 */
export function pgDumpConnection(url: string): {
  args: string[];
  env: Record<string, string | undefined>;
} {
  const parsed = new URL(url);
  // Resolve exactly as the clients that hold the backup snapshot and check a
  // restore destination. URL query overrides and PG* defaults can change the
  // target; reading only the URL authority could check one server and restore
  // into another. Constructing a Client parses settings without connecting.
  const connection = databaseClient({ connectionString: url });
  // libpq interprets these --dbname values as a second connection string,
  // unlike node-postgres, which treats them as literal database names.
  if (
    connection.database?.includes('=') ||
    /^postgres(?:ql)?:\/\//.test(connection.database ?? '')
  ) {
    throw new CliError('USAGE', 'Database name cannot be interpreted safely by PostgreSQL tools');
  }
  const args = [
    `--host=${connection.host}`,
    `--port=${connection.port}`,
    `--dbname=${connection.database}`,
  ];
  if (connection.user) args.push(`--username=${connection.user}`);
  // libpq alone understands hostaddr and service-file settings. Inheriting
  // either could redirect the subprocess away from the node-postgres target.
  const env: Record<string, string | undefined> = {
    PGCONNECT_TIMEOUT: '10',
    PGHOSTADDR: undefined,
    // spawn omits undefined entries. An empty string is a service name to
    // libpq, which fails before connecting with `definition of service "" not found`.
    PGSERVICE: undefined,
  };
  if (connection.password) env.PGPASSWORD = connection.password;
  // node-postgres and libpq give the same sslmode names different meanings.
  // Use the snapshot client's effective TLS policy for dump and restore too.
  const ssl = connection.ssl as pg.ClientConfig['ssl'];
  const parameters = Object.fromEntries(parsed.searchParams);
  if (ssl) {
    const options = typeof ssl === 'object' ? ssl : {};
    env.PGSSLMODE = 'verify-full';
    if (options.rejectUnauthorized === false) env.PGSSLMODE = 'require';
    else if (options.checkServerIdentity) env.PGSSLMODE = 'verify-ca';
    env.PGGSSENCMODE = 'disable';
    if (env.PGSSLMODE === 'verify-full') {
      env.PGSSLROOTCERT = parameters.sslrootcert || process.env.PGSSLROOTCERT || 'system';
    }
    for (const [name, variable] of [
      ['sslrootcert', 'PGSSLROOTCERT'],
      ['sslcert', 'PGSSLCERT'],
      ['sslkey', 'PGSSLKEY'],
      ['sslnegotiation', 'PGSSLNEGOTIATION'],
      ['ssl_min_protocol_version', 'PGSSLMINPROTOCOLVERSION'],
      ['ssl_max_protocol_version', 'PGSSLMAXPROTOCOLVERSION'],
    ] as const) {
      if (parameters[name]) env[variable] = parameters[name];
    }
  } else if (parameters.sslmode === 'disable' || parameters.ssl === '0') {
    env.PGSSLMODE = 'disable';
  }
  return { args, env };
}

/**
 * What a dump is called while it is being written.
 *
 * A dump is written under this name and published under its own only once `pg_dump`
 * (and `age`) have exited cleanly. Removing a partial file on failure covers
 * every failure this process lives through; it cannot cover the one it does
 * not — `serve --embedded-worker` stopped mid-dump by a deploy, the OOM killer,
 * a host reboot — and a truncated `ocmgr-<stamp>.dump` left under the real name
 * is the newest file `restore` and `restore-test` pick and one of the `--keep`
 * that `prune` counts. Under this name no reader matches it, and `prune` clears
 * it once it is plainly abandoned.
 */
export const PARTIAL_SUFFIX = '.partial';

/**
 * How long a partial dump goes untouched before `prune` treats it as abandoned.
 * The nightly job's own expiry: no dump a worker is still running is older.
 */
export const STALE_PARTIAL_MS = 6 * 60 * 60 * 1000;

/** `pg_dump | age > file`, or `pg_dump > file`, hashing on the way past. */
export async function dumpTo(
  path: string,
  url: string,
  recipient: string | null,
  onlyTables: readonly string[] | null = null,
  snapshot: string | null = null,
  dumpRole: DumpRole = { role: null, via: 'superuser' },
  keepPartialForUpload = false,
): Promise<{ bytes: number; sha256: string }> {
  const connection = pgDumpConnection(url);
  const dump = spawn(
    'pg_dump',
    [
      '--format=custom',
      /*
       * `--no-owner` and *not* `--no-privileges`: ownership is local, but grants
       * are required for the restored database to serve tenant queries.
       *
       * Ownership is a property of the machine: the role that restores a dump
       * owns what it restores, and `ALTER TABLE … OWNER TO ocmgr_migrator`
       * in the file is an error per object on any cluster where that role
       * happens not to exist.
       *
       * The GRANTs are not. `ocmgr_app` — the role every tenant
       * transaction runs as — has no rights at all except the ones migration
       * 0002 grants it, so a dump taken with `--no-privileges` restores a
       * database that is complete, correct, RLS-forced and *unservable*: the
       * first query the app makes is `permission denied for table members`.
       * `restore-test`'s tenant read checks those grants. A restore onto a
       * cluster with no ocmgr roles reports one error per grant, which is why
       * `ocmgr restore` looks for those roles first and says how to make
       * them.
       */
      '--no-owner',
      ...(onlyTables === null
        ? [`--exclude-table-data=${EXCLUDED_TABLE_DATA}`]
        : // The hourly dump names its tables instead, and takes their data
          // only: it is a rescue file for the decisions people made, restored
          // into a database whose schema the migrations already built, not a
          // second copy of the whole instance. `--strict-names` because pg_dump
          // otherwise drops a `--table` that matches nothing whenever another
          // one matches: a renamed decision table would vanish from every
          // hourly archive with the run still recorded as ok.
          ['--data-only', '--strict-names', ...onlyTables.map((t) => `--table=${t}`)]),
      // The same instant the row counts were taken in, exported by a
      // transaction the caller is holding open for as long as this runs.
      ...(snapshot === null ? [] : [`--snapshot=${snapshot}`]),
      /*
       * `SET ROLE ocmgr_backup` before anything is read (migration 0042).
       * The exemption from row-level security that a dump needs belongs to this
       * role and not to the credential in `DATABASE_URL`, so the login role
       * stays as constrained as every other process on the instance and the
       * one thing that can read every tenant cannot log in.
       */
      ...(dumpRole.role === null ? [] : [`--role=${dumpRole.role}`]),
      ...connection.args,
    ],
    { env: { ...process.env, ...connection.env }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  dump.stderr?.setEncoding('utf8');
  let stderr = '';
  dump.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });

  const hash = createHash('sha256');
  let bytes = 0;
  const partial = `${path}${PARTIAL_SUFFIX}`;
  const file = createWriteStream(partial, { mode: 0o600, flags: 'wx' });
  let ownsPartial = false;
  file.once('open', () => {
    ownsPartial = true;
  });

  const encryption = recipient === null ? null : spawnAge(dump, recipient);
  const source = encryption === null ? (dump.stdout as NodeJS.ReadableStream) : encryption.stdout;
  source.on('data', (chunk: Buffer) => {
    hash.update(chunk);
    bytes += chunk.length;
  });

  const exited = new Promise<void>((resolve, reject) => {
    dump.on('error', reject);
    dump.on('close', (code) => {
      if (code === 0) resolve();
      else
        reject(
          new CliError(
            'DATABASE',
            `pg_dump exited ${code}`,
            stderr.trim() === ''
              ? 'Check DATABASE_URL reaches the server and the role may read every table.'
              : stderr.trim().split('\n').slice(-3).join(' '),
          ),
        );
    });
  });

  const writing = pipeline(source, file);
  try {
    await Promise.all([writing, exited, encryption?.exited ?? Promise.resolve()]);
  } catch (err) {
    dump.kill('SIGTERM');
    encryption?.stop();
    file.destroy();
    // Wait for the file descriptor to close before removing the partial file;
    // otherwise an in-flight open can recreate it after cleanup has returned.
    await writing.catch(() => undefined);
    // A partial file is worse than none: it looks like a backup in a listing
    // and restores into nothing.
    if (ownsPartial) await rm(partial, { force: true });
    throw err;
  }
  // Publish atomically without replacing an already completed backup.
  await link(partial, path).catch(async (err: unknown) => {
    await rm(partial, { force: true });
    throw err;
  });
  if (!keepPartialForUpload) await rm(partial);
  return { bytes, sha256: hash.digest('hex') };
}

/**
 * `age -r <recipient>` on the dump's stdout: the ciphertext stream, and a
 * promise for the encryption having actually finished.
 *
 * The promise is the whole of why this returns a pair. `age` ending its stdout
 * ends the pipeline whether it ended because the file was written or because it
 * died — an OOM kill on a 3am dump of a large community is the realistic one —
 * and a version of this that only waited on `pg_dump` would take the truncated
 * ciphertext, hash it, upload it, HEAD it, and record `status: ok` for a file
 * that decrypts to nothing. `age` is not chatty on success, so its stderr is
 * captured rather than inherited and becomes the hint.
 */
function spawnAge(
  dump: ReturnType<typeof spawn>,
  recipient: string,
): { stdout: NodeJS.ReadableStream; exited: Promise<void>; stop(): void } {
  const age = spawn('age', ['-r', recipient], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  age.stderr?.setEncoding('utf8');
  age.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  // An early age exit closes this pipe while pg_dump can still be writing.
  // Its exit status reports the failure; EPIPE must not crash the worker.
  age.stdin?.on('error', () => {});
  dump.stdout?.pipe(age.stdin as NodeJS.WritableStream);
  const exited = new Promise<void>((resolve, reject) => {
    age.on('error', reject);
    age.on('close', (code) => {
      if (code === 0) return resolve();
      reject(
        new CliError(
          'CONFIG',
          `age exited ${code} while encrypting the dump`,
          stderr.trim() === ''
            ? 'The ciphertext is truncated and would not decrypt. Check OCMGR_BACKUP_PUBKEY is the recipient you meant, and that the process was not killed for memory.'
            : stderr.trim().split('\n').slice(-3).join(' '),
        ),
      );
    });
  });
  return {
    stdout: age.stdout as NodeJS.ReadableStream,
    exited,
    stop: () => {
      age.kill('SIGTERM');
    },
  };
}

/**
 * Delete all but the newest `keep` dumps of *this kind*, and each one's
 * manifest with it.
 *
 * Per kind, not per directory. The nightly full dumps and the hourly decisions
 * dumps share `/data/backups`, and a single count would have the hourly job
 * quietly deleting last night's full backup within a day of being switched on —
 * the retention setting of the smallest, most frequent thing winning over the
 * one that matters. The stamp always starts with a digit and a label never
 * does, which is what makes the two namespaces separable by name.
 */
export async function prune(
  dir: string,
  keep: number,
  label = '',
  now = Date.now(),
): Promise<string[]> {
  const matches = backupNameMatcher(label);
  const entries = await readdir(dir);
  /*
   * A partial dump left by a process that died mid-write is the size of a dump
   * and is nobody's: no reader matches its name, so without this each one sits
   * in the directory for ever. Only once it has gone untouched for longer than
   * any dump runs — one that is still being written is touched every second.
   */
  const publishing = new Set<string>();
  for (const name of entries) {
    if (!name.endsWith(PARTIAL_SUFFIX)) continue;
    const staged = name.slice(0, -PARTIAL_SUFFIX.length);
    const final = staged.replace(/\.manifest\.json$/, '');
    if (!matches(final)) continue;
    const at = await stat(join(dir, name)).then(
      (s) => s.mtimeMs,
      () => now,
    );
    if (now - at > STALE_PARTIAL_MS) await rm(join(dir, name), { force: true });
    else publishing.add(final);
  }
  const names = entries.filter((n) => matches(n) && !publishing.has(n));
  if (names.length <= keep) return [];
  let retained = 0;
  const doomed: string[] = [];
  for (const name of names.sort((a, b) => compareBackupNames(b, a))) {
    if (retained >= keep) doomed.push(name);
    else if ((await localDumpPublication(dir, name)) !== 'incomplete') retained++;
  }
  for (const name of doomed) {
    await rm(join(dir, name), { force: true });
    await rm(join(dir, `${name}.manifest.json`), { force: true });
  }
  return doomed;
}

/**
 * Decision/configuration tables carried by the hourly rescue archive (ADR 0014).
 * Source observations and activity stay in the full backup, including manual
 * fragments and contributions which cannot be fetched again. This is not a
 * complete backup of every human-authored value.
 *
 * segment_memberships mixes derived history with human status/snooze decisions
 * on filter-selected members. pg_dump selects whole tables, so preserving those
 * decisions also carries the history and increases the hourly archive's size.
 *
 * Connection ciphertext travels with its wrapped workspace key and canary.
 * A key created or rotated since the nightly dump cannot be reconstructed from
 * the master key alone. API-key hashes and revocations are decisions too: a
 * recovery must not revive a key somebody revoked during the day.
 * Master keys remain separately backed up outside the database (ADR 0015).
 *
 * workspace_logos is here for the uploads; it holds at most two small images a
 * workspace.
 */
export const DECISION_TABLES = [
  'links',
  'negative_assertions',
  'profile_overrides',
  'review_items',
  'match_decisions',
  'tags',
  'member_tags',
  'segments',
  'segment_members',
  'segment_memberships',
  'custom_fields',
  'member_custom_values',
  'organisation_tags',
  'organisation_custom_values',
  'organisation_aliases',
  'organisation_exclusions',
  'activity_tags',
  'label_duplicates',
  'notes',
  'note_revisions',
  'reports',
  'report_stars',
  'routing_rules',
  'sinks',
  'connections',
  'instance_app_installations',
  'instance_app_lifecycle_receipts',
  'workspace_keys',
  'vault_canary',
  'api_keys',
  'workspace_settings',
  'workspace_logos',
] as const;

export interface BackupOptions {
  dir?: string;
  recipient?: string | null;
  keep?: number;
  /**
   * The off-machine copy. `undefined` reads the environment; `null` is an
   * explicit "local only", which is what `--no-upload` and the tests pass.
   */
  s3?: S3Target | null;
  /** Dedicated manifest signer. `undefined` reads OCMGR_BACKUP_SIGNING_KEY. */
  signingKey?: string | null;
  /** `pg_dump -t` this list instead of the whole database (the hourly dump). */
  onlyTables?: readonly string[] | null;
  /** Distinguishes one run's files from another's: `ocmgr-<label>-<stamp>`. */
  label?: string;
}

export function backupUploadProblem(
  target: S3Target | null,
  recipient: string | null | undefined,
  signingKey?: string | null,
) {
  if (!target) return null;
  if (!recipient) {
    return {
      detail:
        'An S3 backup requires OCMGR_BACKUP_PUBKEY or an explicit age recipient. No dump will be written or uploaded.',
      hint: 'Set OCMGR_BACKUP_PUBKEY to the public key from `age-keygen -pq` and keep the private key off this instance. For a local-only backup use `ocmgr backup --no-upload`.',
    };
  }
  return backupSigningKeyProblem(signingKey);
}

export async function runBackup(
  url: string,
  options: BackupOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<BackupResult> {
  const dir = options.dir ?? backupDir(env);
  const recipient =
    options.recipient === undefined ? (env.OCMGR_BACKUP_PUBKEY ?? null) || null : options.recipient;
  const keep = options.keep ?? DEFAULT_KEEP;
  const target = options.s3 === undefined ? s3TargetFromEnv(env) : options.s3;
  const signingKey =
    options.signingKey === undefined ? env.OCMGR_BACKUP_SIGNING_KEY : options.signingKey;
  const onlyTables = options.onlyTables ?? null;
  const uploadProblem = backupUploadProblem(target, recipient, signingKey);
  if (uploadProblem) throw new CliError('CONFIG', uploadProblem.detail, uploadProblem.hint);

  /*
   * This runs inside `serve --embedded-worker` and `ocmgr worker` for as long as
   * a dump takes, holding a client checked out for the snapshot. A session the
   * server ends meanwhile — a Postgres restart, a failover — is an `error` event
   * on that client (or on the pool, for an idle one), and unheard it is thrown
   * from a socket callback and takes the whole process down with it. Heard, the
   * dump fails like any other dump and the run is recorded as failed.
   */
  const pool = tolerateLostConnections(
    databasePool({ connectionString: url, max: 2, connectionTimeoutMillis: 5_000 }),
  );
  let serverVersion: string;
  let migrations = 0;
  try {
    const version = await pool.query<{ v: string; started_at: string }>(
      `select current_setting('server_version') as v, to_char(clock_timestamp() at time zone 'UTC', $1) as started_at`,
      [INSTANT_FORMAT],
    );
    const server = version.rows[0];
    if (!server) throw new CliError('DATABASE', 'Could not read the database version and time.');
    serverVersion = server.v;
    // With no exported snapshot, use the earlier boundary from this same database clock.
    let startedAt = server.started_at;

    const serverMajor = majorVersion(serverVersion) ?? 0;
    await requirePgDump(serverMajor);
    const dumpRole = await resolveDumpRole(pool);
    if (recipient !== null) {
      const problem = await backupRecipientProblem(recipient);
      if (problem) throw new CliError('CONFIG', problem.detail, problem.hint);
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });

    /*
     * The counts and the dump are the *same instant*, or the manifest is a lie
     * on any instance that is still taking webhooks.
     *
     * `pg_dump` opens its own repeatable-read transaction, so counting first
     * through a second connection and dumping second describes two moments a
     * few seconds apart — and `restore-test` would then fail every week on a
     * busy install for exactly the reason nobody wants it to: not because the
     * restore is wrong, but because the yardstick was measured elsewhere. So
     * the counting transaction exports its snapshot, `pg_dump --snapshot` joins
     * it, and this one stays open until the dump has finished with it.
     *
     * A server that refuses to export one (a transaction pooler in the way; ADR
     * 0004 says not to use one, and somebody will) falls back to counting
     * without it, and the manifest says which happened rather than pretending.
     */
    const client = await pool.connect();
    let snapshot: string | null = null;
    let rows: Record<string, number>;
    try {
      await client.query('begin isolation level repeatable read read only');
      /*
       * The counting has to see what the dump sees, or the manifest is a
       * yardstick measured with a different ruler. As `ocmgr_backup` that
       * is every row; as a login role without BYPASSRLS (migration 0042),
       * `count(*) from members` with no `app.workspace_id` set
       * is *zero*, and the manifest would record a database that is empty and
       * every restore would then pass against it. `SET LOCAL`, so the role
       * lasts exactly as long as this transaction.
       */
      if (dumpRole.role !== null) await client.query(`set local role ${dumpRole.role}`);
      const exported = await client.query<{ s: string; started_at: string }>(
        `select pg_export_snapshot() as s, to_char(transaction_timestamp() at time zone 'UTC', $1) as started_at`,
        [INSTANT_FORMAT],
      );
      const boundary = exported.rows[0];
      if (boundary) {
        snapshot = boundary.s;
        startedAt = boundary.started_at;
      }
    } catch {
      snapshot = null;
      await client.query('rollback').catch(() => undefined);
    }
    try {
      if (snapshot === null && dumpRole.role !== null) {
        // No snapshot, so the counts come from a fresh transaction on the same
        // client — which still has to be opened as the dumping role.
        await client.query('begin read only');
        await client.query(`set local role ${dumpRole.role}`);
      }
      const reader = snapshot === null && dumpRole.role === null ? pool : client;
      rows = await tableRowCounts(reader);
      const outpostTables = onlyTables === null ? await outpostTableOwners(reader) : undefined;
      /*
       * The migration head, read through the same eyes as everything else.
       *
       * The dumping role may be the only role with SELECT on
       * `drizzle.__drizzle_migrations`. Reading as the login role and swallowing
       * a failure into `0` would put `migrations: 0` in the manifest, causing
       * `restore-test` to reject a valid backup when it compares the restored
       * migration count. So a count that cannot be read fails the backup
       * here, naming the table, instead of being written down as `0` (or, in
       * a snapshot transaction, aborting it and failing later in `pg_dump`
       * with an error that says nothing about why).
       */
      let applied: { rows: { n: number }[] };
      try {
        applied = await (snapshot === null && dumpRole.role === null ? pool : client).query<{
          n: number;
        }>('select count(*)::int as n from drizzle.__drizzle_migrations');
      } catch (err) {
        throw new CliError(
          'DATABASE',
          `Could not read the migration count from drizzle.__drizzle_migrations: ${
            err instanceof Error ? err.message : String(err)
          }`,
          'A manifest needs the migration head so a restore can be checked against it. Run `ocmgr migrate`, and check that the dumping role may read the drizzle schema.',
        );
      }
      const head = applied.rows[0]?.n;
      if (head === undefined)
        throw new CliError('DATABASE', 'The migration count query returned no row.');
      migrations = head;

      const label = options.label ?? '';
      const file = backupName(startedAt, label, recipient !== null);
      const path = join(dir, file);
      const { bytes, sha256 } = await dumpTo(
        path,
        url,
        recipient,
        onlyTables,
        snapshot,
        dumpRole,
        true,
      );
      const result = await finishBackup({
        file,
        path,
        bytes,
        sha256,
        startedAt,
        recipient,
        url,
        serverVersion,
        migrations,
        rows,
        outpostTables,
        onlyTables,
        snapshot: snapshot !== null,
        target,
        signingKey: target === null ? null : (signingKey ?? null),
      }).finally(() => rm(`${path}${PARTIAL_SUFFIX}`, { force: true }));
      return { ...result, pruned: await prune(dir, keep, label) };
    } finally {
      // Either transaction — the snapshot one or the plain read-only one the
      // fallback opened — has to be ended before the client goes back.
      await client.query('commit').catch(() => undefined);
      client.release();
    }
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/** Write the manifest and replicate both files while their local paths are reserved. */
async function finishBackup(input: {
  file: string;
  path: string;
  bytes: number;
  sha256: string;
  startedAt: string;
  recipient: string | null;
  url: string;
  serverVersion: string;
  migrations: number;
  rows: Record<string, number>;
  outpostTables: Record<string, string> | undefined;
  onlyTables: readonly string[] | null;
  snapshot: boolean;
  target: S3Target | null;
  signingKey: string | null;
}): Promise<Omit<BackupResult, 'pruned'>> {
  const { bytes, sha256, file, path, recipient, onlyTables, target, startedAt } = input;

  /*
   * Upload before the manifest is written, so the manifest can say whether the
   * copy left the machine. The order also decides what a half-finished run
   * leaves behind: a dump with no manifest beside it, which `restore-test`
   * refuses and `prune` still ages out — rather than a manifest claiming a
   * backup that is only on the disk it was meant to leave.
   */
  let upload: UploadResult | null = null;
  if (target !== null) {
    upload = await uploadFile(target, keyFor(target, file), path, {
      bytes,
      sha256,
      contentType: 'application/octet-stream',
    });
  }

  const fields = {
    startedAt,
    finishedAt: new Date().toISOString(),
    file,
    bytes,
    sha256,
    encrypted: recipient !== null,
    recipient,
    source: describeDatabase(input.url),
    serverVersion: input.serverVersion,
    migrations: input.migrations,
    rows: input.rows,
    snapshot: input.snapshot,
    excludedTableData: onlyTables === null ? [EXCLUDED_TABLE_DATA] : [],
    remote:
      upload === null
        ? null
        : { url: upload.url, key: upload.key, verified: upload.verified, etag: upload.etag },
    onlyTables: onlyTables === null ? null : [...onlyTables],
    ...(input.outpostTables === undefined ? {} : { outpostTables: input.outpostTables }),
  };
  let manifest: BackupManifest;
  if (target === null || !backupSigningConfigured(input.signingKey)) {
    manifest = { version: 2, ...fields };
  } else {
    manifest = signBackupManifest(
      {
        version: 3,
        format: 'postgresql-custom',
        ...fields,
        remote: fields.remote === null ? null : { ...fields.remote, bucket: target.bucket },
      },
      input.signingKey,
    );
  }
  const manifestPath = `${path}.manifest.json`;
  const body = `${JSON.stringify(manifest, null, 2)}\n`;
  const partialManifest = `${manifestPath}${PARTIAL_SUFFIX}`;
  const handle = await open(partialManifest, 'wx', 0o600);
  try {
    await handle.writeFile(body);
    await link(partialManifest, manifestPath);
  } finally {
    await handle.close();
    await rm(partialManifest, { force: true });
  }
  if (target !== null && upload !== null) {
    // Beside the dump, under the same name plus `.manifest.json`, because that
    // is where `restore-test` looks for it in a directory and there is no
    // reason for the bucket to be arranged differently from the disk.
    const sidecar = await uploadFile(
      target,
      keyFor(target, `${file}.manifest.json`),
      manifestPath,
      {
        bytes: Buffer.byteLength(body),
        sha256: createHash('sha256').update(body).digest('hex'),
        contentType: 'application/json',
      },
    );
    upload = { ...upload, verified: upload.verified && sidecar.verified };
  }

  return {
    path,
    manifestPath,
    manifest,
    upload,
  };
}

/**
 * One run, recorded whatever happens: the shape both the command and the
 * nightly job use (ADR 0014).
 *
 * Three outcomes, and the middle one is the reason this is not just
 * `runBackup`. **ok** is a dump written and, when a bucket is configured, read
 * back from it. **skipped** is an instance with nowhere to write at all — no
 * bucket and no writable directory — which is a supported way to run and must
 * not page anybody at 3am; the row says `skipped` and `doctor` is where that
 * gets argued about. **failed** records the row and then re-throws, so a
 * command exits non-zero with its hint and a job goes to its retry, rather
 * than a backup quietly not happening for a month.
 */
export interface BackupOutcome {
  status: 'ok' | 'skipped';
  result: BackupResult | null;
  /** Why there was nothing to do, when there was nothing to do. */
  skipReason: string | null;
  /** The `ops.backup_runs` row, or why there is not one. */
  recorded: RecordOutcome;
}

/** Can a dump actually land here? Asked before pg_dump, not after. */
async function writable(dir: string): Promise<boolean> {
  return (await probeWritable(dir, '.ocmgr-backup-probe', { mode: 0o700 })).ok;
}

/**
 * The advisory lock every dump takes, so two never run at once.
 *
 * `system.backup` is a singleton queue and so is `system.backup_decisions`, and
 * that stops each from overlapping *itself* while doing nothing about the pair:
 * the nightly runs at 03:00 and the hourly at 03:17, so any full dump that
 * takes more than seventeen minutes — which is most of them on a community
 * worth backing up — has a second `pg_dump` reading the same database and
 * competing for the same disk. A queue policy could not fix it either, since
 * they are different queues, and neither could one cover the third case: an
 * operator running `ocmgr backup` by hand at exactly the wrong moment.
 *
 * A lock in the database covers all three, because the database is the one
 * thing every dump has in common. `pg_try_advisory_lock` rather than
 * `pg_advisory_lock`: an hourly job that *waited* for the nightly would come
 * back at 03:47 having achieved a dump nobody wanted, and by then the next
 * hour's is due. Not getting it is a skip, which is the honest word for it.
 *
 * The number is arbitrary and only has to differ from the migration lock and
 * the test harness's.
 */
const BACKUP_ADVISORY_LOCK = 7_201_401;

/** Holds the lock for `fn`, or reports that somebody else has it. */
async function withDumpLock<T>(
  url: string,
  fn: () => Promise<T>,
): Promise<{ held: true; value: T } | { held: false }> {
  const client = databaseClient({ connectionString: url, connectionTimeoutMillis: 5_000 });
  // Held for the whole dump: a session ended under it must fail the dump's
  // bookkeeping, not crash the worker (see `runBackup`'s pool).
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (err) {
    await client.end().catch(() => undefined);
    throw err;
  }
  try {
    const { rows } = await client.query<{ got: boolean }>(
      'select pg_try_advisory_lock($1) as got',
      [BACKUP_ADVISORY_LOCK],
    );
    if (rows[0]?.got !== true) return { held: false };
    return { held: true, value: await fn() };
  } finally {
    // Session-level, so it outlives the transaction and has to be given back by
    // hand — and `end()` would do it anyway, which is the belt to this brace.
    await client
      .query('select pg_advisory_unlock($1)', [BACKUP_ADVISORY_LOCK])
      .catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

export async function backupAndRecord(
  url: string,
  options: BackupOptions & { decisions?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<BackupOutcome> {
  const dir = options.dir ?? backupDir(env);
  const kind = options.decisions === true ? ('decisions' as const) : ('full' as const);
  const startedAt = new Date();
  let runTarget: string | null = null;
  let result: BackupResult;
  try {
    const target = options.s3 === undefined ? s3TargetFromEnv(env) : options.s3;
    runTarget = target === null ? dir : objectUrl(target, keyFor(target, ''));
    if (target === null && !(await writable(dir))) {
      const skipReason = `no OCMGR_BACKUP_S3_URL and ${dir} is not writable`;
      return {
        status: 'skipped',
        result: null,
        skipReason,
        recorded: await recordBackupRun(url, {
          kind,
          status: 'skipped',
          startedAt,
          target: dir,
          error: skipReason,
        }),
      };
    }

    const locked = await withDumpLock(url, () =>
      runBackup(
        url,
        {
          ...options,
          dir,
          s3: target,
          ...(options.decisions === true
            ? { onlyTables: options.onlyTables ?? DECISION_TABLES, label: 'decisions' }
            : {}),
        },
        env,
      ),
    );
    if (!locked.held) {
      const skipReason = 'another dump of this database is already running';
      return {
        status: 'skipped',
        result: null,
        skipReason,
        recorded: await recordBackupRun(url, {
          kind,
          status: 'skipped',
          startedAt,
          target: runTarget,
          error: skipReason,
        }),
      };
    }
    result = locked.value;
  } catch (err) {
    await recordBackupRun(url, {
      kind,
      status: 'failed',
      startedAt,
      target: runTarget,
      // Storage responses may echo credentials; this history is shared by tenants.
      error: SAFE_BACKUP_ERROR,
    });
    throw err;
  }

  return {
    status: 'ok',
    result,
    skipReason: null,
    recorded: await recordBackupRun(url, {
      kind,
      status: 'ok',
      startedAt,
      finishedAt: new Date(result.manifest.finishedAt),
      file: result.manifest.file,
      bytes: result.manifest.bytes,
      sha256: result.manifest.sha256,
      target: result.upload === null ? dir : result.upload.url,
      offMachine: result.upload?.verified ?? false,
      encrypted: result.manifest.encrypted,
      // Custom Outpost roles and partition names are only needed on the
      // operator's recovery sidecar, not in shared instance history.
      details: { ...result.manifest, outpostTables: undefined },
    }),
  };
}

/** `--keep <n>`: a whole number of dumps, at least the one this run writes. */
function positiveKeep(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < 1) {
    throw new CliError(
      'USAGE',
      `--keep must be a whole number of at least 1, got "${raw}"`,
      `It is how many dumps the directory keeps; older ones are deleted. The default is ${DEFAULT_KEEP}.`,
    );
  }
  return n;
}

export function registerBackup(program: Command): void {
  program
    .command('backup')
    .option('--dry-run', 'Report the destination, encryption and retention without creating a dump')
    .description('Dump this database to an encrypted file, with a manifest a restore can check')
    .option('--out <dir>', 'Where the dump goes; defaults to $OCMGR_BACKUP_DIR or /data/backups')
    .option(
      '--recipient <age-public-key>',
      'Encrypt to this age recipient; defaults to $OCMGR_BACKUP_PUBKEY. Without one the dump is written in the clear and is never uploaded to OCMGR_BACKUP_S3_URL',
    )
    .option('--keep <n>', `How many dumps to keep in that directory (default ${DEFAULT_KEEP})`)
    .option(
      '--decisions',
      'Dump only the tables holding what people decided — links, negative assertions, overrides, labels, rules — instead of the whole database. The hourly companion to the nightly full dump',
    )
    .option(
      '--no-upload',
      'Write the dump locally and do not copy it to OCMGR_BACKUP_S3_URL, even when one is configured',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            out?: string;
            recipient?: string;
            keep?: string;
            decisions?: boolean;
            upload?: boolean;
          },
        ) => {
          /*
           * Validated before anything else: `prune` deletes every dump past the
           * newest `keep`, so `--keep abc` (NaN) or `--keep 0` could delete every
           * dump in the directory, including the one this run writes. On an
           * instance with no bucket, that is the only copy.
           */
          const keep = positiveKeep(opts.keep);
          const url = databaseUrl();
          const dir = opts.out ?? backupDir();
          const recipient = opts.recipient ?? process.env.OCMGR_BACKUP_PUBKEY ?? null;
          const decisions = opts.decisions === true;
          // `--no-upload` is commander's negation of `--upload`, so the flag
          // arrives as `upload: false` and its absence as `undefined`.
          if (opts.dryRun === true) {
            const target = opts.upload === false ? null : s3TargetFromEnv();
            const problem = backupUploadProblem(
              target,
              recipient,
              process.env.OCMGR_BACKUP_SIGNING_KEY,
            );
            if (problem) throw new CliError('CONFIG', problem.detail, problem.hint);
            /*
             * `--dry-run` cannot be a rolled-back transaction: the write is a
             * file, not a row. It reports what it would do and touches nothing,
             * which is the same promise `avatars hash` makes for the same reason.
             */
            out.result({
              dryRun: true,
              dir,
              encrypted: recipient !== null && recipient !== '',
              signed:
                target !== null && backupSigningConfigured(process.env.OCMGR_BACKUP_SIGNING_KEY),
              keep: keep ?? DEFAULT_KEEP,
              excludedTableData: decisions ? [] : [EXCLUDED_TABLE_DATA],
              onlyTables: decisions ? [...DECISION_TABLES] : null,
              uploadTo: target === null ? null : objectUrl(target, keyFor(target, '')),
            });
            return;
          }
          const outcome = await backupAndRecord(url, {
            dir,
            recipient: recipient === '' ? null : recipient,
            ...(opts.upload === false ? { s3: null } : {}),
            decisions,
            ...(keep === undefined ? {} : { keep }),
          });
          if (outcome.status === 'skipped' || outcome.result === null) {
            out.note(
              `Nothing was backed up: ${outcome.skipReason}. That is recorded as a skipped run rather than a failure — but an instance with nowhere to write a dump has no second copy of anything.`,
            );
            out.result({ status: 'skipped', reason: outcome.skipReason });
            return;
          }
          const result = outcome.result;
          if (outcome.recorded.error !== null) {
            // The backup worked. Only its bookkeeping did not, and saying so is
            // better than a `/v1/ops` that reports a gap nobody can explain.
            out.note(`The dump is written, but ops.backup_runs was not: ${outcome.recorded.error}`);
          }
          if (!result.manifest.encrypted) {
            out.note(
              'This dump is NOT encrypted. It holds every address in the community in the clear. Set OCMGR_BACKUP_PUBKEY to an age recipient (`age-keygen -pq`) before this file goes anywhere off this machine.',
            );
          }
          out.note(
            `Wrote ${result.path} (${result.manifest.bytes} bytes). A backup nobody has restored is not a backup: \`ocmgr restore-test\` does it for you, into a scratch database it drops afterwards.`,
          );
          if (result.upload === null) {
            out.note(
              'This dump is on the same machine as the database it is of. Set OCMGR_BACKUP_S3_URL (and the AWS_* credentials) so a lost host is not a lost community.',
            );
          } else {
            out.note(
              `Uploaded to ${result.upload.url}. ${result.upload.verified ? 'Storage verification passed for the dump and its manifest.' : 'Storage verification failed for the dump or its manifest.'}`,
            );
            if (result.manifest.signature === undefined) {
              out.note(
                'This backup is not signed, so a restore cannot tell whether somebody replaced it in the bucket. Set OCMGR_BACKUP_SIGNING_KEY to sign the next one; deploy/.env.example has the command.',
              );
            }
          }
          if (result.pruned.length > 0) {
            out.note(`Pruned ${result.pruned.length} older dump(s).`);
          }
          out.result(result);
        },
      ),
    );
}
