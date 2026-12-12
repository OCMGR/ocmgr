import type { ActivityEvent } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { safeNetworkRef } from '../src/network-ref.js';
import { retainedActivityContext } from '../src/retained-activity-context.js';

const event = (
  source: ActivityEvent['source'],
  type: string,
  externalId: string,
  payload: Record<string, unknown> = {},
): ActivityEvent => ({
  source,
  type,
  externalId,
  payload: { networkVisibility: 'public', ...payload },
  connectionId: '00000000-0000-4000-8000-000000000001',
  identityExternalId: 'author',
  occurredAt: '2026-10-25T00:00:00Z',
});
describe('retained source reply attribution', () => {
  it.each([
    [
      event('discourse', 'post_created', 'post:3', {
        topic_id: 9,
        post_number: 3,
        reply_to_post_number: 2,
      }),
      'topic:9:post:3',
      'reply',
      'topic:9:post:2',
    ],
    [
      event('discourse', 'post_created', 'post:3', { topic_id: 9, post_number: 3 }),
      'topic:9:post:3',
      'root_response',
      'topic:9:post:1',
    ],
    [
      event('dev', 'comment', 'comment:2', { article_id: 9, parent_comment_id: '1' }),
      'comment:2',
      'reply',
      'comment:1',
    ],
    [
      event('discord', 'message', 'message:2', { reply_to_message_id: '1' }),
      'message:2',
      'reply',
      'message:1',
    ],
    [
      event('github', 'comment', 'review_comment:o/r:2', {
        repo: 'o/r',
        number: 9,
        in_reply_to_id: 1,
      }),
      'review_comment:o/r:2',
      'root_response',
      'review_comment:o/r:1',
    ],

    [
      event('slack', 'message', 'msg:C1:2', { channel: 'C1', thread_ts: '1' }),
      'msg:C1:2',
      'root_response',
      'msg:C1:1',
    ],
    [
      event('bettermode', 'bettermode.reply.published', 'timestamp-hash', {
        postId: '2',
        parentPostId: '1',
      }),
      'post:2',
      'reply',
      'post:1',
    ],
    [
      event('circle', 'comment_created', 'community:comment_created:2', {
        parentCommentId: '1',
        postId: 'root',
      }),
      'comment:2',
      'reply',
      'comment:1',
    ],
    [
      event('circle', 'comment_created', 'community:comment_created:2', { postId: 'root' }),
      'comment:2',
      'root_response',
      'post:root',
    ],
    [
      event('vanilla', 'vanilla.comment.created', 'comment:2', { parentExternalId: 'comment:1' }),
      'comment:2',
      'reply',
      'comment:1',
    ],
    [
      event('verint', 'reply_created', 'reply:2', { parentExternalId: 'thread:1' }),
      'reply:2',
      'root_response',
      'thread:1',
    ],
    [
      event('flarum', 'post_created', 'post:2', { parentExternalId: 'discussion:1' }),
      'post:2',
      'root_response',
      'discussion:1',
    ],
    [
      event('gainsight-cc', 'gainsight-cc.reply.created', 'reply:2', {
        parentExternalId: 'topic:1',
      }),
      'reply:2',
      'root_response',
      'topic:1',
    ],
    [
      event('stackoverflow', 'answer', 'answer:2', { question_id: 1 }),
      'answer:2',
      'answer',
      'question:1',
    ],
  ] as const)('normalizes %j', (input, key, kind, parent) => {
    expect(retainedActivityContext(input)).toEqual({
      version: 1,
      contentKey: key,
      response: { kind, targetContentKey: parent },
    });
  });
  it('stores roots for future attribution and excludes reactions/answer awards', () => {
    expect(retainedActivityContext(event('circle', 'post_created', 'c:post_created:1'))).toEqual({
      version: 1,
      contentKey: 'post:1',
    });
    expect(
      retainedActivityContext(event('gainsight-cc', 'gainsight-cc.question.created', 'topic:1')),
    ).toEqual({ version: 1, contentKey: 'topic:1' });
    expect(
      retainedActivityContext(
        event('gainsight-cc', 'gainsight-cc.answer.created', 'answer:2', {
          parentExternalId: 'topic:1',
        }),
      ),
    ).toBeUndefined();
    expect(
      retainedActivityContext(
        event('slack', 'reaction', 'reaction:2', { channel: 'C1', thread_ts: '1' }),
      ),
    ).toBeUndefined();
  });
});

describe('network visibility boundary', () => {
  it.each([
    'discord',
    'slack',
    'github',
    'discourse',
    'dev',
    'stackoverflow',
    'bettermode',
    'circle',
    'vanilla',
    'verint',
    'flarum',
    'gainsight-cc',
    'gradual',
    'generic',
  ] as const)('does not accept unknown or restricted %s context', (source) => {
    for (const visibility of [undefined, 'private', 'restricted', 'direct']) {
      const input = event(source, 'comment', 'reply', { networkVisibility: visibility });
      input.context = {
        version: 1,
        contentKey: 'reply',
        response: { kind: 'reply', targetContentKey: 'root' },
      };
      expect(retainedActivityContext(input)).toBeUndefined();
    }
  });
});

it('accepts only reviewed identifier-only permalink shapes', () => {
  const safe = 'https://discord.com/channels/1/2/3';
  expect(safeNetworkRef('discord', safe)).toBe(safe);
  for (const ref of [
    `${safe}?email=a%40example.test`,
    `${safe}#private-message`,
    safe.replace('/3', '/alice@example.test'),
    safe.replace('discord.com', 'discord.com.example.test'),
    safe.replace('https://', 'https://alice:secret@'),
    `${safe}/quoted%20text`,
    'mailto:a@example.test',
  ]) {
    expect(safeNetworkRef('discord', ref)).toBeNull();
  }
  expect(safeNetworkRef('generic', safe)).toBeNull();
});
