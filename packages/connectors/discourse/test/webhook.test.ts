/**
 * The webhook path: signature verification, and that a delivery produces
 * exactly the ids the backfill would have produced for the same thing — which
 * is what makes a replay append nothing, given that Discourse signs no
 * timestamp and there is no freshness window to enforce.
 */
import type { ConnectorContext, WebhookRequest } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  createDiscourseConnector,
  DiscourseConfig,
  DiscourseCursor,
  DiscourseWebhookError,
  parseEvent,
  signBody,
} from '../src/index.js';
import { BASE_URL, fakeDiscourse } from './fake-discourse.js';

const NOW = '2026-09-08T12:00:00.000Z';
const SECRET = 'shhh-a-webhook-secret';
const RECEIVER_SECRET = 'discourse-receiver-secret-for-this-connection';

function ctxFor(
  config: Partial<DiscourseConfig> = {},
  credentials: Record<string, string> = {
    apiKey: 'k-test',
    apiUsername: 'system',
    webhookSecret: SECRET,
    webhookUrlSecret: RECEIVER_SECRET,
  },
): ConnectorContext<DiscourseConfig> {
  return {
    connectionId: 'conn-discourse',
    ingestRunId: 'run-hook',
    config: DiscourseConfig.parse({ baseUrl: BASE_URL, pacing: 0, ...config }),
    credentials,
    now: () => NOW,
  };
}

function connector() {
  const fake = fakeDiscourse();
  return createDiscourseConnector({ fetch: fake.fetch, sleep: async () => {} });
}

function delivery(
  event: string,
  body: unknown,
  options: {
    secret?: string;
    signature?: string;
    eventId?: string;
    /** `null` omits the header, as a proxy that strips unknown ones would. */
    instance?: string | null;
    receiverSecret?: string;
  } = {},
): WebhookRequest {
  const rawBody = JSON.stringify(body);
  const instance = options.instance === undefined ? BASE_URL : options.instance;
  return {
    method: 'POST',
    url: `https://ocmgr.example/webhooks/discourse/conn-discourse/${options.receiverSecret ?? RECEIVER_SECRET}`,
    headers: {
      'Content-Type': 'application/json',
      ...(instance === null ? {} : { 'X-Discourse-Instance': instance }),
      'X-Discourse-Event-Id': options.eventId ?? '4711',
      'X-Discourse-Event-Type': event.split('_')[0] ?? event,
      'X-Discourse-Event': event,
      'X-Discourse-Event-Signature':
        options.signature ?? signBody(options.secret ?? SECRET, rawBody),
    },
    rawBody,
  };
}

