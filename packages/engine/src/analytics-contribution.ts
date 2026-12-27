import { RECORDED_MILESTONE_TYPES } from '@ocmgr/core';
import { type SQL, sql } from 'drizzle-orm';

/**
 * The one definition of a contribution: any activity but these
 * types. They are channel membership and account lifecycle rows, badges,
 * which a forum gives by itself for posts that already count, and the
 * milestones Tightknit and Circle report as records of their own — the Slack
 * poll's daily refresh stamps a `membership` row with the ingest clock for
 * every member newly in a channel, so counting them would make a newcomer who
 * only joined a channel "active" that week.
 *
 * The engine, analytics views and reporting recipes share this definition:
 * - presence, segments, digests and organisation reads use the SQL literal below,
 * - `analytics.activity.is_contribution` is `type not in (…)` over exactly this
 *   list — the view is SQL a migration wrote, so it carries a copy, and
 *   `test/contribution-types.test.ts` fails if that copy and this list differ,
 * - every shipped recipe that counts active, posted, contributor, returning or
 *   reactivated people filters on `is_contribution` rather than on a list.
 *
 * A *first* contribution — who is new — is narrower: the earliest row
 * `initiatedByMemberSql` (`PASSIVE_EVENT_TYPES`, in activity-types.ts) admits,
 * so a like, reaction, star or fork never makes somebody new. Reactions still
 * make somebody active here, so the digest's returning members are active
 * minus new, which keeps "new + returning = active".
 *
 * Changing the list is therefore a migration that replaces the view, in the
 * same commit as the change here.
 */
export const NON_CONTRIBUTION_TYPES = [
  'membership',
  'join',
  'joined',
  'suspended',
  'deactivated',
  'activated',
  'member_joined',
  'user_created',
  'signed_up',
  'signed_in',
  'joined_community',
  'left_community',
  'created_account',
  'logged_in',
  'completed_onboarding',
  'community_joined',
  'community_account_deleted',
  'chapter_joined',
  'chapter_left',
  'chapter_team_joined',
  'vanilla.member.joined',
  'bettermode.member.created',
  'bettermode.space_membership.created',
  'bettermode.space_membership.deleted',
  'gradual.user_signed_up',
  'gradual.user_first_login',
  'gradual.user_onboarded',
  'gradual.user_activated',
  'gradual.user_approval_changed',
  'gradual.user_profile_updated',
  'gradual.user_type_changed',
  'gradual.waitlist_joined',
  'gradual.club_joined',
  'gradual.club_left',
  'gradual.space_joined',
  'gradual.space_removed',
  'badge_granted',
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

const literals = (types: readonly string[]) => sql.raw(`(${types.map((t) => `'${t}'`).join(',')})`);

/**
 * The list as an SQL literal, `('membership',…)`, for `type not in` — a
 * literal rather than parameters, so presence reads retain their query plans.
 * Safe to inline: the values are the constants above.
 */
export const NON_CONTRIBUTION_SQL = literals(NON_CONTRIBUTION_TYPES);

/** The activity that announces a milestone recorded elsewhere, for `type not in`. */
export const RECORDED_MILESTONE_SQL = literals(RECORDED_MILESTONE_TYPES);

/** A copy made during upgrade has no live activity to route or act on. */
export const liveActivitySql = sql`(a.type not in ${RECORDED_MILESTONE_SQL}
  or coalesce(a.payload->>'historical', 'false') <> 'true')`;
/** Something a member was given or finished: never the sign that somebody new showed up. */
export const MILESTONE_ONLY_SQL = literals(['badge_granted', ...RECORDED_MILESTONE_TYPES]);

/** `type` is a contribution: the one test every contribution count shares. */
export const isContributionSql = (type: SQL, expected = true): SQL =>
  expected ? sql`${type} not in ${NON_CONTRIBUTION_SQL}` : sql`${type} in ${NON_CONTRIBUTION_SQL}`;
