import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool, int, object, only, str } from './shared.js';
export const gatewayBindings = [
  bindTool(TOOL_DEFINITIONS.create_gateway_server, {
    scope: 'admin',
    method: 'POST',
    path: '/gateway-servers',
    status: 201,
    input: (_c, body) => ({ ...object(body, 'gateway request') }),
  }),
  bindTool(TOOL_DEFINITIONS.update_gateway_server, {
    scope: 'admin',
    method: 'PATCH',
    path: '/gateway-servers/:id',
    provides: ['id'],
    input: (c, body) => ({ ...object(body, 'gateway request'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.delete_gateway_server, {
    scope: 'admin',
    method: 'DELETE',
    path: '/gateway-servers/:id',
    provides: ['id'],
    input: (c) => ({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.connect_gateway_server, {
    scope: 'admin',
    method: 'POST',
    path: '/gateway-servers/:id/connect',
    optionalBody: true,
    provides: ['id'],
    input: (c) => ({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.list_gateway_servers, {
    scope: 'admin',
    method: 'GET',
    path: '/gateway-servers',
    input: (c) => only({ limit: int(c, 'limit'), cursor: str(c, 'cursor') }),
  }),
  bindTool(TOOL_DEFINITIONS.get_gateway_server, {
    scope: 'admin',
    method: 'GET',
    path: '/gateway-servers/:id',
    provides: ['id'],
    input: (c) => ({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.set_gateway_policy, {
    scope: 'admin',
    method: 'PUT',
    path: '/gateway-servers/:id/policy',
    provides: ['id'],
    input: (c, body) => ({ ...object(body, 'gateway request'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.preview_resolution, {
    scope: 'admin',
    method: 'POST',
    path: '/gateway-servers/:id/preview',
    provides: ['server'],
    input: (c, body) => ({ ...object(body, 'gateway request'), server: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.list_resolutions, {
    method: 'GET',
    path: '/resolutions',
    input: (c) =>
      only({
        limit: int(c, 'limit'),
        cursor: str(c, 'cursor'),
        server: str(c, 'server'),
        member: str(c, 'member'),
        since: str(c, 'since'),
      }),
  }),
];
