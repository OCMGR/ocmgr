import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConnectorContext, WebhookRequest } from '@ocmgr/core';
import { BackfillPage, ConnectorRateLimitError, providerUnavailable } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  createVanillaConnector,
  VanillaConfig,
  VanillaCursor,
  verifyVanillaWebhook,
} from '../src/index.js';

const now = '2026-09-13T10:00:00.000Z';
function context(config: Partial<VanillaConfig> = {}): ConnectorContext<VanillaConfig> {
  return {
    connectionId: 'connection',
    ingestRunId: 'run',
    config: VanillaConfig.parse({
      baseUrl: 'https://community.example',
      pageSize: 2,
      reactions: false,
      ...config,
    }),
    credentials: { apiToken: 'private-token', webhookSecret: 'private-signing-key' },
    now: () => now,
  };
}
function scope(ctx = context()) {
  return JSON.stringify(
    VanillaConfig.omit({ connector: true, enabled: true, trustEmailConfirmed: true })
      .strip()
      .parse(ctx.config),
  );
}
function mock(handler: (url: URL, init?: RequestInit) => unknown | Response): typeof fetch {
  return (async (input, init) => {
    const result = handler(new URL(String(input)), init);
    return result instanceof Response ? result : Response.json(result);
  }) as typeof fetch;
}
function delivery(event: string, body: unknown): WebhookRequest {
  const rawBody = JSON.stringify(body);
  return {
    method: 'POST',
    url: 'https://ocmgr.example/webhooks/vanilla/id',
    rawBody,
    headers: {
      'x-vanilla-event': event,
      'x-vanilla-signature': `sha1=${createHmac('sha1', 'private-signing-key').update(rawBody).digest('hex')}`,
    },
  };
}
function handle(
  connector: ReturnType<typeof createVanillaConnector>,
  ctx: ConnectorContext<VanillaConfig>,
  req: WebhookRequest,
) {
  if (!connector.handleWebhook) throw new Error('Vanilla must support webhooks');
  return connector.handleWebhook(ctx, req);
}
describe('Vanilla', () => {
  it('uses wall time for retry dates during historical webhook replay and sanitizes stream failures', async () => {
    const connector = createVanillaConnector({
      now: () => Date.parse(now),
      fetch: mock(
        () =>
          new Response('', {
            status: 429,
            headers: { 'Retry-After': new Date(Date.parse(now) + 75000).toUTCString() },
          }),
      ),
    });
    await expect(
      connector.backfill({ ...context(), now: () => '2020-01-01T00:00:00Z' }, null),
    ).rejects.toMatchObject({ retryAfterSeconds: 75 });
    const broken = createVanillaConnector({
      fetch: mock(
        () =>
          new Response(
            new ReadableStream({
              pull() {
                throw new Error('private stream contents');
              },
            }),
          ),
      ),
    });
    await expect(broken.backfill(context(), null)).rejects.toThrow(
      /^Vanilla response stream failed$/,
    );
  });

  it('bounds streamed provider responses without trusting Content-Length', async () => {
    const connector = createVanillaConnector({
      fetch: mock(() => new Response('x'.repeat(8 * 1024 * 1024 + 1))),
    });
    await expect(connector.backfill(context(), null)).rejects.toThrow('exceeds 8 MiB');
  });
  it('rejects scope changes before fetching another page', async () => {
    const ctx = context();
    const connector = createVanillaConnector({
      fetch: mock(() => new Response('\uFEFF[{"userID":1},{"userID":2}]')),
    });
    const first = await connector.backfill(ctx, null);
    assertTransientPrivacy(first);
    ctx.config.pageSize = 1;
    await expect(connector.backfill(ctx, first.nextCursor)).rejects.toThrow(
      'configuration changed',
    );
  });
  it('rejects mismatched canonical and expanded identities', async () => {
    const wrong = createVanillaConnector({ fetch: mock(() => ({ userID: 8 })) });
    await expect(handle(wrong, context(), delivery('user_add', { userID: 7 }))).rejects.toThrow(
      'different ID',
    );
    const actor = createVanillaConnector({
      fetch: mock(() => ({
        discussionID: 1,
        insertUserID: 7,
        insertUser: { userID: 8 },
        dateInserted: now,
      })),
    });
    await expect(
      handle(actor, context(), delivery('discussion_add', { discussionID: 1 })),
    ).rejects.toThrow('expanded author');
  });
  it('sanitizes malformed JSON and caps excessive retry dates', async () => {
    const bad = createVanillaConnector({ fetch: mock(() => new Response('private-invalid-json')) });
    await expect(bad.backfill(context(), null)).rejects.toThrow(/^Vanilla returned invalid JSON$/);
    const delayed = createVanillaConnector({
      fetch: mock(
        () =>
          new Response('', {
            status: 429,
            headers: { 'Retry-After': 'Wed, 01 Jan 2099 00:00:00 GMT' },
          }),
      ),
    });
    await expect(delayed.backfill(context(), null)).rejects.toMatchObject({
      retryAfterSeconds: 86400,
    });
  });
  it('rejects reactions for another target and overlapping reaction pages', async () => {
    const ctx = context();
    ctx.config.reactions = true;
    ctx.config.pageSize = 1;
    let wrong = true;
    const connector = createVanillaConnector({
      fetch: mock((url) =>
        url.pathname.endsWith('/reactions')
          ? [
              {
                recordID: wrong ? 2 : 1,
                recordType: 'discussion',
                userID: 7,
                tagID: 2,
                dateInserted: now,
              },
            ]
          : [{ discussionID: 1, insertUserID: 3, dateInserted: now }],
      ),
    });
    const initial = {
      version: 1 as const,
      scope: scope(ctx),
      reactionIds: [],
      stream: 'discussions' as const,
      mode: 'created' as const,
      after: 0,
      until: now,
      reactions: [],
      reactionPage: 1,
      exhausted: false,
    };
    const first = await connector.backfill(ctx, initial);
    assertTransientPrivacy(first);
    await expect(connector.backfill(ctx, first.nextCursor)).rejects.toThrow('different target');
    wrong = false;
    const reaction = await connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(reaction);
    expect(reaction.activities[0]?.payload.discussionId).toBe('1');
    await expect(connector.backfill(ctx, reaction.nextCursor)).rejects.toThrow(
      'pagination overlapped',
    );
  });
  it('stops at 1,000 hidden pages unless the last one advances the ID', async () => {
    const ctx = context();
    let visible = false;
    const connector = createVanillaConnector({
      fetch: mock(() =>
        Response.json(visible ? [{ userID: 8, name: 'Ada' }] : [], {
          headers: { 'Paging-Next': '1001' },
        }),
      ),
    });
    const first = await connector.backfill(ctx, null);
    const before = VanillaCursor.parse({ ...first.nextCursor, after: 7, page: 999 });
    const last = await connector.backfill(ctx, before);
    expect(last.nextCursor).toEqual({ ...before, page: 1000 });
    expect(last.pieceStore).toBeUndefined();
    await expect(connector.backfill(ctx, last.nextCursor)).rejects.toThrow(
      '1000 users pages without advancing userID',
    );
    visible = true;
    const resumed = await connector.backfill(ctx, last.nextCursor);
    expect(resumed.nextCursor?.after).toBe(8);
    expect(resumed.nextCursor?.page).toBeUndefined();
  });
  it('reads on past a short or empty page while Vanilla says there is another', async () => {
    const ctx = context({ pageSize: 2, reactions: true });
    // Vanilla cuts each page first, then removes the rows the token may not see.
    const lists: Record<string, unknown[][]> = {
      categories: [[], [{ categoryID: 2, name: 'Seen' }]],
      users: [[{ userID: 3, name: 'ada' }], [], [], [{ userID: 9, name: 'grace' }]],
      discussions: [[{ discussionID: 1, insertUserID: 3, dateInserted: now }]],
      comments: [[]],
      'discussions/1/reactions': [
        [],
        [{ recordID: 1, recordType: 'Discussion', userID: 9, tagID: 2, dateInserted: now }],
      ],
    };
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        const path = url.pathname.replace('/api/v2/', '');
        const number = Number(url.searchParams.get('page') ?? 1);
        // User 3 is on the first page, so a walk past that ID starts on the second.
        const skip = url.searchParams.get('userID') === '>3' ? 1 : 0;
        const pages = (lists[path] ?? []).slice(skip);
        return Response.json(pages[number - 1] ?? [], {
          headers:
            number < pages.length
              ? {
                  link: `<${url.origin}/?page=1>; rel="first", <${url.origin}/?page=9>; rel="next"`,
                }
              : {},
        });
      }),
    });
    expect(await connector.discover(ctx)).toEqual({
      targets: [{ id: '2', name: 'Seen', kind: 'category' }],
    });
    const activities: string[] = [];
    const people = new Set<string>();
    let cursor: VanillaCursor | null = null;
    do {
      const page = await connector.backfill(ctx, cursor);
      activities.push(...page.activities.map((a) => a.identityExternalId));
      for (const f of page.fragments) people.add(f.externalId);
      cursor = page.nextCursor && VanillaCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
    } while (cursor);
    expect([...people].sort()).toEqual(['3', '9']);
    expect(activities).toEqual(['3', '9']);
  });
  it('walks past reaction pages shifted by a reaction added during the walk', async () => {
    // Vanilla pages a record's reactions by `DateInserted desc`. A reaction
    // added between page 1 and page 2 pushes page 1's last row onto page 2;
    // the shift persists, so refusing it would park the walk on every retry.
    const ctx = context();
    ctx.config.reactions = true;
    const reaction = (userID: number) => ({
      recordID: 4,
      recordType: 'Discussion',
      userID,
      tagID: 2,
      dateInserted: '2024-01-01',
    });
    let pages: Record<string, unknown[]> = {};
    const connector = createVanillaConnector({
      fetch: mock((url) => pages[url.searchParams.get('page') ?? ''] ?? []),
    });
    const base = {
      version: 1 as const,
      scope: scope(ctx),
      reactionIds: [],
      stream: 'discussions' as const,
      mode: 'created' as const,
      after: 4,
      until: now,
      reactions: [
        { stream: 'discussions' as const, id: 4, author: 3 },
        { stream: 'discussions' as const, id: 5, author: 3 },
      ],
      reactionPage: 1,
      exhausted: false,
    };
    // Exactly one full page (pageSize 2), then a new reaction: page 2 is only
    // the shifted row.
    pages = { '1': [reaction(9), reaction(8)], '2': [reaction(8)] };
    const first = await connector.backfill(ctx, base);
    expect(first.nextCursor?.reactionPage).toBe(2);
    const tail = await connector.backfill(ctx, first.nextCursor);
    expect(tail.activities).toEqual([]);
    expect(tail.warnings?.join(' ')).toContain('not read twice');
    expect(tail.nextCursor?.reactions.map((r) => r.id)).toEqual([5]);
    // A partial overlap keeps the new row and drops the repeated one.
    pages = { '2': [reaction(8), reaction(7)] };
    const partial = await connector.backfill(ctx, first.nextCursor);
    expect(partial.activities.map((a) => a.identityExternalId)).toEqual(['7']);
    expect(partial.nextCursor?.reactionPage).toBe(3);
    // A saved cursor can carry the provider's original spelling from an older import.
    pages = { '2': [{ ...reaction(8), recordType: 'discussion' }, reaction(7)] };
    const resumed = await connector.backfill(ctx, {
      ...base,
      reactionPage: 2,
      reactionIds: ['Discussion:4:9:2', 'Discussion:4:8:2'],
    });
    expect(resumed.activities.map((a) => a.identityExternalId)).toEqual(['7']);
    expect(resumed.nextCursor?.reactionIds).toEqual(['discussion:4:8:2', 'discussion:4:7:2']);
    // A page that repeats the whole previous page is still a source ignoring `page`.
    pages = { '2': [reaction(9), reaction(8)] };
    await expect(connector.backfill(ctx, first.nextCursor)).rejects.toThrow(
      'pagination overlapped',
    );
  });
  it.each(['discussion', 'Discussion', 'event', 'escalation'])(
    'preserves modern comment parentRecord links to a %s without discussionID',
    async (parentRecordType) => {
      const connector = createVanillaConnector({
        fetch: mock(() => ({
          commentID: 20,
          parentRecordType,
          parentRecordID: 10,
          insertUserID: 2,
          dateInserted: '2020-01-03',
        })),
      });
      const result = await handle(
        connector,
        context(),
        delivery('comment_add', { comment: { commentID: 20 } }),
      );
      expect(result.activities[0]?.payload.parentExternalId).toBe(
        `${parentRecordType.toLowerCase()}:10`,
      );
    },
  );
  it('uses the nearest parent comment while preserving the source record ID', async () => {
    const connector = createVanillaConnector({
      fetch: mock(() => ({
        commentID: 20,
        parentRecordType: 'discussion',
        parentRecordID: 10,
        parentCommentID: 15,
        insertUserID: 2,
        dateInserted: '2020-01-03',
      })),
    });
    const result = await handle(
      connector,
      context(),
      delivery('comment_update', { commentID: 20 }),
    );
    expect(result.activities[0]).toMatchObject({
      externalId: 'comment:20',
      payload: { parentExternalId: 'comment:15' },
    });
  });
  it('hydrates a webhook from its canonical API record and dedupes add/update against backfill', async () => {
    const urls: URL[] = [];
    const post = {
      discussionID: 10,
      insertUserID: 7,
      dateInserted: '2020-01-02T11:00:00.123456+01:00',
      insertUser: { userID: 7, name: 'Author', email: 'author@example.com', emailConfirmed: true },
      body: 'private canonical body',
    };
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        urls.push(url);
        return url.pathname.endsWith('/discussions') ? [post] : post;
      }),
    });
    const ctx = context({ trustEmailConfirmed: true });
    const added = await handle(
      connector,
      ctx,
      delivery('discussion_add', {
        discussion: {
          discussionID: 10,
          insertUserID: 99,
          dateInserted: '2026-01-01',
          body: 'do not trust event fields',
        },
      }),
    );
    const updated = await handle(
      connector,
      ctx,
      delivery('discussion_update', { discussionID: 10 }),
    );
    const backfill = await connector.backfill(ctx, {
      version: 1,
      scope: scope(ctx),
      reactionIds: [],
      stream: 'discussions',
      mode: 'created',
      after: 0,
      until: now,
      reactions: [],
      reactionPage: 1,
      exhausted: false,
    });
    assertTransientPrivacy(backfill);
    expect(added.activities[0]).toMatchObject({
      externalId: 'discussion:10',
      identityExternalId: '7',
      occurredAt: '2020-01-02T10:00:00.123456Z',
    });
    expect(added.activities).toEqual(updated.activities);
    expect(added.activities).toEqual(backfill.activities);
    expect(added.fragments.find((f) => f.field === 'email')?.verified).toBe(true);
    expect(urls[0]?.pathname).toBe('/api/v2/discussions/10');
    expect(urls[0]?.searchParams.get('expand')).toBe('insertUser');
    assertTransientPrivacy(added);
    expect(JSON.stringify(added)).not.toContain('do not trust event fields');
  });
  it('treats emailConfirmed as verified only when the operator trusts it', async () => {
    // Vanilla's `User.Confirmed` defaults to 1 and is set to 0 only when the
    // forum requires confirmation, so on most forums every address says true.
    const connector = createVanillaConnector({
      fetch: mock(() => ({
        userID: 7,
        name: 'Ada',
        email: 'ada@example.com',
        emailConfirmed: true,
      })),
    });
    const verified = async (ctx: ConnectorContext<VanillaConfig>) =>
      (
        await handle(connector, ctx, delivery('user_update', { user: { userID: 7 } }))
      ).fragments.find((f) => f.field === 'email')?.verified;
    expect(await verified(context())).toBe(false);
    expect(await verified(context({ trustEmailConfirmed: true }))).toBe(true);
  });
  it.each(['backfill', 'webhook'])('reads zoneless user dates as UTC on %s', async (path) => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    try {
      const user = {
        userID: 7,
        dateInserted: '2024-01-01 09:30:00',
        dateUpdated: '2024-02-01T10:00:00',
      };
      const connector = createVanillaConnector({
        fetch: mock((url) => (url.pathname.endsWith('/users') ? [user] : user)),
      });
      const page =
        path === 'backfill'
          ? await connector.backfill(context(), null)
          : await handle(connector, context(), delivery('user_update', { userID: 7 }));
      expect(page.fragments.find((f) => f.field === 'joined_at')).toMatchObject({
        value: '2024-01-01T09:30:00.000Z',
        observedAt: '2024-02-01T10:00:00.000Z',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each(['2024-01-01T00:00:00+00:00', '2024-01-01 00:00:00-08'])(
    'keeps the exact join date %s used to deduplicate observations',
    async (dateInserted) => {
      const connector = createVanillaConnector({
        fetch: mock(() => [{ userID: 7, dateInserted }]),
      });
      const page = await connector.backfill(context(), null);
      expect(page.fragments.find((f) => f.field === 'joined_at')?.value).toBe(dateInserted);
    },
  );
  it('retains a profile without inventing a join on an impossible date', async () => {
    const connector = createVanillaConnector({
      fetch: mock(() => [{ userID: 7, name: 'Ada', dateInserted: '2026-02-30T10:00:00Z' }]),
    });
    const page = await connector.backfill(context(), null);
    expect(page.fragments).toContainEqual(
      expect.objectContaining({ field: 'handle', value: 'Ada' }),
    );
    expect(page.fragments.some((f) => f.field === 'joined_at')).toBe(false);
    expect(page.activities).toEqual([]);
    expect(page.stats.invalidJoinDates).toBe(1);
  });
  it('hydrates updated users and uses canonical email confirmation', async () => {
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        expect(url.pathname).toBe('/api/v2/users/7');
        return { userID: 7, name: 'Ada', email: 'ada@example.com', emailConfirmed: false };
      }),
    });
    const result = await handle(
      connector,
      context({ trustEmailConfirmed: true }),
      delivery('user_update', { user: { userID: 7, emailConfirmed: true } }),
    );
    expect(result.fragments.find((f) => f.field === 'email')?.verified).toBe(false);
    expect(result.activities).toEqual([]);
  });
  it('uses a flat comment ID rather than its parent discussion ID or an unsigned header', async () => {
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        expect(url.pathname).toBe('/api/v2/comments/20');
        return { commentID: 20, discussionID: 10, insertUserID: 7, dateInserted: '2020-01-01' };
      }),
    });
    const result = await handle(
      connector,
      context(),
      delivery('discussion_delete', { commentID: 20, discussionID: 10 }),
    );
    expect(result.activities[0]?.externalId).toBe('comment:20');
    expect(result.activities[0]?.payload.discussionId).toBe('10');
  });
  it.each(['user', 'discussion', 'comment'])(
    'retains history when canonical %s hydration confirms absence',
    async (type) => {
      const messages: unknown[] = [];
      const connector = createVanillaConnector({
        fetch: mock(() => new Response(null, { status: 404 })),
      });
      const ctx = context();
      ctx.log = (message, fields) => messages.push({ message, fields });
      const result = await handle(
        connector,
        ctx,
        delivery(`${type}_delete`, { [type]: { [`${type}ID`]: 7 } }),
      );
      expect(result.fragments).toEqual([]);
      expect(result.activities).toEqual([]);
      expect(messages).toEqual([
        {
          message: 'Vanilla source record is absent; retained existing graph history.',
          fields: { recordType: type, recordId: 7, warning: 'source_record_absent' },
        },
      ]);
    },
  );
  it('authenticates before webhook parsing or hydration and allows verified durable replay', async () => {
    let requests = 0;
    const connector = createVanillaConnector({
      fetch: mock(() => {
        requests++;
        return { userID: 7, name: 'Ada' };
      }),
    });
    const ctx = context();
    await expect(
      handle(connector, ctx, {
        ...delivery('user_add', { userID: 7 }),
        headers: {},
        rawBody: '{malformed',
      }),
    ).rejects.toThrow('signature');
    expect(requests).toBe(0);
    ctx.webhookVerified = true;
    const result = await handle(connector, ctx, {
      ...delivery('user_add', { userID: 7 }),
      headers: { 'x-vanilla-event': 'user_add' },
    });
    expect(result.fragments.some((f) => f.externalId === '7')).toBe(true);
    expect(requests).toBe(1);
  });
  it('ignores unsigned event type and action for identity and hydration', async () => {
    const connector = createVanillaConnector({ fetch: mock(() => ({ userID: 7, name: 'Ada' })) });
    for (const body of [{ userID: 7 }, { user: { userID: 7 } }]) {
      const original = await handle(connector, context(), delivery('user_add', body));
      for (const event of [
        'user_delete',
        'user_update_a',
        'user_update_b',
        'discussion_delete',
        '',
      ]) {
        expect(await handle(connector, context(), delivery(event, body))).toEqual(original);
      }
    }
  });
  it.each([
    {},
    { userID: 7, discussionID: 8 },
    { user: { userID: 7 }, discussion: { discussionID: 8 } },
    { user: { name: 'missing ID' } },
    { userID: 7, user: { userID: 8 } },
  ])('refuses missing or ambiguous signed references before hydration: %j', async (body) => {
    const connector = createVanillaConnector({
      fetch: mock(() => {
        throw new Error('Unexpected hydration');
      }),
    });
    await expect(handle(connector, context(), delivery('user_update', body))).rejects.not.toThrow(
      'Unexpected hydration',
    );
  });
  // The body shape is inferred, not captured from a real
  // delivery: Vanilla documents events, headers and signing but no body.
  it('takes a nested comment carrying its parent discussion as the comment', async () => {
    const urls: URL[] = [];
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        urls.push(url);
        return {
          commentID: 20,
          discussionID: 10,
          insertUserID: 7,
          dateInserted: '2020-01-01T00:00:00Z',
          insertUser: { userID: 7, name: 'Author' },
        };
      }),
    });
    const fixture: unknown = JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures', 'webhook-comment-with-discussion.json'),
        'utf8',
      ),
    );
    const result = await handle(connector, context(), delivery('comment_add', fixture));
    expect(urls.map((url) => url.pathname)).toEqual(['/api/v2/comments/20']);
    expect(result.activities[0]).toMatchObject({
      externalId: 'comment:20',
      identityExternalId: '7',
    });
    expect(JSON.stringify(result)).not.toContain('Event copy');
  });
  it.each([
    // The comment names another discussion: two subjects, not a parent.
    { comment: { commentID: 20, discussionID: 11 }, discussion: { discussionID: 10 } },
    { comment: { commentID: 20 }, discussion: { discussionID: 10 } },
    // A null parent is no parent: still two subjects.
    { comment: { commentID: 20, discussionID: null }, discussion: { discussionID: 10 } },
    { comment: { commentID: 20, discussionID: 10 }, user: { userID: 7 } },
    {
      comment: { commentID: 20, discussionID: 10 },
      discussion: { discussionID: 10 },
      user: { userID: 7 },
    },
  ])('still refuses a comment beside anything but its own parent: %j', async (body) => {
    const connector = createVanillaConnector({
      fetch: mock(() => {
        throw new Error('Unexpected hydration');
      }),
    });
    await expect(handle(connector, context(), delivery('comment_add', body))).rejects.toThrow(
      'exactly one signed source record',
    );
  });
  // A lone nested comment can be hydrated even if its discussionID is invalid.
  // Every value here is one `Id` rejects; 0 is a valid id.
  it.each([null, 'not-an-id', '10', -1, 1.5])(
    'takes a lone nested comment whose discussionID is not an id: %j',
    async (discussionID) => {
      const urls: URL[] = [];
      const connector = createVanillaConnector({
        fetch: mock((url) => {
          urls.push(url);
          return {
            commentID: 20,
            discussionID: 10,
            insertUserID: 7,
            dateInserted: '2020-01-01T00:00:00Z',
            insertUser: { userID: 7, name: 'Author' },
          };
        }),
      });
      const result = await handle(
        connector,
        context(),
        delivery('comment_add', { comment: { commentID: 20, discussionID } }),
      );
      expect(urls.map((url) => url.pathname)).toEqual(['/api/v2/comments/20']);
      expect(result.activities[0]).toMatchObject({ externalId: 'comment:20' });
    },
  );
  // 0 is an id (`Id` is a nonnegative integer), so a comment naming discussion
  // 0 is that discussion's child: beside it, one subject, not two; beside
  // another discussion, two.
  it('reads discussionID 0 as a parent id, not as no parent', async () => {
    const urls: URL[] = [];
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        urls.push(url);
        return {
          commentID: 20,
          discussionID: 0,
          insertUserID: 7,
          dateInserted: '2020-01-01T00:00:00Z',
          insertUser: { userID: 7, name: 'Author' },
        };
      }),
    });
    const result = await handle(
      connector,
      context(),
      delivery('comment_add', {
        comment: { commentID: 20, discussionID: 0 },
        discussion: { discussionID: 0 },
      }),
    );
    expect(urls.map((url) => url.pathname)).toEqual(['/api/v2/comments/20']);
    expect(result.activities[0]).toMatchObject({ externalId: 'comment:20' });
    await expect(
      handle(
        connector,
        context(),
        delivery('comment_add', {
          comment: { commentID: 20, discussionID: 0 },
          discussion: { discussionID: 10 },
        }),
      ),
    ).rejects.toThrow('exactly one signed source record');
  });
  it('reads HTTP 410 Gone from canonical hydration as absence', async () => {
    const messages: unknown[] = [];
    const connector = createVanillaConnector({
      fetch: mock(() => new Response(null, { status: 410 })),
    });
    const ctx = context();
    ctx.log = (message, fields) => messages.push({ message, fields });
    const result = await handle(connector, ctx, delivery('comment_delete', { commentID: 20 }));
    expect(result).toMatchObject({ fragments: [], activities: [] });
    expect(messages).toEqual([
      {
        message: 'Vanilla source record is absent; retained existing graph history.',
        fields: { recordType: 'comment', recordId: 20, warning: 'source_record_absent' },
      },
    ]);
  });
  it.each([401, 403, 500])('does not mistake provider HTTP %i for deletion', async (status) => {
    const connector = createVanillaConnector({ fetch: mock(() => new Response(null, { status })) });
    await expect(
      handle(connector, context(), delivery('user_delete', { userID: 7 })),
    ).rejects.toMatchObject({ status });
  });
  it('resumes a bounded complete history, keeps inactive users, and drops private payload fields', async () => {
    const urls: URL[] = [];
    const connector = createVanillaConnector({
      fetch: mock((url, init) => {
        urls.push(url);
        expect(init?.redirect).toBe('error');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private-token');
        if (url.pathname.endsWith('/users'))
          return url.searchParams.get('userID') === '>0'
            ? [
                {
                  userID: 1,
                  name: 'Ada',
                  email: 'ada@example.com',
                  emailConfirmed: true,
                  dateInserted: '2020-01-01',
                  banned: 1,
                  lastIPAddress: 'private',
                },
                { userID: 2, name: 'Ben', email: 'ben@example.com', emailConfirmed: false },
              ]
            : [];
        if (url.pathname.endsWith('/discussions'))
          return [
            {
              discussionID: 10,
              insertUserID: 1,
              dateInserted: '2020-01-02',
              type: 'question',
              body: '<p>private message text</p>',
              categoryID: 3,
            },
          ];
        return [
          {
            commentID: 20,
            discussionID: 10,
            insertUserID: 2,
            dateInserted: '2020-01-03',
            body: 'private reply',
          },
        ];
      }),
    });
    const ctx = context();
    let cursor: VanillaCursor | null = null;
    const pages = [];
    do {
      const page = await connector.backfill(ctx, cursor);
      assertTransientPrivacy(page);
      BackfillPage.parse(page);
      pages.push(page);
      cursor = page.nextCursor;
      if (page.pieceStore) ctx.pieceStore = page.pieceStore;
    } while (cursor);
    expect(pages).toHaveLength(4);
    // `emailConfirmed: true` is Vanilla's column default, not evidence, until
    // the operator says the forum has always required confirmation.
    expect(pages[0]?.fragments.filter((f) => f.field === 'email').map((f) => f.verified)).toEqual([
      false,
      false,
    ]);
    expect(pages.flatMap((p) => p.activities).map((a) => a.externalId)).toEqual([
      'user:1:joined',
      'discussion:10',
      'comment:20',
    ]);
    expect(pages.flatMap((p) => p.activities)[1]?.body === 'private message text').toBe(true);
    assertTransientPrivacy(pages);
    expect(ctx.pieceStore).toEqual({
      'vanilla:since': now,
      'vanilla:lastFull': now,
      'vanilla:scope': scope(ctx),
    });
    expect(urls[1]?.searchParams.get('userID')).toBe('>2');
    expect(urls[2]?.searchParams.get('pinOrder')).toBe('mixed');
  });
  it('polls creations and updates separately with an overlap and frozen upper bound', async () => {
    const urls: URL[] = [],
      ctx = context();
    ctx.pieceStore = {
      'vanilla:scope': scope(ctx),
      'vanilla:since': '2026-09-13T09:00:00.000Z',
      'vanilla:lastFull': '2026-09-13T09:00:00.000Z',
    };
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        urls.push(url);
        return [];
      }),
    });
    let cursor: VanillaCursor | null = null;
    do {
      const page = await connector.backfill(ctx, cursor);
      assertTransientPrivacy(page);
      cursor = page.nextCursor;
    } while (cursor);
    expect(urls).toHaveLength(6);
    expect(urls[0]?.searchParams.get('dateInserted')).toBe(
      '[2026-09-13T08:55:00.000Z,2026-09-13T10:00:00.000Z]',
    );
    expect(urls[1]?.searchParams.get('dateUpdated')).toBe(
      '[2026-09-13T08:55:00.000Z,2026-09-13T10:00:00.000Z]',
    );
  });
  it('reconciles reactions on unchanged old posts when the full-sync clock is due', async () => {
    const ctx = context();
    ctx.config.reactions = true;
    ctx.pieceStore = {
      'vanilla:scope': scope(ctx),
      'vanilla:since': '2026-09-13T09:00:00.000Z',
      'vanilla:lastFull': '2026-09-11T09:00:00.000Z',
    };
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        if (url.pathname.endsWith('/discussions')) {
          expect(url.searchParams.get('dateInserted')).toBe(`<=${now}`);
          return [{ discussionID: 4, insertUserID: 3, dateInserted: '2020-01-01' }];
        }
        if (url.pathname.endsWith('/reactions'))
          return [
            {
              recordID: 4,
              recordType: 'discussion',
              userID: 7,
              tagID: 2,
              dateInserted: '2026-09-13T09:30:00Z',
            },
          ];
        return [];
      }),
    });
    const events = [];
    let cursor: VanillaCursor | null = null;
    do {
      const page = await connector.backfill(ctx, cursor);
      assertTransientPrivacy(page);
      events.push(...page.activities);
      cursor = page.nextCursor;
      if (page.pieceStore) ctx.pieceStore = page.pieceStore;
    } while (cursor);
    expect(events.some((event) => event.type === 'vanilla.reaction.added')).toBe(true);
    expect(ctx.pieceStore['vanilla:lastFull']).toBe(now);
  });
  it('retains a nested reaction cursor and relates the reaction to its author', async () => {
    const ctx = context();
    ctx.config.reactions = true;
    const connector = createVanillaConnector({
      fetch: mock((url) =>
        url.pathname.endsWith('/reactions')
          ? [
              {
                recordID: 4,
                recordType: 'discussion',
                userID: 7,
                tagID: 2,
                dateInserted: '2024-01-01',
              },
            ]
          : [{ discussionID: 4, insertUserID: 3, dateInserted: '2023-01-01' }],
      ),
    });
    const first = await connector.backfill(ctx, {
      version: 1,
      scope: scope(ctx),
      reactionIds: [],
      stream: 'discussions',
      mode: 'created',
      after: 0,
      until: now,
      reactions: [],
      reactionPage: 1,
      exhausted: false,
    });
    assertTransientPrivacy(first);
    expect(first.nextCursor?.reactions).toHaveLength(1);
    const second = await connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(second);
    expect(second.activities[0]).toMatchObject({
      identityExternalId: '7',
      payload: { parentExternalId: 'discussion:4', targetIdentityExternalId: '3' },
    });
    expect(second.nextCursor?.stream).toBe('comments');
  });

  it('reads reactions in the shape Vanilla serves them, unfiltered, and stops at its page cap', async () => {
    // `GET /discussions/{id}/reactions` echoes the stored `UserTag.RecordType`
    // (`Discussion`), treats any `type` — even an empty one — as a URL-code
    // filter, and refuses `page` above 100.
    const ctx = context();
    ctx.config.reactions = true;
    const urls: URL[] = [];
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        urls.push(url);
        return url.pathname.endsWith('/reactions')
          ? [
              {
                recordID: 4,
                recordType: 'Discussion',
                userID: 7,
                tagID: 2,
                dateInserted: '2024-01-01',
              },
              {
                recordID: 4,
                recordType: 'Discussion',
                userID: 8,
                tagID: 2,
                dateInserted: '2024-01-02',
              },
            ]
          : [];
      }),
    });
    const base = {
      version: 1 as const,
      scope: scope(ctx),
      reactionIds: [],
      stream: 'discussions' as const,
      mode: 'created' as const,
      after: 4,
      until: now,
      reactions: [{ stream: 'discussions' as const, id: 4, author: 3 }],
      exhausted: false,
    };
    const page = await connector.backfill(ctx, { ...base, reactionPage: 1 });
    expect(urls[0]?.searchParams.has('type')).toBe(false);
    expect(page.activities.map((a) => a.identityExternalId)).toEqual(['7', '8']);
    expect(page.nextCursor?.reactionPage).toBe(2);
    const last = await connector.backfill(ctx, { ...base, reactionPage: 100 });
    expect(last.nextCursor?.reactions).toEqual([]);
    expect(last.nextCursor?.reactionPage).toBe(1);
    expect(last.warnings?.join(' ')).toContain('at most 100 pages');
  });

  /**
   * A reaction has no id of its own, so its `externalId` carries
   * the timestamp. `DateValue` validates the date and preserves its spelling. Without normalisation, a serialisation change between
   * `fullSyncHours` re-walks would give the same reaction a different
   * `externalId`: a duplicate activity row and double-counted engagement.
   */
  it('keys a reaction on the normalised timestamp, not the provider spelling', async () => {
    const run = async (dateInserted: string) => {
      const ctx = context();
      ctx.config.reactions = true;
      const connector = createVanillaConnector({
        fetch: mock((url) =>
          url.pathname.endsWith('/reactions')
            ? [{ recordID: 4, recordType: 'discussion', userID: 7, tagID: 2, dateInserted }]
            : [{ discussionID: 4, insertUserID: 3, dateInserted: '2023-01-01' }],
        ),
      });
      const first = await connector.backfill(ctx, {
        version: 1,
        scope: scope(ctx),
        reactionIds: [],
        stream: 'discussions',
        mode: 'created',
        after: 0,
        until: now,
        reactions: [],
        reactionPage: 1,
        exhausted: false,
      });
      assertTransientPrivacy(first);
      const second = await connector.backfill(ctx, first.nextCursor);
      assertTransientPrivacy(second);
      return second.activities[0];
    };
    const iso = (await run('2024-01-01T09:30:00.000Z'))?.externalId;
    expect(iso).toBe('reaction:discussion:4:7:2:2024-01-01T09:30:00.000Z');
    const shortOffset = await run('2024-01-01T09:30:00+00');
    expect(shortOffset?.externalId).toBe(iso);
    expect(shortOffset).not.toHaveProperty('previousExternalIds');
    expect((await run('2024-01-01T09:30:00Z'))?.externalId).toBe(iso);
    expect((await run('2024-01-01T09:30:00+00:00'))?.externalId).toBe(iso);
    expect(await run('2024-01-01T11:30:00.000123+02:00')).toMatchObject({
      externalId: iso,
      occurredAt: '2024-01-01T09:30:00.000123Z',
    });
    // With no zone it is UTC, wherever the process runs.
    vi.stubEnv('TZ', 'America/Los_Angeles');
    try {
      expect(await run('2024-01-01T09:30:00+00:00')).not.toHaveProperty('previousExternalIds');
      expect((await run('2024-01-01 09:30:00.123456'))?.occurredAt).toBe(
        '2024-01-01T09:30:00.123456Z',
      );
      expect(await run('2024-01-01 09:30:00')).toMatchObject({
        externalId: iso,
        previousExternalIds: ['reaction:discussion:4:7:2:2024-01-01T17:30:00.000Z'],
      });
      vi.stubEnv('TZ', 'UTC');
      expect(await run('2024-01-01 09:30:00')).not.toHaveProperty('previousExternalIds');
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('defers rate limits without consuming a cursor or leaking provider responses', async () => {
    const connector = createVanillaConnector({
      fetch: mock(
        () =>
          new Response('secret provider response', {
            status: 429,
            headers: { 'Retry-After': '240' },
          }),
      ),
    });
    await expect(connector.backfill(context(), null)).rejects.toMatchObject({
      retryAfterSeconds: 240,
    });
    await expect(connector.backfill(context(), null)).rejects.toBeInstanceOf(
      ConnectorRateLimitError,
    );
  });
  it('authenticates the exact bytes and rejects missing or changed signatures', () => {
    const ctx = context(),
      rawBody = '{"userID":1}';
    const signature = `sha1=${createHmac('sha1', ctx.credentials.webhookSecret ?? '')
      .update(rawBody)
      .digest('hex')}`;
    const req = {
      method: 'POST',
      url: 'https://ocmgr.example/webhooks/vanilla/id',
      rawBody,
      headers: { 'x-vanilla-signature': signature },
    };
    expect(() => verifyVanillaWebhook(ctx, req)).not.toThrow();
    expect(() => verifyVanillaWebhook(ctx, { ...req, rawBody: `${rawBody} ` })).toThrow();
    expect(() => verifyVanillaWebhook(ctx, { ...req, headers: {} })).toThrow();
  });
  it('refuses non-advancing vendor pages instead of looping and skips system accounts', async () => {
    const connector = createVanillaConnector({ fetch: mock(() => [{ userID: 2 }, { userID: 2 }]) });
    await expect(connector.backfill(context(), null)).rejects.toThrow('increasing');
    expect(
      VanillaConfig.safeParse({ baseUrl: 'https://token:secret@community.example' }).success,
    ).toBe(false);
  });
});

describe('Vanilla schemas refuse a typo rather than silently defaulting', () => {
  it('rejects an unknown config key instead of stripping it', () => {
    // Silently dropping `pagesize` would leave the connection on the default
    // the operator believes they have changed.
    expect(() =>
      VanillaConfig.parse({ baseUrl: 'https://forum.example.com', pagesize: 25 }),
    ).toThrow();
  });
  it('rejects an unknown cursor key instead of restarting a walk', () => {
    // `ocmgr ingest --cursor '<json>'` is a documented entry point.
    const base = {
      version: 1 as const,
      scope: 'x',
      stream: 'users' as const,
      mode: 'created' as const,
      after: 0,
      until: '2026-09-13T12:00:00.000Z',
    };
    expect(() => VanillaCursor.parse(base)).not.toThrow();
    expect(() => VanillaCursor.parse({ ...base, reactionpage: 7 })).toThrow();
  });
});

/**
 * One unusable record must cost that record, not the page it arrived on and
 * every page behind it. `backfill.ts` wraps a connector throw as a
 * `ConnectorError` that `backfill-jobs.ts` does not retry, so the cursor never
 * advances and the same page replays forever.
 */
describe('Vanilla stranded records are skipped and counted, never fatal', () => {
  const author = {
    userID: 7,
    name: 'Ada',
    email: 'ada@example.com',
    emailConfirmed: true,
    dateInserted: '2020-01-01T00:00:00Z',
  };
  function walk(ctx: ConnectorContext<VanillaConfig>, stream: 'users' | 'discussions') {
    return {
      version: 1 as const,
      scope: scope(ctx),
      reactionIds: [],
      stream,
      mode: 'created' as const,
      after: 0,
      until: now,
      reactions: [],
      reactionPage: 1,
      exhausted: false,
    };
  }

  it('ingests the rest of a users page when one account has been erased', async () => {
    // A GDPR erasure leaves the row and empties it: `name` comes back `null`,
    // which the published schema says is a string.
    const erased = { userID: 8, name: null, dateInserted: '2020-01-02T00:00:00Z' };
    const ctx = context();
    const connector = createVanillaConnector({ fetch: mock(() => [author, erased]) });
    const page = await connector.backfill(ctx, walk(ctx, 'users'));
    assertTransientPrivacy(page);
    expect(page.stats.records).toBe(2);
    expect(page.stats.skipped).toBe(1);
    expect(page.warnings?.[0]).toContain('skipped');
    expect(page.fragments.some((f) => f.externalId === '7')).toBe(true);
    expect(page.nextCursor?.after).toBe(8);
  });

  it('ingests the rest of a discussions page when one author was purged', async () => {
    // The expanded `insertUser` points at a purged account, so
    // it disagrees with `insertUserID`.
    const good = { discussionID: 1, insertUserID: 7, insertUser: author, dateInserted: now };
    const purged = {
      discussionID: 2,
      insertUserID: 9,
      insertUser: { userID: 0 },
      dateInserted: now,
    };
    const ctx = context();
    const connector = createVanillaConnector({ fetch: mock(() => [good, purged]) });
    const page = await connector.backfill(ctx, walk(ctx, 'discussions'));
    assertTransientPrivacy(page);
    expect(page.stats.skipped).toBe(1);
    expect(page.activities.map((a) => a.externalId)).toEqual(['discussion:1']);
    expect(page.nextCursor?.after).toBe(2);
  });

  it('resumes from that cursor with no gap and no duplicate', async () => {
    // The whole point of advancing past a bad row: the next call must pick up
    // after it, not before it and not two rows later.
    const rows = [
      { discussionID: 1, insertUserID: 7, insertUser: author, dateInserted: now },
      { discussionID: 2, insertUserID: 9, insertUser: { userID: 0 }, dateInserted: now },
      { discussionID: 3, insertUserID: 7, insertUser: author, dateInserted: now },
    ];
    const ctx = context();
    const seen: string[] = [];
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        const after = Number(url.searchParams.get('discussionID')?.replace('>', '') ?? 0);
        seen.push(String(after));
        return rows.filter((r) => r.discussionID > after).slice(0, ctx.config.pageSize);
      }),
    });
    const first = await connector.backfill(ctx, walk(ctx, 'discussions'));
    assertTransientPrivacy(first);
    const second = await connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(second);
    expect(seen).toEqual(['0', '2']);
    const ingested = [...first.activities, ...second.activities].map((a) => a.externalId);
    expect(ingested).toEqual(['discussion:1', 'discussion:3']);
    expect(new Set(ingested).size).toBe(ingested.length);
  });

  it('keeps a reactions page when one reaction row is unreadable', async () => {
    const ctx = context();
    ctx.config.reactions = true;
    const connector = createVanillaConnector({
      fetch: mock((url) =>
        url.pathname.endsWith('/reactions')
          ? [
              { recordID: 1, recordType: 'discussion', userID: 7, tagID: 2, dateInserted: now },
              { recordID: 1, recordType: 'discussion', userID: 8, tagID: 2, dateInserted: null },
            ]
          : [{ discussionID: 1, insertUserID: 7, dateInserted: now }],
      ),
    });
    const first = await connector.backfill(ctx, walk(ctx, 'discussions'));
    assertTransientPrivacy(first);
    const reactions = await connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(reactions);
    expect(reactions.stats.skipped).toBe(1);
    expect(reactions.activities.map((a) => a.type)).toEqual(['vanilla.reaction.added']);
  });

  it('refuses a full page it could never advance past, rather than replaying it', async () => {
    // Skipping is only safe while the keyset key still moves. A full page of
    // rows with no usable ID cannot move `after`, and returning that cursor
    // would be the same silent loop by another route.
    const ctx = context();
    const connector = createVanillaConnector({
      fetch: mock(() => [{ name: 'no id' }, { name: 'also none' }]),
    });
    await expect(connector.backfill(ctx, walk(ctx, 'users'))).rejects.toThrow('cannot advance');
  });
});

