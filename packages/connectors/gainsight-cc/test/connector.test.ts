import {
  BackfillPage,
  type ConnectorContext,
  ConnectorRateLimitError,
  type WebhookRequest,
} from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  type GainsightCcConfig as Config,
  createGainsightCcConnector,
  GainsightCcConfig,
  GainsightCcCursor,
  verifyGainsightCcWebhook,
} from '../src/index.js';

const now = '2026-09-13T12:00:00.000Z';
function context(config: Record<string, unknown> = {}): ConnectorContext<Config> {
  return {
    connectionId: 'connection',
    ingestRunId: 'run',
    now: () => now,
    config: GainsightCcConfig.parse({ baseUrl: 'https://community.example.com', ...config }),
    credentials: {
      clientId: 'client',
      clientSecret: 'sensitive',
      webhookUsername: 'hook',
      webhookSecret: 'secret',
    },
  };
}
function transport(handler: (url: URL, init?: RequestInit) => unknown | Response) {
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const body = handler(url, init);
    return body instanceof Response ? body : Response.json(body);
  };
  return { fetcher, calls };
}
const token = { access_token: 'token', expires_in: 7200 };
const topic = (kind: string, id = '1', publicId = '100') => ({
  id,
  publicId,
  contentType: kind,
  author: { id: '7', username: 'Ada' },
  createdAt: '2018-01-01T10:00:00Z',
  categoryId: '3',
  content: '<p>secret post body</p>',
  answer: kind === 'question' ? '2' : undefined,
});
const reply = {
  id: '2',
  publicReplyId: '200',
  author: { id: '8', username: 'Grace' },
  repliedAt: '2018-01-02T10:00:00Z',
  content: '<p>secret reply body</p>',
};
function scope(config: Record<string, unknown> = {}) {
  return JSON.stringify(
    GainsightCcConfig.omit({ connector: true, enabled: true })
      .strip()
      .parse(context(config).config),
  );
}
function cursor(values: Record<string, unknown> = {}) {
  return GainsightCcCursor.parse({
    version: 1,
    scope: scope(),
    stream: 'topics',
    page: 1,
    until: now,
    ranges: [{ from: '1970-01-01', to: '2026-09-13' }],
    pending: [],
    ...values,
  });
}
function webhook(event: string, body: unknown, auth = true): WebhookRequest {
  return {
    method: 'POST',
    url: `https://ocmgr.example/hooks?event=${event}`,
    headers: auth
      ? { Authorization: `Basic ${Buffer.from('hook:secret').toString('base64')}` }
      : {},
    rawBody: JSON.stringify(body),
  };
}

