import { schema } from '@ocmgr/db';
import { RequestRefusedError } from '@ocmgr/engine';
import { z } from 'zod';
import type { ToolContext } from '../context.js';
import {
  SsoDomainInput,
  SsoDomainsOutput,
  SsoProviderInput,
  SsoProviderOutput,
  SsoProviderSetOutput,
  SsoTestOutput,
} from '../sso-schemas.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, WRITE } from './shared.js';

async function access(ctx: ToolContext) {
  if (!ctx.adminEnabled)
    throw new RequestRefusedError('FORBIDDEN', 'SSO administration requires admin scope.');
  if (!ctx.ssoAccess) throw new RequestRefusedError('CONFIG', 'Workspace sign-in is unavailable.');
  return ctx.ssoAccess;
}
async function run<T>(
  ctx: ToolContext,
  action: string,
  mutation: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    const result = await fn();
    if (mutation)
      await ctx.run((tx) =>
        tx.insert(schema.auditEvents).values({
          actorType: ctx.actor.type,
          actorId: ctx.actor.id ?? null,
          action,
          subjects: { workspaceId: ctx.workspaceId },
          ...(result && typeof result === 'object' && 'sessionsEnded' in result
            ? {
                after: {
                  sessionsEnded: result.sessionsEnded,
                  agentConnectionsEnded:
                    'agentConnectionsEnded' in result ? result.agentConnectionsEnded : 0,
                },
              }
            : {}),
        }),
      );
    return result;
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      const code = error.code;
      if (
        code === 'FORBIDDEN' ||
        code === 'CONFIG' ||
        code === 'CONFLICT' ||
        code === 'NOT_FOUND' ||
        code === 'USAGE'
      ) {
        throw new RequestRefusedError(
          code,
          error.message,
          'hint' in error && typeof error.hint === 'string' ? error.hint : undefined,
        );
      }
    }
    throw error;
  }
}

export async function assertSsoOwner(ctx: ToolContext): Promise<void> {
  const service = await access(ctx);
  await run(ctx, 'sso.owner', false, () => service.assertOwner());
}

