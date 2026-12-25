import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, int, list, object, only, str } from './shared.js';

export const binding17 = bindTool(TOOL_DEFINITIONS.set_segment_member_status, {
  method: 'POST',
  path: '/segments/:segment/members/:memberId/status',
  scope: 'write',
  provides: ['segment', 'memberId'],
  input: (c, body) => ({
    ...object(body, 'the request body'),
    segment: c.req.param('segment'),
    memberId: c.req.param('memberId'),
  }),
});

export const bindingSetSegmentMemberStatusBulk = bindTool(
  TOOL_DEFINITIONS.set_segment_member_status /*
   * The bulk form (ADR 0036, decision 6): the action bar's "Set status" on a
   * selection. The same tool as the single address above it — the members
   * in the body rather than one in the path — so it is an alias, not a
   * second capability.
   */,
  {
    method: 'POST',
    path: '/segments/:segment/members/status',
    alias: true,
    operationId: 'set_segment_members_status',
    scope: 'write',
    provides: ['segment'],
    input: (c, body) => ({
      ...object(body, 'the request body'),
      segment: c.req.param('segment'),
    }),
  },
);

export const binding18 = bindTool(TOOL_DEFINITIONS.get_segment_member_status, {
  method: 'GET',
  path: '/segments/:segment/members/:memberId/status',
  scope: 'read',
  provides: ['segment', 'memberId'],
  input: (c) => ({ segment: c.req.param('segment'), memberId: c.req.param('memberId') }),
});

export const binding44 = bindTool(TOOL_DEFINITIONS.list_segments, {
  method: 'GET',
  path: '/segments',
  input: (c) => ({
    ...only({ query: str(c, 'query'), cursor: str(c, 'cursor'), pinned: bool(c, 'pinned') }),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
  }),
});

export const binding45 = bindTool(TOOL_DEFINITIONS.create_segment, {
  method: 'POST',
  path: '/segments',
  status: 201,
  reuseStatus: 200,
  input: (_c, body) => object(body, 'the segment'),
});

export const binding46 = bindTool(
  TOOL_DEFINITIONS.list_segment_fields /*
   * Before `/segments/:id`, because `fields` and `preview` are literal path
   * segments and a parameter route registered first would swallow them —
   * `GET /v1/segments/fields` would arrive at `segment_status` looking for a
   * segment called "fields" and 404 with a message about a segment nobody
   * named. Hono resolves static before dynamic in its own router, and the order
   * here says so anyway, because this list is also what OpenAPI and the parity
   * table are read off.
   */,
  {
    method: 'GET',
    path: '/segments/fields',
    input: (c) => only({ group: str(c, 'group') }),
  },
);

export const binding47 = bindTool(TOOL_DEFINITIONS.preview_segment, {
  method: 'POST',
  path: '/segments/preview',
  /*
   * A POST that reads. The filter is a tree — nested objects and arrays —
   * and there is no honest way to put one in a query string, so the body
   * carries it and the tool's `write: false` keeps the scope at `read`.
   */
  input: (_c, body) => object(body, 'the request body'),
});

export const binding48 = bindTool(TOOL_DEFINITIONS.segment_status, {
  method: 'GET',
  path: '/segments/:id',
  provides: ['segment'],
  input: (c) => ({ segment: c.req.param('id') }),
});

export const binding49 = bindTool(TOOL_DEFINITIONS.update_segment, {
  method: 'PATCH',
  path: '/segments/:id',
  provides: ['segment'],
  input: (c, body) => ({ ...object(body, 'the request body'), segment: c.req.param('id') }),
});

export const binding50 = bindTool(TOOL_DEFINITIONS.segment_history, {
  method: 'GET',
  path: '/segments/:id/history',
  provides: ['segment'],
  input: (c) => ({
    segment: c.req.param('id'),
    ...only({ since: str(c, 'since'), cursor: str(c, 'cursor'), direction: str(c, 'direction') }),
    ...(list(c, 'include') !== undefined ? { include: list(c, 'include') } : {}),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
  }),
});

export const binding51 = bindTool(TOOL_DEFINITIONS.refresh_segment, {
  method: 'POST',
  path: '/segments/:id/refresh',
  optionalBody: true,
  provides: ['segment'],
  input: (c) => ({ segment: c.req.param('id') }),
});

export const binding52 = bindTool(TOOL_DEFINITIONS.add_to_segment, {
  method: 'POST',
  path: '/segments/:id/members',
  status: 201,
  provides: ['segment'],
  input: (c, body) => ({ ...object(body, 'the request body'), segment: c.req.param('id') }),
});

export const binding53 = bindTool(TOOL_DEFINITIONS.remove_from_segment, {
  method: 'POST',
  path: '/segments/:id/members/remove',
  provides: ['segment'],
  input: (c, body) => ({ ...object(body, 'the request body'), segment: c.req.param('id') }),
});
