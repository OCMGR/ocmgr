import { createHmac } from 'node:crypto';
import { type ConnectorContext, ConnectorRateLimitError, type WebhookRequest } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  BettermodeConfig,
  type BettermodeCursor,
  createBettermodeConnector,
  readPage,
} from '../src/index.js';
import { post } from '../src/parse.js';

const now = '2026-09-13T12:00:00.000Z';
const config = BettermodeConfig.parse({ networkId: 'n' });
const ctx: ConnectorContext<BettermodeConfig> = {
  config,
  connectionId: 'c',
  ingestRunId: 'r',
  credentials: { clientId: 'client', clientSecret: 'secret', signingSecret: 'sign' },
  now: () => now,
};
const member = {
  id: 'm',
  networkId: 'n',
  name: 'Ada',
  username: 'ada',
  email: 'ada@example.com',
  createdAt: now,
  updatedAt: now,
};
const parent = {
  id: 'p',
  networkId: 'n',
  spaceId: 's',
  createdById: 'm',
  isAnonymous: false,
  status: 'PUBLISHED',
  createdAt: now,
  publishedAt: now,
  repliesCount: 0,
  createdBy: { member },
  reactions: [],
};
function page(nodes: unknown[], next: string | null = null) {
  return { nodes, pageInfo: { hasNextPage: !!next, endCursor: next } };
}
function harness(responses: Record<string, unknown>[]) {
  const calls: {
    query: string;
    variables: Record<string, unknown>;
    authorization: string;
    url: string;
  }[] = [];
  const fetch = vi.fn(async (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({
      ...body,
      url: String(url),
      authorization: new Headers(init?.headers).get('authorization') ?? '',
    });
    return Response.json({
      data: body.query.includes('OcmgrToken')
        ? { limitedToken: { accessToken: 'token' } }
        : responses.shift(),
    });
  });
  return { connector: createBettermodeConnector({ fetch }), calls, fetch };
}
function signed(data: unknown, timestamp = String(Date.parse(now))): WebhookRequest {
  const rawBody = JSON.stringify(data);
  return {
    method: 'POST',
    url: 'https://local/webhook',
    rawBody,
    headers: {
      'X-Bettermode-Request-Timestamp': timestamp,
      'X-Bettermode-Signature': createHmac('sha256', 'sign')
        .update(`${timestamp}:${rawBody}`)
        .digest('hex'),
    },
  };
}
function hook(name: string, object: unknown, eventId = 'e') {
  return {
    networkId: 'n',
    context: 'NETWORK',
    type: 'SUBSCRIPTION',
    data: {
      id: eventId,
      name,
      time: now,
      actor: { id: 'admin' },
      object,
      target: { networkId: 'n' },
    },
  };
}
describe('Bettermode native connector', () => {
  it('authenticates using app Basic then bot bearer at the regional endpoint without persisting tokens', async () => {
    const h = harness([{ members: page([member]) }]);
    const result = await h.connector.backfill(
      { ...ctx, config: { ...config, region: 'eu' } },
      null,
    );
    assertTransientPrivacy(result);
    expect(h.calls[0]).toMatchObject({
      url: 'https://api.bettermode.de',
      authorization: `Basic ${Buffer.from('client:secret').toString('base64')}`,
      variables: { id: 'n' },
    });
    expect(h.calls[0]?.query).toContain('$id: String!');
    expect(h.calls[1]?.authorization).toBe('Bearer token');
    expect(result.fragments.find((x) => x.field === 'email')).toMatchObject({
      verified: false,
      externalId: 'eu:n:m',
    });
    expect(JSON.stringify(result)).not.toContain('token');
    expect(h.connector.polling).toBeUndefined();
    expect(h.connector.durableState).toBe(true);
  });
  it('keeps the post and walks its replies when the embedded member is incomplete', async () => {
    const incomplete = {
      ...parent,
      repliesCount: 1,
      createdBy: { member: { ...member, updatedAt: null } },
    };
    const reply = { ...parent, id: 'r', createdById: 'author', createdBy: null };
    const h = harness([
      { members: page([]) },
      { posts: page([incomplete]) },
      { replies: page([reply]) },
    ]);
    const members = await h.connector.backfill(ctx, null);
    const posts = await h.connector.backfill(ctx, members.nextCursor);
    expect(posts.fragments).toEqual([]);
    expect(posts.stats.skipped).toBe(1);
    expect(posts.warnings?.join(' ')).toContain('incomplete author profile');
    expect(posts.activities[0]?.identityExternalId).toBe('us:n:m');
    const replies = await h.connector.backfill(ctx, posts.nextCursor);
    expect(replies.activities[0]).toMatchObject({
      type: 'bettermode.reply.published',
      payload: { parentPostId: 'p', thread_ref: 'bettermode:post:p' },
    });
    expect(() => post(ctx, { ...reply, repliedToId: 'other' }, 'p')).toThrow('different post');
    // A draft is never imported, so its parent cannot stop the walk.
    const draft = { ...reply, status: 'DRAFT', publishedAt: null, repliedToId: 'other' };
    expect(post(ctx, draft, 'p')?.activities).toEqual([]);
  });
  it('keeps the post when its author object has no member', () => {
    const parsed = post(ctx, { ...parent, createdBy: {} });
    expect(parsed?.skippedAuthor).toBe(false);
    expect(parsed?.activities).toHaveLength(1);
  });

  it('uses the same reply key for an embedded parent, a reply page and an explicit ID', async () => {
    const reply = { ...parent, id: 'r', publishedAt: '2026-09-13T14:00:00.000174+02:00' };
    const nested = { ...reply, repliedTo: { id: 'p', createdById: 'other', isAnonymous: false } };
    const scalar = post(ctx, { ...reply, repliedToId: 'p' })?.activities[0];
    expect(scalar?.occurredAt).toBe('2026-09-13T12:00:00.000174Z');
    expect(post(ctx, reply, 'p')?.activities[0]?.externalId).toBe(scalar?.externalId);
    const oldPost = post(ctx, { ...reply, publishedAt: now })?.activities[0];
    expect(scalar?.previousExternalIds).toContain(oldPost?.externalId);
    const h = harness([{ post: parent }]);
    const live = await h.connector.handleWebhook?.(ctx, signed(hook('post.published', nested)));
    expect(live?.activities[0]).toMatchObject({
      externalId: scalar?.externalId,
      payload: {
        parentPostId: 'p',
        parentIdentityExternalId: 'us:n:other',
        thread_ref: 'bettermode:post:p',
      },
    });
  });

  it('resumes a child page before continuing parents; walks replies and reaction participants without invented dates', async () => {
    const reply = {
      ...parent,
      id: 'reply',
      createdById: 'replyer',
      createdBy: { member: { ...member, id: 'replyer' } },
      repliedToId: 'p',
      repliedTo: { id: 'p', createdById: 'm', isAnonymous: false },
    };
    const h = harness([
      { members: page([]) },
      {
        posts: page(
          [{ ...parent, repliesCount: 1, reactions: [{ reaction: '+1', count: 1 }] }],
          'parents2',
        ),
      },
      { replies: page([reply], 'reply2') },
      { replies: page([]) },
      { postReactionParticipants: page([{ participant: { ...member, id: 'liker' } }]) },
      { posts: page([]) },
    ]);
    let cursor: BettermodeCursor | null = null;
    const outputs = [];
    for (let i = 0; i < 6; i++) {
      const p = await h.connector.backfill(ctx, cursor);
      assertTransientPrivacy(p);
      outputs.push(p);
      cursor = p.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(outputs[1]?.activities[0]?.payload.thread_ref).toBe('bettermode:post:p');
    expect(outputs[2]?.activities[0]?.payload.thread_ref).toBe('bettermode:post:p');
    expect(outputs[2]?.activities[0]?.payload.parentIdentityExternalId).toBe('us:n:m');
    expect(outputs[4]?.activities).toHaveLength(0);
    expect(outputs[4]?.fragments[0]?.externalId).toBe('us:n:liker');
    expect(
      h.calls.filter((x) => x.query.includes('OcmgrReplies')).map((x) => x.variables.after),
    ).toEqual([null, 'reply2']);
    expect(h.calls.at(-1)?.variables.after).toBe('parents2');
    expect(outputs[5]?.pieceStore?.['bettermode:lastBackfillAt']).toBe(now);
  });
  it('rejects scope changes mid-page and source-instance mismatches', async () => {
    const h = harness([{ members: page([member], 'a') }]);
    const result = await h.connector.backfill(ctx, null);
    assertTransientPrivacy(result);
    await expect(
      h.connector.backfill({ ...ctx, config: { ...config, pageSize: 1 } }, result.nextCursor),
    ).rejects.toThrow('scope changed');
    const wrong = harness([{ members: page([{ ...member, networkId: 'other' }]) }]);
    await expect(wrong.connector.backfill(ctx, null)).rejects.toThrow('network');
  });
  it('does not checkpoint partial GraphQL success or permission failure', async () => {
    const connector = createBettermodeConnector({
      fetch: vi.fn(async () =>
        Response.json({
          data: { members: page([member]) },
          errors: [{ message: 'private token secret' }],
        }),
      ),
    });
    await expect(connector.backfill(ctx, null)).rejects.toThrow('GraphQL query failed');
  });
  it('defers daily 429 without swallowing it or sleeping', async () => {
    const connector = createBettermodeConnector({
      fetch: vi.fn(
        async () => new Response('', { status: 429, headers: { 'retry-after': '86400' } }),
      ),
    });
    await expect(connector.backfill(ctx, null)).rejects.toEqual(new ConnectorRateLimitError(86400));
  });
  it('fails nonadvancing pagination including empty partial pages', () => {
    expect(() => readPage(page([], 'next'), null)).toThrow('advance');
    expect(() => readPage(page([member], 'a'), 'a')).toThrow('advance');
  });
  it.each(['n', 'THIS_IS_A_TEST_NETWORK_ID'])(
    'validates signed challenges for %s without network calls',
    async (networkId) => {
      const h = harness([]);
      const req = signed({
        networkId,
        context: 'NETWORK',
        type: 'TEST',
        data: { challenge: 'answer' },
      });
      await h.connector.verifyWebhook?.(ctx, req);
      const response = (await h.connector.webhookIntake?.(ctx, req))?.response;
      expect(response).toEqual({
        status: 200,
        contentType: 'application/json',
        body: '{"type":"TEST","status":"SUCCEEDED","data":{"challenge":"answer"}}',
      });
      expect(h.fetch).not.toHaveBeenCalled();
      const result = await h.connector.handleWebhook?.(ctx, req);
      expect(result).toMatchObject({ fragments: [], activities: [] });
      expect(result?.providerEventId).toBeUndefined();
      expect(() =>
        h.connector.webhookIntake?.(
          ctx,
          signed({ networkId: 'n', context: 'NETWORK', type: 'TEST', data: {} }),
        ),
      ).toThrow();
    },
  );
  it('requires valid signatures and fresh timestamps for placeholder challenges and pins subscription networks', () => {
    const h = harness([]);
    const challenge = {
      networkId: 'THIS_IS_A_TEST_NETWORK_ID',
      context: 'NETWORK',
      type: 'TEST',
      data: { challenge: 'answer' },
    };
    const req = signed(challenge);
    expect(() => h.connector.verifyWebhook?.(ctx, { ...req, rawBody: `${req.rawBody} ` })).toThrow(
      'signature',
    );
    expect(() => h.connector.verifyWebhook?.(ctx, signed(challenge, '1000000000000'))).toThrow(
      'timestamp',
    );
    expect(() =>
      h.connector.verifyWebhook?.(ctx, signed({ ...challenge, networkId: 'other' })),
    ).toThrow('network');
    expect(() =>
      h.connector.verifyWebhook?.(
        ctx,
        signed({ ...hook('member.created', member), networkId: 'THIS_IS_A_TEST_NETWORK_ID' }),
      ),
    ).toThrow('network');
  });
  it('rejects changed bytes, wrong network, stale and future signed requests; verified durable replay bypasses age only', async () => {
    const h = harness([]);
    const req = signed(hook('member.updated', member));
    expect(() => h.connector.verifyWebhook?.(ctx, { ...req, rawBody: `${req.rawBody} ` })).toThrow(
      'signature',
    );
    expect(() =>
      h.connector.verifyWebhook?.(
        ctx,
        signed({ ...hook('member.updated', member), networkId: 'other' }),
      ),
    ).toThrow('network');
    for (const delta of [-16, 16])
      expect(() =>
        h.connector.verifyWebhook?.(
          ctx,
          signed(hook('member.updated', member), String(Date.parse(now) + delta * 60000)),
        ),
      ).toThrow('timestamp');
    const old = signed(hook('member.updated', member), '1000000000000');
    await expect(
      h.connector.handleWebhook?.({ ...ctx, webhookVerified: true }, old),
    ).resolves.toMatchObject({ providerEventId: 'e' });
    await expect(
      h.connector.handleWebhook?.(
        { ...ctx, webhookVerified: true },
        signed({ ...hook('member.updated', member), networkId: 'other' }),
      ),
    ).rejects.toThrow('network');
  });
  it('deduplicates backfill and publication webhooks, ignores drafts and minimises bodies', async () => {
    const h = harness([{ members: page([]) }, { posts: page([parent]) }]);
    const start = await h.connector.backfill(ctx, null);
    assertTransientPrivacy(start);
    const backfill = await h.connector.backfill(ctx, start.nextCursor);
    assertTransientPrivacy(backfill);
    const webhook = await h.connector.handleWebhook?.(
      ctx,
      signed(hook('post.published', { ...parent, shortContent: 'secret body', password: 'never' })),
    );
    expect(webhook?.activities[0]?.externalId).toBe(backfill.activities[0]?.externalId);
    expect(JSON.stringify(webhook)).not.toContain('secret body');
    expect(
      (
        await h.connector.handleWebhook?.(
          ctx,
          signed(hook('post.created', { ...parent, status: 'BLOCKED' })),
        )
      )?.activities,
    ).toHaveLength(0);
    expect(
      await h.connector.handleWebhook?.(
        ctx,
        signed(hook('post.published', { ...parent, status: 'BLOCKED' })),
      ),
    ).toMatchObject({ fragments: [], activities: [] });
    expect(
      (
        await h.connector.handleWebhook?.(
          ctx,
          signed(hook('post.published', { ...parent, isAnonymous: true })),
        )
      )?.fragments,
    ).toHaveLength(0);
  });
  it('preserves reaction add/remove/re-add event instances and membership subject distinct from admin actor', async () => {
    const h = harness([{ post: parent }, { post: parent }, { post: parent }]);
    const ids = [];
    for (const [name, id] of [
      ['reaction.added', 'e1'],
      ['reaction.removed', 'e2'],
      ['reaction.added', 'e3'],
    ]) {
      const output = await h.connector.handleWebhook?.(
        ctx,
        signed(hook(name ?? '', { postId: 'p', reaction: '+1', spaceId: 's' }, id)),
      );
      expect(output?.activities[0]?.payload.thread_ref).toBe('bettermode:post:p');
      ids.push(output?.activities[0]?.externalId);
    }
    expect(new Set(ids).size).toBe(3);
    const membership = await h.connector.handleWebhook?.(
      ctx,
      signed(hook('space_membership.created', { memberId: 'subject', spaceId: 's' })),
    );
    expect(membership?.activities[0]).toMatchObject({
      identityExternalId: 'us:n:subject',
      payload: { performedByMemberId: 'admin' },
    });
  });
  it.each(['reaction.added', 'reaction.removed'])(
    'reads nested live %s payloads and keeps replay identity stable',
    async (name) => {
      const h = harness([{ post: parent }, { post: parent }]);
      const req = signed(
        hook(name, {
          postId: 'p',
          spaceId: 's',
          reaction: { reaction: 'smile', count: 1, extra: 'not retained' },
        }),
      );
      const first = await h.connector.handleWebhook?.(ctx, req);
      const replay = await h.connector.handleWebhook?.({ ...ctx, webhookVerified: true }, req);
      expect(first?.activities).toHaveLength(1);
      expect(first?.activities[0]).toMatchObject({
        identityExternalId: 'us:n:admin',
        payload: { postId: 'p', spaceId: 's', reaction: 'smile', thread_ref: 'bettermode:post:p' },
      });
      expect(replay?.activities[0]?.externalId).toBe(first?.activities[0]?.externalId);
      expect(JSON.stringify(first)).not.toContain('not retained');
      expect(replay?.activities[0]?.payload.thread_ref).toBe('bettermode:post:p');
      expect(h.calls.filter((call) => call.query.includes('OcmgrThreadParent'))).toEqual([
        expect.objectContaining({ variables: { id: 'p' } }),
        expect.objectContaining({ variables: { id: 'p' } }),
      ]);
    },
  );
  it('rejects malformed nested reactions instead of recording an invented name', async () => {
    const h = harness([]);
    await expect(
      h.connector.handleWebhook?.(
        ctx,
        signed(hook('reaction.added', { postId: 'p', spaceId: 's', reaction: { count: 1 } })),
      ),
    ).rejects.toThrow();
  });
  it('detects cursor cycles after durable page resume', async () => {
    const h = harness([
      { members: page([member], 'a') },
      { members: page([member], 'b') },
      { members: page([member], 'a') },
    ]);
    const first = await h.connector.backfill(ctx, null);
    assertTransientPrivacy(first);
    const second = await h.connector.backfill(ctx, JSON.parse(JSON.stringify(first.nextCursor)));
    assertTransientPrivacy(second);
    await expect(h.connector.backfill(ctx, second.nextCursor)).rejects.toThrow('cycle');
  });
  it('hydrates nonanonymous reply parents only after signed intake and preserves subject attribution', async () => {
    const h = harness([
      { post: { id: 'parent', networkId: 'n', createdById: 'author', isAnonymous: false } },
    ]);
    const req = signed(hook('post.published', { ...parent, id: 'reply', repliedToId: 'parent' }));
    await h.connector.verifyWebhook?.(ctx, req);
    await h.connector.webhookIntake?.(ctx, req);
    expect(h.fetch).not.toHaveBeenCalled();
    const result = await h.connector.handleWebhook?.({ ...ctx, webhookVerified: true }, req);
    expect(result?.activities[0]?.payload.parentIdentityExternalId).toBe('us:n:author');
    expect(h.calls.at(-1)?.variables).toEqual({ id: 'parent' });
  });
  it('discovers every space page and rejects scoped live events missing a space', async () => {
    const h = harness([
      { spaces: page([{ id: 's1', name: 'First' }], 'a') },
      { spaces: page([{ id: 's2', name: 'Second' }]) },
    ]);
    expect(await h.connector.discover(ctx)).toMatchObject({
      spaces: [
        { id: 's1', name: 'First' },
        { id: 's2', name: 'Second' },
      ],
    });
    await expect(
      h.connector.handleWebhook?.(
        { ...ctx, config: { ...config, spaceIds: ['s1'] } },
        signed(hook('reaction.added', { postId: 'p', reaction: '+1' })),
      ),
    ).rejects.toThrow('space ID');
  });
});

it('ignores out-of-scope replies before optional parent API calls', async () => {
  const h = harness([]);
  const result = await h.connector.handleWebhook?.(
    { ...ctx, config: { ...config, spaceIds: ['allowed'] } },
    signed(
      hook('post.published', { ...parent, id: 'reply', spaceId: 'outside', repliedToId: 'parent' }),
    ),
  );
  expect(result?.activities).toEqual([]);
  expect(result?.providerEventId).toBe('e');
  expect(h.fetch).not.toHaveBeenCalled();
});
/**
 * Checking only the parent's network would expose an author's account id
 * from an excluded private space, even when the reply's space is allowed.
 */
it('will not attribute a parent that lives outside the configured spaces', async () => {
  const scoped = { ...ctx, config: { ...config, spaceIds: ['allowed'] } };
  const outside = harness([
    {
      post: {
        id: 'parent',
        networkId: 'n',
        spaceId: 'private',
        createdById: 'author',
        isAnonymous: false,
      },
    },
  ]);
  const reply = signed(
    hook('post.published', { ...parent, id: 'reply', spaceId: 'allowed', repliedToId: 'parent' }),
  );
  const dropped = await outside.connector.handleWebhook?.(scoped, reply);
  expect(dropped?.activities[0]?.payload).not.toHaveProperty('parentIdentityExternalId');

  const inside = harness([
    {
      post: {
        id: 'parent',
        networkId: 'n',
        spaceId: 'allowed',
        createdById: 'author',
        isAnonymous: false,
      },
    },
  ]);
  const kept = await inside.connector.handleWebhook?.(scoped, reply);
  expect(kept?.activities[0]?.payload.parentIdentityExternalId).toBe('us:n:author');
});

/**
 * `Retry-After` is delta-seconds *or* an HTTP-date (RFC 9110 §10.2.3).
 * Parsing dates as numbers would fall back to 60s and exhaust retries before
 * a longer rate-limit window ends.
 */
it('reads an HTTP-date Retry-After as well as delta-seconds', async () => {
  const connector = createBettermodeConnector({
    fetch: vi.fn(async (_url, init) =>
      String(init?.body).includes('OcmgrToken')
        ? Response.json({ data: { limitedToken: { accessToken: 'token' } } })
        : new Response('', {
            status: 429,
            headers: { 'retry-after': new Date(Date.now() + 1800_000).toUTCString() },
          }),
    ),
  });
  const error = await connector.backfill(ctx, null).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConnectorRateLimitError);
  expect((error as ConnectorRateLimitError).retryAfterSeconds).toBeGreaterThan(1700);
  expect((error as ConnectorRateLimitError).retryAfterSeconds).toBeLessThanOrEqual(1800);
});

