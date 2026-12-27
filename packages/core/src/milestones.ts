/**
 * The imported activity that is also a milestone or an event in a member's
 * path: which stored `activity_events.type` it is, and the kind it is shown as
 * beside the milestones Tightknit reports.
 *
 * Each connector's own spelling is listed. `badge_granted` is
 * Discourse's and Gainsight Customer Communities'.
 *
 * `activity_events_milestone_idx` is partial on exactly these types, so a type
 * added here needs a migration that rebuilds it. A test holds the two together.
 */
export const MILESTONE_ACTIVITY = {
  event_registered: 'event_registered',
  event_rsvp: 'event_registered',
  rsvp: 'event_registered',
  'gradual.event_registered': 'event_registered',
  event_registration_cancelled: 'event_unregistered',
  'gradual.event_registration_cancelled': 'event_unregistered',
  event_attended: 'event_attended',
  'gradual.event_attended': 'event_attended',
  'gradual.event_checked_in': 'event_checked_in',
  'gradual.course_enrolled': 'course_enrolled',
  'gradual.course_completed': 'course_completed',
  'gradual.course_enrollment_terminated': 'course_ended',
  'gradual.certificate_issued': 'certificate_issued',
  'gradual.certificate_revoked': 'certificate_revoked',
  'gradual.user_onboarded': 'onboarding_completed',
  badge_granted: 'award_given',
} as const;

export type MilestoneActivityType = keyof typeof MILESTONE_ACTIVITY;
export type MilestoneActivityKind = (typeof MILESTONE_ACTIVITY)[MilestoneActivityType];
export const MILESTONE_ACTIVITY_TYPES = Object.keys(
  MILESTONE_ACTIVITY,
).sort() as MilestoneActivityType[];

/**
 * Milestones a source reports as records of their own rather than as activity:
 * Tightknit's outcomes and journeys, and Circle's live attendance and quizzes.
 * Each is also stored as an activity of one of these types, so that webhooks,
 * workflows, sinks and outcomes can use it. Lists of milestones read the
 * original record, so these are not in `MILESTONE_ACTIVITY`.
 */
export const RECORDED_MILESTONE_TYPES = [
  'tightknit.event_registered',
  'tightknit.event_unregistered',
  'tightknit.award_given',
  'tightknit.milestone_completed',
  'tightknit.journey_completed',
  'circle.event_attended',
  'circle.quiz_passed',
  'circle.quiz_failed',
  'circle.quiz_taken',
] as const;
export type RecordedMilestoneType = (typeof RECORDED_MILESTONE_TYPES)[number];
