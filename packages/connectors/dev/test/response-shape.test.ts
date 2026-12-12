import { expect, it } from 'vitest';
import { createDevConnector, DevConfig, DevCursor } from '../src/index.js';
import { publishedArticle } from './fake-dev.js';

const ctx = {
  connectionId: 'dev',
  ingestRunId: 'run',
  now: () => '2026-01-01T00:00:00Z',
  credentials: { apiKey: 'key' },
  config: DevConfig.parse({ organization: 'org' }),
};
for (const stream of ['users', 'articles', 'comments'] as const) {
  it.each([{}, null, 'SECRET', 7])(
    `rejects non-array ${stream} responses as sanitized source errors: %j`,
    async (body) => {
      const connector = createDevConnector({
        sleep: async () => {},
        fetch: async (url) =>
          String(url).endsWith('/articles/1')
            ? Response.json(publishedArticle())
            : new Response(JSON.stringify(body)),
      });
      const cursor = DevCursor.parse({
        scope: JSON.stringify([ctx.config.baseUrl, ctx.config.organization, ctx.config.pageSize]),
        stream,
        articles: [{ id: 1, title: 'Article', url: 'https://dev.to/a' }],
      });
      await expect(connector.backfill(ctx, cursor)).rejects.toThrow(
        `DEV returned an invalid ${stream} response: expected an array.`,
      );
    },
  );
}
it('rejects a malformed child list before spreading it', async () => {
  const connector = createDevConnector({
    sleep: async () => {},
    fetch: async (url) =>
      String(url).endsWith('/articles/1')
        ? Response.json(publishedArticle())
        : new Response(
            JSON.stringify([
              { id_code: '1', created_at: ctx.now(), children: { secret: 'SECRET' } },
            ]),
          ),
  });
  await expect(
    connector.backfill(
      ctx,
      DevCursor.parse({
        scope: JSON.stringify([ctx.config.baseUrl, ctx.config.organization, ctx.config.pageSize]),
        stream: 'comments',
        articles: [{ id: 1, title: 'Article', url: 'https://dev.to/a' }],
      }),
    ),
  ).rejects.toThrow('DEV returned an invalid comment children response: expected an array.');
});