/**
 * The cycle guard uses a window of recent cursors to detect cycles without
 * storing a cursor string for every page in the stream.
 */
it('keeps the cycle guard to a rolling window of page cursors', async () => {
  const h = harness([{ members: page([member], 'next') }]);
  const seen = Array.from({ length: 250 }, (_, i) => `cursor-${i}`);
  const result = await h.connector.backfill(ctx, {
    version: 1,
    scope: JSON.stringify(['n', 'us', config.pageSize, []]),
    tasks: [{ stream: 'members', after: null, ancestors: [], seenCursors: seen }],
  });
  assertTransientPrivacy(result);
  const written = result.nextCursor?.tasks[0]?.seenCursors ?? [];
  expect(written).toHaveLength(200);
  expect(written.at(-1)).toBe('next');
  // The window keeps the *recent* end, which is what a cycle repeats.
  expect(written[0]).toBe('cursor-51');
});

/**
 * Pages can add more tasks than they remove. Without shedding work, a large
 * network could exceed the cursor schema's bound and fail parsing on every
 * retry of the same page.
 */
it('sheds reaction lookups rather than writing a cursor it cannot parse', async () => {
  // One post with a reply and two reaction kinds: three children, plus the
  // next posts page, onto a queue already at the bound.
  const busy = {
    ...parent,
    id: 'busy',
    repliesCount: 1,
    reactions: [
      { reaction: '+1', count: 2 },
      { reaction: 'heart', count: 1 },
    ],
  };
  const h = harness([{ posts: page([busy], 'next') }]);
  const filler = Array.from({ length: 9_999 }, (_, i) => ({
    stream: 'reactions' as const,
    after: null,
    postId: `p${i}`,
    reaction: '+1',
    ancestors: [],
    seenCursors: [],
  }));
  const result = await h.connector.backfill(ctx, {
    version: 1,
    scope: JSON.stringify(['n', 'us', config.pageSize, []]),
    tasks: [{ stream: 'posts', after: null, ancestors: [], seenCursors: [] }, ...filler],
  });
  assertTransientPrivacy(result);
  expect(result.nextCursor?.tasks.length).toBeLessThanOrEqual(10_000);
  expect(result.stats.skippedReactionTasks).toBeGreaterThan(0);
  expect(result.warnings?.join(' ')).toContain('reaction lookup');
  // Shedding identity-only lookups must preserve work that carries activity.
  expect(result.activities.map((a) => a.type)).toContain('bettermode.post.published');
  expect(result.nextCursor?.tasks.some((t) => t.stream === 'replies')).toBe(true);
  expect(result.nextCursor?.tasks.some((t) => t.stream === 'posts')).toBe(true);
});

