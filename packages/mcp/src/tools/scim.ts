import { schema } from '@ocmgr/db';
import { RequestRefusedError } from '@ocmgr/engine';
import { and, desc, like, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { ToolContext } from '../context.js';
import {
  ScimCreateInput,
  ScimRevokeInput,
  ScimStatusOutput,
  ScimTokenOutput,
} from '../scim-schemas.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, WRITE } from './shared.js';

async function run<T>(
  ctx: ToolContext,
  credential: boolean,
  fn: (access: NonNullable<ToolContext['scimAccess']>) => Promise<T>,
): Promise<T> {
  if (!ctx.adminEnabled)
    throw new RequestRefusedError('FORBIDDEN', 'SCIM administration requires admin scope.');
  if (credential && ctx.hosted)
    throw new RequestRefusedError(
      'FORBIDDEN',
      'Issue SCIM tokens in Settings → Security or the CLI.',
    );
  if (!ctx.scimAccess) throw new RequestRefusedError('CONFIG', 'Workspace sign-in is unavailable.');
  try {
    return await fn(ctx.scimAccess);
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
export const get_scim_connection = defineTool({
  name: 'get_scim_connection',
  privacy: TOOL_PRIVACY.get_scim_connection,
  title: 'Get SCIM connection',
  description:
    'Inspect provisioning, token expiry and recent connection events. Workspace owner only.',
  input: z.strictObject({}),
  output: ScimStatusOutput,
  annotations: READ('Get SCIM connection'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr sso scim status',
  route: 'GET /v1/sso/scim',
  handler: async (ctx) => {
    const status = await run(ctx, false, (a) => a.status());
    if (!status.connectionId) return status;
    const rows = await ctx.run((tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            like(schema.auditEvents.action, 'scim.%'),
            sql`${schema.auditEvents.subjects}->>'connectionId' = ${status.connectionId}`,
          ),
        )
        .orderBy(desc(schema.auditEvents.createdAt))
        .limit(20),
    );
    if (!rows.length) return status;
    return {
      ...status,
      events: rows.map((row) => {
        const details =
          row.after && typeof row.after === 'object' && !Array.isArray(row.after) ? row.after : {};
        return {
          id: row.id,
          type: row.action,
          createdAt: row.createdAt.toISOString(),
          credentialId: typeof details.credentialId === 'string' ? details.credentialId : null,
          ...(typeof details.email === 'string'
            ? { email: details.email.replace(/^(.).*@/, '$1•••@') }
            : {}),
          ...(typeof details.role === 'string' ? { role: details.role } : {}),
          ...(typeof details.sessionsEnded === 'number'
            ? { sessionsEnded: details.sessionsEnded }
            : {}),
          ...(typeof details.agentConnectionsEnded === 'number'
            ? { agentConnectionsEnded: details.agentConnectionsEnded }
            : {}),
        };
      }),
    };
  },
});
export const create_scim_connection = defineTool({
  name: 'create_scim_connection',
  privacy: TOOL_PRIVACY.create_scim_connection,
  title: 'Create SCIM connection',
  description:
    'Connect an IdP on the verified SSO domain. Owner only; returns a bearer token once. Unavailable through hosted MCP.',
  input: ScimCreateInput,
  output: ScimTokenOutput,
  annotations: WRITE('Create SCIM connection', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sso scim create',
  route: 'POST /v1/sso/scim',
  handler: (ctx, input) => run(ctx, true, (a) => a.create(input.days)),
});
export const rotate_scim_token = defineTool({
  name: 'rotate_scim_token',
  privacy: TOOL_PRIVACY.rotate_scim_token,
  title: 'Rotate SCIM token',
  description:
    'Issue a bearer token once, keeping the old token valid for at most seven days. Owner only; unavailable through hosted MCP.',
  input: z.strictObject({}),
  output: ScimTokenOutput,
  annotations: WRITE('Rotate SCIM token', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sso scim rotate',
  route: 'POST /v1/sso/scim/rotate',
  handler: (ctx) => run(ctx, true, (a) => a.rotate()),
});
export const revoke_scim_token = defineTool({
  name: 'revoke_scim_token',
  privacy: TOOL_PRIVACY.revoke_scim_token,
  title: 'Revoke SCIM token',
  description: 'Immediately revoke one SCIM bearer token. Workspace owner only.',
  input: ScimRevokeInput,
  output: z.object({ revoked: z.boolean() }),
  annotations: WRITE('Revoke SCIM token', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sso scim revoke',
  route: 'POST /v1/sso/scim/revoke',
  handler: (ctx, input) => run(ctx, false, (a) => a.revoke(input.credentialId)),
});
export const remove_scim_connection = defineTool({
  name: 'remove_scim_connection',
  privacy: TOOL_PRIVACY.remove_scim_connection,
  title: 'Remove SCIM connection',
  description: 'Disconnect provisioning. People already added stay members. Workspace owner only.',
  input: z.strictObject({}),
  output: z.object({ removed: z.boolean() }),
  annotations: WRITE('Remove SCIM connection', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sso scim remove',
  route: 'DELETE /v1/sso/scim',
  handler: (ctx) => run(ctx, false, (a) => a.remove()),
});
