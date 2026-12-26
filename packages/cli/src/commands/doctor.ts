/**
 * `ocmgr doctor`: is this instance correctly installed?
 *
 * It is the first thing to run on a fresh box and the first thing to run when
 * something is wrong, so it never stops at the first failure — every check runs
 * and the report is the whole picture. `--json` is the agent's view: one object
 * per check with `{ok, hint, docs_url}`, and a non-zero exit if any of them
 * failed.
 *
 * `--init` is the other half: it writes the `.env` the compose stack reads and
 * then says what to do next, which is the only thing on a brand-new machine
 * that `doctor` cannot check because it has not happened yet.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createDb } from '@ocmgr/db';
import type { Command } from 'commander';
import pg from 'pg';
import { parseJsonFlag } from '../context.js';
import {
  agentAuthCheck,
  appRoleCheck,
  authRoleCheck,
  authSecretCheck,
  backupRoleCheck,
  backupTargetCheck,
  billingPolarCheck,
  type CheckResult,
  cookieSecurityCheck,
  databasePasswordCheck,
  dataDirCheck,
  egressCheck,
  egressWorkspaceCheck,
  envCheck,
  envCredentialsCheck,
  extensionsCheck,
  githubTokenCheck,
  judgmentCheck,
  linkHostCheck,
  migrationsCheck,
  outpostCheck,
  piecesCheck,
  postgresCheck,
  publicUrlCheck,
  restoreReadyCheck,
  rlsCheck,
  signingKeyCheck,
  slackTokenCheck,
  smtpCheck,
  telemetryCheck,
  trustedProxyCheck,
  vaultCheck,
} from '../doctor/checks.js';
import { initEnvFile } from '../doctor/init.js';
import type { Output } from '../output.js';
import { parseBackupManifest } from './backup-manifest.js';
import { validateDatabaseUrl, verifyRestore } from './restore.js';
import { type GlobalOptions, withOutput } from './shared.js';

interface DoctorOptions extends GlobalOptions {
  init?: boolean;
  out: string;
  withEvents?: boolean;
  publicUrl?: string;
  verifyRestore?: string;
  manifest?: string;
  outpostRole?: string;
}

/**
 * The database checks, in dependency order, against one pool.
 *
 * If Postgres itself is unreachable the four that follow it would each fail
 * with the same connection error, four times, burying the one fact that
 * matters. They are reported as failures with the reason named once instead.
 */
async function databaseChecks(url: string, env: NodeJS.ProcessEnv): Promise<CheckResult[]> {
  const pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 5_000 });
  try {
    const postgres = await postgresCheck(pool);
    if (!postgres.ok) {
      const blocked = (name: string): CheckResult => ({
        name,
        status: 'failed',
        ok: false,
        detail: 'not checked: Postgres is unreachable',
        ...(postgres.hint === undefined ? {} : { hint: postgres.hint }),
        docs_url: postgres.docs_url,
      });
      return [
        postgres,
        blocked('extensions'),
        blocked('migrations'),
        blocked('app_role'),
        blocked('rls'),
        blocked('auth_role'),
        blocked('vault'),
        await envCredentialsCheck(env),
        egressCheck(env),
      ];
    }
    return [
      postgres,
      await extensionsCheck(pool),
      await migrationsCheck(pool, undefined, env),
      await appRoleCheck(pool),
      await rlsCheck(pool),
      await authRoleCheck(pool),
      await vaultCheck(pool, env),
      await envCredentialsCheck(env, createDb(pool)),
      await egressWorkspaceCheck(env, createDb(pool)),
    ];
  } finally {
    await pool.end().catch(() => undefined);
  }
}

