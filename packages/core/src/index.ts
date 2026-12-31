/**
 * @ocmgr/core — pure domain logic. No I/O, no clocks, no randomness.
 * Every export is a deterministic function of its inputs.
 */
export * from './activity.js';
export * from './activity-context.js';
export * from './activity-title.js';
export * from './agent-reference.js';
export * from './attendance.js';
export * from './attribution.js';
export * from './blocking.js';
export * from './calendar.js';
export * from './cluster.js';
export * from './compare.js';
export * from './connector.js';
export * from './connector-base-url.js';
export {
  CONNECTOR_ID_SCOPES,
  CONNECTOR_INSTANCE_KEYS,
  ConnectorIdScope,
  canonicalInstanceValue,
  connectionIdNamespace,
  connectionIdScope,
  connectionInstance,
  connectorIdScope,
  idNamespaceSelectors,
  instanceKeysOf,
  isSchemeDowngrade,
  sameConnectionInstance,
  sameInstanceValue,
} from './connector-id-scope.js';
export * from './crm.js';
export * from './csv-columns.js';
export * from './csv-upload-batch.js';
export * from './custom-field-value.js';
export {
  DeliveryStats,
  DeliveryWindowDays,
  emptyDeliveryStats,
  HELD_ERASURE_PREFIXES,
  HELD_UNTIL_ACTIVE_ISO,
  sortDeliveryReasons,
} from './delivery-stats.js';
export * from './email-masking.js';
export * from './email-trust.js';
export * from './enterprise-client.js';
export * from './event-filter.js';
export * from './expected.js';
export * from './filter-instant.js';
export * from './flarum-setup.js';
export * from './gainsight-webhook.js';
export * from './gamification.js';
export * from './gradual-event.js';
export { IMPACT_SOURCE_WEIGHTS, IMPACT_WEIGHTS, impactWeightOf } from './impact.js';
export * from './link-user-agents.js';
export * from './links.js';
export * from './looks-like-email.js';
export * from './messaging.js';
export {
  MILESTONE_ACTIVITY,
  MILESTONE_ACTIVITY_TYPES,
  type MilestoneActivityKind,
  type MilestoneActivityType,
  RECORDED_MILESTONE_TYPES,
  type RecordedMilestoneType,
} from './milestones.js';
export * from './network.js';
export * from './normalise/index.js';
export * from './oauth-failures.js';
export * from './organisation-filter.js';
export * from './outcome-milestones.js';
export { percentChange } from './percent-change.js';
export * from './presence.js';
export * from './presence-cohorts.js';
export * from './provider-values.js';
export * from './quiz-results.js';
export * from './request-refused.js';
export * from './review.js';
export { RoutingFilter, RoutingFilterInput } from './routing-filter.js';
export { ROUTING_RULE_TEMPLATES } from './routing-templates.js';
export * from './score.js';
export * from './segment-change.js';
export { publicSegmentDefinition, type SegmentDefinition } from './segment-definition.js';
export { describeCondition, describeDefinition, describeFilter } from './segment-description.js';
export * from './segment-filter.js';
export * from './source-health.js';
export * from './sso-routing.js';
export * from './survivorship.js';
export * from './text.js';
export * from './tone-confidence.js';
export * from './transient-body.js';
export * from './trusted-issuer.js';
export * from './types.js';
export * from './verification.js';
export * from './workspace-creation.js';
export { WorkspaceRole } from './workspace-role.js';
