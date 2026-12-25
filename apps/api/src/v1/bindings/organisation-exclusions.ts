import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool, int, object, only, str } from './shared.js';

export const organisationExclusionBindings = [
  bindTool(TOOL_DEFINITIONS.list_organisation_exclusions, {
    method: 'GET',
    path: '/organisations/exclusions',
    input: (c) => only({ limit: int(c, 'limit'), cursor: str(c, 'cursor') }),
  }),
  bindTool(TOOL_DEFINITIONS.exclude_organisation, {
    method: 'POST',
    path: '/organisations/:id/exclude',
    optionalBody: true,
    provides: ['id'],
    input: (c, body) => ({ ...object(body ?? {}, 'the request body'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.restore_organisation, {
    method: 'POST',
    path: '/organisations/:id/exclude/remove',
    optionalBody: true,
    provides: ['id'],
    input: (c, body) => ({ ...object(body ?? {}, 'the request body'), id: c.req.param('id') }),
  }),
];
