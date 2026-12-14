export { ROUTING_TEST_COOLDOWN_SECONDS } from '../constants.js';

export {
  DeliveryNotFoundError,
  MemberCardDestinationError,
  RoutingDestinationError,
  RoutingDestinationNotTeamError,
  RoutingRuleNotFoundError,
  RoutingScopeError,
  RoutingTestCooldownError,
  RoutingTokenMissingError,
  RoutingTriggerError,
} from '../errors.js';

export type { RoutingCandidate, RoutingRuleMatcher } from '../routing-match.js';

export { locationOf, matchesRule, RoutingFilter } from '../routing-match.js';

export type {
  IdentityChip,
  OrganisationCardSubject,
  RoutingMessage,
  RoutingMessageSubject,
} from '../routing-message.js';

export {
  buildOrganisationMessage,
  buildRoutingMessage,
  clip,
  clipMrkdwn,
  escapeMrkdwn,
  MAX_BLOCK_TEXT,
  MAX_FALLBACK,
  MAX_FIELD,
  MAX_TITLE,
  safeUrl,
  verbFor,
} from '../routing-message.js';
export {
  claimMemberCard,
  loadMemberCard,
  type MemberCardClaim,
  releaseMemberCard,
  type SendMemberCardInput,
  type SendMemberCardOptions,
  type SendMemberCardResult,
  sendMemberCard,
} from './cards.js';
export {
  type DeliverOptions,
  type DeliverOutcome,
  deliver,
  loadDeliverySubject,
  refreshDeliveriesForMember,
} from './delivery.js';
export { claimDeliveryAttempt, deliveryDestination, skipDelivery } from './delivery-state.js';
export {
  assertDmDestinationIsTeam,
  type CheckDestination,
  connectionForRouting,
  type DestinationCheck,
  namesAPerson,
  slackUserIdForEmail,
  slackUserTeamStatus,
  teamSlackUserIds,
} from './destinations.js';
export { type EvaluateResult, evaluateActivity, routingCandidate } from './evaluation.js';
export { MAX_IDENTITY_CHIPS } from './member-card.js';
export {
  claimOrganisationCard,
  loadOrganisationCard,
  ORGANISATION_CARD_CLAIM,
  ORGANISATION_CARD_CONTRIBUTORS,
  type SendOrganisationCardInput,
  type SendOrganisationCardOptions,
  type SendOrganisationCardResult,
  sendOrganisationCard,
} from './organisation-card.js';
export {
  destinationsForMember,
  hasLiveActivityTagRule,
  hasLiveRoutingRule,
  hasLiveToneRule,
  type ListDeliveriesOptions,
  type ListDeliveriesResult,
  listDeliveries,
  membersWithRecentCards,
  unroutedActivityIds,
} from './queries.js';
export { ROUTING_RECONNECT_ERROR, ROUTING_RELEASED } from './reconnect-hold.js';
export { replyRoutingRuleIds, sweepReplyRoutes } from './reply-rules.js';
export {
  type CreateRoutingRuleInput,
  createRoutingRule,
  type DeleteRoutingRuleResult,
  deleteRoutingRule,
  getRoutingRule,
  type ListRoutingRulesOptions,
  type ListRoutingRulesResult,
  listRoutingRules,
  type UpdateRoutingRuleInput,
  updateRoutingRule,
} from './rules.js';
export {
  type SegmentRouteDelivery,
  sweepSegmentRoutes,
  workspacesWithSegmentRules,
} from './segment-rules.js';
export {
  CHAT_WRITE_SCOPE,
  DELIVERY_LEASE_SECONDS,
  type DeliveryStatus,
  type DeliveryView,
  IM_WRITE_SCOPE,
  MAX_DELIVERY_ATTEMPTS,
  RELABEL_WINDOW_DAYS,
  ROUTING_ANCHOR_GRACE_SECONDS,
  type RoutingDestination,
  type RoutingRuleView,
  SEGMENT_EVENT_TYPES,
  SEGMENT_ROUTE_BATCH,
  SEGMENT_ROUTE_WINDOW_HOURS,
  type SegmentEventType,
  SLACK_USER_ID,
} from './shared.js';
export {
  ChannelPacer,
  cachedDmChannel,
  directMessageChannel,
  forgetDmChannel,
  rememberDmChannel,
  type TenantRunner,
} from './slack.js';
export {
  claimRoutingTest,
  claimUserTest,
  type SendRoutingTestOptions,
  type SendRoutingTestResult,
  type SendUserTestInput,
  sendRoutingTest,
  sendUserTest,
  testMessage,
} from './test-send.js';
