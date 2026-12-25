import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { badRequest } from '../../errors.js';
import { bindTool, bool, object, only } from './shared.js';
export const enterpriseClientBindings = [
  bindTool(TOOL_DEFINITIONS.list_enterprise_clients, {
    method: 'GET',
    path: '/idp/clients',
    scope: 'admin',
    input: (c) => only({ id: c.req.query('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.list_enterprise_clients, {
    method: 'GET',
    path: '/idp/clients/:id',
    scope: 'admin',
    provides: ['id'],
    alias: true,
    operationId: 'get_enterprise_client',
    input: (c) => ({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.rotate_enterprise_client_secret, {
    method: 'POST',
    path: '/idp/clients/:id/rotate-secret',
    optionalBody: true,
    scope: 'admin',
    provides: ['id'],
    input: (c, body) => ({ ...(body as object), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.add_enterprise_client, {
    method: 'POST',
    path: '/idp/clients',
    scope: 'admin',
    input: (_c, body) => body,
  }),
  bindTool(TOOL_DEFINITIONS.update_enterprise_client, {
    method: 'PATCH',
    path: '/idp/clients/:id',
    provides: ['id'],
    scope: 'admin',
    input: (c, body) => ({ ...(body as object), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.remove_enterprise_client, {
    method: 'DELETE',
    path: '/idp/clients/:id',
    provides: ['id'],
    scope: 'admin',
    optionalDeleteBody: true,
    input: (c, body) => {
      const options = body === undefined ? {} : object(body, 'the request body');
      const dryRun = bool(c, 'dry_run');
      if (dryRun !== undefined && options.dry_run !== undefined && options.dry_run !== dryRun)
        throw badRequest('The dry_run query and body values must agree.');
      return { ...options, ...only({ dry_run: dryRun }), id: c.req.param('id') };
    },
  }),
];