describe('signature', () => {
  it('accepts a correctly signed delivery and returns the provider event id', async () => {
    const result = await connector().handleWebhook?.(
      ctxFor(),
      delivery('post_created', {
        post: {
          id: 9010,
          user_id: 13,
          created_at: '2025-07-02T10:30:00.000Z',
          post_number: 2,
          post_type: 1,
          topic_id: 120,
          topic_slug: 'how-do-i-reset-my-password',
          raw: 'hello',
        },
      }),
    );
    expect(result?.providerEventId).toBe('4711');
    expect(result?.activities).toHaveLength(1);
  });

  it('refuses a delivery signed with another secret', async () => {
    await expect(
      connector().handleWebhook?.(
        ctxFor(),
        delivery('post_created', { post: { id: 1 } }, { secret: 'wrong' }),
      ),
    ).rejects.toThrow(DiscourseWebhookError);
  });

  it('refuses a shared body signature at another connection receiver', async () => {
    await expect(
      connector().handleWebhook?.(
        ctxFor(),
        delivery(
          'post_created',
          { post: { id: 1 } },
          { instance: null, receiverSecret: 'another-connection-receiver-secret-value' },
        ),
      ),
    ).rejects.toThrow(/receiver secret does not match/);
  });

  it('refuses a short receiver secret even when the URL matches it', async () => {
    await expect(
      connector().handleWebhook?.(
        ctxFor({}, { webhookSecret: SECRET, webhookUrlSecret: 'short' }),
        delivery('post_created', { post: { id: 1 } }, { receiverSecret: 'short' }),
      ),
    ).rejects.toThrow(/receiver secret does not match/);
  });

  it('refuses a body that was altered after signing', async () => {
    const req = delivery('post_created', { post: { id: 1 } });
    const tampered = { ...req, rawBody: `${req.rawBody} ` };
    await expect(connector().handleWebhook?.(ctxFor(), tampered)).rejects.toThrow(/does not match/);
  });

  it('refuses a delivery with no signature at all', async () => {
    const req = delivery('post_created', { post: { id: 1 } });
    const { 'X-Discourse-Event-Signature': _dropped, ...headers } = req.headers;
    await expect(connector().handleWebhook?.(ctxFor(), { ...req, headers })).rejects.toThrow(
      /webhook was created without a secret/,
    );
  });

  it('refuses everything when the connection has no secret stored', async () => {
    await expect(
      connector().handleWebhook?.(
        ctxFor({}, { apiKey: 'k', apiUsername: 'system', webhookUrlSecret: RECEIVER_SECRET }),
        delivery('post_created', { post: { id: 1 } }),
      ),
    ).rejects.toThrow(/DISCOURSE_WEBHOOK_SECRET/);
  });

  it('is not fooled by a signature of the wrong length', async () => {
    await expect(
      connector().handleWebhook?.(
        ctxFor(),
        delivery('post_created', { post: { id: 1 } }, { signature: 'sha256=00' }),
      ),
    ).rejects.toThrow(/does not match/);
  });

  it('signs the raw body with no version or timestamp prefix', () => {
    // Discourse's own line is `"sha256=#{OpenSSL::HMAC.hexdigest("sha256",
    // secret, body)}"` — the whole body and nothing else, unlike Slack's
    // `v0:{ts}:{body}`.
    expect(signBody('k', 'abc')).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(signBody('k', 'abc')).not.toBe(signBody('k', 'abcd'));
  });
});

/**
 * A correct signature says the sender holds this connection's secret. It does
 * not say the sender is this connection's *forum*, and a Discourse identity's
 * external id is a numeric user id that every forum mints from 1 — so a
 * delivery from the wrong forum writes its user 12 onto this forum's user 12,
 * merging two strangers, append-only, with nothing to take it back.
 *
 * The accident that produces two senders holding one key is ordinary: an
 * operator pastes a generated secret into a staging forum as well as the live
 * one, or copies a connection's config.
 */
