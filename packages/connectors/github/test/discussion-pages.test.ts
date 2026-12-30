import { describe, expect, it } from 'vitest';
import type { GitHubClient } from '../src/client.js';
import { GitHubConfig, GitHubCursor } from '../src/config.js';
import { fetchStream } from '../src/streams.js';

const ctx = { connectionId: 'conn', ingestRunId: 'run', now: () => '2026-10-25T00:00:00Z' };
const config = GitHubConfig.parse({ org: 'acme' });
const root = { repoIndex: 0, stream: 'discussions' as const, page: 1 };
const info = (after: string | null = null) => ({ hasNextPage: after !== null, endCursor: after });
const author = { login: 'alice', databaseId: 1 };
const comment = (id: string, replies = 0) => ({
  id,
  url: `https://github.com/acme/widgets/discussions/10#${id}`,
  createdAt: ctx.now(),
  author,
  replies: { totalCount: replies },
});
function clientFor(read: (q: string, v: Record<string, unknown>) => unknown) {
  return {
    graphql: async (q: string, v: Record<string, unknown>) => ({ data: read(q, v), errors: [] }),
  } as unknown as GitHubClient;
}
const pending = {
  ...root,
  discussion: {
    number: 10,
    nextDiscussion: 'next-root',
    commentsAfter: 'next-comments',
    replyParents: ['c1'],
  },
};

describe('Discussion comment and reply checkpoints', () => {
  it('drains replies and later comment pages before advancing the outer discussion', async () => {
    const seen: Record<string, unknown>[] = [];
    const client = clientFor((query, variables) => {
      seen.push(variables);
      if (query.includes('discussions(first:'))
        return {
          repository: {
            discussions: {
              pageInfo: info('next-root'),
              nodes: [
                {
                  number: 10,
                  createdAt: ctx.now(),
                  url: 'https://github.com/acme/widgets/discussions/10',
                  author,
                  comments: {
                    pageInfo: info('next-comments'),
                    nodes: Array.from({ length: 100 }, (_, i) =>
                      comment(`c${i}`, i === 0 ? 101 : 0),
                    ),
                  },
                },
              ],
            },
          },
        };
      if (query.includes('node(id:'))
        return {
          node: {
            discussion: { number: 10, repository: { nameWithOwner: 'acme/widgets' } },
            replies: {
              pageInfo: info(variables.after ? null : 'next-replies'),
              nodes: variables.after
                ? [{ ...comment('reply101'), replyTo: null }]
                : Array.from({ length: 100 }, (_, i) => ({
                    ...comment(`reply${i}`),
                    replyTo: { id: 'c0' },
                  })),
            },
          },
        };
      return {
        repository: { discussion: { comments: { pageInfo: info(), nodes: [comment('c100')] } } },
      };
    });
    const first = await fetchStream(client, ctx, config, root, 'acme/widgets');
    expect(first.activities).toHaveLength(101);
    expect(first.discussion?.replyParents).toEqual(['c0']);
    expect(first.nextPage).toBe(1);
    // Resume from persisted JSON, exactly as the worker does between pages.
    let cursor = GitHubCursor.parse(
      JSON.parse(JSON.stringify({ ...root, page: first.nextPage, discussion: first.discussion })),
    );
    const replies = await fetchStream(client, ctx, config, cursor, 'acme/widgets');
    expect(replies.activities).toHaveLength(100);
    expect(replies.discussion?.replyAfter).toBe('next-replies');
    expect(replies.activities[0]?.context?.response).toEqual({
      kind: 'reply',
      targetContentKey: 'discussion_comment:acme/widgets:c0',
    });
    cursor = GitHubCursor.parse({ ...cursor, discussion: replies.discussion });
    const lastReply = await fetchStream(client, ctx, config, cursor, 'acme/widgets');
    expect(lastReply.activities).toHaveLength(1);
    // The replies connection still names the parent when replyTo is absent.
    expect(lastReply.activities[0]?.context?.response).toEqual({
      kind: 'reply',
      targetContentKey: 'discussion_comment:acme/widgets:c0',
    });
    expect(lastReply.discussion?.replyParents).toEqual([]);
    cursor = GitHubCursor.parse({ ...cursor, discussion: lastReply.discussion });
    const lastComments = await fetchStream(client, ctx, config, cursor, 'acme/widgets');
    expect(lastComments.activities[0]?.context?.response).toEqual({
      kind: 'root_response',
      targetContentKey: 'discussion:acme/widgets#10',
    });
    expect(lastComments.nextPage).toBe('next-root');
    expect(lastComments.discussion).toBeUndefined();
    expect(seen.map((v) => v.after)).toEqual([
      null,
      null,
      null,
      'next-replies',
      'next-replies',
      'next-comments',
    ]);
  });
  it('walks replies to an anonymous parent and reports a vanished parent without abandoning siblings', async () => {
    const initial = clientFor(() => ({
      repository: {
        discussions: {
          pageInfo: info(),
          nodes: [
            {
              number: 10,
              url: '',
              createdAt: ctx.now(),
              author: null,
              comments: {
                pageInfo: info(),
                nodes: [{ ...comment('deleted-author', 2), author: null }],
              },
            },
          ],
        },
      },
    }));
    const page = await fetchStream(initial, ctx, config, root, 'acme/widgets');
    expect(page.activities).toEqual([]);
    expect(page.discussion?.replyParents).toEqual(['deleted-author']);
    const gone = await fetchStream(
      clientFor(() => ({ node: null })),
      ctx,
      config,
      { ...pending, discussion: { ...pending.discussion, replyParents: ['gone', 'still-here'] } },
      'acme/widgets',
    );
    expect(gone.unavailableChildren).toBe(1);
    expect(gone.discussion?.replyParents).toEqual(['still-here']);
  });
  it('refuses foreign-repository checkpoints and non-advancing cursors', async () => {
    const foreign = clientFor((query, variables) => {
      expect(query).toContain('@include(if: $readReplies)');
      expect(variables.readReplies).toBe(false);
      return {
        node: { discussion: { number: 10, repository: { nameWithOwner: 'another/repo' } } },
      };
    });
    await expect(fetchStream(foreign, ctx, config, pending, 'acme/widgets')).rejects.toThrow(
      'different repository',
    );
    const stuck = clientFor(() => ({
      node: {
        discussion: { number: 10, repository: { nameWithOwner: 'acme/widgets' } },
        replies: { nodes: [], pageInfo: info('same') },
      },
    }));
    await expect(
      fetchStream(
        stuck,
        ctx,
        config,
        { ...pending, discussion: { ...pending.discussion, replyAfter: 'same' } },
        'acme/widgets',
      ),
    ).rejects.toThrow('did not advance');
  });
  it('fails partial child pages so retries keep the same checkpoint', async () => {
    const client = {
      graphql: async () => ({
        data: { node: null },
        errors: [{ type: 'INTERNAL', message: 'timeout' }],
      }),
    } as unknown as GitHubClient;
    await expect(fetchStream(client, ctx, config, pending, 'acme/widgets')).rejects.toThrow(
      'timeout',
    );
  });
});
