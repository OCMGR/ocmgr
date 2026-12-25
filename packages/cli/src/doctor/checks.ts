import { CONNECTORS } from '@ocmgr/connectors';
import { createDb, type TenantDb } from '@ocmgr/db';
import { dataPiecesDir, listPieces, pieceRoots } from '@ocmgr/pieces-host';
import { statisticsPermission } from '@ocmgr/telemetry';
import {
  keyValues,
  metricEndpoint,
  metricsHost,
  metricsPushEnabled,
  traceEndpoint,
  traceSettings,
  tracesEnabled,
} from '@ocmgr/telemetry/config';
import { checkCanaries } from '@ocmgr/vault';
/**
 * The `doctor` checks: one function per question an operator (or the agent
 * standing in for one) would otherwise ask by hand.
 *
 * Each returns a `CheckResult` rather than throwing, because the point of the
 * command is to report everything wrong in one pass. A check that cannot apply
 * — no public URL configured, no GitHub token to probe — is `skipped`, which is
 * not a failure: `doctor` exits non-zero only on `failed`.
 */

import { readFileSync } from 'node:fs';
import { access, constants, readdir, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { describeTrustPolicy, parseTrustProxy, type TrustPolicy } from '@ocmgr/api';
import {
  billingConfigProblem,
  billingFromEnv,
  publicUrlOriginProblem,
  publicUrlProblem,
  usageMeterConfigProblem,
} from '@ocmgr/auth';
import { linkSettingsFrom } from '@ocmgr/core';
import { APP_ROLE, AUTH_ROLE, MIGRATIONS_FOLDER, OUTPOST_ROLE, schema } from '@ocmgr/db';
import { egressFetch, linkHostFingerprint } from '@ocmgr/engine';
import {
  apiBase,
  BOUNDARY_DESTINATION_KINDS,
  createOutpostClient,
  deliveryEgressDenied,
  OutpostConfigError,
  outpostConfig,
  outpostTenantId,
  queueDestinationsAllowed,
  sweepDeliveryBoundary,
} from '@ocmgr/events';
import { createJev, instanceJudgment } from '@ocmgr/judgment';
import pg from 'pg';
import {
  BACKUP_ROLE,
  backupDir,
  backupRecipientProblem,
  backupUploadProblem,
  isPostQuantumRecipient,
  toolVersion,
} from '../commands/backup.js';
import { hasUsableIdentity } from '../commands/backup-identity.js';
import { BackupManifestSchema } from '../commands/backup-manifest.js';
import { backupNameMatcher, backupSnapshotTime, newestLocalDump } from '../commands/backup-name.js';
import {
  headObject,
  keyFor,
  objectUrl,
  type S3Target,
  s3TargetFromEnv,
} from '../commands/backup-s3.js';
import { probeWritable } from '../fs-probe.js';
import { checkEnv, resolveEgressConfig } from './env.js';

// Every check's `docs_url` is this plus its anchor, and both halves have to be
// real: a hint that points at a 404 is worse than no hint, because the reader
// spends the time before finding that out. The anchors belong to `https://ocmgr.com/docs/self-hosting/setup`.
const DOCS = 'https://ocmgr.com/docs/self-hosting/setup';

export type CheckStatus = 'ok' | 'failed' | 'skipped';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  /** `false` only for `failed`; a skipped check has not found a problem. */
  ok: boolean;
  detail: string;
  hint?: string;
  /**
   * Snake_case because ADR 0019 names the error/report envelope
   * `{code, message, hint, docs_url}` and this is that envelope's report half.
   */
  docs_url: string;
}

function ok(name: string, detail: string, anchor: string): CheckResult {
  return {
    name,
    status: 'ok',
    ok: true,
    detail,
    docs_url:
      name === 'outpost' ? 'https://ocmgr.com/docs/self-hosting/profiles' : `${DOCS}#${anchor}`,
  };
}

function failed(name: string, detail: string, hint: string, anchor: string): CheckResult {
  return {
    name,
    status: 'failed',
    ok: false,
    detail,
    hint,
    docs_url:
      name === 'outpost' ? 'https://ocmgr.com/docs/self-hosting/profiles' : `${DOCS}#${anchor}`,
  };
}

function skipped(name: string, detail: string, hint: string, anchor: string): CheckResult {
  return {
    name,
    status: 'skipped',
    ok: true,
    detail,
    hint,
    docs_url:
      name === 'outpost' ? 'https://ocmgr.com/docs/self-hosting/profiles' : `${DOCS}#${anchor}`,
  };
}

/** Keep the deadline through body consumption, not only until headers arrive. */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  ms: number,
  request = fetch,
): Promise<Response> {
  const timeout = AbortSignal.timeout(ms);
  return request(url, {
    redirect: 'error',
    ...init,
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  });
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Provider-supplied labels are shown in terminals and support reports. */
function probeLabel(value: unknown, credential: string): string {
  if (typeof value !== 'string' || !value) return 'unknown';
  if (value.includes(credential.trim()) || /\p{Cc}/u.test(value)) return '[redacted]';
  return value.slice(0, 200);
}

// ---------------------------------------------------------------------------
// env
// ---------------------------------------------------------------------------

export function envCheck(env: NodeJS.ProcessEnv = process.env): CheckResult {
  const report = checkEnv(env);
  const fake = judgmentFakeProblem(env);
  if (!report.ok) {
    return failed(
      'env',
      [
        ...report.issues.map((i) => `${i.key}: ${i.message}`),
        ...(fake === null ? [] : [fake]),
      ].join('; '),
      'Fix the values in your .env (`ocmgr doctor --init` writes a template with every variable and a comment for each).',
      'environment',
    );
  }
  if (fake !== null) {
    return failed(
      'env',
      fake,
      'Unset OCMGR_JUDGMENT_FAKE on this instance. It exists for `ocmgr judgment eval --provider fake` on a development machine, and a public instance has no use for a stand-in that answers questions about real people with numbers nobody measured.',
      'judgment-fake',
    );
  }
  return ok('env', `${report.present.length} variable(s) set and well-formed`, 'environment');
}

/** `localhost`, `127.0.0.0/8` and `::1`: the hosts `@ocmgr/auth` treats as development. */
function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true;
  const octets = hostname.split('.');
  return (
    octets.length === 4 &&
    octets[0] === '127' &&
    octets.every((o) => /^\d+$/.test(o) && Number(o) <= 255)
  );
}

/** Warn about connector secrets shared across tenants or ignored by served requests. */
export async function envCredentialsCheck(
  env: NodeJS.ProcessEnv = process.env,
  db?: TenantDb,
): Promise<CheckResult> {
  const name = 'env_credentials';
  const anchor = 'connector-credentials';
  if (env.OCMGR_ENV_CREDENTIALS !== '1') {
    const variables = [
      ...new Set(
        Object.values(CONNECTORS).flatMap((connector) =>
          connector.setup.inputs.flatMap((input) =>
            input.kind === 'secret' && input.env && env[input.env] ? [input.env] : [],
          ),
        ),
      ),
    ].sort();
    return ok(
      name,
      variables.length === 0
        ? 'Served requests use connection vault credentials only'
        : `Warning: ${variables.map((variable) => `${variable} is set but served requests will not use it; store it on the connection with \`ocmgr connection create --secret\`, or set OCMGR_ENV_CREDENTIALS=1 on a single-tenant instance`).join('; ')}`,
      anchor,
    );
  }
  if (!db)
    return skipped(
      name,
      'Cannot check whether environment credentials are shared across workspaces',
      'Restore database access and run doctor again.',
      anchor,
    );
  try {
    const workspaces = await db.sweeper((tx) =>
      tx.select({ id: schema.workspaces.id }).from(schema.workspaces).limit(2),
    );
    return ok(
      name,
      workspaces.length > 1
        ? 'Warning: OCMGR_ENV_CREDENTIALS=1 shares connector secrets with every workspace, but this instance has more than one workspace. Unset it and store credentials on each connection with `ocmgr connection create --secret`.'
        : 'OCMGR_ENV_CREDENTIALS=1 enables environment credentials on this single-tenant instance',
      anchor,
    );
  } catch {
    return skipped(
      name,
      'Could not check the workspace count for environment credentials',
      'Check database access and migrations, then run doctor again.',
      anchor,
    );
  }
}

/**
 * The test-only fake judgment provider switched on where people can reach it.
 *
 * The schema accepts `OCMGR_JUDGMENT_FAKE=1` because a development machine
 * needs it, and it gates only `evaluate_judgment --provider fake` — but on an
 * instance with a public URL that is an admin able to have a stand-in answer
 * questions about real members, and nothing else would say so. A failure
 * rather than a skip, because a skip is green. Unset or loopback
 * `OCMGR_PUBLIC_URL` is a development machine, which is what the flag is for.
 */
function judgmentFakeProblem(env: NodeJS.ProcessEnv): string | null {
  if (env.OCMGR_JUDGMENT_FAKE !== '1') return null;
  const publicUrl = env.OCMGR_PUBLIC_URL;
  if (publicUrl === undefined || publicUrl === '') return null;
  let hostname: string;
  try {
    hostname = new URL(publicUrl).hostname;
  } catch {
    // A malformed URL is the public_url check's to report; this one does not
    // guess whether it was meant to be public.
    return null;
  }
  if (isLoopbackHost(hostname)) return null;
  return `OCMGR_JUDGMENT_FAKE=1 is set on an instance whose OCMGR_PUBLIC_URL (${hostname}) is not loopback`;
}

// ---------------------------------------------------------------------------
// postgres
// ---------------------------------------------------------------------------

export const MINIMUM_SERVER_VERSION_NUM = 160_000;

export async function postgresCheck(pool: pg.Pool): Promise<CheckResult> {
  try {
    const { rows } = await pool.query<{ num: string; version: string }>(
      "select current_setting('server_version_num') as num, version() as version",
    );
    const row = rows[0];
    if (row === undefined)
      return failed('postgres', 'no rows from version()', 'Retry.', 'postgres');
    const num = Number(row.num);
    const short = row.version.split(' ').slice(0, 2).join(' ');
    if (num < MINIMUM_SERVER_VERSION_NUM) {
      return failed(
        'postgres',
        `${short} is below the minimum (16)`,
        'The schema uses generated columns and `NULLS NOT DISTINCT`. Upgrade the server, or point DATABASE_URL at the bundled postgres:17.',
        'postgres',
      );
    }
    return ok('postgres', `reachable, ${short}`, 'postgres');
  } catch (err) {
    return failed(
      'postgres',
      `unreachable: ${message(err)}`,
      'Check DATABASE_URL, that the server is up (`docker compose ps db`) and that the credentials are right.',
      'postgres',
    );
  }
}

// ---------------------------------------------------------------------------
// extensions
// ---------------------------------------------------------------------------

export const REQUIRED_EXTENSIONS = ['pg_trgm', 'pgcrypto', 'unaccent'] as const;

export async function extensionsCheck(pool: pg.Pool): Promise<CheckResult> {
  try {
    const { rows } = await pool.query<{ extname: string }>(
      'select extname from pg_extension where extname = any($1::text[]) order by 1',
      [[...REQUIRED_EXTENSIONS]],
    );
    const have = new Set(rows.map((r) => r.extname));
    const missing = REQUIRED_EXTENSIONS.filter((e) => !have.has(e));
    if (missing.length === 0) return ok('extensions', REQUIRED_EXTENSIONS.join(', '), 'extensions');
    return failed(
      'extensions',
      `missing: ${missing.join(', ')}`,
      'Migration 0000 installs all three. Run `ocmgr migrate`; if it fails on CREATE EXTENSION, the login role needs to be a superuser once, or the extensions must be installed by an administrator.',
      'extensions',
    );
  } catch (err) {
    return failed('extensions', message(err), 'Check the database is reachable.', 'extensions');
  }
}

// ---------------------------------------------------------------------------
// migrations
// ---------------------------------------------------------------------------

/** One journal entry: the timestamp the migrator records for it, and its name. */
export interface JournalEntry {
  when: number;
  tag: string;
}

/** This build's migrations, in the order `runMigrations` applies them. */
export function migrationJournal(folder: string = MIGRATIONS_FOLDER): JournalEntry[] {
  const journal = JSON.parse(readFileSync(join(folder, 'meta', '_journal.json'), 'utf8')) as {
    entries: JournalEntry[];
  };
  return journal.entries.map(({ when, tag }) => ({ when, tag }));
}

/**
 * Is the database at this build's head?
 *
 * Counting ledger rows is not the question. `runMigrations` applies every
 * journal entry whose timestamp is *after the newest one recorded*, so the head
 * is a timestamp: a ledger with the right number of rows and a different
 * newest `created_at` — a migration regenerated with a new timestamp, a branch's
 * migration that another branch's replaced — is not at head, even if a count
 * matches. So this compares the newest recorded timestamp with the journal's
 * last, and then looks for journal entries the ledger never recorded: one that
 * sits *before* the newest recorded is one `ocmgr migrate` will never apply,
 * because the migrator only looks forward.
 */
export async function migrationsCheck(
  pool: pg.Pool,
  folder: string = MIGRATIONS_FOLDER,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CheckResult> {
  const journal = migrationJournal(folder);
  const head = journal.at(-1);
  let recorded: number[];
  try {
    const { rows } = await pool.query<{ created_at: string | null }>(
      'select created_at::text from drizzle.__drizzle_migrations',
    );
    recorded = rows.flatMap((r) => (r.created_at === null ? [] : [Number(r.created_at)]));
  } catch (err) {
    // 42P01 undefined_table / 3F000 invalid_schema_name: never migrated.
    const code = (err as { code?: unknown }).code;
    if (code !== '42P01' && code !== '3F000') {
      return failed('migrations', message(err), 'Check the database is reachable.', 'migrations');
    }
    recorded = [];
  }
  const latest = recorded.length === 0 ? null : Math.max(...recorded);
  const headWhen = head?.when ?? null;
  if (latest === null || (headWhen !== null && latest < headWhen)) {
    const pending = journal.filter((e) => latest === null || e.when > latest);
    return failed(
      'migrations',
      `${pending.length} pending: the newest applied is ${latest ?? 'none'}, this build's head is ${headWhen} (${head?.tag ?? 'none'})`,
      'Run `ocmgr migrate`. The compose entrypoint does this on every start, so a container that is up and still behind is a container that failed to start.',
      'migrations',
    );
  }
  const newer = headWhen === null || latest > headWhen;
  const newerDetail = `the newest applied migration (${latest}) is newer than this build's head (${headWhen ?? 'none'}${head ? `, ${head.tag}` : ''})`;
  const rollbackHint =
    'For an intentional rollback to a previous image against an expand-compatible schema, set OCMGR_ROLLBACK_OK=1 only while running that image on purpose. Otherwise deploy the newer image; do not run migrate to undo schema changes.';
  if (newer && env.OCMGR_ROLLBACK_OK !== '1') {
    return failed('migrations', newerDetail, rollbackHint, 'migrations');
  }
  const have = new Set(recorded);
  const skipped = journal.filter((e) => !have.has(e.when));
  if (skipped.length > 0) {
    return failed(
      'migrations',
      `at this build's head (${head?.tag}), but ${skipped.length} earlier migration(s) were never applied: ${skipped.map((e) => e.tag).join(', ')}`,
      'The migrator only applies migrations newer than the last one recorded, so `ocmgr migrate` will not apply these. A migration was generated with a timestamp older than one already deployed; regenerate it after the head, or restore the pre-migration dump from /data/backups.',
      'migrations',
    );
  }
  if (newer) {
    return {
      ...ok('migrations', newerDetail, 'migrations'),
      hint: `Intentional rollback accepted. ${rollbackHint}`,
    };
  }
  return ok('migrations', `at head (${head?.tag}, ${recorded.length} applied)`, 'migrations');
}

