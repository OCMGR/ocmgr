import { RequestRefusedError } from '@ocmgr/engine';
import type { ToolContext } from '../context.js';
import {
  type EnterpriseClientAccess,
  EnterpriseClientAdd,
  EnterpriseClientIssued,
  EnterpriseClientList,
  EnterpriseClientListInput,
  EnterpriseClientResult,
  EnterpriseClientTarget,
  EnterpriseClientUpdate,
} from '../enterprise-client-schemas.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, WRITE } from './shared.js';

async function run<T>(
  ctx: ToolContext,
  dryRun: boolean,
  credential: boolean,
  fn: (service: EnterpriseClientAccess) => Promise<T>,
): Promise<T> {
  if (!ctx.adminEnabled)
    throw new RequestRefusedError(
      'FORBIDDEN',
      'Gateway client administration requires admin scope.',
    );
  if (credential && ctx.hosted)
    throw new RequestRefusedError(
      'FORBIDDEN',
      'Issue client secrets in Settings → Security → Gateway clients or with ocmgr idp client add / rotate-secret.',
    );
  if (!ctx.enterpriseClientAccess)
    throw new RequestRefusedError('CONFIG', 'Workspace sign-in is unavailable.');
  try {
    const service = ctx.enterpriseClientAccess(dryRun);
    await service.assertOwner();
    return await fn(service);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['FORBIDDEN', 'CONFIG', 'CONFLICT', 'NOT_FOUND', 'USAGE'].includes(String(error.code))
    )
      throw new RequestRefusedError(error.code as 'FORBIDDEN', error.message);
    throw error;
  }
}
export const list_enterprise_clients = defineTool({
  name: 'list_enterprise_clients',
  privacy: TOOL_PRIVACY.list_enterprise_clients,
  title: 'List gateway clients',
  description:
    'List this workspace’s confidential OAuth registrations, or read one by id. Owner and admin scope required. Includes secretRotatedAt, a nullable ISO timestamp that is null until the first secret rotation. Never returns secrets or hashes.',
  input: EnterpriseClientListInput,
  output: EnterpriseClientList,
  annotations: READ('List gateway clients'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr idp client list',
  route: 'GET /v1/idp/clients',
  handler: (ctx, { id }) =>
    run(ctx, false, false, async (s) => ({ clients: id ? [await s.get(id)] : await s.list() })),
});
export const add_enterprise_client = defineTool({
  name: 'add_enterprise_client',
  privacy: TOOL_PRIVACY.add_enterprise_client,
  title: 'Register a gateway client',
  description:
    'Create a workspace OAuth client with client_secret_basic, client_secret_post or private_key_jwt. Owner and admin scope required. Secret methods return clientSecret once and are unavailable over hosted MCP; use Settings → Security → Gateway clients or ocmgr idp client add. Private-key clients require a public JWKS URI. Disabled by default. dry_run rolls back and never issues a secret.',
  input: EnterpriseClientAdd,
  output: EnterpriseClientIssued,
  annotations: WRITE('Register a gateway client', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr idp client add',
  route: 'POST /v1/idp/clients',
  handler: (ctx, { dry_run, ...config }) =>
    run(ctx, dry_run === true, config.authMethod !== 'private_key_jwt', async (s) => ({
      ...(await s.add(config)),
      ...(dry_run ? { dryRun: true } : {}),
    })),
});
export const update_enterprise_client = defineTool({
  name: 'update_enterprise_client',
  privacy: TOOL_PRIVACY.update_enterprise_client,
  title: 'Update a gateway client',
  description:
    'Change name, allowedGrants, enabled state or re-pin a private-key client’s public jwksUri. Owner and admin scope required. Disable and policy changes revoke old token generations; enabling permits fresh assertions only. dry_run rolls back. Never returns secrets.',
  input: EnterpriseClientUpdate,
  output: EnterpriseClientResult,
  annotations: WRITE('Update a gateway client', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr idp client update',
  route: 'PATCH /v1/idp/clients/{id}',
  handler: (ctx, { id, dry_run, ...config }) =>
    run(ctx, dry_run === true, false, async (s) => ({
      client: await s.update(id, config),
      ...(dry_run ? { dryRun: true } : {}),
    })),
});
export const rotate_enterprise_client_secret = defineTool({
  name: 'rotate_enterprise_client_secret',
  privacy: TOOL_PRIVACY.rotate_enterprise_client_secret,
  title: 'Rotate a gateway client secret',
  description:
    'Replace a secret-method client credential immediately and return clientSecret once. Records secretRotatedAt atomically with the credential; dry_run leaves it unchanged. Owner and admin scope required. Unavailable over hosted MCP; use Settings → Security → Gateway clients or ocmgr idp client rotate-secret. dry_run rolls back and never issues a secret.',
  input: EnterpriseClientTarget,
  output: EnterpriseClientIssued,
  annotations: WRITE('Rotate a gateway client secret', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr idp client rotate-secret',
  route: 'POST /v1/idp/clients/{id}/rotate-secret',
  handler: (ctx, { id, dry_run }) =>
    run(ctx, dry_run === true, true, async (s) => ({
      ...(await s.rotateSecret(id)),
      ...(dry_run ? { dryRun: true } : {}),
    })),
});
export const remove_enterprise_client = defineTool({
  name: 'remove_enterprise_client',
  privacy: TOOL_PRIVACY.remove_enterprise_client,
  title: 'Remove a gateway client',
  description:
    'Remove this workspace registration and revoke its enterprise token generations. Owner and admin scope required. Durable grants and audit history remain. dry_run rolls back. Never returns secrets.',
  input: EnterpriseClientTarget,
  output: EnterpriseClientResult,
  annotations: WRITE('Remove a gateway client', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr idp client remove',
  route: 'DELETE /v1/idp/clients/{id}',
  handler: (ctx, { id, dry_run }) =>
    run(ctx, dry_run === true, false, async (s) => ({
      client: await s.remove(id),
      ...(dry_run ? { dryRun: true } : {}),
    })),
});