export async function runDoctor(env: NodeJS.ProcessEnv = process.env): Promise<CheckResult[]> {
  const results: CheckResult[] = [envCheck(env), databasePasswordCheck(env)];
  const url = env.DATABASE_URL;
  if (url === undefined || url === '') {
    // `databaseUrl()` would throw with the right message, but a doctor that
    // exits on its second check is not a doctor. Say it once, keep going.
    results.push(await envCredentialsCheck(env), egressCheck(env));
    const hint =
      'Set DATABASE_URL in your .env (`ocmgr doctor --init` writes one), or export it for this command.';
    const docs_url = 'https://ocmgr.com/docs/self-hosting/setup#postgres';
    for (const name of [
      'postgres',
      'extensions',
      'migrations',
      'app_role',
      'rls',
      'auth_role',
      'vault',
    ]) {
      results.push({
        name,
        status: 'failed',
        ok: false,
        detail: 'not checked: DATABASE_URL is not set',
        hint,
        docs_url,
      });
    }
  } else {
    results.push(...(await databaseChecks(url, env)));
  }
  // The three that reach the network run together: each has its own timeout and
  // none depends on the others.
  results.push(
    ...(await Promise.all([publicUrlCheck(env), githubTokenCheck(env), slackTokenCheck(env)])),
  );
  results.push(await telemetryCheck(env));
  results.push(await judgmentCheck(env));
  results.push(await dataDirCheck(env));
  results.push(await piecesCheck(env));
  /*
   * Outbound events (ADR 0017), and skipped on every install that has not
   * turned the profile on — which is most of them, and is not a fault: with no
   * OUTPOST_URL every event is still recorded and readable.
   */
  results.push(await outpostCheck(env));
  // Billing (ADR 0018): skipped on every self-hosted instance; on the hosted
  // one, whether the Polar token can do more than open a checkout page.
  results.push(await billingPolarCheck(env));
  /*
   * And the copy that survives losing the account (ADR 0014). Skipped on an
   * instance that has never configured one, failed on one that has and cannot
   * take it — because a backup that is not running is silent by construction.
   */
  results.push(await backupTargetCheck(env, url ?? undefined));
  /*
   * And the two questions the target check cannot ask on its own: which role
   * reads past row-level security to take the dump (migration 0042), and
   * whether anything here could prove a restore. Both need the database, so
   * they are skipped rather than guessed when there is no URL.
   */
  if (url !== undefined && url !== '') results.push(await backupRoleCheck(url, env));
  results.push(await restoreReadyCheck(env, url === '' ? undefined : url));
  /*
   * What is in front of the process (ADR 0024), after `public_url` because it
   * asks the same address a second question: not "can the outside reach this"
   * but "what does this instance make of a request from out here". It is the
   * only check whose answer depends on a proxy nobody here can read the
   * configuration of.
   */
  results.push(await trustedProxyCheck(env));
  /*
   * Tracked links (ADR 0046): every pool domain answers as this instance's
   * link host. After `public_url`, whose address the fingerprint is taken
   * from; skipped while OCMGR_LINKS is off.
   */
  results.push(await linkHostCheck(env));
  /*
   * Sign-in last, and all three together: a secret, somewhere for the link to
   * go, and a public URL whose scheme matches the cookie the browser will be
   * asked to keep. Each is skippable on its own — an API-only instance has no
   * sign-in at all — and `cookieSecurityCheck` is the one that fails, because
   * its two wrong answers both look like "sign-in is broken and nothing is
   * logged".
   */
  results.push(authSecretCheck(env), smtpCheck(env), cookieSecurityCheck(env));
  /*
   * And the agent half of it (ADR 0009), after the three it depends on: an
   * authorization server is a public https URL, a metadata document at the root
   * of it, and a key set behind that. Skipped on an instance with no sign-in,
   * where an agent connects with an API key instead.
   */
  results.push(await agentAuthCheck(env));
  /*
   * And the half of it that cannot be seen from outside: `/auth/jwks` publishes
   * the public key from a column stored in the clear, so `agent_auth` above
   * passes on an instance whose *private* key can no longer be decrypted and
   * which therefore cannot mint a token at all. Last, because it is the only
   * check that needs both the secret and the database.
   */
  results.push(await signingKeyCheck(env, url));
  return results;
}

function report(out: Output, results: CheckResult[]): number {
  const failed = results.filter((r) => r.status === 'failed');
  const skipped = results.filter((r) => r.status === 'skipped');
  if (out.json) {
    out.result({
      ok: failed.length === 0,
      checks: results,
      summary: {
        ok: results.filter((r) => r.status === 'ok').length,
        failed: failed.length,
        skipped: skipped.length,
      },
    });
    return failed.length === 0 ? 0 : 1;
  }
  const mark = { ok: 'ok  ', failed: 'FAIL', skipped: 'skip' } as const;
  const width = Math.max(...results.map((r) => r.name.length));
  const lines = results.map((r) => {
    const head = `${mark[r.status]}  ${r.name.padEnd(width)}  ${r.detail}`;
    return r.status === 'failed' && r.hint !== undefined
      ? `${head}\n      → ${r.hint}\n      → ${r.docs_url}`
      : head;
  });
  lines.push(
    '',
    failed.length === 0
      ? `all good (${results.length - skipped.length} checked, ${skipped.length} skipped)`
      : `${failed.length} check(s) failed: ${failed.map((r) => r.name).join(', ')}`,
  );
  out.result(lines.join('\n'));
  return failed.length === 0 ? 0 : 1;
}

