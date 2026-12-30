import { workspaceAccess } from '@ocmgr/auth';
import { OAUTH_APP_CREDENTIAL_NAMES } from '@ocmgr/connector-oauth';
import { GitHubRedeliverInput, githubRedeliverFailed } from '@ocmgr/engine';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { terminalActor } from '../actor.js';
import { connectionSetupText } from '../connection-setup.js';
import { registerAgentReconnect } from './idp.js';
/** `migrate`, `workspace create`, `connection create|update|list|verify|setup`. */

import {
  connectionHealthDescriptor,
  describeConnector,
  listConnectors,
  lookupConnector,
  connectorForConnection as lookupConnectorForConnection,
} from '@ocmgr/connectors';
import { type Connector, DiscoveryOptions } from '@ocmgr/core';
import { applyOutpostPassword, runMigrations, schema, waitForAdvisoryLock } from '@ocmgr/db';
import {
  ConnectionRunsInput,
  ConnectionStatsInput,
  CredentialPatch,
  Credentials,
  connectionForRouting,
  createConnection,
  getConnectionStats,
  listConnectionRuns,
  listConnections,
  missingSetupInputs,
  parseConnectorConfig,
  prepareConnectionCreate,
  prepareConnectionUpdate,
  readCredentials,
  readPieceStore,
  resolveConnectionSetupCredentials,
  runDiscover,
  servedImportPathWarning,
  setupStatus,
  teamSlackUserIds,
  updateConnection,
  verifyConnection,
  verifyConnections,
} from '@ocmgr/engine';
import { type Command, Option } from 'commander';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import {
  CONNECTOR_KINDS,
  configInputs,
  connectorByName,
  connectorForConnection,
  credentialsFor,
  rejectSecretsInConfig,
} from '../connectors.js';
import { databaseUrl, openHandles, parseJsonFlag, requireWorkspace } from '../context.js';
import { type CredentialOptions, credentialInput } from '../credential-input.js';
import { isoDate } from '../date-flag.js';
import { CliError } from '../errors.js';
import { collectOption } from '../option-parsers.js';
import type { Output } from '../output.js';
import { withResources } from '../resources.js';
import { createWorkspace, listWorkspaces } from '../system/workspace.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

/**
 * How many migrations the database already has.
 *
 * A missing `drizzle.__drizzle_migrations` means "none applied yet", which is
 * the ordinary state of a fresh database and must not be an error. Anything
 * else — an unreachable host, a refused password — has to propagate: swallowing
 * it would make `migrate --dry-run` report `migrationsApplied: 0` and exit 0
 * against a database it never reached.
 */
async function migrationCount(pool: { query: (sql: string) => Promise<{ rows: unknown[] }> }) {
  try {
    const res = await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations');
    return (res.rows[0] as { n: number } | undefined)?.n ?? 0;
  } catch (err) {
    // 42P01 undefined_table, 3F000 invalid_schema_name.
    const code = (err as { code?: unknown }).code;
    if (code === '42P01' || code === '3F000') return 0;
    throw err;
  }
}

/**
 * Advisory-lock key for the migration run. Arbitrary, but it must be the same
 * number in every process that migrates this database, so it lives here rather
 * than at a call site.
 */
const MIGRATION_LOCK_KEY = 8_842_001;

/**
 * Apply the migrations while holding `pg_advisory_lock(MIGRATION_LOCK_KEY)`.
 *
 * The container entrypoint migrates before serving, so two replicas coming up
 * together — a `docker compose up -d --scale`, a rolling upgrade — would
 * otherwise run drizzle's migrator concurrently against the same database. The
 * lock is session-scoped, so it is taken on one checked-out client and held for
 * the whole run rather than issued through the pool, where the unlock could
 * land on a different connection.
 *
 * `OUTPOST_POSTGRES_PASSWORD` is applied inside the same lock.
 * Migration 0039 creates `ocmgr_outpost` NOLOGIN with one schema and
 * nothing else; a migration cannot know a password, so the boot that just
 * migrated is the place the operator's generated one is put on the role. Unset
 * — every install that has not started the `events` profile — it is a no-op and
 * the role stays unable to log in at all.
 *
 * The lock is *polled*, not waited on inside `pg_advisory_lock()`: a session
 * blocked in that statement holds a snapshot, and the replica holding the lock
 * may be running an online migration whose `CREATE INDEX CONCURRENTLY` waits
 * for every older snapshot — the waiter's, which is waiting for it. Postgres
 * calls that a deadlock and aborts the index build (`waitForAdvisoryLock`,
 * the same reason `runMigrations` polls its own lock).
 */
