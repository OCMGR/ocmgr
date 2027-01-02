import { MAX_LOGO_BASE64, TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, int, object, only, str } from './shared.js';

export const binding20 = bindTool(TOOL_DEFINITIONS.get_setup_status, {
  method: 'GET',
  path: '/setup',
  input: () => ({}),
});

export const binding22 = bindTool(TOOL_DEFINITIONS.list_api_keys, {
  method: 'GET',
  path: '/api-keys',
  scope: 'admin',
  input: () => ({}),
});

export const binding23 = bindTool(TOOL_DEFINITIONS.create_api_key, {
  method: 'POST',
  path: '/api-keys',
  scope: 'admin',
  status: 201,
  input: (_c, body) => object(body, 'the request body'),
});

export const binding24 = bindTool(TOOL_DEFINITIONS.revoke_api_key, {
  method: 'DELETE',
  path: '/api-keys/:id',
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding29 = bindTool(TOOL_DEFINITIONS.rotate_workspace_key, {
  method: 'POST',
  path: '/admin/keys/rotate-workspace',
  scope: 'admin',
  input: (_c, body) => body,
});

export const binding62 = bindTool(TOOL_DEFINITIONS.list_audit, {
  method: 'GET',
  path: '/audit',
  input: (c) => ({
    ...only({
      action: str(c, 'action'),
      kind: str(c, 'kind'),
      actor_type: str(c, 'actor_type'),
      since: str(c, 'since'),
      cursor: str(c, 'cursor'),
    }),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
  }),
});

export const binding63 = bindTool(TOOL_DEFINITIONS.list_connectors, {
  method: 'GET',
  path: '/connectors',
  input: () => ({}),
});

export const binding64 = bindTool(TOOL_DEFINITIONS.describe_connector, {
  method: 'GET',
  path: '/connectors/:kind',
  provides: ['kind'],
  input: (c) => ({ kind: c.req.param('kind') }),
});

export const binding66 = bindTool(TOOL_DEFINITIONS.workspace_stats, {
  method: 'GET',
  path: '/stats',
  input: (c) => only({ pulse: bool(c, 'pulse'), source: str(c, 'source') }),
});

export const binding68 = bindTool(
  TOOL_DEFINITIONS.get_workspace_settings, // -------------------------------------------------------------------------
  // Workspace settings, and organisations
  //
  // `/settings` is singular and has no id: there is one settings object per
  // workspace and the workspace is the credential, so an id in the path would
  // be a second way to say the same thing and a first way to say it wrongly.
  // PATCH rather than PUT, because fields are independently optional and
  // sending one must not clear the others — though `team_domains` itself
  // *replaces* the list, which the schema says in as many words.
  //
  // The organisations export is `/export/organisations` rather than a `type`
  // parameter on `/export`: two exports with different columns and different
  // filters are two capabilities, and the parity matrix would rather see two
  // tools than one tool with a mode switch.
  // -------------------------------------------------------------------------
  {
    method: 'GET',
    path: '/settings',
    input: () => ({}),
  },
);

export const binding69 = bindTool(TOOL_DEFINITIONS.set_workspace_settings, {
  method: 'PATCH',
  path: '/settings',
  scope: 'admin',
  // An uploaded logo travels in the body as base64.
  maxBodyBytes: MAX_LOGO_BASE64 + 64 * 1024,
  input: (_c, body) => object(body, 'the request body'),
});

export const binding78 = bindTool(TOOL_DEFINITIONS.get_ops_status, {
  /*
   * The instance's own state, not this community's — which is why it is
   * `admin` rather than `read`. The tool says the rest.
   */

  method: 'GET',
  path: '/ops',
  scope: 'admin',
  input: () => ({}),
});

export const binding98 = bindTool(TOOL_DEFINITIONS.get_usage, {
  method: 'GET',
  path: '/usage',
  input: () => ({}),
});

export const statementsBinding = bindTool(TOOL_DEFINITIONS.get_db_statements, {
  method: 'GET',
  path: '/ops/statements',
  scope: 'admin',
  input: (c) => only({ top: int(c, 'top'), sort: str(c, 'sort'), minCalls: int(c, 'minCalls') }),
});
export const statementsResetBinding = bindTool(TOOL_DEFINITIONS.reset_db_statements, {
  method: 'POST',
  path: '/ops/statements/reset',
  scope: 'admin',
  input: (_c, body) => object(body, 'the request body'),
});

export const createWorkspaceBinding = bindTool(TOOL_DEFINITIONS.create_workspace, {
  method: 'POST',
  path: '/workspaces',
  scope: 'admin',
  status: 201,
  input: (_c, body) => object(body, 'the request body'),
});
