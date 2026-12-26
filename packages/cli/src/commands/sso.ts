import { readFile } from 'node:fs/promises';
import { scimAccess, ssoAccess } from '@ocmgr/auth';
import { directContext, TOOL_DEFINITIONS, type ToolContext } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { databaseUrl, openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { authEnv, openAuth } from '../system/auth.js';
import { type GlobalOptions, withOutput } from './shared.js';

const definitions = {
  'scim status': TOOL_DEFINITIONS.get_scim_connection,
  'scim create': TOOL_DEFINITIONS.create_scim_connection,
  'scim rotate': TOOL_DEFINITIONS.rotate_scim_token,
  'scim revoke': TOOL_DEFINITIONS.revoke_scim_token,
  'scim remove': TOOL_DEFINITIONS.remove_scim_connection,
  'domain list': TOOL_DEFINITIONS.list_sso_domains,
  'domain add': TOOL_DEFINITIONS.add_sso_domain,
  'domain verify': TOOL_DEFINITIONS.verify_sso_domain,
  'domain remove': TOOL_DEFINITIONS.remove_sso_domain,
  'provider show': TOOL_DEFINITIONS.get_sso_provider,
  'provider set': TOOL_DEFINITIONS.set_sso_provider,
  'provider remove': TOOL_DEFINITIONS.remove_sso_provider,
  'provider test': TOOL_DEFINITIONS.test_sso_provider,
};
export function registerSso(program: Command): void {
  const root = program.command('sso').description('Manage workspace SSO sign-in');
  const scim = root.command('scim').description('Manage automatic provisioning');
  const domain = root.command('domain').description('Verify corporate domains using DNS TXT');
  const provider = root
    .command('provider')
    .description('Configure one OIDC or SAML provider for this workspace');
  for (const [path, tool] of Object.entries(definitions)) {
    const [group, name] = path.split(' ');
    const command = (group === 'domain' ? domain : group === 'scim' ? scim : provider)
      .command(name as string)
      .description(tool.title);
    if (path === 'scim create') command.option('--days <days>', 'Token lifetime, 30 to 730 days');
    if (path === 'scim revoke') command.argument('<credentialId>');
    if (group === 'domain' && name !== 'list')
      command.argument('<domain>', 'Bare corporate domain');
    if (path === 'provider set')
      command
        .option('--issuer <url>', 'OIDC issuer URL')
        .option('--client-id <id>', 'OIDC client ID')
        .option('--protocol <protocol>', 'oidc (default) or saml')
        .option('--metadata-url <url>', 'SAML IdP metadata URL')
        .option('--metadata-file <path>', 'SAML IdP metadata XML file')
        .option('--refresh-metadata', 'Refresh the saved SAML metadata URL')
        .option('--email-attribute <name>', 'SAML email attribute (default email)')
        .option('--entry-point <url>', 'Manual SAML SSO URL')
        .option('--idp-entity-id <id>', 'Manual SAML IdP entity ID')
        .option('--certificate-file <path>', 'Manual SAML signing certificate PEM file')
        .option('--client-secret-stdin', 'Read the client secret from stdin (required on create)')
        .option('--require-sso', 'Require SSO for this domain and end other sessions')
        .option('--no-require-sso', 'Allow other sign-in methods for this domain')
        .option('--enable', 'Offer SSO on the sign-in page')
        .option('--disable', 'Stop offering SSO on the sign-in page')
        .option('--preset <preset>', 'okta, auth0, entra, google or oidc')
        .option(
          '--display-name <name>',
          'Sign-in provider name (max 40 characters; empty to clear)',
        )
        .option(
          '--token-auth <method>',
          'Token authentication: basic, post, or auto to restore discovery',
        )
        .option('--domain <domain>', 'Verified domain (required if more than one)');
    command.action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            days?: string;
            protocol?: string;
            metadataUrl?: string;
            metadataFile?: string;
            refreshMetadata?: boolean;
            emailAttribute?: string;
            entryPoint?: string;
            idpEntityId?: string;
            certificateFile?: string;
            enable?: boolean;
            requireSso?: boolean;
            disable?: boolean;
            clientSecretStdin?: boolean;
            issuer?: string;
            clientId?: string;
            preset?: string;
            displayName?: string;
            tokenAuth?: string;
            domain?: string;
          },
          argument?: string,
        ) => {
          let input: unknown = argument ? { domain: argument } : {};
          if (path === 'scim create')
            input = { days: opts.days === undefined ? undefined : Number(opts.days) };
          if (path === 'scim revoke') input = { credentialId: argument };
          if (path === 'provider set') {
            if (opts.enable && opts.disable)
              throw new CliError('USAGE', 'Choose --enable or --disable.');
            if (opts.clientSecretStdin && process.stdin.isTTY)
              throw new CliError('USAGE', 'Pipe the OIDC client secret into stdin.');
            let secret = '';
            if (opts.clientSecretStdin)
              for await (const chunk of process.stdin) {
                secret += String(chunk);
                if (secret.length > 16384)
                  throw new CliError('USAGE', 'Client secret is too long.');
              }
            input = {
              protocol: opts.protocol ?? 'oidc',
              issuer: opts.issuer,
              clientId: opts.clientId,
              clientSecret: opts.clientSecretStdin ? secret.trimEnd() : undefined,
              requireSso: opts.requireSso,
              enabled: opts.enable ? true : opts.disable ? false : undefined,
              preset: opts.preset,
              displayName: opts.displayName === '' ? null : opts.displayName,
              tokenAuth: opts.tokenAuth === 'auto' ? null : opts.tokenAuth,
              domain: opts.domain,
            };
          }
          if (path === 'provider set' && opts.protocol === 'saml') {
            if (
              opts.issuer ||
              opts.clientId ||
              opts.clientSecretStdin ||
              opts.tokenAuth ||
              opts.preset
            )
              throw new CliError('USAGE', 'OIDC options cannot be used with --protocol saml.');
            const manual = opts.entryPoint || opts.idpEntityId || opts.certificateFile;
            input = {
              protocol: 'saml',
              metadataUrl: opts.metadataUrl,
              metadataXml: opts.metadataFile
                ? await readFile(opts.metadataFile, 'utf8')
                : undefined,
              refreshMetadata: opts.refreshMetadata,
              emailAttribute: opts.emailAttribute,
              manual: manual
                ? {
                    entryPoint: opts.entryPoint,
                    idpEntityId: opts.idpEntityId,
                    certificate: opts.certificateFile
                      ? await readFile(opts.certificateFile, 'utf8')
                      : undefined,
                  }
                : undefined,
              domain: opts.domain,
              displayName: opts.displayName === '' ? null : opts.displayName,
              requireSso: opts.requireSso,
              enabled: opts.enable ? true : opts.disable ? false : undefined,
            };
          } else if (
            path === 'provider set' &&
            (opts.metadataUrl ||
              opts.metadataFile ||
              opts.refreshMetadata ||
              opts.emailAttribute ||
              opts.entryPoint ||
              opts.idpEntityId ||
              opts.certificateFile)
          ) {
            throw new CliError('USAGE', 'SAML options require --protocol saml.');
          }
          const parsed = tool.input.parse(input);
          if (opts.dryRun && (tool.write || path === 'provider test')) {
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
              scimAccess: scimAccess(auth.auth, { workspaceId, operator: true }),
              ssoAccess: ssoAccess(auth.auth, { workspaceId, operator: true }),
            });
            // Dynamic command dispatch retains the schema's own validation above.
            out.result(
              await (tool.handler as (ctx: ToolContext, input: unknown) => Promise<unknown>)(
                ctx,
                parsed,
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
