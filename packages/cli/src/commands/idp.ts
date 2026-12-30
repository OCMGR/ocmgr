import { enterpriseClientAccess, trustedIssuerAccess } from '@ocmgr/auth';
import { directContext, TOOL_DEFINITIONS, type ToolContext } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { databaseUrl, openHandles, requireWorkspace, WORKSPACE_ENV } from '../context.js';
import { CliError } from '../errors.js';
import { authEnv, openAuth } from '../system/auth.js';
import { type GlobalOptions, withOutput } from './shared.js';

export function registerIdp(program: Command): void {
  const idp = program.command('idp').description('Enterprise identity providers');
  registerClients(idp);
  const trust = idp.command('trust').description('Manage trusted assertion issuers');
  const definitions = {
    list: TOOL_DEFINITIONS.list_trusted_issuers,
    add: TOOL_DEFINITIONS.add_trusted_issuer,
    update: TOOL_DEFINITIONS.update_trusted_issuer,
    enable: TOOL_DEFINITIONS.update_trusted_issuer,
    disable: TOOL_DEFINITIONS.update_trusted_issuer,
    remove: TOOL_DEFINITIONS.remove_trusted_issuer,
  };
  for (const [name, tool] of Object.entries(definitions)) {
    const command = trust.command(name).description(tool.title);
    if (name === 'update')
      command.option('--expected <json>', 'Require these fields to still match before saving');
    if (!['list', 'add'].includes(name)) command.argument('<id>', 'Trust row ID');
    if (name === 'add' || name === 'update')
      command
        .option('--audiences <audiences>', 'Comma-separated accepted audiences')
        .option('--grants <grants>', 'Comma-separated jwt_bearer,token_exchange');
    if (name === 'add')
      command
        .option('--issuer <url>', 'HTTPS issuer URL')
        .option('--from-sso', 'Copy this workspace’s OIDC SSO provider')
        .option('--enable', 'Enable this trust immediately');
    command.action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            issuer?: string;
            fromSso?: boolean;
            enable?: boolean;
            audiences?: string;
            grants?: string;
          },
          id?: string,
        ) => {
          if (opts.fromSso && opts.issuer)
            throw new CliError('USAGE', 'Choose --issuer or --from-sso.');
          const policy = {
            acceptedAudiences: opts.audiences?.split(','),
            allowedGrants: opts.grants?.split(','),
          };
          const input = tool.input.parse(
            name === 'list'
              ? {}
              : name === 'add'
                ? {
                    ...policy,
                    ...(opts.fromSso ? {} : { issuer: opts.issuer }),
                    fromSso: opts.fromSso,
                    enabled: opts.enable === true,
                  }
                : name === 'update'
                  ? { id, ...policy, expected: opts.expectedFields, dry_run: opts.dryRun }
                  : name === 'remove'
                    ? { id }
                    : { id, enabled: name === 'enable' },
          );
          // Match SSO's terminal preview: validate input without opening pools or doing discovery.
          if (opts.dryRun && tool.write && !opts.expectedFields) {
            out.result({ dryRun: true, tool: tool.name });
            return;
          }
          const workspaceId = requireWorkspace(opts.workspace);
          const auth = openAuth(authEnv(), databaseUrl(), opts.dryRun);
          const h = openHandles();
          try {
            const ctx = directContext({
              db: h.db,
              workspaceId,
              adminEnabled: true,
              writeEnabled: true,
              actor: terminalActor(),
              surface: 'cli',
              trustedIssuerAccess: (dryRun) =>
                trustedIssuerAccess(auth.auth, h.db, { workspaceId, operator: true, dryRun }),
            });
            out.result(
              await (tool.handler as (ctx: ToolContext, input: unknown) => Promise<unknown>)(
                ctx,
                input,
              ),
            );
          } finally {
            await h.close();
            await auth.close();
          }
        },
      ),
    );
  }
}