// ---------------------------------------------------------------------------
// the app role
// ---------------------------------------------------------------------------

export async function appRoleCheck(pool: pg.Pool): Promise<CheckResult> {
  const client = await pool.connect().catch(() => null);
  if (client === null) {
    return failed('app_role', 'could not connect', 'Check DATABASE_URL.', 'roles');
  }
  try {
    const { rows } = await client.query<{
      rolbypassrls: boolean;
      rolsuper: boolean;
      rolcanlogin: boolean;
    }>('select rolbypassrls, rolsuper, rolcanlogin from pg_roles where rolname = $1', [APP_ROLE]);
    const role = rows[0];
    if (role === undefined) {
      return failed(
        'app_role',
        `role ${APP_ROLE} does not exist`,
        'Run `ocmgr migrate`; migration 0000 creates it.',
        'roles',
      );
    }
    if (role.rolbypassrls || role.rolsuper) {
      return failed(
        'app_role',
        `${APP_ROLE} has ${role.rolsuper ? 'SUPERUSER' : 'BYPASSRLS'}`,
        `Every tenant query runs as this role; with BYPASSRLS the row-level policies stop separating workspaces. \`ALTER ROLE ${APP_ROLE} NOBYPASSRLS NOSUPERUSER;\` and find out who changed it.`,
        'roles',
      );
    }
    // The grant is the other half: the login role must be able to SET ROLE to it.
    await client.query('begin');
    await client.query(`set local role ${APP_ROLE}`);
    const who = await client.query<{ u: string }>('select current_user as u');
    await client.query('rollback');
    if (who.rows[0]?.u !== APP_ROLE) {
      return failed(
        'app_role',
        `SET ROLE ${APP_ROLE} landed on ${who.rows[0]?.u ?? 'nothing'}`,
        `Grant it: \`GRANT ${APP_ROLE} TO <login role> WITH SET TRUE;\``,
        'roles',
      );
    }
    return ok('app_role', `SET ROLE ${APP_ROLE} works, NOBYPASSRLS, NOSUPERUSER`, 'roles');
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    return failed(
      'app_role',
      message(err),
      'The login role must have been granted ocmgr_app WITH SET TRUE (migration 0000 does this for whoever runs it).',
      'roles',
    );
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// RLS on every tenant table
// ---------------------------------------------------------------------------

/**
 * The same catalog lint `packages/db/test/migrations.test.ts` runs, asked of a
 * live database rather than a fresh one: a table added by hand, a policy
 * dropped in an incident, an `ALTER TABLE … NO FORCE` that outlived its reason.
 */
export async function rlsCheck(pool: pg.Pool): Promise<CheckResult> {
  try {
    const { rows } = await pool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      policies: number;
      isolation: number;
    }>(
      `
      select c.relname, c.relrowsecurity, c.relforcerowsecurity,
        (select count(*)::int from pg_policies p
          where p.schemaname = n.nspname and p.tablename = c.relname) as policies,
        (select count(*)::int from pg_policies p
          where p.schemaname = n.nspname and p.tablename = c.relname
            and p.policyname = 'tenant_isolation') as isolation
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
        and c.relname <> all($1::text[])
      order by c.relname`,
      [[...schema.AUTH_TABLES]],
    );
    if (rows.length === 0) {
      return failed(
        'rls',
        'no tables in the public schema',
        'Run `ocmgr migrate`.',
        'row-level-security',
      );
    }
    const bad = rows.filter(
      (r) => !r.relrowsecurity || !r.relforcerowsecurity || r.policies < 1 || r.isolation !== 1,
    );
    if (bad.length === 0) {
      return ok(
        'rls',
        /*
         * The auth tables are excluded from the query above, and named here so
         * the count adds up for whoever compares it against `\dt`. They are the
         * tables that *decide* the tenant — a session row is read to find out
         * which workspace a request is in — so a policy on `app.workspace_id`
         * would be circular. Their boundary is `ocmgr_auth`'s grants
         * instead (migration 0021), which `auth_role` checks.
         */
        `${rows.length} tables, all FORCE RLS with a tenant_isolation policy; ${schema.AUTH_TABLES.length} auth tables excluded by design`,
        'row-level-security',
      );
    }
    return failed(
      'rls',
      bad
        .map((r) => {
          const why: string[] = [];
          if (!r.relrowsecurity) why.push('RLS disabled');
          if (!r.relforcerowsecurity) why.push('not FORCE');
          if (r.policies < 1) why.push('no policy');
          else if (r.isolation !== 1) why.push('no tenant_isolation policy');
          return `${r.relname} (${why.join(', ')})`;
        })
        .join('; '),
      'Every tenant table must ENABLE and FORCE row-level security and carry a tenant_isolation policy on `app.workspace_id`; without one, a table is readable across workspaces. Re-run `ocmgr migrate`, and if the table is one you added, give it a policy before putting data in it.',
      'row-level-security',
    );
  } catch (err) {
    return failed('rls', message(err), 'Check the database is reachable.', 'row-level-security');
  }
}

// ---------------------------------------------------------------------------
// the public URL
// ---------------------------------------------------------------------------

/** The port `serve` listens on inside the image: the compose file's `--port 3000`, and its default. */
export const IMAGE_SERVE_PORT = 3000;

/**
 * A loopback `OCMGR_PUBLIC_URL` names a port on the *host*. Inside the compose
 * container, with the host port remapped by `OCMGR_PORT`, that port is nothing,
 * and the app is on the port it serves instead. When the configured port does
 * not answer here and the serving port does, this returns the serving origin,
 * so a check can still ask the instance its questions; `null` otherwise. It
 * applies only when `OCMGR_PORT` is set and names the URL's port.
 */
async function remappedLoopbackOrigin(
  base: string,
  servePort: number,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const url = new URL(base);
  if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) return null;
  const port = url.port === '' ? 80 : Number(url.port);
  if (port === servePort) return null;
  // Only a remap the operator declared: on the host, or with a mistyped port,
  // an unanswered loopback URL is a real failure, not a remap.
  if (env.OCMGR_PORT === undefined || Number(env.OCMGR_PORT) !== port) return null;
  const origin = `http://127.0.0.1:${servePort}`;
  try {
    const res = await fetchWithTimeout(
      `${origin}/healthz`,
      { headers: { accept: 'application/json' }, redirect: 'manual' },
      5_000,
    );
    const body = (await res.json().catch(() => null)) as {
      status?: unknown;
      database?: unknown;
    } | null;
    return res.status === 200 && body?.status === 'ok' && body.database === 'ok' ? origin : null;
  } catch {
    return null;
  }
}

function remapHint(base: string): string {
  const { origin, port } = new URL(base);
  return `OCMGR_PUBLIC_URL is a loopback address on port ${port || '(default)'}, which inside the container is not the port the app serves: the host port is remapped (OCMGR_PORT). Check it from the host with \`curl -s ${origin}/healthz\`.`;
}

export async function publicUrlCheck(
  env: NodeJS.ProcessEnv = process.env,
  servePort: number = IMAGE_SERVE_PORT,
): Promise<CheckResult> {
  const base = env.OCMGR_PUBLIC_URL;
  if (base === undefined || base === '') {
    return skipped(
      'public_url',
      'OCMGR_PUBLIC_URL is not set',
      'Set it once the instance has a name. Inbound webhooks need a public HTTPS URL, so a workspace using the Slack or GitHub event sources is not finished until this is set.',
      'public-url',
    );
  }
  const problem = publicUrlOriginProblem(base);
  if (problem !== null)
    return failed('public_url', problem, 'Set the instance origin.', 'public-url');
  const url = `${new URL(base).origin}/healthz`;
  try {
    const res = await fetchWithTimeout(
      url,
      { headers: { accept: 'application/json' }, redirect: 'manual' },
      10_000,
    );
    if (res.status !== 200) {
      return failed(
        'public_url',
        `${url} answered ${res.status}`,
        'Something is at that address but it is not this instance, or it is not healthy. Compare `curl -s localhost:3000/healthz` from the host.',
        'public-url',
      );
    }
    const body = (await res.json().catch(() => null)) as {
      status?: unknown;
      database?: unknown;
    } | null;
    if (body?.status !== 'ok' || body.database !== 'ok') {
      return failed(
        'public_url',
        `${url} answered 200 without a healthy application and database report`,
        'Compare the response with `curl -s localhost:3000/healthz` on the host and check the proxy route.',
        'public-url',
      );
    }
    return ok('public_url', `${url} answers, database ok`, 'public-url');
  } catch (err) {
    const local = await remappedLoopbackOrigin(base, servePort, env);
    if (local !== null)
      return skipped(
        'public_url',
        `${url} does not answer from here, but the instance answers at ${local}/healthz`,
        remapHint(base),
        'public-url',
      );
    return failed(
      'public_url',
      `${url} did not answer: ${message(err)}`,
      'DNS, the firewall (ufw allow 80,443) or the TLS certificate. From inside the compose network the app is at http://app:3000; if that works and this does not, the problem is in front of the container.',
      'public-url',
    );
  }
}

// ---------------------------------------------------------------------------
// the agent authorization server (ADR 0009)
// ---------------------------------------------------------------------------

/**
 * Can an MCP client actually connect to this instance?
 *
 * Four things have to be true, and every one of them fails silently. The public
 * URL has to be https (or loopback, for development), because that is what the
 * MCP specification, RFC 9728 and `@better-auth/mcp` all require of an
 * authorization server — and because a bearer token on plain http is a bearer
 * token anybody on the path has. The RFC 8414 metadata has to be at the root of
 * that URL, where a client looks. Its `issuer` has to be the URL the document
 * was fetched from (RFC 8414 §3.3), or a strict client rejects it. And the
 * `jwks_uri` it names has to answer with a key, or every token verification
 * fails at the resource server with nothing wrong at the authorization one.
 *
 * All four are checked from *outside*, over the public URL, because that is
 * where Claude.ai will be standing. A check that asked the process about itself
 * would pass on an instance nobody can reach.
 */
export async function agentAuthCheck(
  env: NodeJS.ProcessEnv = process.env,
  servePort: number = IMAGE_SERVE_PORT,
): Promise<CheckResult> {
  const secret = env.OCMGR_AUTH_SECRET;
  const base = env.OCMGR_PUBLIC_URL;
  if (secret === undefined || secret === '') {
    return skipped(
      'agent_auth',
      'no sign-in configured, so no authorization server; agents connect with an API key',
      'An instance reachable by API key alone is a supported way to run this. Set OCMGR_AUTH_SECRET and OCMGR_PUBLIC_URL to let somebody add ocmgr to Claude.ai as a connector instead of pasting a key into it.',
      'agent-auth',
    );
  }
  if (base === undefined || base === '') {
    return failed(
      'agent_auth',
      'OCMGR_PUBLIC_URL is not set, but sign-in is configured',
      'Every OAuth identifier is derived from it — the issuer, each workspace’s MCP URL, and the audience a token is bound to. It cannot be worked out from a request header, because a resource identifier that changed with the Host a caller sent would be an audience an attacker chooses.',
      'agent-auth',
    );
  }
  const problem = publicUrlProblem(base);
  if (problem !== null) return failed('agent_auth', problem, HTTPS_HINT, 'agent-auth');

  const root = base.replace(/\/+$/, '');
  try {
    // Only an unreachable discovery endpoint can mean a remapped host port.
    // Once the public port answers, report its own metadata and key errors.
    const direct = await inspectAuthorizationServer(root, root);
    if (direct !== null) return direct;
    const local = await remappedLoopbackOrigin(base, servePort, env);
    if (local !== null) {
      const result = await inspectAuthorizationServer(root, local);
      if (result !== null)
        return result.status === 'ok'
          ? { ...result, detail: `${result.detail} (read at ${local}; ${remapHint(base)})` }
          : result;
    }
  } catch {
    // Malformed discovery documents and inaccessible signing keys fail below.
  }
  return failed(
    'agent_auth',
    `${root}/.well-known/oauth-authorization-server did not return valid authorization metadata or signing keys`,
    'The same causes as the public_url check: DNS, the firewall, or TLS. An agent connector is only as reachable as the instance is.',
    'agent-auth',
  );
}

/**
 * The metadata, issuer, `jwks_uri` and key questions, read from `fetchRoot` and
 * compared against `root`, the configured identity. Returns null only if discovery did not answer.
 */
async function inspectAuthorizationServer(
  root: string,
  fetchRoot: string,
): Promise<CheckResult | null> {
  const metadataUrl = `${fetchRoot}/.well-known/oauth-authorization-server`;
  const response = await fetchWithTimeout(
    metadataUrl,
    { headers: { accept: 'application/json' }, redirect: 'manual' },
    10_000,
  ).catch(() => null);
  if (response === null) return null;
  if (!response.ok) {
    return failed(
      'agent_auth',
      `${metadataUrl} answered ${response.status}`,
      'A client that cannot read this document cannot begin. If /healthz answers at the same host, something in front of the instance is filtering /.well-known — a proxy rule, or a CDN.',
      'agent-auth',
    );
  }
  const document = (await response.json()) as { issuer?: unknown; jwks_uri?: unknown };
  if (document.issuer !== root) {
    return failed(
      'agent_auth',
      `the issuer in the metadata at ${metadataUrl} differs from the configured public URL`,
      'RFC 8414 §3.3 makes a client check that the issuer is the identifier whose well-known URI it fetched, so a mismatch is a connector that fails at the first step. It means OCMGR_PUBLIC_URL and the address people actually reach are different — a trailing slash, a port, or http against https.',
      'agent-auth',
    );
  }
  const jwksUrl = `${fetchRoot}/auth/jwks`;
  if (document.jwks_uri !== `${root}/auth/jwks`) {
    return failed(
      'agent_auth',
      'The metadata does not identify the instance signing key endpoint.',
      'Check that the public authorization server advertises /auth/jwks on this instance.',
      'agent-auth',
    );
  }
  const jwks = await fetchWithTimeout(
    jwksUrl,
    { headers: { accept: 'application/json' }, redirect: 'manual' },
    10_000,
  );
  if (!jwks.ok) {
    return failed(
      'agent_auth',
      `${jwksUrl} answered ${jwks.status}`,
      'Every token verification fetches this. The failure looks like "the token is invalid" at the MCP endpoint while the authorization server is perfectly healthy.',
      'agent-auth',
    );
  }
  const keys = ((await jwks.json()) as { keys?: unknown }).keys;
  if (!Array.isArray(keys) || keys.length === 0) {
    return failed(
      'agent_auth',
      `${jwksUrl} answers with no keys`,
      'The signing key is minted on first use. Sign in once, or connect one agent, and check again.',
      'agent-auth',
    );
  }
  return ok(
    'agent_auth',
    `issuer ${root}, ${keys.length} signing key${keys.length === 1 ? '' : 's'}`,
    'agent-auth',
  );
}