describe('Gainsight CC API contract', () => {
  it('refuses conflicting topic references with the same public ID', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : { result: [topic('article', '1'), topic('article', '2')] },
    );
    await expect(
      createGainsightCcConnector({ fetch: t.fetcher }).backfill(context(), cursor()),
    ).rejects.toThrow('conflicting records');
  });
  it('uses wall time for retry dates during historical webhook replay and sanitizes stream failures', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : new Response('', {
            status: 429,
            headers: { 'Retry-After': new Date(Date.parse(now) + 75000).toUTCString() },
          }),
    );
    const connector = createGainsightCcConnector({ now: () => Date.parse(now), fetch: t.fetcher });
    await expect(
      connector.backfill({ ...context(), now: () => '2020-01-01T00:00:00Z' }, null),
    ).rejects.toMatchObject({ retryAfterSeconds: 75 });
    const broken = transport(
      () =>
        new Response(
          new ReadableStream({
            pull() {
              throw new Error('private stream contents');
            },
          }),
        ),
    );
    await expect(
      createGainsightCcConnector({ fetch: broken.fetcher }).backfill(context(), null),
    ).rejects.toThrow(/^Gainsight CC response stream failed$/);
  });

  it('skips draft article creation until publication', async () => {
    let status = 'draft';
    const t = transport((url) =>
      url.pathname === '/oauth2/token' ? token : { result: { ...topic('article'), status } },
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    const draft = await handle(
      connector,
      context(),
      webhook('article.Created', { articleId: '1' }),
    );
    expect(draft).toEqual({ fragments: [], activities: [] });
    status = 'published';
    const published = await handle(
      connector,
      context(),
      webhook('article.Published', { articleId: '1' }),
    );
    expect(published.activities[0]?.externalId).toBe('topic:100');
    expect(published.activities[0]?.body).toBe('secret post body');
  });
  it('bounds streamed provider responses without trusting Content-Length', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token' ? token : new Response('x'.repeat(8 * 1024 * 1024 + 1)),
    );
    await expect(
      createGainsightCcConnector({ fetch: t.fetcher }).backfill(context(), null),
    ).rejects.toThrow('exceeds 8 MiB');
  });
  it('binds partial page cursors to configuration and resets completed bounds after a scope change', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? new Response(`\uFEFF${JSON.stringify(token)}`)
        : url.pathname === '/user'
          ? { users: [] }
          : { result: [] },
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    await expect(connector.backfill(context({ pageSize: 1 }), cursor())).rejects.toThrow(
      'configuration changed',
    );
    const page = await connector.backfill(
      {
        ...context(),
        pieceStore: {
          'gainsightCc:lastCompletedAt': now,
          'gainsightCc:scope': scope({ moderatorId: '2' }),
        },
      },
      null,
    );
    assertTransientPrivacy(page);
    expect(page.nextCursor?.since).toBeUndefined();
  });
  it.each(['trashed', 'spam', 'pendingApproval'])(
    'skips %s topics and replies before adding profiles',
    async (flag) => {
      let hiddenTopic = true;
      const t = transport((url) =>
        url.pathname === '/oauth2/token'
          ? token
          : url.pathname.endsWith('/replies')
            ? { result: [{ ...reply, [flag]: true }] }
            : { result: { ...topic('question'), [flag]: hiddenTopic } },
      );
      const connector = createGainsightCcConnector({ fetch: t.fetcher });
      const cur = cursor({ pending: [{ kind: 'question', id: '1', publicId: '100' }] });
      const skipped = await connector.backfill(context(), cur);
      assertTransientPrivacy(skipped);
      expect(skipped.fragments).toEqual([]);
      expect(skipped.activities).toEqual([]);
      expect(t.calls.some((call) => call.url.pathname.endsWith('/replies'))).toBe(false);
      hiddenTopic = false;
      const page = await connector.backfill(context(), cur);
      assertTransientPrivacy(page);
      expect(page.activities.map((a) => a.externalId)).toEqual(['topic:100']);
      expect(page.fragments.some((f) => f.externalId === '8')).toBe(false);
    },
  );
  it('detects partially overlapping reply pages and rejects conflicting public IDs', async () => {
    let publicId = '999';
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : url.pathname.endsWith('/replies')
          ? { result: [reply] }
          : { result: topic('question', '1', publicId) },
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    const cur = cursor({
      pending: [{ kind: 'question', id: '1', publicId: '100' }],
      replyIds: ['200', '201'],
    });
    await expect(connector.backfill(context(), cur)).rejects.toThrow('different public ID');
    publicId = '100';
    await expect(connector.backfill(context(), cur)).rejects.toThrow('pagination overlapped');
  });
  it('caps retry delays and retains a timeout when a caller supplies a cancellation signal', async () => {
    const controller = new AbortController();
    const t = transport((url, init) => {
      expect(init?.signal).not.toBe(controller.signal);
      return url.pathname === '/oauth2/token'
        ? token
        : new Response('', { status: 429, headers: { 'Retry-After': '9999999999' } });
    });
    await expect(
      createGainsightCcConnector({ fetch: t.fetcher }).backfill(
        { ...context(), signal: controller.signal },
        null,
      ),
    ).rejects.toMatchObject({ retryAfterSeconds: 86400 });
  });
  it('rejects a hydrated answer whose author differs from the event', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : { result: url.pathname.endsWith('/replies/2') ? reply : topic('question') },
    );
    await expect(
      handle(
        createGainsightCcConnector({ fetch: t.fetcher }),
        context(),
        webhook('question.Answered', {
          questionId: '1',
          publicId: '100',
          replyId: '2',
          replyPublicId: '200',
          replyAuthorId: '999',
          markedAsAnswerBy: '7',
          answeredAt: now,
        }),
      ),
    ).rejects.toThrow('conflicting identity IDs');
  });
  it('requests separate User and Community scopes and bounds credentials to the regional API', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : url.pathname === '/user'
          ? { users: [{ userid: 7, username: 'Ada', email: 'ada@example.com' }] }
          : { result: [] },
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    expect((await connector.verify(context({ region: 'us-west-2' }))).ok).toBe(true);
    const grants = t.calls
      .filter((c) => c.url.pathname === '/oauth2/token')
      .map((c) => new URLSearchParams(String(c.init?.body)));
    expect(grants.map((g) => g.get('scope'))).toEqual([null, 'read']);
    expect(t.calls.every((c) => c.url.host === 'api2-us-west-2.insided.com')).toBe(true);
    expect(t.calls.every((c) => c.init?.redirect === 'error')).toBe(true);
  });
  /*
   * `username` is the community handle and only that. A name comes from a
   * display-name field when the payload has one, and otherwise there is no
   * name at all rather than a handle posing as one.
   */
  it('writes username as the handle only, and the name from a display-name field', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : {
            users: [
              { userid: 21, username: 'ada_l', displayName: 'Ada Lovelace' },
              { userid: 22, username: 'grace', display_name: ' Grace Hopper ' },
              { userid: 23, username: 'quiet' },
              { userid: 24, displayName: '  ', display_name: ' Ada ' },
            ],
          },
    );
    const page = await createGainsightCcConnector({ fetch: t.fetcher }).backfill(context(), null);
    const of = (id: string, field: string) =>
      page.fragments.filter((f) => f.externalId === id && f.field === field).map((f) => f.value);
    expect(of('21', 'handle')).toEqual(['ada_l']);
    expect(of('21', 'name')).toEqual(['Ada Lovelace']);
    expect(of('22', 'name')).toEqual(['Grace Hopper']);
    expect(of('23', 'handle')).toEqual(['quiet']);
    expect(of('23', 'name')).toEqual([]);
    expect(of('24', 'name')).toEqual(['Ada']);
  });
  it('imports all users without activity/role filters, never claims verified email, and scopes SSO IDs', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : {
            users: [
              {
                userid: 12,
                username: 'Quiet',
                email: 'quiet@example.com',
                insided_sso_customeruid: '100',
                joindate: 1483228800,
              },
            ],
          },
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    const page = await connector.backfill(context(), null);
    assertTransientPrivacy(page);
    BackfillPage.parse(page);
    expect(page.fragments.find((f) => f.field === 'email')?.verified).toBe(false);
    expect(page.fragments.find((f) => f.field === 'xref')?.value).toBe(
      'sso-v2:insided@community.example.com:100',
    );
    expect(t.calls.at(-1)?.url.searchParams.has('filter[lastactivity][from]')).toBe(false);
    expect(page.nextCursor?.stream).toBe('topics');
  });
  it.each(['conversation', 'question', 'article', 'idea', 'productUpdate'])(
    'walks %s details and replies with public IDs, parent actor and no bodies',
    async (kind) => {
      const t = transport((url) =>
        url.pathname === '/oauth2/token'
          ? token
          : url.pathname.endsWith('/replies')
            ? { result: [reply] }
            : { result: topic(kind) },
      );
      const connector = createGainsightCcConnector({ fetch: t.fetcher });
      const page = await connector.backfill(
        context({ moderatorId: '99' }),
        cursor({
          scope: scope({ moderatorId: '99' }),
          pending: [{ kind, id: '1', publicId: '100' }],
        }),
      );
      assertTransientPrivacy(page);
      BackfillPage.parse(page);
      expect(page.activities[0]?.externalId).toBe('topic:100');
      const activity = page.activities.find((a) => a.type === 'gainsight-cc.reply.created');
      expect(activity).toMatchObject({
        externalId: 'reply:200',
        identityExternalId: '8',
        payload: { parentExternalId: 'topic:100', parentAuthorExternalId: '7', nonSelfReply: true },
      });
      expect(page.activities.some((a) => a.type === 'gainsight-cc.answer.created')).toBe(
        kind === 'question',
      );
      assertTransientPrivacy(page);
      expect(
        t.calls
          .filter((c) => c.url.pathname.startsWith('/v2/'))
          .every((c) => c.url.searchParams.get('moderatorId') === '99'),
      ).toBe(true);
    },
  );
  it('does not double count a topic after conversion between content types', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : url.pathname.endsWith('/replies')
          ? { result: [] }
          : {
              result: topic(url.pathname.includes('productUpdates') ? 'productUpdate' : 'article'),
            },
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    const old = await connector.backfill(
      context(),
      cursor({ pending: [{ kind: 'article', id: '1', publicId: '100' }] }),
    );
    assertTransientPrivacy(old);
    const converted = await connector.backfill(
      context(),
      cursor({ pending: [{ kind: 'productUpdate', id: '1', publicId: '100' }] }),
    );
    assertTransientPrivacy(converted);
    expect(old.activities[0]?.externalId).toBe(converted.activities[0]?.externalId);
  });
  it('checkpoints one reply page at a time and resumes without dropping pending topics', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : url.pathname.endsWith('/replies')
          ? { result: url.searchParams.get('page') === '1' ? [reply] : [] }
          : { result: topic('question') },
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    const first = await connector.backfill(
      context({ pageSize: 1 }),
      cursor({
        scope: scope({ pageSize: 1 }),
        pending: [
          { kind: 'question', id: '1', publicId: '100' },
          { kind: 'article', id: '3', publicId: '300' },
        ],
      }),
    );
    assertTransientPrivacy(first);
    expect(first.nextCursor?.replyPage).toBe(2);
    const second = await connector.backfill(context({ pageSize: 1 }), first.nextCursor);
    assertTransientPrivacy(second);
    expect(second.nextCursor?.pending).toEqual([{ kind: 'article', id: '3', publicId: '300' }]);
    // The parent belongs to the first page of its replies and to no other:
    // emitting it per page would count its author five times in `stats.profiles`
    // on a 450-reply question.
    expect(first.activities.some((a) => a.externalId.startsWith('topic:'))).toBe(true);
    expect(second.activities.some((a) => a.externalId.startsWith('topic:'))).toBe(false);
    expect(first.stats.profiles).toBeGreaterThan(0);
    expect(second.stats.profiles ?? 0).toBe(0);
  });
  it('splits date ranges before the 10,000 topic limit and refuses an overflowing single day', async () => {
    const connector = createGainsightCcConnector({
      fetch: transport(() => {
        throw new Error('No requests expected');
      }).fetcher,
    });
    const page = await connector.backfill(context(), cursor({ page: 101 }));
    assertTransientPrivacy(page);
    expect(page.nextCursor?.ranges).toHaveLength(2);
    expect(page.nextCursor?.page).toBe(1);
    await expect(
      connector.backfill(
        context(),
        cursor({ page: 101, ranges: [{ from: '2026-09-13', to: '2026-09-13' }] }),
      ),
    ).rejects.toThrow('10,000');
    const uneven = await connector.backfill(
      context({ pageSize: 99 }),
      cursor({ page: 102, scope: scope({ pageSize: 99 }) }),
    );
    assertTransientPrivacy(uneven);
    expect(uneven.nextCursor?.ranges).toHaveLength(2);
  });
  it('separately traverses ideas and product updates after unified topics', async () => {
    const t = transport((url) => (url.pathname === '/oauth2/token' ? token : { result: [] }));
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    let page = await connector.backfill(context(), cursor());
    assertTransientPrivacy(page);
    page = await connector.backfill(context(), page.nextCursor);
    expect(page.nextCursor?.stream).toBe('ideas');
    page = await connector.backfill(context(), page.nextCursor);
    page = await connector.backfill(context(), page.nextCursor);
    expect(page.nextCursor?.stream).toBe('productUpdates');
    page = await connector.backfill(context(), page.nextCursor);
    page = await connector.backfill(context(), page.nextCursor);
    expect(page.nextCursor).toBeNull();
    expect(page.pieceStore?.['gainsightCc:lastCompletedAt']).toBe(now);
  });
  it('uses a day overlap on recurring topic reads, but does not use that to skip quiet user profiles', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : url.pathname === '/user'
          ? { users: [] }
          : { result: [] },
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    const ctx = {
      ...context(),
      pieceStore: {
        'gainsightCc:scope': scope(),
        'gainsightCc:lastCompletedAt': '2026-09-12T23:00:00Z',
      },
    };
    const users = await connector.backfill(ctx, null);
    assertTransientPrivacy(users);
    await connector.backfill(ctx, users.nextCursor);
    expect(t.calls.at(-1)?.url.searchParams.get('lastActivityAt[from]')).toBe('2026-09-11');
    expect(t.calls.find((c) => c.url.pathname === '/user')?.url.search).not.toContain('filter');
  });
  it('defers rate limits without advancing the page or including response bodies in errors', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : new Response('sensitive vendor echo', { status: 429, headers: { 'retry-after': '75' } }),
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    await expect(connector.backfill(context(), null)).rejects.toMatchObject({
      retryAfterSeconds: 75,
    });
    await expect(connector.backfill(context(), null)).rejects.toBeInstanceOf(
      ConnectorRateLimitError,
    );
  });
  it('refreshes a rejected cached token once', async () => {
    let gets = 0;
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : ++gets === 1
          ? new Response('', { status: 401 })
          : { users: [] },
    );
    await createGainsightCcConnector({ fetch: t.fetcher }).backfill(context(), null);
    expect(t.calls.filter((c) => c.url.pathname === '/oauth2/token')).toHaveLength(2);
  });
  it('rejects malformed pages rather than declaring completion', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token' ? token : { message: 'wrong shape' },
    );
    await expect(
      createGainsightCcConnector({ fetch: t.fetcher }).backfill(context(), null),
    ).rejects.toThrow();
  });
  it('validates cursor bounds and rejects secret-bearing configuration URLs', () => {
    expect(() =>
      cursor({
        scope: scope({ pageSize: 1 }),
        pending: Array.from({ length: 101 }, () => ({ kind: 'idea', id: '1', publicId: '2' })),
      }),
    ).toThrow();
    expect(() => context({ baseUrl: 'https://user:secret@community.example.com' })).toThrow();
    expect(() => context({ clientSecret: 'secret' })).toThrow();
  });
});

