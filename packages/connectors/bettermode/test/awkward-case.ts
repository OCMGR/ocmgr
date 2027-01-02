import {
  type Case,
  collect,
  context,
  now,
  page,
  request,
  transport,
} from '../../registry/test/awkward.js';
import { BettermodeConfig, createBettermodeConnector } from '../src/index.js';
export default {
  kind: 'bettermode',
  gaps: {
    refuses: /pagination did not advance/,
    reason: 'An empty page that promises more looks like a source that is not moving on.',
  },
  changes: (['walk', 'hook'] as const).map((source) => ({
    input: 'spaces',
    source,
    action: 'remove',
    fragments: ['us:n:701'],
    reason: 'A whitespace-only name no longer creates a profile observation.',
  })),

  name: true,
  read({ rows, size }) {
    const posts = rows.map((r) => ({
      id: r.id,
      networkId: 'n',
      spaceId: 's',
      createdById: r.author,
      isAnonymous: false,
      status: 'PUBLISHED',
      createdAt: r.time,
      publishedAt: r.time,
      repliesCount: 0,
      reactions: [],
      createdBy: {
        member: {
          id: r.author,
          networkId: 'n',
          name: r.name,
          username: r.fallback,
          url: r.url,
          createdAt: r.time,
          updatedAt: now,
        },
      },
    }));
    const fetch = transport((_, body) => {
      if (body.includes('OcmgrToken')) return { data: { limitedToken: { accessToken: 'token' } } };
      const n = Number(JSON.parse(body).variables?.after ?? 0) + 1;
      const nodes = body.includes('posts(') ? page(posts, size, n) : [];
      const pageInfo = {
        hasNextPage: n * size < posts.length,
        endCursor: String(n),
      };
      return {
        data: {
          members: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          posts: { nodes, pageInfo },
        },
      };
    });
    return collect(
      createBettermodeConnector({ fetch }),
      context(BettermodeConfig.parse({ networkId: 'n', pageSize: size }), {
        clientId: 'client',
        clientSecret: 'key',
      }),
      posts.map((object) =>
        request({
          networkId: 'n',
          context: 'NETWORK',
          type: 'SUBSCRIPTION',
          data: {
            id: object.id,
            name: 'post.published',
            time: now,
            actor: { id: object.createdById },
            object,
            target: { networkId: 'n' },
          },
        }),
      ),
    );
  },
} satisfies Case;
