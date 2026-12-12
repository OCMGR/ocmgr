import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createDevConnector, DevConfig, DevCursor } from '../src/index.js';
import { publishedArticle } from './fake-dev.js';

const now = '2026-01-01T00:00:00Z';
const ctx = {
  connectionId: 'dev',
  ingestRunId: 'run',
  now: () => now,
  credentials: { apiKey: 'key' },
  config: DevConfig.parse({ organization: 'org', pageSize: 2 }),
};
const users = [{ username: 'gone' }, { username: 'ada' }];
const articles = users.map((user, i) => ({
  id: i + 1,
  user,
  title: 'Article',
  url: `https://dev.to/a${i}`,
  published_at: now,
}));
const comments = users.map((user, i) => ({ id_code: String(i + 1), user, created_at: now }));
for (const stream of ['users', 'articles', 'comments'] as const) {
  it.each([undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '7'])(
    `skips invalid ${stream} owners, preserves neighbors and advances: %s`,
    async (id) => {
      const connector = createDevConnector({
        sleep: async () => {},
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith('/articles/1')) return Response.json(publishedArticle());
          const body = url.pathname.endsWith('/by_username')
            ? url.searchParams.get('url') === 'ada'
              ? { user_id: 7, username: 'ada' }
              : { id, username: 'gone' }
            : stream === 'users'
              ? users
              : stream === 'articles'
                ? articles
                : comments;
          return new Response(JSON.stringify(body));
        },
      });
      const cursor = DevCursor.parse({
        scope: JSON.stringify([ctx.config.baseUrl, ctx.config.organization, ctx.config.pageSize]),
        stream,
        articles: articles.map(({ id, title, url }) => ({ id, title, url })),
        moreArticles: true,
      });
      const page = await connector.backfill(ctx, cursor);
      assertTransientPrivacy(page);
      expect(new Set(page.fragments.map((f) => f.externalId))).toEqual(new Set(['7']));
      expect(page.activities.every((a) => a.identityExternalId === '7')).toBe(true);
      expect(page.activities).toHaveLength(stream === 'users' ? 0 : 1);
      expect(page.stats).toMatchObject({
        [stream === 'users'
          ? 'skippedUsers'
          : stream === 'articles'
            ? 'skippedArticles'
            : 'skippedComments']: 1,
      });
      expect(page.warnings?.join(' ')).toContain('stable numeric user ID');
      expect(page.nextCursor).not.toEqual(cursor);
      expect(page.nextCursor).not.toBeNull();
      expect(await connector.backfill(ctx, cursor)).toEqual(page);
    },
  );
}
