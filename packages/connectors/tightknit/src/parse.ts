import {
  type ActivityEvent,
  type ConnectorContext,
  type ThreadFact,
  textPrefix,
  transientBody,
} from '@ocmgr/core';
import { z } from 'zod';
export const Feed = z.object({
  id: z.string().min(1),
  slack_channel_id: z.string().nullable(),
  slack_channel_name: z.string().nullable(),
  /** Nullable in the v0 contract; only an explicit `true` is known to be private. */
  slack_channel_is_private: z.boolean().nullish(),
  label: z.string(),
  is_archived: z.boolean(),
});
export type Feed = z.infer<typeof Feed>;
export const Post = z.object({
  id: z.string().min(1),
  source: z.enum(['slack', 'site']),
  title: z.string(),
  content_created_at: z.iso.datetime({ offset: true }),
  /**
   * Required by the v0 contract, optional here: they are read only to decide
   * where an incremental walk may stop (see the posts phase), never stored.
   */
  created_at: z.iso.datetime({ offset: true }).nullish(),
  latest_activity_at: z.iso.datetime({ offset: true }).nullish(),
  body_plaintext: z.string(),
  /** The post's comment count as Tightknit reports it: a thread fact's `answerCount`. */
  comments_count: z.number().int().nonnegative().nullish(),
  /** Non-empty when an answer was selected (or marked best). */
  selected_answer_message_ids: z.array(z.string()).nullish(),
  author: z.object({ slack_user_id: z.string().nullish() }),
  slack_message: z
    .object({
      message_ts: z.number().finite().positive().nullish(),
      permalink: z.string().nullish(),
    })
    .nullish(),
});
export type Post = z.infer<typeof Post>;
/** The public v0 contract represents Slack timestamps as numbers, Slack as six-decimal strings. */
export function slackTimestamp(value: number | null | undefined): string | null {
  if (value == null || !Number.isFinite(value) || value <= 0 || value >= 1e10) return null;
  return value.toFixed(6);
}
export function parsePost(
  ctx: ConnectorContext<unknown>,
  feed: Feed,
  post: Post,
  known: ReadonlySet<string>,
): ActivityEvent | null {
  const user = post.author.slack_user_id;
  const ts = slackTimestamp(post.slack_message?.message_ts);
  if (post.source !== 'site' || !user || !known.has(user) || !ts || !feed.slack_channel_id)
    return null;
  return {
    source: 'slack',
    connectionId: ctx.connectionId,
    ingestRunId: ctx.ingestRunId,
    externalId: `msg:${feed.slack_channel_id}:${ts}`,
    identityExternalId: user,
    type: 'message',
    occurredAt: post.content_created_at,
    ref: `#${feed.slack_channel_name?.trim() || feed.slack_channel_id}`,
    payload: {
      channel: feed.slack_channel_id,
      title: post.title,
      length: post.body_plaintext.length,
      origin: 'tightknit_site',
      tightknit_post_id: post.id,
    },
    ...transientBody(post.body_plaintext),
  };
}

/**
 * What a post says about its thread, for every post the stream reads,
 * Slack-authored or site-authored: the title Slack never gives a
 * Slack-authored post, its link, and whether an answer was chosen. Keyed by
 * the thread ref the Slack connection already derives for the root
 * (`slack:<channel>:<ts>`); a post with no usable message ts cannot be keyed
 * and yields none. No body, ever.
 *
 * The contract gives no time an answer was chosen. `answeredAt` is the post's
 * `latest_activity_at` (else the read time): when it was observed answered,
 * which the upsert keeps for as long as the thread stays answered.
 */
export function postFact(
  ctx: ConnectorContext<unknown>,
  feed: Feed,
  post: Post,
): ThreadFact | null {
  const ts = slackTimestamp(post.slack_message?.message_ts);
  if (!ts || !feed.slack_channel_id) return null;
  const answered = (post.selected_answer_message_ids?.length ?? 0) > 0;
  const permalink = post.slack_message?.permalink;
  return {
    threadRef: `slack:${feed.slack_channel_id}:${ts}`,
    title: post.title.trim() === '' ? null : textPrefix(post.title, 2000),
    url:
      typeof permalink === 'string' && /^https:\/\//.test(permalink)
        ? textPrefix(permalink, 2048)
        : null,
    answeredAt: answered ? (post.latest_activity_at ?? ctx.now()) : null,
    answerCount: post.comments_count ?? 0,
    origin: post.source,
    postedAt: post.content_created_at,
    rootExternalId: post.author.slack_user_id || null,
    source: 'tightknit',
  };
}
