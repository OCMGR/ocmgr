import { sourceName } from './language.js';

/**
 * What a connector's event type is called in a sentence.
 *
 * Verbs, in the past tense, because the row reads "Priya Raghunathan · Opened a
 * pull request" and a bare `pull_request` reads as a database column. Anything
 * not in the table falls back to the type with its underscores removed, which
 * is honest for a connector we have not met yet.
 */
const EVENT_VERBS: Record<string, string> = {
  message: 'Posted a message',
  thread_reply: 'Replied in a thread',
  reaction: 'Reacted',
  topic: 'Started a topic',
  topic_created: 'Started a topic',
  post: 'Posted on the forum',
  post_created: 'Posted on the forum',
  like: 'Liked a post',
  pull_request: 'Opened a pull request',
  pr: 'Opened a pull request',
  issue: 'Opened an issue',
  comment: 'Left a comment',
  review: 'Reviewed a pull request',
  commit: 'Pushed a commit',
  star: 'Starred the repo',
  fork: 'Forked the repo',
  discussion: 'Started a discussion',
  joined: 'Joined',
  suspended: 'Was suspended',
  join: 'Joined a channel',
  membership: 'Is in a channel',
  deactivated: 'Was deactivated',
  thread_created: 'Started a thread',
  discussion_created: 'Started a discussion',
  reply_created: 'Replied',
  comment_created: 'Left a comment',
  member_joined: 'Joined',
  question: 'Asked a question',
  answer: 'Answered a question',
  article: 'Published an article',
  starred: 'Starred the repo',
  event_registered: 'Registered for an event',
  event_attended: 'Attended an event',
  session_attended: 'Attended a session',
  event_registration_cancelled: 'Cancelled an event registration',
  event_created: 'Created an event',
  event_published: 'Published an event',
  event_hosted: 'Hosted an event',
  event_rsvp: 'RSVPed to an event',
  rsvp: 'RSVPed to an event',
  form_submitted: 'Submitted a form',
  'vanilla.discussion.created': 'Started a discussion',
  'vanilla.comment.created': 'Left a comment',
  'vanilla.reaction.added': 'Reacted',
  'bettermode.post.published': 'Published a post',
  'bettermode.reply.published': 'Replied',
  'bettermode.reaction.added': 'Reacted',
  'gainsight-cc.question.created': 'Asked a question',
  'gainsight-cc.conversation.created': 'Started a conversation',
  'gainsight-cc.reply.created': 'Replied',
  'gainsight-cc.answer.created': 'Answered a question',
  'gainsight-cc.answer.accepted': 'Had an answer accepted',
  'gainsight-cc.idea.created': 'Shared an idea',
  'gainsight-cc.article.created': 'Published an article',
  'gradual.forum_post_created': 'Posted on the forum',
  'gradual.forum_comment_created': 'Left a comment',
  'gradual.event_registered': 'Registered for an event',
  'gradual.event_attended': 'Attended an event',
  'gradual.event_checked_in': 'Checked in to an event',
  'gradual.event_registration_cancelled': 'Cancelled an event registration',
  'gradual.course_enrolled': 'Enrolled in a course',
  'gradual.course_completed': 'Completed a course',
  'gradual.course_enrollment_terminated': 'Course enrollment ended',
  'gradual.certificate_issued': 'Received a certificate',
  'gradual.certificate_revoked': 'Certificate revoked',
  'gradual.user_onboarded': 'Completed onboarding',
  badge_granted: 'Received a badge',
  'tightknit.event_registered': 'Registered for an event',
  'tightknit.event_unregistered': 'Cancelled an event registration',
  'tightknit.award_given': 'Received an award',
  'tightknit.milestone_completed': 'Completed a journey milestone',
  'tightknit.journey_completed': 'Completed a journey',
  'circle.event_attended': 'Attended a live event',
  'circle.quiz_passed': 'Passed a quiz',
  'circle.quiz_failed': 'Failed a quiz',
  'circle.quiz_taken': 'Took a quiz',
  'gradual.user_signed_up': 'Signed up',
  'vanilla.member.joined': 'Joined',
  'bettermode.member.created': 'Joined',
  'gainsight-cc.productUpdate.created': 'Published a product update',
  'bettermode.reaction.removed': 'Removed a reaction',
  'bettermode.space_membership.created': 'Joined a space',
  'bettermode.space_membership.deleted': 'Is no longer in a space',
  'gradual.forum_post_upvoted': 'Upvoted a post',
  'gradual.forum_post_downvoted': 'Downvoted a post',
  'gradual.forum_comment_upvoted': 'Upvoted a comment',
  'gradual.event_unchecked_in': 'Had an event check-in undone',
  'gradual.user_first_login': 'Signed in for the first time',
  'gradual.user_activated': 'Was activated',
  'gradual.user_approval_changed': 'Had their approval changed',
  'gradual.user_profile_updated': 'Updated their profile',
  'gradual.user_type_changed': 'Had their member type changed',
  'gradual.waitlist_joined': 'Joined a waitlist',
  'gradual.club_joined': 'Joined a club',
  'gradual.club_left': 'Left a club',
  'gradual.club_application_submitted': 'Applied to a club',
  'gradual.space_joined': 'Joined a space',
  'gradual.space_removed': 'Was removed from a space',
  'gradual.reward_redeemed': 'Redeemed a reward',
  community_joined: 'Joined',
  community_account_deleted: 'Had their account deleted',
  chapter_team_joined: 'Joined a chapter team',
  chapter_joined: 'Joined a chapter',
  chapter_left: 'Left a chapter',
};

