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
      const hasMore = results.length > 0 && n * size < rows.length;
      return {
        results,
        size: results.length,
        hasMore,
        serverTimestamp: now,
        ...(hasMore ? { nextCursor: String(n + 1) } : {}),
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
