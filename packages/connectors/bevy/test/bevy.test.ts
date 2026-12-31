import type { ConnectorContext, WebhookRequest } from '@ocmgr/core';
import { ConnectorRateLimitError } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  BevyClient,
  BevyConfig,
  type BevyCursor,
  createBevyConnector,
  id,
  parseWebhook,
  readPage,
} from '../src/index.js';

const config = BevyConfig.parse({
  baseUrl: 'https://community.example/',
  // Contract fixtures, not a claim that these paths exist on every Bevy tenant.
  resourcePaths: {
    chapters: '/api/chapters/',
    chapterMembers: '/api/chapters/{chapterId}/members/',
    events: '/api/events/',
    attendees: '/api/events/{eventId}/attendees/',
  },
  pageSize: 2,
});
function context(): ConnectorContext<BevyConfig> {
  return {
    connectionId: 'connection',
    ingestRunId: 'run',
    config,
    credentials: { apiKey: 'never-log-this', webhookSecret: 'hook-secret' },
    now: () => '2026-09-13T12:00:00Z',
  };
}
function request(body: unknown): WebhookRequest {
  return {
    method: 'POST',
    url: 'https://ocmgr.example/webhooks/bevy/connection',
    headers: { 'X-Bevy-Secret': 'hook-secret' },
    rawBody: JSON.stringify(body),
  };
}
const registered = '2020-03-01T10:00:00Z';
const checkedIn = '2020-03-02T10:00:00Z';
const cancelled = '2020-03-03T10:00:00Z';
const attendee = {
  id: 8,
  user_id: 2,
  event_id: 4,
  event_chapter_id: 3,
  first_name: 'Ada',
  email: 'ada@example.com',
  created_date: registered,
  checkin_date: checkedIn,
  deleted_date: cancelled,
  status: 'deleted',
  surveys: { secret: 'private answer' },
};

