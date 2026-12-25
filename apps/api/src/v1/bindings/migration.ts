import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, int, object, str } from './shared.js';

export const binding88 = bindTool(TOOL_DEFINITIONS.inspect_migration, {
  method: 'POST',
  path: '/migrations/inspect',
  scope: 'admin',
  input: (_c, body) => body,
});

export const binding89 = bindTool(TOOL_DEFINITIONS.start_migration, {
  method: 'POST',
  path: '/migrations',
  scope: 'admin',
  input: (_c, body) => body,
});

export const binding90 = bindTool(TOOL_DEFINITIONS.get_migration_status, {
  method: 'GET',
  path: '/migrations/:id',
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding91 = bindTool(TOOL_DEFINITIONS.resume_migration, {
  method: 'POST',
  path: '/migrations/:id/resume',
  optionalBody: true,
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding92 = bindTool(TOOL_DEFINITIONS.cancel_migration, {
  method: 'POST',
  path: '/migrations/:id/cancel',
  optionalBody: true,
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding93 = bindTool(TOOL_DEFINITIONS.get_migration_report, {
  method: 'GET',
  path: '/migrations/:id/report',
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding94 = bindTool(TOOL_DEFINITIONS.stage_migration_page, {
  method: 'POST',
  path: '/migrations/:id/pages',
  scope: 'admin',
  provides: ['id'],
  input: (c, body) => ({ ...object(body, 'the request body'), id: c.req.param('id') }),
});

export const binding95 = bindTool(TOOL_DEFINITIONS.list_migration_records, {
  method: 'GET',
  path: '/migrations/:id/records',
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({
    id: c.req.param('id'),
    dataset: str(c, 'dataset'),
    cursor: str(c, 'cursor'),
    limit: int(c, 'limit'),
    includeData: bool(c, 'includeData'),
  }),
});

export const binding96 = bindTool(TOOL_DEFINITIONS.run_migration_page, {
  method: 'POST',
  path: '/migrations/:id/run',
  optionalBody: true,
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding97 = bindTool(TOOL_DEFINITIONS.cutover_migration, {
  method: 'POST',
  path: '/migrations/:id/cutover',
  scope: 'admin',
  provides: ['id'],
  input: (c, body) => ({ ...object(body ?? {}, 'the request body'), id: c.req.param('id') }),
});
