import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool, bool, int, object, only, str } from './shared.js';

/**
 * Conversion attribution (ADR 0046). `/attribution/*` is the
 * workspace-wide view; one activity's explanation hangs off the activity it
 * explains, beside its tags.
 */
export const attributionBindings = [
  bindTool(TOOL_DEFINITIONS.get_attribution_report, {
    method: 'GET',
    path: '/attribution/report',
    input: (c) =>
      only<unknown>({
        by: str(c, 'by'),
        event_id: str(c, 'event_id'),
        since: str(c, 'since'),
        types: str(c, 'types'),
        source: str(c, 'source'),
        team: bool(c, 'team'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.list_conversion_attributions, {
    method: 'GET',
    path: '/attribution/conversions',
    input: (c) =>
      only<unknown>({
        member_id: str(c, 'member_id'),
        event_id: str(c, 'event_id'),
        link_id: str(c, 'link_id'),
        basis: str(c, 'basis'),
        since: str(c, 'since'),
        team: bool(c, 'team'),
        sort: str(c, 'sort'),
        limit: int(c, 'limit'),
        cursor: str(c, 'cursor'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.list_member_link_clicks, {
    method: 'GET',
    path: '/members/:id/link-clicks',
    provides: ['id'],
    input: (c) =>
      only<unknown>({
        id: c.req.param('id'),
        limit: int(c, 'limit'),
        cursor: str(c, 'cursor'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.explain_attribution, {
    method: 'GET',
    path: '/activity/:id/attribution',
    provides: ['id'],
    input: (c) => ({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.rebuild_attribution, {
    method: 'POST',
    path: '/attribution/rebuild',
    optionalBody: true,
    input: (_c, body) =>
      body === undefined || body === null ? {} : object(body, 'the request body'),
  }),
];