describe('Bevy parsing and identity safety', () => {
  it('keeps adjacent decimal attendee IDs distinct even beyond safe integer precision', () => {
    const ids = ['9007199254740992', '9007199254740993'];
    const data = ids.map((id) => ({ ...attendee, id: `00${id}` }));
    const out = parseWebhook(context(), [{ type: 'attendee', data }]);
    expect(
      out.activities.filter((a) => a.type === 'event_registered').map((a) => a.externalId),
    ).toEqual(ids.map((id) => `attendee:${id}:registered`));
    expect(id(Number.MAX_SAFE_INTEGER + 1)).toBeUndefined();
  });

  it('preserves fractional occurrence times without changing historical replay IDs', () => {
    const data = [
      {
        ...attendee,
        created_date: '2020-03-01T10:00:00.000489Z',
        checkin_date: '2020-03-02T11:00:00.123456+01:00',
      },
    ];
    const out = parseWebhook(context(), [{ type: 'attendee', data }]);
    expect(out.activities[0]?.occurredAt).toBe('2020-03-01T10:00:00.000489Z');
    expect(out.activities[1]).toMatchObject({
      occurredAt: '2020-03-02T10:00:00.123456Z',
      externalId: 'attendee:8:checked-in:2020-03-02T10:00:00.123Z',
    });
  });

  it('keeps the millisecond check-in key for a time without seconds and requires a colon in an offset', () => {
    const read = (checkin_date: string) =>
      parseWebhook(context(), [
        { type: 'attendee', data: [{ ...attendee, checkin_date }] },
      ]).activities.filter((a) => a.type === 'event_attended');
    expect(read('2026-02-20T09:10-07:00')).toMatchObject([
      { externalId: 'attendee:8:checked-in:2026-02-20T16:10:00.000Z' },
    ]);
    expect(read('2026-02-20T09:10:00+0000')).toEqual([]);
  });

  it('recognizes bare profile hosts and keeps community-relative paths', () => {
    const data = {
      id: 1,
      website: 'github.com/adalovelace',
      linkedin: 'www.linkedin.com/in/ada',
      profile_url: '/members/ada',
      facebook: 'example.org/Team',
    };
    const out = parseWebhook(context(), [{ type: 'user', data }]);
    expect(out.fragments.map((f) => f.value)).toEqual(
      expect.arrayContaining([
        'github:adalovelace',
        'linkedin:ada',
        'https://community.example/members/ada',
        'https://example.org/Team',
      ]),
    );
  });

  it('keeps registration, attendance and cancellation as separate reproducible facts', () => {
    const out = parseWebhook(context(), [{ type: 'attendee', data: [attendee] }]);
    expect(out.activities.map((event) => event.type)).toEqual([
      'event_registered',
      'event_attended',
      'event_registration_cancelled',
    ]);
    expect(out.activities.map((event) => event.occurredAt)).toEqual(
      [registered, checkedIn, cancelled].map((v) => new Date(v).toISOString()),
    );
    expect(new Set(out.activities.map((event) => event.externalId)).size).toBe(3);
    expect(JSON.stringify(out)).not.toContain('private answer');
    // The address is on the *registration form*, not on Bevy user 2, and this
    // row carries no `user` embed to say otherwise — see the identity test below.
    expect(out.fragments.filter((fragment) => fragment.field === 'email')).toEqual([]);
    expect(parseWebhook(context(), [{ type: 'attendee', data: [attendee] }]).activities).toEqual(
      out.activities,
    );
  });
  /**
   * A registered attendee's identity comes from the `user` embed alone.
   * Falling back to the registration form when the embed is absent or sparse
   * would turn its fields into identity observations on the registered user.
   * An organiser signing a colleague up with their own address would give the
   * colleague an `email` observation that could merge the two people.
   */
  describe('registration-form data is not an identity claim', () => {
    it('reads a registered attendee only from the user embed', () => {
      const out = parseWebhook(context(), [{ type: 'attendee', data: [attendee] }]);
      const onUser = out.fragments.filter((f) => f.externalId === '2');
      expect(onUser.map((f) => f.field).sort()).toEqual(['xref']);
      expect(out.fragments.some((f) => f.value === 'ada@example.com')).toBe(false);
      expect(out.fragments.some((f) => f.value === 'Ada')).toBe(false);
      expect(new Set(out.activities.map((a) => a.identityExternalId))).toEqual(new Set(['2']));
    });

    it('keeps the embed when Bevy does supply one', () => {
      const out = parseWebhook(context(), [
        {
          type: 'attendee',
          data: [
            {
              ...attendee,
              email: 'organiser@example.com',
              user: { id: 2, email: 'ada@example.com', full_name: 'Ada Lovelace' },
            },
          ],
        },
      ]);
      const emails = out.fragments.filter((f) => f.field === 'email').map((f) => f.value);
      expect(emails).toEqual(['ada@example.com']);
      expect(out.fragments.some((f) => f.value === 'organiser@example.com')).toBe(false);
    });

    it('still keeps a guest registration on its own throwaway identity', () => {
      const out = parseWebhook(context(), [
        { type: 'attendee', data: [{ ...attendee, user_id: undefined }] },
      ]);
      const emails = out.fragments.filter((f) => f.field === 'email');
      expect(emails.map((f) => f.value)).toEqual(['ada@example.com']);
      expect(emails[0]?.externalId).toBe('attendee-8');
      expect(out.warnings.join(' ')).toContain('guest attendee retained separately');
    });
  });

  /**
   * The profile slots go through core's canonicaliser like every
   * other connector's, so a LinkedIn address on a Bevy profile and the same
   * address on a Discourse profile meet on one `xref` key.
   */
  it('canonicalises the profile URL slots into xrefs', () => {
    const out = parseWebhook(context(), [
      {
        type: 'user',
        data: [
          {
            id: 9,
            full_name: 'Ada Lovelace',
            linkedin: 'https://www.linkedin.com/in/adalovelace/',
            website: 'https://example.org/ada',
            profile_url: 'https://github.com/adalovelace',
          },
        ],
      },
    ]);
    const refs = out.fragments.filter((f) => f.field === 'xref').map((f) => f.value);
    expect(refs).toContain('linkedin:adalovelace');
    expect(refs).toContain('github:adalovelace');
    // Anything core does not recognise stays a plain `url`.
    expect(out.fragments.filter((f) => f.field === 'url').map((f) => f.value)).toEqual([
      'https://example.org/ada',
    ]);
  });

  it('never turns status-only attendance into a made-up timestamp', () => {
    const out = parseWebhook(context(), [
      {
        type: 'attendee',
        data: [{ ...attendee, status: 'checked-in', checkin_date: null, deleted_date: null }],
      },
    ]);
    expect(out.activities.map((event) => event.type)).toEqual(['event_registered']);
    expect(out.warnings.join(' ')).toContain('attendance time is unknown');
  });
  it('isolates guest registration and key-person IDs from registered users', () => {
    const out = parseWebhook(context(), [
      { type: 'attendee', data: [{ ...attendee, user_id: null }] },
      { type: 'person', data: [{ id: 8, first_name: 'Speaker' }] },
    ]);
    expect(new Set(out.fragments.map((fragment) => fragment.externalId))).toEqual(
      new Set(['attendee-8', 'person-8']),
    );
    expect(out.fragments.every((fragment) => !fragment.verified)).toBe(true);
  });
  it('does not use masked email or source role as employee/verified evidence', () => {
    const out = parseWebhook(context(), [
      {
        type: 'chapter',
        data: [
          {
            id: 3,
            chapter_team: [
              {
                id: 9,
                user: { id: 2, email: 'a****@example.com' },
                role: { name: 'Lead Organizer' },
              },
            ],
          },
        ],
      },
    ]);
    expect(out.fragments.some((fragment) => fragment.field === 'email')).toBe(false);
    expect(out.labels).toMatchObject([
      { kind: 'custom', key: 'bevy.chapter_team.3', value: 'Lead Organizer' },
    ]);
    expect(out.labels.some((label) => label.key === 'team')).toBe(false);
  });
  it('accepts the documented single-object chaptermember variant and keeps old joins', () => {
    const out = parseWebhook(context(), [
      {
        type: 'chaptermember',
        data: { id: 10, user: { id: 2 }, chapter: { id: 3 }, created_date: registered },
      },
    ]);
    expect(out.activities).toMatchObject([
      {
        type: 'chapter_joined',
        identityExternalId: '2',
        occurredAt: new Date(registered).toISOString(),
      },
    ]);
  });
  it('scopes SSO subjects to tenants and never retains body/biography/survey prose', () => {
    const row = {
      id: 2,
      first_name: 'Ada',
      bio: 'PRIVATE PROSE',
      authentication_providers: [{ provider: 'saml', provider_user_id: '123' }],
    };
    const first = parseWebhook(context(), [{ type: 'user', data: [row] }]);
    const other = parseWebhook(
      { ...context(), config: { ...config, baseUrl: 'https://other.example' } },
      [{ type: 'user', data: [row] }],
    );
    const refs = (out: typeof first) =>
      out.fragments
        .filter((fragment) => fragment.field === 'xref')
        .map((fragment) => fragment.value);
    expect(refs(first).some((value) => refs(other).includes(value))).toBe(false);
    expect(JSON.stringify(first)).not.toContain('PRIVATE PROSE');
  });

  it('preserves opaque authentication subjects and estate punctuation', () => {
    const refs = (subject: string, estate: string) =>
      parseWebhook({ ...context(), config: { ...config, idp: estate } }, [
        {
          type: 'user',
          data: [
            { id: 2, authentication_providers: [{ provider: 'saml', provider_user_id: subject }] },
          ],
        },
      ])
        .fragments.filter((fragment) => fragment.value.startsWith('sso-v2:saml@'))
        .map((fragment) => fragment.value);
    expect(refs(' AbCd123 ', 'Acme:EU')).toEqual(['sso-v2:saml@Acme%3AEU:%20AbCd123%20']);
    expect(refs('AbCd123', 'Acme:EU')).not.toEqual(refs('abcd123', 'Acme:EU'));
    expect(refs('AbCd123', 'Acme:EU')).not.toEqual(refs('AbCd123', 'Acme-EU'));
    expect(refs('00123', 'Acme:EU')).toEqual(['sso-v2:saml@Acme%3AEU:00123']);
  });
});

