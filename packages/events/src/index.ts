/**
 * @ocmgr/events — outbound events (ADR 0017).
 *
 * Four things, in the order a change moves through them:
 *
 * 1. **The catalogue** (`catalogue.ts`): the twelve topics, their Zod payloads
 *    and a sample of each. A published contract; read its header before adding
 *    a field.
 * 2. **The log** (`log.ts`): `recordEvent` writes `outbound_events` in the same
 *    transaction as the domain change, which is what makes an event a promise
 *    rather than a hope. `listEvents` reads it back for `GET /v1/events`.
 * 3. **The publisher** (`publish.ts`, `jobs.ts`): `events.publish` takes the id
 *    to Outpost, with that id as the idempotency key.
 * 4. **Outpost** (`outpost.ts`): five methods, so it can be swapped.
 *
 * The package deliberately does *not* depend on `@ocmgr/engine`. The
 * dependency runs the other way — the engine's write paths import `recordEvent`
 * — which is what keeps "what happened" a vocabulary the pipeline uses rather
 * than a second copy of the pipeline.
 */

export { EventActor, withEventActor } from './actor.js';
export { agentGraph } from './agent-privacy.js';
export * from './attention-visibility.js';
export { auditedEventsClient } from './audit.js';
export * from './automation-providers.js';
export {
  assertEventRetryable,
  ErasedEventRetryError,
  ensureInstanceEventsDeliverySince,
  eventsDeliverySince,
  eventsDeliverySinceIso,
  instanceEventsDeliverySince,
  markBeforeDeliveryUnpublished,
  prepareEventsDelivery,
  recordEventsDeliverySince,
  UNPUBLISHED_REASON,
  UnpublishedEventRetryError,
} from './availability.js';
export { BoundaryProbeError, type BoundarySweep, sweepDeliveryBoundary } from './boundary.js';
export {
  ActivityCreated,
  CATALOGUE,
  CATALOGUE_BY_TOPIC,
  ConnectionUnhealthy,
  DerivedTopicError,
  eventProfile,
  IdentityCreated,
  ImportCompleted,
  isTopic,
  MemberCreated,
  MemberMerged,
  MemberRedacted,
  MemberSplit,
  MemberUpdateDeltas,
  MemberUpdated,
  ORGANISATION_IDENTITY_KEYS,
  ORGANISATION_IDENTITY_TOPICS,
  OrganisationCreated,
  OrganisationDissolved,
  OrganisationUpdated,
  PERSONAL_PROFILE_KEYS,
  PUBLIC_PROFILE_KEYS,
  parsePayload,
  ReviewItemCreated,
  ReviewItemDecided,
  RoutingDelivered,
  SegmentMemberEntered,
  SegmentMemberLeft,
  SPEC_VERSION,
  TOPICS,
  type Topic,
  type TopicDefinition,
  UnknownTopicError,
} from './catalogue.js';
export * from './claude-routine.js';
export {
  activityTypeName,
  COMMONROOM_ACTIVITY_VERSION,
  COMMONROOM_CONTACT_VERSION,
  COMMONROOM_ORGANIZATION_VERSION,
  COMMONROOM_TOPIC_BY_NATIVE,
  COMMONROOM_TOPICS,
  CommonRoomEnvelope,
  type CommonRoomTopic,
  type RenderContext,
  renderCommonRoom,
  renderContactsMatching,
  serviceName,
  workflowId,
} from './commonroom.js';
export { destinationsWithStats } from './delivery-stats.js';
export * from './destinations.js';
export { EnableDestinationInput, HeldChoice, HeldSummary } from './destinations.js';
export * from './held.js';
export {
  EVENTS_SWEEP_BATCH,
  EVENTS_SWEEP_CRON,
  EVENTS_SWEEP_QUEUE,
  EVENTS_SWEEP_SEND_OPTIONS,
  type EventsJobs,
  EventsPublishPayload,
  type EventsRuntime,
  EventsSweepPayload,
  eventsJobs,
} from './jobs.js';
export {
  DEFAULT_EVENT_LIMIT,
  EVENT_INSERT_ROWS,
  EVENTS_PUBLISH_BATCH_SIZE,
  EventBacklog,
  type EventCounts,
  type EventPage,
  EventStatus,
  eventBacklog,
  eventCounts,
  eventPageTiers,
  getEvent,
  InvalidEventCursorError,
  type ListEventsOptions,
  listEvents,
  MAX_EVENT_LIMIT,
  markAttempted,
  markFailed,
  markPublished,
  type OutboundEventView,
  PUBLISH_OWNER_STALE_MINUTES,
  pendingEventIds,
  pendingEventsAcrossWorkspaces,
  pendingEventWorkspaces,
  type RecordEventInput,
  type RecordedEvent,
  reclaimStalePublishOwnersAcrossWorkspaces,
  recordEvent,
  recordEvents,
  selectOwnedPublishDrain,
  selectPublishDrain,
  withEventFilters,
} from './log.js';
export { redactDeliveryFields } from './logging.js';
export * from './mcp-callback.js';
export * from './mcp-catalogue.js';
export { MCP_HIGH_VOLUME_THRESHOLD, mcpEventVolume, mcpWorkspaceVolumes } from './mcp-catalogue.js';
export * from './mcp-delivery.js';
export * from './mcp-sent.js';
export * from './mcp-subscriptions.js';
export * from './mcp-tenant.js';
export * from './outbox.js';
export * from './outbox-sync.js';
export {
  apiBase,
  createOutpostClient,
  DestinationPreviewComplete,
  type DestinationView,
  deliveryEgressDenied,
  destinationStateClient,
  type EventsClient,
  errorClasses,
  OUTPOST_TOPICS,
  type OutpostConfig,
  OutpostConfigError,
  OutpostEgressDeniedError,
  OutpostNotConfiguredError,
  OutpostPublishError,
  outpostConfig,
  type PublishInput,
  queueDestinationsAllowed,
  SIGNAL_TOPICS,
  tenantId as outpostTenantId,
} from './outpost.js';
export * from './publications-backfill.js';
export {
  type PublishOptions,
  type PublishOutcome,
  publishEvent,
  type TenantRunner,
} from './publish.js';
export { publishRecordedEvents } from './recovery.js';
export { redactedEventPayload, redactOutboundEvents } from './redaction.js';
export { EVENTS_RETENTION_CRON, ledgerRetentionJob } from './retention.js';
export * from './routine-delivery.js';
export * from './routine-jobs.js';
export * from './routine-store.js';
export {
  agentPersonalData,
  agentPseudonymous,
  eventsIncludePersonalData,
  INCLUDE_PERSONAL_DATA_KEY,
  recordOutpostTenant,
  setEventsIncludePersonalData,
} from './settings.js';
export { routineReportContext } from './workflow-dispatch.js';
