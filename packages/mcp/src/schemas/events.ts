import { DeliveryStats, DeliveryWindowDays } from '@ocmgr/core';
import { DestinationViewSchema, EventBacklog, EventStatus, TOPICS } from '@ocmgr/events';

import { z } from 'zod';

// ---------------------------------------------------------------------------
// Outbound events (ADR 0017)
// ---------------------------------------------------------------------------

export const EventTopic = z
  .string()
  .describe('A topic from the catalogue, e.g. "member.merged". list_event_topics has the list.');

export const OutboundEventView = z.object({
  deliverySummary: z.object({ count: z.number().nullable(), complete: z.boolean() }).optional(),
  id: z
    .string()
    .describe(
      'The event id, which is also the idempotency key it was published to the delivery service under. The same id will never arrive twice at a destination.',
    ),
  topic: EventTopic,
  payload: z
    .record(z.string(), z.unknown())
    .describe(
      'Exactly the body a subscriber receives. Ids and shapes; email addresses, profile URLs, avatar URLs and city and country only when the workspace has turned events_include_personal_data on, and never message text (ADR 0007).',
    ),
  occurredAt: z
    .string()
    .describe(
      'ISO 8601. When the change happened, not when it was recorded: an activity carries its source’s own time, so an event recorded now can say an hour ago. Never poll on it; use position.',
    ),
  position: z
    .string()
    .describe(
      'Where the event sits in the log, in the order the log was committed in. Opaque. Remember the last one you processed and pass it as after next time to get everything recorded since, none skipped and none twice.',
    ),
  publishedAt: z.string().optional().describe('ISO 8601. When the delivery service accepted it.'),
  attempts: z.int().describe('Publish attempts so far, including one in flight.'),
  lastError: z
    .string()
    .optional()
    .describe('Why publication failed or why the event was left unpublished. Never a credential.'),
  status: EventStatus.describe(
    '`unpublished` — recorded before delivery was switched on; explicit since replay required. `pending` — recorded, not yet sent. `published` — the delivery service has it, and per-destination delivery is its business from there. `failed` — the last attempt failed and the reason is on the row.',
  ),
});

export const ListEventsInput = z
  .strictObject({
    deliveries: z
      .boolean()
      .optional()
      .describe(
        'Include visible receipt counts. Counts may be incomplete while delivery records arrive or after expiry.',
      ),
    summary: z
      .boolean()
      .optional()
      .describe(
        'Include a workspace-wide publication backlog, independent of these filters. Omitted by default.',
      ),
    topic: z
      .enum(TOPICS as [string, ...string[]])
      .optional()
      .describe('Only this catalogue topic; not with topic_prefix.'),
    topic_prefix: z
      .string()
      .min(1)
      .max(250)
      .optional()
      .describe('Literal topic prefix, e.g. segment.; not with topic.'),
    status: EventStatus.optional(),
    since: z
      .string()
      .optional()
      .describe(
        'ISO 8601. A filter: events that occurred *after* this instant. Not a polling cursor — an event can be recorded after a poll with an earlier occurredAt; poll with after.',
      ),
    limit: z.int().min(1).max(500).optional().describe('Default 50, max 500.'),
    cursor: z
      .string()
      .optional()
      .describe('Newest first: from a previous newest-first page’s nextCursor.'),
    after: z
      .string()
      .optional()
      .describe(
        'Oldest first: everything recorded after this position — an event’s position, a previous oldest-first page’s nextCursor, or 0 for the start of the log. The polling read. Not with cursor.',
      ),
  })
  .refine((input) => input.topic === undefined || input.topic_prefix === undefined, {
    message: 'topic and topic_prefix are mutually exclusive; pass one',
    path: ['topic_prefix'],
  });

export const StartEventDeliveryInput = z.strictObject({});
export const StartEventDeliveryOutput = z.object({
  configured: z.boolean().describe('Whether this instance has a delivery service configured.'),
  ok: z.boolean().describe('Whether the delivery service answered successfully.'),
  eventsDeliverySince: z.iso
    .datetime()
    .nullable()
    .describe(
      'Immutable workspace automatic delivery boundary; existing values are returned unchanged.',
    ),
  detail: z
    .string()
    .optional()
    .describe('Safe delivery health detail; never credentials or response bodies.'),
});

export const ListEventsOutput = z.object({
  summary: EventBacklog.extend({
    configured: z
      .boolean()
      .describe(
        'Delivery is configured, not a live health probe or a guarantee a worker is running.',
      ),
  }).optional(),
  eventsDeliverySince: z
    .string()
    .nullable()
    .describe(
      'Immutable boundary: events recorded at or after it are published automatically. The first successful delivery probe, or the workspace’s creation when it was created later or was already publishing.',
    ),
  events: z.array(OutboundEventView),
  nextCursor: z
    .string()
    .optional()
    .describe(
      'Absent on the last page. Pass it back as cursor (newest first) or after (oldest first), whichever this page was read with.',
    ),
});

