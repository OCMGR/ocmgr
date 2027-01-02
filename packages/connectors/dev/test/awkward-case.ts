import { type Case, collect, context, page, transport } from '../../registry/test/awkward.js';
import { createDevConnector, DevConfig } from '../src/index.js';
import { fakeConfig, fakeCredentials, publishedArticle } from './fake-dev.js';
export default {
  kind: 'dev',
  trustsPage: 'DEV is one public API with documented page numbers.',
  gaps: {
    full: 'Forem pages the published articles in its query, so only the last page is short.',
  },
  changes: ['impossible', 'missing', 'blank'].map((input) => ({
    input,
    source: 'walk',
    action: 'remove',
    activities: [['article:101', '701', null]],
    reason: 'An article needs a real publication date.',
  })),

  name: true,
  title: true,
  read({ rows, size }) {
    const articles = rows.map((r) => ({
      ...publishedArticle(Number(r.id), 'ocmgr'),
      user: { id: Number(r.author), name: r.name, username: `user${r.author}`, website_url: r.url },
      published_at: r.time,
      title: r.title,
      url: r.url,
      body_markdown: r.text,
    }));
    const fetch = transport((u) => {
      const n = Number(u.searchParams.get('page') ?? 1);
      if (u.pathname.endsWith('/articles')) return page(articles, size, n);
      if (u.pathname.endsWith('/users/by_username'))
        return articles.find((a) => a.user.username === u.searchParams.get('url'))?.user;
      return articles.find((a) => u.pathname.endsWith(`/articles/${a.id}`)) ?? [];
    });
    return collect(
      createDevConnector({ fetch, sleep: async () => {} }),
      context(DevConfig.parse({ ...fakeConfig, pageSize: size }), fakeCredentials),
    );
  },
} satisfies Case;
