import { schema } from '@ocmgr/db';
import { getWorkspaceIdentity, RequestRefusedError } from '@ocmgr/engine';
import { and, count, gt, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AgentConnection,
  GrantTargets,
  MyWorkspacesOutput,
  WorkspaceUsersOutput,
} from '../access-schemas.js';
import type { ToolContext } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, requireConnectionAdmin, WRITE } from './shared.js';

function access(ctx: ToolContext) {
  if (!ctx.workspaceAccess)
    throw new RequestRefusedError('CONFIG', 'Workspace sign-in is unavailable on this instance.');
  return ctx.workspaceAccess;
}
export const list_workspace_users = defineTool({
  name: 'list_workspace_users',
  privacy: TOOL_PRIVACY.list_workspace_users,
  title: 'List workspace users and invitations',
  description:
    'Who has access: workspace user IDs, names, addresses, roles, pending invitations and which user is the caller. Use user IDs for note mentions. Inviting, removing and changing roles require a human session; an agent must not grant access.',
  input: z.strictObject({}),
  output: WorkspaceUsersOutput,
  annotations: READ('List workspace users'),
  write: false,
  cli: 'ocmgr admin user list',
  route: 'GET /v1/workspace-users',
  handler: (ctx) => access(ctx).users(),
});
export const list_my_workspaces = defineTool({
  name: 'list_my_workspaces',
  privacy: TOOL_PRIVACY.list_my_workspaces,
  title: 'List my workspaces',
  description:
    "The workspaces the signed-in person belongs to, their role in each, which one this connection uses and each one's MCP address. A connection reads and writes one workspace only. When the user asks about another workspace, name it and give its mcpUrl to add as a separate connector. An API key or a terminal lists only this workspace.",
  input: z.strictObject({}),
  output: MyWorkspacesOutput,
  annotations: READ('List my workspaces'),
  write: false,
  cli: 'ocmgr workspace mine',
  route: 'GET /v1/workspaces/mine',
  handler: async (ctx) => {
    const memberships = (await ctx.workspaceAccess?.memberships?.()) ?? null;
    const current = await ctx.run((tx) => getWorkspaceIdentity(tx, ctx.publicUrl));
    const mcpUrl = (id: string) =>
      ctx.publicUrl ? new URL(`/mcp/${id}`, ctx.publicUrl).href : null;
    const rows = memberships ?? [];
    const workspaces = rows.some((w) => w.workspaceId === current.workspaceId)
      ? rows
      : [{ workspaceId: current.workspaceId, name: current.workspaceName, role: null }, ...rows];
    return {
      person: memberships !== null,
      workspaces: workspaces.map((w) => ({
        id: w.workspaceId,
        name: w.workspaceId === current.workspaceId ? current.workspaceName : w.name,
        role: w.role,
        current: w.workspaceId === current.workspaceId,
        mcpUrl: mcpUrl(w.workspaceId),
      })),
    };
  },
});
export const list_agent_connections = defineTool({
  name: 'list_agent_connections',
  privacy: TOOL_PRIVACY.list_agent_connections,
  title: 'List connected agents',
  description:
    'OAuth clients connected to this workspace, who connected them, granted scopes and active subscription counts. Owners with admin scope see all, including former members. Other users see their own. API keys with admin see all. Other keys have no personal connections.',
  input: z.strictObject({}),
  output: z.object({
    connections: z.array(AgentConnection.extend({ subscriptionCount: z.number().int() })),
  }),
  annotations: READ('List connected agents'),
  write: false,
  cli: 'ocmgr admin agent list',
  route: 'GET /v1/agent-connections',
  handler: async (ctx) => {
    const connections = await access(ctx).agents();
    const grants = connections.map((connection) => connection.grantId);
    const s = schema.mcpSubscriptions;
    const counts = grants.length
      ? await ctx.run((tx) =>
          tx
            .select({
              grantId: s.grantId,
              total: count(),
            })
            .from(s)
            .where(
              and(
                sql`${s.grantId} = any(${sql.param(grants)}::text[])`,
                gt(s.expiresAt, new Date()),
                sql`mcp_subscription_authorized(${s.id})`,
              ),
            )
            .groupBy(s.grantId),
        )
      : [];
    const countsByGrant = new Map(counts.map((row) => [row.grantId, row.total]));
    return {
      connections: connections.map((connection) => ({
        ...connection,
        subscriptionCount: countsByGrant.get(connection.grantId) ?? 0,
      })),
    };
  },
});
export const disconnect_agent = defineTool({
  name: 'disconnect_agent',
  privacy: TOOL_PRIVACY.disconnect_agent,
  title: 'Disconnect an agent',
  description:
    'Admin only. Revoke one user’s OAuth client grant for this workspace immediately. Other workspaces stay connected. Use list_agent_connections for client_id and user_id. One client can hold several grants (Claude.ai uses one client for every connector): pass only: {grantId} from the selected row to revoke its exact endpoints, including the gateway registration and generation. Disconnecting your own client ends this connection.',
  input: z.strictObject({
    client_id: z.string().min(1),
    user_id: z.string().min(1),
    only: GrantTargets.optional().describe(
      'Select a listed grant ID or name workspace and gateway endpoints. Omit to revoke every grant this client holds here.',
    ),
  }),
  output: z.object({ revoked: z.number().int() }),
  annotations: WRITE('Disconnect an agent', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr admin agent disconnect',
  route: 'POST /v1/agent-connections/disconnect',
  handler: (ctx, input) => {
    requireConnectionAdmin(ctx);
    return access(ctx)
      .disconnect(input.client_id, input.user_id, input.only)
      .then((result) => {
        if (result.revoked === 0)
          throw new RequestRefusedError(
            'NOT_FOUND',
            'No such agent connection in this workspace.',
            'Use list_agent_connections for client_id and user_id.',
          );
        return result;
      })
      .catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'FORBIDDEN')
          throw new RequestRefusedError('FORBIDDEN', error.message);
        throw error;
      });
  },
});

export const reconnect_agent = defineTool({
  name: 'reconnect_agent',
  privacy: TOOL_PRIVACY.reconnect_agent,
  title: 'Reconnect an enterprise agent',
  description:
    'Reconnect your own enterprise grant using your signed-in browser session or the session-cookie CLI. Any workspace role can reconnect its own grant. Delegated OAuth agents receive the Settings URL for the person to open. A fresh assertion is required after Reconnect. dry_run previews the change.',
  input: z.strictObject({
    client_id: z.string().min(1),
    grant_id: z.string().min(1),
    dry_run: z.boolean().optional(),
  }),
  output: z.object({ reconnected: z.number().int(), dryRun: z.boolean().optional() }),
  annotations: WRITE('Reconnect an enterprise agent', true),
  // Viewers have read scope. The service separately requires the grant owner's session.
  write: false,
  cli: 'ocmgr admin agent reconnect',
  route: 'POST /v1/agent-connections/reconnect',
  handler: async (ctx, input) => {
    const service = access(ctx);
    if (!service.reconnect)
      throw new RequestRefusedError(
        'FORBIDDEN',
        'Reconnect requires the authenticated person who owns the grant.',
      );
    try {
      const result = await service.reconnect(
        input.client_id,
        input.grant_id,
        input.dry_run === true,
      );
      if (!result.reconnected)
        throw new RequestRefusedError(
          'NOT_FOUND',
          'No disconnected enterprise grant belonging to you matches this client and grant.',
        );
      return result;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'FORBIDDEN')
        throw new RequestRefusedError('FORBIDDEN', error.message);
      throw error;
    }
  },
});