it('preserves a published reply when its optional parent is explicitly absent', async () => {
  const h = harness([{ post: null }]);
  const result = await h.connector.handleWebhook?.(
    ctx,
    signed(hook('post.published', { ...parent, id: 'reply', repliedToId: 'removed' })),
  );
  expect(result?.activities[0]).toMatchObject({
    identityExternalId: 'us:n:m',
    payload: { parentPostId: 'removed' },
  });
  expect(result?.activities[0]?.payload).not.toHaveProperty('parentIdentityExternalId');
});
it('does not swallow parent API rate limits or unknown GraphQL errors', async () => {
  for (const result of [
    new Response('', { status: 429, headers: { 'retry-after': '60' } }),
    Response.json({ data: { post: null }, errors: [{ message: 'permission denied' }] }),
  ]) {
    const connector = createBettermodeConnector({
      fetch: vi.fn(async (_url, init) =>
        String(init?.body).includes('OcmgrToken')
          ? Response.json({ data: { limitedToken: { accessToken: 'token' } } })
          : result,
      ),
    });
    await expect(
      connector.handleWebhook?.(
        ctx,
        signed(hook('post.published', { ...parent, id: 'reply', repliedToId: 'removed' })),
      ),
    ).rejects.toThrow();
  }
});
it('bounds space discovery and lets callers resume the reported continuation', async () => {
  const h = harness(
    Array.from({ length: 10 }, (_, i) => ({
      spaces: page([{ id: `s${i}`, name: `Space ${i}` }], `cursor${i}`),
    })),
  );
  const result = (await h.connector.discover(ctx)) as {
    spaces: unknown[];
    hasMore: boolean;
    nextCursor: string;
  };
  expect(result.spaces).toHaveLength(10);
  expect(result.hasMore).toBe(true);
  expect(result.nextCursor).toBe('cursor9');
  expect(h.calls).toHaveLength(11);
  const resumed = harness([{ spaces: page([{ id: 'last', name: 'Last' }]) }]);
  const last = await resumed.connector.discover({
    ...ctx,
    config: { ...config, discoveryAfter: result.nextCursor },
  });
  expect(resumed.calls[1]?.variables.after).toBe('cursor9');
  expect(last).toMatchObject({ hasMore: false, nextCursor: null });
});

