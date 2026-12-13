import { type SQL, sql } from 'drizzle-orm';

/**
 * The one definition of a contribution: any activity but these
 * types. They are channel membership and account lifecycle rows — the Slack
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
 *   reactivated people filters on `is_contribution` rather than on a list,
 * - a *first* contribution (Home's first-time contributors and new members,
 *   Activity's First contributions, the `activity.first_at` segment field with
 *   `is_contribution`) is the earliest row this list admits, through
 *   `isContributionSql`. Reactions, stars and forks are contributions here, so
 *   a like can be somebody's first; only membership and account events cannot.
 *   Activity's "Started by the member" (`PASSIVE_EVENT_TYPES`) is a different
 *   question, about the feed, and must not decide who is new.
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
] as const;

/**
 * The list as an SQL literal, `('membership',…)`, for `type not in` — a
 * literal rather than parameters, so presence reads retain their query plans.
 * Safe to inline: the values are the constants above.
 */
export const NON_CONTRIBUTION_SQL = sql.raw(
  `(${NON_CONTRIBUTION_TYPES.map((t) => `'${t}'`).join(',')})`,
);

/** `type` is a contribution: the one test every contribution count shares. */
export const isContributionSql = (type: SQL): SQL => sql`${type} not in ${NON_CONTRIBUTION_SQL}`;