describe('instance pinning', () => {
  const post = {
    post: { created_at: NOW, id: 9010, user_id: 12, post_number: 2, topic_id: 101, raw: 'hi' },
  };

  it('accepts a delivery from the forum the connection names', async () => {
    const result = await connector().handleWebhook?.(
      ctxFor(),
      delivery('post_created', post, { instance: BASE_URL }),
    );
    expect(result?.activities).toHaveLength(1);
  });

  it('refuses a correctly signed delivery from another forum', async () => {
    await expect(
      connector().handleWebhook?.(
        ctxFor(),
        delivery('post_created', post, { instance: 'https://other-forum.example.com' }),
      ),
    ).rejects.toThrow(DiscourseWebhookError);
    await expect(
      connector().handleWebhook?.(
        ctxFor(),
        delivery('post_created', post, { instance: 'https://other-forum.example.com' }),
      ),
    ).rejects.toThrow(/X-Discourse-Instance/);
  });

  it('ignores a trailing slash and case, which are not a different forum', async () => {
    const result = await connector().handleWebhook?.(
      ctxFor(),
      delivery('post_created', post, { instance: `${BASE_URL.toUpperCase()}/` }),
    );
    expect(result?.activities).toHaveLength(1);
  });

  /**
   * Discourse writes the header from `force_https`, not from the request, so a
   * forum served over TLS without it says `http://`; and the engine accepts a
   * `www.` respelling of `baseUrl` as the same forum. Neither is
   * another forum's ids.
   */
  it('reads the scheme, a www. and a default port as the same forum', async () => {
    for (const instance of [
      'http://forum.example.com',
      'https://www.forum.example.com',
      'https://forum.example.com:443/',
    ]) {
      const result = await connector().handleWebhook?.(
        ctxFor(),
        delivery('post_created', post, { instance }),
      );
      expect(result?.activities).toHaveLength(1);
    }
    await expect(
      connector().handleWebhook?.(
        ctxFor(),
        delivery('post_created', post, { instance: 'https://forum.example.com/other' }),
      ),
    ).rejects.toThrow(/X-Discourse-Instance/);
  });

  /**
   * Absence is allowed on purpose. The header is not part of the signed
   * material, so a proxy that strips unknown headers would otherwise turn every
   * delivery into a failure — and Discourse deactivates a webhook after four
   * consecutive failures. Present-and-wrong is the case worth refusing.
   */
  it('allows a delivery that carries no instance header at all', async () => {
    const result = await connector().handleWebhook?.(
      ctxFor(),
      delivery('post_created', post, { instance: null }),
    );
    expect(result?.activities).toHaveLength(1);
  });

  it('checks the signature before the instance, so an unsigned forgery cannot probe it', async () => {
    await expect(
      connector().handleWebhook?.(
        ctxFor(),
        delivery('post_created', post, { secret: 'wrong', instance: 'https://other.example.com' }),
      ),
    ).rejects.toThrow(/Signature does not match/);
  });
});