it('canonicalizes publication timestamps so equivalent API/webhook dates deduplicate', async () => {
  const h = harness([{ members: page([]) }, { posts: page([parent]) }]);
  const first = await h.connector.backfill(ctx, null);
  assertTransientPrivacy(first);
  const historical = await h.connector.backfill(ctx, first.nextCursor);
  assertTransientPrivacy(historical);
  const live = await h.connector.handleWebhook?.(
    ctx,
    signed(hook('post.published', { ...parent, publishedAt: '2026-09-13T12:00:00+00:00' })),
  );
  expect(live?.activities[0]?.externalId).toBe(historical.activities[0]?.externalId);
  expect(live?.activities[0]?.occurredAt).toBe(now);
});
it('never invents a member update date, in a delivery or in a page', async () => {
  for (const value of [undefined, '2026-09-13T12:00:00', '2026-02-30T12:00:00Z']) {
    // One delivery is one named record: refusing it loses nothing, because the
    // provider can redeliver and no other record is waiting behind it.
    const h = harness([{ members: page([{ ...member, updatedAt: value }]) }]);
    await expect(
      h.connector.handleWebhook?.(
        { ...ctx, webhookVerified: true },
        signed(hook('member.updated', { ...member, updatedAt: value })),
      ),
    ).rejects.toThrow();
    // The cursor only advances on a page that returns. Throwing for one
    // unreadable member would block every later page, so the row is dropped
    // without inventing a date.
    const backfilled = await h.connector.backfill(ctx, null);
    assertTransientPrivacy(backfilled);
    expect(backfilled.fragments).toEqual([]);
    expect(backfilled.activities).toEqual([]);
    expect(backfilled.stats.skipped).toBe(1);
    expect((backfilled.warnings ?? []).join(' ')).toContain('skipped');
  }
});

