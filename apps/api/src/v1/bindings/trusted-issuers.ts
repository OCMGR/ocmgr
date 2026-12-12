import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { badRequest } from '../../errors.js';
import { bindTool, bool, object, only } from './shared.js';
export const trustedIssuerBindings = [
  bindTool(TOOL_DEFINITIONS.list_trusted_issuers, {
    method: 'GET',
    path: '/idp/trust',
    scope: 'admin',
    input: () => ({}),
  }),
  bindTool(TOOL_DEFINITIONS.add_trusted_issuer, {
    method: 'POST',
    path: '/idp/trust',
    scope: 'admin',
    input: (_c, body) => body,
  }),
  bindTool(TOOL_DEFINITIONS.update_trusted_issuer, {
    method: 'PATCH',
    path: '/idp/trust/:id',
    provides: ['id'],
    scope: 'admin',
    input: (c, body) => ({ ...(body as object), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.remove_trusted_issuer, {
    method: 'DELETE',
    path: '/idp/trust/:id',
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