describe('events', () => {
  const handle = (event: string, body: unknown, config: Partial<DiscourseConfig> = {}) =>
    connector().handleWebhook?.(ctxFor(config), delivery(event, body));

  it('answers the Ping button without doing anything', async () => {
    const result = await handle('ping', { ping: 'OK' });
    expect(result).toMatchObject({ fragments: [], activities: [] });
  });

  it('acks an event it does not handle rather than looking like a failure', async () => {
    // Discourse deactivates a webhook after four consecutive 404s or 410s, so
    // an unrecognised event must never raise.
    const result = await handle('group_created', { group: { id: 3 } });
    expect(result).toMatchObject({ fragments: [], activities: [] });
  });

  it('reads a user_created payload, including the fields only an admin sees', async () => {
    const result = await handle('user_created', {
      user: {
        id: 12,
        username: 'ada',
        name: 'Ada Lovelace',
        active: true,
        staged: false,
        created_at: '2024-02-03T10:15:00.000Z',
        email: 'ada@example.com',
        website: 'https://github.com/adalovelace',
        location: 'London',
        bio_raw: 'Numbers person.',
        external_id: 'EMP-4471',
        external_ids: { github: '9876543' },
      },
    });
    const fragments = result?.fragments ?? [];
    const value = (field: string) => fragments.filter((f) => f.field === field).map((f) => f.value);
    // The webhook serialiser runs as the system user, who is an admin, so the
    // address is in the payload — and it gets the same verdict the backfill
    // would give it.
    expect(fragments.find((f) => f.field === 'email')?.verified).toBe(true);
    expect(value('xref')).toContain('github:adalovelace');
    expect(value('xref')).toContain('github-id:9876543');
    // `WebHookUserSerializer` flattens the Discourse Connect id to `external_id`.
    expect(value('xref')).toContain('sso-v2:discourse_connect@forum.example.com:EMP-4471');
    expect(fragments.every((f) => f.externalId === '12')).toBe(true);
  });

  it('refuses to make an identity out of a bot', async () => {
    const result = await handle('user_created', { user: { id: -1, username: 'discobot' } });
    expect(result?.fragments).toEqual([]);
  });

  it('applies the backfill’s staged and suspended filters to a user event', async () => {
    // Discourse fires `user_created` for a staged user — an address its mail-in
    // saw — exactly as for a sign-up.
    const staged = {
      id: 77,
      username: 'mail-in-77',
      email: 'someone@elsewhere.test',
      staged: true,
    };
    expect(await handle('user_created', { user: staged })).toMatchObject({ fragments: [] });
    const kept = await handle('user_created', { user: staged }, { includeStaged: true });
    expect(kept?.fragments.some((f) => f.field === 'handle')).toBe(true);

    const suspended = {
      id: 78,
      username: 'spammer',
      suspended_at: '2026-09-01T00:00:00.000Z',
    };
    expect((await handle('user_updated', { user: suspended }))?.fragments.length).toBeGreaterThan(
      0,
    );
    expect(
      await handle('user_updated', { user: suspended }, { includeSuspended: false }),
    ).toMatchObject({ fragments: [] });
  });

  it('skips the listing for ignored deliveries and complete category data', async () => {
    const fake = fakeDiscourse();
    const source = createDiscourseConnector({ fetch: fake.fetch, sleep: async () => {} });
    const ctx = ctxFor();
    const post = { id: 9006, user_id: 12, topic_id: 101, category_id: 4 };
    const ignored = await source.handleWebhook?.(ctx, delivery('post_created', { post }));
    expect(ignored?.activities).toEqual([]); // missing post timestamp
    const like = {
      post: { ...post, category_slug: 'news', category_name: 'Latest News' },
      user: { id: 13 },
    };
    const result = await source.handleWebhook?.(ctx, delivery('post_liked', { like }));
    expect(result?.activities[0]?.payload).toMatchObject({
      category_id: 4,
      category: 'news',
      category_name: 'Latest News',
    });
    expect(fake.calls).not.toContain('/categories.json');
  });

  it('shares the category listing across posts and both like deliveries', async () => {
    const fake = fakeDiscourse();
    const source = createDiscourseConnector({ fetch: fake.fetch, sleep: async () => {} });
    const ctx = ctxFor();
    const post = {
      id: 9006,
      user_id: 12,
      topic_id: 101,
      post_number: 2,
      category_id: 4,
      created_at: '2024-02-04T12:00:00Z',
    };
    for (const event of ['post_created', 'post_liked', 'like_created']) {
      const body = event === 'post_created' ? { post } : { like: { post, user: { id: 13 } } };
      const result = await source.handleWebhook?.(ctx, delivery(event, body));
      expect(result?.activities[0]?.payload).toMatchObject({
        category_id: 4,
        category: 'announcements',
        category_name: 'Announcements',
      });
    }
    expect(fake.calls.filter((path) => path === '/categories.json')).toHaveLength(1);
  });

  it('asks a failing forum for its categories at most once a minute', async () => {
    let clock = Date.parse('2024-02-04T12:00:00Z');
    let calls = 0;
    const source = createDiscourseConnector({
      fetch: async () => {
        calls += 1;
        return new Response(null, { status: 503 });
      },
      sleep: async () => {},
      now: () => clock,
      maxRetries: 0,
    });
    const ctx = ctxFor();
    const like = {
      post: { id: 9006, user_id: 12, topic_id: 101, category_id: 4, category_slug: 'news' },
      user: { id: 13 },
    };
    const deliver = () => source.handleWebhook?.(ctx, delivery('post_liked', { like }));
    for (let i = 0; i < 3; i += 1) {
      const result = await deliver();
      expect(result?.activities[0]?.payload).toMatchObject({ category_id: 4, category: 'news' });
    }
    expect(calls).toBe(1);
    clock += 60_000;
    await deliver();
    expect(calls).toBe(2);
  });

  it('reloads category labels after the impersonated forum user changes', async () => {
    const fake = fakeDiscourse();
    const source = createDiscourseConnector({ fetch: fake.fetch, sleep: async () => {} });
    const request = delivery('topic_created', {
      topic: {
        id: 101,
        title: 'A topic',
        created_at: '2024-02-04T09:00:00Z',
        category_id: 4,
        created_by: { id: 12 },
      },
    });
    const ctx = ctxFor();
    await source.handleWebhook?.(ctx, request);
    await source.handleWebhook?.(ctx, request);
    await source.handleWebhook?.(
      { ...ctx, credentials: { ...ctx.credentials, apiUsername: 'reader' } },
      request,
    );
    expect(fake.calls.filter((path) => path === '/categories.json')).toHaveLength(2);
  });

  it('mints the same ids as the backfill, so a replay appends nothing', async () => {
    const topic = await handle('topic_created', {
      topic: {
        id: 101,
        title: 'Welcome to the forum',
        slug: 'welcome-to-the-forum',
        created_at: '2024-02-04T09:00:00.000Z',
        category_id: 4,
        created_by: { id: 12, username: 'ada' },
      },
    });
    expect(topic?.activities[0]).toMatchObject({
      externalId: 'topic:101',
      type: 'topic_created',
      identityExternalId: '12',
      occurredAt: '2024-02-04T09:00:00.000Z',
      ref: `${BASE_URL}/t/welcome-to-the-forum/101`,
    });

    // A first post is its topic, exactly as in the post walk.
    const first = await handle('post_created', {
      post: {
        id: 9005,
        user_id: 12,
        created_at: '2024-02-04T09:00:00.000Z',
        post_number: 1,
        post_type: 1,
        topic_id: 101,
        topic_slug: 'welcome-to-the-forum',
        raw: 'Hello everyone.',
      },
    });
    expect(first?.activities[0]).toMatchObject({
      externalId: 'topic:101',
      type: 'topic_created',
    });

    // The topic payload carries only `category_id`; the stored category is the
    // slug the walk stores and a routing rule or segment may name.
    expect(topic?.activities[0]?.payload).toMatchObject({
      category_id: 4,
      category: 'announcements',
      category_name: 'Announcements',
    });

    const reply = await handle('post_created', {
      post: {
        id: 9006,
        user_id: 13,
        created_at: '2024-02-04T12:00:00.000Z',
        post_number: 2,
        post_type: 1,
        topic_id: 101,
        topic_slug: 'welcome-to-the-forum',
        raw: 'Glad to be here.',
      },
    });
    expect(reply?.activities[0]).toMatchObject({
      externalId: 'post:9006',
      type: 'post_created',
      identityExternalId: '13',
    });
  });

  describe('a badge', () => {
    const badge = (user_badge: Record<string, unknown>) =>
      delivery('user_badge_granted', {
        user_badge: {
          id: 31,
          badge_id: 5,
          user_id: 12,
          granted_by_id: -1,
          granted_at: '2024-03-01T10:00:00.000Z',
          created_at: '2024-03-01T10:05:00.000Z',
          post_id: 9005,
          topic_id: 101,
          ...user_badge,
        },
      });

    it('is the activity the backfill reads, named from the forum’s list', async () => {
      const fake = fakeDiscourse();
      const source = createDiscourseConnector({ fetch: fake.fetch, sleep: async () => {} });
      const result = await source.handleWebhook?.(ctxFor(), badge({}));
      const walked = await source.backfill(
        ctxFor(),
        DiscourseCursor.parse({ stream: 'badges', page: 0, badge: 5, categories: [] }),
      );
      expect(result?.activities).toEqual([
        walked.activities.find((row) => row.externalId === 'badge:31'),
      ]);
      await source.handleWebhook?.(ctxFor(), badge({ id: 40, user_id: 13 }));
      // The resumed walk shares the list with both deliveries.
      expect(fake.calls.filter((path) => path === '/badges.json')).toHaveLength(1);
    });

    it('is left out when the forum hides it, a bot holds it or badges are off', async () => {
      const source = connector();
      for (const [ctx, request] of [
        [ctxFor(), badge({ badge_id: 9 })],
        [ctxFor(), badge({ user_id: -1 })],
        [ctxFor({ badges: false }), badge({})],
      ] as const)
        expect((await source.handleWebhook?.(ctx, request))?.activities).toEqual([]);
    });

    it.each([403, 404])('drops a grant when the list returns %i', async (status) => {
      const source = createDiscourseConnector({
        fetch: async () => new Response(null, { status }),
      });
      expect((await source.handleWebhook?.(ctxFor(), badge({})))?.activities).toEqual([]);
    });

    it('checks a missing badge again for a newer receipt, even within a minute', async () => {
      let reads = 0;
      let now = Date.parse(NOW) + 10;
      const source = createDiscourseConnector({
        now: () => now,
        fetch: async () => Response.json({ badges: ++reads === 1 ? [] : [{ id: 5, name: 'New' }] }),
      });
      const grant = (ms: number) =>
        source.handleWebhook?.(
          { ...ctxFor(), now: () => new Date(Date.parse(NOW) + ms).toISOString() },
          badge({}),
        );
      expect((await grant(0))?.activities).toEqual([]);
      expect((await grant(10))?.activities).toEqual([]);
      now += 1;
      expect((await grant(11))?.activities).toMatchObject([{ payload: { title: 'New' } }]);
      expect(reads).toBe(2);
    });

    it.each(['network', '503'])(
      'retries a failed list read (%s) even with an expired name',
      async (failure) => {
        let now = Date.parse(NOW);
        const source = createDiscourseConnector({
          now: () => now,
          maxRetries: 0,
          fetch: async () => {
            if (now === Date.parse(NOW)) return Response.json({ badges: [{ id: 5, name: 'Old' }] });
            if (failure === 'network') throw new Error('offline');
            return new Response(null, { status: 503 });
          },
        });
        await source.handleWebhook?.(ctxFor(), badge({}));
        now += 15 * 60_000;
        await expect(source.handleWebhook?.(ctxFor(), badge({}))).rejects.toMatchObject({
          retryAfterSeconds: expect.any(Number),
        });
        now += 24 * 60 * 60_000;
        await expect(source.handleWebhook?.(ctxFor(), badge({}))).rejects.not.toHaveProperty(
          'retryAfterSeconds',
        );
      },
    );
  });

  it('records neither a staff whisper nor a like on it', async () => {
    const post = {
      id: 31,
      user_id: 12,
      post_type: 4,
      topic_archetype: 'regular',
      raw: 'staff discussion',
    };
    for (const result of [
      await handle('post_created', { post }),
      await handle('post_liked', { like: { post, user: { id: 13 } } }),
    ])
      expect(result).toMatchObject({ fragments: [], activities: [] });
  });

  /**
   * Discourse sends topic, post and like events for personal messages too,
   * flagged only by the archetype. The backfill reads public posts alone, so a
   * PM must leave no activity, no title and no transient text here either.
   */
  it('records nothing about a personal message', async () => {
    const topic = await handle('topic_created', {
      topic: {
        id: 201,
        title: 'About your account',
        archetype: 'private_message',
        created_at: '2024-02-04T09:00:00.000Z',
        created_by: { id: 12, username: 'ada' },
      },
    });
    const post = await handle('post_created', {
      post: {
        id: 9101,
        user_id: 12,
        created_at: '2024-02-04T09:00:00.000Z',
        post_number: 2,
        post_type: 1,
        topic_id: 201,
        topic_title: 'About your account',
        topic_archetype: 'private_message',
        raw: 'My other account is https://github.com/someone-else',
      },
    });
    const like = await handle('post_liked', {
      like: {
        post: { id: 9101, user_id: 12, topic_id: 201, topic_archetype: 'private_message' },
        user: { id: 13, username: 'grace' },
      },
    });
    for (const result of [topic, post, like])
      expect(result).toMatchObject({ fragments: [], activities: [] });
    // A regular topic's post is still read.
    const regular = await handle('post_created', {
      post: {
        id: 9102,
        user_id: 12,
        created_at: '2024-02-04T09:00:00.000Z',
        post_number: 2,
        post_type: 1,
        topic_id: 101,
        topic_archetype: 'regular',
      },
    });
    expect(regular?.activities).toHaveLength(1);
  });

  it.each(['post_liked', 'like_created'])(
    '%s attributes a like to whoever gave it, not to whoever received it',
    async (event) => {
      const result = await handle(event, {
        like: {
          post: {
            id: 9005,
            user_id: 12,
            topic_id: 101,
            topic_slug: 'welcome-to-the-forum',
            category_id: 106,
            category_slug: 'help-5301',
          },
          user: { id: 13, username: 'grace' },
        },
      });
      expect(result?.activities[0]).toMatchObject({
        externalId: 'like:9005:13',
        type: 'like',
        identityExternalId: '13',
        ref: `${BASE_URL}/t/welcome-to-the-forum/101/1`,
      });
      expect(result?.activities[0]?.payload).toMatchObject({
        liked_user_id: 12,
        category_id: 106,
        category: 'help-5301',
      });
    },
  );

  /**
   * The delivery clock is not the event clock. Discourse retries a failed
   * webhook four times with a growing backoff, so a queue draining after an
   * outage arrives long after the likes happened — and `occurredAt` is what
   * the `activity` signal's shared-week Jaccard and `identityStart` read.
   */
  it.each(['post_liked', 'like_created'])(
    '%s dates a like by when it was given, not by when the delivery arrived',
    async (event) => {
      const result = await handle(event, {
        like: {
          created_at: '2025-03-09T08:15:00.000Z',
          post: { id: 9005, user_id: 12, topic_id: 101 },
          user: { id: 13 },
        },
      });
      expect(result?.activities[0]?.occurredAt).toBe('2025-03-09T08:15:00.000Z');
    },
  );

  it.each(['post_liked', 'like_created'])(
    '%s falls back to the ingest clock when the like payload carries no date',
    async (event) => {
      const result = await handle(event, {
        like: { post: { id: 9005, user_id: 12, topic_id: 101 }, user: { id: 13 } },
      });
      expect(result?.activities[0]?.occurredAt).toBe(NOW);
    },
  );

  it.each(['post_liked', 'like_created'])(
    '%s treats null as absent and skips a supplied unusable date',
    async (event) => {
      const like = { post: { id: 9005, user_id: 12, topic_id: 101 }, user: { id: 13 } };
      const result = await handle(event, { like: { ...like, created_at: null } });
      expect(result?.activities[0]?.occurredAt).toBe(NOW);
      for (const created_at of ['2026-02-30T09:10:11Z', '', '  ', 42, false, {}]) {
        const invalid = await handle(event, { like: { ...like, created_at } });
        expect(invalid?.activities).toEqual([]);
      }
    },
  );

  it('never stores post text, and reads its links as mentions', async () => {
    const body = {
      post: {
        id: 9010,
        user_id: 13,
        created_at: '2025-07-02T10:30:00.000Z',
        post_number: 2,
        post_type: 1,
        topic_id: 120,
        topic_slug: 'how-do-i-reset-my-password',
        raw: 'Ada wrote it up at https://github.com/adalovelace/notes',
      },
    };
    const off = await handle('post_created', body);
    expect(off?.activities[0]?.payload.text).toBeUndefined();
    expect(off?.fragments.map((f) => [f.field, f.value])).toEqual([
      ['xref_mention', 'site:github.com/adalovelace/notes'],
    ]);

    const on = await handle('post_created', body, { storeText: true });
    expect(on?.activities[0]?.payload.text).toBeUndefined();
    expect(on?.activities[0]?.body).toContain('Ada wrote it up');
  });

  /**
   * `user_updated` is how an address change reaches us between backfills, and
   * it must be judged rather than inherited: the new address gets the same
   * `active`/`staged` test the backfill applies, and the old observation stays
   * where it is because observations are append-only.
   */
  it('re-judges the address on a user_updated, rather than trusting the old verdict', async () => {
    const changed = await handle('user_updated', {
      user: { id: 12, username: 'ada', active: true, staged: false, email: 'ada@newplace.example' },
    });
    expect(changed?.fragments.find((f) => f.field === 'email')).toMatchObject({
      value: 'ada@newplace.example',
      verified: true,
    });

    // The same event for an account the forum has not activated: unverified,
    // however verified the address it replaces was.
    const unproven = await handle('user_updated', {
      user: {
        id: 12,
        username: 'ada',
        active: false,
        staged: false,
        email: 'ada@newplace.example',
      },
    });
    expect(unproven?.fragments.find((f) => f.field === 'email')?.verified).toBe(false);
  });

  /**
   * `WebHookUserSerializer` does not always carry `active`. That is not
   * `active: false` and the connector does not treat it as proof of anything —
   * but it is not proof of activation either, so the address stays unverified
   * until a backfill reads the same row off the admin list. Safe direction,
   * stated so nobody reads a missing flag as a verified address.
   */
  it('leaves an address unverified when the payload says nothing about activation', async () => {
    const result = await handle('user_created', {
      user: { id: 12, username: 'ada', email: 'ada@example.com' },
    });
    expect(result?.fragments.find((f) => f.field === 'email')?.verified).toBe(false);
  });

  it('throws on a signed body that is not JSON, rather than acking silently', async () => {
    const rawBody = 'not json';
    await expect(
      connector().handleWebhook?.(ctxFor(), {
        method: 'POST',
        url: `https://ocmgr.example/webhooks/discourse/conn-discourse/${RECEIVER_SECRET}`,
        headers: {
          'X-Discourse-Event': 'post_created',
          'X-Discourse-Event-Signature': signBody(SECRET, rawBody),
        },
        rawBody,
      }),
    ).rejects.toThrow(/signed body is not JSON/);
  });
});

