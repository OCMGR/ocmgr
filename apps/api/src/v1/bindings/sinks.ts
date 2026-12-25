import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, int, object, only, str } from './shared.js';

export const binding120 = bindTool(
  TOOL_DEFINITIONS.list_sinks, // -------------------------------------------------------------------------
  // Sinks (ADR 0031)
  //
  // Mutations carry `scope: 'admin'` rather than the `write` their tools'
  // flags imply. A sink writes records into a system this instance does not
  // own, and `write` belongs to the `member` role. The router derives a route's
  // scope from `definition.write` unless a binding overrides it, so the binding
  // must enforce the same admin boundary as the tool and return a 403.
  //
  // The three POSTs that reach the far side (`verify`, `backfill`, `test`) are
  // worth naming out loud, because their names read like reads and they are
  // not.
  // -------------------------------------------------------------------------
  {
    method: 'GET',
    path: '/sinks',
    input: (c) => ({
      ...only({ segment: str(c, 'segment') }),
      ...only({
        window_days: int(c, 'window_days'),
        include_archived: bool(c, 'include_archived'),
      }),
      ...only({ mapping: str(c, 'mapping'), cursor: str(c, 'cursor') }),
      ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
      ...(bool(c, 'enabled') !== undefined ? { enabled: bool(c, 'enabled') } : {}),
    }),
  },
);

export const binding121 = bindTool(TOOL_DEFINITIONS.create_sink, {
  method: 'POST',
  path: '/sinks',
  status: 201,
  scope: 'admin',
  input: (_c, body) => object(body, 'the sink'),
});

export const binding122 = bindTool(TOOL_DEFINITIONS.get_sink, {
  method: 'GET',
  path: '/sinks/:id',
  provides: ['sink'],
  input: (c) => ({ sink: c.req.param('id') }),
});

export const binding123 = bindTool(TOOL_DEFINITIONS.update_sink, {
  method: 'PATCH',
  path: '/sinks/:id',
  provides: ['sink'],
  scope: 'admin',
  // The path parameter is spread after the body, so a body cannot redirect
  // the write at another sink.
  input: (c, body) => ({ ...object(body, 'the request body'), sink: c.req.param('id') }),
});

export const binding124 = bindTool(TOOL_DEFINITIONS.delete_sink, {
  method: 'POST',
  path: '/sinks/:id/delete',
  optionalBody: true,
  provides: ['sink'],
  scope: 'admin',
  input: (c) => ({ sink: c.req.param('id') }),
});

export const binding125 = bindTool(TOOL_DEFINITIONS.verify_sink, {
  method: 'POST',
  path: '/sinks/:id/verify',
  optionalBody: true,
  provides: ['sink'],
  scope: 'admin',
  input: (c) => ({ sink: c.req.param('id') }),
});

export const binding126 = bindTool(TOOL_DEFINITIONS.backfill_sink, {
  method: 'POST',
  path: '/sinks/:id/backfill',
  optionalBody: true,
  provides: ['sink'],
  scope: 'admin',
  input: (c, body) => ({
    ...(body === undefined ? {} : object(body, 'the request body')),
    sink: c.req.param('id'),
  }),
});

export const binding127 = bindTool(TOOL_DEFINITIONS.send_sink_test, {
  method: 'POST',
  path: '/sinks/:id/test',
  provides: ['sink'],
  scope: 'admin',
  input: (c, body) => ({ ...object(body, 'the member to send'), sink: c.req.param('id') }),
});

export const binding130 = bindTool(TOOL_DEFINITIONS.retry_sink_delivery, {
  method: 'POST',
  path: '/sink-deliveries/:id/retry',
  optionalBody: true,
  provides: ['delivery_id'],
  scope: 'admin',
  input: (c) => ({ delivery_id: c.req.param('id') }),
});

export const bindingCloseSinkErasure = bindTool(TOOL_DEFINITIONS.close_sink_erasure, {
  method: 'POST',
  path: '/sink-deliveries/:id/close-erasure',
  provides: ['delivery_id'],
  scope: 'admin',
  input: (c, body) => ({
    ...object(body, 'the confirmation and reason'),
    delivery_id: c.req.param('id'),
  }),
});

export const binding128 = bindTool(TOOL_DEFINITIONS.list_sink_deliveries, {
  method: 'GET',
  path: '/sink-deliveries',
  input: (c) => ({
    ...only({
      sink_id: str(c, 'sink_id'),
      member_id: str(c, 'member_id'),
      // An organisation sink's deliveries are about a derived organisation,
      // not a member. Ignoring `?organisation_id=` would return every delivery
      // in the workspace under one company's name.
      organisation_id: str(c, 'organisation_id'),
      since: str(c, 'since'),
      status: str(c, 'status'),
    }),
    ...(c.req.query('held_erasures') === 'true' ? { held_erasures: true } : {}),
    ...(c.req.query('requested_erasures') === 'true' ? { requested_erasures: true } : {}),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
    ...(int(c, 'offset') !== undefined ? { offset: int(c, 'offset') } : {}),
  }),
});

export const bindingSendToSink = bindTool(TOOL_DEFINITIONS.send_to_sink, {
  method: 'POST',
  path: '/sinks/:id/send',
  provides: ['sink'],
  scope: 'admin',
  input: (c, body) => ({ ...object(body, 'the subjects to send'), sink: c.req.param('id') }),
});

export const bindingResolveHubspotConflict = bindTool(TOOL_DEFINITIONS.resolve_hubspot_conflict, {
  method: 'POST',
  path: '/sink-deliveries/:id/resolve-hubspot-conflict',
  provides: ['delivery_id'],
  scope: 'admin',
  input: (c, body) => ({
    ...object(body, 'the reviewed recovery'),
    delivery_id: c.req.param('id'),
  }),
});
