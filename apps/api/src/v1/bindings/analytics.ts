import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, object, only, reportQuery, str } from './shared.js';

export const binding0 = bindTool(TOOL_DEFINITIONS.list_reports, {
  method: 'GET',
  path: '/reports',
  input: (c) => ({
    ...only({
      query: str(c, 'query'),
      tag: str(c, 'tag'),
      untagged: bool(c, 'untagged'),
      starred: bool(c, 'starred'),
      pinned: bool(c, 'pinned'),
      segment: str(c, 'segment'),
    }),
  }),
});

export const binding1 = bindTool(TOOL_DEFINITIONS.run_report, {
  method: 'GET',
  path: '/reports/:id.png',
  honoPath: '/reports/:file{[^/]+\\.png}',
  operationId: 'render_report_png',
  alias: true,
  provides: ['id'],
  responseFormat: 'png',
  input: (c) => ({ id: c.req.param('file')?.slice(0, -4), format: 'png', ...reportQuery(c) }),
});

export const binding2 = bindTool(TOOL_DEFINITIONS.run_report, {
  method: 'GET',
  path: '/reports/:id.svg',
  honoPath: '/reports/:file{[^/]+\\.svg}',
  alias: true,
  provides: ['id'],
  operationId: 'render_report_svg',
  responseFormat: 'svg',
  input: (c) => ({ id: c.req.param('file')?.slice(0, -4), format: 'svg', ...reportQuery(c) }),
});

export const binding3 = bindTool(TOOL_DEFINITIONS.get_report, {
  method: 'GET',
  path: '/reports/:id',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding4 = bindTool(TOOL_DEFINITIONS.create_report, {
  method: 'POST',
  path: '/reports',
  status: 201,
  input: (_c, body) => body,
});

export const binding5 = bindTool(TOOL_DEFINITIONS.update_report, {
  method: 'PATCH',
  path: '/reports/:id',
  provides: ['id'],
  input: (c, body) => ({ ...object(body, 'report'), id: c.req.param('id') }),
});

export const binding6 = bindTool(TOOL_DEFINITIONS.delete_report, {
  method: 'POST',
  path: '/reports/:id/delete',
  optionalBody: true,
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding7 = bindTool(TOOL_DEFINITIONS.run_report, {
  method: 'POST',
  path: '/reports/:id/run',
  provides: ['id'],
  input: (c, body) => ({ ...object(body, 'report'), id: c.req.param('id') }),
});

export const binding8 = bindTool(TOOL_DEFINITIONS.run_query, {
  method: 'POST',
  path: '/analytics/query',
  input: (_c, body) => body,
});

export const binding9 = bindTool(TOOL_DEFINITIONS.describe_analytics, {
  method: 'GET',
  path: '/analytics',
  input: () => ({}),
});

export const bindingRestoreDefaults = bindTool(TOOL_DEFINITIONS.restore_default_reports, {
  method: 'POST',
  path: '/reports/restore-defaults',
  optionalBody: true,
  input: (_c, body) => body ?? {},
});

export const bindingExplore = bindTool(TOOL_DEFINITIONS.explore, {
  method: 'POST',
  path: '/explore',
  input: (_c, body) => body,
});

export const bindingMetric = bindTool(TOOL_DEFINITIONS.get_metric, {
  method: 'POST',
  path: '/analytics/metric',
  input: (_c, body) => body,
});

export const bindingAct = bindTool(TOOL_DEFINITIONS.act, {
  method: 'POST',
  path: '/act',
  input: (_c, body) => body,
});
