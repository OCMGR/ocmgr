import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, decideId, int, object, only, str, unmask } from './shared.js';

export const binding35 = bindTool(TOOL_DEFINITIONS.get_review_queue, {
  method: 'GET',
  path: '/review',
  input: (c) => ({
    ...only({
      status: str(c, 'status'),
      connection: str(c, 'connection'),
      connectionId: str(c, 'connectionId'),
      connection_id: str(c, 'connection_id'),
      cursor: str(c, 'cursor'),
      sort: str(c, 'sort'),
      unmask: unmask(c),
    }),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
    ...(str(c, 'max_score') !== undefined ? { max_score: Number(str(c, 'max_score')) } : {}),
    ...(str(c, 'min_score') !== undefined ? { min_score: Number(str(c, 'min_score')) } : {}),
  }),
});

export const binding36 = bindTool(TOOL_DEFINITIONS.explain_link, {
  method: 'GET',
  path: '/members/:id/explain',
  provides: ['member_id'],
  input: (c) => ({ member_id: c.req.param('id') }),
});

export const bindingMergeMembers = bindTool(
  // ADR 0036, decision 8: a person's own merge, on the member it starts from.
  TOOL_DEFINITIONS.merge_members,
  {
    method: 'POST',
    path: '/members/:id/merge',
    provides: ['member_id'],
    input: (c, body) => ({ ...object(body, 'the request body'), member_id: c.req.param('id') }),
  },
);

export const binding37 = bindTool(TOOL_DEFINITIONS.resolve_review_item, {
  method: 'POST',
  // `:decide` rather than `/decide`: the colon-verb form says this is an
  // action on the item, not a sub-resource of it (Google's AIP-136).
  path: '/review/:id\\:decide',
  // …but Hono cannot parse that, so it registers the whole segment and the
  // suffix is stripped by `decideId`.
  honoPath: '/review/:item',
  provides: ['id'],
  input: (c, body) => ({
    ...object(body, 'the request body'),
    id: decideId(c.req.param('item')),
  }),
});

export const binding57 = bindTool(
  TOOL_DEFINITIONS.list_links, // -------------------------------------------------------------------------
  // Unmerge (ADR 0016)
  //
  // `DELETE /v1/links/{id}` undoes a merge by removing its link. The removal
  // is soft — the row keeps who removed it and why — so the method says
  // "remove this from the graph", not "erase this from the database".
  //
  // Its `reason` can come from the query string or an optional body; the query
  // wins when both supply it. Proxies may drop DELETE bodies, so the query
  // form keeps the reason available. The request log records the path template
  // rather than the query, so the reason does not enter the log line.
  //
  // The split is a POST under the member, not a second DELETE: it removes
  // several links at once and may write negative assertions, which is a thing
  // done *to* a member rather than the removal of one addressable resource.
  // -------------------------------------------------------------------------
  {
    method: 'GET',
    path: '/links',
    input: (c) => ({
      ...only({
        connection_id: str(c, 'connection_id'),
        until: str(c, 'until'),
        member_id: str(c, 'member_id'),
        created_by: str(c, 'created_by'),
        method: str(c, 'method'),
        since: str(c, 'since'),
        order: str(c, 'order'),
        cursor: str(c, 'cursor'),
      }),
      ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
      ...(str(c, 'max_confidence') !== undefined
        ? { max_confidence: Number(str(c, 'max_confidence')) }
        : {}),
      // `bool` refuses `?include_removed=1`, matching the tool instead of
      // silently treating an invalid boolean as false.
      ...(bool(c, 'include_removed') !== undefined
        ? { include_removed: bool(c, 'include_removed') }
        : {}),
    }),
  },
);

export const binding58 = bindTool(TOOL_DEFINITIONS.unmerge_link, {
  method: 'DELETE',
  path: '/links/:id',
  provides: ['link_id'],
  optionalDeleteBody: true,
  input: (c, body) => ({
    ...(body === undefined ? {} : object(body, 'the request body')),
    link_id: c.req.param('id'),
    ...only({ reason: str(c, 'reason') }),
    // `?allow_relink=true` opts out of the negative assertion an undo writes
    // by default. Absent means absent, so the tool's own default applies —
    // any other spelling is `false`, never "the safer thing by accident".
    ...(str(c, 'allow_relink') !== undefined
      ? { allow_relink: str(c, 'allow_relink') === 'true' }
      : {}),
  }),
});

export const binding59 = bindTool(TOOL_DEFINITIONS.split_identity, {
  method: 'POST',
  path: '/members/:id/split',
  provides: ['member_id'],
  input: (c, body) => ({
    ...object(body, 'the request body'),
    member_id: c.req.param('id'),
  }),
});

export const binding60 = bindTool(TOOL_DEFINITIONS.bulk_unmerge, {
  /*
   * `POST /v1/merges:bulk-undo` rather than `DELETE /v1/links?since=…`: a
   * DELETE with a filter in the query string is a request whose blast radius
   * is invisible in an access log, and this one can change how many people a
   * community has. The colon verb says it is an action taken *on* the merges,
   * which is what it is, and it takes a body — where a required `reason` and
   * a `dry_run` belong, and where a proxy will not drop them.
   *
   * `honoPath` for the same reason `POST /v1/review/{id}:decide` needs one:
   * `openApiPath` renders `\\:` back to a literal colon, and Hono is given
   * the rendered form because the escape means nothing to its router.
   */

  method: 'POST',
  path: '/merges\\:bulk-undo',
  honoPath: '/merges:bulk-undo',
  scope: 'admin',
  input: (_c, body) => object(body, 'the request body'),
});

export const binding61 = bindTool(TOOL_DEFINITIONS.undo_bulk_action, {
  /*
   * The undo of the bulk undo, addressed by the audit group rather than by
   * the merges: what is being reversed is *an action somebody took*, and its
   * id is the one every audit row of it carries.
   */

  method: 'POST',
  path: '/audit-groups/:id/undo',
  optionalBody: true,
  provides: ['group_id'],
  scope: 'admin',
  input: (c, body) => ({
    ...(body === undefined ? {} : object(body, 'the request body')),
    group_id: c.req.param('id'),
  }),
});

export const bindingClassifyNonPersonAccounts = bindTool(
  TOOL_DEFINITIONS.classify_non_person_accounts,
  {
    method: 'POST',
    path: '/non-person-accounts/classify',
    optionalBody: true,
    scope: 'admin',
    input: (_c, body) => (body === undefined ? {} : object(body, 'the request body')),
  },
);

export const bindingClearNonPersonAccount = bindTool(TOOL_DEFINITIONS.clear_non_person_account, {
  method: 'POST',
  path: '/members/:id/clear-non-person',
  optionalBody: true,
  provides: ['member_id'],
  scope: 'admin',
  input: (c, body) => ({
    ...(body === undefined ? {} : object(body, 'the request body')),
    member_id: c.req.param('id'),
  }),
});

export const bindingResolveReviewItems = bindTool(TOOL_DEFINITIONS.resolve_review_items, {
  method: 'POST',
  path: '/review\\:decide',
  honoPath: '/review:decide',
  input: (_c, body) => object(body, 'the request body'),
});

export const bindingRedactMember = bindTool(TOOL_DEFINITIONS.redact_member, {
  method: 'POST',
  path: '/members/:id/erase',
  scope: 'admin',
  provides: ['member_id'],
  input: (c, body) => ({ ...object(body, 'the request body'), member_id: c.req.param('id') }),
});
