import { IMPACT_SOURCE_WEIGHTS, IMPACT_WEIGHTS } from '@ocmgr/core';
import { type SQL, sql } from 'drizzle-orm';
import { NON_CONTRIBUTION_TYPES } from './analytics-contribution.js';
import { notErasedIdentitySql } from './erasedGuard.js';
import { parseInstantBound } from './instant.js';

/**
 * The event types that can be *waiting for an answer*.
 *
 * A commit is not a question and neither is a star, so neither can go
 * unanswered — flagging them would fill the column with rows nobody can act on
 * and teach a reader to ignore it. A message in a Slack channel and a topic
 * on the forum count. `issue` and `discussion` join them because they are the
 * same shape on GitHub: somebody outside the team opened something, in a
 * place, and nothing has happened since.
 *
 * "A topic on the forum" is spelled differently by every forum, and each
 * connector's own spelling is listed: Flarum and Verint write
 * `discussion_created`, Discord `thread_created`, Stack Overflow `question`,
 * and the namespaced sources their vendor's event name. Only types that
 * *start* a conversation are here. A reply type would only ever matter when
 * its thread's real root is missing from the history, and then it would be a
 * reply flagged as a fresh unanswered question — which is why `post_created`
 * is not here: it is Circle's root but Discourse's and Flarum's reply.
 * `test/activity-types.test.ts` holds the per-connector inventory.
 */
export const QUESTION_EVENT_TYPES: ReadonlySet<string> = new Set([
  'message',
  // The synthetic fixtures' forum root; no shipped connector writes it.
  'topic',
  'topic_created',
  'question',
  'issue',
  'discussion',
  'discussion_created',
  'thread_created',
  'vanilla.discussion.created',
  'bettermode.post.published',
  'gainsight-cc.question.created',
  'gainsight-cc.conversation.created',
  'gradual.forum_post_created',
]);

/**
 * Event types where the actor reacted to somebody else's thing, or where an
 * account changed state, rather than the person starting something of their
 * own.
 *
 * "Started by the member" is a filter on the Activity screen and it is the
 * difference between a feed of what the community *did* and a feed dominated by
 * emoji. The list is types, not a flag on the row, because the connectors
 * already name them consistently and a column would have to be backfilled for
 * every event ever ingested to answer a question the type already answers.
 *
 * It is also what decides where a conversation starts in the busy-threads
 * list, so a type missing here is not only noise in a filter: a Slack channel
 * membership carries a `thread_ref` of its own, and without this exclusion
 * would be a conversation with nobody in it. Each connector's own spelling
 * of a reaction, a vote, a join or an account change is listed, namespaced
 * ones included.
 */
export const PASSIVE_EVENT_TYPES: ReadonlySet<string> = new Set([
  // Reactions, votes, stars and forks.
  'reaction',
  'like',
  'star',
  'starred',
  'fork',
  'watch',
  'vanilla.reaction.added',
  'bettermode.reaction.added',
  'bettermode.reaction.removed',
  'gradual.forum_post_upvoted',
  'gradual.forum_post_downvoted',
  'gradual.forum_comment_upvoted',
  // The lifecycle terms used by analytics are also passive on the activity feed.
  ...NON_CONTRIBUTION_TYPES,
  // Historic unqualified event retained by the activity feed.
  'deleted',
]);

export interface ActivityType {
  id: string;
  displayName: string;
}

/**
 * Common Room's documented ids for API-signal activity, from
 * `apps/api/test/fixtures/commonroom/core-api-v1.openapi.json` and their signals
 * documentation. Re-seed when the vendored spec is re-extracted.
 */
