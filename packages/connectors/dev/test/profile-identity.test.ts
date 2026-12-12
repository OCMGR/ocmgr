import { expect, it } from 'vitest';
import { createDevConnector, DevConfig, DevCursor } from '../src/index.js';
import { publishedArticle } from './fake-dev.js';

const now = '2026-01-01T00:00:00Z';
for (const stream of ['users', 'articles', 'comments'] as const) {
  it.each([99, undefined])(
    `preserves immutable ${stream} account IDs when hydration reports %s`,
    async (hydratedId) => {
      const users = [
        { id: 7, username: 'reused', name: 'Original owner' },
        { user_id: 8, username: 'neighbor', name: 'Neighbor' },
      ];
      const connector = createDevConnector({
        sleep: async () => {},
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith('/articles/1')) return Response.json(publishedArticle());
          const body = url.pathname.endsWith('/by_username')
            ? url.searchParams.get('url') === 'reused'
              ? { id: hydratedId, username: 'reused', github_username: 'wrong-owner' }
              : { id: 8, username: 'neighbor', github_username: 'neighbor-github' }
            : stream === 'users'
              ? users
              : stream === 'articles'
                ? users.map((user, i) => ({
                    id: i + 1,
                    user,
                    title: 'Article',
                    url: `https://dev.to/article-${i}`,
                    published_at: now,
                  }))
                : users.map((user, i) => ({ id_code: String(i + 1), user, created_at: now }));
          return new Response(JSON.stringify(body));
        },
      });
      const page = await connector.backfill(
        {
          connectionId: 'dev',
          ingestRunId: 'run',
          now: () => now,
          credentials: { apiKey: 'fixture' },
          config: DevConfig.parse({ organization: 'org' }),
        },
        DevCursor.parse({
          scope: JSON.stringify(['https://dev.to/api', 'org', 30]),
          stream,
          articles: [{ id: 1, title: 'Article', url: 'https://dev.to/a' }],
        }),
      );
      expect(new Set(page.fragments.map((fragment) => fragment.externalId))).toEqual(
        new Set(['7', '8']),
      );
      expect(JSON.stringify(page)).not.toContain('wrong-owner');
      expect(page.fragments).toContainEqual(
        expect.objectContaining({ externalId: '7', field: 'name', value: 'Original owner' }),
      );
      expect(page.fragments).toContainEqual(
        expect.objectContaining({
          externalId: '8',
          field: 'url',
          value: 'https://github.com/neighbor-github',
        }),
      );
      expect(page.activities.map((event) => event.identityExternalId)).toEqual(
        stream === 'users' ? [] : ['7', '8'],
      );
    },
  );
}
