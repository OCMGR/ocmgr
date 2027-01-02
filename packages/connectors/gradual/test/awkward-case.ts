import type { PresenceChange } from '../../registry/test/awkward.js';
import {
  baseUrl,
  type Case,
  collect,
  context,
  now,
  page,
  request,
  transport,
} from '../../registry/test/awkward.js';
import { createGradualConnector, GradualConfig } from '../src/index.js';
export default {
  kind: 'gradual',
  gaps: {
    refuses: /non-advancing change-feed page/,
    reason: 'Gradual leaves out the next cursor on an empty page, so nothing says where to go on.',
  },
  changes: [
    ...(['walk', 'hook'] as const).map(
      (source): PresenceChange => ({
        input: 'impossible',
        source,
        action: 'remove',
        activities: [
          [
            '2004da4e6fcfbcf31844e9181e54499526320339e223845c89efa253765e29c0',
            'community.example.com:701',
            null,
          ],
        ],
        fragments: [
          ...(source === 'hook' ? Array<string>(3).fill('community.example.com:701') : []),
          ['community.example.com:701', 'joined_at', '2026-03-02T09:10:11.000Z'],
        ],
        reason:
          'Reject an impossible signup date. The invalid delivery has no other event, while the feed retains the profile.',
      }),
    ),
    {
      input: 'twice',
      source: 'walk',
      action: 'add',
      activities: [
        [
          'a76e222938690664966847128ccdf358526dbe0944d9a921baa7a39314b768dd',
          'community.example.com:701',
          null,
        ],
      ],
      fragments: [
        'community.example.com:701',
        'community.example.com:701',
        'community.example.com:701',
        ['community.example.com:701', 'joined_at', '2026-02-20T09:10:11.123Z'],
      ],
      reason: 'Read one copy of the signup instead of refusing the page.',
    },
  ],

  name: true,
  title: true,
  fallback: true,
  read({ rows, size }) {
    const users = rows.map((r) => ({
      id: r.author,
      userId: r.author,
      displayName: r.name,
      userFirstName: r.fallback,
      userTitle: r.title,
      userAvatarUrl: r.url,
      signUpAt: r.time,
      removed: false,
      updatedAt: now,
    }));
    const fetch = transport((u) => {
      if (u.pathname.endsWith('/token')) return { access_token: 't', expires_in: 900 };
      const n = Number(u.searchParams.get('cursor') ?? 1);
      const results = u.pathname.endsWith('/users') ? page(users, size, n) : [];
      const hasMore = n * size < (u.pathname.endsWith('/users') ? users.length : 0);
      return {
        results,
        size: results.length,
        hasMore,
        serverTimestamp: now,
        ...(hasMore && results.length ? { nextCursor: String(n + 1) } : {}),
      };
    });
    return collect(
      createGradualConnector({ fetch, sleep: async () => {} }),
      context(GradualConfig.parse({ baseUrl, forum: false, pageSize: size }), {
        clientId: 'client',
        clientSecret: 'key',
      }),
      users.map((user) =>
        request({ ...user, type: 'newUserIsCreated', dateOfSignUp: user.signUpAt }),
      ),
    );
  },
} satisfies Case;
