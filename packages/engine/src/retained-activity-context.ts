import { ActivityContext, type ActivityEvent } from '@ocmgr/core';

/** Only source metadata already retained by reviewed parsers; never infer a recipient from co-participation. */
export function retainedActivityContext(event: ActivityEvent): ActivityContext | undefined {
  // Unknown visibility is not permission. Private markers take precedence over
  // explicit context, including on generic pushes and historical provider metadata.
  const p0 = event.payload;
  if (
    p0.is_private === true ||
    p0.private === true ||
    p0.restricted === true ||
    p0.is_im === true ||
    p0.is_mpim === true ||
    (p0.channel_type !== undefined && p0.channel_type !== 'channel') ||
    [p0.visibility, p0.networkVisibility, event.context?.visibility].some(
      (v) => v !== undefined && v !== 'public',
    )
  )
    return;
  if (event.context?.visibility !== 'public' && p0.networkVisibility !== 'public') return;
  if (event.context) return ActivityContext.parse(event.context);
  const p = event.payload;
  const field = (key: string): string | undefined => {
    const value = p[key];
    return typeof value === 'string' && value.length
      ? value
      : typeof value === 'number' && Number.isSafeInteger(value)
        ? String(value)
        : undefined;
  };
  const result = (
    contentKey: string,
    kind?: 'reply' | 'root_response' | 'answer',
    targetContentKey?: string,
    targetIdentityExternalId?: string,
  ): ActivityContext =>
    ActivityContext.parse({
      version: 1,
      contentKey,
      ...(kind && (targetContentKey || targetIdentityExternalId)
        ? {
            response: {
              kind,
              ...(targetContentKey ? { targetContentKey } : {}),
              ...(targetIdentityExternalId ? { targetIdentityExternalId } : {}),
            },
          }
        : {}),
    });
  const parent = field('parentExternalId');
  switch (event.source) {
    case 'discourse': {
      const topic = field('topic_id');
      if (!topic || !['topic_created', 'post_created'].includes(event.type)) return;
      const number = event.type === 'topic_created' ? '1' : field('post_number');
      if (!number) return;
      const target = field('reply_to_post_number');
      return result(
        `topic:${topic}:post:${number}`,
        target ? 'reply' : 'root_response',
        number === '1' ? undefined : `topic:${topic}:post:${target ?? '1'}`,
      );
    }
    case 'dev': {
      if (event.type === 'article') return result(event.externalId);
      if (event.type !== 'comment') return;
      const parent = field('parent_comment_id'),
        article = field('article_id');
      return result(
        event.externalId,
        parent ? 'reply' : 'root_response',
        parent ? `comment:${parent}` : article ? `article:${article}` : undefined,
      );
    }
    case 'discord': {
      if (event.type !== 'message') return;
      const target = field('reply_to_message_id');
      return result(
        event.externalId,
        'reply',
        target ? `message:${target}` : undefined,
        target ? field('targetIdentityExternalId') : undefined,
      );
    }
    case 'github': {
      const repo = field('repo'),
        number = field('number');
      if (['issue', 'pr'].includes(event.type) && repo && number)
        return result(`github:${repo}#${number}`);
      if (event.type === 'discussion') return result(event.externalId);
      if (event.type !== 'comment') return;
      const target = field('in_reply_to_id');
      const discussion = field('discussion');
      return result(
        event.externalId,
        'root_response',
        target && repo
          ? `review_comment:${repo}:${target}`
          : discussion && repo
            ? `discussion:${repo}#${discussion}`
            : repo && number
              ? `github:${repo}#${number}`
              : undefined,
      );
    }
    case 'slack': {
      if (event.type !== 'message' || !event.externalId.startsWith('msg:')) return;
      const channel = field('channel');
      const thread = field('thread_ts');
      return result(
        event.externalId,
        'root_response',
        channel && thread ? `msg:${channel}:${thread}` : undefined,
      );
    }
    case 'bettermode': {
      const post = field('postId');
      if (
        !post ||
        !['bettermode.post.published', 'bettermode.reply.published'].includes(event.type)
      )
        return;
      const target = field('parentPostId');
      return result(
        `post:${post}`,
        'reply',
        target ? `post:${target}` : undefined,
        field('parentIdentityExternalId'),
      );
    }
    case 'circle': {
      if (!['post_created', 'comment_created'].includes(event.type)) return;
      const match = /:(post_created|comment_created):([^:]+)$/.exec(event.externalId);
      if (!match) return;
      const parentComment = field('parentCommentId'),
        post = field('postId');
      return result(
        `${event.type === 'post_created' ? 'post' : 'comment'}:${match[2]}`,
        parentComment ? 'reply' : 'root_response',
        event.type === 'comment_created'
          ? parentComment
            ? `comment:${parentComment}`
            : post
              ? `post:${post}`
              : undefined
          : undefined,
      );
    }
    case 'vanilla':
      if (!['vanilla.discussion.created', 'vanilla.comment.created'].includes(event.type)) return;
      return result(
        event.externalId,
        parent?.startsWith('comment:') ? 'reply' : 'root_response',
        parent,
      );
    case 'verint':
      if (!['discussion_created', 'reply_created'].includes(event.type)) return;
      return result(
        event.externalId,
        parent?.startsWith('reply:') ? 'reply' : 'root_response',
        parent,
        field('targetIdentityExternalId'),
      );
    case 'flarum':
      if (!['discussion_created', 'post_created'].includes(event.type)) return;
      return result(event.externalId, 'root_response', parent, field('targetIdentityExternalId'));
    case 'gainsight-cc':
      // answer.created is a later distinction of the same reply, not a second interaction.
      if (
        !(event.externalId.startsWith('topic:') && event.type.endsWith('.created')) &&
        event.type !== 'gainsight-cc.reply.created'
      )
        return;
      return result(event.externalId, 'root_response', parent, field('parentAuthorExternalId'));
    case 'stackoverflow': {
      if (!['question', 'answer'].includes(event.type)) return;
      const question = field('question_id');
      return result(
        event.externalId,
        'answer',
        event.type === 'answer' && question ? `question:${question}` : undefined,
      );
    }
    default:
      return;
  }
}