/**
 * Vanilla's `name` is the *login* and the v2 user resource carries no display
 * name beside it. Emitting it as both `handle` and `name` would assert a
 * display name the source never supplies and give the scorer two agreeing
 * signals where the source gives one fact.
 */
describe('the login is a handle and not also a name', () => {
  it('emits one observation for one field', async () => {
    const ctx = context();
    const connector = createVanillaConnector({
      fetch: mock((url) =>
        url.pathname.endsWith('/users')
          ? [{ userID: 5, name: 'ada', dateInserted: '2024-01-01T00:00:00Z' }]
          : [],
      ),
    });
    const page = await connector.backfill(ctx, null);
    assertTransientPrivacy(page);
    const mine = page.fragments.filter((f) => f.externalId === '5');
    expect(mine.filter((f) => f.value === 'ada').map((f) => f.field)).toEqual(['handle']);
    expect(mine.some((f) => f.field === 'name')).toBe(false);
  });
});

/**
 * `backfill.ts` parses in-engine first, but this is also a
 * directly callable function and a cursor arriving another way is not believed.
 */
describe('the input cursor is re-validated', () => {
  it('refuses a cursor the schema does not describe', async () => {
    const connector = createVanillaConnector({ fetch: mock(() => []) });
    await expect(
      connector.backfill(context(), { version: 1, stream: 'nonsense' } as never),
    ).rejects.toThrow();
  });
});

