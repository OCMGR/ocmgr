import {
  connectGatewayServer,
  createGatewayServer,
  deleteGatewayServer,
  GatewayCreateInput,
  GatewayIdInput,
  GatewayPageInput,
  GatewayPolicyInput,
  GatewayPreviewInput,
  GatewayPreviewOutput,
  GatewayUpdateInput,
  GatewayView,
  getGatewayServer,
  listGatewayServers,
  listResolutions,
  previewResolution,
  ResolutionPage,
  ResolutionPageInput,
  setGatewayPolicy,
  updateGatewayServer,
} from '@ocmgr/engine';
import { z } from 'zod';
import { ToolAccessError, type ToolContext } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import {
  bindBrowserConnectStep,
  defineTool,
  READ,
  requireConnectionAdmin,
  WRITE,
} from './shared.js';

const OWNER_REVIEW = {
  register:
    'An agent cannot register a gateway server. Ask a workspace owner to add it in Settings → Agents & privacy → Gateways, or with `ocmgr gateway create` at a terminal. After the owner connects it, call list_gateway_actions for the action fingerprints, then propose_gateway_policy.',
  change:
    'An agent cannot change a gateway server. Ask a workspace owner to change it in Settings → Agents & privacy → Gateways, or with `ocmgr gateway update` at a terminal. After the owner connects it, call list_gateway_actions for the action fingerprints, then propose_gateway_policy.',
  policy:
    'An agent cannot set a gateway policy. Call list_gateway_actions, then propose_gateway_policy, and a workspace owner reviews the request.',
} as const;

/** With workflows on, an owner reviews what a gateway may reach, whatever the agent's scope. */
function requireOwnerReview(ctx: ToolContext, action: keyof typeof OWNER_REVIEW): void {
  if (
    process.env.OCMGR_WORKFLOWS !== 'off' &&
    (ctx.agentChannel ||
      ctx.surface === 'mcp' ||
      (ctx.surface === 'rest' && ctx.actor.type === 'user'))
  )
    throw new ToolAccessError('FORBIDDEN', OWNER_REVIEW[action]);
}

