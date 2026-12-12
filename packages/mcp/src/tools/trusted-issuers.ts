import { RequestRefusedError } from '@ocmgr/engine';
import { z } from 'zod';
import type { ToolContext } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import {
  type TrustedIssuerAccess,
  TrustedIssuerAdd,
  TrustedIssuerList,
  TrustedIssuerRemove,
  TrustedIssuerResult,
  TrustedIssuerUpdate,
} from '../trusted-issuer-schemas.js';
import { defineTool, READ, WRITE } from './shared.js';

async function run<T>(
  ctx: ToolContext,
  dryRun: boolean,
  fn: (service: TrustedIssuerAccess) => Promise<T>,
): Promise<T> {
  if (!ctx.adminEnabled)
    throw new RequestRefusedError(
      'FORBIDDEN',
      'Trusted issuer administration requires admin scope.',
    );
  if (!ctx.trustedIssuerAccess)
    throw new RequestRefusedError('CONFIG', 'Workspace sign-in is unavailable.');
  try {
    const service = ctx.trustedIssuerAccess(dryRun);
    await service.assertOwner();
    // The service owns mutation audit, including rollback/no audit on dry runs.
    return await fn(service);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      ['FORBIDDEN', 'CONFIG', 'CONFLICT', 'NOT_FOUND', 'USAGE'].includes(String(error.code))
    )
      throw new RequestRefusedError(
        error.code as 'FORBIDDEN' | 'CONFIG' | 'CONFLICT' | 'NOT_FOUND' | 'USAGE',
        error.message,
      );
    throw error;
  }
}
export const list_trusted_issuers = defineTool({
  name: 'list_trusted_issuers',
  privacy: TOOL_PRIVACY.list_trusted_issuers,
  title: 'List trusted identity issuers',
  description:
    'List this workspace’s enterprise identity issuers, pinned JWKS URI, accepted audiences and allowed grants. Requires admin scope and a workspace owner.',
  input: z.strictObject({}),
  output: TrustedIssuerList,
  annotations: READ('List trusted issuers'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr idp trust list',
  route: 'GET /v1/idp/trust',
  handler: (ctx) => run(ctx, false, async (service) => ({ issuers: await service.list() })),
});
export const add_trusted_issuer = defineTool({
  name: 'add_trusted_issuer',
  privacy: TOOL_PRIVACY.add_trusted_issuer,
  title: 'Trust an identity issuer',
  description:
    'Discover public OIDC metadata and signing keys and pin the JWKS URI. Choose allowedGrants explicitly; disabled by default. fromSso copies this workspace’s OIDC provider without credentials. Requires admin scope and owner. dry_run validates discovery and rolls back.',
  input: TrustedIssuerAdd,
  output: TrustedIssuerResult,
  annotations: WRITE('Trust an identity issuer', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr idp trust add',
  route: 'POST /v1/idp/trust',
  handler: (ctx, input) =>
    run(ctx, input.dry_run === true, async (service) => {
      const { dry_run, fromSso, ...config } = input;
      const issuer = fromSso
        ? await service.copyFromSsoProvider(config)
        : await service.add(config as z.input<typeof import('@ocmgr/core').AddTrustedIssuerInput>);
      return { issuer, ...(dry_run ? { dryRun: true } : {}) };
    }),
});
export const update_trusted_issuer = defineTool({
  name: 'update_trusted_issuer',
  privacy: TOOL_PRIVACY.update_trusted_issuer,
  title: 'Update a trusted identity issuer',
  description:
    'Change accepted audiences, allowed grants or enabled state. Disabling or changing policy revokes existing tokens; re-enabling permits fresh assertions only. Issuer URL and pinned JWKS URI are immutable. Requires admin scope and owner. dry_run rolls back all changes.',
  input: TrustedIssuerUpdate,
  output: TrustedIssuerResult,
  annotations: WRITE('Update a trusted issuer', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr idp trust update',
  route: 'PATCH /v1/idp/trust/{id}',
  handler: (ctx, { id, dry_run, ...config }) =>
    run(ctx, dry_run === true, async (service) => ({
      issuer: await service.update(id, config),
      ...(dry_run ? { dryRun: true } : {}),
    })),
});
export const remove_trusted_issuer = defineTool({
  name: 'remove_trusted_issuer',
  privacy: TOOL_PRIVACY.remove_trusted_issuer,
  title: 'Remove a trusted identity issuer',
  description:
    'Remove this workspace’s trust and permanently invalidate its token generations. Durable grant and audit history remain. Requires admin scope and owner. dry_run rolls back.',
  input: TrustedIssuerRemove,
  output: TrustedIssuerResult,
  annotations: WRITE('Remove a trusted issuer', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr idp trust remove',
  route: 'DELETE /v1/idp/trust/{id}',
  handler: (ctx, { id, dry_run }) =>
    run(ctx, dry_run === true, async (service) => ({
      issuer: await service.remove(id),
      ...(dry_run ? { dryRun: true } : {}),
    })),
});
