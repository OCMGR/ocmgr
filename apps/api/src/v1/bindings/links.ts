import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool, bool, int, object, only, str } from './shared.js';

/**
 * Tracked links (ADR 0046). `slug-availability` is registered before
 * `/tracked-links/:id`, so the router never reads it as a link id. Not `/links`:
 * that is `list_links`, the merges.
 */
export const linkBindings = [
  bindTool(TOOL_DEFINITIONS.check_link_slug, {
    method: 'GET',
    path: '/tracked-links/slug-availability',
    input: (c) => only({ host: str(c, 'host'), slug: str(c, 'slug'), link_id: str(c, 'link_id') }),
  }),
  bindTool(TOOL_DEFINITIONS.create_tracked_link, {
    method: 'POST',
    path: '/tracked-links',
    status: 201,
    input: (_c, body) => object(body, 'the request body'),
  }),
  bindTool(TOOL_DEFINITIONS.list_tracked_links, {
    method: 'GET',
    path: '/tracked-links',
    input: (c) =>
      only<unknown>({
        channel: str(c, 'channel'),
        campaign: str(c, 'campaign'),
        event_id: str(c, 'event_id'),
        query: str(c, 'query'),
        include_archived: bool(c, 'include_archived'),
        team: bool(c, 'team'),
        limit: int(c, 'limit'),
        cursor: str(c, 'cursor'),
      }),
  }),
  bindTool(TOOL_DEFINITIONS.get_tracked_link, {
    method: 'GET',
    path: '/tracked-links/:id',
    provides: ['id'],
    input: (c) => ({ id: c.req.param('id'), ...only({ team: bool(c, 'team') }) }),
  }),
  bindTool(TOOL_DEFINITIONS.update_tracked_link, {
    method: 'PATCH',
    path: '/tracked-links/:id',
    provides: ['id'],
    input: (c, body) => ({ ...object(body, 'the request body'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.archive_tracked_link, {
    method: 'POST',
    path: '/tracked-links/:id/archive',
    optionalBody: true,
    provides: ['id'],
    input: (c) => ({ id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.takedown_tracked_link, {
    method: 'POST',
    path: '/tracked-links/:id/takedown',
    provides: ['id'],
    input: (c, body) => ({ ...object(body, 'the request body'), id: c.req.param('id') }),
  }),
  bindTool(TOOL_DEFINITIONS.clear_link_click_suspect, {
    method: 'POST',
    path: '/tracked-links/:id/clicks/:click_id/clear-suspect',
    provides: ['id', 'click_id'],
    input: (c, body) => ({
      ...object(body, 'the request body'),
      id: c.req.param('id'),
      click_id: c.req.param('click_id'),
    }),
  }),
  bindTool(TOOL_DEFINITIONS.mint_link_recipients, {
    method: 'POST',
    path: '/tracked-links/:id/recipients',
    provides: ['id'],
    input: (c, body) => ({
      ...(body === undefined || body === null ? {} : object(body, 'the request body')),
      id: c.req.param('id'),
    }),
  }),
  bindTool(TOOL_DEFINITIONS.list_link_clicks, {
    method: 'GET',
    path: '/tracked-links/:id/clicks',
    provides: ['id'],
    input: (c) => ({
      id: c.req.param('id'),
      ...only<unknown>({
        include_bots: bool(c, 'include_bots'),
        team: bool(c, 'team'),
        via: str(c, 'via'),
        limit: int(c, 'limit'),
        cursor: str(c, 'cursor'),
      }),
    }),
  }),
  bindTool(TOOL_DEFINITIONS.get_tracked_link_qr, {
    method: 'GET',
    path: '/tracked-links/:id/qr',
    provides: ['id'],
    input: (c) => ({
      id: c.req.param('id'),
      ...only<unknown>({ format: str(c, 'format'), size: int(c, 'size'), color: str(c, 'color') }),
    }),
  }),
];
