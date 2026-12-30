import {
  BackfillPage,
  type ConnectorContext,
  ConnectorRateLimitError,
  connectorPollingEnabled,
  FLARUM_SETUP_MESSAGES as guidance,
} from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { createFlarumConnector, FlarumConfig, FlarumCursor } from '../src/index.js';

const ctx = (version: FlarumConfig['version'] = '1.8'): ConnectorContext<FlarumConfig> => ({
  connectionId: 'connection',
  ingestRunId: 'run',
  credentials: { token: 'test-key' },
  config: FlarumConfig.parse({
    baseUrl: 'https://forum.example/sub',
    version,
    userId: '9',
    pageSize: 2,
  }),
  now: () => '2026-09-13T12:00:00.000Z',
});
const resource = (type: string, id: string, attributes = {}, relationships = {}) => ({
  type,
  id,
  attributes,
  relationships,
});
const relation = (type: string, id: string) => ({ data: { type, id } });
const forum = (version = '1.8.10', actor = '9') =>
  resource(
    'forums',
    '1',
    { version, baseUrl: ctx().config.baseUrl },
    { actor: relation('users', actor) },
  );
const user = (id: string, attributes = {}) =>
  resource('users', id, { username: `member-${id}`, displayName: `Member ${id}`, ...attributes });
const at = '2025-01-01T10:00:00Z';
function client(
  documents: unknown[],
  discussion = (id: string): unknown => ({
    data: resource('discussions', id, { title: 'Topic' }, { user: relation('users', '1') }),
  }),
) {
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const parent = new URL(String(input)).pathname.match(/\/api\/discussions\/(\d+)$/);
    const next = parent?.[1] ? discussion(parent[1]) : documents.shift();
    if (next === undefined) throw new Error('Unexpected request');
    return next instanceof Response ? next : Response.json(next);
  });
  return { fetcher, connector: createFlarumConnector({ fetch: fetcher as typeof fetch }) };
}
const cursor = (stream: string, extra = {}) =>
  FlarumCursor.parse({
    scope: JSON.stringify([ctx().config.baseUrl, '1.8', '9', 2]),
    stream,
    offset: 0,
    ...extra,
  });