describe('Bevy bounded historical walker', () => {
  it('resumes every child page across fresh connector instances and all parent pages', async () => {
    const visited: string[] = [];
    const pages: Record<string, { results: unknown[]; count: number }> = {
      '/api/user/?page=1': { results: [{ id: 2, date_joined: registered }], count: 1 },
      '/api/chapters/?page=1': { results: [{ id: 3 }, { id: 5 }], count: 3 },
      '/api/chapters/?page=2': { results: [{ id: 6 }], count: 3 },
      '/api/chapters/3/members/?page=1': {
        results: [
          { id: 10, user: { id: 2 }, created_date: registered },
          { id: 11, user: { id: 7 }, created_date: registered },
        ],
        count: 3,
      },
      '/api/chapters/3/members/?page=2': {
        results: [{ id: 12, user: { id: 8 }, created_date: registered }],
        count: 3,
      },
      '/api/events/?page=1': { results: [{ id: 4 }], count: 1 },
      '/api/events/4/attendees/?page=1': { results: [attendee, { ...attendee, id: 9 }], count: 3 },
      '/api/events/4/attendees/?page=2': { results: [{ ...attendee, id: 10 }], count: 3 },
    };
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(init?.headers).toMatchObject({
        authorization: 'Token never-log-this',
        accept: 'application/json; version=1.0',
      });
      expect(init?.redirect).toBe('error');
      const key = `${url.pathname}?page=${url.searchParams.get('page')}`;
      visited.push(key);
      return Response.json(pages[key] ?? { results: [], count: 0 });
    }) as typeof fetch;
    let next: BevyCursor | null = null;
    let store: Record<string, unknown> | undefined;
    const activities = [];
    for (let i = 0; i < 30; i++) {
      const before = visited.length;
      const page = await createBevyConnector({ fetch: fetcher }).backfill(
        { ...context(), ...(store ? { pieceStore: store } : {}) },
        next,
      );
      assertTransientPrivacy(page);
      expect(visited.length - before).toBe(1);
      activities.push(...page.activities);
      store = page.pieceStore;
      next = page.nextCursor;
      if (next === null) break;
      next = JSON.parse(JSON.stringify(next));
    }
    expect(next).toBeNull();
    expect(visited).toContain('/api/chapters/?page=2');
    expect(visited).toContain('/api/chapters/3/members/?page=2');
    expect(visited).toContain('/api/chapter/6/team?page=1');
    expect(visited).toContain('/api/events/4/attendees/?page=2');
    expect(activities.filter((event) => event.type === 'chapter_joined')).toHaveLength(3);
    expect(activities.filter((event) => event.type === 'event_registered')).toHaveLength(3);
    expect(store?.['bevy:lastComplete']).toBe(context().now());
    expect(JSON.stringify(store)).not.toContain('ada@example.com');
  });
  /**
   * An archived or private chapter can answer 403 for every member request.
   * Advancing `parentIndex` without a returned page lets the walk reach later
   * chapters, events and attendees.
   */
  it('skips an inaccessible parent and keeps walking', async () => {
    const visited: string[] = [];
    const pages: Record<string, { results: unknown[]; count: number }> = {
      '/api/user/?page=1': { results: [], count: 0 },
      '/api/chapters/?page=1': { results: [{ id: 3 }, { id: 5 }], count: 2 },
      '/api/chapters/5/members/?page=1': {
        results: [{ id: 11, user: { id: 7 }, created_date: registered }],
        count: 1,
      },
      '/api/chapter/5/team?page=1': { results: [], count: 0 },
      '/api/events/?page=1': { results: [{ id: 4 }], count: 1 },
      '/api/events/4/attendees/?page=1': { results: [attendee], count: 1 },
    };
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const key = `${url.pathname}?page=${url.searchParams.get('page')}`;
      visited.push(key);
      // Chapter 3 is archived: every one of its children is forbidden.
      if (url.pathname.includes('/3/') || url.pathname.includes('/chapter/3/'))
        return new Response('SECRET echoed by vendor', { status: 403 });
      return Response.json(pages[key] ?? { results: [], count: 0 });
    }) as typeof fetch;
    let next: BevyCursor | null = null;
    let store: Record<string, unknown> | undefined;
    const warnings: string[] = [];
    const activities = [];
    for (let i = 0; i < 30; i++) {
      const page = await createBevyConnector({ fetch: fetcher }).backfill(
        { ...context(), ...(store ? { pieceStore: store } : {}) },
        next,
      );
      assertTransientPrivacy(page);
      warnings.push(...(page.warnings ?? []));
      activities.push(...page.activities);
      store = page.pieceStore;
      next = page.nextCursor;
      if (next === null) break;
      next = JSON.parse(JSON.stringify(next));
    }
    expect(next).toBeNull();
    expect(visited).toContain('/api/chapters/3/members/?page=1');
    expect(visited).toContain('/api/chapters/5/members/?page=1');
    expect(visited).toContain('/api/events/4/attendees/?page=1');
    expect(activities.filter((event) => event.type === 'chapter_joined')).toHaveLength(1);
    expect(activities.filter((event) => event.type === 'event_registered')).toHaveLength(1);
    expect(warnings.join(' ')).toContain('403 for chapterMembers of 3');
    // The vendor's body is never echoed.
    expect(warnings.join(' ')).not.toContain('SECRET');
    expect(store?.['bevy:lastComplete']).toBe(context().now());
  });

  it('re-reads the page before when a deletion leaves the promised page out of range', async () => {
    // Three users at page size 2: page 1 promises page 2. One is deleted
    // before page 2 is asked for, and DRF answers the out-of-range page
    // with 404 "Invalid page" on every retry.
    let deleted = false;
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const page = url.searchParams.get('page');
      if (url.pathname === '/api/user/') {
        if (page === '1')
          return Response.json({
            results: [{ id: 1 }, { id: 2 }],
            count: deleted ? 2 : 3,
          });
        if (page === '2' && deleted) return new Response('Invalid page.', { status: 404 });
        return Response.json({ results: [{ id: 3 }], count: 3 });
      }
      return Response.json({ results: [], count: 0 });
    }) as typeof fetch;
    const connector = createBevyConnector({ fetch: fetcher });
    const first = await connector.backfill(context(), null);
    expect(first.nextCursor).toMatchObject({ stream: 'users', page: 2 });
    deleted = true;
    const missing = await connector.backfill(
      { ...context(), ...(first.pieceStore ? { pieceStore: first.pieceStore } : {}) },
      first.nextCursor,
    );
    expect(missing.nextCursor).toMatchObject({ stream: 'users', page: 1, rereading: true });
    expect(missing.warnings?.join(' ')).toContain('no longer has page 2');
    const reread = await connector.backfill(
      { ...context(), ...(missing.pieceStore ? { pieceStore: missing.pieceStore } : {}) },
      missing.nextCursor,
    );
    expect(reread.nextCursor).toMatchObject({ stream: 'chapters', page: 1 });
  });

  it('fails malformed/regressing pagination and permission loss instead of skipping', async () => {
    expect(() => readPage({ results: [] }, 1, 2)).toThrow('pagination');
    expect(() => readPage({ results: [], pagination: { next_page: 1 } }, 1, 2)).toThrow('advance');
    expect(() =>
      readPage({ results: [], count: 20, pagination: { next_page: null } }, 1, 2),
    ).toThrow('reported count');
    const connector = createBevyConnector({
      fetch: vi.fn(async () => new Response('SECRET echoed by vendor', { status: 403 })),
    });
    await expect(connector.backfill(context(), null)).rejects.toThrow('HTTP 403');
    const result = await connector.verify(context());
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
  it('defers rate limits with Retry-After dates and preserves budget across pages', async () => {
    const sleep = vi.fn();
    const fetcher = vi.fn(
      async () =>
        new Response('', {
          status: 429,
          headers: { 'retry-after': 'Sun, 13 Sep 2026 12:02:00 GMT' },
        }),
    );
    const api = new BevyClient(
      config,
      'key',
      { fetch: fetcher, sleep, now: () => Date.parse(context().now()) },
      undefined,
      true,
    );
    await expect(api.get('/api/user/', 1)).rejects.toMatchObject({ retryAfterSeconds: 120 });
    expect(sleep).not.toHaveBeenCalled();
    const connector = createBevyConnector({ fetch: fetcher });
    await expect(
      connector.backfill(
        { ...context(), pieceStore: { 'bevy:budget': { day: '2026-09-13', requests: 9000 } } },
        null,
      ),
    ).rejects.toBeInstanceOf(ConnectorRateLimitError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('Bevy webhook authentication and setup', () => {
  it('authenticates the configured case-insensitive secret header before parse', async () => {
    const connector = createBevyConnector();
    const req = request([{ type: 'attendee', data: [attendee] }]);
    expect(() => connector.verifyWebhook?.(context(), req)).not.toThrow();
    const first = await connector.handleWebhook?.(context(), req);
    const second = await connector.handleWebhook?.(
      { ...context(), webhookVerified: true, credentials: {} },
      { ...req, headers: {} },
    );
    expect(second).toEqual(first);
    await expect(
      connector.handleWebhook?.(context(), {
        ...req,
        rawBody: 'invalid JSON',
        headers: { 'x-bevy-secret': 'wrong' },
      }),
    ).rejects.toThrow('secret header');
    expect(() => connector.verifyWebhook?.(context(), { ...req, method: 'GET' })).toThrow('POST');
    expect(() => connector.verifyWebhook?.({ ...context(), credentials: {} }, req)).toThrow(
      'not configured',
    );
  });
  it('gates recurring sync and requires explicit tenant contract rather than invented defaults', () => {
    expect(config.enabled).toBe(false);
    expect(config.baseUrl).toBe('https://community.example');
    expect(BevyConfig.safeParse({ baseUrl: config.baseUrl }).success).toBe(false);
    expect(BevyConfig.safeParse({ ...config, connector: 'bevy' }).success).toBe(true);
    expect(
      BevyConfig.safeParse({ ...config, baseUrl: 'https://token@community.example/' }).success,
    ).toBe(false);
    expect(
      BevyConfig.safeParse({
        ...config,
        resourcePaths: { ...config.resourcePaths, users: 'https://attacker.example/' },
      }).success,
    ).toBe(false);
  });
});

describe('Bevy review regressions', () => {
  it.each([
    { results: [{ id: 1 }], count: 0 },
    { results: [], pagination: { next_page: 2 } },
    { results: [{ id: 1 }, { id: 2 }], pagination: { next_page: 3 } },
    { results: [{ id: 1 }], count: 1, pagination: { next_page: 2 } },
    { results: [{ id: 1 }, { id: 1 }], count: 2 },
  ])('rejects incomplete, contradictory or duplicate pages', (response) => {
    expect(() => readPage(response, 1, 2)).toThrow();
  });
  it('warns rather than refusing when a page is shorter than its own count', () => {
    // A tenant that filters a suspended member out of `results` while still
    // counting it returns 1 row against 2. Refusing this benign drift would
    // prevent the connection from advancing.
    const page = readPage({ results: [{ id: 1 }], count: 2 }, 1, 2);
    expect(page.rows).toHaveLength(1);
    expect((page.warnings ?? []).join(' ')).toContain('still counts');
  });
  it('rejects copied/config-changed cursors and repeated pages before writes', async () => {
    const fetcher = vi.fn(async () => Response.json({ results: [{ id: 1 }, { id: 2 }], count: 4 }));
    const connector = createBevyConnector({ fetch: fetcher });
    const first = await connector.backfill(context(), null);
    assertTransientPrivacy(first);
    expect(first.nextCursor?.scope).toBeTruthy();
    if (!first.nextCursor) throw new Error('Expected a continuation');
    await expect(
      connector.backfill({ ...context(), config: { ...config, pageSize: 1 } }, first.nextCursor),
    ).rejects.toThrow('scope');
    await expect(
      connector.backfill(
        {
          ...context(),
          config: { ...config, resourcePaths: { ...config.resourcePaths, users: '/api/other/' } },
        },
        first.nextCursor,
      ),
    ).rejects.toThrow('scope');
    await expect(
      connector.backfill(context(), { ...first.nextCursor, scope: undefined }),
    ).rejects.toThrow('scope');
    await expect(connector.backfill(context(), first.nextCursor)).rejects.toThrow('overlaps');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('rejects a returned child from a different chapter instead of overwriting its parent', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ results: [], count: 0 }))
      .mockResolvedValueOnce(Response.json({ results: [{ id: 3 }], count: 1 }))
      .mockResolvedValueOnce(
        Response.json({
          results: [{ id: 4, user_id: 2, chapter_id: 99, created_date: registered }],
          count: 1,
        }),
      );
    const connector = createBevyConnector({ fetch: fetcher });
    const users = await connector.backfill(context(), null);
    assertTransientPrivacy(users);
    const chapters = await connector.backfill(context(), users.nextCursor);
    assertTransientPrivacy(chapters);
    await expect(connector.backfill(context(), chapters.nextCursor)).rejects.toThrow(
      'different parent',
    );
  });
  it('skips contradictory actor identifiers instead of combining two people', () => {
    // A merged account can leave conflicting IDs behind. Throwing would strand
    // the chapter-members page and every chapter behind it.
    const out = parseWebhook(context(), [
      { type: 'attendee', data: [{ ...attendee, user: { id: 99, email: 'other@example.org' } }] },
    ]);
    expect(out.fragments).toEqual([]);
    expect(out.activities).toEqual([]);
    expect(out.skipped).toBe(1);
    expect(out.warnings.join(' ')).toContain('conflicting user IDs');
  });
  it('bounds provider waits, refuses network/JSON leakage and retains deadlines with caller signals', async () => {
    const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
      expect(init?.signal).not.toBe(controller.signal);
      throw new Error('secret-token-in-network-error');
    });
    const controller = new AbortController();
    await expect(
      new BevyClient(config, 'key', { fetch: fetcher }, controller.signal).get('/api/user/', 1),
    ).rejects.toThrow('request failed');
    for (const response of [
      new Response('private secret not JSON'),
      new Response('x'.repeat(4 * 1024 * 1024 + 1)),
    ]) {
      const api = new BevyClient(config, 'key', { fetch: async () => response });
      await expect(api.get('/api/user/', 1)).rejects.toThrow('invalid or oversized JSON');
    }
    const api = new BevyClient(
      config,
      'key',
      {
        fetch: async () =>
          new Response('', { status: 503, headers: { 'retry-after': '99999999999999999999' } }),
      },
      undefined,
      true,
    );
    await expect(api.get('/api/user/', 1)).rejects.toMatchObject({ retryAfterSeconds: 86400 });
  });
  it('sanitizes authenticated malformed webhook JSON', async () => {
    await expect(
      createBevyConnector().handleWebhook?.(context(), {
        ...request([]),
        rawBody: 'private secret not JSON',
      }),
    ).rejects.toThrow('Bevy webhook contains invalid JSON');
  });
});

/**
 * One unusable record must cost that record, not the page it arrived on and
 * every page behind it. `chapterMembers` is a mandatory node in the walk,
 * so throwing there would prevent `parentIndex` from advancing and make later
 * chapters, events and the attendees stream unreachable.
 */
describe('Bevy stranded records are skipped and counted, never fatal', () => {
  function server(pages: unknown[]) {
    const seen: URL[] = [];
    const fetcher = vi.fn(async (input: unknown) => {
      seen.push(new URL(String(input)));
      return Response.json(pages[seen.length - 1] ?? { results: [], count: 0 });
    });
    return { seen, connector: createBevyConnector({ fetch: fetcher }) };
  }

  it('ingests the rest of a page whose first row has no ID, and advances', async () => {
    const { connector, seen } = server([
      { results: [{ first_name: 'No ID' }, { id: 2, first_name: 'Ada' }], count: 4 },
    ]);
    const page = await connector.backfill(context(), null);
    assertTransientPrivacy(page);
    expect(page.stats.records).toBe(2);
    expect(page.stats.skipped).toBe(1);
    expect((page.warnings ?? []).join(' ')).toContain('no valid immutable ID');
    expect(page.fragments.some((f) => f.externalId === '2')).toBe(true);
    expect(page.nextCursor?.page).toBe(2);
    expect(seen[0]?.searchParams.get('ordering')).toBe('id');
  });

  it('reaches the second chapter when the first has an unusable member', async () => {
    const { connector } = server([
      { results: [], count: 0 },
      { results: [{ id: 3 }, { id: 4 }], count: 2 },
      // Chapter 3's members: one row naming two different people.
      {
        results: [
          { id: 5, user_id: 2, user: { id: 99 }, created_date: registered },
          { id: 6, user_id: 7, created_date: registered },
        ],
        count: 2,
      },
    ]);
    const ctx = context();
    let step = await connector.backfill(ctx, null);
    assertTransientPrivacy(step);
    const walked: string[] = [];
    for (let i = 0; i < 12 && step.nextCursor; i++) {
      walked.push(`${step.nextCursor.stream}:${step.nextCursor.parentIndex}`);
      step = await connector.backfill(ctx, step.nextCursor);
    }
    expect(walked).toContain('chapterMembers:1');
    expect(walked.filter((entry) => entry === 'chapterMembers:0').length).toBeLessThan(3);
  });

  it('keeps the valid batches in a webhook delivery beside an unknown type', async () => {
    // Bevy re-delivers an unchanged body, so throwing would reject the same
    // delivery forever and discard the good batches with it every time.
    const out = parseWebhook(context(), [
      { type: 'attendee', data: [attendee] },
      { type: 'sasquatch', data: [{ id: 1 }] },
    ]);
    expect(out.activities.length).toBeGreaterThan(0);
    expect(out.skipped).toBe(1);
    expect(out.warnings.join(' ')).toContain('Unsupported Bevy object type');
  });
});

/**
 * Offset pagination needs a stable order to avoid overlap when new records
 * arrive during the walk.
 */
describe('Bevy pages by a stable key rather than the vendor default order', () => {
  /** A live list, ordered by ascending ID, served a page at a time. */
  function community(rows: { id: number }[]) {
    const state = { rows };
    const fetcher = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get('page'));
      const size = Number(url.searchParams.get('page_size'));
      const ordered =
        url.searchParams.get('ordering') === 'id'
          ? [...state.rows].sort((a, b) => a.id - b.id)
          : [...state.rows].sort((a, b) => b.id - a.id);
      return Response.json({
        results: ordered.slice((page - 1) * size, page * size),
        count: state.rows.length,
      });
    });
    return { state, connector: createBevyConnector({ fetch: fetcher }) };
  }

  it('survives a signup during the walk instead of parking the cursor', async () => {
    // With newest-first ordering, one signup would shift every row by one,
    // making page 2 repeat rows from page 1 and trigger the overlap guard.
    const { state, connector } = community([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
    const ctx = context();
    const first = await connector.backfill(ctx, null);
    assertTransientPrivacy(first);
    state.rows.push({ id: 5 });
    const second = await connector.backfill(ctx, first.nextCursor);
    assertTransientPrivacy(second);
    expect((second.warnings ?? []).join(' ')).not.toContain('overlaps');
    const ids = [...first.fragments, ...second.fragments].map((f) => f.externalId);
    expect(new Set(ids)).toEqual(new Set(['1', '2', '3', '4']));
  });

  it('re-reads the shift when a deletion moves a record onto a finished page', async () => {
    // However the list is sorted, deleting a row already returned on page 1
    // pulls row 3 backwards onto that finished page. Without re-reading, page 2
    // would start past it. `previousIds` detects overlap, not this gap.
    const state = { rows: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }] };
    const connector = createBevyConnector({
      fetch: vi.fn(async (input: unknown) => {
        const url = new URL(String(input));
        const page = Number(url.searchParams.get('page'));
        const size = Number(url.searchParams.get('page_size'));
        const ordered = [...state.rows].sort((a, b) => a.id - b.id);
        return Response.json({
          results: ordered.slice((page - 1) * size, page * size),
          count: state.rows.length,
        });
      }),
    });
    const ctx = context();
    const seen: string[] = [];
    let step = await connector.backfill(ctx, null);
    assertTransientPrivacy(step);
    seen.push(...step.fragments.map((f) => f.externalId));
    state.rows = state.rows.filter((row) => row.id !== 2);
    for (let i = 0; i < 8 && step.nextCursor; i++) {
      step = await connector.backfill(ctx, step.nextCursor);
      seen.push(...step.fragments.map((f) => f.externalId));
      if (step.nextCursor?.stream !== 'users') break;
    }
    // Recovery includes id 3, shifted onto the finished page. The append-only
    // graph also retains id 2, read before its deletion.
    for (const id of ['1', '3', '4', '5', '6']) expect(seen).toContain(id);
  });

  it('says so when the tenant ignores the ordering it was asked for', async () => {
    // DRF drops `ordering` in silence on a view that has not enabled it, so
    // asking is not evidence of getting. The returned IDs are.
    const fetcher = vi.fn(async () => Response.json({ results: [{ id: 9 }, { id: 4 }], count: 4 }));
    const connector = createBevyConnector({ fetch: fetcher });
    const page = await connector.backfill(context(), null);
    assertTransientPrivacy(page);
    expect((page.warnings ?? []).join(' ')).toContain(
      'ignored the requested ascending ID ordering',
    );
  });
});