/**
 * `config.reactions` defaults to `true` and a tenant without the
 * Reactions add-on — the case `verify()` itself warns about — answers every
 * reactions request with a 404. Throwing would park the cursor on a pending
 * reaction queue that every retry 404s, permanently blocking the comments
 * stream behind it. Dropping the queue lets the walk continue.
 */
describe('a missing Reactions add-on does not block the walk', () => {
  const reactionCursor = (ctx: ConnectorContext<VanillaConfig>) => ({
    version: 1 as const,
    scope: scope(ctx),
    reactionIds: [],
    stream: 'discussions' as const,
    mode: 'created' as const,
    after: 0,
    until: now,
    reactions: [
      { stream: 'discussions' as const, id: 4, author: 3 },
      { stream: 'discussions' as const, id: 5, author: 3 },
    ],
    reactionPage: 1,
    exhausted: false,
  });

  it.each([403, 404, 501])('drops the queue and keeps walking on %i', async (status) => {
    const ctx = context();
    ctx.config.reactions = true;
    const connector = createVanillaConnector({
      fetch: mock((url) =>
        url.pathname.endsWith('/reactions') ? new Response('nope', { status }) : [],
      ),
    });
    const page = await connector.backfill(ctx, reactionCursor(ctx));
    assertTransientPrivacy(page);
    BackfillPage.parse(page);
    expect(page.nextCursor?.reactions).toEqual([]);
    expect(page.nextCursor?.stream).toBe('discussions');
    expect(page.stats.skippedReactionTargets).toBe(2);
    expect(page.warnings?.join(' ')).toContain('Reactions add-on looks unavailable');
    // The walk really does continue: the next call reaches the post stream.
    const after = await connector.backfill(ctx, page.nextCursor);
    assertTransientPrivacy(after);
    BackfillPage.parse(after);
  });

  /**
   * Once the add-on has answered, a 404 is about one record — deleted (spam,
   * typically) between its page and its reactions request. Dropping the whole
   * queue would lose every other record's reactions until the next full sync.
   */
  it('skips only a record deleted mid-walk once reactions have been served', async () => {
    const ctx = context();
    ctx.config.reactions = true;
    const requested: string[] = [];
    const connector = createVanillaConnector({
      fetch: mock((url) => {
        requested.push(url.pathname);
        if (url.pathname.endsWith('/discussions/4/reactions'))
          return new Response('gone', { status: 404 });
        if (url.pathname.endsWith('/discussions/5/reactions'))
          return [
            {
              recordID: 5,
              recordType: 'Discussion',
              userID: 9,
              tagID: 2,
              dateInserted: '2024-01-01T00:00:00Z',
            },
          ];
        return [];
      }),
    });
    const page = await connector.backfill(ctx, { ...reactionCursor(ctx), reactionsServed: true });
    assertTransientPrivacy(page);
    BackfillPage.parse(page);
    expect(page.nextCursor?.reactions.map((r) => r.id)).toEqual([5]);
    expect(page.stats.skippedReactionTargets).toBe(1);
    expect(page.warnings?.join(' ')).not.toContain('add-on');
    const next = await connector.backfill(ctx, page.nextCursor);
    assertTransientPrivacy(next);
    expect(requested.at(-1)).toContain('/discussions/5/reactions');
    expect(next.activities.map((a) => a.type)).toEqual(['vanilla.reaction.added']);
    expect(next.nextCursor?.reactionsServed).toBe(true);
  });

  /** A 500 is not a missing add-on, and must still stop the page. */
  it('still fails on a server error', async () => {
    const ctx = context();
    ctx.config.reactions = true;
    const connector = createVanillaConnector({
      fetch: mock((url) =>
        url.pathname.endsWith('/reactions') ? new Response('boom', { status: 500 }) : [],
      ),
    });
    await expect(connector.backfill(ctx, reactionCursor(ctx))).rejects.toThrow(/500/);
  });
});

