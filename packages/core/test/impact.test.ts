import { describe, expect, it } from 'vitest';
import { IMPACT_WEIGHTS, impactWeightOf } from '../src/index.js';

describe('impact weights', () => {
  /*
   * A missing activity type weighs 0, which would put its contributors level
   * with somebody who only ever reacted.
   */
  it.each([
    ['message', 1],
    ['comment', 1],
    ['rsvp', 1],
    ['commit', 3],
    ['answer', 1],
    ['issue', 3],
    ['pr', 3],
    ['discussion', 3],
    ['question', 3],
    ['topic_created', 3],
    ['post_created', 3],
    ['article', 3],
    ['star', 0],
    ['reaction', 0],
  ])('weighs the connector type %s as %i', (type, weight) => {
    expect(IMPACT_WEIGHTS[type]).toBe(weight);
  });

  /*
   * Each source's own spelling of a thread, a reply and a turn-up. Half the
   * connectors namespace their types (`vanilla.discussion.created`,
   * `gainsight-cc.reply.created`) or name them after the vendor
   * (`discussion_created`, `event_attended`). Each spelling needs a weight so
   * the community's most active people do not sort level with its lurkers.
   */
  it.each([
    ['flarum', 'discussion_created', 3],
    ['verint', 'discussion_created', 3],
    ['discord', 'thread_created', 3],
    ['vanilla', 'vanilla.discussion.created', 3],
    ['bettermode', 'bettermode.post.published', 3],
    ['gainsight-cc', 'gainsight-cc.conversation.created', 3],
    ['gainsight-cc', 'gainsight-cc.question.created', 3],
    ['gainsight-cc', 'gainsight-cc.article.created', 3],
    ['gainsight-cc', 'gainsight-cc.idea.created', 3],
    ['gainsight-cc', 'gainsight-cc.productUpdate.created', 3],
    ['gradual', 'gradual.forum_post_created', 3],
    ['circle', 'event_created', 3],
    ['meetup', 'event_hosted', 3],
    ['bevy', 'event_published', 3],
    ['gainsight-cc', 'gainsight-cc.answer.accepted', 5],
    ['circle', 'comment_created', 1],
    ['verint', 'reply_created', 1],
    ['vanilla', 'vanilla.comment.created', 1],
    ['bettermode', 'bettermode.reply.published', 1],
    ['gainsight-cc', 'gainsight-cc.reply.created', 1],
    ['gainsight-cc', 'gainsight-cc.answer.created', 1],
    ['gradual', 'gradual.forum_comment_created', 1],
    ['circle', 'event_rsvp', 1],
    ['luma', 'event_registered', 1],
    ['luma', 'event_attended', 1],
    ['gradual', 'gradual.event_attended', 1],
    ['gradual', 'gradual.event_checked_in', 1],
  ])('weighs %s’s %s as %i', (_source, type, weight) => {
    expect(IMPACT_WEIGHTS[type]).toBe(weight);
  });

  it.each([
    'vanilla.reaction.added',
    'vanilla.member.joined',
    'bettermode.reaction.added',
    'bettermode.member.created',
    'gradual.forum_post_upvoted',
    'event_registration_cancelled',
    'chapter_joined',
    'like',
  ])('leaves the non-contribution %s at 0', (type) => {
    expect(IMPACT_WEIGHTS[type] ?? 0).toBe(0);
  });
});

/*
 * `post_created` is Circle's thread root and Discourse's and Flarum's reply
 * (both write the topic as `topic_created` / `discussion_created`). Keyed on
 * type alone, every Discourse reply would weigh as much as a topic.
 */
it.each([
  ['discourse', 'post_created', 1],
  ['flarum', 'post_created', 1],
  ['circle', 'post_created', 3],
  ['discourse', 'topic_created', 3],
  ['flarum', 'discussion_created', 3],
  ['github', 'comment', 1],
  ['discourse', 'mystery', 0],
  ['generic', 'constructor', 0],
  ['discourse', '__proto__', 0],
  ['flarum', 'toString', 0],
  ['constructor', 'length', 0],
])('weighs %s’s %s as %i', (source, type, weight) => {
  expect(impactWeightOf(source, type)).toBe(weight);
});