const HTTPS_HINT =
  'MCP 2026-07-28 and RFC 9728 both require an authorization server on https, and a bearer token on plain http is a bearer token anybody on the path has. `docker compose --profile tls up -d` runs Caddy; if something else terminates TLS in front of the instance, set OCMGR_PUBLIC_URL to the https URL a browser uses.';

// ---------------------------------------------------------------------------
// the signing key (ADR 0009)
// ---------------------------------------------------------------------------

/**
 * Can this instance still sign a token?
 *
 * The one question about the authorization server that `agent_auth` cannot
 * answer, because it is asked from outside and the answer is not visible from
 * there. `/auth/jwks` serves the *public* half of the signing key from a column
 * stored in the clear, so it keeps answering 200 with a key in it whether or
 * not the private half can still be read. The private half is encrypted with
 * `OCMGR_AUTH_SECRET`.
 *
 * So changing that value — rotating it, restoring a database into an
 * environment holding a different one, or running two replicas that disagree —
 * leaves an instance that boots, answers `/healthz`, serves both discovery
 * documents, publishes a key set, and cannot mint a single token. Without this
 * check, sign-in and `Connect` could both fail with nothing in the report to
 * explain it, and one line in the server log from inside a dependency.
 *
 * Unlike its four neighbours this one asks the *process*, not the public URL:
 * it is a question about a secret and a database row, and there is no way to
 * ask it over HTTP without minting a token as somebody.
 */
export async function signingKeyCheck(
  env: NodeJS.ProcessEnv = process.env,
  databaseUrl?: string,
): Promise<CheckResult> {
  const secret = env.OCMGR_AUTH_SECRET;
  const base = env.OCMGR_PUBLIC_URL;
  if (secret === undefined || secret === '') {
    return skipped(
      'signing_key',
      'no sign-in configured, so there is no signing key',
      'An instance reachable by API key alone signs nothing: API keys are hashed secrets, not JWTs.',
      'signing-key',
    );
  }
  if (base === undefined || base === '' || publicUrlProblem(base) !== null) {
    return skipped(
      'signing_key',
      'the public URL is not one an authorization server can run at; agent_auth says which part',
      'Fix OCMGR_PUBLIC_URL first — this check builds the same authorization server that check describes, so its answer would only repeat that one.',
      'signing-key',
    );
  }
  if (databaseUrl === undefined || databaseUrl === '') {
    return skipped(
      'signing_key',
      'not checked: DATABASE_URL is not set',
      'The signing key lives in `auth_jwks`, so this check needs the same database the server reads.',
      'signing-key',
    );
  }
  const { openAuth } = await import('../system/auth.js');
  let handle: Awaited<ReturnType<typeof openAuth>> | undefined;
  try {
    handle = openAuth({ secret, publicUrl: base }, databaseUrl);
    const problem = await handle.auth.oauth.signingKeyProblem();
    if (problem !== null) {
      return failed(
        'signing_key',
        `the signing key in auth_jwks cannot be used: ${problem}`,
        'The private half of that key is encrypted with OCMGR_AUTH_SECRET, so this almost always means the secret in this environment is not the one the key was minted under — a rotated value, a restored database, or two replicas configured differently. Put the original secret back if you still have it. If you do not, the key is unrecoverable: `delete from auth_jwks;` makes the instance mint a fresh one, at the cost of invalidating every access token and every session that is currently live, so everybody signs in again and every connected agent is reconnected from Settings → Agents & connectors.',
        'signing-key',
      );
    }
    return ok('signing_key', 'the authorization server can sign a token', 'signing-key');
  } catch (err) {
    return failed(
      'signing_key',
      `the signing key could not be checked: ${message(err)}`,
      'This check opens the same authorization server `ocmgr serve` does, against DATABASE_URL. A failure here is usually the database being unreachable, which `postgres` above will also have reported.',
      'signing-key',
    );
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// the database password
// ---------------------------------------------------------------------------

/**
 * Passwords that have been published, in this repository or in a copy of it.
 *
 * `deploy/.env.example` ships `change-me`, and a `cp .env.example .env` is the
 * fastest way to a running stack — so it is also the likeliest password on an
 * instance somebody put on the internet. `ocmgr` is also a published password.
 * Both are refused because they are known, regardless of their entropy.
 *
 * This is deliberately a list of exact values rather than a strength test.
 * Judging entropy would fail people who chose a good passphrase, and the
 * failure this is for is not "your password is short" but "your password is in
 * a public git repository".
 */
export const PUBLISHED_PASSWORDS: readonly string[] = [
  'change-me',
  'changeme',
  'ocmgr',
  'postgres',
  'password',
];

/**
 * The password in `DATABASE_URL`, or `null` when there is no URL, it does not
 * parse, or it carries no password at all (a unix socket, `trust` auth, a
 * managed database using a client certificate).
 */
function passwordIn(url: string | undefined): string | null {
  if (url === undefined || url === '') return null;
  try {
    const password = new URL(url).password;
    return password === '' ? null : decodeURIComponent(password);
  } catch {
    return null;
  }
}

/**
 * Whether the database password is one that shipped with ocmgr.
 *
 * It is a `failed`, not a warning. The compose file refuses to start without
 * `POSTGRES_PASSWORD` at all, which catches the operator who never wrote a
 * `.env`; this catches the one who wrote it by copying `.env.example` and not
 * reading the line, which is the same instance with one more step taken.
 */
export function databasePasswordCheck(env: NodeJS.ProcessEnv = process.env): CheckResult {
  const password = passwordIn(env.DATABASE_URL);
  if (password === null) {
    return skipped(
      'db_password',
      'DATABASE_URL carries no password',
      'Nothing to check: this database authenticates some other way (a socket, a certificate, or a managed provider’s own scheme).',
      'postgres',
    );
  }
  if (PUBLISHED_PASSWORDS.includes(password.toLowerCase())) {
    return failed(
      'db_password',
      'the database password is one that ships with Datum',
      "It is in a public repository, so it is not a password. Generate one — `ocmgr doctor --init --out deploy/.env` writes a random 24-byte value — then `ALTER ROLE <user> WITH PASSWORD '<new>'`, update POSTGRES_PASSWORD and DATABASE_URL together, and restart the stack.",
      'postgres',
    );
  }
  return ok('db_password', 'not one of the published defaults', 'postgres');
}

// ---------------------------------------------------------------------------
// connector credentials
// ---------------------------------------------------------------------------

export async function githubTokenCheck(env: NodeJS.ProcessEnv = process.env): Promise<CheckResult> {
  const token = env.GITHUB_TOKEN;
  if (token === undefined || token === '') {
    return skipped(
      'github_token',
      'GITHUB_TOKEN is not set',
      'Only needed for the GitHub connector: `ocmgr connection setup github` prints the token URL and the scopes.',
      'connector-credentials',
    );
  }
  try {
    // One unauthenticated-rate-limit-free call. `/user` is the cheapest thing
    // that distinguishes "valid" from "revoked" and also reports the scopes.
    const res = await fetchWithTimeout(
      'https://api.github.com/user',
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'ocmgr-doctor',
        },
      },
      10_000,
      egressFetch(undefined, fetch),
    );
    if (res.status === 401) {
      return failed(
        'github_token',
        'GitHub rejected the token (401)',
        'The token is revoked or mistyped. Issue a new one: `ocmgr connection setup github`.',
        'connector-credentials',
      );
    }
    if (!res.ok) {
      return failed(
        'github_token',
        `GitHub answered ${res.status}`,
        'Not a credential problem as such — check GitHub status and try again.',
        'connector-credentials',
      );
    }
    const login = probeLabel(((await res.json()) as { login?: string }).login, token);
    const scopes = res.headers.get('x-oauth-scopes');
    // A fine-grained token sends no scope header at all, so a missing header is
    // not evidence of a missing scope and must not be reported as one. The
    // classic `user` scope is a superset of `read:user`.
    const emailReadable =
      scopes === null ||
      scopes.split(',').some((s) => s.trim() === 'read:user' || s.trim() === 'user');
    return ok(
      'github_token',
      `valid, ${login}${emailReadable ? '' : ' (no read:user scope: no profile emails)'}`,
      'connector-credentials',
    );
  } catch {
    return failed(
      'github_token',
      'could not complete the GitHub token check',
      'Egress from this machine is blocked, or GitHub is down. The token itself may be fine.',
      'connector-credentials',
    );
  }
}

export async function slackTokenCheck(env: NodeJS.ProcessEnv = process.env): Promise<CheckResult> {
  const token = env.SLACK_BOT_TOKEN;
  if (token === undefined || token === '') {
    return skipped(
      'slack_bot_token',
      'SLACK_BOT_TOKEN is not set',
      'Only needed for the `slack` (Web API) connector; `slack-export` reads a ZIP and needs no credential. `ocmgr connection setup slack` prints the app-install steps.',
      'connector-credentials',
    );
  }
  try {
    const res = await fetchWithTimeout(
      'https://slack.com/api/auth.test',
      { method: 'POST', headers: { authorization: `Bearer ${token}` } },
      10_000,
      egressFetch(undefined, fetch),
    );
    const body = (await res.json()) as { ok?: boolean; team?: string; error?: string };
    if (body.ok !== true) {
      return failed(
        'slack_bot_token',
        `Slack rejected the token: ${probeLabel(body.error, token)}`,
        'Reinstall the app from deploy/slack-manifest.yaml and copy the fresh xoxb- token.',
        'connector-credentials',
      );
    }
    return ok(
      'slack_bot_token',
      `valid, workspace ${probeLabel(body.team, token)}`,
      'connector-credentials',
    );
  } catch {
    return failed(
      'slack_bot_token',
      'could not complete the Slack token check',
      'Egress from this machine is blocked, or Slack is down. The token itself may be fine.',
      'connector-credentials',
    );
  }
}

// ---------------------------------------------------------------------------
// the data directory
// ---------------------------------------------------------------------------

export async function piecesCheck(env: NodeJS.ProcessEnv = process.env): Promise<CheckResult> {
  try {
    const writable = await probeWritable(dataPiecesDir(env), '.ocmgr-piece-probe');
    const report = await listPieces(pieceRoots(env));
    if (!writable.ok || report.pieces.some((p) => !p.installed))
      return failed(
        'pieces',
        'Piece directory or reviewed pins are not ready.',
        'Run ocmgr pieces install, or rebuild the hosted image with its shipped mappings.',
        'pieces',
      );
    return ok(
      'pieces',
      `${report.pieces.length} reviewed pieces have matching integrity.`,
      'pieces',
    );
  } catch {
    return failed(
      'pieces',
      'Piece directory cannot be checked.',
      'Make /data/pieces writable by the app user and install the reviewed pins.',
      'pieces',
    );
  }
}
export async function dataDirCheck(env: NodeJS.ProcessEnv = process.env): Promise<CheckResult> {
  const configured = env.OCMGR_DATA_DIR;
  const path = configured ?? '/data';
  if (configured === undefined || configured === '') {
    // Outside a container there is no /data and nothing wants one; inside, the
    // image sets the variable, so an unset variable and a missing directory
    // together mean "not a self-host deployment" rather than "broken".
    const exists = await access(path, constants.F_OK).then(
      () => true,
      () => false,
    );
    if (!exists) {
      return skipped(
        'data_dir',
        'OCMGR_DATA_DIR is not set and /data does not exist',
        'Exports and the avatar cache go to a temporary directory. The compose stack mounts a volume at /data and sets the variable for you.',
        'data-directory',
      );
    }
  }
  const probed = await probeWritable(path, '.ocmgr-doctor-write-probe');
  if (probed.ok) return ok('data_dir', `${path} is writable`, 'data-directory');
  return failed(
    'data_dir',
    `${path} is not writable: ${probed.error}`,
    'The container runs as uid 1000 (`node`). A bind mount from the host needs `chown 1000:1000` on that directory; the named volume in deploy/docker-compose.yml already has it.',
    'data-directory',
  );
}

// ---------------------------------------------------------------------------
// billing (ADR 0018)
// ---------------------------------------------------------------------------

export function polarApiBase(env: NodeJS.ProcessEnv): string {
  return (env.POLAR_SERVER ?? '').trim() === 'sandbox'
    ? 'https://sandbox-api.polar.sh'
    : 'https://api.polar.sh';
}

/**
 * Whether the Polar token can do the four things this instance will ask of it.
 *
 * A token is scoped, and the scopes that make a *checkout* work are not the
 * ones the rest needs: the nightly reconcile lists subscriptions, the portal
 * mints a customer session, the webhook path reads customers. A token created
 * for "products, checkouts and webhooks" passes every visible test — the
 * checkout page opens — and the first lost webhook then never heals, with
 * `403 insufficient_scope` in a log nobody reads at 03:00. So this asks Polar
 * three read questions with the token as it stands, and reads the product
 * back while it is there: it must be ours, recurring, live, and it must not
 * carry a price of zero, which is what "free forever in one currency" looks
 * like when a second currency is added to a product by hand.
 *
 * `customer_sessions:write` cannot be probed without minting a session, so it
 * is named in the hint rather than checked. Skipped whenever billing is off,
 * which is what a self-hosted instance is.
 */
