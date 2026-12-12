import { expect, it } from 'vitest';
import { ApiError, createDevConnector, DevConfig, DevCursor } from '../src/index.js';
import { publishedArticle } from './fake-dev.js';

const now = '2026-01-01T00:00:00Z';
const ctx = {
  connectionId: 'dev',
  ingestRunId: 'run',
  now: () => now,
  credentials: { apiKey: 'key' },
  config: DevConfig.parse({ organization: 'org', pageSize: 4 }),
};
const users = [
  { username: 'gone', id: 7, name: 'Listed name' },
  { username: 'unknown' },
  { username: 'alive', id: 8, name: 'Live name' },
];

it.each(['users', 'articles', 'comments'] as const)(
  'continues the %s page when an optional profile disappeared after listing',
  async (stream) => {
    const calls: string[] = [];
    const connector = createDevConnector({
      sleep: async () => {},
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/articles/1')) return Response.json(publishedArticle());
        if (url.pathname.endsWith('/by_username')) {
          const username = url.searchParams.get('url') ?? '';
          calls.push(username);
          return username === 'alive'
            ? Response.json({ id: 8, username, name: 'Resolved live name' })
            : Response.json({ error: 'PRIVATE provider detail' }, { status: 404 });
        }
        return Response.json(
          stream === 'users'
            ? users
            : stream === 'articles'
              ? users.map((user, i) => ({
                  id: i + 1,
                  user,
                  title: 'Article',
                  url: `https://dev.to/org/article-${i}`,
                  published_at: now,
                }))
              : users.map((user, i) => ({ id_code: String(i + 1), user, created_at: now })),
        );
      },
    });
    const cursor = DevCursor.parse({
      scope: JSON.stringify([ctx.config.baseUrl, ctx.config.organization, ctx.config.pageSize]),
      stream,
      moreArticles: true,
      articles: [{ id: 1, title: 'Article', url: 'https://dev.to/org/article' }],
    });
    const page = await connector.backfill(ctx, cursor);
    expect(calls).toEqual(['gone', 'unknown', 'alive']);
    expect(new Set(page.fragments.map((f) => f.externalId))).toEqual(new Set(['7', '8']));
    expect(page.fragments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ externalId: '7', field: 'name', value: 'Listed name' }),
        expect.objectContaining({ externalId: '8', field: 'name', value: 'Resolved live name' }),
      ]),
    );
    expect(page.activities).toHaveLength(stream === 'users' ? 0 : 2);
    expect(page.nextCursor).not.toEqual(cursor);
    expect(page.warnings?.join(' ')).toContain('2 DEV profiles were unavailable');
    expect(JSON.stringify(page)).not.toContain('PRIVATE provider detail');
    expect(await connector.backfill(ctx, cursor)).toEqual(page);
  },
);

it.each([401, 403, 429, 500])('does not hide a profile HTTP %s error', async (status) => {
  const connector = createDevConnector({
    maxRetries: 0,
    sleep: async () => {},
    fetch: async (input) =>
      new URL(String(input)).pathname.endsWith('/by_username')
        ? Response.json({}, { status })
        : Response.json(users),
  });
  await expect(connector.backfill(ctx, null)).rejects.toBeInstanceOf(ApiError);
});