/**
 * `prepareConnectionWebhook` gates the webhook-URL endpoint on
 * the pair `verifyWebhook && webhookSecretKey` (`packages/engine/src/hookdeck.ts`).
 * Declaring the first without the second is a connector whose setup instructions
 * tell an operator to set a destination URL and whose product then answers
 * `status: 'unsupported'` when they ask for one.
 */
describe('Bevy declares the webhook secret it verifies against', () => {
  it('pairs verifyWebhook with webhookSecretKey', () => {
    const connector = createBevyConnector();
    expect(connector.verifyWebhook).toBeTypeOf('function');
    expect(connector.webhookSecretKey).toBe('webhookSecret');
  });
});

/**
 * Zero and placeholders such as `"null"` and `"undefined"` must be refused
 * regardless of how the tenant serialises them. Accepting them would fold
 * anonymous or unresolved records onto a shared identity.
 */
describe('an ID is an ID however the tenant serialises it', () => {
  it.each([0, '0', '00', 'null', 'NULL', 'undefined', 'none', '', '  ', -1, 1.5])(
    'refuses %p',
    (value) => {
      expect(id(value)).toBeUndefined();
    },
  );

  it.each([
    [7, '7'],
    ['7', '7'],
    ['007', '7'],
    ['abc-1', 'abc-1'],
  ])('accepts %p as %p', (value, expected) => {
    expect(id(value)).toBe(expected);
  });
});