export async function billingPolarCheck(
  env: NodeJS.ProcessEnv = process.env,
  apiBase: string = polarApiBase(env),
): Promise<CheckResult> {
  const name = 'billing_polar';
  const anchor = 'billing';
  if ((env.OCMGR_BILLING ?? 'off').trim() !== 'polar') {
    return skipped(
      name,
      'OCMGR_BILLING is not `polar`, so nothing is billed',
      'Keep OCMGR_BILLING=off when self-hosting.',
      anchor,
    );
  }
  /*
   * Would the process this environment starts actually bill anybody?
   *
   * `billingFromEnv` answers an incomplete `polar` configuration with `off` —
   * deliberately, so that an instance which cannot reach Polar still serves the
   * graph it has. The failure mode that leaves is silent and total: with
   * POLAR_WEBHOOK_SECRET unset there is no `/webhooks/polar`, no gate and no
   * Billing section, and nothing says so. Asking the same function the server
   * asks is what makes this check answer about the process rather than about
   * the four strings.
   */
  const problem = billingConfigProblem(env);
  const config = billingFromEnv(env);
  if (problem !== null || config.mode !== 'polar') {
    return failed(
      name,
      `OCMGR_BILLING=polar but the configuration is incomplete, so billing is off: ${problem ?? 'the required POLAR_* variables are not all set'}`,
      'Set OCMGR_BILLING=off when self-hosting. For hosted billing, set the required POLAR_* variables and use the webhook secret for the registered endpoint.',
      anchor,
    );
  }
  const { accessToken: token } = config;
  const products: string[] = [];
  const ask = async (path: string): Promise<{ status: number; body: unknown }> => {
    try {
      const res = await fetchWithTimeout(
        `${apiBase}${path}`,
        {
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        },
        10_000,
      );
      const body: unknown = await res.json().catch(() => null);
      return { status: res.status, body };
    } catch {
      return { status: 0, body: null };
    }
  };
  const scopeOf = (path: string, scope: string) => `${scope} (GET ${path})`;

  for (const productId of [config.productStarter, config.productPro]) {
    const product = await ask(`/v1/products/${encodeURIComponent(productId)}`);
    if (product.status === 0) {
      return failed(
        name,
        'Polar did not answer the product request',
        `Is ${apiBase} reachable from here? POLAR_SERVER selects sandbox or production; the two have separate tokens and separate products.`,
        anchor,
      );
    }
    if (product.status === 401) {
      return failed(
        name,
        'Polar refused the token (401)',
        `The token is invalid, revoked, or made in the other environment: POLAR_SERVER is ${env.POLAR_SERVER ?? 'production (default)'} and a sandbox token is refused by production, and the reverse. Settings → Developers in the Polar dashboard.`,
        anchor,
      );
    }
    if (product.status === 403) {
      return failed(
        name,
        'the token cannot read products (403)',
        'Create the organisation access token with `products:read`, `checkouts:write`, `customer_sessions:write`, `subscriptions:read` and `customers:read`.',
        anchor,
      );
    }
    if (product.status === 404) {
      return failed(
        name,
        `no product ${productId} in this organisation (404)`,
        'POLAR_PRODUCT_STARTER / POLAR_PRODUCT_PRO must be the id of a product in the organisation the token belongs to, in the same environment. Copy it from the product page in the dashboard.',
        anchor,
      );
    }
    if (product.status !== 200 || typeof product.body !== 'object' || product.body === null) {
      return failed(
        name,
        `unexpected ${product.status} reading the product`,
        `${apiBase} answered something this build does not understand; try the request with curl and the same token.`,
        anchor,
      );
    }
    const p = product.body as {
      name?: string;
      is_recurring?: boolean;
      is_archived?: boolean;
      prices?: Array<{
        amount_type?: string;
        price_amount?: number;
        minimum_amount?: number | null;
        price_currency?: string;
        is_archived?: boolean;
      }>;
    };
    if (p.is_archived === true) {
      return failed(
        name,
        `product ${productId} (${probeLabel(p.name, token)}) is archived`,
        'An archived product cannot be checked out. Un-archive it, or point POLAR_PRODUCT_STARTER / POLAR_PRODUCT_PRO at the live one.',
        anchor,
      );
    }
    if (p.is_recurring !== true) {
      return failed(
        name,
        `product ${productId} (${probeLabel(p.name, token)}) is not a subscription`,
        'The gate reads subscription status (ADR 0018). A one-time product never produces one, so every workspace stays unpaid. Make the product recurring in Polar.',
        anchor,
      );
    }
    /*
     * A price somebody can pay nothing for.
     *
     * Three shapes, not one. `fixed` at zero can apply to a single currency.
     * `free` is the same thing said outright — Polar's own legacy amount type,
     * which the 0.49 SDK does not model and the API returns for a product that
     * has one. And `custom` is pay-what-you-want, where `minimum_amount` is what
     * the customer may get
     * away with: absent or zero means zero. Checking only the first would pass a
     * product anybody can subscribe to for nothing, which is the whole failure
     * this is here to catch.
     */
    const zero = (p.prices ?? []).filter((price) => {
      if (price.is_archived === true) return false;
      if (price.amount_type === 'free') return true;
      if (price.amount_type === 'fixed') return price.price_amount === 0;
      if (price.amount_type === 'custom') return (price.minimum_amount ?? 0) === 0;
      return false;
    });
    if (zero.length > 0) {
      return failed(
        name,
        `product ${productId} (${probeLabel(p.name, token)}) has a price anybody can pay nothing for, in ${zero.map((z) => `${probeLabel(z.price_currency ?? '?', token).toUpperCase()} (${z.amount_type ?? '?'})`).join(', ')}`,
        'Free forever for anybody who checks out that way: a fixed price of zero, a `free` price, or a pay-what-you-want price with no minimum. Archive it in the product page, or set an amount. (Trials are a product setting, not a price.)',
        anchor,
      );
    }

    products.push(`${productId} (${probeLabel(p.name, token)})`);
  }
  const missing: string[] = [];
  const subs = await ask(
    `/v1/subscriptions/?limit=1&product_id=${encodeURIComponent(config.productStarter)}`,
  );
  if (subs.status === 403) missing.push(scopeOf('/v1/subscriptions', 'subscriptions:read'));
  const customers = await ask('/v1/customers/?limit=1');
  if (customers.status === 403) missing.push(scopeOf('/v1/customers', 'customers:read'));
  if (missing.length > 0) {
    return failed(
      name,
      `the token can read the product but is missing: ${missing.join('; ')}`,
      'Without subscriptions:read the nightly billing.reconcile cannot heal a lost webhook; without customers:read a webhook cannot be attributed. Recreate the token with `products:read`, `checkouts:write`, `customer_sessions:write`, `subscriptions:read` and `customers:read`. `customer_sessions:write` cannot be probed from here — check it on the token.',
      anchor,
    );
  }
  if (subs.status !== 200 || customers.status !== 200)
    return failed(
      name,
      'Could not verify subscription and customer read access.',
      'Check the Polar service status and the token’s read scopes, then re-run doctor.',
      anchor,
    );
  const meterProblem = usageMeterConfigProblem(config);
  if (meterProblem)
    return failed(
      name,
      meterProblem,
      'Set both meter IDs. usage.sync validates the meters, prices and credits before submitting.',
      anchor,
    );
  return ok(
    name,
    `token accepted; products ${products.join(', ')} are live subscriptions; subscriptions and customers readable; webhook secret set`,
    anchor,
  );
}

// ---------------------------------------------------------------------------
// backups (ADR 0014)
// ---------------------------------------------------------------------------

/** How stale the newest successful backup has to be before it is not one. */
export const BACKUP_STALE_HOURS = 48;

/** Anything that says somebody meant to configure a second copy. */
function backupConfigured(env: NodeJS.ProcessEnv): boolean {
  return ['OCMGR_BACKUP_S3_URL', 'OCMGR_BACKUP_DIR', 'OCMGR_BACKUP_PUBKEY'].some(
    (k) => (env[k] ?? '') !== '',
  );
}

/**
 * The newest *successful* backup, from `ops.backup_runs` rather than from a
 * directory listing.
 *
 * `/data` is ephemeral on the hosted stack, so an instance backing up to a
 * bucket every night has an empty local directory after every deploy. Checking
 * only that directory would report a healthy install as holding no dump.
 *
 * `null` when the table cannot be read at all, which is a migration older than
 * 0040 and not a finding.
 */
