import type { ActivityEvent } from '@ocmgr/core';

/**
 * The conversation an event belongs to, out of what the connector recorded.
 *
 * Derived here rather than in each connector so that the shape is one shape:
 * "has anybody answered this" reads one column across every source, and a
 * connector that starts reporting threads tomorrow gets the feature by putting
 * a key in its payload rather than by learning a convention.
 *
 * A **root** carries the ref that names itself — a Slack message with no
 * `thread_ts` is the head of its own thread — which is what lets the read side
 * ask "is there anything later under this ref" without a second column saying
 * which rows are roots.
 *
 * Null where nothing says. That is "we do not know", and `needsReply` treats it
 * as such rather than as "nobody replied".
 */
export function threadRefOf(a: ActivityEvent): string | null {
  const payload = (a.payload ?? {}) as Record<string, unknown>;
  const str = (k: string): string | undefined => {
    const v = payload[k];
    if (typeof v === 'string' && v !== '') return v;
    if (typeof v === 'number') return String(v);
    return undefined;
  };
  /*
   * An explicit `thread_ref` wins over every derivation below. A connector that
   * knows which conversation an event belongs to should be able to say so
   * outright rather than encoding it in the shape of a payload key this
   * function happens to recognise.
   */
  const explicit = str('thread_ref');
  if (explicit !== undefined) return explicit;
  if (a.source === 'slack') {
    const channel = str('channel');
    if (channel === undefined) return null;
    // A reply names its parent; a root names itself, via the `ts` in its own
    // external id (`msg:<channel>:<ts>`, `reaction:<channel>:<ts>`).
    const parent = str('thread_ts') ?? str('message_ts');
    if (parent !== undefined) return `slack:${channel}:${parent}`;
    const ts = a.externalId.split(':').pop();
    return ts === undefined || ts === '' ? null : `slack:${channel}:${ts}`;
  }
  if (a.source === 'discourse') {
    const topic = str('topic_id');
    return topic === undefined ? null : `discourse:topic:${topic}`;
  }
  if (a.source === 'github') {
    const repo = str('repo');
    const number = str('number') ?? str('discussion') ?? str('issue');
    if (repo === undefined || number === undefined) return null;
    return `github:${repo}#${number}`;
  }
  const thread = str('thread');
  if (thread !== undefined) return `${a.source}:${thread}`;
  const scoped = (kind: string, id: string | undefined) =>
    id === undefined || id === '' ? null : `${a.source}:${kind}:${id}`;
  switch (a.source) {
    case 'flarum':
      return scoped('discussion', str('discussion_id'));
    case 'verint':
      return scoped('thread', str('thread_id'));
    case 'gradual':
      return scoped('post', str('forumPostId'));
    case 'circle':
      if (a.type === 'event_created' || a.type === 'event_rsvp')
        return scoped(
          'event',
          a.type === 'event_rsvp'
            ? str('eventId')
            : /^(?:[0-9]+:)?event_created:([0-9]+)$/.exec(a.externalId)?.[1],
        );
      return scoped(
        'post',
        str('postId') ??
          (a.type === 'post_created'
            ? /^(?:[0-9]+:)?post_created:([0-9]+)$/.exec(a.externalId)?.[1]
            : undefined),
      );
    case 'vanilla':
      return scoped(
        'discussion',
        str('discussionId') ??
          (str('parentExternalId')?.startsWith('discussion:')
            ? str('parentExternalId')?.slice(11)
            : undefined) ??
          (a.type === 'vanilla.discussion.created' ? str('recordId') : undefined),
      );
    case 'gainsight-cc': {
      const parent = str('parentExternalId');
      return scoped(
        'topic',
        parent?.startsWith('topic:')
          ? parent.slice(6)
          : a.externalId.startsWith('topic:')
            ? str('publicId')
            : undefined,
      );
    }
    case 'dev':
      return scoped(
        'article',
        str('article_id') ??
          (a.externalId.startsWith('article:') ? a.externalId.slice(8) : undefined),
      );
    case 'stackoverflow':
      return scoped('question', str('question_id'));
  }
  return null;
}
