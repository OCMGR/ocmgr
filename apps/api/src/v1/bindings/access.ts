import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool } from './shared.js';
export const accessBindings = [
  bindTool(TOOL_DEFINITIONS.reconnect_agent, {
    method: 'POST',
    path: '/agent-connections/reconnect',
    input: (_c, body) => body,
  }),

  bindTool(TOOL_DEFINITIONS.list_workspace_users, {
    method: 'GET',
    path: '/workspace-users',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.list_my_workspaces, {
    method: 'GET',
    path: '/workspaces/mine',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.list_agent_connections, {
    method: 'GET',
    path: '/agent-connections',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.disconnect_agent, {
    method: 'POST',
    path: '/agent-connections/disconnect',
    scope: 'admin',
    input: (_c, body) => body,
  }),
];
