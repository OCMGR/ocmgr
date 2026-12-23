import type { SourceKind } from './types.js';

/**
 * Contribution ordering over ninety days. Never a persisted or displayed score.
 *
 * Keyed by the `type` the connectors write:
 * a Slack or Discord post is `message`, a GitHub thread is `discussion`, a
 * Flarum or Verint one `discussion_created` and a Vanilla one
 * `vanilla.discussion.created`, Stack Overflow writes `question` and `answer`,
 * DEV writes `article` and Gainsight `gainsight-cc.article.created`. A type
 * missing here weighs 0, so a connector's main type left out silently ranks
 * that whole source last — `test/impact.test.ts` lists what each connector
 * writes, so a new one is checked rather than remembered.
 */
export const IMPACT_WEIGHTS: Readonly<Record<string, number>> = {
  pull_request_merged: 5,
  package_released: 5,
  release: 5,
  topic_resolved: 5,
  accepted_answer: 5,
  answer_accepted: 5,
  'gainsight-cc.answer.accepted': 5,
  pull_request: 3,
  commit: 3,
  pr: 3,
  issue: 3,
  topic: 3,
  topic_created: 3,
  discussion: 3,
  discussion_created: 3,
  thread_created: 3,
  question: 3,
  talk: 3,
  // Organising an event is the event sources' talk: Meetup's host, a Circle
  // or Bevy event its author created or published.
  event_hosted: 3,
  event_created: 3,
  event_published: 3,
  post: 3,
  post_created: 3,
  article: 3,
  'vanilla.discussion.created': 3,
  'bettermode.post.published': 3,
  'gainsight-cc.conversation.created': 3,
  'gainsight-cc.question.created': 3,
  'gainsight-cc.article.created': 3,
  'gainsight-cc.idea.created': 3,
  'gainsight-cc.productUpdate.created': 3,
  'gradual.forum_post_created': 3,
  comment: 1,
  comment_created: 1,
  reply: 1,
  reply_created: 1,
  rsvp: 1,
  event_rsvp: 1,
  // Registering is the RSVP of the ticketed sources (Luma, Bevy, Zoom,
  // Calendly); turning up counts the same, not more.
  event_registered: 1,
  event_attended: 1,
  event_checked_in: 1,
  thread_reply: 1,
  review: 1,
  answer: 1,
  'vanilla.comment.created': 1,
  'bettermode.reply.published': 1,
  'gainsight-cc.reply.created': 1,
  'gainsight-cc.answer.created': 1,
  'gradual.forum_comment_created': 1,
  'gradual.event_registered': 1,
  'gradual.event_attended': 1,
  'gradual.event_checked_in': 1,
  // A chat message is a reply in all but name: Slack and Discord write
  // `message` for thread heads and replies alike, and weighting every one as a
  // post would let a chatty channel outrank the people shipping code.
  message: 1,
  reaction: 0,
  star: 0,
  join: 0,
  presence: 0,
};

/**
 * Types whose weight depends on the source that wrote them, keyed by the
 * identity's source kind. They win over `IMPACT_WEIGHTS`.
 *
 * `post_created` is two things: Circle's thread root, and the *reply* on a
 * Discourse or Flarum forum — both write the topic itself as `topic_created` /
 * `discussion_created` and every post after it as `post_created`. Weighted 3
 * by type alone, a Discourse member who only replies would rank with somebody
 * who starts as many topics, and three times above a Vanilla, Verint or
 * GitHub commenter doing the same thing (ADR 0037: a reply counts 1).
 * `QUESTION_EVENT_TYPES` leaves `post_created` out for the same reason.
 */
export const IMPACT_SOURCE_WEIGHTS: Readonly<
  Partial<Record<SourceKind, Readonly<Record<string, number>>>>
> = {
  discourse: { post_created: 1 },
  flarum: { post_created: 1 },
};

/** The weight of one event, as the engine's SQL computes it. */
export function impactWeightOf(source: SourceKind | string, type: string): number {
  const overrides = Object.hasOwn(IMPACT_SOURCE_WEIGHTS, source)
    ? IMPACT_SOURCE_WEIGHTS[source as SourceKind]
    : undefined;
  const weight = overrides?.[type] ?? IMPACT_WEIGHTS[type];
  return typeof weight === 'number' ? weight : 0;
}
