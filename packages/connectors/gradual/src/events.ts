import type { ConnectorContext } from '@ocmgr/core';
import type { GradualConfig } from './config.js';
import {
  accountId,
  activity,
  profile,
  type Row,
  resourceDisplayName,
  string,
  time,
} from './parse.js';

/** Wire names and timestamps transcribed from the vendor's Outbound Webhook reference. */
export const GRADUAL_EVENTS = {
  newUserIsCreated: ['user_signed_up', 'dateOfSignUp', ''],
  newUserLogin: ['user_first_login', 'dateOfLogin', ''],
  userCompletesOnboarding: ['user_onboarded', 'dateOfOnboardingComplete', ''],
  userApprovalStatusChange: ['user_approval_changed', 'dateOfApprovalChange', ''],
  userProfileUpdate: ['user_profile_updated', 'dateOfProfileUpdate', ''],
  userTypeChange: ['user_type_changed', 'dateOfUserTypeChange', ''],
  // The same vendor reference's example JSON uses these alternate wire names.
  userTypeChanged: ['user_type_changed', 'dateOfChange', ''],
  userApprovalStatusChanged: ['user_approval_changed', 'dateOfChange', ''],
  userJoinedWaitlist: ['waitlist_joined', 'dateOfJoin', ''],
  userRegistersForEvent: ['event_registered', 'dateOfRegistration', 'eventUrl'],
  userCancelsEventRegistration: ['event_registration_cancelled', 'dateOfCancellation', 'eventUrl'],
  userAttendsEvent: ['event_attended', 'dateOfAttendance', 'eventUrl'],
  userChecksInToEvent: ['event_checked_in', 'dateOfCheckIn', 'eventUrl'],
  userUnChecksInToEvent: ['event_unchecked_in', 'dateOfUnCheckIn', 'eventUrl'],
  userJoinedClub: ['club_joined', 'dateOfClubMembershipChange', 'clubName'],
  userLeftClub: ['club_left', 'dateOfClubMembershipChange', 'clubName'],
  userAddedToSpace: ['space_joined', 'dateOfSpaceAssignmentChange', 'spaceName'],
  userRemovedFromSpace: ['space_removed', 'dateOfSpaceAssignmentChange', 'spaceName'],
  clubApplicationSubmitted: ['club_application_submitted', 'dateOfApplication', 'clubName'],
  clubApplictionSubmitted: ['club_application_submitted', 'dateOfApplication', 'clubName'],
  userRedeemsReward: ['reward_redeemed', 'dateOfRedemption', 'redemptionOrderID'],
  userEnrollsInCourse: ['course_enrolled', 'dateOfEnrollment', 'courseId'],
  userCompletesCourse: ['course_completed', 'dateOfCompletion', 'courseId'],
} as const;
export const UNVERIFIED_EVENTS = [
  'user_activated',
  'forum_post_created',
  'forum_comment_created',
  'forum_post_upvoted',
  'forum_post_downvoted',
  'forum_comment_upvoted',
] as const;
export function parseGradualEvent(ctx: ConnectorContext<GradualConfig>, row: Row) {
  const vendorType = string(row, 'type');
  if (!vendorType) throw new Error('Gradual webhook requires type');
  const documented = GRADUAL_EVENTS[vendorType as keyof typeof GRADUAL_EVENTS];
  const configured = ctx.config.webhookEventMappings.find(
    (entry) => entry.vendorType === vendorType,
  );
  const contract =
    documented ??
    (configured
      ? ([configured.activity, configured.timestampField, configured.resourceField ?? ''] as const)
      : undefined);
  if (!contract)
    throw new Error(
      'Unsupported Gradual webhook type; verify the vendor payload schema before configuring a mapping',
    );
  const [kind, dateField, resourceField] = contract;
  const userId = string(row, 'userId');
  const alternateDate =
    vendorType === 'userCompletesOnboarding'
      ? 'dateOfCompletion'
      : vendorType === 'userProfileUpdate'
        ? 'dateOfUpdate'
        : undefined;
  const primaryTime = time(row, dateField);
  const alternateTime = alternateDate ? time(row, alternateDate) : undefined;
  if (primaryTime && alternateTime && primaryTime !== alternateTime)
    throw new Error('Gradual webhook has conflicting occurrence timestamps');
  const occurredAt = primaryTime ?? alternateTime;
  const resource = resourceField ? string(row, resourceField) : '';
  if (!userId || !occurredAt || (resourceField && !resource))
    throw new Error('Gradual webhook is missing its actor, occurrence time or resource');
  const event = activity(ctx, kind, userId, occurredAt, resource ?? '', row);
  // The same normalisation the polling path applies to a non-user feed row: a
  // webhook for an event or a course carries the actor's address under an
  // `attendeeEmail`/`enrolleeEmail`/`recipientEmail` alias, and `profile()`
  // reads `userEmail`.
  const fragments = profile(ctx, {
    ...row,
    updatedAt: occurredAt,
    userEmail: row.userEmail ?? row.attendeeEmail ?? row.enrolleeEmail ?? row.recipientEmail,
    displayName: resourceDisplayName(row),
  });
  // `profile()` returns nothing when the payload carries none of its keys, and
  // a valid signed delivery that names only an actor id is ordinary — a
  // `userJoinedClub` is one. Without an anchor the activity references an
  // identity nothing ever creates, so the polling path's guard applies here
  // too: establish the source account, without inventing a name or a URL.
  if (fragments.length === 0)
    fragments.push({
      source: 'gradual',
      connectionId: ctx.connectionId,
      externalId: accountId(ctx, userId),
      field: 'handle',
      value: userId,
      verified: false,
      observedAt: occurredAt,
      ingestRunId: ctx.ingestRunId,
    });
  return {
    fragments,
    activities: [event],
    providerEventId: string(row, 'id') ?? event.externalId,
  };
}
