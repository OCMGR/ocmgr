import { TOOL_DEFINITIONS } from '@ocmgr/mcp';

import { bindTool, bool, int, object, only, str } from './shared.js';

export const binding104 = bindTool(TOOL_DEFINITIONS.list_events, {
  method: 'GET',
  path: '/events',
  input: (c) => ({
    ...only({
      deliveries: bool(c, 'deliveries'),
      summary: bool(c, 'summary'),
      topic: str(c, 'topic'),
      topic_prefix: str(c, 'topic_prefix'),
      status: str(c, 'status'),
      since: str(c, 'since'),
      cursor: str(c, 'cursor'),
      after: str(c, 'after'),
    }),
    ...(int(c, 'limit') !== undefined ? { limit: int(c, 'limit') } : {}),
  }),
});

export const binding105 = bindTool(TOOL_DEFINITIONS.list_event_topics, {
  method: 'GET',
  path: '/events/topics',
  input: () => ({}),
});

export const bindingStartEventDelivery = bindTool(TOOL_DEFINITIONS.start_event_delivery, {
  method: 'POST',
  path: '/events/delivery/start',
  optionalBody: true,
  scope: 'admin',
  input: (_c, body) => TOOL_DEFINITIONS.start_event_delivery.input.parse(body ?? {}),
});

export const binding106 = bindTool(TOOL_DEFINITIONS.publish_events, {
  method: 'POST',
  path: '/events/publish',
  optionalBody: true,
  scope: 'admin',
  input: (_c, body) => (body === undefined ? {} : object(body, 'the request body')),
});

export const binding107 = bindTool(TOOL_DEFINITIONS.list_destination_types, {
  method: 'GET',
  path: '/destinations/types',
  input: () => ({}),
});

