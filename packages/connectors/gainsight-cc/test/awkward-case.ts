import {
  baseUrl,
  type Case,
  collect,
  context,
  page,
  request,
  transport,
} from '../../registry/test/awkward.js';
import { createGainsightCcConnector, GainsightCcConfig } from '../src/index.js';
export default {
  kind: 'gainsight-cc',
  gaps: {
    full: 'Gainsight documents a page size and a result list, and no other sign of the last page.',
  },
  changes: [
    {
      input: 'twice',
      source: 'walk',
      action: 'add',
      activities: [['topic:101', '701', null]],
      fragments: ['701', '701', '701', '701'],
      reason: 'Read one copy of the user and topic instead of refusing the page.',
    },
  ],

  repeatStops: [
    {
      inputs: ['pages'],
      error:
        'Error: Gainsight pagination overlapped or exceeded its page size; restart the import and reconcile with a vendor export if the list is changing.',
      reason: 'An entire repeated page means the server ignored the page number.',
    },
  ],

  fallback: true,
  name: true,
  read({ rows, size }) {
    const users = rows.map((r) => ({
      userid: r.author,
      displayName: r.name,
      display_name: r.fallback,
      avatar: r.url,
    }));
    const posts = rows.map((r) => ({
      id: r.id,
      publicId: r.id,
      contentType: 'article',
      author: { id: r.author },
      createdAt: r.time,
      categoryId: '3',
      content: r.text,
      status: 'published',
    }));
    const fetch = transport((u) => {
      const n = Number(u.searchParams.get('page') ?? 1);
      if (u.pathname.endsWith('/token')) return { access_token: 'token', expires_in: 7200 };
      if (u.pathname === '/user') return { users: page(users, size, n) };
      if (u.pathname.endsWith('/topics')) return { result: page(posts, size, n) };
      return { result: posts.find((p) => u.pathname.endsWith(`/${p.id}`)) ?? [] };
    });
    return collect(
      createGainsightCcConnector({ fetch, sleep: async () => {} }),
      context(GainsightCcConfig.parse({ baseUrl, pageSize: size }), {
        clientId: 'client',
        clientSecret: 'key',
      }),
      rows.map((r) =>
        request({ articleId: r.id }, {}, 'https://example.com/?event=article.Published'),
      ),
    );
  },
} satisfies Case;
