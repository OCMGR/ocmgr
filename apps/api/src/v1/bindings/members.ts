import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import {
  activityFilterInput,
  activityInput,
  activityPageInput,
  bindTool,
  bool,
  filterTree,
  int,
  list,
  memberFilters,
  nested,
  object,
  only,
  str,
} from './shared.js';

export const binding10 = bindTool(TOOL_DEFINITIONS.list_crm_assertions, {
  method: 'GET',
  path: '/crm',
  input: (c) =>
    only({
      connectionId: str(c, 'connectionId') ?? str(c, 'connection') ?? str(c, 'connection_id'),
      memberId: str(c, 'memberId'),
      objectType: str(c, 'objectType'),
      externalId: str(c, 'externalId'),
      domain: str(c, 'domain'),
      includeData: bool(c, 'includeData'),
      unmask: str(c, 'unmask'),
      limit: int(c, 'limit'),
      cursor: str(c, 'cursor'),
    }),
});

export const binding15 = bindTool(TOOL_DEFINITIONS.add_note, {
  method: 'POST',
  path: '/notes',
  scope: 'write',
  input: (_c, body) => object(body, 'the request body'),
});

export const binding16 = bindTool(TOOL_DEFINITIONS.list_notes, {
  method: 'GET',
  path: '/notes',
  scope: 'read',
  input: (c) => ({
    targetType: c.req.query('targetType'),
    targetId: c.req.query('targetId'),
    ...(c.req.query('cursor') ? { cursor: c.req.query('cursor') } : {}),
    ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) } : {}),
  }),
});

export const binding30 = bindTool(TOOL_DEFINITIONS.search_members, {
  method: 'GET',
  path: '/members',
  input: (c) => ({
    ...only({
      query: str(c, 'query'),
      cursor: str(c, 'cursor'),
      sort: str(c, 'sort'),
      segment: str(c, 'segment'),
      segment_status: str(c, 'segment_status'),
      show_snoozed: bool(c, 'show_snoozed'),
    }),
    ...(filterTree(c) !== undefined ? { filter: filterTree(c) } : {}),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
    ...(list(c, 'include') !== undefined ? { include: list(c, 'include') } : {}),
    ...nested('filters', memberFilters(c)),
  }),
});

export const binding31 = bindTool(TOOL_DEFINITIONS.list_member_review, {
  method: 'GET',
  path: '/members/:id/review',
  provides: ['member_id'],
  input: (c) => ({
    member_id: c.req.param('id'),
    ...only({ status: str(c, 'status') }),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
  }),
});

export const binding32 = bindTool(TOOL_DEFINITIONS.get_member, {
  method: 'GET',
  path: '/members/:id',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id'), ...only({ fields: list(c, 'fields') }) }),
});

export const bindingListBusyThreads = bindTool(TOOL_DEFINITIONS.list_busy_threads, {
  method: 'GET',
  path: '/activity/threads',
  input: (c) => ({ ...activityFilterInput(c), ...activityPageInput(c) }),
});

export const bindingActivitySummary = bindTool(TOOL_DEFINITIONS.get_activity_summary, {
  method: 'GET',
  path: '/activity/summary',
  input: (c) =>
    only({
      member_id: str(c, 'member_id'),
      days: int(c, 'days'),
      until: str(c, 'until'),
      granularity: str(c, 'granularity'),
    }),
});

export const binding33 = bindTool(TOOL_DEFINITIONS.list_activity, {
  method: 'GET',
  path: '/activity',
  input: (c) => activityInput(c),
});

export const binding34 = bindTool(TOOL_DEFINITIONS.list_activity, {
  method: 'GET',
  path: '/members/:id/activity',
  alias: true,
  operationId: 'list_member_activity',
  provides: ['member_id'],
  input: (c) => activityInput(c, c.req.param('id')),
});

export const binding38 = bindTool(TOOL_DEFINITIONS.add_identity_fragment, {
  method: 'POST',
  path: '/members/:id/fragments',
  status: 201,
  provides: ['member_id'],
  bodyKey: 'fragment',
  input: (c, body) => ({ member_id: c.req.param('id'), fragment: object(body, 'the fragment') }),
});

export const bindingExportActivity = bindTool(TOOL_DEFINITIONS.export_activity, {
  method: 'GET',
  path: '/export/activity',
  scope: 'admin',
  csvAttachment: 'activity.csv',
  input: (c) => ({ ...activityFilterInput(c), ...only({ format: str(c, 'format') }) }),
});

export const binding67 = bindTool(TOOL_DEFINITIONS.export_members, {
  method: 'GET',
  path: '/export',
  csvAttachment: 'members.csv',
  input: (c) => ({
    ...only({ format: str(c, 'format') }),
    ...nested('filter', {
      ...only({
        query: str(c, 'query'),
        segment: str(c, 'segment'),
        segment_status: str(c, 'segment_status'),
        show_snoozed: bool(c, 'show_snoozed'),
      }),
      ...memberFilters(c),
      ...(filterTree(c) !== undefined ? { filter: filterTree(c) } : {}),
      // "Export selected": `member_ids=<id>,<id>` or the parameter repeated.
      ...(list(c, 'member_ids') !== undefined ? { member_ids: list(c, 'member_ids') } : {}),
    }),
  }),
});

export const binding86 = bindTool(TOOL_DEFINITIONS.enrich_member, {
  method: 'POST',
  path: '/members/:id/enrich',
  optionalBody: true,
  provides: ['id'],
  status: 202,
  input: (c, body) => ({ ...object(body ?? {}, 'the enrichment request'), id: c.req.param('id') }),
});

export const bindingEnrichBatch = bindTool(TOOL_DEFINITIONS.enrich_members, {
  method: 'POST',
  path: '/enrichment/batch',
  status: 202,
  input: (_c, body) => object(body, 'the batch enrichment request'),
});

export const bindingUpdateNote = bindTool(TOOL_DEFINITIONS.update_note, {
  method: 'PATCH',
  path: '/notes/:note_id',
  provides: ['note_id'],
  scope: 'write',
  input: (c, body) => ({ ...object(body, 'the request body'), note_id: c.req.param('note_id') }),
});
export const bindingDeleteNote = bindTool(TOOL_DEFINITIONS.delete_note, {
  method: 'DELETE',
  path: '/notes/:note_id',
  provides: ['note_id'],
  scope: 'write',
  input: (c) => ({ note_id: c.req.param('note_id'), ...only({ dry_run: bool(c, 'dry_run') }) }),
});