export function eventVerb(type: string): string {
  const verb = EVENT_VERBS[type];
  return typeof verb === 'string'
    ? verb
    : type.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());
}

/**
 * What each source writes as an event's type:
 * `packages/engine/test/activity-types.test.ts` is the inventory, and
 * `test/activity-type-options.test.ts` here checks that the two agree.
 *
 * The type filter matches the stored word exactly, so an entry no connector
 * writes would always return an empty list. Pieces and hand-entered activity
 * use `generic`; CSV types come from each file's mapping, so there is no fixed
 * list for CSV.
 */
export const SOURCE_TYPES: Record<string, readonly string[]> = {
  slack: ['message', 'reaction', 'join', 'membership', 'deactivated'],
  discourse: ['topic_created', 'post_created', 'like', 'suspended', 'badge_granted'],
  github: ['issue', 'pr', 'discussion', 'comment', 'commit', 'star', 'fork'],
  discord: ['thread_created', 'message', 'joined'],
  flarum: ['discussion_created', 'post_created', 'member_joined'],
  verint: ['discussion_created', 'reply_created', 'member_joined'],
  circle: [
    'post_created',
    'comment_created',
    'event_created',
    'event_rsvp',
    'circle.event_attended',
    'circle.quiz_passed',
    'circle.quiz_failed',
    'circle.quiz_taken',
  ],
  dev: ['article', 'comment'],
  stackoverflow: ['question', 'answer'],
  meetup: ['event_hosted', 'rsvp'],
  luma: ['event_registered', 'event_attended', 'event_registration_cancelled'],
  bevy: [
    'event_registered',
    'event_attended',
    'event_registration_cancelled',
    'event_published',
    'community_joined',
    'community_account_deleted',
    'chapter_joined',
    'chapter_left',
    'chapter_team_joined',
  ],
  vanilla: [
    'vanilla.discussion.created',
    'vanilla.comment.created',
    'vanilla.reaction.added',
    'vanilla.member.joined',
  ],
  bettermode: [
    'bettermode.post.published',
    'bettermode.reply.published',
    'bettermode.reaction.added',
    'bettermode.reaction.removed',
    'bettermode.member.created',
    'bettermode.space_membership.created',
    'bettermode.space_membership.deleted',
  ],
  'gainsight-cc': [
    'gainsight-cc.question.created',
    'gainsight-cc.conversation.created',
    'gainsight-cc.reply.created',
    'gainsight-cc.answer.created',
    'gainsight-cc.answer.accepted',
    'gainsight-cc.idea.created',
    'gainsight-cc.article.created',
    'gainsight-cc.productUpdate.created',
    'badge_granted',
  ],
  gradual: [
    'gradual.forum_post_created',
    'gradual.forum_comment_created',
    'gradual.forum_post_upvoted',
    'gradual.forum_post_downvoted',
    'gradual.forum_comment_upvoted',
    'gradual.event_registered',
    'gradual.event_registration_cancelled',
    'gradual.event_attended',
    'gradual.event_checked_in',
    'gradual.event_unchecked_in',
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
    'gradual.club_application_submitted',
    'gradual.space_joined',
    'gradual.space_removed',
    'gradual.reward_redeemed',
    'gradual.course_enrolled',
    'gradual.course_completed',
    'gradual.course_enrollment_terminated',
    'gradual.certificate_issued',
    'gradual.certificate_revoked',
  ],
  generic: [
    'post',
    'comment',
    'starred',
    'event_registered',
    'event_attended',
    'session_attended',
    'event_registration_cancelled',
    'form_submitted',
    'tightknit.event_registered',
    'tightknit.event_unregistered',
    'tightknit.award_given',
    'tightknit.milestone_completed',
    'tightknit.journey_completed',
  ],
};

export const sourceEventTypes = (source: string): readonly string[] =>
  Object.hasOwn(SOURCE_TYPES, source) ? (SOURCE_TYPES[source] ?? []) : [];

/**
 * The types a person filters by, in the sentence the row uses for each: those
 * of the sources given — the one chosen, or every source this workspace has.
 * When a type is written by more than one of them, the label says which, since
 * "Posted on the forum" is a reply on Discourse and a new post on Circle.
 */
/** The source kinds this workspace has accounts from; every known one until that loads. */
export const workspaceSources = (
  stats: { identities: { bySource: Record<string, unknown> } } | undefined,
): string[] =>
  stats === undefined ? Object.keys(SOURCE_TYPES) : Object.keys(stats.identities.bySource).sort();

/** Tightknit logs arrive through the Push API, beside types of the same name. */
export const typeSourceName = (type: string, source: string): string =>
  type.startsWith('tightknit.') ? 'Tightknit' : sourceName(source);

export function typeOptions(sources: readonly string[]): { value: string; label: string }[] {
  const by = new Map<string, string[]>();
  for (const source of sources)
    for (const type of sourceEventTypes(source)) by.set(type, [...(by.get(type) ?? []), source]);
  return [...by].map(([type, from]) => ({
    value: type,
    label:
      sources.length > 1 || type.startsWith('tightknit.')
        ? `${eventVerb(type)} · ${from.map((source) => typeSourceName(type, source)).join(', ')}`
        : eventVerb(type),
  }));
}