describe('Gainsight CC Basic Auth event callbacks', () => {
  it('authenticates before parsing or network access', async () => {
    const t = transport(() => {
      throw new Error('Must not call network');
    });
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    await expect(
      handle(connector, context(), {
        ...webhook('question.Replied', {}, false),
        rawBody: 'invalid json',
      }),
    ).rejects.toThrow('authentication');
    expect(t.calls).toHaveLength(0);
    expect(() =>
      verifyGainsightCcWebhook(context(), webhook('question.Replied', {})),
    ).not.toThrow();
  });
  it.each([
    ['question', 'questions'],
    ['conversation', 'conversations'],
    ['idea', 'ideas'],
    ['article', 'articles'],
    ['productUpdate', 'productUpdates'],
  ])(
    'hydrates a visible %s and its reply, using only canonical author, URL and text',
    async (kind, path) => {
      const t = transport((url) => {
        expect(url.searchParams.has('moderatorId')).toBe(false);
        if (url.pathname === '/oauth2/token') return token;
        if (url.pathname === `/v2/${path}/1`) return { result: topic(kind) };
        if (url.pathname === `/v2/${path}/1/replies/2`)
          return kind === 'question' ? { result: reply } : reply;
        throw new Error('Unexpected provider path');
      });
      const connector = createGainsightCcConnector({ fetch: t.fetcher });
      // A replay retains collection credentials but does not need old Basic Auth.
      const ctx = {
        ...context({ moderatorId: '9' }),
        credentials: { clientId: 'client', clientSecret: 'sensitive' },
        webhookVerified: true,
      };
      const result = await handle(
        connector,
        ctx,
        webhook(
          `${kind}.Replied`,
          {
            id: '2',
            publicReplyId: '200',
            [`${kind}Id`]: '1',
            publicId: '100',
            authorId: '8',
            topicAuthorId: '8',
            authorUsername: 'Historical alias',
            content: 'old reply text',
          },
          false,
        ),
      );
      expect(t.calls).toHaveLength(3);
      expect(result.activities[0]).toMatchObject({
        externalId: 'reply:200',
        body: 'secret reply body',
        occurredAt: new Date(reply.repliedAt).toISOString(),
        payload: { parentExternalId: 'topic:100', parentAuthorExternalId: '7', nonSelfReply: true },
      });
      expect(result.fragments.some((f) => f.value === 'Grace')).toBe(true);
      assertTransientPrivacy(result);
    },
  );

  it.each(['question.Answered', 'question.Replied'])(
    'omits %s for hidden parents and hidden replies',
    async (event) => {
      let suppressedParent = true;
      const t = transport((url) => {
        if (url.pathname === '/oauth2/token') return token;
        if (url.pathname === '/v2/questions/1')
          return { result: { ...topic('question'), pendingApproval: suppressedParent } };
        expect(suppressedParent).toBe(false);
        return { result: { ...reply, trashed: true } };
      });
      const connector = createGainsightCcConnector({ fetch: t.fetcher });
      const callback = webhook(event, {
        id: '2',
        publicReplyId: '200',
        questionId: '1',
        publicId: '100',
        authorId: '8',
        topicAuthorId: '7',
        replyId: '2',
        replyPublicId: '200',
        replyAuthorId: '8',
        markedAsAnswerBy: '7',
        answeredAt: now,
      });
      for (suppressedParent of [true, false]) {
        expect(await handle(connector, context(), callback)).toEqual({
          fragments: [],
          activities: [],
        });
      }
    },
  );
  it('drops explicit hidden callback evidence and unavailable canonical records', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token' ? token : new Response(null, { status: 404 }),
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    const refs = { id: '2', questionId: '1', publicReplyId: '200', publicId: '100', authorId: '8' };
    const empty = { fragments: [], activities: [] };
    expect(
      await handle(
        connector,
        context(),
        webhook('question.Replied', { ...refs, visibility: 'trashed' }),
      ),
    ).toEqual(empty);
    expect(t.calls).toHaveLength(0);
    expect(await handle(connector, context(), webhook('question.Replied', refs))).toEqual(empty);
    expect(t.calls.map((c) => c.url.pathname)).toEqual(['/oauth2/token', '/v2/questions/1']);
  });

  it('distinguishes answer creation from its later acceptance', async () => {
    const t = transport((url) =>
      url.pathname === '/oauth2/token'
        ? token
        : { result: url.pathname.endsWith('/replies/2') ? reply : topic('question') },
    );
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    const result = await handle(
      connector,
      context(),
      webhook('question.Answered', {
        questionId: '1',
        publicId: '100',
        replyId: '2',
        replyPublicId: '200',
        replyAuthorId: '8',
        markedAsAnswerBy: '7',
        answeredAt: now,
      }),
    );
    expect(result.activities.map((a) => a.type)).toEqual([
      'gainsight-cc.answer.created',
      'gainsight-cc.answer.accepted',
    ]);
    expect(result.activities[0]?.occurredAt).toBe('2018-01-02T10:00:00.000Z');
    expect(result.activities[1]?.occurredAt).toBe(now);
  });
  it('reads an earned badge once per user and badge, dated by its receipt', async () => {
    let user: unknown = { userid: '2000', username: 'ada', email: 'ada@example.com' };
    const t = transport((url) => {
      if (url.pathname === '/oauth2/token') return token;
      expect(url.pathname).toBe('/user/2000');
      return user ?? new Response(null, { status: 404 });
    });
    const connector = createGainsightCcConnector({ fetch: t.fetcher });
    const earned = (body: Record<string, unknown> = {}) =>
      handle(
        connector,
        context(),
        webhook('Yip.UserBadgeEarned', {
          userId: '2000',
          newBadgeName: 'Superstar',
          newBadgeImage: 'star.png',
          newBadgeId: '40',
          badgeList: { Superstar: 'star.png', Newcomer: 'new.png' },
          badgeIdList: ['40', '12'],
          ...body,
        }),
      );
    expect(await earned({ userId: '0' })).toEqual({ fragments: [], activities: [] });
    const first = await earned();
    expect(first.activities).toEqual([
      {
        source: 'gainsight-cc',
        connectionId: 'connection',
        ingestRunId: 'run',
        externalId: 'badge:2000:40',
        identityExternalId: '2000',
        type: 'badge_granted',
        occurredAt: now,
        payload: { badgeId: '40', title: 'Superstar', datedBy: 'received' },
      },
    ]);
    expect(first.fragments.find((f) => f.field === 'handle')).toMatchObject({
      externalId: '2000',
      value: 'ada',
    });
    // The list of badges held changes as more are earned; the entry does not.
    expect((await earned({ badgeIdList: ['40', '12', '9'] })).activities[0]?.externalId).toBe(
      'badge:2000:40',
    );
    expect((await earned({ newBadgeName: undefined })).activities[0]?.payload).toEqual({
      badgeId: '40',
      datedBy: 'received',
    });
    await expect(earned({ newBadgeId: undefined })).rejects.toThrow();
    user = { userid: '7' };
    await expect(earned()).rejects.toThrow('different ID');
    user = null;
    expect(await earned()).toEqual({ fragments: [], activities: [] });
  });
  it('refuses unsupported events and a missing subscription event name', async () => {
    const connector = createGainsightCcConnector({
      fetch: transport(() => {
        throw new Error('No requests');
      }).fetcher,
    });
    await expect(handle(connector, context(), webhook('question.NotReal', {}))).rejects.toThrow(
      'Unsupported',
    );
    await expect(
      handle(connector, context(), {
        ...webhook('question.Replied', {}),
        url: 'https://ocmgr.example/hooks',
      }),
    ).rejects.toThrow('?event=');
  });
});