export const create_gateway_server = defineTool({
  name: 'create_gateway_server',
  privacy: TOOL_PRIVACY.create_gateway_server,
  title: 'create gateway server',
  description:
    'Register an MCP gateway (URL and auth) or a piece gateway (connection_id and reviewed mapping). The default policy approves no fields or tools. Credentials remain vaulted. With workflows on, only a person does this, in Settings or at a terminal.',
  input: GatewayCreateInput,
  output: GatewayView,
  annotations: WRITE('create gateway server', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr gateway create',
  route: 'POST /v1/gateway-servers',
  handler: (ctx, input) => {
    requireOwnerReview(ctx, 'register');
    requireConnectionAdmin(ctx);
    return ctx.run((tx) => createGatewayServer(tx, input, ctx.actor, ctx.publicUrl));
  },
});

export const update_gateway_server = defineTool({
  name: 'update_gateway_server',
  privacy: TOOL_PRIVACY.update_gateway_server,
  title: 'update gateway server',
  description:
    'Update a gateway server. Replacing URL, auth mode or credentials clears the grant and requires reconnection. With workflows on, only a person does this, in Settings or at a terminal.',
  input: GatewayUpdateInput,
  output: GatewayView,
  annotations: WRITE('update gateway server', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr gateway update',
  route: 'PATCH /v1/gateway-servers/{id}',
  handler: (ctx, input) => {
    requireOwnerReview(ctx, 'change');
    requireConnectionAdmin(ctx);
    return ctx.run((tx) => updateGatewayServer(tx, input, ctx.actor, ctx.publicUrl));
  },
});

export const delete_gateway_server = defineTool({
  name: 'delete_gateway_server',
  privacy: TOOL_PRIVACY.delete_gateway_server,
  title: 'delete gateway server',
  description:
    'Soft-delete a gateway server and clear encrypted credentials. Configuration and audit history remain.',
  input: GatewayIdInput,
  output: z.object({ deleted: z.boolean() }),
  annotations: WRITE('delete gateway server', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr gateway delete',
  route: 'DELETE /v1/gateway-servers/{id}',
  handler: (ctx, input) => {
    requireConnectionAdmin(ctx);
    return ctx.run((tx) => deleteGatewayServer(tx, input.id, ctx.actor));
  },
});

export const connect_gateway_server = defineTool({
  name: 'connect_gateway_server',
  privacy: TOOL_PRIVACY.connect_gateway_server,
  title: 'connect gateway server',
  description:
    'Return a human authorization step for the signed-in admin browser. Relay what_to_say; never request a token from the person.',
  input: GatewayIdInput,
  output: z.object({ human_url: z.string(), what_to_say: z.string() }),
  annotations: WRITE('connect gateway server', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr gateway connect',
  route: 'POST /v1/gateway-servers/{id}/connect',
  handler: async (ctx, input) => {
    requireConnectionAdmin(ctx);
    const step = await ctx.run((tx) => connectGatewayServer(tx, input.id, ctx.publicUrl));
    return bindBrowserConnectStep(ctx, step);
  },
});

export const list_gateway_servers = defineTool({
  name: 'list_gateway_servers',
  privacy: TOOL_PRIVACY.list_gateway_servers,
  title: 'list gateway servers',
  description:
    'List gateway configurations, policy and connection status. Admin-only configuration read; no credentials.',
  input: GatewayPageInput,
  output: z.object({ servers: z.array(GatewayView), nextCursor: z.uuid().nullable() }),
  annotations: READ('list gateway server'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr gateway list',
  route: 'GET /v1/gateway-servers',
  handler: (ctx, input) => {
    requireConnectionAdmin(ctx);
    return ctx.run((tx) => listGatewayServers(tx, input, ctx.publicUrl));
  },
});

export const get_gateway_server = defineTool({
  name: 'get_gateway_server',
  privacy: TOOL_PRIVACY.get_gateway_server,
  title: 'get gateway server',
  description: 'Read one gateway configuration and gateway URL. Admin only; no credentials.',
  input: GatewayIdInput,
  output: GatewayView,
  annotations: READ('show gateway server'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr gateway show',
  route: 'GET /v1/gateway-servers/{id}',
  handler: (ctx, input) => {
    requireConnectionAdmin(ctx);
    return ctx.run((tx) => getGatewayServer(tx, input.id, ctx.publicUrl));
  },
});

export const set_gateway_policy = defineTool({
  name: 'set_gateway_policy',
  privacy: TOOL_PRIVACY.set_gateway_policy,
  title: 'set gateway policy',
  description:
    'Replace the complete gateway policy. Fields use the closed reference vocabulary; tools default to an empty allowlist, embed defaults to false and phone permits only same-server ephemeral references. Audits field lists only.',
  input: GatewayPolicyInput,
  output: GatewayView,
  annotations: WRITE('policy gateway server', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr gateway policy',
  route: 'PUT /v1/gateway-servers/{id}/policy',
  handler: (ctx, input) => {
    requireOwnerReview(ctx, 'policy');
    requireConnectionAdmin(ctx);
    return ctx.run((tx) =>
      setGatewayPolicy(tx, input.id, input.policy, ctx.actor, ctx.publicUrl, input.expected),
    );
  },
});

export const preview_resolution = defineTool({
  name: 'preview_resolution',
  privacy: TOOL_PRIVACY.preview_resolution,
  title: 'preview resolution',
  description:
    'Admin-only preview of member and ephemeral references: policy decisions, field availability and embedded positions, never values. Does not contact upstream or write audit.',
  input: GatewayPreviewInput,
  output: GatewayPreviewOutput,
  annotations: READ('preview gateway server'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr gateway preview',
  route: 'POST /v1/gateway-servers/{id}/preview',
  handler: (ctx, input) => {
    requireConnectionAdmin(ctx);
    return ctx.run((tx) => previewResolution(tx, input));
  },
});

export const list_resolutions = defineTool({
  name: 'list_resolutions',
  privacy: TOOL_PRIVACY.list_resolutions,
  title: 'list resolutions',
  description:
    'Read per-call disclosure audit by server, member or time, newest first. Returns member IDs and field names, never values. Viewers see only their own. Pass nextCursor for the next page.',
  input: ResolutionPageInput,
  output: ResolutionPage,
  annotations: READ('resolutions gateway server'),
  write: false,
  adminOnly: false,
  cli: 'ocmgr gateway resolutions',
  route: 'GET /v1/resolutions',
  handler: async (ctx, input) => {
    const viewer = await ctx.workspaceAccess?.historyActor?.();
    return ctx.run((tx) => listResolutions(tx, input, viewer));
  },
});