/**
 * Reporting a rate limit as a credentials failure would send an operator to
 * rotate a valid key. `verify()` propagates the rate limit.
 */
describe('verify tells a rate limit from a bad key', () => {
  it('rethrows a rate limit instead of calling the credentials wrong', async () => {
    const connector = createBevyConnector({
      fetch: vi.fn(
        async () => new Response('', { status: 429, headers: { 'retry-after': '120' } }),
      ) as unknown as typeof fetch,
      maxRetries: 0,
    });
    await expect(connector.verify({ ...context(), deferRateLimits: true })).rejects.toBeInstanceOf(
      ConnectorRateLimitError,
    );
  });

  it('still reports a real credentials failure as ok: false', async () => {
    const connector = createBevyConnector({
      fetch: vi.fn(async () => new Response('SECRET', { status: 401 })) as unknown as typeof fetch,
    });
    const result = await connector.verify(context());
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });
});

/**
 * Two deliveries with the same body under different Bevy event names are two
 * events; hashing the body alone would make them one.
 */
describe('the webhook dedupe key names the event', () => {
  it('gives one body under two event names two ids', async () => {
    const connector = createBevyConnector();
    const body = JSON.stringify([{ type: 'user', data: [{ id: 2 }] }]);
    const key = async (event: string) =>
      (
        await connector.handleWebhook?.(
          { ...context(), webhookVerified: true },
          {
            method: 'POST',
            url: 'https://ocmgr.example/webhooks/bevy/connection',
            headers: { 'x-bevy-event': event },
            rawBody: body,
          },
        )
      )?.providerEventId;
    expect(await key('user.updated')).not.toBe(await key('user.deleted'));
    expect(await key('user.updated')).toBe(await key('user.updated'));
  });
});

it('requires a queued chapter to carry an immutable ID before reading its resource path', async () => {
  const fetch = vi.fn(async () =>
    Response.json({ count: 0, results: [], next: null, previous: null }),
  );
  const connector = createBevyConnector({ fetch });
  const first = await connector.backfill(context(), null);
  if (!first.nextCursor) throw new Error('Missing chapter checkpoint');
  fetch.mockClear();
  await expect(
    connector.backfill(context(), {
      ...first.nextCursor,
      stream: 'chapterMembers',
      parents: ['chapter name'],
      parentIndex: 0,
    }),
  ).rejects.toThrow('valid parent ID');
  expect(fetch).not.toHaveBeenCalled();
});
