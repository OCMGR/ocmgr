import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createDevConnector, DevConfig, DevCursor } from '../src/index.js';
import { publishedArticle } from './fake-dev.js';

const now = '2026-01-01T00:00:00Z';
const users = [{ username: 'a' }, { username: 'a' }, { username: 'b', id: 8 }, { username: 'c' }];
for (const stream of ['users', 'articles', 'comments'] as const) {
  it.each([
    [true, 1, 1],
    [false, 1, 0],
    [true, 0, 0],
    [true, 2, 2],
  ] as const)(
    `bounds and deduplicates ${stream} profiles (%s, %s)`,
    async (profiles, maxProfileCalls, expectedCalls) => {
      const calls: string[] = [];
      const ctx = {
        connectionId: 'dev',
        ingestRunId: 'run',
        now: () => now,
        credentials: { apiKey: 'key' },
        config: {
          ...DevConfig.parse({ organization: 'org', pageSize: 4 }),
          profiles,
          maxProfileCalls,
        },
      };
      const connector = createDevConnector({
        sleep: async () => {},
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith('/articles/1')) return Response.json(publishedArticle());
          let body: unknown;
          if (url.pathname.endsWith('/by_username')) {
            const username = url.searchParams.get('url') ?? '';
            calls.push(username);
            body = { id: username === 'a' ? 7 : username === 'b' ? 8 : 9, username };
          } else if (stream === 'users') body = users;
          else if (stream === 'articles')
            body = users.map((user, i) => ({
              id: i + 1,
              user,
              title: 'A',
              url: 'https://dev.to/a',
              published_at: now,
            }));
          else body = users.map((user, i) => ({ id_code: String(i + 1), user, created_at: now }));
          return new Response(JSON.stringify(body));
        },
      });
      const cursor = DevCursor.parse({
        scope: JSON.stringify([ctx.config.baseUrl, ctx.config.organization, ctx.config.pageSize]),
        stream,
        moreArticles: true,
        articles: [{ id: 1, title: 'A', url: 'https://dev.to/a' }],
      });
      const page = await connector.backfill(ctx, cursor);
      assertTransientPrivacy(page);
      expect(calls).toEqual(['a', 'b'].slice(0, expectedCalls));
      expect(page.stats).toMatchObject({
        profileCalls: expectedCalls,
        skippedProfileCalls: 3 - expectedCalls,
      });
      expect(new Set(page.fragments.map((f) => f.externalId))).toEqual(
        new Set(expectedCalls ? ['7', '8'] : ['8']),
      );
      expect(page.activities).toHaveLength(stream === 'users' ? 0 : expectedCalls ? 3 : 1);
      expect(page.warnings?.join(' ')).toContain('profile lookups');
      expect(page.warnings?.join(' ')).toContain('stable numeric user ID');
      expect(page.nextCursor).not.toEqual(cursor);
      const replay = await connector.backfill(ctx, cursor);
      assertTransientPrivacy(replay);
      expect(replay).toEqual(page);
      expect(calls).toHaveLength(expectedCalls * 2);
    },
  );
}
it('defaults to profiles enabled and validates the bounded call budget', () => {
  expect(DevConfig.parse({ organization: 'org' })).toMatchObject({
    profiles: true,
    maxProfileCalls: 100,
  });
  expect(DevConfig.safeParse({ organization: 'org', maxProfileCalls: 200 }).success).toBe(true);
  for (const maxProfileCalls of [-1, 0.5, 201])
    expect(DevConfig.safeParse({ organization: 'org', maxProfileCalls }).success).toBe(false);
});