async function migrateUnderLock(h: { pool: pg.Pool }): Promise<void> {
  const client = await h.pool.connect();
  try {
    await waitForAdvisoryLock(client, MIGRATION_LOCK_KEY);
    try {
      await runMigrations(h.pool);
      const outpostPassword = process.env.OUTPOST_POSTGRES_PASSWORD;
      if (outpostPassword !== undefined && outpostPassword !== '') {
        await applyOutpostPassword(h.pool, outpostPassword);
      }
    } finally {
      await client.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

/**
 * A credential under a name the source does not have: `--secret botToken=…` for
 * Slack's `token`. It is stored, because an instance may hold names its setup
 * form does not list, so the caller is told rather than refused.
 */
function warnUnknownCredentials(
  out: Output,
  connector: Connector | undefined,
  credentials: Record<string, string | null>,
): void {
  // A compatibility source has no connector of its own to say what it takes.
  if (connector === undefined) return;
  const { auth, inputs } = connector.setup;
  const named = inputs.filter((input) => input.kind === 'secret').map((input) => input.name);
  const oauth =
    auth?.kind === 'oauth2'
      ? [
          ...OAUTH_APP_CREDENTIAL_NAMES,
          'accessToken',
          'refreshToken',
          'access_token',
          'refresh_token',
          ...(auth.tokenInputs ?? []),
        ]
      : [];
  const known = [...new Set([...named, ...oauth])];
  const unknown = Object.entries(credentials)
    .filter(([name, value]) => value !== null && !known.includes(name))
    .map(([name]) => name);
  if (known.length === 0 || unknown.length === 0) return;
  out.note(
    `warning: ${connector.name} has no credential named ${unknown.join(', ')}, so it may never be read. It takes: ${known.join(', ')}.`,
  );
}

export function registerAdmin(program: Command): void {
  program
    .command('setup')
    .description('Workspace setup readiness')
    .command('status')
    .description('Connections, verification, imports and remaining setup steps')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          out.guidance(
            await h.db.tenant(ws, (tx) =>
              setupStatus(tx, {
                connectorFor: lookupConnectorForConnection,
                credentialsFor: (connector, stored) =>
                  credentialsFor(connector, process.env, stored),
                publicUrl: process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
              }),
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );

  program
    .command('migrate')
    .description('Apply database migrations to DATABASE_URL (idempotent)')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const h = openHandles();
        try {
          const before = await migrationCount(h.pool);
          if (opts.dryRun === true) {
            out.result({ dryRun: true, migrationsApplied: before });
            return;
          }
          await migrateUnderLock(h);
          const after = await migrationCount(h.pool);
          out.result({ migrationsApplied: after, newlyApplied: after - before });
        } finally {
          await h.close();
        }
      }),
    );

  const workspace = program.command('workspace').description('Workspaces');
  workspace
    .command('list')
    .description(
      'List every workspace on this instance (operator-only; no workspace selection needed)',
    )
    .action(
      withOutput(async (out) => {
        const h = openHandles();
        try {
          out.result({ workspaces: await listWorkspaces(h.pool) });
        } finally {
          await h.close();
        }
      }),
    );
  workspace
    .command('mine')
    .description(
      'This workspace and its MCP address. A terminal has no signed-in person, so other workspaces are not listed',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const workspaceId = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          const ctx = directContext({
            db: h.db,
            workspaceId,
            publicUrl: process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
          });
          out.result(await TOOL_DEFINITIONS.list_my_workspaces.handler(ctx, {}));
        } finally {
          await h.close();
        }
      }),
    );
  workspace
    .command('create')
    .description('Create a workspace; prints its id')
    .requiredOption('--name <name>', 'Display name')
    .option('--slug <slug>', 'URL slug (default: derived from the name)')
    .option('--from <workspace>', 'Parent workspace id or slug; usage is reported for the family')
    .option('--owner-email <email>', 'Existing user to add as owner; must own --from when supplied')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { name: string; slug?: string; from?: string; ownerEmail?: string },
        ) => {
          const h = openHandles();
          try {
            const ws = await createWorkspace(h.pool, {
              name: opts.name,
              ...(opts.from === undefined ? {} : { from: opts.from }),
              ...(opts.ownerEmail === undefined ? {} : { ownerEmail: opts.ownerEmail }),
              ...(opts.dryRun === undefined ? {} : { dryRun: opts.dryRun }),
              ...(opts.slug !== undefined ? { slug: opts.slug } : {}),
            });
            if (!opts.dryRun)
              out.note(`workspace ${ws.id} created; export OCMGR_WORKSPACE=${ws.id}`);
            const hint =
              opts.ownerEmail === undefined
                ? 'No owner member was added. Use --owner-email <email> to assign an existing user as owner.'
                : undefined;
            if (hint) out.note(hint);
            out.result({
              ...ws,
              ...(opts.dryRun ? { dryRun: true } : {}),
              ...(hint ? { hint } : {}),
            });
          } finally {
            await h.close();
          }
        },
      ),
    );

  /**
   * `ocmgr admin …` — the operator's half, run where the instance is
   * deployed rather than through the API.
   */
  const admin = program.command('admin').description('Operator commands, run at the instance');
  const adminUser = admin.command('user').description('The people who can sign in');
  adminUser
    .command('create')
    .description('Add an email address to a workspace and print a sign-in link')
    .option('--role <role>', 'owner, member or viewer', 'owner')
    .requiredOption('--email <email>', 'The address that will join the workspace')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { email: string; role: 'owner' | 'member' | 'viewer' },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const { AdminEmail, AdminRole, authEnv, createAdminUser, openAuth } = await import(
            '../system/auth.js'
          );
          const email = AdminEmail.parse(opts.email);
          const role = AdminRole.parse(opts.role);
          const env = authEnv();
          if (opts.dryRun === true) {
            out.result({ dryRun: true, email, workspaceId: ws, role });
            return;
          }
          await withResources(async (defer) => {
            const h = openHandles();
            defer(() => h.close());
            const auth = openAuth(env, databaseUrl());
            defer(() => auth.close());
            const result = await createAdminUser(h.pool, auth, {
              email,
              role,
              workspaceId: ws,
            });
            /*
             * The link is a credential: whoever holds it is signed in as that
             * address. It is on stdout with the rest of the result rather than
             * shouted on stderr, so `--json | jq -r .signInUrl` works — which is
             * what an agent finishing an install will do — and the warning is a
             * note beside it rather than a reason to hide it.
             */
            out.note(
              result.emailed
                ? `Sent a sign-in link to ${result.email}. It is also below; it expires shortly.`
                : `No SMTP_URL is set, so nothing was emailed. The link below is the only copy — it is a credential, so send it over something private.`,
            );
            if (!result.created && !result.joined) {
              out.note(
                `${result.email} was already ${result.role === 'owner' ? 'an' : 'a'} ${result.role} of ${result.workspaceName}.`,
              );
            }
            out.result(result);
          });
        },
      ),
    );

  for (const action of ['invite', 'cancel-invite', 'remove', 'role', 'reset-two-factor'] as const) {
    const descriptions = {
      'reset-two-factor':
        'Reset an authenticator, passkeys, backup codes and trusted devices; end all sessions',
      invite:
        'Invite an address as member, owner or viewer; prints the link if email is unavailable',
      'cancel-invite': 'Cancel a pending invitation from admin user list',
      remove: 'Remove workspace access; refuses the last owner',
      role: 'Change a workspace user’s role; refuses to demote the last owner',
    };
    const command = adminUser
      .command(action === 'cancel-invite' ? 'cancel-invite <invitationId>' : action)
      .description(descriptions[action]);
    if (action !== 'cancel-invite')
      command.requiredOption('--email <email>', 'Workspace user’s email address');
    if (action === 'invite') command.option('--role <role>', 'member, owner or viewer', 'member');
    if (action === 'role') command.requiredOption('--role <role>', 'member, owner or viewer');
    command.action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { email: string; role: 'owner' | 'member' | 'viewer' },
          invitationId?: string,
        ) => {
          const { authEnv, openAuth, changeWorkspaceUser } = await import('../system/auth.js');
          const ws = requireWorkspace(opts.workspace);
          // Validate mail configuration before creating an invitation that needs a link.
          const env = action === 'invite' ? authEnv() : undefined;
          await withResources(async (defer) => {
            const h = openHandles();
            defer(() => h.close());
            const auth = env && !opts.dryRun ? openAuth(env, databaseUrl()) : undefined;
            if (auth) defer(() => auth.close());
            const result = await changeWorkspaceUser(
              h.pool,
              ws,
              action === 'cancel-invite'
                ? { action, invitationId: invitationId ?? '' }
                : action === 'remove' || action === 'reset-two-factor'
                  ? { action, email: opts.email }
                  : { action, email: opts.email, role: opts.role },
              opts.dryRun === true,
            );
            if (result.action === 'invite' && auth) {
              const inviteUrl = `${auth.auth.publicUrl}/invitations/${result.invitationId}`;
              const { emailed } = await auth.auth.mailer.sendInvitation({
                email: result.email,
                url: inviteUrl,
                workspaceName: result.workspaceName,
                invitedBy: 'The instance operator',
              });
              out.note(
                emailed
                  ? `Sent an invitation to ${result.email}.`
                  : 'No email was sent. Share the invitation link privately with the recipient.',
              );
              out.result({ ...result, emailed, ...(!emailed ? { inviteUrl } : {}) });
            } else out.result(result);
          });
        },
      ),
    );
  }

  adminUser
    .command('list')
    .description('List workspace users, roles and pending invitations')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const { authEnv, openAuth } = await import('../system/auth.js');
        const h = openAuth(authEnv(), databaseUrl(), opts.dryRun);
        try {
          out.result(
            await workspaceAccess(h.auth, {
              workspaceId: requireWorkspace(opts.workspace),
              admin: true,
            }).users(),
          );
        } finally {
          await h.close();
        }
      }),
    );
  const agents = admin.command('agent').description('Connected OAuth agents');
  registerAgentReconnect(agents);
  agents
    .command('list')
    .description('List clients, owners, scopes and subscription counts')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const { authEnv, openAuth } = await import('../system/auth.js');
        const auth = openAuth(authEnv(), databaseUrl(), opts.dryRun);
        const h = openHandles();
        try {
          const workspaceId = requireWorkspace(opts.workspace);
          const ctx = directContext({
            db: h.db,
            workspaceId,
            adminEnabled: true,
            workspaceAccess: workspaceAccess(auth.auth, { workspaceId, admin: true }),
          });
          out.result(await TOOL_DEFINITIONS.list_agent_connections.handler(ctx, {}));
        } finally {
          await h.close();
          await auth.close();
        }
      }),
    );
  agents
    .command('disconnect')
    .description('Revoke a client grant in this workspace')
    .requiredOption('--client-id <id>', 'Client ID from admin agent list')
    .requiredOption('--user-id <id>', 'User ID from admin agent list')
    .addOption(
      new Option('--grant-id <id>', 'Revoke the exact endpoints of this listed grant').conflicts([
        'workspaceEndpoint',
        'gateway',
      ]),
    )
    .option('--workspace-endpoint', 'Revoke only the grant for the workspace MCP endpoint')
    .option('--gateway <slug...>', 'Revoke only the grants for these gateways')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            clientId: string;
            userId: string;
            grantId?: string;
            workspaceEndpoint?: boolean;
            gateway?: string[];
          },
        ) => {
          const only =
            opts.grantId !== undefined
              ? { grantId: opts.grantId }
              : opts.workspaceEndpoint || opts.gateway
                ? { workspace: opts.workspaceEndpoint === true, gateways: opts.gateway ?? [] }
                : undefined;
          const { authEnv, openAuth } = await import('../system/auth.js');
          const h = openAuth(authEnv(), databaseUrl(), opts.dryRun);
          const handles = openHandles();
          try {
            const access = workspaceAccess(
              h.auth,
              {
                workspaceId: requireWorkspace(opts.workspace),
                admin: true,
                operator: true,
              },
              handles.db,
            );
            const connections = (await access.agents()).filter(
              (c) =>
                c.clientId === opts.clientId &&
                c.userId === opts.userId &&
                (only === undefined ||
                  (only.grantId !== undefined
                    ? c.grantId === only.grantId
                    : (only.workspace && c.workspace) ||
                      c.gateways.some((slug) => only.gateways?.includes(slug)))),
            );
            if (connections.length === 0)
              throw new CliError(
                'NOT_FOUND',
                'No agent connection in this workspace matches that client and user.',
                'Run `ocmgr admin agent list --json`.',
              );
            if (opts.dryRun) out.result({ dryRun: true, connections });
            else {
              const result = await access.disconnect(opts.clientId, opts.userId, only);
              if (result.revoked === 0)
                throw new CliError(
                  'NOT_FOUND',
                  'No such agent connection in this workspace.',
                  'Use ocmgr admin agent list for --client-id and --user-id.',
                );
              out.result(result);
            }
          } finally {
            await handles.close();
            await h.close();
          }
        },
      ),
    );

  const connection = program.command('connection').description('Connections to sources');

  connection
    .command('kinds')
    .description('List installable connector kinds and their categories')
    .action(
      withOutput(async (out) => {
        out.result(listConnectors());
      }),
    );

  connection
    .command('setup <kind>')
    .description('Print a connector setup descriptor: inputs, human steps, verification')
    .action(
      withOutput(async (out, _opts: GlobalOptions, kind: string) => {
        connectorByName(kind);
        const setup = describeConnector(
          kind,
          process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
        );
        out.result(!out.json && setup?.ownApp ? connectionSetupText(setup) : setup);
      }),
    );

  connection
    .command('create')
    .description('Create a connection in the workspace')
    .requiredOption(
      '--kind <kind>',
      `One of: ${CONNECTOR_KINDS.filter((kind) => !kind.startsWith('fixture-')).join(', ')}`,
    )
    .option('--config <json>', 'Connection config as JSON', '{}')
    .option('--mapping <mapping>', 'CSV catalogue name, or auto to accept and persist the proposal')
    .option(
      '--secret-file <path>',
      'Read credential JSON from a file, or - for redirected stdin (avoids argv)',
    )
    .option(
      '--credentials <json>',
      'Credential JSON (visible in argv/history; prefer --secret-file)',
    )
    .option(
      '--secret <name=value>',
      'Store one encrypted secret (repeatable)',
      collectOption,
      [] as string[],
    )
    .option('--name <name>', 'Display name (default: kind)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions &
            CredentialOptions & {
              kind: string;
              config: string;
              mapping?: string;
              name?: string;
            },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const connector = connectorByName(opts.kind);
          const raw = parseJsonFlag(opts.config, '--config');
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            throw new CliError('USAGE', '--config must be a JSON object', undefined, {
              inputs: configInputs(connector),
            });
          }
          if (opts.mapping !== undefined) {
            if (opts.kind !== 'csv')
              throw new CliError('USAGE', '--mapping applies only to CSV connections');
            (raw as Record<string, unknown>).mapping = opts.mapping;
          }
          rejectSecretsInConfig(connector, raw as Record<string, unknown>);
          // Setup may resolve missing provider IDs before the shared validation.
          const config = raw as Record<string, unknown>;
          // `create_connection` refuses an empty name (`min(1)`); `??` would keep
          // "" and store a connection called nothing.
          if (opts.name === '') throw new CliError('USAGE', '--name cannot be empty');
          const name = opts.name ?? opts.kind;
          const credentials = credentialInput(opts, Credentials);
          const prepared = await prepareConnectionCreate(
            {
              kind: opts.kind,
              name,
              config,
              ...(Object.keys(credentials).length ? { credentials } : {}),
              actor: terminalActor(),
            },
            connector,
          );
          const verification =
            opts.dryRun === true && connector.name === 'csv'
              ? await connector.verify({
                  config: parseConnectorConfig(connector, prepared.preparation),
                  connectionId: 'dry-run',
                  ingestRunId: 'dry-run',
                  credentials: {},
                  now: () => new Date().toISOString(),
                })
              : undefined;
          const h = openHandles();
          try {
            const result = await h.db
              .tenant(ws, async (tx) => {
                const created = await createConnection(tx, prepared, connector);
                const receipt = {
                  ...created,
                  missingCredentials: missingSetupInputs(
                    { kind: connector.source, name, config: created.config, status: 'active' },
                    connector,
                    credentialsFor(connector, process.env, await readCredentials(tx, created.id)),
                  ),
                };
                if (opts.dryRun === true) {
                  throw new DryRunRollback({
                    ...receipt,
                    ...(verification ? { verification } : {}),
                  });
                }
                return receipt;
              })
              .catch((err: unknown) => {
                if (!isDryRunRollback(err)) throw err;
                return { ...(err.result as object), dryRun: true };
              });
            warnUnknownCredentials(out, connector, credentials);
            out.result(result);
          } finally {
            await h.close();
          }
        },
      ),
    );

  connection
    .command('update <connectionId>')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .option('--status <status>', 'active to resume, paused to pause ingestion')
    .description("Merge a connection's config and credentials; JSON null removes a named input")
    .option('--config <json>', 'Config keys to set as JSON; a null value removes a key', '{}')
    .option(
      '--secret-file <path>',
      'Read credential JSON from a file, or - for redirected stdin (avoids argv)',
    )
    .option(
      '--credentials <json>',
      'Credential JSON (visible in argv/history; prefer --secret-file)',
    )
    .option(
      '--secret <name=value>',
      'Set one encrypted credential (repeatable)',
      collectOption,
      [] as string[],
    )
    .option('--replace', 'Store this config whole instead of merging it into the stored one')
    .option(
      '--expected-config <json>',
      'Apply only if the complete config still matches the last connection show result',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions &
            CredentialOptions & {
              config: string;
              replace?: boolean;
              expectedConfig?: string;
              status?: string;
            },
          connectionId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const raw = parseJsonFlag(opts.config, '--config');
          if (opts.status !== undefined && !['active', 'paused'].includes(opts.status))
            throw new CliError('USAGE', '--status must be active or paused');
          const credentialPatch = credentialInput(opts, CredentialPatch);
          const expectedConfig =
            opts.expectedConfig === undefined
              ? undefined
              : parseJsonFlag(opts.expectedConfig, '--expected-config');
          if (
            expectedConfig !== undefined &&
            (typeof expectedConfig !== 'object' ||
              expectedConfig === null ||
              Array.isArray(expectedConfig))
          )
            throw new CliError('USAGE', '--expected-config must be a JSON object');
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            throw new CliError('USAGE', '--config must be a JSON object');
          }
          const h = openHandles();
          try {
            const prepared = await prepareConnectionUpdate((fn) => h.db.tenant(ws, fn), {
              connectionId,
              expected: opts.expectedFields,
              ...(opts.status === undefined ? {} : { status: opts.status as 'active' | 'paused' }),
              config: raw as Record<string, unknown>,
              ...(expectedConfig === undefined
                ? {}
                : { expectedConfig: expectedConfig as Record<string, unknown> }),
              ...(Object.keys(credentialPatch).length ? { credentials: credentialPatch } : {}),
              ...(opts.replace === true ? { replace: true } : {}),
              // The engine validates with the connector's own schema; the
              // registry is what says which connector that is.
              connectorFor: lookupConnectorForConnection,
              actor: terminalActor(),
            });
            const result = await h.db
              .tenant(ws, async (tx) => {
                const updated = await updateConnection(tx, prepared);
                if (opts.dryRun === true) throw new DryRunRollback(updated);
                return updated;
              })
              .catch((err: unknown) => {
                if (!isDryRunRollback<Awaited<ReturnType<typeof updateConnection>>>(err)) throw err;
                return { ...err.result, dryRun: true };
              });
            if (
              opts.status === undefined &&
              result.changed.length === 0 &&
              result.credentials === undefined
            ) {
              out.note(`connection ${connectionId} already had that config; nothing changed`);
            }
            warnUnknownCredentials(out, lookupConnector(result.connector), credentialPatch);
            out.result({ ...result, workspaceId: ws });
          } finally {
            await h.close();
          }
        },
      ),
    );

  connection
    .command('list')
    .description('List the workspace connections')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          out.result({
            workspaceId: ws,
            connections: await h.db.tenant(ws, (tx) =>
              listConnections(tx, connectionHealthDescriptor, {
                setup: {
                  connectorFor: lookupConnectorForConnection,
                  credentialsFor: (connector, stored) =>
                    credentialsFor(connector, process.env, stored),
                },
              }),
            ),
          });
        } finally {
          await h.close();
        }
      }),
    );

  connection
    .command('stats <connectionId>')
    .description('Read community counts and cross-source linked share for a connection')
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        const input = ConnectionStatsInput.parse({ id });
        const h = openHandles();
        try {
          out.result(
            await h.db.tenant(requireWorkspace(opts.workspace), (tx) =>
              getConnectionStats(tx, input, connectionHealthDescriptor),
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );

  connection
    .command('runs <connectionId>')
    .description('List folded connection runs, newest first')
    .option('--limit <n>', 'Maximum runs (1–100)', '25')
    .option('--cursor <cursor>', 'Continue from nextCursor')
    .action(
      withOutput(
        async (out, opts: GlobalOptions & { limit: string; cursor?: string }, id: string) => {
          const input = ConnectionRunsInput.parse({
            id,
            limit: Number(opts.limit),
            cursor: opts.cursor,
          });
          const h = openHandles();
          try {
            out.result(
              await h.db.tenant(requireWorkspace(opts.workspace), (tx) =>
                listConnectionRuns(tx, input),
              ),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );

  connection
    .command('verify-all')
    .description('Verify every configured source in sequence')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const h = openHandles();
        try {
          out.result(
            await verifyConnections(
              (fn) => h.db.tenant(requireWorkspace(opts.workspace), fn),
              {
                connectorFor: lookupConnectorForConnection,
                credentialsFor: (connector, stored) =>
                  credentialsFor(connector, process.env, stored),
                publicUrl: process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
              },
              { dryRun: opts.dryRun === true },
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );

  connection
    .command('github-redeliver <connectionId>')
    .description('Request failed GitHub App hook deliveries from the last 24 hours')
    .requiredOption('--since <iso>', 'Start of the lookback, within the last 24 hours')
    .option('--limit <n>', 'Maximum requests, 1–50', '25')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { since: string; limit: string },
          connectionId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const input = GitHubRedeliverInput.parse({
            id: connectionId,
            since: isoDate(opts.since, '--since'),
            limit: Number(opts.limit),
            dryRun: opts.dryRun === true,
          });
          const h = openHandles();
          try {
            out.result(
              await githubRedeliverFailed((fn) => h.db.tenant(ws, fn), input, terminalActor()),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );

  connection
    .command('verify <connectionId>')
    .description("Run the connector's verification (credentials, reachability)")
    .action(
      withOutput(async (out, opts: GlobalOptions, connectionId: string) => {
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          const [row] = await h.db.tenant(ws, (tx) =>
            tx.select().from(schema.connections).where(eq(schema.connections.id, connectionId)),
          );
          if (!row) throw new CliError('NOT_FOUND', 'Connection not found in this workspace.');
          const connector = connectorForConnection(row);
          const result = await verifyConnection(
            (fn) => h.db.tenant(ws, fn),
            connectionId,
            {
              connectorFor: lookupConnectorForConnection,
              credentialsFor: (connector, stored) => credentialsFor(connector, process.env, stored),
              publicUrl: process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
            },
            { dryRun: opts.dryRun === true },
          );
          // A terminal reads any path; the worker and served calls do not.
          const warning = result.ok
            ? await servedImportPathWarning(connector.name, row.config, ws, connectionId)
            : undefined;
          if (warning !== undefined) out.note(`warning: ${warning}`);
          out.guidance({
            connectionId,
            connector: connector.name,
            ...result,
            ...(warning === undefined ? {} : { warnings: [warning] }),
          });
          if (!result.ok) {
            throw new CliError('CONNECTOR', result.message, 'See `connection setup <kind>`.');
          }
        } finally {
          await h.close();
        }
      }),
    );

  connection
    .command('discover <connectionId>')
    .option('--resource-id <id>', 'Inspect a child resource, such as a Typeform form or Luma event')
    .option(
      '--page-size <number>',
      'Luma event roster rows per page (1–100; keep the same size with a cursor)',
    )
    .option('--page <number>', 'Discovery page (starts at 1)')
    .option('--cursor <cursor>', 'Opaque next cursor returned by discovery')
    .description(
      'What the source exposes: Slack channels, GitHub repositories, Discourse categories, Typeform forms and email questions, Luma current guest statuses',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            resourceId?: string;
            pageSize?: string;
            page?: string;
            cursor?: string;
          },
          connectionId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const h = openHandles();
          try {
            // The row in a transaction, then the network call outside it. A
            // transaction held across a vendor call sits on a pooled connection
            // under a 30-second statement timeout for as long as it takes.
            const row = await h.db.tenant(ws, (tx) => connectionForRouting(tx, connectionId));
            if (row === undefined) {
              throw new CliError(
                'NOT_FOUND',
                `connection ${connectionId} not found in this workspace`,
                'List connections with `ocmgr connection list`; check --workspace.',
              );
            }
            const connector = connectorForConnection(row);
            const stored = await resolveConnectionSetupCredentials(
              (fn) => h.db.tenant(ws, fn),
              row,
              lookupConnectorForConnection,
              { dryRun: opts.dryRun === true },
            );
            if (stored.credentials === null)
              throw new CliError(
                'CONNECTOR',
                stored.message ?? 'Reconnect from Settings → Sources.',
              );
            const pieceStore = connector.durableState
              ? (await h.db.tenant(ws, (tx) => readPieceStore(tx, row.id))).store
              : undefined;
            out.result(
              await runDiscover(
                row,
                connector,
                credentialsFor(connector, process.env, stored.credentials, (message) =>
                  out.note(message),
                ),
                {
                  // Only people a rule may direct-message are destinations, so
                  // only they are listed as targets. See `https://ocmgr.com/docs/routing/rules`.
                  discovery: DiscoveryOptions.parse({
                    resourceId: opts.resourceId,
                    ...(opts.pageSize !== undefined ? { pageSize: Number(opts.pageSize) } : {}),
                    cursor: opts.cursor,
                    ...(opts.page ? { page: Number(opts.page) } : {}),
                  }),
                  canDirectMessage: (userIds) =>
                    h.db.tenant(ws, (tx) => teamSlackUserIds(tx, row.id, userIds)),
                  ...(pieceStore !== undefined ? { pieceStore } : {}),
                },
              ),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );
}