/**
 * `doctor --verify-restore <url>`: the restore-test checks, pointed at a
 * database that already exists.
 *
 * Without `--manifest` this can say the shape is right — migrations present,
 * every tenant table forcing RLS, `ocmgr_app` reading one workspace and
 * only one — and cannot say the *contents* are, because only the manifest knows
 * how many rows there were. `verifyRestore` reports that as a failed
 * `row_counts` rather than passing vacuously, which is the right way round: a
 * green report on a database nobody compared against anything is exactly the
 * false confidence this command exists to remove.
 */
async function verifyRestoredDatabase(out: Output, opts: DoctorOptions): Promise<number> {
  const url = opts.verifyRestore as string;
  validateDatabaseUrl(url, '--verify-restore');
  const manifest =
    opts.manifest === undefined
      ? null
      : parseBackupManifest(parseJsonFlag(await readFile(opts.manifest, 'utf8'), '--manifest'));
  const report = await verifyRestore(url, manifest, process.env, opts.outpostRole);
  for (const check of report.checks) {
    out.note(`${check.ok ? 'ok    ' : 'FAILED'} ${check.name}: ${check.detail}`);
    if (!check.ok && check.hint !== undefined) out.note(`       ${check.hint}`);
  }
  out.note(
    report.ok
      ? 'This database is the one the manifest describes. Point DATABASE_URL at it.'
      : 'This database is not one to serve from yet. Read the checks above before pointing anything at it.',
  );
  out.result({ verifyRestore: describeTarget(url), manifest, ...report });
  return report.ok ? 0 : 1;
}

/** `host:port/database` — a report says where without saying who. */
function describeTarget(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port === '' ? '5432' : u.port}${u.pathname}`;
  } catch {
    return 'unknown';
  }
}

export function registerDoctor(program: Command): void {
  program
    .command('doctor')
    .description('Check this installation: env, database, roles, RLS, credentials, disk')
    .option('--init', 'Write the .env the compose stack reads, then print the next steps')
    // Not `--env-file`: node itself claims that flag and consumes it wherever
    // it appears in argv, script arguments included, so `ocmgr doctor
    // --init --env-file x` never reaches commander — node exits 9 with
    // "node: x: not found" before the CLI starts. `--out` is also what
    // `export` and `review export-html` already call the same idea.
    .option('--out <path>', 'Where --init writes the file', '.env')
    // The `events` profile's own secrets (ADR 0017). Off by default because
    // generating five values for containers nobody has started is the same
    // mistake OCMGR_MASTER_KEYS avoids; on request because
    // `deploy/docker-compose.yml` refuses to start the profile without them and
    // tells the operator to run exactly this.
    .option(
      '--with-events',
      'Also generate the secrets the `events` compose profile needs (Outpost, Redis, RabbitMQ)',
    )
    .option(
      '--public-url <url>',
      'With --init: the URL people will type, written as OCMGR_PUBLIC_URL (default http://localhost:3000)',
    )
    /*
     * Verify a database restored by hand before pointing DATABASE_URL at it
     * (ADR 0014). `restore-test` makes and drops its own scratch database; this
     * flag checks an existing one. Both use `restore.ts`'s checks because they
     * need a manifest nothing else in this command has.
     */
    .option(
      '--verify-restore <database-url>',
      'Ask a database somebody has restored the four questions restore-test asks: migrations at the manifest’s head, row counts, RLS forced, and a tenant read as ocmgr_app',
    )
    .option(
      '--manifest <path>',
      'The .manifest.json beside the dump that database came from. Without it --verify-restore can check the shape but not the contents, and says so',
    )
    .option(
      '--outpost-role <name>',
      'Expected local owner of Outpost delivery tables during --verify-restore',
    )
    .action(
      withOutput(async (out, opts: DoctorOptions) => {
        if (opts.verifyRestore !== undefined) {
          process.exitCode = await verifyRestoredDatabase(out, opts);
          return;
        }
        if (opts.init === true) {
          const path = resolve(opts.out);
          if (opts.dryRun === true) {
            out.result({ dryRun: true, path, withEvents: opts.withEvents === true });
            return;
          }
          const result = await initEnvFile(path, {
            withEvents: opts.withEvents === true,
            ...(opts.publicUrl !== undefined ? { publicUrl: opts.publicUrl } : {}),
          });
          for (const note of result.notes) out.note(note);
          out.result(result);
          return;
        }
        // Not `databaseUrl()`: a missing URL is a failed check, not an exit.
        const results = await runDoctor();
        process.exitCode = report(out, results);
      }),
    );
}