async function newestBackupRun(url: string, target: S3Target | null, dir: string) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    const { rows } = await client.query<{
      started_at: Date;
      snapshot_at: string | null;
      off_machine: boolean;
      encrypted: boolean;
      file: string | null;
      bytes: string | null;
    }>(
      // Current writers store the HTTP object URL. Earlier rows can use the S3
      // address and may only name the file in that address. Match a direct child
      // in either representation, including the configured endpoint and prefix.
      `select started_at, details->>'startedAt' as snapshot_at, off_machine, encrypted, bytes,
              coalesce(file, regexp_replace(target, '^.*/', '')) as file
         from ops.backup_runs
        where status = 'ok' and kind = 'full'
          and (($1::text is null and not off_machine and (target = $3 or target is null)) or target in (
            $1 || coalesce(file, regexp_replace(target, '^.*/', '')),
            $2 || coalesce(file, regexp_replace(target, '^.*/', ''))
          ))
        order by finished_at desc limit 1`,
      target === null
        ? [null, null, dir]
        : [
            objectUrl(target, keyFor(target, '')),
            `s3://${target.bucket}/${keyFor(target, '')}`,
            dir,
          ],
    );
    const row = rows[0];
    if (row === undefined) return null;
    /*
     * Age is the age of the data, so it runs from the snapshot the dump read
     * (the manifest's `startedAt`), not from when the upload finished: a dump
     * that took hours holds hours-older data. A row without a readable
     * snapshot time falls back to the run's start. Use the manifest's validator:
     * Date.parse alone accepts local times and normalizes impossible dates.
     */
    const snapshot = BackupManifestSchema.shape.startedAt.safeParse(row.snapshot_at);
    return {
      at: snapshot.success ? new Date(snapshot.data) : row.started_at,
      offMachine: row.off_machine,
      encrypted: row.encrypted,
      file: row.file,
      bytes: row.bytes === null ? null : Number(row.bytes),
    };
  } catch {
    return null;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Could this instance take a backup, has it, and did the copy leave the machine?
 *
 * The check `doctor` most wants to be able to make is "is there a recent,
 * restorable, off-machine copy of this database", and it checks most of it:
 * the tools, the destination — *including reaching the bucket with the real
 * credentials*, since unreachable backups can fail silently for a month —
 * the recipient, and the age of the last run that actually succeeded.
 *
 * Two things it deliberately does not do. It does not fail an instance that has
 * configured none of this: ADR 0014 asks for the command, and telling every
 * fresh install it is broken would make the report noise on the day it matters
 * most. And it does not decide whether the *contents* restore — that is
 * `ocmgr restore-test`, which is a real restore and cannot be a health
 * check.
 */
export async function backupTargetCheck(
  env: NodeJS.ProcessEnv = process.env,
  databaseUrl?: string,
): Promise<CheckResult> {
  const dir = backupDir(env);
  const recipient = env.OCMGR_BACKUP_PUBKEY;
  const entries = await readdir(dir).catch(() => null);
  const dumps = (entries ?? []).filter((n) => /^ocmgr-.*\.dump(\.age)?$/.test(n));

  if (!backupConfigured(env)) {
    return skipped(
      'backup_target',
      `no backup destination configured; ${dumps.length} local dump(s) in ${dir} are not a configured encrypted backup`,
      'ADR 0014 asks for a nightly encrypted dump somewhere that is not this machine — the platform’s own snapshots are the same copy as the database, not a second one. Generate a key with `age-keygen -pq`, put the public half in OCMGR_BACKUP_PUBKEY and a bucket in OCMGR_BACKUP_S3_URL; the worker schedules the rest.',
      'backups',
    );
  }

  if ((await toolVersion('pg_dump')) === null) {
    return failed(
      'backup_target',
      'a backup destination is configured but pg_dump is not on PATH',
      'The shipped image carries `postgresql-client-17` and `age`, so this is a Datum running somewhere else: take the backup inside the container (`docker compose exec app ocmgr backup`), or install the client tools matching the server’s major version here (`apt-get install postgresql-client-17`, `brew install libpq`).',
      'backups',
    );
  }

  /*
   * The bucket, with the credentials that will be used at 03:00.
   *
   * Nothing else asks this question until the first scheduled run, and the two
   * ways it goes wrong — a bucket that does not exist because ocmgr never
   * makes one, and a token that was scoped to a different one — both look
   * exactly like a working configuration from the outside. A HEAD on a key that
   * is not there is the cheapest request that proves the credential, the
   * endpoint, the region and the bucket all agree: 404 is the *good* answer.
   */
  let target: S3Target | null;
  try {
    target = s3TargetFromEnv(env);
  } catch (err) {
    return failed(
      'backup_target',
      message(err),
      'OCMGR_BACKUP_S3_URL is set and something else about the bucket is not. Nothing will be uploaded until this is fixed, and the nightly job records a failed run each time.',
      'backups',
    );
  }
  const uploadProblem = backupUploadProblem(target, recipient);
  if (uploadProblem)
    return failed('backup_target', uploadProblem.detail, uploadProblem.hint, 'backups');
  if (target !== null) {
    try {
      await headObject(target, keyFor(target, '.ocmgr-doctor-probe'));
    } catch (err) {
      return failed(
        'backup_target',
        `s3://${target.bucket}/${target.prefix} did not answer: ${message(err)}`,
        'The nightly dump goes here and nowhere else. Datum never creates a bucket, so a missing one stays missing; on R2 the token needs Object Read & Write on this bucket, on S3 it needs s3:PutObject, s3:GetObject and s3:ListBucket.',
        'backups',
      );
    }
  }

  // The local directory is still where a dump is written before it is uploaded,
  // so it has to be writable either way.
  const probed = await probeWritable(dir, '.ocmgr-backup-write-probe');
  if (!probed.ok) {
    return failed(
      'backup_target',
      `${dir} is not writable: ${probed.error}`,
      'A dump is written here before it is uploaded, so this fails whether or not a bucket is configured. The container runs as uid 1000 (`node`): point OCMGR_BACKUP_DIR somewhere it can write, or chown that directory.',
      'backups',
    );
  }

  if (recipient === undefined || recipient === '') {
    return failed(
      'backup_target',
      `${dir} is writable, but no OCMGR_BACKUP_PUBKEY is set, so dumps are written in the clear`,
      'A dump holds every address in the community, and its whole purpose is to be copied off this machine. Generate a key pair with `age-keygen -pq`, put the `age1pq1…` public half in OCMGR_BACKUP_PUBKEY, and keep the private half somewhere that is not this instance and not the same backup.',
      'backups',
    );
  }
  const problem = await backupRecipientProblem(recipient);
  if (problem) return failed('backup_target', problem.detail, problem.hint, 'backups');
  if (!isPostQuantumRecipient(recipient)) {
    return failed(
      'backup_target',
      'OCMGR_BACKUP_PUBKEY is a classic X25519 age key, so the dumps are not post-quantum',
      'A dump is kept for weeks and copied off this machine, so anyone who keeps a copy can decrypt it once X25519 falls. Generate a new pair with `age-keygen -pq -o backup-key.txt` (age 1.3 or later), put the `age1pq1…` public half in OCMGR_BACKUP_PUBKEY, and keep the old private half until the dumps encrypted to it expire.',
      'backups',
    );
  }

  /*
   * Has it actually run? `ops.backup_runs` first, because it is the only source
   * that survives a redeploy and the only one that knows whether the copy left
   * the machine. The directory is the fallback for a database this check could
   * not reach or a migration older than 0040.
   */
  const run = databaseUrl === undefined ? null : await newestBackupRun(databaseUrl, target, dir);
  const isFull = backupNameMatcher();
  const localName = await newestLocalDump(dir, entries ?? []);
  const local = localName ? await stat(join(dir, localName)).catch(() => null) : null;
  const hasLocal = local?.isFile() === true && local.size > 0;
  const offMachine = target !== null && run?.offMachine === true;
  if (target !== null && !run && hasLocal) {
    return failed(
      'backup_target',
      'A local dump exists, but there is no record verifying a full off-machine backup at the configured destination.',
      'Run `ocmgr backup --json` and check the upload verification.',
      'backups',
    );
  }
  if (target !== null ? !run : !hasLocal) {
    return failed(
      'backup_target',
      target === null && entries?.some((name) => isFull(name))
        ? `No completed full backup was found in ${dir}. Check the archive and its manifest.`
        : `No completed full backup was found for ${target === null ? dir : `s3://${target.bucket}/${target.prefix}`}.`,
      'Run `ocmgr backup --json` to create a full backup at this destination and check the worker’s scheduled backup runs.',
      'backups',
    );
  }
  if (target !== null && run && !offMachine) {
    return failed(
      'backup_target',
      'The latest full backup at this destination has no verified off-machine copy.',
      'Check the upload verification in `ocmgr backup --json` and the backup run in `GET /v1/ops`.',
      'backups',
    );
  }
  if (offMachine ? !run?.encrypted : !localName?.endsWith('.age')) {
    return failed(
      'backup_target',
      'The full backup was written without encryption.',
      'Run `ocmgr backup --json` with the configured OCMGR_BACKUP_PUBKEY to create an encrypted copy.',
      'backups',
    );
  }
  if (target !== null && run) {
    try {
      if (!run.file || !isFull(run.file) || !run.file.endsWith('.age'))
        throw new Error('The backup history does not identify an encrypted full dump.');
      const key = keyFor(target, run.file);
      const [archive, manifest] = await Promise.all([
        headObject(target, key),
        headObject(target, `${key}.manifest.json`),
      ]);
      if (!archive?.bytes || !manifest?.bytes)
        throw new Error('The recorded dump or its manifest is missing or empty.');
      if (run.bytes !== null && archive.bytes !== run.bytes)
        throw new Error('The recorded dump and the current object differ in size.');
    } catch (err) {
      return failed(
        'backup_target',
        `Cannot verify the full backup at the configured destination: ${message(err)}`,
        'Check the bucket and prefix, then run `ocmgr backup --json`.',
        'backups',
      );
    }
  }
  const sameLocal = !offMachine && hasLocal && run?.file === localName;
  if (sameLocal && run?.bytes != null && local.size !== run.bytes)
    return failed(
      'backup_target',
      'The recorded local backup and the current file differ in size.',
      'Run `ocmgr backup --json` to create a fresh full backup.',
      'backups',
    );
  // Names with a run ID after the UTC stamp come from writers that always
  // publish a sidecar, including when the history table cannot be read.
  if (!offMachine && localName && (sameLocal || localName.includes('Z-'))) {
    const sidecar = await stat(join(dir, `${localName}.manifest.json`)).catch(() => null);
    if (!sidecar?.isFile() || sidecar.size === 0)
      return failed(
        'backup_target',
        'The manifest for the local backup is missing or empty.',
        'Keep the .manifest.json beside its dump, or run `ocmgr backup --json`.',
        'backups',
      );
  }
  const newest =
    (offMachine || sameLocal) && run ? run.at.getTime() : backupSnapshotTime(localName ?? '');
  const hours = (Date.now() - newest) / 3_600_000;
  if (!Number.isFinite(hours) || hours < 0)
    return failed(
      'backup_target',
      'The full backup has an invalid or future timestamp.',
      'Check the database clock and take a fresh full backup.',
      'backups',
    );
  if (hours > BACKUP_STALE_HOURS) {
    return failed(
      'backup_target',
      `the newest successful backup is ${Math.floor(hours / 24)} day(s) old`,
      'Whatever takes these has stopped, and a bucket of old dumps looks exactly like a working backup in a listing. `ocmgr backup --json` by hand shows the error it has been hitting; `GET /v1/ops` has the failed runs.',
      'backups',
    );
  }
  return ok(
    'backup_target',
    `newest successful backup ${Math.round(hours)}h ago, ${
      offMachine ? 'verified off-machine' : `local only in ${dir}`
    }, encrypted`,
    'backups',
  );
}

/**
 * Which role reads past row-level security to take the dump (migration 0042).
 *
 * A backup has to read every tenant's rows; the question is what else holds
 * that power for the other twenty-three hours of the day. The good answer is
 * `ocmgr_backup` — NOLOGIN, read-only, and only reachable by a connection
 * that already exists. The tolerable one is a login role with BYPASSRLS;
 * it is reported as `ok` with the cost named, because the backup works despite
 * the excess privilege. The bad one is neither, which is an `ocmgr backup`
 * that refuses every night.
 */
export async function backupRoleCheck(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CheckResult> {
  if (!backupConfigured(env)) {
    /*
     * The same rule `backup_target` follows, and for the same reason. An
     * instance that has configured no backups cannot take one, which is worth
     * saying once — there — rather than as a second red line about a role
     * nobody has asked to use yet. Telling every fresh install and every test
     * database that it is broken is how a report stops being read.
     */
    return skipped(
      'backup_role',
      'no backup destination configured, so nothing needs to read past row-level security',
      'See `backup_target` above. This check has an answer once there is something to back up to.',
      'backup-role',
    );
  }
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    const { rows } = await client.query<{
      role: string;
      superuser: boolean;
      bypass: boolean;
      exists: boolean;
      role_bypasses: boolean;
      can_set: boolean;
      reads_all: boolean;
    }>(
      `select current_user as role,
              r.rolsuper as superuser,
              r.rolbypassrls as bypass,
              exists(select 1 from pg_roles where rolname = $1) as exists,
              coalesce((select b.rolbypassrls from pg_roles b where b.rolname = $1), false) as role_bypasses,
              coalesce(pg_has_role(current_user, $1, 'SET'), false) as can_set,
              coalesce(pg_has_role($1, 'pg_read_all_data', 'USAGE'), false) as reads_all
         from pg_roles r where r.rolname = current_user`,
      [BACKUP_ROLE],
    );
    const r = rows[0];
    if (r === undefined) {
      return skipped(
        'backup_role',
        'this connection’s current_user is not in pg_roles',
        'Nothing to check. `ocmgr backup` will let pg_dump be the one to complain.',
        'backup-role',
      );
    }
    if (r.can_set && r.role_bypasses) {
      if (!r.reads_all) {
        return failed(
          'backup_role',
          `${BACKUP_ROLE} bypasses RLS but lacks inherited read access to all schemas`,
          `Existing table grants do not cover schemas created later, including pg-boss. Run \`ocmgr migrate\`; if this remains, once as a superuser: GRANT pg_read_all_data TO ${BACKUP_ROLE} WITH INHERIT TRUE; Keep the login role's membership in ${BACKUP_ROLE} WITH INHERIT FALSE, SET TRUE.`,
          'backup-role',
        );
      }
      return ok(
        'backup_role',
        `dumps read as ${BACKUP_ROLE}; ${r.role} holds no exemption of its own${r.bypass ? ' — except it does, see the hint' : ''}`,
        'backup-role',
      );
    }
    if (!r.exists) {
      return failed(
        'backup_role',
        `${BACKUP_ROLE} does not exist on this cluster`,
        'Migration 0042 creates it. Run `ocmgr migrate`; if it has already run, the migrating role was not allowed to create a role and a superuser has to.',
        'backup-role',
      );
    }
    if (r.bypass || r.superuser) {
      return failed(
        'backup_role',
        `${BACKUP_ROLE} exists but is not privileged, so dumps read as ${r.role}, which ${r.superuser ? 'is a superuser' : 'holds BYPASSRLS'}`,
        `The credential in DATABASE_URL is what the API, the worker and every psql session on this box share, and right now it can read every tenant's rows for the other twenty-three hours of the day. Once, as a superuser: ALTER ROLE ${BACKUP_ROLE} BYPASSRLS; GRANT pg_read_all_data TO ${BACKUP_ROLE} WITH INHERIT TRUE; GRANT ${BACKUP_ROLE} TO ${r.role} WITH INHERIT FALSE, SET TRUE; — then, if ${r.role} has BYPASSRLS only for this, take it off.`,
        'backup-role',
      );
    }
    return failed(
      'backup_role',
      `${r.role} cannot read past row-level security and ${BACKUP_ROLE} is not privileged, so no backup can be taken`,
      `Every tenant table forces RLS and that applies to the owner (ADR 0004), so pg_dump would fail partway through having already written a file that looks like a backup. Once, as a superuser: ALTER ROLE ${BACKUP_ROLE} BYPASSRLS; GRANT pg_read_all_data TO ${BACKUP_ROLE} WITH INHERIT TRUE; GRANT ${BACKUP_ROLE} TO ${r.role} WITH INHERIT FALSE, SET TRUE;`,
      'backup-role',
    );
  } catch (err) {
    return failed(
      'backup_role',
      `could not ask which role a dump would read with: ${message(err)}`,
      'The same connection every other database check uses. If those passed and this did not, it is the catalogue query rather than the connection.',
      'backup-role',
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Could this instance prove its backups, if asked to?
 *
 * `restore-test` needs three things that nothing else does and that are all
 * absent in exactly the way that is discovered at the worst moment: `CREATEDB`
 * to make the scratch database, `pg_restore` to fill it, and — on an encrypted
 * dump, which is every properly configured instance — the private key.
 *
 * The private key is the one where the honest answer is a *skip* rather than a
 * pass or a fail. ADR 0014 wants it off the machine, so an instance without one
 * is doing the right thing and cannot run the test unattended; the weekly proof
 * belongs on a machine with the key, away from the backups. What must not happen is this
 * check quietly passing and somebody believing a restore has been proven.
 */
export async function restoreReadyCheck(
  env: NodeJS.ProcessEnv = process.env,
  url?: string,
): Promise<CheckResult> {
  if (!backupConfigured(env)) {
    return skipped(
      'restore_ready',
      'no backup destination configured, so there is nothing to restore',
      'See the `backup_target` check above; this one only matters once there is a dump.',
      'restore-ready',
    );
  }
  if ((await toolVersion('pg_restore')) === null) {
    return failed(
      'restore_ready',
      'pg_restore is not on PATH, so no dump taken here could be checked here',
      'The shipped image carries it. `apt-get install postgresql-client-17`, or `brew install libpq`.',
      'restore-ready',
    );
  }
  let createdb: boolean | null = null;
  if (url !== undefined) {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000 });
    try {
      await client.connect();
      const { rows } = await client.query<{ can: boolean }>(
        'select rolcreatedb or rolsuper as can from pg_roles where rolname = current_user',
      );
      createdb = rows[0]?.can ?? null;
    } catch {
      createdb = null;
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  if (createdb === false) {
    return failed(
      'restore_ready',
      'the role in DATABASE_URL cannot create a database, so `restore-test` has nowhere to restore into',
      'It makes a scratch database on this same server and drops it again, which is the only shape that works unattended. `ALTER ROLE <role> CREATEDB;` from a superuser, once.',
      'restore-ready',
    );
  }
  const privkey = env.OCMGR_BACKUP_PRIVKEY;
  if (privkey === undefined || privkey === '') {
    return skipped(
      'restore_ready',
      'no OCMGR_BACKUP_PRIVKEY here, so this instance cannot check its own encrypted dumps',
      'That is the right way round: ADR 0014 wants the private key off the machine holding the backups, or encrypting them buys nothing. The weekly proof belongs on a machine that holds the key away from the backups, and by hand it is `ocmgr restore-test --privkey ./backup-key.txt`. What this cannot be is a green tick — nobody has restored anything.',
      'restore-ready',
    );
  }
  if (!(await hasUsableIdentity(env).catch(() => false))) {
    return failed(
      'restore_ready',
      'OCMGR_BACKUP_PRIVKEY does not identify a usable age identity.',
      'Install age-keygen and supply a native identity or readable identity file on the restore runner. When OCMGR_BACKUP_PUBKEY is set, its matching private key must be present.',
      'restore-ready',
    );
  }
  if ((env.OCMGR_BACKUP_S3_URL ?? '') === '') {
    return failed(
      'restore_ready',
      'The age private key is accessible on the machine holding the only copy of the backups.',
      'Either move the dumps off this machine (OCMGR_BACKUP_S3_URL) or take the private key off it.',
      'restore-ready',
    );
  }
  return ok(
    'restore_ready',
    `pg_restore present${createdb === true ? ', the role may create the scratch database' : ''}, and an age identity is configured`,
    'restore-ready',
  );
}

// ---------------------------------------------------------------------------
// outbound events (ADR 0017)
// ---------------------------------------------------------------------------

/**
 * Which role Outpost connects to Postgres as, and how much it can do with it.
 *
 * Outpost keeps its delivery logs in the app's own database under
 * `search_path=outpost`. Connecting as `${POSTGRES_USER}` — the postgres
 * image's superuser — would give a third-party container BYPASSRLS over
 * `members`, `observations`, `auth_user` and every tenant's rows just to write a
 * delivery log. This check catches that unnecessary privilege.
 *
 * Two shapes, and the difference is which variable is set:
 *
 *   * `OUTPOST_POSTGRES_URL` set — the operator chose the connection. Its user
 *     name is looked up in `pg_roles` here, which is only meaningful when it is
 *     the same cluster; a URL pointing at a Postgres of its own is reported as
 *     "elsewhere, not checked" rather than guessed at.
 *   * unset — the compose default, which is `ocmgr_outpost`. Then the
 *     interesting failure is the *other* one: the role exists NOLOGIN until a
 *     boot of the app container applies `OUTPOST_POSTGRES_PASSWORD` to it, so
 *     an operator who wrote the `.env` and started the profile without
 *     restarting the app gets `password authentication failed` from a container
 *     with no healthcheck. Saying so here costs nothing and saves that hour.
 *
 * Returns `null` when there is nothing to say, a string to append to an
 * otherwise-ok detail, or a `failed` result that replaces the check's own.
 */
async function outpostRolePrivilege(
  env: NodeJS.ProcessEnv,
): Promise<{ note: string } | { failure: CheckResult }> {
  const databaseUrl = env.DATABASE_URL;
  const override = env.OUTPOST_POSTGRES_URL;
  if (databaseUrl === undefined || databaseUrl === '') {
    return { note: '' };
  }
  let roleName = OUTPOST_ROLE;
  if (override !== undefined && override !== '') {
    let parsed: URL;
    try {
      parsed = new URL(override);
    } catch {
      return {
        note: ' OUTPOST_POSTGRES_URL is set but is not a URL, so the role it uses is not checked.',
      };
    }
    const here = (() => {
      try {
        return new URL(databaseUrl).host;
      } catch {
        return null;
      }
    })();
    if (here !== null && parsed.host !== here) {
      return {
        note: ` OUTPOST_POSTGRES_URL points at ${parsed.host}, a database of its own, so its privileges are not checked from here.`,
      };
    }
    roleName = decodeURIComponent(parsed.username);
    if (roleName === '') return { note: '' };
  }

  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 });
  let row: { rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean } | undefined;
  try {
    await client.connect();
    row = (
      await client.query<{ rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean }>(
        'select rolsuper, rolbypassrls, rolcanlogin from pg_roles where rolname = $1',
        [roleName],
      )
    ).rows[0];
  } catch {
    // `postgres` has its own check and says this better; do not say it twice.
    return { note: '' };
  } finally {
    await client.end().catch(() => undefined);
  }

  if (row === undefined) {
    return {
      failure: failed(
        'outpost',
        `Outpost is configured to connect to Postgres as "${roleName}", which is not a role in this database`,
        override === undefined || override === ''
          ? 'Run `ocmgr migrate` (the app container does it on every boot): migration 0039 creates the ocmgr_outpost role. An older instance that has not been upgraded has no such role and the profile will not connect.'
          : 'Correct the user name in OUTPOST_POSTGRES_URL, or unset it to use the ocmgr_outpost role migration 0039 creates.',
        'outbound-events',
      ),
    };
  }
  if (row.rolsuper || row.rolbypassrls) {
    return {
      failure: failed(
        'outpost',
        `Outpost connects to Postgres as "${roleName}", which ${row.rolsuper ? 'is a superuser' : 'can bypass row-level security'} — it can read every workspace's members, observations and sign-in rows, not just its own delivery log`,
        'Unset OUTPOST_POSTGRES_URL so the compose default is used: it connects as ocmgr_outpost, whose whole privilege is USAGE and CREATE on the `outpost` schema (migration 0039). Set OUTPOST_POSTGRES_PASSWORD (`ocmgr doctor --init --with-events`), restart the app container so `migrate` applies it to the role, then restart the `events` profile.',
        'outbound-events',
      ),
    };
  }
  if (!row.rolcanlogin) {
    return {
      failure: failed(
        'outpost',
        `Outpost connects to Postgres as "${roleName}", which exists but cannot log in`,
        'The role is created NOLOGIN, because a migration cannot know a password. Put OUTPOST_POSTGRES_PASSWORD in deploy/.env (`ocmgr doctor --init --with-events --out deploy/.env` generates one) and restart the app container: `ocmgr migrate` applies it with ALTER ROLE … LOGIN PASSWORD on boot.',
        'outbound-events',
      ),
    };
  }
  return {
    note: ` Outpost connects to Postgres as "${roleName}", which is neither a superuser nor BYPASSRLS.`,
  };
}

/** How many uncovered destinations the instance-wide failure names. */
const UNCOVERED_NAMED = 10;

/**
 * The delivery boundary across every workspace, read-only.
 *
 * On a multi-tenant instance `OCMGR_WORKSPACE` is one workspace of many, and an
 * enabled queue destination in any other must also be checked. With the
 * database, the workspace ids come through the sweeper role (the `id` column
 * and nothing else) and each tenant's destinations from the delivery service —
 * the same walk the worker makes at start, without disabling anything. It is
 * `doctor` rather than `get_ops_status` because it reads every workspace at
 * once, which no workspace-scoped tool may show its caller.
 */
async function instanceBoundary(
  env: NodeJS.ProcessEnv,
  config: { url: string; apiKey: string },
): Promise<{ note: string } | { failure: CheckResult }> {
  const databaseUrl = env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === '' || queueDestinationsAllowed(env))
    return { note: '' };
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5_000,
  });
  try {
    const walked = await sweepDeliveryBoundary(createDb(pool), createOutpostClient(config), {
      disable: false,
      concurrency: 8,
      env,
    });
    if (walked === null) return { note: '' };
    const found = walked.uncovered;
    if (found.length > 0) {
      const workspaces = new Set(found.map((d) => d.workspaceId)).size;
      const named = found
        .slice(0, UNCOVERED_NAMED)
        .map(
          (d) =>
            `${d.workspaceId}/${probeLabel(d.destinationId, config.apiKey)} (${probeLabel(d.type, config.apiKey)})`,
        )
        .join(', ');
      const more =
        found.length > UNCOVERED_NAMED ? `, and ${found.length - UNCOVERED_NAMED} more` : '';
      return {
        failure: failed(
          'outpost',
          `${found.length} enabled destination(s) in ${workspaces} of ${walked.workspaces} workspace(s) use a transport the delivery egress boundary does not cover: ${named}${more}`,
          'Under OCMGR_EGRESS_PRIVATE=deny only webhook, hookdeck and rabbitmq destinations go through the boundary. A worker disables the rest across every workspace on its first events sweep, and each workspace again before its next publish; to do it now, run `ocmgr events destination disable <id> --workspace <workspace>` for each (history is kept), or run a trusted self-host install with OCMGR_EGRESS_PRIVATE=allow. See https://ocmgr.com/docs/self-hosting/profiles.',
          'outbound-events',
        ),
      };
    }
    return {
      note: ` Across the instance, ${walked.tenants} of ${walked.workspaces} workspace(s) have a delivery tenant, and none has an enabled destination outside the delivery egress boundary.`,
    };
  } catch (err) {
    return {
      note: ` Every workspace's destinations could not be checked: ${probeLabel(message(err), config.apiKey).replace(/\.$/, '')}.`,
    };
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/**
 * Is the `events` profile actually there, and does this instance's key work?
 *
 * Skipped on every install that has not turned it on, which is most of them:
 * with no `OUTPOST_URL` every event is still recorded into `outbound_events`
 * and read back through `ocmgr events list` or `GET /v1/events`, and that
 * is a supported way to run this rather than a broken one.
 *
 * When it *is* on, four things fail quietly and this is where they stop being
 * quiet:
 *
 * 1. **A URL with no key.** `outpostConfig` throws on it, and a `serve` that
 *    threw at boot is at least loud — but `ocmgr ingest` catches and warns,
 *    so an operator can be publishing nothing for a fortnight.
 * 2. **The URL pointing at the portal rather than the API.** Outpost serves its
 *    self-service portal at `/` and its API under `/api/v1`, so a URL with a
 *    path already on it is left alone and one without gets the base appended.
 *    Get it wrong and the portal's `index.html` comes back with a 200, which
 *    the SDK reports as "unexpected content type text/html" — a one-word
 *    mistake wearing a parser error's clothes.
 * 3. **A key Outpost does not accept.** Nothing in the request path notices
 *    until a publish 401s, and a publish that 401s is a delivery nobody is
 *    waiting for.
 * 4. **The database role it connects as.** `outpostRolePrivilege` above: a
 *    superuser connection reads every workspace rather than one delivery log,
 *    and a role that cannot log in yet is an operator one `up -d app` away from
 *    a working profile. Both are checked before anything over the network,
 *    because both can explain a network probe failure.
 *
 * What it cannot check is `DESTINATIONS_WEBHOOK_MODE`. That is Outpost's own
 * variable, set by `deploy/docker-compose.yml` to `standard` because a
 * signature scheme that varies by install is one no client library can be
 * written against — and Outpost does not report its own configuration, so an
 * instance running a hand-rolled Outpost has to be read rather than probed. The
 * hint says so instead of pretending.
 *
 * Read-only throughout: it asks for the tenant's destinations rather than
 * calling `ensureTenant`, so running `doctor` never creates anything.
 */
export async function outpostCheck(env: NodeJS.ProcessEnv = process.env): Promise<CheckResult> {
  let config: { url: string; apiKey: string } | null;
  try {
    config = outpostConfig(env);
  } catch (err) {
    return failed(
      'outpost',
      message(err),
      err instanceof OutpostConfigError
        ? err.hint
        : 'Set both OUTPOST_URL and OUTPOST_API_KEY, or neither.',
      'outbound-events',
    );
  }
  if (config === null) {
    return skipped(
      'outpost',
      'OUTPOST_URL is not set, so this instance publishes no webhooks',
      'Every event is still recorded and readable through `ocmgr events list` or GET /v1/events. To deliver them, start the `events` compose profile: `ocmgr doctor --init --with-events --out deploy/.env`, then `docker compose -f deploy/docker-compose.yml --profile events up -d --build`. It works under OCMGR_EGRESS_PRIVATE=deny: the events image puts every delivery behind its egress boundary; see https://ocmgr.com/docs/self-hosting/profiles.',
      'outbound-events',
    );
  }
  // Which role it reaches Postgres as, before anything over the network: it is
  // a local query, and both of its failures — a superuser connection, and a
  // role that cannot log in yet — explain the reachability failure that would
  // otherwise be reported instead.
  const privilege = await outpostRolePrivilege(env);
  if ('failure' in privilege) return privilege.failure;
  const role = privilege.note;
  // `outpostConfig` above has already refused any origin other than the one
  // admitted at startup, so under deny this is the only private address the
  // events client can reach.
  const denied = deliveryEgressDenied(env);
  const via = denied
    ? ' Reached through the operator-configured origin under deny; no other private destination is admitted.'
    : '';

  const base = apiBase(config.url);
  const origin = new URL(base).origin;

  // Reachability first, and without the key, so "it is not there" and "the key
  // is wrong" are two different sentences rather than one 401.
  let health: Response;
  try {
    health = await fetchWithTimeout(`${base}/healthz`, { headers: { accept: '*/*' } }, 10_000);
  } catch {
    return failed(
      'outpost',
      `${origin} did not answer its health probe`,
      'Start the profile (`docker compose -f deploy/docker-compose.yml --profile events up -d`) or correct OUTPOST_URL. Inside the compose network it is http://outpost:3333 — the service name, not localhost. The events image logs its egress mode on its first line; under deny it starts the egress proxy before Outpost and exits non-zero only if the proxy cannot bind (`docker compose -f deploy/docker-compose.yml --profile events logs outpost`). See https://ocmgr.com/docs/self-hosting/profiles.',
      'outbound-events',
    );
  }
  if ((health.headers.get('content-type') ?? '').includes('text/html')) {
    return failed(
      'outpost',
      `${origin} answered with HTML, which is Outpost's portal rather than its API`,
      'OUTPOST_URL should be the service origin (http://outpost:3333); ocmgr appends /api/v1 itself. A URL that already carries a path is left alone, so a stray path here is the likely cause.',
      'outbound-events',
    );
  }

  // Every workspace, not only OCMGR_WORKSPACE, whenever this process holds
  // the database.
  const instance = await instanceBoundary(env, config);
  if ('failure' in instance) return instance.failure;
  const across = instance.note;

  const workspaceId = env.OCMGR_WORKSPACE && outpostTenantId(env.OCMGR_WORKSPACE);
  if (workspaceId === undefined || workspaceId === '') {
    return ok(
      'outpost',
      `${origin} answered, but with no OCMGR_WORKSPACE the API key could not be exercised.${role}${via}${across}`,
      'outbound-events',
    );
  }

  let probe: Response;
  try {
    probe = await fetchWithTimeout(
      // Outpost's tenant-scoped routes live under `/tenants/{id}`; the same
      // path without that segment is a 404 for every workspace, tenant or not,
      // so it would report "no tenant yet" without exercising the key.
      // `@hookdeck/outpost-sdk`'s `destinations.list` asks at the same address.
      `${base}/tenants/${encodeURIComponent(workspaceId)}/destinations`,
      { headers: { authorization: `Bearer ${config.apiKey}`, accept: 'application/json' } },
      10_000,
    );
  } catch {
    return failed(
      'outpost',
      `${origin} answered its health endpoint but not its API`,
      'Outpost is starting, or something between here and it is closing the connection. Retry; `docker compose logs outpost` is the next place to look.',
      'outbound-events',
    );
  }
  if (probe.status === 401 || probe.status === 403) {
    return failed(
      'outpost',
      `${origin} refused the API key (${probe.status})`,
      'OUTPOST_API_KEY must be the *same* value as the API_KEY Outpost itself was started with — the compose file reads one variable for both. `ocmgr doctor --init --with-events` generates it once; changing it means restarting the profile.',
      'outbound-events',
    );
  }
  if (probe.status === 404) {
    // Normal on an instance that has published nothing yet: the tenant is
    // created on the first publish, and creating one here would make `doctor` a
    // command that changes things.
    return ok(
      'outpost',
      `${origin} is reachable and the API key is accepted; workspace ${workspaceId} has no tenant yet (the first publish creates it).${role}${via}${across}`,
      'outbound-events',
    );
  }
  if (!probe.ok) {
    return failed(
      'outpost',
      `${origin} answered ${probe.status} when asked for workspace ${workspaceId}'s destinations`,
      'Check `docker compose -f deploy/docker-compose.yml --profile events logs outpost`. A 5xx here is usually Outpost mid-migration.',
      'outbound-events',
    );
  }
  const body = (await probe.json().catch(() => null)) as unknown[] | null;
  const count = Array.isArray(body) ? body.length : 0;
  // Under deny, a queue destination created while delivery was allowed still
  // opens its own connections, which the egress boundary cannot see. The app
  // refuses to create, enable or retry one; an enabled one left over from
  // before is the operator's to disable, and this is where it is named.
  if (!queueDestinationsAllowed(env) && Array.isArray(body)) {
    const uncovered = body.flatMap((d) => {
      const { id, type, disabled_at } = (d ?? {}) as Record<string, unknown>;
      return typeof type === 'string' &&
        !(BOUNDARY_DESTINATION_KINDS as readonly string[]).includes(type) &&
        (disabled_at === null || disabled_at === undefined)
        ? [`${probeLabel(id, config.apiKey)} (${probeLabel(type, config.apiKey)})`]
        : [];
    });
    if (uncovered.length > 0)
      return failed(
        'outpost',
        `workspace ${workspaceId} has ${uncovered.length} enabled destination(s) of a transport the delivery egress boundary does not cover: ${uncovered.join(', ')}`,
        'Under OCMGR_EGRESS_PRIVATE=deny only webhook, hookdeck and rabbitmq destinations go through the boundary, and the app disables any other enabled one before the workspace’s next publish. Disable each now with `ocmgr events destination disable <id>` (history is kept), or run a trusted self-host install with OCMGR_EGRESS_PRIVATE=allow. See https://ocmgr.com/docs/self-hosting/profiles.',
        'outbound-events',
      );
  }
  return ok(
    'outpost',
    `${origin} is reachable, the API key is accepted, and workspace ${workspaceId} has ${count} destination(s).${role}${via}${across} DESTINATIONS_WEBHOOK_MODE is not visible from here: the compose file sets it to \`standard\`, and a hand-rolled Outpost must too.`,
    'outbound-events',
  );
}

// ---------------------------------------------------------------------------
// the trusted proxy (ADR 0024)
// ---------------------------------------------------------------------------

/** What `GET /healthz?whoami=1` answers. */
interface WhoAmI {
  client?: {
    ip: string | null;
    proto: string | null;
    forwardedHops: number;
    trustProxy: string;
  };
}

/**
 * Does `OCMGR_TRUST_PROXY` match the thing that is actually in front?
 *
 * It is the only check here that cannot be answered by reading configuration,
 * because the answer depends on what the proxy appends, and nothing about a
 * proxy's own settings is visible from this process. So it asks: one request to
 * `${OCMGR_PUBLIC_URL}/healthz?whoami=1`, from wherever `doctor` is
 * standing, and the instance says what it made of it.
 *
 * Both wrong answers are silent, which is why this is a check rather than a
 * note in the documentation:
 *
 * - **Something is in front and nothing is trusted.** Every caller in the world
 *   shares one unauthenticated bucket, so one key-guessing loop answers 429 to
 *   everybody trying to sign in. Nothing is logged, because nothing failed.
 * - **Something is trusted and nothing is in front.** No forwarded header
 *   arrives, no address resolves, and the deployment is back to one shared
 *   bucket while believing it is not.
 * - **A hop count longer than the chain**, which is the worst of the three and
 *   reads like the safe one. A caller that sends no `X-Forwarded-For` resolves
 *   `null` and joins the shared bucket; a caller that pads the header with one
 *   entry per excess hop moves the resolver's read into the part of the chain it
 *   wrote, and picks its own rate-limit bucket on every request. Too high is
 *   opt-out of the limit; too low is merely coarse.
 */
export async function trustedProxyCheck(
  env: NodeJS.ProcessEnv = process.env,
): Promise<CheckResult> {
  const raw = env.OCMGR_TRUST_PROXY;
  let policy: TrustPolicy;
  try {
    policy = parseTrustProxy(raw);
  } catch (err) {
    return failed(
      'trusted_proxy',
      message(err),
      'Use `1` when one reverse proxy (Caddy, Render, nginx) is in front, a comma-separated list of the proxies’ addresses or CIDR ranges when they are fixed, or leave it unset when nothing is in front.',
      'trusted-proxy',
    );
  }

  const base = env.OCMGR_PUBLIC_URL;
  if (base === undefined || base === '') {
    // Nothing to ask, and nothing to ask it over: the whole point is to see the
    // request as it arrives from outside.
    return skipped(
      'trusted_proxy',
      `OCMGR_PUBLIC_URL is not set, so the request cannot be seen from outside (${describeTrustPolicy(policy)})`,
      'Set OCMGR_PUBLIC_URL and re-run; this check makes one request to it and reports what the instance made of it.',
      'trusted-proxy',
    );
  }
  const problem = publicUrlOriginProblem(base);
  if (problem !== null)
    return failed('trusted_proxy', problem, 'Set the instance origin.', 'trusted-proxy');
  const url = `${new URL(base).origin}/healthz?whoami=1`;
  let client: NonNullable<WhoAmI['client']>;
  try {
    const res = await fetchWithTimeout(url, { headers: { accept: 'application/json' } }, 10_000);
    const body = (await res.json().catch(() => ({}))) as WhoAmI;
    if (body.client === undefined) {
      // An instance older than this check, or something else answering at that
      // address. `public_url` is the check that has an opinion about the latter.
      return skipped(
        'trusted_proxy',
        `${url} did not report a client; the instance predates this check`,
        'Upgrade the instance, or check the `public_url` check first if that address is not this instance at all.',
        'trusted-proxy',
      );
    }
    client = body.client;
    if (
      !client ||
      !Number.isSafeInteger(client.forwardedHops) ||
      client.forwardedHops < 0 ||
      (client.ip !== null && (typeof client.ip !== 'string' || !isIP(client.ip))) ||
      (client.proto !== null && client.proto !== 'https' && client.proto !== 'http')
    )
      return failed(
        'trusted_proxy',
        'Invalid client information from the public URL.',
        'Check that the proxy routes /healthz to this instance.',
        'trusted-proxy',
      );
  } catch (err) {
    return skipped(
      'trusted_proxy',
      `${url} did not answer: ${message(err)}`,
      'The `public_url` check says whether the address is reachable at all; fix that first.',
      'trusted-proxy',
    );
  }

  const parsed = new URL(base);
  const loopback = isLoopbackHost(parsed.hostname);

  if (policy.kind === 'none') {
    if (client.forwardedHops > 0) {
      return failed(
        'trusted_proxy',
        `something in front sent ${client.forwardedHops} forwarded hop(s) and OCMGR_TRUST_PROXY is unset, so no client address resolves`,
        `Every caller shares one unauthenticated rate-limit bucket, so one key-guessing loop answers 429 to everybody signing in. Set OCMGR_TRUST_PROXY=${client.forwardedHops} (or list the proxy’s address) and restart.`,
        'trusted-proxy',
      );
    }
    if (parsed.protocol === 'https:' && !loopback) {
      return failed(
        'trusted_proxy',
        'the public URL is https and nothing is in front according to this request, yet TLS is being terminated somewhere',
        'Whatever terminates TLS is not sending X-Forwarded-For, so this instance cannot tell two callers apart and they share one rate-limit bucket. Turn the header on at the proxy (Caddy’s reverse_proxy does it by default), then set OCMGR_TRUST_PROXY to the number of hops.',
        'trusted-proxy',
      );
    }
    return ok(
      'trusted_proxy',
      'nothing in front, nothing trusted: the peer address is the client',
      'trusted-proxy',
    );
  }

  if (client.forwardedHops === 0) {
    return failed(
      'trusted_proxy',
      `${describeTrustPolicy(policy)}, but no X-Forwarded-For arrived on this request`,
      'Nothing is in front, or what is in front does not forward the header. Either way no caller can be told from another and they share one bucket. Unset OCMGR_TRUST_PROXY if nothing is in front, or turn the header on at the proxy.',
      'trusted-proxy',
    );
  }
  if (client.ip === null) {
    return failed(
      'trusted_proxy',
      `${describeTrustPolicy(policy)}, but the ${client.forwardedHops}-hop chain that arrived does not match it`,
      `A count larger than the chain is the direction that lets a caller choose its own rate-limit bucket, by padding X-Forwarded-For with one entry per excess hop — set OCMGR_TRUST_PROXY=${client.forwardedHops}, which is what this request actually carried. With a list, the addresses must be the ones the proxies actually use; \`docker compose logs\` or the platform's dashboard is where to read them.`,
      'trusted-proxy',
    );
  }
  return ok(
    'trusted_proxy',
    `${describeTrustPolicy(policy)}; this request resolved to ${client.ip}${client.proto === null ? '' : ` over ${client.proto}`}`,
    'trusted-proxy',
  );
}

// ---------------------------------------------------------------------------
// Tracked links (ADR 0046)
// ---------------------------------------------------------------------------

interface LinkHostHealth {
  service?: unknown;
  instance?: unknown;
}

/**
 * Every pool host in `OCMGR_LINK_POOL_HOSTS` answers as *this* instance's link
 * domain: DNS points somewhere, a certificate is served for the name, and the
 * process behind it reports the fingerprint of this `OCMGR_PUBLIC_URL`.
 *
 * One request per host, to `https://<host>/healthz`, which a link domain
 * answers with `{service: "ocmgr-links", instance}` and nothing of the app.
 * Each failure is silent otherwise: a pool domain nobody pointed at the
 * instance, or one without a certificate, is a printed QR code that goes
 * nowhere, and nothing in any log says so because no request ever arrives.
 *
 * Skipped while `OCMGR_LINKS` is off, which is every install that never set it.
 */
export async function linkHostCheck(
  env: NodeJS.ProcessEnv = process.env,
  fetcher: (url: string, init: RequestInit, ms: number) => Promise<Response> = fetchWithTimeout,
): Promise<CheckResult> {
  const settings = linkSettingsFrom(env);
  if (!settings.enabled) {
    return skipped(
      'link_host',
      'OCMGR_LINKS is off: no link host is served, and every /l/ link answers 404',
      'Turn tracked links on with OCMGR_LINKS=on (and list pool domains in OCMGR_LINK_POOL_HOSTS) when you want them.',
      'link-host',
    );
  }
  if (settings.poolHosts.length === 0) {
    return ok(
      'link_host',
      `no pool hosts; links live on the instance host at ${settings.instanceHost}/l/<slug>`,
      'link-host',
    );
  }
  const base = env.OCMGR_PUBLIC_URL;
  if (base === undefined || base === '') {
    return failed(
      'link_host',
      'OCMGR_PUBLIC_URL is not set, so no pool host can be checked against this instance',
      'Set OCMGR_PUBLIC_URL to the instance’s public address; pool hosts report its fingerprint.',
      'link-host',
    );
  }
  const expected = linkHostFingerprint(base);
  const problems = (
    await Promise.all(
      settings.poolHosts.map(async (host): Promise<string | null> => {
        const url = `https://${host}/healthz`;
        try {
          const res = await fetcher(url, { headers: { accept: 'application/json' } }, 10_000);
          const body = (await res.json().catch(() => ({}))) as LinkHostHealth;
          if (!res.ok || body.service !== 'ocmgr-links')
            return `${host} answers, but not as a Datum link host (HTTP ${res.status})`;
          if (body.instance !== expected)
            return `${host} is a Datum link host for a different public URL`;
          return null;
        } catch (err) {
          return `${host} did not answer over HTTPS: ${message(err)}`;
        }
      }),
    )
  ).filter((problem): problem is string => problem !== null);
  if (problems.length > 0) {
    return failed(
      'link_host',
      problems.join('; '),
      'Point each pool domain’s DNS at this instance and give it a certificate: `fly certs add <host>` on Fly, or a site block for it in the Caddyfile on the `tls` profile (https://ocmgr.com/docs/self-hosting/operations, “Link domains”). Then re-run.',
      'link-host',
    );
  }
  return ok(
    'link_host',
    `${settings.poolHosts.length} pool host(s) answer as this instance: ${settings.poolHosts.join(', ')}`,
    'link-host',
  );
}

// ---------------------------------------------------------------------------
// Sign-in (ADR 0012)
// ---------------------------------------------------------------------------

/**
 * How short a secret has to be before it is not one.
 *
 * `doctor --init` writes 32 random bytes. This is a floor rather than a
 * measurement of entropy: a value somebody typed is almost always shorter than
 * this, and a value shorter than this is almost never one somebody generated.
 */
export const MIN_AUTH_SECRET_LENGTH = 32;

/** Values that ship in this repository or its docs, and so are not secrets. */
export const PUBLISHED_AUTH_SECRETS: readonly string[] = [
  'change-me',
  'secret',
  'ocmgr',
  'development',
];

/**
 * Can anybody sign in?
 *
 * A missing secret is not a broken install — an API-only deployment is a
 * supported shape, and it has no web UI to sign in to — so this is `skipped`
 * with the command that would change that. A *bad* secret is a failure: cookies
 * signed with a value anybody can guess are cookies anybody can forge.
 */
export function authSecretCheck(env: NodeJS.ProcessEnv = process.env): CheckResult {
  const secret = env.OCMGR_AUTH_SECRET;
  if (secret === undefined || secret === '') {
    return skipped(
      'auth_secret',
      'OCMGR_AUTH_SECRET is not set: nobody can sign in and the web UI will say so',
      'Run `ocmgr doctor --init` to generate one, then restart. Without it the instance is reachable by API key alone, which is a supported way to run it.',
      'signing-in',
    );
  }
  if (PUBLISHED_AUTH_SECRETS.includes(secret.trim().toLowerCase())) {
    return failed(
      'auth_secret',
      'OCMGR_AUTH_SECRET is a value that ships with Datum',
      'Anybody can forge a session cookie with it. Delete the line and run `ocmgr doctor --init` to generate a real one; existing sessions end, which is the point.',
      'signing-in',
    );
  }
  if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    return failed(
      'auth_secret',
      `OCMGR_AUTH_SECRET is ${secret.length} characters`,
      `It signs every session cookie, so it wants at least ${MIN_AUTH_SECRET_LENGTH} characters of randomness. \`ocmgr doctor --init\` generates one.`,
      'signing-in',
    );
  }
  return ok('auth_secret', `set, ${secret.length} characters`, 'signing-in');
}