/**
 * `prepareConnectionWebhook` gates the webhook-URL endpoint on
 * the pair `verifyWebhook && webhookSecretKey` (`packages/engine/src/hookdeck.ts`).
 * Declaring the first without the second is a connector whose setup instructions
 * tell an operator to set a destination URL and whose product then answers
 * `status: 'unsupported'` when they ask for one.
 */
describe('Vanilla declares the webhook secret it verifies against', () => {
  it('pairs verifyWebhook with webhookSecretKey', () => {
    const connector = createVanillaConnector();
    expect(connector.verifyWebhook).toBeTypeOf('function');
    expect(connector.webhookSecretKey).toBe('webhookSecret');
  });
});

it('honors the current reactions switch on a pending reactions page', async () => {
  const ctx = context({ reactions: false });
  const calls: URL[] = [];
  const connector = createVanillaConnector({
    fetch: mock((url) => {
      calls.push(url);
      return [];
    }),
  });
  const cursor = VanillaCursor.parse({
    version: 1,
    scope: scope(ctx),
    stream: 'comments',
    mode: 'created',
    after: 4,
    until: now,
    reactions: [{ stream: 'comments', id: 4, author: 1 }],
  });
  await expect(connector.backfill(ctx, cursor)).rejects.toThrow('disabled reactions');
  expect(calls).toEqual([]);
});

it.each([
  [401, '401'],
  [403, '403'],
  [404, '404'],
  [429, 'limiting requests'],
] as const)('explains a failed Vanilla read (%i) without its body', async (status, expected) => {
  const connector = createVanillaConnector({
    fetch: mock(() => new Response('private-token', { status })),
  });
  const result = await connector.verify(context());
  expect(result.ok).toBe(false);
  expect(result.message).toContain(expected);
  expect(JSON.stringify(result)).not.toContain('private-token');
});

it.each([
  [503, true],
  [429, false],
])('HTTP %i from Vanilla is an outage: %s', async (status, down) => {
  const connector = createVanillaConnector({ fetch: mock(() => new Response('', { status })) });
  const error = await connector.backfill(context(), null).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConnectorRateLimitError);
  expect(providerUnavailable(error)).toBe(down);
});