function registerClients(idp: Command): void {
  const client = idp.command('client').description('Manage workspace gateway clients');
  const definitions = {
    list: TOOL_DEFINITIONS.list_enterprise_clients,
    add: TOOL_DEFINITIONS.add_enterprise_client,
    update: TOOL_DEFINITIONS.update_enterprise_client,
    enable: TOOL_DEFINITIONS.update_enterprise_client,
    disable: TOOL_DEFINITIONS.update_enterprise_client,
    'rotate-secret': TOOL_DEFINITIONS.rotate_enterprise_client_secret,
    remove: TOOL_DEFINITIONS.remove_enterprise_client,
  };
  for (const [name, tool] of Object.entries(definitions)) {
    const command = client.command(name).description(tool.title);
    if (name === 'update')
      command.option('--expected <json>', 'Require these fields to still match before saving');
    if (!['list', 'add'].includes(name)) command.argument('<id>', 'Registration ID');
    if (name === 'list') command.option('--id <id>', 'Read one registration');
    if (name === 'add' || name === 'update')
      command
        .option('--name <name>', 'Client display name')
        .option('--grants <grants>', 'Comma-separated jwt_bearer,token_exchange')
        .option('--jwks-uri <url>', 'Public HTTPS JWKS URL for private_key_jwt');
    if (name === 'add')
      command
        .requiredOption(
          '--auth-method <method>',
          'client_secret_basic, client_secret_post or private_key_jwt',
        )
        .option('--enable', 'Enable this registration immediately');
    command.action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            id?: string;
            name?: string;
            grants?: string;
            jwksUri?: string;
            authMethod?: string;
            enable?: boolean;
          },
          id?: string,
        ) => {
          const config = {
            name: opts.name,
            allowedGrants: opts.grants?.split(','),
            jwksUri: opts.jwksUri,
          };
          const input = tool.input.parse(
            name === 'list'
              ? { id: opts.id }
              : name === 'add'
                ? { ...config, authMethod: opts.authMethod, enabled: opts.enable === true }
                : name === 'update'
                  ? { id, ...config, expected: opts.expectedFields, dry_run: opts.dryRun }
                  : name === 'enable' || name === 'disable'
                    ? { id, enabled: name === 'enable' }
                    : { id },
          );
          // Like idp trust, terminal previews validate without opening pools or fetching keys.
          if (opts.dryRun && tool.write && !opts.expectedFields) {
            out.result({ dryRun: true, tool: tool.name });
            return;
          }
          const workspaceId = requireWorkspace(opts.workspace);
          const auth = openAuth(authEnv(), databaseUrl(), opts.dryRun);
          const h = openHandles();
          try {
            const ctx = directContext({
              db: h.db,
              workspaceId,
              adminEnabled: true,
              writeEnabled: true,
              actor: terminalActor(),
              surface: 'cli',
              enterpriseClientAccess: (dryRun) =>
                enterpriseClientAccess(auth.auth, h.db, {
                  workspaceId,
                  operator: true,
                  dryRun,
                  hosted: false,
                }),
            });
            const result = await (
              tool.handler as (
                ctx: ToolContext,
                input: unknown,
              ) => Promise<{ clientSecret?: string }>
            )(ctx, input);
            if (!out.json && result.clientSecret)
              out.note('Save this client secret securely now. It is shown only once.');
            out.result(result);
          } finally {
            await h.close();
            await auth.close();
          }
        },
      ),
    );
  }
}

/** A terminal label cannot prove the person who owns a disconnected grant. */
export function registerAgentReconnect(agents: Command): void {
  agents
    .command('reconnect')
    .description('Reconnect your enterprise agent using your signed-in session')
    .requiredOption('--client-id <id>', 'OAuth client ID')
    .requiredOption('--grant-id <id>', 'Enterprise grant ID')
    .requiredOption('--url <origin>', 'Datum HTTPS origin (HTTP allowed on loopback)')
    .requiredOption('--session-cookie-stdin', 'Read your session Cookie header from stdin')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            clientId: string;
            grantId: string;
            url: string;
            sessionCookieStdin: boolean;
          },
        ) => {
          const input = TOOL_DEFINITIONS.reconnect_agent.input.parse({
            client_id: opts.clientId,
            grant_id: opts.grantId,
            dry_run: opts.dryRun,
          });
          const url = new URL(opts.url);
          if (
            (url.protocol !== 'https:' &&
              !(
                url.protocol === 'http:' &&
                ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
              )) ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            url.pathname !== '/'
          )
            throw new CliError('USAGE', '--url must be a Datum HTTPS origin (or loopback HTTP).');
          const selected = opts.workspace ?? process.env[WORKSPACE_ENV];
          const workspace = selected === undefined ? undefined : requireWorkspace(selected);
          let text = '';
          for await (const chunk of process.stdin) text += chunk.toString();
          const cookie = text.trim();
          if (!cookie || /[\r\n]/.test(cookie))
            throw new CliError('USAGE', 'A single session Cookie header is required on stdin.');
          const response = await fetch(new URL('/v1/agent-connections/reconnect', url), {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(30_000),
            headers: {
              'Content-Type': 'application/json',
              Cookie: cookie,
              Origin: url.origin,
              ...(workspace === undefined ? {} : { 'x-ocmgr-workspace': workspace }),
            },
            body: JSON.stringify(input),
          });
          if (!response.ok)
            throw new CliError(
              response.status === 401 || response.status === 403
                ? 'FORBIDDEN'
                : response.status === 404
                  ? 'NOT_FOUND'
                  : response.status === 409
                    ? 'CONFLICT'
                    : response.status === 400
                      ? 'USAGE'
                      : 'CONFIG',
              `Reconnect refused (HTTP ${response.status}).`,
            );
          out.result(await response.json());
        },
      ),
    );
}

export function registerAgents(program: Command): void {
  registerAgentReconnect(program.command('agents').description('Manage your agent connections'));
}
