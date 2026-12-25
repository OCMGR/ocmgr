import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, int, list, object, only, str } from './shared.js';

export const binding75 = bindTool(
  TOOL_DEFINITIONS.list_discovered_targets, // -------------------------------------------------------------------------
  // Routing to Slack
  //
  // The routing writes carry `scope: 'admin'` rather than the `write` their tools'
  // flags imply. A routing rule makes ocmgr post somewhere other people can
  // see, and a `member` role — which holds
  // `write` — is documented as not reaching the settings. The tools make the
  // same check on `adminEnabled`, so the two agree; this makes the refusal a
  // 403 at the door rather than an error from a handler.
  // -------------------------------------------------------------------------
  {
    // A read that leaves this database (it asks the source: Slack channels, a Luma
    // roster, Typeform forms), and the one the destination picker calls before a
    // rule is created.

    method: 'GET',
    path: '/connections/:id/discover',
    externalSideEffects: 'source discovery read',
    provides: ['connection_id'],
    input: (c) => ({
      connection_id: c.req.param('id'),
      ...only({
        resource_id: str(c, 'resource_id'),
        page_size: int(c, 'page_size'),
        page: int(c, 'page'),
        cursor: str(c, 'cursor'),
      }),
    }),
  },
);

export const binding79 = bindTool(TOOL_DEFINITIONS.list_routing_rules, {
  method: 'GET',
  path: '/routing-rules',
  input: (c) => ({
    ...only({
      segment: str(c, 'segment'),
      source: str(c, 'source'),
      cursor: str(c, 'cursor'),
      member_id: str(c, 'member_id'),
      window_days: int(c, 'window_days'),
    }),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
    ...(bool(c, 'enabled') !== undefined ? { enabled: bool(c, 'enabled') } : {}),
    ...(bool(c, 'include_deleted') !== undefined
      ? { include_deleted: bool(c, 'include_deleted') }
      : {}),
  }),
});

export const bindingGetRoutingRule = bindTool(TOOL_DEFINITIONS.get_routing_rule, {
  method: 'GET',
  path: '/routing-rules/:id',
  provides: ['rule'],
  input: (c) => ({ rule: c.req.param('id') }),
});

export const binding80 = bindTool(TOOL_DEFINITIONS.create_routing_rule, {
  method: 'POST',
  path: '/routing-rules',
  status: 201,
  scope: 'admin',
  input: (_c, body) => object(body, 'the routing rule'),
});

export const binding81 = bindTool(TOOL_DEFINITIONS.update_routing_rule, {
  method: 'PATCH',
  path: '/routing-rules/:id',
  provides: ['rule'],
  scope: 'admin',
  // The path parameter is spread after the body, so a body cannot redirect
  // the write to another rule.
  input: (c, body) => ({ ...object(body, 'the request body'), rule: c.req.param('id') }),
});

export const binding82 = bindTool(TOOL_DEFINITIONS.delete_routing_rule, {
  method: 'POST',
  path: '/routing-rules/:id/delete',
  optionalBody: true,
  provides: ['rule'],
  scope: 'admin',
  input: (c, body) => ({
    ...(body == null ? {} : object(body, 'the test message')),
    rule: c.req.param('id'),
  }),
});

export const binding83 = bindTool(TOOL_DEFINITIONS.send_routing_test, {
  method: 'POST',
  path: '/routing-rules/:id/test',
  optionalBody: true,
  provides: ['rule'],
  scope: 'admin',
  input: (c, body) => ({
    ...(body == null ? {} : object(body, 'the test message')),
    rule: c.req.param('id'),
  }),
});

export const binding84 = bindTool(TOOL_DEFINITIONS.send_routing_test, {
  /*
   * The same tool with no rule in the path: a sample card to one person, to
   * answer "can this instance reach me in Slack?" before any rule exists.
   * A second address for one capability, like `/members/{id}/activity` — not
   * a second capability, which is why it is an alias rather than a tool of
   * its own.
   */

  method: 'POST',
  path: '/routing-tests',
  alias: true,
  operationId: 'send_routing_test_to_destination',
  scope: 'admin',
  input: (_c, body) => object(body, 'the test message'),
});

export const binding85 = bindTool(
  TOOL_DEFINITIONS.send_member_card, // -------------------------------------------------------------------------
  // Outbound events (ADR 0017)
  //
  // `GET /v1/events` is the polling alternative to running Outpost at all, so
  // it is a plain `read` — a script pulling the log into a warehouse should
  // need nothing more than the key it already uses for `/v1/members`.
  //
  // `POST /v1/destinations/portal` is `admin`, and is a POST rather than a GET
  // because it *mints* something: a short-lived signed URL that can change
  // where this community's events are sent. A GET would be cached, logged in a
  // referrer, and retried by a client that thought it was idempotent.
  // -------------------------------------------------------------------------
  {
    /*
     * A card about one person, sent by hand. `admin`, like every
     * other route that makes ocmgr post somewhere other people can see —
     * and the member is in the path because that is what the send is *about*.
     */

    method: 'POST',
    path: '/members/:id/send-card',
    provides: ['member_id'],
    scope: 'admin',
    input: (c, body) => ({
      ...object(body, 'the request body'),
      member_id: c.req.param('id'),
    }),
  },
);

/*
 * One organisation's card, sent by hand. `admin`, like the
 * member card: it makes ocmgr post somewhere other people can see.
 */
export const bindingSendOrganisationCard = bindTool(TOOL_DEFINITIONS.send_organisation_card, {
  method: 'POST',
  path: '/organisations/:id/send-card',
  provides: ['id'],
  scope: 'admin',
  input: (c, body) => ({
    ...object(body, 'the request body'),
    id: c.req.param('id'),
  }),
});

export const binding129 = bindTool(TOOL_DEFINITIONS.list_routing_deliveries, {
  method: 'GET',
  path: '/routing-deliveries',
  input: (c) => ({
    ...only({
      rule_id: str(c, 'rule_id'),
      rule: str(c, 'rule'),
      member_id: str(c, 'member_id'),
      status: str(c, 'status'),
      cursor: str(c, 'cursor'),
    }),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
    ...(list(c, 'activity_ids') !== undefined ? { activity_ids: list(c, 'activity_ids') } : {}),
  }),
});

export const bindingRoutingTemplates = bindTool(TOOL_DEFINITIONS.list_routing_templates, {
  method: 'GET',
  path: '/routing-templates',
  input: () => ({}),
});