/**
 * One unusable record must cost that record, not the page it arrived on and
 * every page behind it.
 */
describe('Bettermode stranded records are skipped and counted, never fatal', () => {
  it('ingests an anonymous post whose author ID the source redacted', async () => {
    // Bettermode redacts anonymous authors; the schema must accept a missing
    // author ID so the post can be processed without attribution.
    const anonymous = {
      ...parent,
      id: 'p2',
      isAnonymous: true,
      createdById: null,
      createdBy: { member: null },
    };
    const h = harness([{ members: page([]) }, { posts: page([parent, anonymous]) }]);
    const first = await h.connector.backfill(ctx, null);
    assertTransientPrivacy(first);
    const posts = await h.connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(posts);
    expect(posts.stats.records).toBe(2);
    expect(posts.stats.skipped).toBeUndefined();
    expect(posts.activities.map((a) => a.type)).toEqual(['bettermode.post.published']);
  });

  it('ingests the rest of a members page when one member row is unreadable', async () => {
    const h = harness([
      { members: page([member, { ...member, id: 'm2', createdAt: 'whenever' }]) },
    ]);
    const result = await h.connector.backfill(ctx, null);
    assertTransientPrivacy(result);
    expect(result.stats.skipped).toBe(1);
    expect((result.warnings ?? []).join(' ')).toContain('skipped');
    expect(result.activities.map((a) => a.identityExternalId)).toEqual(['us:n:m']);
  });

  it('resumes from the cursor after a bad row with no gap and no duplicate', async () => {
    const bad = { ...member, id: 'm2', createdAt: 'whenever' };
    const third = { ...member, id: 'm3' };
    const h = harness([
      { members: page([member, bad], 'cursor1') },
      { members: page([third]) },
      { posts: page([]) },
    ]);
    const first = await h.connector.backfill(ctx, null);
    assertTransientPrivacy(first);
    const second = await h.connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(second);
    expect(h.calls.at(-1)?.variables.after).toBe('cursor1');
    const ingested = [...first.activities, ...second.activities].map((a) => a.identityExternalId);
    expect(new Set(ingested).size).toBe(ingested.length);
    expect(ingested).toHaveLength(2);
  });

  it('skips a reaction participant the source has deleted', async () => {
    const h = harness([
      { members: page([]) },
      { posts: page([{ ...parent, reactions: [{ reaction: 'like', count: 1 }] }]) },
      { postReactionParticipants: page([{ participant: { id: 'gone' } }]) },
    ]);
    let step = await h.connector.backfill(ctx, null);
    assertTransientPrivacy(step);
    for (let i = 0; i < 3 && step.nextCursor; i++)
      step = await h.connector.backfill(ctx, step.nextCursor);
    expect(step.stats.skipped).toBe(1);
  });

  it('still refuses a record from another network', async () => {
    // A misconfigured connection, not a stranded record: it must stop the run.
    const h = harness([{ members: page([{ ...member, networkId: 'other' }]) }]);
    await expect(h.connector.backfill(ctx, null)).rejects.toThrow('does not match connection');
  });
});

