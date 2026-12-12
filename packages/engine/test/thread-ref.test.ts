import { GenericConfig, mapGenericPayload } from '@ocmgr/connector-generic';
import type { ActivityEvent } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { threadRefOf } from '../src/thread-ref.js';

const event = (
  source: ActivityEvent['source'],
  type: string,
  externalId: string,
  payload: Record<string, unknown>,
): ActivityEvent => ({
  source,
  type,
  externalId,
  payload,
  connectionId: 'c',
  identityExternalId: 'u',
  ingestRunId: 'r',
  occurredAt: '2026-10-30T00:00:00Z',
});

describe('shared conversation references', () => {
  it.each([
    ['flarum', 'discussion_created', 'discussion:1', { discussion_id: '1' }, 'flarum:discussion:1'],
    ['flarum', 'post_created', 'post:2', { discussion_id: '1' }, 'flarum:discussion:1'],
    ['verint', 'discussion_created', 'thread:1', { thread_id: '1' }, 'verint:thread:1'],
    [
      'verint',
      'reply_created',
      'reply:2',
      { thread_id: '1', parentExternalId: 'reply:99' },
      'verint:thread:1',
    ],
    ['circle', 'post_created', 'post_created:1', {}, 'circle:post:1'],
    ['circle', 'post_created', '123:post_created:1', {}, 'circle:post:1'],
    ['circle', 'event_created', '123:event_created:5', {}, 'circle:event:5'],
    ['circle', 'event_rsvp', '123:rsvp:9:date:yes', { eventId: '5' }, 'circle:event:5'],
    ['circle', 'event_created', 'unknown', {}, null],
    ['circle', 'post_created', 'unrecognised', {}, null],
    ['circle', 'post_created', '123:comment_created:1', {}, null],
    [
      'circle',
      'comment_created',
      'comment_created:2',
      { postId: '1', parentCommentId: '99' },
      'circle:post:1',
    ],
    [
      'vanilla',
      'vanilla.discussion.created',
      'discussion:1',
      { recordId: '1' },
      'vanilla:discussion:1',
    ],
    [
      'vanilla',
      'vanilla.comment.created',
      'comment:2',
      { discussionId: '1', parentExternalId: 'comment:99' },
      'vanilla:discussion:1',
    ],
    [
      'gainsight-cc',
      'gainsight-cc.question.created',
      'topic:1',
      { publicId: '1' },
      'gainsight-cc:topic:1',
    ],
    [
      'gainsight-cc',
      'gainsight-cc.reply.created',
      'reply:2',
      { publicId: '2', parentExternalId: 'topic:1' },
      'gainsight-cc:topic:1',
    ],
    ['gradual', 'gradual.forum_post_created', 'hash1', { forumPostId: '1' }, 'gradual:post:1'],
    [
      'gradual',
      'gradual.forum_comment_created',
      'hash2',
      { forumPostId: '1', forumCommentId: '2' },
      'gradual:post:1',
    ],
    ['dev', 'article', 'article:1', {}, 'dev:article:1'],
    ['dev', 'comment', 'comment:2', { article_id: 1, parent_comment_id: '99' }, 'dev:article:1'],
    ['stackoverflow', 'question', 'question:1', { question_id: 1 }, 'stackoverflow:question:1'],
    ['stackoverflow', 'answer', 'answer:2', { question_id: 1 }, 'stackoverflow:question:1'],
    [
      'stackoverflow',
      'comment',
      'comment:3',
      { question_id: 1, post_id: 2 },
      'stackoverflow:question:1',
    ],
    ['slack', 'message', 'msg:C1:100', { channel: 'C1' }, 'slack:C1:100'],
    ['slack', 'message', 'msg:C1:200', { channel: 'C1', thread_ts: '100' }, 'slack:C1:100'],
    ['discourse', 'post_created', 'post:2', { topic_id: 1 }, 'discourse:topic:1'],
    ['github', 'comment', 'comment:2', { repo: 'org/repo', issue: 1 }, 'github:org/repo#1'],
  ] as const)('%s %s joins its root', (source, type, id, payload, expected) => {
    expect(threadRefOf(event(source, type, id, payload))).toBe(expected);
  });
  it('honours explicit references and leaves unknown relationships unknown', () => {
    expect(
      threadRefOf(event('discord', 'message', 'message:2', { thread_ref: 'discord:thread:1' })),
    ).toBe('discord:thread:1');
    expect(threadRefOf(event('generic', 'comment', '2', { thread_ref: 'reddit:post:t3_1' }))).toBe(
      'reddit:post:t3_1',
    );
    for (const source of [
      'circle',
      'flarum',
      'vanilla',
      'verint',
      'gradual',
      'stackoverflow',
      'discord',
      'bettermode',
    ] as const)
      expect(threadRefOf(event(source, 'member_joined', '1', {}))).toBeNull();
    expect(threadRefOf(event('stackoverflow', 'comment', '2', { post_id: 1 }))).toBeNull();
  });
  it('threads standard-format pushes that name a threadId, keeping a short title', () => {
    const page = mapGenericPayload(
      {
        connectionId: 'c',
        ingestRunId: 'r',
        config: GenericConfig.parse({}),
        credentials: {},
        now: () => '2026-11-07T00:00:00.000Z',
      },
      {
        activities: [
          {
            id: 'm1',
            userId: 'ada',
            type: 'message',
            occurredAt: '2026-11-06T10:00:00Z',
            threadId: 'topic-7',
            title: 'Help',
          },
          {
            id: 'm2',
            userId: 'tom',
            type: 'message',
            occurredAt: '2026-11-06T11:00:00Z',
            threadId: 'topic-7',
          },
          { id: 'm3', userId: 'tom', type: 'message', occurredAt: '2026-11-06T12:00:00Z' },
        ],
      },
    );
    expect(page.activities.map(threadRefOf)).toEqual(['generic:topic-7', 'generic:topic-7', null]);
    // A short title is stored beside the thread id (ADR 0037's amendment).
    expect(page.activities[0]?.payload).toEqual({ thread: 'topic-7', title: 'Help' });
    expect(page.activities[1]?.payload).toEqual({ thread: 'topic-7' });
  });
});
