import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, int, object, only, str } from './shared.js';

export const binding19 = bindTool(TOOL_DEFINITIONS.run_backfill, {
  method: 'POST',
  path: '/connections/:id/backfill',
  optionalBody: true,
  provides: ['id'],
  status: 202,
  input: (c, body) => ({ ...object(body ?? {}, 'the request body'), id: c.req.param('id') }),
});

export const binding21 = bindTool(TOOL_DEFINITIONS.verify_connection, {
  method: 'POST',
  path: '/connections/:id/verify',
  optionalBody: true,
  provides: ['id'],
  input: (c, body) => ({ ...object(body ?? {}, 'the request body'), id: c.req.param('id') }),
});

export const binding25 = bindTool(TOOL_DEFINITIONS.create_connection, {
  method: 'POST',
  path: '/connections',
  scope: 'admin',
  status: 201,
  input: (_c, body) => body,
});

export const binding26 = bindTool(TOOL_DEFINITIONS.connect_connection, {
  method: 'POST',
  path: '/connections/:id/connect',
  optionalBody: true,
  scope: 'admin',
  provides: ['id'],
  input: (c, body) => ({ ...object(body ?? {}, 'the request body'), id: c.req.param('id') }),
});

export const binding27 = bindTool(TOOL_DEFINITIONS.prepare_connection_webhook, {
  method: 'POST',
  path: '/connections/:id/webhook',
  optionalBody: true,
  scope: 'admin',
  provides: ['id'],
  input: (c, body) => ({ ...object(body ?? {}, 'the request body'), id: c.req.param('id') }),
});

export const binding28 = bindTool(TOOL_DEFINITIONS.get_connection, {
  method: 'GET',
  path: '/connections/:id',
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding56 = bindTool(TOOL_DEFINITIONS.update_connection, {
  // PATCH, not POST: this is a partial update of a resource, and the tool's
  // own default is a merge. `replace` in the body is the whole-resource form,
  // which is a PUT in spirit but not a second route — one address, and the
  // body says which of the two it is.

  scope: 'admin',
  method: 'PATCH',
  path: '/connections/:id',
  provides: ['id'],
  input: (c, body) => ({ ...object(body, 'the request body'), id: c.req.param('id') }),
});

export const binding65 = bindTool(TOOL_DEFINITIONS.list_connections, {
  method: 'GET',
  path: '/connections',
  input: () => ({}),
});

export const bindingConnectionStats = bindTool(TOOL_DEFINITIONS.get_connection_stats, {
  method: 'GET',
  path: '/connections/:id/stats',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const bindingConnectionRuns = bindTool(TOOL_DEFINITIONS.list_connection_runs, {
  method: 'GET',
  path: '/connections/:id/runs',
  provides: ['id'],
  input: (c) => ({
    id: c.req.param('id'),
    ...only({ limit: int(c, 'limit'), cursor: str(c, 'cursor') }),
  }),
});

export const binding87 = bindTool(TOOL_DEFINITIONS.list_pieces, {
  method: 'GET',
  path: '/pieces',
  scope: 'admin',
  input: () => ({}),
});

export const binding99 = bindTool(TOOL_DEFINITIONS.get_enrichment_usage, {
  method: 'GET',
  path: '/enrichment/usage',
  input: () => ({}),
});

export const binding100 = bindTool(TOOL_DEFINITIONS.list_inbound, {
  method: 'GET',
  path: '/inbound',
  input: (c) => ({
    ...only({
      connection: str(c, 'connection'),
      status: str(c, 'status'),
      since: str(c, 'since'),
      cursor: str(c, 'cursor'),
    }),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
  }),
});

export const binding101 = bindTool(TOOL_DEFINITIONS.get_inbound_event, {
  method: 'GET',
  path: '/inbound/:id',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding102 = bindTool(TOOL_DEFINITIONS.replay_inbound, {
  method: 'POST',
  path: '/inbound/:id/replay',
  optionalBody: true,
  provides: ['id'],
  status: 202,
  input: (c, body) => ({ ...object(body ?? {}, 'the replay request'), id: c.req.param('id') }),
});

export const binding103 = bindTool(TOOL_DEFINITIONS.push_source_data, {
  method: 'POST',
  path: '/sources/:id/push',
  provides: ['id'],
  bodyKey: 'payload',
  status: 202,
  // The body is the payload, so whether it is live rides in the query string
  // (`?live=true`), as OpenAPI documents it.
  input: (c, body) => ({
    id: c.req.param('id'),
    payload: body,
    ...only({ live: bool(c, 'live') }),
  }),
});

export const bindingCsvUpload = bindTool(TOOL_DEFINITIONS.import_csv_batch, {
  method: 'POST',
  path: '/connections/:id/csv-upload',
  scope: 'admin',
  status: 202,
  provides: ['id'],
  input: (c, body) => ({ ...object(body, 'the request body'), id: c.req.param('id') }),
});

export const bindingCsvProposal = bindTool(TOOL_DEFINITIONS.propose_csv_mapping, {
  method: 'POST',
  path: '/csv/propose',
  input: (_c, body) => body,
});

export const bindingSlackExport = bindTool(TOOL_DEFINITIONS.import_slack_export_batch, {
  method: 'POST',
  path: '/connections/:id/slack-export',
  scope: 'admin',
  status: 202,
  provides: ['id'],
  input: (c, body) => ({ ...object(body, 'the request body'), id: c.req.param('id') }),
});

export const bindingVerifyConnections = bindTool(TOOL_DEFINITIONS.verify_connections, {
  method: 'POST',
  path: '/connections/verify',
  optionalBody: true,
  input: (_c, body) => object(body ?? {}, 'the verification request'),
});

export const bindingGitHubRedeliver = bindTool(TOOL_DEFINITIONS.github_redeliver_failed, {
  method: 'POST',
  path: '/connections/:id/github-redeliver',
  scope: 'admin',
  provides: ['id'],
  input: (c, body) => ({ ...object(body ?? {}, 'the request body'), id: c.req.param('id') }),
});
