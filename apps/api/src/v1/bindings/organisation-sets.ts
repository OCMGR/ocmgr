import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool, bool, int, object, only, str } from './shared.js';

export const organisationSetBindings = [
  bindTool(TOOL_DEFINITIONS.list_organisation_sets, {
    method: 'GET',
    path: '/organisation-sets',
    input: (c) =>
      only({
        cursor: str(c, 'cursor'),
        limit: int(c, 'limit'),
        include_archived: bool(c, 'include_archived'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.preview_organisation_set, {
    method: 'POST',
    path: '/organisation-sets/preview',
    input: (_c, body) => object(body, 'the preview'),
  }),
  bindTool(TOOL_DEFINITIONS.create_organisation_set, {
    method: 'POST',
    path: '/organisation-sets',
    status: 201,
    input: (_c, body) => object(body, 'the organisation set'),
  }),
  bindTool(TOOL_DEFINITIONS.get_organisation_set, {
    method: 'GET',
    path: '/organisation-sets/:id',
    provides: ['id'],
    input: (c) => ({
      id: c.req.param('id'),
      ...only({
        cursor: str(c, 'cursor'),
        limit: int(c, 'limit'),
        include_archived: bool(c, 'include_archived'),
      }),
    }),
  }),
  bindTool(TOOL_DEFINITIONS.update_organisation_set, {
    method: 'PATCH',
    path: '/organisation-sets/:id',
    provides: ['id'],
    input: (c, body) => ({ ...object(body, 'the update'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.delete_organisation_set, {
    method: 'DELETE',
    path: '/organisation-sets/:id',
    provides: ['id'],
    input: (c) => ({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.refresh_organisation_set, {
    method: 'POST',
    path: '/organisation-sets/:id/refresh',
    optionalBody: true,
    provides: ['id'],
    input: (c) => ({ id: c.req.param('id') }),
  }),
];