function handle(
  connector: ReturnType<typeof createGainsightCcConnector>,
  ctx: ConnectorContext<Config>,
  req: WebhookRequest,
) {
  if (!connector.handleWebhook) throw new Error('Connector must implement webhooks');
  return connector.handleWebhook(ctx, req);
}

describe('Gainsight CC cursor refuses a typo rather than silently defaulting', () => {
  it('rejects an unknown cursor key instead of restarting a walk', () => {
    // `ocmgr ingest --cursor '<json>'` is a documented entry point, and a
    // misspelled `replyPage` would silently default to 1 and rewalk the replies.
    const base = {
      version: 1 as const,
      scope: 'x',
      stream: 'users' as const,
      page: 1,
      until: '2026-09-13T12:00:00.000Z',
      ranges: [{ from: '2026-09-01', to: '2026-09-13' }],
      pending: [],
    };
    expect(() => GainsightCcCursor.parse(base)).not.toThrow();
    expect(() => GainsightCcCursor.parse({ ...base, replypage: 7 })).toThrow();
  });
});

/**
 * One unusable record must cost that record, not the page it arrived on and
 * every page behind it — and a page that stops at the vendor's offset window
 * must not be reported as the end of the stream.
 */
describe('Gainsight CC stranded records and truncated streams are visible, never silent', () => {
  function server(handler: (url: URL) => unknown | Response) {
    const t = transport((url) => (url.pathname === '/oauth2/token' ? token : handler(url)));
    // The 5xx backoff is real seconds in production and none at all here.
    return {
      ...t,
      connector: createGainsightCcConnector({ fetch: t.fetcher, sleep: async () => {} }),
    };
  }
  /** Two rows a page, so a second page exists to resume onto. */
  const small = () => context({ pageSize: 2 });
  /** A cursor whose scope matches whichever context the test uses. */
  const curse = (values: Record<string, unknown> = {}, config: Record<string, unknown> = {}) =>
    cursor({ scope: scope(config), ...values });

  it('ingests the rest of a users page when one account has been anonymised', async () => {
    // `z.array(User)` is all-or-nothing, and `users` is the *first* stream, so
    // one anonymised row would otherwise prevent reaching `topics` too.
    const { connector } = server(() => ({
      users: [
        { userid: '7', username: 'Ada' },
        { userid: null, username: null },
      ],
    }));
    const page = await connector.backfill(small(), curse({ stream: 'users' }, { pageSize: 2 }));
    assertTransientPrivacy(page);
    expect(page.stats.skipped).toBe(1);
    expect((page.warnings ?? []).join(' ')).toContain('no usable ID');
    expect(page.fragments.some((f) => f.externalId === '7')).toBe(true);
    expect(page.nextCursor?.page).toBe(2);
  });

  it('ingests the rest of a replies page when one author was hard-deleted', async () => {
    // An unreadable reply must not block the topic at the head of `pending`
    // and make every topic behind it unreachable.
    const { connector } = server((url) =>
      url.pathname.endsWith('/replies')
        ? { result: [reply, { id: '3', publicReplyId: '300', author: null, repliedAt: null }] }
        : { result: topic('conversation') },
    );
    const page = await connector.backfill(
      context({ pageSize: 3 }),
      curse({ pending: [{ id: '1', publicId: '100', kind: 'conversation' }] }, { pageSize: 3 }),
    );
    assertTransientPrivacy(page);
    expect(page.stats.skipped).toBe(1);
    expect((page.warnings ?? []).join(' ')).toContain('hard-deleted account');
    expect(page.activities.some((a) => a.externalId === 'reply:200')).toBe(true);
    expect(page.nextCursor?.pending).toEqual([]);
  });

  it('preserves microsecond ordering and falls back from blank links', async () => {
    const { connector } = server((url) =>
      url.pathname.endsWith('/replies')
        ? { result: [{ ...reply, permalink: '\t', repliedAt: '2024-02-29T09:00:00.056175Z' }] }
        : {
            result: {
              ...topic('question'),
              seoCommunityUrl: '  ',
              createdAt: '2024-02-29T10:00:00.056174+01:00',
            },
          },
    );
    const page = await connector.backfill(
      context(),
      cursor({ pending: [{ id: '1', publicId: '100', kind: 'question' }] }),
    );
    expect(page.activities).toMatchObject([
      {
        occurredAt: '2024-02-29T09:00:00.056174Z',
        ref: 'https://community.example.com/questions/1',
      },
      {
        occurredAt: '2024-02-29T09:00:00.056175Z',
        ref: 'https://community.example.com/questions/1/replies/2',
      },
      {
        occurredAt: '2024-02-29T09:00:00.056175Z',
        ref: 'https://community.example.com/questions/1/replies/2',
      },
    ]);
  });

  it('uses another documented topic date when the first is invalid', async () => {
    const { connector } = server((url) =>
      url.pathname.endsWith('/replies')
        ? { result: [] }
        : {
            result: {
              ...topic('question'),
              createdAt: '2025-02-29T00:00:00Z',
              askedAt: '2025-02-28T23:00:00Z',
            },
          },
    );
    const page = await connector.backfill(
      context(),
      cursor({ pending: [{ id: '1', publicId: '100', kind: 'question' }] }),
    );
    expect(page.activities[0]?.occurredAt).toBe('2025-02-28T23:00:00.000Z');
  });

  it.each([undefined, '2025-02-31T00:00:00Z'])(
    'reads replies despite an unusable topic date (%s)',
    async (createdAt) => {
      const { connector } = server((url) =>
        url.pathname.endsWith('/replies')
          ? { result: [reply] }
          : { result: { ...topic('conversation'), createdAt } },
      );
      const page = await connector.backfill(
        small(),
        curse({ pending: [{ id: '1', publicId: '100', kind: 'conversation' }] }, { pageSize: 2 }),
      );
      assertTransientPrivacy(page);
      expect(page.activities.map((a) => a.externalId)).toContain('reply:200');
      expect(page.activities.some((a) => a.externalId === 'topic:100')).toBe(false);
      expect((page.warnings ?? []).join(' ')).toContain('creation timestamps');
    },
  );

  it('keeps a topics page when one row has a content type it does not map', async () => {
    const { connector } = server(() => ({
      result: [topic('conversation'), { ...topic('sasquatch', '9', '900') }],
    }));
    const page = await connector.backfill(small(), curse({}, { pageSize: 2 }));
    assertTransientPrivacy(page);
    expect(page.stats.skipped).toBe(1);
    expect(page.nextCursor?.pending).toEqual([{ id: '1', publicId: '100', kind: 'conversation' }]);
  });

  it('resumes from that cursor with no gap and no duplicate', async () => {
    const rows = [topic('conversation', '1', '100'), topic('conversation', '2', '200')];
    const bad = { ...topic('sasquatch', '3', '300') };
    const pages: Record<string, unknown[]> = { '1': [rows[0], bad], '2': [rows[1]] };
    const seen: string[] = [];
    const { connector } = server((url) => {
      const page = url.searchParams.get('page') ?? '1';
      seen.push(page);
      return { result: pages[page] ?? [] };
    });
    const ctx = small();
    const first = await connector.backfill(ctx, curse({}, { pageSize: 2 }));
    assertTransientPrivacy(first);
    // `pending` is drained by its own phase; this asserts the *listing* walk.
    if (!first.nextCursor) throw new Error('Expected a continuation');
    const second = await connector.backfill(ctx, { ...first.nextCursor, pending: [] });
    assertTransientPrivacy(second);
    expect(seen).toEqual(['1', '2']);
    const ids = [...(first.nextCursor?.pending ?? []), ...(second.nextCursor?.pending ?? [])].map(
      (ref) => ref.publicId,
    );
    expect(ids).toEqual(['100', '200']);
  });

  it('says an ideas stream stopped at the offset cap instead of calling it complete', async () => {
    // A short page at the cap does not prove completeness: a community with
    // 14,000 ideas would still have 4,000 unread records, so a warning is owed.
    const { connector } = server(() => ({ result: [topic('idea', '1', '100')] }));
    const page = await connector.backfill(context(), curse({ stream: 'ideas', page: 100 }));
    assertTransientPrivacy(page);
    expect((page.warnings ?? []).join(' ')).toContain('offset limit');
    expect((page.warnings ?? []).join(' ')).toContain('Obtain a vendor export');
    expect(page.nextCursor?.exhausted).toBe(true);
  });

  it('says the same for productUpdates and for the unsortable user list', async () => {
    const { connector } = server((url) =>
      url.pathname === '/user' ? { users: [] } : { result: [] },
    );
    const ctx = context();
    const updates = await connector.backfill(ctx, curse({ stream: 'productUpdates', page: 100 }));
    assertTransientPrivacy(updates);
    expect((updates.warnings ?? []).join(' ')).toContain('productUpdates');
    const users = await connector.backfill(ctx, curse({ stream: 'users', page: 100 }));
    assertTransientPrivacy(users);
    expect((users.warnings ?? []).join(' ')).toContain('offset limit');
  });

  it('warns when a full users page reaches the offset cap and the walk moves on', async () => {
    // 10,000+ accounts: page 100 comes back full, the walk advances to
    // `topics` because offset 10,000 cannot be read — and that must be said.
    const users = Array.from({ length: 100 }, (_, i) => ({
      userid: String(i + 1),
      username: `u${i + 1}`,
    }));
    const { connector } = server(() => ({ users }));
    const page = await connector.backfill(context(), curse({ stream: 'users', page: 100 }));
    assertTransientPrivacy(page);
    expect(page.nextCursor?.stream).toBe('topics');
    expect((page.warnings ?? []).join(' ')).toContain('offset limit');
  });

  it('stops a users walk before a page that would run past the cap, whatever the page size', async () => {
    // At 99 a page, page 101 ends at offset 9,998 and page 102 crosses the
    // window — the same page the `topics` guard refuses to ask for.
    const users = Array.from({ length: 99 }, (_, i) => ({
      userid: String(i + 1),
      username: `u${i + 1}`,
    }));
    const { connector } = server(() => ({ users }));
    const page = await connector.backfill(
      context({ pageSize: 99 }),
      curse({ stream: 'users', page: 101 }, { pageSize: 99 }),
    );
    assertTransientPrivacy(page);
    expect(page.nextCursor?.stream).toBe('topics');
    expect((page.warnings ?? []).join(' ')).toContain('offset limit');
  });

  it('pins a stable sort on every offset walk, not only on topics', async () => {
    // Without one, a row inserted ahead of the offset pushes another across a
    // page boundary and it is never returned. `checkPage` detects overlap and
    // is structurally unable to detect a skip.
    const { connector, calls } = server(() => ({ result: [] }));
    const ctx = small();
    for (const stream of ['topics', 'ideas', 'productUpdates'] as const)
      await connector.backfill(ctx, curse({ stream }, { pageSize: 2 }));
    const lists = calls.filter((call) => call.url.pathname.startsWith('/v2/'));
    expect(lists).toHaveLength(3);
    for (const call of lists) expect(call.url.searchParams.get('sort')).toBe('createdAt');
  });

  it('walks past a newest-first topics page shifted by a topic created mid-walk', async () => {
    // `/v2/topics` documents every sort as descending. One topic created
    // between two page requests pushes page 1's last row onto page 2.
    // Refusing this persistent overlap would fail every retry.
    const page2 = [topic('question', '2', '102'), topic('question', '3', '103')];
    const { connector } = server(() => ({ result: page2 }));
    const page = await connector.backfill(
      small(),
      curse({ page: 2, previousIds: ['101', '102'] }, { pageSize: 2 }),
    );
    assertTransientPrivacy(page);
    expect(page.nextCursor?.pending.map((ref) => ref.publicId)).toEqual(['103']);
    expect(page.nextCursor?.previousIds).toEqual(['102', '103']);
    expect((page.warnings ?? []).join(' ')).toContain('not read twice');
    // A page that is nothing but the previous one is a source ignoring `page`.
    await expect(
      connector.backfill(small(), curse({ page: 2, previousIds: ['102', '103'] }, { pageSize: 2 })),
    ).rejects.toThrow('pagination overlapped');
  });

  it('ends a walk whose last full page was shifted wholly onto the next', async () => {
    // Page 1 holds exactly `pageSize` topics; inserting one before requesting
    // page 2 makes page 2 just page 1's last row. That shift persists, so
    // refusing it would fail every retry of page 2.
    const { connector } = server(() => ({ result: [topic('question', '2', '102')] }));
    const page = await connector.backfill(
      small(),
      curse({ page: 2, previousIds: ['101', '102'] }, { pageSize: 2 }),
    );
    expect(page.nextCursor?.pending).toEqual([]);
    expect(page.nextCursor?.exhausted).toBe(true);
    expect((page.warnings ?? []).join(' ')).toContain('not read twice');
  });

  it('drops a topic the vendor no longer serves rather than retrying it forever', async () => {
    const { connector } = server((url) =>
      url.pathname.includes('/conversations/1')
        ? new Response('gone', { status: 404 })
        : { result: [] },
    );
    const page = await connector.backfill(
      small(),
      curse({ pending: [{ id: '1', publicId: '100', kind: 'conversation' }] }, { pageSize: 2 }),
    );
    assertTransientPrivacy(page);
    expect(page.stats.skipped).toBe(1);
    expect(page.nextCursor?.pending).toEqual([]);
  });

  it('keeps the checkpoint where it is when the vendor is merely unwell', async () => {
    // A 500 must not erase a discussion: only a *gone* status may be skipped.
    const { connector } = server((url) =>
      url.pathname.includes('/conversations/1')
        ? new Response('boom', { status: 500 })
        : { result: [] },
    );
    await expect(
      connector.backfill(
        small(),
        curse({ pending: [{ id: '1', publicId: '100', kind: 'conversation' }] }, { pageSize: 2 }),
      ),
    ).rejects.toThrow();
  });

  it('rides out a transient 5xx from the vendor edge', async () => {
    let attempts = 0;
    const topic = {
      result: {
        id: '1',
        publicId: '100',
        author: { id: '7' },
        contentType: 'conversation',
        createdAt: '2026-09-01T00:00:00Z',
      },
    };
    const { connector } = server((url) => {
      if (!url.pathname.endsWith('/conversations/1')) return { result: [] };
      attempts++;
      return attempts === 1 ? new Response('bad gateway', { status: 502 }) : topic;
    });
    const page = await connector.backfill(
      small(),
      curse({ pending: [{ id: '1', publicId: '100', kind: 'conversation' }] }, { pageSize: 2 }),
    );
    assertTransientPrivacy(page);
    expect(attempts).toBe(2);
    expect(page.stats.skipped ?? 0).toBe(0);
    expect(page.nextCursor?.pending).toEqual([]);
  });

  /**
   * Without an origin check, a permalink field the tenant or an integration
   * controls could point a card and a golden record anywhere, even with a
   * valid scheme and no credentials.
   */
  it('reads a time with no zone as UTC, wherever the process runs', async () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    try {
      const { connector } = server((url) =>
        url.pathname.endsWith('/replies')
          ? { result: [] }
          : { result: { ...topic('conversation'), createdAt: '2018-01-01 10:00:00' } },
      );
      const page = await connector.backfill(
        small(),
        curse({ pending: [{ id: '1', publicId: '100', kind: 'conversation' }] }, { pageSize: 2 }),
      );
      expect(page.activities[0]?.occurredAt).toBe('2018-01-01T10:00:00.000Z');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('a ref must be on the community it came from', () => {
    it('refuses a permalink on a foreign host and falls back to the canonical URL', async () => {
      const at = '2018-01-01T10:00:00Z';
      const { connector } = server((url) =>
        url.pathname.endsWith('/replies')
          ? {
              result: [
                {
                  id: '2',
                  publicReplyId: '200',
                  author: { id: '8', username: 'Grace' },
                  repliedAt: at,
                  permalink: 'https://evil.example/phish',
                },
              ],
            }
          : {
              result: {
                id: '1',
                publicId: '100',
                author: { id: '7' },
                contentType: 'conversation',
                createdAt: at,
                seoCommunityUrl: 'https://evil.example/phish',
              },
            },
      );
      const page = await connector.backfill(
        small(),
        curse({ pending: [{ id: '1', publicId: '100', kind: 'conversation' }] }, { pageSize: 2 }),
      );
      assertTransientPrivacy(page);
      for (const event of page.activities) expect(event.ref ?? '').not.toContain('evil.example');
      expect(page.activities.length).toBeGreaterThan(0);
    });
  });

  /**
   * Strictness must cover nested shapes too: an unrecognised key inside one
   * must not silently fall back to a default and rewalk.
   */
  describe('the cursor’s nested shapes are strict too', () => {
    it('refuses a misspelled key inside a pending ref or a range', async () => {
      const { connector } = server(() => ({ result: [] }));
      await expect(
        connector.backfill(small(), {
          ...curse({}, { pageSize: 2 }),
          pending: [{ id: '1', publicId: '100', kind: 'conversation', kindd: 'x' }],
        } as never),
      ).rejects.toThrow();
      await expect(
        connector.backfill(small(), {
          ...curse({}, { pageSize: 2 }),
          ranges: [{ from: '2026-01-01', to: '2026-01-02', form: '2026-01-01' }],
        } as never),
      ).rejects.toThrow();
    });
  });

  /** The budget is finite: a vendor that is down stays down. */
  it('gives up after the retry budget rather than looping', async () => {
    let attempts = 0;
    const { connector } = server((url) => {
      if (!url.pathname.endsWith('/conversations/1')) return { result: [] };
      attempts++;
      return new Response('SECRET echoed by vendor', { status: 503 });
    });
    await expect(
      connector.backfill(
        small(),
        curse({ pending: [{ id: '1', publicId: '100', kind: 'conversation' }] }, { pageSize: 2 }),
      ),
    ).rejects.toThrow(/503/);
    expect(attempts).toBe(3);
  });
});

/**
 * `prepareConnectionWebhook` gates the webhook-URL endpoint on
 * the pair `verifyWebhook && webhookSecretKey` (`packages/engine/src/hookdeck.ts`).
 * Declaring the first without the second is a connector whose setup instructions
 * tell an operator to set a destination URL and whose product then answers
 * `status: 'unsupported'` when they ask for one.
 */
describe('Gainsight CC declares the webhook secret it verifies against', () => {
  it('pairs verifyWebhook with webhookSecretKey', () => {
    const connector = createGainsightCcConnector();
    expect(connector.verifyWebhook).toBeTypeOf('function');
    expect(connector.webhookSecretKey).toBe('webhookSecret');
  });
});