describe('Flarum native connector', () => {
  it.each(['2.1.0', '2.1.0-beta.5', '2.9.0-rc.1'])(
    'omits provider build metadata from successful verification of %s',
    async (version) => {
      const { connector } = client([{ data: forum(`${version}+test-key`) }, { data: [user('9')] }]);
      const result = await connector.verify(ctx('2.1'));
      expect(result).toMatchObject({ ok: true, details: { version } });
      expect(JSON.stringify(result)).not.toContain('test-key');
    },
  );

  it.each(['2.1.0-beta.12345678', '2.9.0-rc.12345678', '2.12345678.0'])(
    'reports only the version family when a valid release echoes the token (%#)',
    async (version) => {
      const { connector } = client([{ data: forum(version) }, { data: [user('9')] }]);
      const credentials = { token: '12345678' };
      const result = await connector.verify({ ...ctx('2.0'), credentials });
      expect(result).toMatchObject({ ok: true, details: { version: '2.x' } });
      expect(JSON.stringify(result)).not.toContain(credentials.token);
    },
  );

  it('never copies a token reflected as the discovered user ID into config', async () => {
    const credentials = { token: '12345678' };
    const { connector } = client([{ data: forum('2.1.0-beta.5', credentials.token) }]);
    await expect(
      connector.resolveSetup?.({ baseUrl: ctx().config.baseUrl }, credentials),
    ).rejects.toMatchObject({ name: 'ConnectorSetupError', message: guidance.response });
  });

  it('offers only version families for manual setup', () => {
    const { connector } = client([]);
    expect(connector.setup?.inputs.find((i) => i.name === 'version')?.options).toEqual([
      '1.8',
      '2.x',
    ]);
  });

  it.each([
    '2.2.0',
    '2.10.15',
    '2.99.0+build.4',
    '2.0.0-beta.1',
    '2.1.0-beta.5',
    '2.1.0-beta.40',
    '2.0.0-rc.1',
    '2.9.0-rc.1+build',
    '2.10.3-rc.12',
  ])('discovers %s as 2.x', async (reported) => {
    const { connector } = client([{ data: forum(reported) }]);
    await expect(
      connector.resolveSetup?.({ baseUrl: ctx().config.baseUrl }, ctx().credentials),
    ).resolves.toMatchObject({ version: '2.x', userId: '9' });
  });

  it.each([
    ['2.0', '2.12.3'],
    ['2.1', '2.12.3'],
    ['2.x', '2.12.3'],
    ['2.1', '2.0.2'],
    ['2.0', '2.1.0-beta.5'],
    ['2.1', '2.2.0-rc.12'],
    ['2.x', '2.10.0-beta.40'],
  ] as const)('keeps the %s checkpoint on %s', async (version, reported) => {
    const metadata = { data: forum(reported) };
    const { connector } = client([
      metadata,
      metadata,
      { data: [user('9')] },
      metadata,
      { data: [] },
      { data: [] },
    ]);
    const context = ctx(version);
    const { baseUrl } = context.config;
    await expect(
      connector.resolveSetup?.({ baseUrl, version }, context.credentials),
    ).resolves.toMatchObject({ version, userId: '9' });
    expect(await connector.verify(context)).toMatchObject({
      ok: true,
      details: { version: reported },
    });
    const page = await connector.backfill(context, null);
    expect(page.nextCursor?.scope).toBe(JSON.stringify([baseUrl, version, '9', 2]));
    expect((await connector.backfill(context, page.nextCursor)).nextCursor).toBeNull();
  });

  it('discovers the actor and stable release line from an account-settings token', async () => {
    const { connector, fetcher } = client([{ data: forum('2.0.2') }]);
    const config = await connector.resolveSetup?.(
      { baseUrl: 'https://forum.example/sub/' },
      { token: 'test-key' },
    );
    expect(config).toMatchObject({
      baseUrl: 'https://forum.example/sub',
      version: '2.x',
      userId: '9',
      authMode: 'access-token',
    });
    expect(config).not.toHaveProperty('token');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      redirect: 'error',
      headers: { authorization: 'Token test-key' },
    });
  });

  it.each([
    [undefined, '2.x'],
    ['2.x', '2.x'],
    ['2.0', '2.0'],
    ['2.1', '2.1'],
  ] as const)(
    'connects an account token to 2.1.0-beta.4 with version %s',
    async (version, expected) => {
      const metadata = { data: forum('2.1.0-beta.4'), included: [user('9')] };
      const users = { data: [user('9')], links: [] };
      const { connector, fetcher } = client([metadata, metadata, users, metadata, users]);
      const { baseUrl } = ctx().config;
      const credentials = { token: 'test-key' };
      const config = FlarumConfig.parse(
        await connector.resolveSetup?.({ baseUrl, authMode: 'access-token', version }, credentials),
      );
      expect(config).toMatchObject({ version: expected, userId: '9', authMode: 'access-token' });
      const context = { ...ctx(), config, credentials };
      expect(await connector.verify(context)).toMatchObject({
        ok: true,
        details: { version: '2.1.0-beta.4' },
      });
      const page = await connector.backfill(context, null);
      expect(page.stats?.records).toBe(1);
      expect(page.nextCursor?.scope).toBe(
        JSON.stringify([baseUrl, expected, '9', config.pageSize]),
      );
      for (const [, init] of fetcher.mock.calls)
        expect(init?.headers).toMatchObject({ authorization: 'Token test-key' });
    },
  );

  it('discovers a key-bound actor without guessing an impersonation ID', async () => {
    const { connector, fetcher } = client([{ data: forum('1.8.10') }]);
    const config = await connector.resolveSetup?.(
      { baseUrl: ctx().config.baseUrl, authMode: 'api-key' },
      { token: 'test-key' },
    );
    expect(config).toMatchObject({ version: '1.8', userId: '9', authMode: 'api-key' });
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      headers: { authorization: 'Token test-key' },
    });
  });

  it('uses an explicit API user ID when discovering the version', async () => {
    const { connector, fetcher } = client([{ data: forum() }]);
    const config = await connector.resolveSetup?.(
      { baseUrl: ctx().config.baseUrl, userId: '9' },
      { token: 'test-key' },
    );
    expect(config).toMatchObject({ version: '1.8', userId: '9', authMode: 'api-key' });
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
      headers: { authorization: 'Token test-key; userId=9' },
    });
  });

  it.each(['2.0', '2.1', '2.x'])(
    'discovers the user when a hidden version is declared as %s',
    async (version) => {
      const hidden = forum('');
      const { connector } = client([{ data: hidden }, { data: hidden }]);
      await expect(
        connector.resolveSetup?.({ baseUrl: ctx().config.baseUrl }, { token: 'test-key' }),
      ).rejects.toThrow('hides its version');
      await expect(
        connector.resolveSetup?.({ baseUrl: ctx().config.baseUrl, version }, { token: 'test-key' }),
      ).resolves.toMatchObject({ version, userId: '9' });
    },
  );

  it.each([
    [forum('2.1.0-beta.4', '7'), 'configured user'],
    [
      { ...forum(), attributes: { version: '2.1.0-beta.4', baseUrl: 'https://other.example' } },
      'different forum root',
    ],
  ] as const)(
    'refuses changed account or forum metadata after a 2.1 upgrade (%#)',
    async (metadata, error) => {
      const { connector, fetcher } = client([{ data: metadata }, { data: metadata }]);
      expect(await connector.verify(ctx('2.0'))).toMatchObject({
        ok: false,
        message: expect.stringContaining(error),
      });
      await expect(connector.backfill(ctx('2.0'), null)).rejects.toThrow(error);
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['unsupported version', forum('3.0.0')],
    ['alpha release', forum('2.0.0-alpha.1')],
    ['anonymous actor', forum('2.0.2', '0')],
    [
      'different origin',
      { ...forum(), attributes: { version: '1.8.10', baseUrl: 'https://other.example' } },
    ],
  ])('refuses %s during setup', async (_label, data) => {
    const { connector } = client([{ data }]);
    await expect(
      connector.resolveSetup?.({ baseUrl: ctx().config.baseUrl }, { token: 'test-key' }),
    ).rejects.toThrow();
  });

  it('does not override a supplied user or version during partial discovery', async () => {
    const { connector } = client([{ data: forum() }, { data: forum() }]);
    await expect(
      connector.resolveSetup?.(
        { baseUrl: ctx().config.baseUrl, userId: '10' },
        { token: 'test-key' },
      ),
    ).rejects.toThrow('configured user');
    await expect(
      connector.resolveSetup?.(
        { baseUrl: ctx().config.baseUrl, version: '2.0' },
        { token: 'test-key' },
      ),
    ).rejects.toThrow('different version');
  });

  it('keeps complete legacy declarations available without a discovery request', async () => {
    const { connector, fetcher } = client([]);
    const config = { baseUrl: ctx().config.baseUrl, version: '1.8', userId: '9' };
    await expect(connector.resolveSetup?.(config, {})).resolves.toEqual(config);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('validates the URL and token before setup requests and redacts provider errors', async () => {
    const { connector, fetcher } = client([
      new Response('provider echoes test-key', { status: 401 }),
    ]);
    await expect(
      connector.resolveSetup?.(
        { baseUrl: 'https://user:password@forum.example' },
        { token: 'test-key' },
      ),
    ).rejects.toThrow();
    await expect(
      connector.resolveSetup?.({ baseUrl: ctx().config.baseUrl }, { token: 'bad\r\ntoken' }),
    ).rejects.toThrow('valid Flarum token');
    expect(fetcher).not.toHaveBeenCalled();
    await expect(
      connector.resolveSetup?.({ baseUrl: ctx().config.baseUrl }, { token: 'test-key' }),
    ).rejects.toThrow('HTTP 401');
  });

  it.each([
    [401, guidance.unauthorized],
    [403, guidance.forbidden],
    [404, guidance.notFound],
    [429, guidance.unavailable],
    [503, guidance.unavailable],
    [200, guidance.response],
  ] as const)('gives safe setup and verification guidance for HTTP %i', async (status, message) => {
    const response = () => new Response('Authorization: Token test-key', { status });
    const { connector } = client([response(), response()]);
    await expect(
      connector.resolveSetup?.({ baseUrl: ctx().config.baseUrl }, ctx().credentials),
    ).rejects.toMatchObject({ name: 'ConnectorSetupError', message });
    expect(await connector.verify(ctx())).toEqual({ ok: false, message, details: {} });
  });

  it('does not echo an unsupported version or unexpected exception in either check', async () => {
    const connector = createFlarumConnector({
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ data: forum('2.2.0-test-key') }))
        .mockResolvedValueOnce(Response.json({ data: forum('2.2.0-test-key') }))
        .mockRejectedValue(
          Object.assign(new Error('Authorization: Token test-key'), { name: 'AbortError' }),
        ),
    });
    for (const message of [guidance.unsupported, guidance.unknown]) {
      await expect(
        connector.resolveSetup?.({ baseUrl: ctx().config.baseUrl }, ctx().credentials),
      ).rejects.toMatchObject({ name: 'ConnectorSetupError', message });
      expect(await connector.verify(ctx())).toEqual({ ok: false, message, details: {} });
    }
  });

  it('verifies Flarum 2.0 and finishes an empty forum with its links array response', async () => {
    const empty = {
      data: [],
      included: [],
      links: [],
      meta: { page: { total: 0, offset: 0, limit: 2 } },
      jsonapi: { version: '1.1' },
    };
    const { connector } = client([
      { data: forum('2.0.2') },
      { data: [user('9')] },
      { data: forum('2.0.2') },
      empty,
      empty,
    ]);
    const context = ctx('2.0');
    expect(await connector.verify(context)).toMatchObject({
      ok: true,
      details: { version: '2.0.2' },
    });
    const users = await connector.backfill(context, null);
    expect(users.nextCursor?.stream).toBe('discussions');
    const discussions = await connector.backfill(context, users.nextCursor);
    expect(discussions.nextCursor).toBeNull();
    expect(discussions.stats?.records).toBe(0);
  });

  it.each([
    ['1.8', '2.0.2'],
    ['2.0', '1.8.10'],
    ['1.8', '2.1.0-beta.4'],
    ['1.8', '2.4.0-rc.1'],
    ['2.x', '1.8.10'],
    ['1.8', '2.22.0'],
  ] as const)(
    'rejects a configured %s forum that reports %s before ingesting',
    async (configured, reported) => {
      const { connector, fetcher } = client([{ data: forum(reported) }]);
      await expect(connector.backfill(ctx(configured), null)).rejects.toThrow('different version');
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it('does not treat a nonempty links array as the end of a Flarum 2.0 walk', async () => {
    const { connector } = client([
      { data: forum('2.0.2') },
      { data: [user('1')], links: ['unreadable'] },
    ]);
    await expect(connector.backfill(ctx('2.0'), null)).rejects.toThrow();
  });

  /**
   * `isEmailConfirmed` makes the observation *verified*, which is
   * the grade ADR 0006's deterministic rule links on, and `text()` only trims
   * and truncates. A forum carrying deletion placeholders or a literal `n/a`
   * from an operator script would merge every member holding one, so the value
   * is format-checked before it is emitted.
   */
  it('refuses an email that is not one, confirmed or not', async () => {
    const { connector } = client([
      { data: forum() },
      {
        data: [
          user('1', { email: 'n/a', isEmailConfirmed: true }),
          user('2', { email: 'ada@example.org', isEmailConfirmed: true }),
        ],
      },
    ]);
    const page = await connector.backfill(ctx(), null);
    assertTransientPrivacy(page);
    const emails = page.fragments.filter((f) => f.field === 'email');
    expect(emails.map((f) => f.value)).toEqual(['ada@example.org']);
    expect(page.fragments.filter((f) => f.externalId === '1').map((f) => f.field)).toContain(
      'handle',
    );
  });

  it.each(['1.8', '2.0', '2.1', '2.x'] as const)(
    'walks Flarum %s members and discussion/comment pages, preserving resume state and privacy',
    async (version) => {
      const { connector, fetcher } = client([
        { data: forum(version === '2.x' ? '2.10.2' : `${version}.2`) },
        {
          data: [
            user('1', {
              joinTime: at,
              slug: 'member-1',
              email: 'ada@example.org',
              isEmailConfirmed: true,
            }),
          ],
          links: { next: 'https://forum.example/sub/api/users?page[offset]=2' },
        },
        { data: [user('2', { email: 'unconfirmed@example.org', isEmailConfirmed: false })] },
        {
          data: [
            resource(
              'discussions',
              '10',
              { title: 'Topic', createdAt: at },
              { user: relation('users', '1') },
            ),
          ],
          included: [user('1')],
        },
        {
          data: [
            resource(
              'posts',
              '11',
              { number: 1, contentType: 'comment', createdAt: at, content: 'SECRET BODY' },
              { user: relation('users', '1') },
            ),
          ],
          links: { next: 'https://forum.example/sub/api/posts?page[offset]=2' },
        },
        {
          data: [
            resource(
              'posts',
              '12',
              {
                number: 2,
                contentType: 'comment',
                createdAt: at,
                contentHtml: '<p>SECRET BODY</p>',
                ipAddress: '192.0.2.1',
              },
              { user: relation('users', '2'), discussion: relation('discussions', '10') },
            ),
          ],
          included: [user('2')],
        },
      ]);
      const pages = [];
      let next = null;
      do {
        const page = await connector.backfill(ctx(version), next);
        assertTransientPrivacy(page);
        BackfillPage.parse(page);
        pages.push(page);
        next = page.nextCursor;
      } while (next !== null);
      const fragments = pages.flatMap((p) => p.fragments),
        activities = pages.flatMap((p) => p.activities);
      expect(fragments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ externalId: '1', field: 'email', verified: true }),
          expect.objectContaining({ externalId: '2', field: 'email', verified: false }),
        ]),
      );
      expect(activities.map((a) => a.externalId)).toEqual([
        'user:1:joined',
        'discussion:10',
        'post:12',
      ]);
      // The profile route takes the slug; `/u/{id}` is a 404 on the default driver.
      expect(activities[0]?.ref).toBe('https://forum.example/sub/u/member-1');
      expect(activities[2]).toMatchObject({
        identityExternalId: '2',
        ref: 'https://forum.example/sub/d/10/2',
        payload: { parentExternalId: 'discussion:10', targetIdentityExternalId: '1' },
      });
      expect(activities[2]?.body === 'SECRET BODY').toBe(true);
      assertTransientPrivacy(pages);
      expect(/192\.0\.2\.1|test-key/.test(JSON.stringify(pages))).toBe(false);
      expect(pages.at(-1)?.pieceStore).toHaveProperty('flarum:lastCompletedAt', ctx(version).now());
      expect(fetcher).toHaveBeenCalledTimes(8);
      const calls = fetcher.mock.calls as unknown as [URL, RequestInit][];
      expect(calls[0]?.[1].headers).toMatchObject({ authorization: 'Token test-key; userId=9' });
      expect(calls[1]?.[0].searchParams.get('sort')).toBe('joinedAt,username');
      expect(calls[4]?.[0].pathname).toBe('/sub/api/discussions/10');
      expect(calls[5]?.[0].searchParams.get('filter[discussion]')).toBe('10');
      expect(calls[7]?.[0].searchParams.get('page[offset]')).toBe('2');
      // With no active filter flarum/tags drops every discussion in a tag hidden
      // from All Discussions, and all of its replies with it.
      const discussions = calls.filter(([url]) => url.pathname.endsWith('/api/discussions'));
      expect(discussions.length).toBeGreaterThan(0);
      for (const [url] of discussions)
        expect(url.searchParams.get('filter[created]')).toBe('1970-01-01..9999-12-31');
      for (const [url] of calls.filter(([u]) => !u.pathname.endsWith('/api/discussions')))
        expect(url.searchParams.has('filter[created]')).toBe(false);
    },
  );
  it.each([
    '2.2',
    '2.x',
    '2.02.1',
    '2.2.01',
    '2.2.1+bad..build',
    '2.9.0-rc.1+bad..build',
    '2.1.0-beta.4+build+extra',
    '3.0.0',
    '3.0.0-beta.1',
    '1.9.0',
    '1.7.3',
    '1.8.10-beta.1',
    '1.8.10-rc.1',
    '2.0.0-alpha.1',
    '2.1.0-dev',
    '2.1.0-beta',
    '2.1.0-beta.05',
    '2.1.0-beta.5-dev',
    '2.1.0-beta.test-key',
    '2.1.0-rc.1.test-key',
    '2.1.0-rc.',
    '2.1.0-rc.01',
    '2.1.0-preview.1',
  ])('rejects exposed unsupported version %s before ingesting', async (version) => {
    const { connector, fetcher } = client([{ data: forum(version) }]);
    await expect(connector.backfill(ctx('2.x'), null)).rejects.toThrow(guidance.unsupported);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([{ value: 2 }, { value: `${'2.9.0+'.padEnd(500, 'a')}!test-key` }])(
    'refuses malformed version metadata even with a manual selection (%#)',
    async ({ value }) => {
      const metadata = forum();
      const data = { ...metadata, attributes: { ...metadata.attributes, version: value } };
      const { connector } = client([{ data }]);
      expect(await connector.verify(ctx('2.x'))).toEqual({
        ok: false,
        message: guidance.unsupported,
        details: {},
      });
    },
  );

  it('verifies the bound token actor, quiet-user permission and email visibility', async () => {
    const wrong = client([{ data: forum('1.8.10', '7') }]);
    expect(await wrong.connector.verify(ctx())).toMatchObject({
      ok: false,
      message: expect.stringContaining('configured user'),
    });
    const denied = client([{ data: forum() }, new Response('private details', { status: 403 })]);
    expect(await denied.connector.verify(ctx())).toMatchObject({
      ok: false,
      message: expect.stringContaining('permission to search users'),
    });
    const permitted = client([{ data: forum() }, { data: [user('1')] }]);
    expect(await permitted.connector.verify(ctx())).toMatchObject({
      ok: true,
      details: { emailAccess: false },
    });
  });
  it('uses access tokens without user impersonation syntax', async () => {
    const { connector, fetcher } = client([{ data: forum() }]);
    await connector.discover({ ...ctx(), config: { ...ctx().config, authMode: 'access-token' } });
    const calls = fetcher.mock.calls as unknown as [URL, RequestInit][];
    expect(calls[0]?.[1].headers).toMatchObject({ authorization: 'Token test-key' });
  });
  it.each([
    'https://evil.example/api/users?page[offset]=2',
    'https://forum.example/sub/api/users?page[offset]=0',
  ])('rejects unsafe or non-advancing pagination %s', async (next) => {
    const { connector } = client([{ data: [user('1')], links: { next } }]);
    await expect(connector.backfill(ctx(), cursor('users', { offset: 1 }))).rejects.toThrow(
      /pagination/,
    );
  });
  it('rejects repeated pages and changed cursor scope', async () => {
    const { connector, fetcher } = client([
      { data: [user('1')], links: { next: 'https://forum.example/sub/api/users?page[offset]=3' } },
      { data: [user('1')] },
    ]);
    const first = await connector.backfill(ctx(), cursor('users', { offset: 1 }));
    assertTransientPrivacy(first);
    await expect(connector.backfill(ctx(), first.nextCursor)).rejects.toThrow('repeated a page');
    await expect(
      connector.backfill(ctx(), { ...cursor('users'), scope: 'different forum' }),
    ).rejects.toThrow('scope changed');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('excludes system, hidden, missing-author and mismatched discussion contributions', async () => {
    const posts = [
      resource(
        'posts',
        '1',
        { number: 2, contentType: 'discussionRenamed', createdAt: at },
        { user: relation('users', '2') },
      ),
      resource(
        'posts',
        '2',
        { number: 3, contentType: 'comment', isHidden: true, createdAt: at },
        { user: relation('users', '2') },
      ),
      resource('posts', '3', { number: 4, contentType: 'comment', createdAt: at }),
    ];
    const c = cursor('posts', { parents: [{ id: '10', author: '1' }] });
    for (const record of posts) {
      const { connector } = client([{ data: [record], included: [user('2')] }]);
      const result = await connector.backfill(ctx(), c);
      assertTransientPrivacy(result);
      expect(result.activities).toEqual([]);
      expect(result.fragments).toEqual([]);
    }
    const bad = client([
      {
        data: [
          resource(
            'posts',
            '4',
            { number: 5, contentType: 'comment', createdAt: at },
            { user: relation('users', '2'), discussion: relation('discussions', '99') },
          ),
        ],
      },
    ]);
    await expect(bad.connector.backfill(ctx(), c)).rejects.toThrow('different discussion');
  });
  it('abandons an in-process rate-limit wait when the run is cancelled', async () => {
    const controller = new AbortController();
    const connector = createFlarumConnector({
      fetch: (async () =>
        new Response('', { status: 429, headers: { 'retry-after': '30' } })) as typeof fetch,
    });
    const started = Date.now();
    const page = connector.backfill(
      { ...ctx(), signal: controller.signal },
      cursor('users', { offset: 2 }),
    );
    setTimeout(() => controller.abort(), 20);
    await expect(page).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it('defers provider waits with the original checkpoint and sanitizes malformed responses', async () => {
    const { connector } = client([
      new Response('', { status: 429, headers: { 'retry-after': '120' } }),
    ]);
    await expect(
      connector.backfill({ ...ctx(), deferRateLimits: true }, cursor('users', { offset: 2 })),
    ).rejects.toMatchObject({ name: 'ConnectorRateLimitError', retryAfterSeconds: 120 });
    expect(ConnectorRateLimitError).toBeDefined();
    const excessive = client([
      new Response('', { status: 429, headers: { 'retry-after': '9999999999999999999999999' } }),
    ]);
    await expect(excessive.connector.discover(ctx())).rejects.toMatchObject({
      retryAfterSeconds: 86400,
    });
    const malformed = client([new Response('secret-token response', { status: 200 })]);
    await expect(malformed.connector.discover(ctx())).rejects.toThrow('invalid or oversized');
  });
  it('rejects unsupported config and leaves automatic polling disabled', () => {
    expect(() => FlarumConfig.parse({ ...ctx().config, version: '2.2' })).toThrow();
    expect(() =>
      FlarumConfig.parse({ ...ctx().config, baseUrl: 'http://forum.example' }),
    ).toThrow();
    expect(ctx().config.enabled).toBe(false);
    expect(createFlarumConnector().polling).toEqual({
      intervalMinutes: 1440,
      defaultEnabled: false,
      walk: 'reconciliation',
    });
  });
  it.each(['users', 'discussions', 'posts'])(
    'rejects partial %s page overlap without returning a checkpoint',
    async (stream) => {
      const { connector } = client([{ data: [resource(stream, '2'), resource(stream, '3')] }]);
      const current = cursor(stream, {
        offset: 2,
        previousIds: ['1', '2'],
        ...(stream === 'posts' ? { parents: [{ id: '10' }] } : {}),
      });
      await expect(connector.backfill(ctx(), current)).rejects.toThrow(
        'Explicitly restart with a null cursor',
      );
      expect(current.previousIds).toEqual(['1', '2']);
    },
  );
  it.each([undefined, '  ', 'Plain'])(
    'reads visible opening and reply text with content %j',
    async (content) => {
      const post = (id: string, number: number) =>
        resource(
          'posts',
          id,
          {
            number,
            createdAt: at,
            contentType: 'comment',
            content,
            contentHtml: '<p>Tea &amp; cake</p>',
          },
          { user: relation('users', '1'), discussion: relation('discussions', '10') },
        );
      const { connector } = client([
        {
          data: [
            resource(
              'discussions',
              '10',
              { createdAt: at },
              { user: relation('users', '1'), firstPost: relation('posts', '11') },
            ),
          ],
          included: [post('11', 1)],
        },
        { data: [post('11', 1), post('12', 2)] },
      ]);
      const first = await connector.backfill(ctx(), cursor('discussions'));
      const replies = await connector.backfill(ctx(), first.nextCursor);
      assertTransientPrivacy([first, replies]);
      const expected = content?.trim() || 'Tea & cake';
      expect([...first.activities, ...replies.activities].map((a) => a.body)).toEqual([
        expected,
        expected,
      ]);
    },
  );

  it("does not read Flarum's render error message as what somebody wrote", async () => {
    const failed = (id: string, number: number) =>
      resource(
        'posts',
        id,
        {
          number,
          createdAt: at,
          contentType: 'comment',
          contentHtml: 'Sorry, we encountered an error while displaying this content.',
          renderFailed: true,
        },
        { user: relation('users', '1'), discussion: relation('discussions', '10') },
      );
    const { connector } = client([
      {
        data: [
          resource(
            'discussions',
            '10',
            { createdAt: at },
            { user: relation('users', '1'), firstPost: relation('posts', '11') },
          ),
        ],
        included: [failed('11', 1)],
      },
      { data: [failed('11', 1), failed('12', 2)] },
    ]);
    const first = await connector.backfill(ctx(), cursor('discussions'));
    const replies = await connector.backfill(ctx(), first.nextCursor);
    const activities = [...first.activities, ...replies.activities];
    expect(activities.map((a) => a.externalId)).toEqual(['discussion:10', 'post:12']);
    expect(activities.map((a) => a.body)).toEqual([undefined, undefined]);
  });

  it('keeps whole title characters and precise discussion and cursor times', async () => {
    const discussion = (id: string, length: number) =>
      resource(
        'discussions',
        id,
        { createdAt: '2025-01-01T12:00:00.123456+02:00', title: `${'a'.repeat(length)}🎉x` },
        { user: relation('users', '1') },
      );
    const { connector } = client([{ data: [discussion('10', 498), discussion('20', 499)] }]);
    const page = await connector.backfill(ctx(), cursor('discussions'));
    expect(page.activities.map((a) => a.payload.title)).toEqual([
      `${'a'.repeat(498)}🎉`,
      'a'.repeat(499),
    ]);
    expect(page.activities[0]?.occurredAt).toBe('2025-01-01T10:00:00.123456Z');
    expect(page.nextCursor?.discussionBoundaryAt).toBe('2025-01-01T10:00:00.123456Z');
  });

  it('preserves discussion page IDs and timestamp through multiple comment walks, then warns on ties', async () => {
    const discussion = (id: string) =>
      resource('discussions', id, { createdAt: at }, { user: relation('users', '1') });
    const { connector } = client([
      {
        data: [discussion('10'), discussion('20')],
        links: { next: 'https://forum.example/sub/api/discussions?page[offset]=2' },
      },
      {
        data: [
          resource(
            'posts',
            '101',
            { number: 2, contentType: 'comment', createdAt: at },
            { user: relation('users', '1'), discussion: relation('discussions', '10') },
          ),
        ],
        links: { next: 'https://forum.example/sub/api/posts?page[offset]=2' },
      },
      { data: [] },
      {
        data: [
          resource(
            'posts',
            '201',
            { number: 2, contentType: 'comment', createdAt: at },
            { user: relation('users', '1'), discussion: relation('discussions', '20') },
          ),
        ],
      },
      { data: [discussion('30')] },
    ]);
    let current = cursor('discussions');
    for (let i = 0; i < 4; i++) {
      const page = await connector.backfill(ctx(), current);
      assertTransientPrivacy(page);
      current = FlarumCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
    }
    expect(current).toMatchObject({
      stream: 'discussions',
      previousIds: ['10', '20'],
      previousBoundaryAt: new Date(at).toISOString(),
    });
    // A walk begun on the unfiltered list must finish on it: the filtered and
    // unfiltered lists' offsets do not line up.
    expect(current.allDiscussions).toBeUndefined();
    const next = await connector.backfill(ctx(), current);
    assertTransientPrivacy(next);
    expect(next.warnings).toEqual([expect.stringContaining('timestamps tie')]);
    expect(next.activities[0]?.externalId).toBe('discussion:30');
  });
  it('detects partial discussion overlap after nested comments complete', async () => {
    const discussion = (id: string) => resource('discussions', id, { createdAt: at });
    const { connector } = client([
      {
        data: [discussion('10'), discussion('20')],
        links: { next: 'https://forum.example/sub/api/discussions?page[offset]=2' },
      },
      { data: [] },
      { data: [] },
      { data: [discussion('20'), discussion('30')] },
    ]);
    let current = cursor('discussions');
    for (let i = 0; i < 3; i++)
      current = FlarumCursor.parse((await connector.backfill(ctx(), current)).nextCursor);
    await expect(connector.backfill(ctx(), current)).rejects.toThrow('overlaps the previous page');
  });
});

it('rejects skipped offset ranges and duplicate IDs within a page', async () => {
  for (const doc of [
    { data: [user('1')], links: { next: 'https://forum.example/sub/api/users?page[offset]=1000' } },
    { data: [user('1'), user('1')] },
  ]) {
    const { connector } = client([doc]);
    await expect(connector.backfill(ctx(), cursor('users', { offset: 2 }))).rejects.toThrow();
  }
  expect(() => FlarumConfig.parse({ ...ctx().config, pageSize: 51 })).toThrow();
});
it('requires the requested discussion relationship before attributing a visible comment', async () => {
  // A post that names another discussion is a scope failure and stops the run.
  // A missing relationship leaves the post unattributable, so it is skipped
  // and counted without preventing the rest of the page from being ingested.
  const post = (relationships: Record<string, unknown>) =>
    resource('posts', '80', { number: 2, createdAt: at, contentType: 'comment' }, relationships);
  const absent = client([{ data: [post({ user: relation('users', '2') })] }]);
  const page = await absent.connector.backfill(
    ctx(),
    cursor('posts', { parents: [{ id: '10', author: '1' }] }),
  );
  assertTransientPrivacy(page);
  expect(page.activities).toEqual([]);
  expect(page.stats.skipped).toBe(1);
  const calls = absent.fetcher.mock.calls as unknown as [URL, RequestInit][];
  expect(calls[1]?.[0].searchParams.get('include')).toBe('user,discussion');
  const foreign = client([
    {
      data: [post({ user: relation('users', '2'), discussion: relation('discussions', '99') })],
    },
  ]);
  await expect(
    foreign.connector.backfill(ctx(), cursor('posts', { parents: [{ id: '10', author: '1' }] })),
  ).rejects.toThrow('different discussion');
});
it('does not create historical joins from non-ISO or timezone-less dates', async () => {
  for (const joinTime of ['1', '2026-02-30T12:00:00Z', '2026-09-13T12:00:00']) {
    const { connector } = client([{ data: [user('2', { joinTime })] }]);
    expect((await connector.backfill(ctx(), cursor('users', { offset: 2 }))).activities).toEqual(
      [],
    );
  }
});
it.each(
  (['1.8', '2.0', '2.1'] as const).flatMap((version) => [
    { version, hidden: { isHidden: true } },
    { version, hidden: { isHidden: null, hiddenAt: at } },
    { version, hidden: { isHidden: false, hiddenAt: at } },
    { version, hidden: { hiddenAt: at } },
  ]),
)('never imports a hidden discussion or its included author: %j', async ({ version, hidden }) => {
  const { connector } = client([
    {
      data: [
        resource(
          'discussions',
          '40',
          { createdAt: at, ...hidden },
          { user: relation('users', '8') },
        ),
      ],
      included: [user('8', { email: 'hidden@example.com' })],
    },
  ]);
  const result = await connector.backfill(ctx(version), {
    ...cursor('discussions'),
    scope: JSON.stringify([ctx().config.baseUrl, version, '9', 2]),
  });
  assertTransientPrivacy(result);
  expect(result.fragments).toEqual([]);
  expect(result.activities).toEqual([]);
});

it.each([null, false, undefined])(
  'excludes a hiddenAt reply when isHidden is %s',
  async (isHidden) => {
    const { connector } = client([
      {
        data: [
          resource(
            'posts',
            '70',
            {
              number: 2,
              contentType: 'comment',
              createdAt: at,
              isHidden,
              hiddenAt: at,
              content: 'PRIVATE-HIDDEN-BODY',
            },
            { user: relation('users', '8'), discussion: relation('discussions', '40') },
          ),
        ],
        included: [user('8', { email: 'hidden@example.com' })],
      },
    ]);
    const result = await connector.backfill(
      ctx(),
      cursor('posts', {
        parents: [{ id: '40', author: '9', title: 'Visible discussion' }],
        discussionOffset: null,
      }),
    );
    expect(result.activities).toEqual([]);
    expect(result.fragments).toEqual([]);
    expect(result.stats.excluded).toBe(1);
    expect(result.stats.skipped).toBe(0);
  },
);

it('counts first, hidden and private rows as excluded and warns only about unusable ones', async () => {
  const usable = { user: relation('users', '8'), discussion: relation('discussions', '40') };
  const { connector } = client([
    {
      data: [
        resource('posts', '70', { number: 1, contentType: 'comment', createdAt: at }, usable),
        resource(
          'posts',
          '71',
          { number: 2, contentType: 'comment', createdAt: at, isHidden: true },
          usable,
        ),
      ],
      included: [user('8')],
    },
  ]);
  const clean = await connector.backfill(
    ctx(),
    cursor('posts', { parents: [{ id: '40', author: '9' }], discussionOffset: null }),
  );
  expect(clean.stats).toMatchObject({ excluded: 2, skipped: 0 });
  expect(clean.warnings ?? []).toEqual([]);

  const subtype = client([
    {
      data: [
        resource(
          'posts',
          '72',
          { number: 2, contentType: 'discussionRenamed', createdAt: at },
          usable,
        ),
      ],
      included: [user('8')],
    },
  ]);
  const flagged = await subtype.connector.backfill(
    ctx(),
    cursor('posts', { parents: [{ id: '40', author: '9' }], discussionOffset: null }),
  );
  expect(flagged.stats).toMatchObject({ excluded: 0, skipped: 1 });
  expect((flagged.warnings ?? []).join(' ')).toContain('could not use');
});

it('imports a restored discussion whose hiddenAt is null', async () => {
  const { connector } = client([
    {
      data: [
        resource(
          'discussions',
          '40',
          { createdAt: at, title: 'Restored', isHidden: null, hiddenAt: null },
          { user: relation('users', '8') },
        ),
      ],
      included: [user('8')],
    },
  ]);
  const result = await connector.backfill(ctx(), cursor('discussions'));
  expect(result.activities).toHaveLength(1);
  expect(result.activities[0]?.type).toBe('discussion_created');
  expect(result.nextCursor).toMatchObject({ stream: 'posts', parents: [{ id: '40' }] });
});

it.each([
  { isHidden: true },
  { isHidden: null, hiddenAt: at },
  { isHidden: false, hiddenAt: at },
  { hiddenAt: at },
  { isApproved: false },
])('omits hidden or unapproved included first-post content: %j', async (hidden) => {
  const { connector } = client([
    {
      data: [
        resource(
          'discussions',
          '40',
          { createdAt: at, title: 'Visible title' },
          {
            user: relation('users', '8'),
            firstPost: relation('posts', '70'),
          },
        ),
      ],
      included: [
        user('8'),
        resource('posts', '70', {
          contentType: 'comment',
          content: 'PRIVATE-HIDDEN-FIRST-POST',
          contentHtml: '<p>PRIVATE-HIDDEN-FIRST-POST</p>',
          ...hidden,
        }),
      ],
    },
  ]);
  const result = await connector.backfill(ctx(), cursor('discussions'));
  expect(result.activities).toHaveLength(1);
  expect(result.activities[0]?.body).toBeUndefined();
  expect(result.activities[0]?.payload).toMatchObject({ title: 'Visible title' });
  expect(JSON.stringify(result)).not.toContain('PRIVATE-HIDDEN-FIRST-POST');
});

describe('Flarum cursor refuses a typo rather than silently defaulting', () => {
  it('rejects an unknown cursor key instead of dropping a pending queue', () => {
    // Stripping unknown keys would let an unrecognised pending discussion queue
    // resume with `parents: []` and report a truncated walk as complete.
    const base = { scope: 'x', stream: 'users' as const, offset: 0 };
    expect(() => FlarumCursor.parse(base)).not.toThrow();
    expect(() => FlarumCursor.parse({ ...base, discussionoffset: 50 })).toThrow();
  });
});

/**
 * One unusable row must cost that row, not the forty-nine valid ones beside it
 * and every page behind them. `backfill.ts` wraps a connector throw as a
 * `ConnectorError` that `backfill-jobs.ts` does not retry, so the cursor never
 * advances and the same page replays on resume.
 */
describe('Flarum stranded rows are skipped and counted, never fatal', () => {
  it('ingests the rest of a page beside an extension subtype', async () => {
    // Extensions add their own resource types to core collections.
    const { connector } = client([
      { data: [user('1'), resource('users-badges', '2', { username: 'ext' })] },
    ]);
    const page = await connector.backfill(ctx(), cursor('users', { offset: 2 }));
    assertTransientPrivacy(page);
    expect(page.stats.records).toBe(2);
    expect(page.stats.skipped).toBe(1);
    expect((page.warnings ?? []).join(' ')).toContain('skipped');
    expect(page.fragments.some((f) => f.externalId === '1')).toBe(true);
  });

  it('ingests the rest of a page beside an ID core does not describe', async () => {
    const { connector } = client([{ data: [user('1'), user('ext:7')] }]);
    const page = await connector.backfill(ctx(), cursor('users', { offset: 2 }));
    assertTransientPrivacy(page);
    expect(page.stats.skipped).toBe(1);
    expect(page.fragments.every((f) => f.externalId === '1')).toBe(true);
  });

  it('resumes from that cursor with no gap and no duplicate', async () => {
    const { connector, fetcher } = client([
      // Offset 0 probes the forum first, to check the token's acting user.
      { data: forum() },
      {
        data: [user('1'), resource('users-badges', '2', {})],
        links: { next: 'https://forum.example/sub/api/users?page[offset]=2' },
      },
      { data: [user('3')] },
    ]);
    const first = await connector.backfill(ctx(), cursor('users', { offset: 0 }));
    assertTransientPrivacy(first);
    const second = await connector.backfill(ctx(), first.nextCursor);
    assertTransientPrivacy(second);
    const calls = fetcher.mock.calls as unknown as [URL, RequestInit][];
    // The offset counts the page the source sends, including unusable rows.
    expect(calls[2]?.[0].searchParams.get('page[offset]')).toBe('2');
    const ingested = [...first.fragments, ...second.fragments].map((f) => f.externalId);
    expect(new Set(ingested)).toEqual(new Set(['1', '3']));
  });
});

/**
 * Core's `connectorPollingEnabled` gates the scheduled run on `config.enabled`,
 * which the connector itself does not read. The setup form's "daily full
 * reconciliation" is exactly what
 * `polling: { intervalMinutes: 1440, defaultEnabled: false }` schedules.
 */
describe('the daily-reconciliation switch the setup form offers', () => {
  it('is the one core reads to schedule a poll', () => {
    const connector = createFlarumConnector();
    expect(connector.polling).toEqual({
      intervalMinutes: 1440,
      defaultEnabled: false,
      walk: 'reconciliation',
    });
    expect(connector.setup?.inputs.some((i) => i.name === 'enabled')).toBe(true);
    expect(connectorPollingEnabled(connector, {})).toBe(false);
    expect(connectorPollingEnabled(connector, { enabled: true })).toBe(true);
    expect(connectorPollingEnabled(connector, { enabled: false })).toBe(false);
  });
});

/**
 * `request` can issue up to three HTTP calls after two in-process retry sleeps,
 * so `stats.requests` must include every attempt for request-budget accounting.
 */
describe('request accounting', () => {
  it('counts the calls it actually made, retries included', async () => {
    const { connector } = client([
      { data: forum() },
      new Response('', { status: 429, headers: { 'retry-after': '0' } }),
      { data: [user('1')] },
    ]);
    const page = await connector.backfill(ctx(), null);
    assertTransientPrivacy(page);
    // The forum probe, the 429, and the retry that succeeded.
    expect(page.stats.requests).toBe(3);
  });

  it('counts one page’s calls, not every earlier page’s on the same connector', async () => {
    const { connector } = client([
      { data: forum() },
      { data: [user('1'), user('2')] },
      { data: [user('3')] },
    ]);
    const first = await connector.backfill(ctx(), null);
    expect(first.stats.requests).toBe(2);
    const second = await connector.backfill(ctx(), first.nextCursor);
    assertTransientPrivacy(second);
    expect(second.stats.requests).toBe(1);
  });
});

/**
 * Source-supplied URLs follow the HTTPS rule for `baseUrl`, even though they
 * are stored rather than fetched.
 */
describe('source-supplied URLs follow the same rule as baseUrl', () => {
  it('keeps an https avatar and drops an http one', async () => {
    const { connector } = client([
      { data: forum() },
      {
        data: [
          user('1', { avatarUrl: 'http://cdn.example/a.png' }),
          user('2', { avatarUrl: 'https://cdn.example/b.png' }),
        ],
      },
    ]);
    const page = await connector.backfill(ctx(), null);
    assertTransientPrivacy(page);
    expect(page.fragments.filter((f) => f.field === 'avatar_url').map((f) => f.value)).toEqual([
      'https://cdn.example/b.png',
    ]);
  });
});

/**
 * The always-true `filter[created]` that includes hidden-tag discussions
 * despite flarum/tags also switches off FoF Byobu's
 * hide-private-discussions mutator, which returns early when any filter is
 * active. Byobu's private discussions are Flarum's personal messages: the
 * subject would land in `payload.title`, the replies as `post_created`, and the
 * bodies would go to the tone provider. A private discussion is never a parent.
 */
describe('Flarum private discussions (FoF Byobu)', () => {
  const discussion = (id: string, attributes = {}, relationships = {}) =>
    resource(
      'discussions',
      id,
      { createdAt: at, title: `Subject ${id}`, ...attributes },
      { user: relation('users', '8'), firstPost: relation('posts', `p${id}`), ...relationships },
    );
  const firstPost = (id: string) =>
    resource('posts', `p${id}`, { contentType: 'comment', content: `Body of ${id}` });

  const resumed = () =>
    cursor('posts', { parents: [{ id: '50', author: '9', title: 'Old subject' }, { id: '51' }] });
  const reply = resource(
    'posts',
    '70',
    { number: 2, createdAt: at, contentType: 'comment', content: 'Reply text' },
    { user: relation('users', '2'), discussion: relation('discussions', '50') },
  );
  it.each([
    { data: discussion('50', { isPrivateDiscussion: true }) },
    { data: discussion('50', {}, { recipientGroups: { data: [{ type: 'groups', id: '4' }] } }) },
    { data: discussion('50', { hiddenAt: at }) },
    { data: discussion('50', { isApproved: false }) },
    new Response(null, { status: 403 }),
    new Response(null, { status: 404 }),
  ])('moves past a restricted discussion on resume without requesting replies', async (doc) => {
    const { connector, fetcher } = client([], () => doc);
    const page = await connector.backfill(ctx(), resumed());
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(page).toMatchObject({
      activities: [],
      fragments: [],
      nextCursor: { stream: 'posts', parents: [{ id: '51' }] },
    });
  });
  it('excludes replies when their own page reports that the parent is now hidden', async () => {
    const { connector } = client([
      {
        data: [reply],
        included: [discussion('50', { isHidden: true }), user('2')],
      },
    ]);
    const page = await connector.backfill(ctx(), resumed());
    expect(page).toMatchObject({
      activities: [],
      fragments: [],
      nextCursor: { stream: 'posts', parents: [{ id: '51' }] },
    });
  });
  it('takes reply attribution and title from the current discussion', async () => {
    const { connector } = client([{ data: [reply] }], () => ({ data: discussion('50') }));
    const page = await connector.backfill(ctx(), resumed());
    expect(page.activities[0]?.payload).toMatchObject({
      title: 'Subject 50',
      targetIdentityExternalId: '8',
    });
  });

  it.each([
    ['flagged isPrivateDiscussion', discussion('51', { isPrivateDiscussion: true })],
    [
      'addressed to users',
      discussion('52', {}, { recipientUsers: { data: [{ type: 'users', id: '3' }] } }),
    ],
    [
      'addressed to groups',
      discussion('53', {}, { recipientGroups: { data: [{ type: 'groups', id: '4' }] } }),
    ],
  ])('skips one %s, and never walks its posts', async (_label, secret) => {
    const { connector, fetcher } = client([
      {
        data: [
          discussion('50', { isPrivateDiscussion: false }, { recipientUsers: { data: [] } }),
          secret,
        ],
        included: [
          user('8', { email: 'author@example.com' }),
          firstPost('50'),
          firstPost(secret.id),
        ],
      },
    ]);
    const result = await connector.backfill(ctx(), cursor('discussions', { allDiscussions: true }));
    expect(String((fetcher.mock.calls[0] as unknown[])[0])).toContain('filter%5Bcreated%5D');
    expect(result.activities.map((a) => a.externalId)).toEqual(['discussion:50']);
    expect(JSON.stringify(result)).not.toContain(`Subject ${secret.id}`);
    expect(JSON.stringify(result)).not.toContain(`Body of ${secret.id}`);
    const next = FlarumCursor.parse(result.nextCursor);
    expect(next.stream).toBe('posts');
    expect(next.parents.map((p) => p.id)).toEqual(['50']);
  });
});
