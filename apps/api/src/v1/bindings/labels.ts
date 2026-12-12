import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, int, list, object, only, str } from './shared.js';

export const binding39 = bindTool(
  TOOL_DEFINITIONS.list_tags, // -------------------------------------------------------------------------
  // Tags, segments and custom fields (ADR 0023)
  //
  // The member-scoped writes take the member in the path and the label in the
  // body, which is the REST shape of "do this to that person". The undoing
  // halves are sub-paths (`/tags/{id}/delete`, `/segments/{id}/members/remove`)
  // rather than colon-verb paths, which are awkward in shells, clients and
  // routers. These operations remove graph associations without erasing history.
  // -------------------------------------------------------------------------
  {
    method: 'GET',
    path: '/tags',
    input: (c) => ({
      ...only({
        query: str(c, 'query'),
        cursor: str(c, 'cursor'),
        include_archived: bool(c, 'include_archived'),
      }),
      ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
      // `bool` refuses `?include_deleted=1` instead of silently treating it
      // as false and hiding deleted tags.
      ...(bool(c, 'include_deleted') !== undefined
        ? { include_deleted: bool(c, 'include_deleted') }
        : {}),
    }),
  },
);

export const binding40 = bindTool(TOOL_DEFINITIONS.create_tag, {
  method: 'POST',
  path: '/tags',
  status: 201,
  input: (_c, body) => object(body, 'the tag'),
});

export const bindingUpdateTag = bindTool(
  // PATCH, as a partial update of the tag: name, description, or both.
  TOOL_DEFINITIONS.update_tag,
  {
    method: 'PATCH',
    path: '/tags/:id',
    provides: ['tag'],
    input: (c, body) => ({ ...object(body, 'the request body'), tag: c.req.param('id') }),
  },
);

export const binding41 = bindTool(TOOL_DEFINITIONS.delete_tag, {
  method: 'POST',
  path: '/tags/:id/delete',
  provides: ['tag'],
  input: (c, body) => ({ ...object(body, 'the request body'), tag: c.req.param('id') }),
});

export const binding42 = bindTool(TOOL_DEFINITIONS.tag_member, {
  method: 'POST',
  path: '/members/:id/tags',
  status: 201,
  provides: ['member_id'],
  input: (c, body) => ({
    ...object(body, 'the request body'),
    member_id: c.req.param('id'),
  }),
});

export const bindingTagMembers = bindTool(
  TOOL_DEFINITIONS.tag_members /*
   * The bulk tag write (ADR 0036, decision 5): the tag in the path and the
   * people in the body — "these members, under this tag" — with `remove`
   * saying which way. A POST like its single-member siblings, and never a
   * DELETE, because nothing is destroyed.
   */,
  {
    method: 'POST',
    path: '/tags/:id/members',
    provides: ['tag'],
    input: (c, body) => ({ ...object(body, 'the request body'), tag: c.req.param('id') }),
  },
);

export const binding43 = bindTool(TOOL_DEFINITIONS.untag_member, {
  method: 'POST',
  path: '/members/:id/tags/remove',
  provides: ['member_id'],
  input: (c, body) => ({
    ...object(body, 'the request body'),
    member_id: c.req.param('id'),
  }),
});

export const binding54 = bindTool(TOOL_DEFINITIONS.list_custom_fields, {
  method: 'GET',
  path: '/custom-fields',
  input: (c) =>
    only({
      entity_type: str(c, 'entity_type'),
      subject: str(c, 'subject'),
      include_archived: bool(c, 'include_archived'),
    }),
});

export const binding55 = bindTool(TOOL_DEFINITIONS.set_custom_field, {
  method: 'POST',
  path: '/members/:id/custom-fields',
  provides: ['member_id'],
  input: (c, body) => ({
    ...object(body, 'the request body'),
    member_id: c.req.param('id'),
  }),
});

export const bindingTagActivity = bindTool(TOOL_DEFINITIONS.tag_activity, {
  method: 'POST',
  path: '/activity/:event_id/tags',
  provides: ['event_id'],
  input: (c, body) => ({ ...object(body, 'the request body'), event_id: c.req.param('event_id') }),
});
export const bindingUntagActivity = bindTool(TOOL_DEFINITIONS.untag_activity, {
  method: 'DELETE',
  path: '/activity/:event_id/tags/:tag',
  provides: ['event_id', 'tag'],
  input: (c) => ({
    event_id: c.req.param('event_id'),
    tag: c.req.param('tag'),
    ...only({ also: list(c, 'also') }),
  }),
});

export const bindingOrganisationCustomField = bindTool(
  TOOL_DEFINITIONS.set_organisation_custom_field,
  {
    method: 'POST',
    path: '/organisations/:id/custom-fields',
    provides: ['organisation'],
    input: (c, body) => ({ ...object(body, 'the request body'), organisation: c.req.param('id') }),
  },
);

export const bindingArchiveCustomField = bindTool(TOOL_DEFINITIONS.archive_custom_field, {
  method: 'POST',
  path: '/custom-fields/archive',
  input: (_c, body) => object(body, 'the request body'),
});

export const bindingUpdateCustomField = bindTool(TOOL_DEFINITIONS.update_custom_field, {
  method: 'PATCH',
  path: '/custom-fields/:field',
  provides: ['field'],
  input: (c, body) => ({ ...object(body, 'the request body'), field: c.req.param('field') }),
});
