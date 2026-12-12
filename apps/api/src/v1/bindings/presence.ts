import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, int, object, only, str } from './shared.js';

export const binding11 = bindTool(TOOL_DEFINITIONS.configure_presence, {
  method: 'POST',
  path: '/presence/sources',
  scope: 'admin',
  input: (_c, body) => object(body, 'the request body'),
});

export const binding12 = bindTool(TOOL_DEFINITIONS.push_presence, {
  method: 'POST',
  path: '/presence',
  scope: 'write',
  input: (_c, body) => object(body, 'the request body'),
});

export const binding13 = bindTool(TOOL_DEFINITIONS.sync_presence, {
  method: 'POST',
  path: '/presence/sync',
  scope: 'admin',
  input: (_c, body) => object(body, 'the request body'),
});

export const bindingSlackAnalytics = bindTool(TOOL_DEFINITIONS.import_slack_analytics, {
  method: 'POST',
  path: '/presence/slack-analytics',
  scope: 'write',
  input: (_c, body) => object(body, 'the request body'),
});

export const binding14 = bindTool(TOOL_DEFINITIONS.list_presence, {
  method: 'GET',
  path: '/presence',
  scope: 'read',
  // `bool` and `int` preserve the tool's validation: `?quiet=1` and
  // `?includeTeam=1` must be refused, not silently treated as false.
  input: (c) => ({
    ...only({
      connectionId: str(c, 'connectionId'),
      memberId: str(c, 'memberId'),
      member_id: str(c, 'member_id'),
      connection_id: str(c, 'connection_id'),
      from: str(c, 'from'),
      to: str(c, 'to'),
      quiet: bool(c, 'quiet'),
      includeTeam: bool(c, 'includeTeam'),
      minDays: int(c, 'minDays'),
      limit: int(c, 'limit'),
      cursor: str(c, 'cursor'),
      by: str(c, 'by'),
      sort: str(c, 'sort'),
    }),
  }),
});

const windowInput = (c: Parameters<typeof str>[0]) =>
  only({
    from: str(c, 'from'),
    to: str(c, 'to'),
    connectionId: str(c, 'connectionId'),
    includeTeam: bool(c, 'includeTeam'),
  });
export const bindingPresenceSummary = bindTool(TOOL_DEFINITIONS.get_presence_summary, {
  method: 'GET',
  path: '/presence/summary',
  scope: 'read',
  input: windowInput,
});
export const bindingPresenceExport = bindTool(TOOL_DEFINITIONS.export_presence, {
  method: 'GET',
  path: '/presence/export',
  scope: 'admin',
  csvFile: 'presence.csv',
  input: windowInput,
});