export const list_sso_domains = defineTool({
  name: 'list_sso_domains',
  privacy: TOOL_PRIVACY.list_sso_domains,
  title: 'List SSO domains',
  description:
    'List SSO domains. Requires admin scope and a workspace owner; local database operators may also use the CLI.',
  input: z.strictObject({}),
  output: SsoDomainsOutput,
  annotations: READ('List SSO domains'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr sso domain list',
  route: 'GET /v1/sso/domains',
  handler: async (ctx) => {
    const service = await access(ctx);
    return run(ctx, 'sso.list_sso_domains', false, () => service.listDomains());
  },
});

export const add_sso_domain = defineTool({
  name: 'add_sso_domain',
  privacy: TOOL_PRIVACY.add_sso_domain,
  title: 'Add an SSO domain',
  description:
    'Add an SSO domain. Requires admin scope and a workspace owner; local database operators may also use the CLI.',
  input: SsoDomainInput,
  output: SsoDomainsOutput,
  annotations: WRITE('Add an SSO domain', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sso domain add',
  route: 'POST /v1/sso/domains',
  handler: async (ctx, input) => {
    const service = await access(ctx);
    return run(ctx, 'sso.add_sso_domain', true, () => service.addDomain(input.domain));
  },
});

export const verify_sso_domain = defineTool({
  name: 'verify_sso_domain',
  privacy: TOOL_PRIVACY.verify_sso_domain,
  title: 'Verify an SSO domain',
  description:
    'Verify an SSO domain. Requires admin scope and a workspace owner; local database operators may also use the CLI.',
  input: SsoDomainInput,
  output: SsoDomainsOutput,
  annotations: WRITE('Verify an SSO domain', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sso domain verify',
  route: 'POST /v1/sso/domains/{domain}/verify',
  handler: async (ctx, input) => {
    const service = await access(ctx);
    return run(ctx, 'sso.verify_sso_domain', true, () => service.verifyDomain(input.domain));
  },
});

export const remove_sso_domain = defineTool({
  name: 'remove_sso_domain',
  privacy: TOOL_PRIVACY.remove_sso_domain,
  title: 'Remove an SSO domain',
  description:
    'Remove an SSO domain. Requires admin scope and a workspace owner; local database operators may also use the CLI.',
  input: SsoDomainInput,
  output: z.object({ removed: z.boolean() }),
  annotations: WRITE('Remove an SSO domain', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sso domain remove',
  route: 'DELETE /v1/sso/domains/{domain}',
  handler: async (ctx, input) => {
    const service = await access(ctx);
    return run(ctx, 'sso.remove_sso_domain', true, () => service.removeDomain(input.domain));
  },
});

export const get_sso_provider = defineTool({
  name: 'get_sso_provider',
  privacy: TOOL_PRIVACY.get_sso_provider,
  title: 'Show the SSO provider',
  description:
    'Show the SSO provider. Requires admin scope and a workspace owner; local database operators may also use the CLI.',
  input: z.strictObject({}),
  output: SsoProviderOutput,
  annotations: READ('Show the SSO provider'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr sso provider show',
  route: 'GET /v1/sso/provider',
  handler: async (ctx) => {
    const service = await access(ctx);
    return run(ctx, 'sso.get_sso_provider', false, () => service.getProvider());
  },
});

export const set_sso_provider = defineTool({
  name: 'set_sso_provider',
  privacy: TOOL_PRIVACY.set_sso_provider,
  title: 'Configure the SSO provider',
  description:
    'Configure the SSO provider. Metadata and discovery are validated before the write transaction; concurrent configuration changes return CONFLICT for retry. Requires admin scope and a workspace owner; local database operators may also use the CLI.',
  input: SsoProviderInput,
  output: SsoProviderSetOutput,
  annotations: WRITE('Configure the SSO provider', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sso provider set',
  route: 'PUT /v1/sso/provider',
  handler: async (ctx, input) => {
    if (ctx.agentChannel)
      throw new RequestRefusedError(
        'FORBIDDEN',
        'Enter the client secret through the owner REST API or terminal, never an agent channel.',
      );
    const service = await access(ctx);
    return run(
      ctx,
      input.requireSso === true
        ? 'sso.require_sso'
        : input.requireSso === false
          ? 'sso.unrequire_sso'
          : input.enabled === undefined
            ? 'sso.set_sso_provider'
            : input.enabled
              ? 'sso.enable_sso_provider'
              : 'sso.disable_sso_provider',
      true,
      () => service.setProvider(input),
    );
  },
});

export const remove_sso_provider = defineTool({
  name: 'remove_sso_provider',
  privacy: TOOL_PRIVACY.remove_sso_provider,
  title: 'Remove the SSO provider',
  description:
    'Remove the SSO provider. Requires admin scope and a workspace owner; local database operators may also use the CLI.',
  input: z.strictObject({}),
  output: z.object({ removed: z.boolean() }),
  annotations: WRITE('Remove the SSO provider', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sso provider remove',
  route: 'DELETE /v1/sso/provider',
  handler: async (ctx) => {
    const service = await access(ctx);
    return run(ctx, 'sso.remove_sso_provider', true, () => service.removeProvider());
  },
});

export const test_sso_provider = defineTool({
  name: 'test_sso_provider',
  privacy: TOOL_PRIVACY.test_sso_provider,
  title: 'Test SSO configuration',
  description:
    'Test SSO configuration. Requires admin scope and a workspace owner; local database operators may also use the CLI.',
  input: z.strictObject({}),
  output: SsoTestOutput,
  annotations: READ('Test SSO configuration'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr sso provider test',
  route: 'POST /v1/sso/provider/test',
  handler: async (ctx) => {
    const service = await access(ctx);
    return run(ctx, 'sso.test_sso_provider', false, () => service.testProvider());
  },
});