/**
 * Where a magic link goes.
 *
 * Without SMTP the link is printed to the server log under a banner, which is a
 * real way to run a single-operator instance and a bad way to run one with
 * colleagues — so this is `skipped` and says which of the two you have chosen,
 * rather than failing on a configuration that works.
 */
export function smtpCheck(env: NodeJS.ProcessEnv = process.env): CheckResult {
  const url = env.SMTP_URL;
  if (url === undefined || url === '') {
    return skipped(
      'smtp',
      'SMTP_URL is not set: sign-in links are printed to the server log instead of emailed',
      'Fine for one operator (`docker compose logs app` shows the link). Set SMTP_URL=smtp://user:pass@host:587 before inviting anybody who cannot read the logs.',
      'signing-in',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return failed(
      'smtp',
      'SMTP_URL is not a URL',
      'It looks like smtp://user:password@smtp.example.com:587 (or smtps:// for implicit TLS).',
      'signing-in',
    );
  }
  if (parsed.protocol !== 'smtp:' && parsed.protocol !== 'smtps:') {
    return failed(
      'smtp',
      `SMTP_URL uses ${parsed.protocol}`,
      'Only smtp:// and smtps:// are understood.',
      'signing-in',
    );
  }
  // Not a login attempt: `doctor` runs when things are broken, and a check that
  // opens a connection to somebody else's mail server is a check that hangs.
  return ok('smtp', `${parsed.protocol}//${parsed.hostname}`, 'signing-in');
}

/**
 * Does the cookie's `Secure` flag match the URL people arrive on?
 *
 * The two ways to get this wrong fail in opposite, equally confusing ways. On
 * https with a cookie that is not `Secure`, the session travels in clear over
 * any redirect to http. On plain http with a `Secure` cookie, sign-in appears
 * to work and the browser silently drops the cookie, so the person lands back
 * on the sign-in page with nothing in any log. `packages/auth` derives the flag
 * from the public URL precisely so the two cannot disagree; this is the check
 * that the URL itself is the one people actually use.
 */
export function cookieSecurityCheck(env: NodeJS.ProcessEnv = process.env): CheckResult {
  const secret = env.OCMGR_AUTH_SECRET;
  if (secret === undefined || secret === '') {
    return skipped(
      'cookie_security',
      'no sign-in configured, so no cookies to secure',
      'Set OCMGR_AUTH_SECRET (see the auth_secret check) if people should be able to sign in.',
      'signing-in',
    );
  }
  const base = env.OCMGR_PUBLIC_URL;
  if (base === undefined || base === '') {
    return failed(
      'cookie_security',
      'OCMGR_PUBLIC_URL is not set, but sign-in is configured',
      'Better Auth signs cookies for one origin and trusts one origin. Set OCMGR_PUBLIC_URL to the URL people type — including the scheme — or sign-in redirects land nowhere.',
      'signing-in',
    );
  }
  const problem = publicUrlOriginProblem(base);
  if (problem !== null)
    return failed('cookie_security', problem, 'Set the instance origin.', 'signing-in');
  const parsed = new URL(base);
  if (parsed.protocol === 'https:') {
    return ok(
      'cookie_security',
      'https: session cookies are Secure, httpOnly, SameSite=Lax',
      'signing-in',
    );
  }
  const local = isLoopbackHost(parsed.hostname);
  if (local) {
    return ok(
      'cookie_security',
      'http on loopback: cookies are httpOnly and SameSite=Lax, and not Secure, which is what a browser needs on localhost',
      'signing-in',
    );
  }
  return failed(
    'cookie_security',
    `OCMGR_PUBLIC_URL is ${parsed.protocol}//${parsed.hostname}, so session cookies cannot be Secure`,
    'A session on plain http travels in clear to anybody on the path. Put the instance behind TLS — `docker compose --profile tls up -d` runs Caddy — and set OCMGR_PUBLIC_URL to the https URL. If something else terminates TLS in front of it, give it the https URL anyway: that is the origin the browser uses.',
    'signing-in',
  );
}

/**
 * The role `packages/auth` connects as, and the boundary that stands in for the
 * row-level security its tables cannot have.
 */
export async function authRoleCheck(pool: pg.Pool): Promise<CheckResult> {
  try {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_roles where rolname = $1`,
      [AUTH_ROLE],
    );
    if ((rows[0]?.n ?? 0) === 0) {
      return failed(
        'auth_role',
        `${AUTH_ROLE} does not exist`,
        'Run `ocmgr migrate`; migration 0021 creates it.',
        'signing-in',
      );
    }
    const reach = await pool.query<{ relname: string; ok: boolean }>(
      `select c.relname, has_table_privilege($1, c.oid, 'SELECT') as ok
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r'`,
      [AUTH_ROLE],
    );
    const auth = new Set<string>(schema.AUTH_TABLES);
    const missing = [...auth].filter((t) => reach.rows.find((r) => r.relname === t)?.ok !== true);
    const extra = reach.rows.filter((r) => r.ok && !auth.has(r.relname)).map((r) => r.relname);
    if (missing.length > 0) {
      return failed(
        'auth_role',
        `${AUTH_ROLE} cannot read ${missing.join(', ')}`,
        'Sign-in will fail on every request. Re-run `ocmgr migrate`.',
        'signing-in',
      );
    }
    if (extra.length > 0) {
      return failed(
        'auth_role',
        `${AUTH_ROLE} can read ${extra.join(', ')}, which are not auth tables`,
        'The auth tables have no row-level security, and this role’s grants are what stand in for it. A grant beyond them means a bug in Better Auth could read the graph. Revoke it.',
        'signing-in',
      );
    }
    return ok(
      'auth_role',
      `${AUTH_ROLE} reaches the ${auth.size} auth tables and nothing else`,
      'signing-in',
    );
  } catch (err) {
    return failed('auth_role', message(err), 'Check the database is reachable.', 'signing-in');
  }
}