export const binding108 = bindTool(TOOL_DEFINITIONS.get_destination, {
  method: 'GET',
  path: '/destinations/:id',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding109 = bindTool(TOOL_DEFINITIONS.create_destination, {
  method: 'POST',
  path: '/destinations',
  scope: 'admin',
  input: (_c, body) => ({ ...object(body ?? {}, 'the request body') }),
});

export const binding110 = bindTool(TOOL_DEFINITIONS.update_destination, {
  method: 'PATCH',
  path: '/destinations/:id',
  scope: 'admin',
  provides: ['id'],
  input: (c, body) => ({ ...object(body ?? {}, 'the request body'), id: c.req.param('id') }),
});

export const binding111 = bindTool(TOOL_DEFINITIONS.delete_destination, {
  method: 'DELETE',
  path: '/destinations/:id',
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding112 = bindTool(TOOL_DEFINITIONS.enable_destination, {
  method: 'POST',
  path: '/destinations/:id/enable',
  optionalBody: true,
  scope: 'admin',
  provides: ['id'],
  input: (c, body) => ({ ...object(body ?? {}, 'the request body'), id: c.req.param('id') }),
});

export const binding113 = bindTool(TOOL_DEFINITIONS.disable_destination, {
  method: 'POST',
  path: '/destinations/:id/disable',
  optionalBody: true,
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const binding114 = bindTool(TOOL_DEFINITIONS.rotate_destination_secret, {
  method: 'POST',
  path: '/destinations/:id/rotate-secret',
  optionalBody: true,
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});

export const outboxBinding = bindTool(TOOL_DEFINITIONS.list_outbox_deliveries, {
  method: 'GET',
  path: '/events/outbox',
  input: (c) =>
    only({
      workflow: str(c, 'workflow'),
      attention: str(c, 'attention'),
      id: str(c, 'id'),
      destinationId: str(c, 'destinationId'),
      channel: str(c, 'channel'),
      eventId: str(c, 'eventId'),
      topic: str(c, 'topic'),
      status: str(c, 'status'),
      since: str(c, 'since'),
      until: str(c, 'until'),
      cursor: str(c, 'cursor'),
      limit: int(c, 'limit'),
    }),
});

export const binding115 = bindTool(TOOL_DEFINITIONS.list_delivery_attempts, {
  method: 'GET',
  path: '/events/attempts',
  input: (c) =>
    only({
      destinationId: str(c, 'destinationId'),
      since: str(c, 'since'),
      eventId: str(c, 'eventId'),
      status: str(c, 'status'),
      cursor: str(c, 'cursor'),
    }),
});

export const binding116 = bindTool(TOOL_DEFINITIONS.get_delivery_attempt, {
  method: 'GET',
  path: '/events/attempts/:id',
  provides: ['id'],
  input: (c) => only({ id: c.req.param('id'), destinationId: str(c, 'destinationId') }),
});

export const binding117 = bindTool(TOOL_DEFINITIONS.retry_event_delivery, {
  method: 'POST',
  path: '/events/:eventId/retry',
  scope: 'admin',
  provides: ['eventId'],
  input: (c, body) => ({
    ...object(body ?? {}, 'the request body'),
    eventId: c.req.param('eventId'),
  }),
});

export const binding118 = bindTool(TOOL_DEFINITIONS.list_destinations, {
  method: 'GET',
  path: '/destinations',
  input: (c) => only({ window_days: int(c, 'window_days') }),
});

export const binding119 = bindTool(TOOL_DEFINITIONS.create_destinations_portal, {
  method: 'POST',
  path: '/destinations/portal',
  optionalBody: true,
  scope: 'admin',
  input: (_c, body) => (body === undefined ? {} : object(body, 'the request body')),
});

export const bindingEventTriggers = bindTool(TOOL_DEFINITIONS.list_event_triggers, {
  method: 'GET',
  path: '/events/subscriptions/triggers',
  input: () => ({}),
});
export const bindingEventSubscriptions = bindTool(TOOL_DEFINITIONS.list_event_subscriptions, {
  method: 'GET',
  path: '/events/subscriptions',
  input: (c) => only({ all: bool(c, 'all') }),
});
export const bindingCancelEventSubscription = bindTool(TOOL_DEFINITIONS.cancel_event_subscription, {
  method: 'DELETE',
  path: '/events/subscriptions/:id',
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id'), ...only({ dry_run: bool(c, 'dry_run') }) }),
});

export const bindingEventContext = bindTool(TOOL_DEFINITIONS.get_event_context, {
  method: 'GET',
  path: '/events/context/:eventId',
  provides: ['eventId'],
  input: (c) => ({ eventId: c.req.param('eventId') }),
});

export const bindingDestinationVolume = bindTool(TOOL_DEFINITIONS.get_destination_volume, {
  method: 'POST',
  path: '/destinations/volume',
  input: (_c, body) => object(body ?? {}, 'the request body'),
});
/*
 * One member sent to a Claude routine by hand: `admin`, like the destination
 * test beside it, because it starts a real run on somebody's Claude plan. The
 * member is in the path for the Slack card's reason: it is what the send is about.
 */
export const bindingSendMemberToAgent = bindTool(TOOL_DEFINITIONS.send_member_to_agent, {
  method: 'POST',
  path: '/members/:id/send-agent',
  provides: ['member_id'],
  scope: 'admin',
  input: (c, body) => ({
    ...object(body, 'the request body'),
    member_id: c.req.param('id'),
  }),
});
/*
 * One organisation sent to a routine or the caller's own organisation.sent
 * subscription by hand: `admin`, for the member send's reason. The
 * organisation is in the path, by id or key, because it is what the send is about.
 */
export const bindingSendOrganisationToAgent = bindTool(
  TOOL_DEFINITIONS.send_organisation_to_agent,
  {
    method: 'POST',
    path: '/organisations/:id/send-agent',
    provides: ['id'],
    scope: 'admin',
    input: (c, body) => ({
      ...object(body, 'the request body'),
      id: c.req.param('id'),
    }),
  },
);
export const bindingDestinationTest = bindTool(TOOL_DEFINITIONS.send_destination_test, {
  method: 'POST',
  path: '/destinations/:id/test',
  optionalBody: true,
  scope: 'admin',
  provides: ['id'],
  input: (c) => ({ id: c.req.param('id') }),
});