export const PublishEventsInput = z.strictObject({
  through_position: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Pass the dry run’s throughPosition to include only commits through that position. Omit event_id.',
    ),
  since: z.iso
    .datetime({ offset: true })
    .optional()
    .describe(
      'Explicitly include unpublished history at or after this instant. Admin scope required.',
    ),
  dry_run: z
    .boolean()
    .optional()
    .describe('Count matching events without writing or contacting the delivery service.'),
  event_id: z
    .string()
    .refine((id) => id.trim() !== '', 'Provide an event ID or omit it.')
    .optional()
    .describe('One event to publish. Omit to publish everything still pending.'),
  limit: z
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe('How many pending events to take when event_id is omitted. Default 100.'),
});

export const PublishEventsOutput = z.object({
  throughPosition: z
    .string()
    .nullable()
    .describe('Supplied bound or newest log position at selection. Null for an empty log.'),
  matched: z.int().describe('Events selected in this bounded batch, including in a dry run.'),
  matchedTotal: z
    .int()
    .describe(
      'Events the same since (or default) filter selects across every batch, still unpublished when this call finished; with event_id, the same as matched. A dry run reports the whole preview here in one call.',
    ),
  unpublished: z.int().describe('Selected events previously marked unpublished.'),
  touched: z.int().describe('Events on which this call spent a publication attempt.'),
  dryRun: z.boolean().describe('True when nothing was written or sent.'),
  published: z.int().describe('Events the delivery service accepted on this call.'),
  alreadyPublished: z.int().describe('Events that had already gone; nothing was sent again.'),
  failed: z.int().describe('Events the delivery service refused or could not be reached for.'),
  pendingRemaining: z
    .int()
    .describe('Events still awaiting publication, excluding terminal unpublished history.'),
  ownedByJob: z
    .int()
    .describe(
      'Selected events an automatic publication job still owns and will attempt itself; left to it rather than attempted twice.',
    ),
  deferredByPause: z
    .int()
    .describe(
      'Selected events not sent because the hosted subscription has ended. Always zero when self-hosted.',
    ),
  paused: z
    .boolean()
    .describe(
      'True when an ended hosted subscription held this call to member.redacted events, as it holds automatic publication. Repeating the call will not send more until somebody pays.',
    ),
  hint: z.string().optional().describe('Present when paused: what lifts the pause.'),
  configured: z
    .boolean()
    .describe(
      'False when this instance has no event delivery configuration. Everything is still recorded and readable through list_events; nothing was sent.',
    ),
  errors: z.array(z.object({ eventId: z.string(), error: z.string() })),
});

export const ListEventTopicsInput = z.strictObject({});

export const ListEventTopicsOutput = z.object({
  specversion: z.string().describe('The catalogue version every payload carries.'),
  topics: z.array(
    z.object({
      topic: EventTopic,
      description: z.string(),
      sample: z
        .record(z.string(), z.unknown())
        .describe('A payload of this topic, in full. Parsed against its own schema by a test.'),
    }),
  ),
  includePersonalData: z
    .boolean()
    .describe(
      'This workspace’s events_include_personal_data setting, since it changes the shapes above.',
    ),
});

export const ListDestinationsInput = z.strictObject({ window_days: DeliveryWindowDays });

export const ListDestinationsOutput = z.object({
  configured: z.boolean(),
  /**
   * Whether this is a hosted instance, where the events profile is the
   * operator's to run: a screen on a hosted instance must not hand a customer
   * a docker command when `configured` is false.
   */
  hosted: z.boolean(),
  destinations: z.array(DestinationViewSchema.extend({ deliveryStats: DeliveryStats.nullable() })),
});

export const CreateDestinationsPortalInput = z.strictObject({
  theme: z
    .enum(['light', 'dark'])
    .optional()
    .describe('Which way round the portal renders. Defaults to the delivery service’s own.'),
});

export const CreateDestinationsPortalOutput = z.object({
  url: z
    .string()
    .describe(
      'A short-lived signed URL into the delivery service’s self-service portal for this workspace, where destinations are added, attempts inspected, deliveries retried and signing secrets rotated. Treat it as a credential: anybody holding it can change where this community’s events go.',
    ),
  expiresHint: z
    .string()
    .describe(
      'What to tell a person about the link’s lifetime; the delivery service decides the actual value.',
    ),
});
