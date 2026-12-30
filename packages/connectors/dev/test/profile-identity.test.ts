import { expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createDevConnector, DevConfig, DevCursor } from '../src/index.js';
import { publishedArticle } from './fake-dev.js';

const now = '2026-01-01T00:00:00Z';
it.each(['off', 'budget', 'missing'])(
  'keeps unresolved authors separate when profile lookup is %s',
  async (mode) => {
    const config = DevConfig.parse({
      organization: 'org',
      profiles: mode !== 'off',
      maxProfileCalls: mode === 'budget' ? 0 : 10,
    });
    const users = [
      { username: 'reused', id: 7 },
      { username: 'reused' },
      { username: 'reused', user_id: 8 },
    ];
    for (const stream of ['articles', 'comments'] as const) {
      const connector = createDevConnector({
        sleep: async () => {},
        fetch: async (input) => {
          const path = new URL(String(input)).pathname;
          if (path.endsWith('/by_username')) return Response.json({}, { status: 404 });
          if (path.endsWith('/articles/1')) return Response.json(publishedArticle());
          return Response.json(
            users.map((user, i) =>
              stream === 'articles'
                ? { ...publishedArticle(i + 1), user, published_at: now }
                : { id_code: String(i + 1), user, created_at: now },
            ),
          );
        },
      });
      const page = await connector.backfill(
        {
          connectionId: 'dev',
          ingestRunId: 'run',
          now: () => now,
          credentials: { apiKey: 'fixture' },
          config,
        },
        DevCursor.parse({
          scope: JSON.stringify([config.baseUrl, config.organization, config.pageSize]),
          stream,
          articles: [{ id: 1, title: 'Article', url: 'https://dev.to/a' }],
        }),
      );
      expect(page.activities.map((a) => a.identityExternalId)).toEqual(['7', '8']);
      expect(page.stats.profileCalls).toBe(mode === 'missing' ? 1 : 0);
      expect(page.warnings?.join(' ')).toContain('stable numeric user ID');
    }
  },
);

async function listedArticles(rows: object[]) {
  const config = DevConfig.parse({ organization: 'org', profiles: false });
  const connector = createDevConnector({
    fetch: async () =>
      Response.json(
        rows.map((row, i) => ({
          ...publishedArticle(i + 1),
          published_at: now,
          ...row,
        })),
      ),
  });
  return connector.backfill(
    {
      connectionId: 'dev',
      ingestRunId: 'run',
      now: () => now,
      credentials: { apiKey: 'fixture' },
      config,
    },
    DevCursor.parse({
      scope: JSON.stringify([config.baseUrl, config.organization, config.pageSize]),
      stream: 'articles',
    }),
  );
}

it.each([true, false])(
  'keeps complementary fields on repeated DEV listings with name first = %s',
  async (nameFirst) => {
    const named = { username: 'ada', id: 7, name: 'Ada' };
    const linked = { username: 'ada', user_id: 7, website_url: 'https://ada.example/' };
    const users = nameFirst ? [named, linked] : [linked, named];
    const page = await listedArticles(users.map((user) => ({ user })));
    expect(page.fragments.filter((f) => f.field === 'handle')).toHaveLength(1);
    expect(page.fragments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ externalId: '7', field: 'name', value: 'Ada' }),
        expect.objectContaining({ externalId: '7', field: 'url', value: linked.website_url }),
      ]),
    );
  },
);

it.each([true, false])(
  'prefers the fetched profile over an old listing of the same account with old name first = %s',
  async (oldFirst) => {
    const config = DevConfig.parse({ organization: 'org' });
    const old = {
      username: 'ada-old',
      id: 7,
      name: 'Old name',
      website_url: 'https://ada.example/',
    };
    const current = { username: 'ada', id: 7 };
    const connector = createDevConnector({
      sleep: async () => {},
      fetch: async (input) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith('/by_username'))
          return Response.json(oldFirst ? [old, current] : [current, old]);
        return url.searchParams.get('url') === 'ada'
          ? Response.json({ ...current, name: 'Ada' })
          : Response.json({}, { status: 404 });
      },
    });
    const page = await connector.backfill(
      {
        connectionId: 'dev',
        ingestRunId: 'run',
        now: () => now,
        credentials: { apiKey: 'fixture' },
        config,
      },
      null,
    );
    const values = (field: string) =>
      page.fragments.filter((f) => f.field === field).map((f) => f.value);
    expect(values('handle')).toEqual(['ada']);
    expect(values('name')).toEqual(['Ada']);
    expect(values('url')).toContain('https://ada.example/');
  },
);

it('uses rendered article text only when usable Markdown is absent', async () => {
  const user = { username: 'ada', id: 7 };
  const page = await listedArticles(
    ['Plain', '  ', null, 42].map((body_markdown) => ({
      user,
      body_markdown,
      body_html: '<p>Tea &amp; coffee</p>',
    })),
  );
  assertTransientPrivacy(page);
  expect(page.activities.map((a) => a.body)).toEqual([
    'Plain',
    'Tea & coffee',
    'Tea & coffee',
    'Tea & coffee',
  ]);
});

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