/**
 * Custom user fields arrive keyed by their numeric id (`{"1": "torvalds"}`), so
 * without the id → label map from `/site.json` a forum's "GitHub username"
 * question is an anonymous string and only its URL-shaped values can be read.
 * `parseEvent` takes the map, so a webhook reads the same labelled fields as
 * the backfill.
 */
describe('custom user fields on a delivery', () => {
  const user = {
    id: 12,
    username: 'ada',
    active: true,
    staged: false,
    user_fields: { '1': 'torvalds', '2': 'she/her' },
  };
  const options = { baseUrl: BASE_URL, storeText: false };
  const ctx = { connectionId: 'conn-discourse', ingestRunId: 'run-hook', now: () => NOW };
  const refs = (result: { fragments: { field: string; value: string }[] }): string[] =>
    result.fragments.filter((f) => f.field === 'xref').map((f) => f.value);

  it('reads a bare handle out of a field once the labels are known', () => {
    const result = parseEvent(delivery('user_created', { user }), ctx, {
      ...options,
      userFieldLabels: { '1': 'GitHub username', '2': 'Pronouns' },
    });
    expect(refs(result)).toContain('github:torvalds');
    // The unlabelled field is not guessed at: `she/her` is not a handle for
    // anything, and nothing in the payload says it is.
    expect(refs(result).some((r) => r.includes('she'))).toBe(false);
  });

  it('reads nothing from an anonymous field rather than guessing a platform', () => {
    const result = parseEvent(delivery('user_created', { user }), ctx, options);
    expect(refs(result)).not.toContain('github:torvalds');
  });

  it('still reads a URL-shaped value with no labels at all', () => {
    const result = parseEvent(
      delivery('user_created', {
        user: { ...user, user_fields: { '9': 'https://github.com/ada-l' } },
      }),
      ctx,
      options,
    );
    expect(refs(result)).toContain('github:ada-l');
  });
});
