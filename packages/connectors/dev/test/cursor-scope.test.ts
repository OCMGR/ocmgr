import { expect, it } from 'vitest';
import { createDevConnector, DevConfig, DevCursor } from '../src/index.js';

const context = (config = {}) => ({
  connectionId: 'dev',
  ingestRunId: 'run',
  now: () => '2026-01-01T00:00:00Z',
  credentials: { apiKey: 'key' },
  config: DevConfig.parse({ organization: 'original', pageSize: 2, profiles: false, ...config }),
});

function fixture() {
  const requests: URL[] = [];
  const connector = createDevConnector({
    fetch: async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      const page = Number(url.searchParams.get('page'));
      const size = Number(url.searchParams.get('per_page'));
      const users = Array.from({ length: 6 }, (_, n) => ({ id: n + 1, username: `user${n + 1}` }));
      const body = url.pathname.endsWith('/users')
        ? users.slice((page - 1) * size, page * size)
        : url.pathname.endsWith('/articles')
          ? [
              {
                id: 42,
                title: 'Original article',
                url: 'https://dev.to/original/post',
                published_at: '2026-01-01T00:00:00Z',
                user: users[0],
              },
            ]
          : [{ id_code: 'a', created_at: '2026-01-01T00:00:00Z', user: users[0], children: [] }];
      return new Response(JSON.stringify(body));
    },
    sleep: async () => {},
  });
  return { connector, requests };
}

it('refuses a changed page size before a saved positional page can skip members', async () => {
  const { connector, requests } = fixture();
  const first = await connector.backfill(context(), null);
  expect(new Set(first.fragments.map((fragment) => fragment.externalId))).toEqual(
    new Set(['1', '2']),
  );
  const saved = DevCursor.parse(JSON.parse(JSON.stringify(first.nextCursor)));
  requests.length = 0;
  await expect(connector.backfill(context({ pageSize: 3 }), saved)).rejects.toThrow(
    /cursor.*scope/i,
  );
  expect(requests).toHaveLength(0);
});

it('refuses a changed organization before reading an old article from its saved comment cursor', async () => {
  const { connector, requests } = fixture();
  let page = await connector.backfill(context(), null);
  while (DevCursor.parse(page.nextCursor).stream === 'users') {
    page = await connector.backfill(context(), DevCursor.parse(page.nextCursor));
  }
  page = await connector.backfill(context(), DevCursor.parse(page.nextCursor));
  const saved = DevCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
  expect(saved).toMatchObject({ stream: 'comments', articles: [{ id: 42 }] });
  requests.length = 0;
  await expect(connector.backfill(context({ organization: 'replacement' }), saved)).rejects.toThrow(
    /cursor.*scope/i,
  );
  expect(requests).toHaveLength(0);
});

it('refuses another API base URL while allowing scheduling and profile budget edits without resetting a page', async () => {
  const { connector, requests } = fixture();
  const first = await connector.backfill(context(), null);
  const saved = DevCursor.parse(first.nextCursor);
  requests.length = 0;
  await expect(
    connector.backfill(context({ baseUrl: 'https://dev.to/other-api' }), saved),
  ).rejects.toThrow(/cursor.*scope/i);
  expect(requests).toHaveLength(0);
  const next = await connector.backfill(
    context({ baseUrl: 'https://dev.to/api/', maxProfileCalls: 0, enabled: true }),
    saved,
  );
  expect(new Set(next.fragments.map((fragment) => fragment.externalId))).toEqual(
    new Set(['3', '4']),
  );
  expect(next.warnings?.join(' ')).not.toContain('legacy');
});

it.each(['users', 'articles', 'comments'] as const)(
  'safely restarts an unscoped legacy %s checkpoint once',
  async (stream) => {
    const { connector, requests } = fixture();
    const legacy = DevCursor.parse({
      stream,
      page: 9,
      articles: [{ id: 42, title: 'Old', url: 'https://dev.to/old' }],
    });
    const page = await connector.backfill(context({ organization: 'replacement' }), legacy);
    expect(requests[0]?.pathname).toBe('/api/organizations/replacement/users');
    expect(requests[0]?.searchParams.get('page')).toBe('1');
    expect(new Set(page.fragments.map((fragment) => fragment.externalId))).toEqual(
      new Set(['1', '2']),
    );
    expect(page.warnings?.join(' ')).toContain('Restarted an unscoped legacy DEV checkpoint');
    const next = await connector.backfill(
      context({ organization: 'replacement' }),
      DevCursor.parse(page.nextCursor),
    );
    expect(new Set(next.fragments.map((fragment) => fragment.externalId))).toEqual(
      new Set(['3', '4']),
    );
    expect(next.warnings?.join(' ')).not.toContain('legacy');
  },
);