it('extracts HTML content mapping words before tone length checks', () => {
  const parsed = post(ctx, {
    ...parent,
    mappingFields: [{ key: 'content', value: '<p>ok &amp; fine</p>' }],
  });
  if (!parsed) throw new Error('Expected mapped post');
  expect(parsed.activities[0]?.body).toBe('ok & fine');
  expect(parsed.activities[0]?.payload).not.toHaveProperty('content');
});

it.each(['replies', 'reactions'] as const)(
  'checks a moved parent before reading %s in a selected space',
  async (stream) => {
    const scoped = { ...ctx, config: { ...config, spaceIds: ['s'] } };
    const h = harness([
      { members: page([]) },
      {
        posts: page([
          {
            ...parent,
            repliesCount: stream === 'replies' ? 1 : 0,
            reactions: stream === 'reactions' ? [{ reaction: '+1', count: 1 }] : [],
          },
        ]),
      },
      { post: { ...parent, spaceId: 'other' } },
    ]);
    const members = await h.connector.backfill(scoped, null);
    const posts = await h.connector.backfill(scoped, members.nextCursor);
    const moved = await h.connector.backfill(scoped, posts.nextCursor);
    expect(moved.activities).toEqual([]);
    expect(moved.fragments).toEqual([]);
    expect(moved.nextCursor).toBeNull();
    expect(h.calls.at(-1)?.query).toContain('OcmgrPostSpace');
  },
);

it('keeps an embedded parent author inside the selected spaces', () => {
  const scoped = { ...ctx, config: { ...config, spaceIds: ['s'] } };
  for (const spaceId of ['s', 'other', undefined]) {
    const mapped = post(scoped, {
      ...parent,
      id: 'reply',
      repliedToId: 'parent',
      repliedTo: { id: 'parent', createdById: 'm', isAnonymous: false, spaceId },
    });
    expect(mapped?.activities[0]?.payload.parentIdentityExternalId).toBe(
      spaceId === 's' ? 'us:n:m' : undefined,
    );
  }
  expect(post(scoped, { ...parent, spaceId: 'other' })).toBeNull();
});