export const SEEDED_ACTIVITY_TYPES: readonly ActivityType[] = [
  { id: 'api_activity', displayName: 'API activity' },
  { id: 'attended_event', displayName: 'Attended event' },
  { id: 'churned', displayName: 'Churned' },
  { id: 'closed_won', displayName: 'Closed won' },
  { id: 'completed_onboarding', displayName: 'Completed onboarding' },
  { id: 'completed_training', displayName: 'Completed training' },
  { id: 'created_account', displayName: 'Created account' },
  { id: 'created_issue', displayName: 'Created issue' },
  { id: 'created_post', displayName: 'Created post' },
  { id: 'demo_requested', displayName: 'Demo requested' },
  { id: 'downloaded', displayName: 'Downloaded' },
  { id: 'feedback_submitted', displayName: 'Feedback submitted' },
  { id: 'form_submitted', displayName: 'Form submitted' },
  { id: 'invited_user', displayName: 'Invited user' },
  { id: 'joined_community', displayName: 'Joined community' },
  { id: 'left_community', displayName: 'Left community' },
  { id: 'logged_in', displayName: 'Logged in' },
  { id: 'made_purchase', displayName: 'Made purchase' },
  { id: 'meeting_held', displayName: 'Meeting held' },
  { id: 'mentioned', displayName: 'Mentioned' },
  { id: 'newsletter_subscribed', displayName: 'Newsletter subscribed' },
  { id: 'newsletter_unsubscribed', displayName: 'Newsletter unsubscribed' },
  { id: 'opened_email', displayName: 'Opened email' },
  { id: 'registered_for_event', displayName: 'Registered for event' },
  { id: 'replied', displayName: 'Replied' },
  { id: 'reported_bug', displayName: 'Reported bug' },
  { id: 'started_trial', displayName: 'Started trial' },
  { id: 'started_training', displayName: 'Started training' },
  { id: 'support_ticket_closed', displayName: 'Support ticket closed' },
  { id: 'support_ticket_opened', displayName: 'Support ticket opened' },
  { id: 'upgraded', displayName: 'Upgraded' },
  { id: 'viewed_page', displayName: 'Viewed page' },
];

/**
 * Every activity type ocmgr itself names: what the shipped connectors and
 * pieces write (`test/activity-types.test.ts` holds that inventory), the thread
 * roots, the impact weights, and Common Room's seeded ids. Erasure keeps these
 * verbatim and re-keys everything else (ADR 0016). A word from a fixed,
 * published list says what kind of thing happened, not who did it, and
 * report counts, thread roots and source-specific recognition (Circle's
 * `post_created`, Bettermode's posts) all read it after an erasure. A type a
 * source chose freely — a generic push or CSV column — can be anything,
 * including a name or a mailbox, so it is never trusted.
 */
export const VOCABULARY_ACTIVITY_TYPES: ReadonlySet<string> = new Set([
  ...QUESTION_EVENT_TYPES,
  ...PASSIVE_EVENT_TYPES,
  ...Object.keys(IMPACT_WEIGHTS),
  ...Object.values(IMPACT_SOURCE_WEIGHTS).flatMap((weights) => Object.keys(weights ?? {})),
  ...SEEDED_ACTIVITY_TYPES.map((type) => type.id),
  // Thread roots that weigh nothing on their own.
  'issue_opened',
  // Emitted, but neither weighted, a question nor passive.
  'event_registration_cancelled',
  'form_submitted',
  'gradual.event_registration_cancelled',
  'gradual.event_unchecked_in',
  'gradual.club_application_submitted',
  'gradual.reward_redeemed',
  'gradual.course_enrolled',
  'gradual.course_completed',
  'gradual.certificate_issued',
]);

/**
 * First contributions require an authored post or reply. The broader feed
 * filter also admits purchases, event attendance and arbitrary custom events.
 * Keep unknown types out of the first-post cohort until classified here.
 */
export const POST_OR_REPLY_TYPES: ReadonlySet<string> = new Set([
  ...QUESTION_EVENT_TYPES,
  'issue_opened',
  'created_issue',
  'post',
  'post_created',
  'created_post',
  'article',
  'comment',
  'comment_created',
  'reply',
  'reply_created',
  'replied',
  'thread_reply',
  'answer',
  'vanilla.comment.created',
  'bettermode.reply.published',
  'gainsight-cc.idea.created',
  'gainsight-cc.article.created',
  'gainsight-cc.productUpdate.created',
  'gainsight-cc.reply.created',
  'gainsight-cc.answer.created',
  'gradual.forum_comment_created',
]);

export function postOrReplySql(type: SQL): SQL {
  return sql`${type} in (${sql.join(
    [...POST_OR_REPLY_TYPES].map((t) => sql`${t}`),
    sql`, `,
  )})`;
}

/** The same initiated-by-member rule for activity reads and member filters. */
export function initiatedByMemberSql(type: SQL = sql`a.type`): SQL {
  return sql`${type} not in (${sql.join(
    [...PASSIVE_EVENT_TYPES].sort().map((t) => sql`${t}`),
    sql`, `,
  )})`;
}

/** A correlated EXISTS never multiplies the member rows. */
export function contributedSinceSql(since: string): SQL {
  return sql`exists (
    select 1 from activity_events ca
    where ca.occurred_at >= ${parseInstantBound('since', since)}::timestamptz
      and ${initiatedByMemberSql(sql`ca.type`)}
      and ${notErasedIdentitySql(sql`ca.identity_id`)}
      and exists (select 1 from identities ci
        where ci.id = ca.identity_id and ci.member_id = m.id)
  )`;
}