/** A missing environment cannot silently hide credentials already in the database. */
export async function vaultCheck(
  pool: pg.Pool,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CheckResult> {
  try {
    const statuses = await checkCanaries(createDb(pool), env.OCMGR_MASTER_KEYS ?? '');
    if (!statuses.length)
      return skipped(
        'vault',
        'No stored workspace keys and no master keys configured',
        'Run `ocmgr doctor --init` before storing a credential.',
        'vault',
      );
    const broken = statuses.filter((key) => !key.ok);
    if (broken.length)
      return failed(
        'vault',
        `Credentials cannot be read for master key IDs: ${broken.map((key) => key.keyId).join(', ')}`,
        'Restore the missing or original OCMGR_MASTER_KEYS values from your key backup.',
        'vault',
      );
    return ok(
      'vault',
      statuses
        .map((key) => `${key.keyId}: ${key.workspaces} workspaces${key.active ? ' (active)' : ''}`)
        .join('; '),
      'vault',
    );
  } catch {
    return failed(
      'vault',
      'Vault could not be checked',
      'Check migrations and OCMGR_MASTER_KEYS; no credential material is included in this report.',
      'vault',
    );
  }
}

/** The warning `egress_private` carries when queue destinations are allowed under deny. */
export const QUEUE_DESTINATIONS_WARNING =
  'queue destinations allowed by OCMGR_QUEUE_DESTINATIONS=allow; queue transports have no egress boundary';

/**
 * The warning `egress_private` carries when the app's policy is the self-host
 * default only because nothing set it, while delivery is configured: Compose
 * passes `${OCMGR_EGRESS_PRIVATE:-deny}` to the events image, so the two run
 * under different policies from one empty value.
 */
export const EGRESS_DEFAULTS_DIFFER_WARNING =
  'OCMGR_EGRESS_PRIVATE is unset, so this process runs allow while the events image in deploy/docker-compose.yml defaults to deny; private webhook URLs are accepted here and refused at every send';

/** Check workspace scope through the restricted maintenance handle. */
export async function egressWorkspaceCheck(
  env: NodeJS.ProcessEnv,
  db: TenantDb,
): Promise<CheckResult> {
  const result = egressCheck(env);
  if (!result.ok || resolveEgressConfig(env).policy === 'deny') return result;
  try {
    const workspaces = await db.sweeper((tx) =>
      tx.select({ id: schema.workspaces.id }).from(schema.workspaces).limit(2),
    );
    if (workspaces.length > 1)
      return {
        ...result,
        detail: `${result.detail}. Warning: private-network egress is allowed on an instance with more than one workspace.`,
        hint: 'Set OCMGR_EGRESS_PRIVATE=deny and restart the app and workers to scope outbound connections to public destinations.',
      };
    return result;
  } catch {
    return {
      ...result,
      detail: `${result.detail}. Warning: could not check workspace count.`,
      hint: 'Restore database access and migrations, then run doctor again.',
    };
  }
}

export function egressCheck(env: NodeJS.ProcessEnv = process.env): CheckResult {
  try {
    const { policy, admit, hosts } = resolveEgressConfig(env);
    const mapped = Object.keys(hosts);
    // Named, never a failure: a load-test cell sets the map on purpose, and
    // the operator reading doctor should still see that it is in force.
    const detail = `${
      policy === 'deny' && admit.events !== undefined
        ? `Private-network egress: deny, except the events client, which reaches the operator-configured origin ${admit.events} (OUTPOST_URL) and no other private destination`
        : `Private-network egress: ${policy}`
    }${
      mapped.length > 0
        ? `; OCMGR_EGRESS_HOSTS connects ${mapped.join(', ')} to operator-chosen addresses instead of DNS (TLS still verifies)`
        : ''
    }`;
    // A warning, never a failure: the operator chose it.
    if (policy === 'deny' && env.OCMGR_QUEUE_DESTINATIONS === 'allow')
      return {
        ...ok('egress_private', `${detail}. Warning: ${QUEUE_DESTINATIONS_WARNING}`, 'environment'),
        hint: 'RabbitMQ, SQS, Kinesis, Service Bus, Pub/Sub, Kafka, S3, EventBridge and Cloudflare Queues destinations open their own connections, which the delivery egress proxy cannot see, so a destination may point at a private address. Unset OCMGR_QUEUE_DESTINATIONS (or set deny) to offer webhook and Hookdeck destinations only. See https://ocmgr.com/docs/self-hosting/profiles.',
      };
    // A warning, not a failure: the proxy still holds, but the
    // app offers queue types and accepts private webhook URLs that the events
    // image, which Compose starts under deny when the value is empty, then
    // refuses at every send.
    if (
      policy === 'allow' &&
      (env.OCMGR_EGRESS_PRIVATE ?? '') === '' &&
      (env.OUTPOST_URL ?? '') !== ''
    )
      return {
        ...ok(
          'egress_private',
          `${detail}. Warning: ${EGRESS_DEFAULTS_DIFFER_WARNING}`,
          'environment',
        ),
        hint: 'Set OCMGR_EGRESS_PRIVATE explicitly in deploy/.env so the app and the events profile agree, then restart both. `deny` (the events image default) offers webhook and Hookdeck destinations only and refuses a private webhook URL when it is saved; `allow` lets delivery reach private destinations and lifts the guard from every connector too. See https://ocmgr.com/docs/self-hosting/profiles.',
      };
    return ok('egress_private', detail, 'environment');
  } catch (error) {
    // The host map's own errors name the bad entry and nothing else in it.
    const message = error instanceof Error ? error.message : '';
    if (message.startsWith('OCMGR_EGRESS_HOSTS'))
      return failed(
        'egress_private',
        message,
        'Unset OCMGR_EGRESS_HOSTS or use comma-separated host=ip[|ip...] entries in a load-test cell with billing off. A production image requires a Fly app in the ocmgr-loadtest namespace.',
        'environment',
      );
    return failed(
      'egress_private',
      'Invalid egress policy',
      'Set OCMGR_EGRESS_PRIVATE to allow or deny.',
      'environment',
    );
  }
}

/** Lists models only; no community data leaves the process. */
export async function judgmentCheck(
  env: NodeJS.ProcessEnv = process.env,
  fetch?: typeof globalThis.fetch,
): Promise<CheckResult> {
  if (!env.TYPESAFE_API_KEY)
    return skipped(
      'judgment',
      'judgment off: no TYPESAFE_API_KEY',
      'Set TYPESAFE_API_KEY to enable instance judgment and tone.',
      'judgment',
    );
  try {
    const config = instanceJudgment(env);
    const accepted = await createJev(config.apiKey as string, {
      model: config.model,
      ...(fetch ? { fetch } : {}),
    }).verify();
    if (accepted)
      return ok(
        'judgment',
        `Provider key accepted; cap ${config.capCalls} per workspace, month and purpose.`,
        'judgment',
      );
  } catch {
    /* Provider errors may contain credentials; never render them. */
  }
  return failed(
    'judgment',
    'Judgment provider verification failed.',
    'Check TYPESAFE_API_KEY, model and cap; unset OCMGR_JUDGMENT_FAKE with a real key.',
    'judgment',
  );
}

/** ADR 0052: report only reachability and stats visibility, never header values. */
export async function telemetryCheck(env: NodeJS.ProcessEnv): Promise<CheckResult> {
  const name = 'telemetry';
  const tracing = tracesEnabled(env);
  let sampler: string;
  try {
    const settings = traceSettings(env);
    sampler =
      settings.sampler +
      (settings.sampler === 'parentbased_traceidratio' ? ` ${settings.ratio}` : '');
  } catch {
    return failed(
      name,
      'Invalid trace sampler configuration',
      'Check OTEL_TRACES_SAMPLER, OTEL_TRACES_SAMPLER_ARG and OCMGR_TRACE_SLOW_MS.',
      name,
    );
  }
  const summary = `Traces ${tracing ? 'on' : 'off'}; sampler ${sampler}; Prometheus ${env.OCMGR_METRICS_PORT ? 'on' : 'skipped'}; OTLP metrics ${metricsPushEnabled(env) ? 'on' : 'skipped'}; OTLP traces ${tracing ? 'on' : 'skipped'}`;
  if (!env.OCMGR_METRICS_PORT && !metricsPushEnabled(env) && !tracing)
    return skipped(
      name,
      `Telemetry is off. ${summary}`,
      'Set OCMGR_METRICS_PORT or OTEL_EXPORTER_OTLP_ENDPOINT to enable it.',
      name,
    );
  const problems: string[] = [];
  if (env.OCMGR_METRICS_PORT) {
    const configured = metricsHost(env);
    const local = configured === '::' ? '::1' : configured === '0.0.0.0' ? '127.0.0.1' : configured;
    const host = local.includes(':') ? `[${local}]` : local;
    try {
      const response = await fetchWithTimeout(
        `http://${host}:${env.OCMGR_METRICS_PORT}/metrics`,
        {},
        2_000,
      );
      void response.body?.cancel().catch(() => undefined);
      if (response.status !== 200) problems.push('The local metrics listener did not answer 200');
    } catch {
      problems.push('The local metrics listener is unreachable');
    }
  }
  for (const signal of ['metrics', 'traces'] as const) {
    if (signal === 'metrics' ? !metricsPushEnabled(env) : !tracing) continue;
    try {
      if (env.OTEL_EXPORTER_OTLP_PROTOCOL && env.OTEL_EXPORTER_OTLP_PROTOCOL !== 'http/protobuf')
        throw new Error('unsupported protocol');
      const response = await fetchWithTimeout(
        signal === 'metrics' ? metricEndpoint(env) : traceEndpoint(env),
        {
          method: 'POST',
          headers: {
            ...keyValues(env.OTEL_EXPORTER_OTLP_HEADERS),
            'content-type': 'application/x-protobuf',
          },
          // Empty protobuf is a valid empty metrics or traces export.
          body: new Uint8Array(),
        },
        2_000,
      );
      void response.body?.cancel().catch(() => undefined);
      if (!response.ok) problems.push(`The OTLP endpoint refused an empty ${signal} export`);
    } catch {
      problems.push(`The OTLP ${signal} export could not be sent (http/protobuf required)`);
    }
  }
  let hint =
    'Check telemetry configuration and that serve or worker is running. Headers are never printed.';
  if (!env.OCMGR_METRICS_PORT && !metricsPushEnabled(env)) {
    return problems.length
      ? failed(name, `${summary}. ${problems.join('; ')}`, hint, name)
      : ok(name, `${summary}. The trace exporter answered`, name);
  }
  if (!env.DATABASE_URL) problems.push('DATABASE_URL is not set; statistics visibility is unknown');
  else {
    const pool = new pg.Pool({
      connectionString: env.DATABASE_URL,
      max: 1,
      connectionTimeoutMillis: 2_000,
      query_timeout: 2_000,
    });
    try {
      const permission = await statisticsPermission(pool);
      if (!permission.readable) {
        problems.push("pg_stat_activity is partial: other roles' sessions are not readable");
        // WITH INHERIT TRUE: a NOINHERIT login gets no privilege from a plain grant.
        hint = `Grant statistics visibility as an administrator: GRANT pg_read_all_stats TO "${permission.role.replaceAll('"', '""')}" WITH INHERIT TRUE; (a NOINHERIT login, such as flex's ocmgr, gains nothing from a plain grant; pg_monitor also works).`;
      }
    } catch {
      problems.push('Database statistics visibility could not be checked');
    } finally {
      await pool.end();
    }
  }
  return problems.length
    ? failed(name, `${summary}. ${problems.join('; ')}`, hint, name)
    : ok(
        name,
        `${summary}. Configured exporters answer and all database sessions are readable`,
        name,
      );
}
