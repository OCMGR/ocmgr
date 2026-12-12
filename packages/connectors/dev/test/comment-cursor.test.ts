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
const comment = (id_code: string, children: unknown[] = []) => ({
  id_code,
  created_at: now,
  user: { username: 'ada' },
  children,
});
const start = (pageSize = ctx.config.pageSize) =>
  DevCursor.parse({
    scope: JSON.stringify([ctx.config.baseUrl, ctx.config.organization, pageSize]),
    stream: 'comments',
    articles: [{ id: 1, title: 'Article', url: 'https://dev.to/ada/article' }],
  });
it('resumes by numeric ID when earlier comments disappear and replies change the tree', async () => {
  let tree = [comment('1', [comment('3')]), comment('2')];
  const fetcher: typeof fetch = async (url) =>
    String(url).endsWith('/articles/1')
      ? Response.json(publishedArticle())
      : new Response(
          JSON.stringify(String(url).includes('/comments') ? tree : { id: 7, username: 'ada' }),
        );
  const make = () => createDevConnector({ fetch: fetcher, sleep: async () => {} });
  const first = await make().backfill(ctx, start());
  assertTransientPrivacy(first);
  expect(first.activities.map((a) => a.externalId)).toEqual(['comment:1', 'comment:2']);
  expect(first.nextCursor).toMatchObject({ commentAfter: '2' });
  // Comment 2 vanishes; newer replies attach to a root already emitted.
  tree = [comment('1', [comment('4'), comment('3'), comment('5')])];
  const second = await make().backfill(ctx, DevCursor.parse(first.nextCursor));
  assertTransientPrivacy(second);
  expect(second.activities.map((a) => a.externalId)).toEqual(['comment:3', 'comment:4']);
  expect(second.activities.map((a) => a.payload.parent_comment_id)).toEqual(['1', '1']);
  const third = await make().backfill(ctx, DevCursor.parse(second.nextCursor));
  assertTransientPrivacy(third);
  expect(third.activities.map((a) => a.externalId)).toEqual(['comment:5']);
  expect(third.nextCursor).toBeNull();
});
it('orders base26 IDs numerically and restarts old offset cursors idempotently', async () => {
  const connector = createDevConnector({
    sleep: async () => {},
    fetch: async (url) =>
      String(url).endsWith('/articles/1')
        ? Response.json(publishedArticle())
        : new Response(
            JSON.stringify(
              String(url).includes('/comments')
                ? [comment('10'), comment('p')]
                : { id: 7, username: 'ada' },
            ),
          ),
  });
  const page = await connector.backfill(
    { ...ctx, config: { ...ctx.config, pageSize: 1 } },
    DevCursor.parse({ ...start(1), commentOffset: 99 }),
  );
  assertTransientPrivacy(page);
  expect(page.activities[0]?.externalId).toBe('comment:p');
  const next = await connector.backfill(
    { ...ctx, config: { ...ctx.config, pageSize: 1 } },
    DevCursor.parse(page.nextCursor),
  );
  assertTransientPrivacy(next);
  expect(next.activities[0]?.externalId).toBe('comment:10');
});
it('skips a deleted comment whose author Forem serialises as an empty object', async () => {
  // Forem's comment serialiser writes `user: {}` for a deleted or hidden
  // comment; looking that up as `by_username?url=undefined` would fail the page.
  const lookups: string[] = [];
  const connector = createDevConnector({
    sleep: async () => {},
    fetch: async (url) => {
      const target = new URL(String(url));
      if (target.pathname.endsWith('/articles/1')) return Response.json(publishedArticle());
      if (target.pathname.endsWith('/comments'))
        return new Response(
          JSON.stringify([
            comment('1'),
            { id_code: '2', created_at: now, user: {}, body_html: '<p>[deleted]</p>' },
          ]),
        );
      lookups.push(target.searchParams.get('url') ?? '');
      return target.searchParams.get('url') === 'ada'
        ? new Response(JSON.stringify({ id: 7, username: 'ada' }))
        : new Response('{"error":"not found"}', { status: 404 });
    },
  });
  const page = await connector.backfill(ctx, start());
  assertTransientPrivacy(page);
  expect(page.activities.map((a) => a.externalId)).toEqual(['comment:1']);
  expect(page.stats.skippedComments).toBe(1);
  expect(lookups).toEqual(['ada']);
});

it.each(['other', undefined, 'org'])(
  'checks the current publication before collecting comments',
  async (organization) => {
    const calls: string[] = [];
    const connector = createDevConnector({
      sleep: async () => {},
      fetch: async (input) => {
        const path = new URL(String(input)).pathname;
        calls.push(path);
        if (path.endsWith('/articles/1'))
          return Response.json({
            id: 1,
            organization: organization && { username: organization },
            title: 'Current title',
            url: 'https://dev.to/org/current',
          });
        if (path.endsWith('/comments')) return Response.json([comment('1')]);
        return Response.json({ id: 7, username: 'ada' });
      },
    });
    const page = await connector.backfill(ctx, start());
    if (organization === 'org') {
      expect(page.activities[0]).toMatchObject({
        payload: { title: 'Current title' },
        ref: 'https://dev.to/org/current#comment-1',
      });
    } else {
      expect(calls).toEqual(['/api/articles/1']);
      expect(page).toMatchObject({ fragments: [], activities: [], nextCursor: null });
    }
  },
);
