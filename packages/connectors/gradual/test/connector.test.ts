import { createHmac } from 'node:crypto';
import { type ConnectorContext, ConnectorRateLimitError } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  createGradualConnector,
  GRADUAL_EVENTS,
  GradualApiError,
  GradualClient,
  GradualConfig,
  GradualState,
  parseFeedRow,
  parseGradualEvent,
  STATE_KEY,
  UNVERIFIED_EVENTS,
  verifyGradualWebhook,
} from '../src/index.js';

const at = '2026-09-13T12:00:00.000Z';
const ctx = (): ConnectorContext<GradualConfig> => ({
  connectionId: 'connection-1',
  ingestRunId: 'run-1',
  config: GradualConfig.parse({ baseUrl: 'https://community.example.com', forum: false }),
  credentials: { clientId: 'client', clientSecret: 'secret', webhookSecret: 'hook-secret' },
  now: () => at,
});
const response = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers });
const feed = (results: unknown[], nextCursor?: string, hasMore = false) => ({
  results,
  size: results.length,
  hasMore,
  serverTimestamp: at,
  ...(nextCursor ? { nextCursor } : {}),
});
const row = {
  id: 'u1',
  userId: 'u1',
  userEmail: 'ada@example.com',
  displayName: 'Ada',
  removed: false,
  updatedAt: at,
};
function request(body: unknown, secret = 'hook-secret', timestamp = String(Date.parse(at) / 1000)) {
  const rawBody = JSON.stringify(body);
  const signature = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return {
    method: 'POST',
    url: 'https://ocmgr.example.com/webhooks/gradual/c1',
    rawBody,
    headers: { 'Gradual-Signature': `t=${timestamp},v0=${signature}` },
  };
}

describe('Gradual webhook contracts', () => {
  it.each(Object.entries(GRADUAL_EVENTS))(
    'maps documented %s and strips bodies/answers',
    (_vendor, contract) => {
      const [kind, dateField, resourceField] = contract;
      const payload = {
        ...row,
        type: _vendor,
        [dateField]: at,
        ...(resourceField ? { [resourceField]: 'resource-1' } : {}),
        forumPostBody: 'private message',
        onboardingQuestions: { secret: 'answer' },
        eventQuestions: 'diet',
        redemptionAddress: 'address',
      };
      const parsed = parseGradualEvent(ctx(), payload);
      expect(parsed.activities[0]?.type).toBe(`gradual.${kind}`);
      expect(parsed.activities[0]?.occurredAt).toBe(at);
      expect(JSON.stringify(parsed)).not.toMatch(/private message|diet|address|answer/);
    },
  );
  it.each(UNVERIFIED_EVENTS)(
    'gates the unverified %s wire contract until explicitly mapped',
    (kind) => {
      const context = ctx();
      const payload = { ...row, type: `validated-${kind}`, occurredAt: at, resourceId: 'post-1' };
      expect(() => parseGradualEvent(context, payload)).toThrow('Unsupported');
      context.config.webhookEventMappings = [
        {
          vendorType: payload.type,
          activity: kind,
          timestampField: 'occurredAt',
          resourceField: 'resourceId',
        },
      ];
      expect(parseGradualEvent(context, payload).activities[0]?.type).toBe(`gradual.${kind}`);
    },
  );
  it('has 26 distinct baseline semantics, with 6 visibly unverified', () => {
    expect(
      new Set([...Object.values(GRADUAL_EVENTS).map((entry) => entry[0]), ...UNVERIFIED_EVENTS])
        .size,
    ).toBe(26);
  });
  it('accepts documented timestamp aliases, and refuses inconsistent duplicate time fields', () => {
    expect(
      parseGradualEvent(ctx(), { ...row, type: 'userCompletesOnboarding', dateOfCompletion: at })
        .activities[0]?.type,
    ).toBe('gradual.user_onboarded');
    expect(
      parseGradualEvent(ctx(), { ...row, type: 'userProfileUpdate', dateOfUpdate: at })
        .activities[0]?.type,
    ).toBe('gradual.user_profile_updated');
    expect(() =>
      parseGradualEvent(ctx(), {
        ...row,
        type: 'userProfileUpdate',
        dateOfUpdate: at,
        dateOfProfileUpdate: '2026-09-12T00:00:00Z',
      }),
    ).toThrow('conflicting');
  });
  it('uses the original occurrence for retries and distinguishes reversal events', () => {
    const context = ctx();
    const registered = {
      ...row,
      type: 'userRegistersForEvent',
      dateOfRegistration: at,
      eventUrl: 'https://community.example.com/home/events/1',
    };
    const first = parseGradualEvent(context, registered);
    expect(
      parseGradualEvent(
        { ...context, ingestRunId: 'another', now: () => '2026-09-14T00:00:00Z' },
        registered,
      ).activities[0]?.externalId,
    ).toBe(first.activities[0]?.externalId);
    expect(
      parseGradualEvent(context, {
        ...registered,
        type: 'userCancelsEventRegistration',
        dateOfCancellation: at,
      }).activities[0]?.externalId,
    ).not.toBe(first.activities[0]?.externalId);
    const poll = parseFeedRow(context, 'event-attendees', {
      ...row,
      eventUrl: registered.eventUrl,
      registeredAt: at,
    });
    expect(poll?.activities[0]?.externalId).toBe(first.activities[0]?.externalId);
  });
  it('scopes accounts to their community, never marks visible email verified', () => {
    const payload = {
      ...row,
      type: 'newUserIsCreated',
      dateOfSignUp: at,
      approvalStatus: 'approved',
      externalId: '123',
    };
    const context = ctx();
    const first = parseGradualEvent(context, payload);
    const second = parseGradualEvent(
      { ...context, config: GradualConfig.parse({ baseUrl: 'https://other.example.com' }) },
      payload,
    );
    expect(first.fragments[0]?.externalId).not.toBe(second.fragments[0]?.externalId);
    expect(first.fragments.find((f) => f.field === 'email')?.verified).toBe(false);
    expect(first.fragments.some((f) => f.field === 'xref')).toBe(false);
  });
  it('verifies timestamp and raw body, supports rotation and authenticated durable replay', async () => {
    const context = ctx();
    const connector = createGradualConnector();
    const body = { ...row, type: 'newUserIsCreated', dateOfSignUp: at };
    const req = request(body);
    expect(() => verifyGradualWebhook(context, req)).not.toThrow();
    req.headers['Gradual-Signature'] += `,v0=${'a'.repeat(64)}`;
    expect(() => verifyGradualWebhook(context, req)).not.toThrow();
    expect(() => verifyGradualWebhook(context, { ...req, rawBody: `${req.rawBody} ` })).toThrow(
      'signature',
    );
    expect(() => verifyGradualWebhook(context, request(body, 'wrong'))).toThrow('signature');
    expect(() =>
      verifyGradualWebhook(
        context,
        request(body, 'hook-secret', String(Date.parse(at) / 1000 - 301)),
      ),
    ).toThrow('Expired');
    expect(() =>
      verifyGradualWebhook(
        context,
        request(body, 'hook-secret', String(Date.parse(at) / 1000 + 301)),
      ),
    ).toThrow('Expired');
    expect(() =>
      verifyGradualWebhook(context, {
        ...req,
        headers: { 'Gradual-Signature': `${req.headers['Gradual-Signature']},t=1` },
      }),
    ).toThrow('timestamp');
    expect(() => verifyGradualWebhook(context, { ...req, method: 'GET' })).toThrow('POST');
    await expect(
      connector.handleWebhook?.(
        { ...context, webhookVerified: true, now: () => '2026-10-01T00:00:00Z' },
        req,
      ),
    ).resolves.toMatchObject({ activities: [{ type: 'gradual.user_signed_up' }] });
  });
  it('refuses missing actors, resource fields and timestamps rather than inventing now', () => {
    expect(() => parseGradualEvent(ctx(), { type: 'newUserIsCreated', userId: 'u1' })).toThrow(
      'missing',
    );
    expect(() =>
      parseGradualEvent(ctx(), {
        type: 'userRegistersForEvent',
        userId: 'u1',
        dateOfRegistration: at,
      }),
    ).toThrow('missing');
    // `time()` treats malformed dates as missing so polling can skip the row.
    // A webhook delivery is refused because it has no occurrence time.
    expect(() =>
      parseGradualEvent(ctx(), {
        type: 'newUserIsCreated',
        userId: 'u1',
        dateOfSignUp: 'yesterday',
      }),
    ).toThrow('missing');
  });
});

describe('Gradual bootstrap and durable change feeds', () => {
  it('persists opaque checkpoints past the terminal page, retaining empty-page cursors', async () => {
    const calls: string[] = [];
    const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      calls.push(String(input));
      return response(feed([], undefined));
    }) as typeof fetch;
    const connector = createGradualConnector({ fetch: fetcher, sleep: async () => {} });
    let context = ctx();
    context.pieceStore = {
      [STATE_KEY]: {
        community: context.config.baseUrl,
        feeds: { users: { cursor: 'opaque?+&=', serverTimestamp: at } },
      },
      unrelated: 'keep',
    };
    let cursor = null;
    for (let i = 0; i < 4; i++) {
      const result = await connector.backfill(context, cursor);
      assertTransientPrivacy(result);
      context = { ...context, pieceStore: result.pieceStore ?? {} };
      cursor = result.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(context.pieceStore?.unrelated).toBe('keep');
    await connector.backfill(context, null);
    expect(new URL(calls[0] ?? '').searchParams.get('cursor')).toBe('opaque?+&=');
    expect(new URL(calls[4] ?? '').searchParams.get('cursor')).toBe('opaque?+&=');
  });
  it('resumes a nonempty feed and keeps late row updates, without retaining raw payloads', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response(feed([{ ...row, signUpAt: at }], 'opaque-1', true)))
      .mockResolvedValueOnce(
        response(
          feed(
            [{ ...row, displayName: 'Ada Updated', forumPostBody: 'private' }],
            'opaque-2',
            false,
          ),
        ),
      );
    const connector = createGradualConnector({ fetch: fetcher, sleep: async () => {} });
    const context = ctx();
    const first = await connector.backfill(context, null);
    assertTransientPrivacy(first);
    expect(first.nextCursor).toEqual({ feed: 'users', cursor: 'opaque-1' });
    const second = await connector.backfill(
      { ...context, pieceStore: first.pieceStore ?? {} },
      first.nextCursor,
    );
    assertTransientPrivacy(second);
    expect(second.fragments.some((f) => f.value === 'Ada Updated')).toBe(true);
    expect(second.nextCursor).toEqual({ feed: 'event-attendees' });
    expect(JSON.stringify(second.pieceStore)).not.toContain('Ada');
    expect(JSON.stringify(second)).not.toContain('private');
  });
  it('rejects a non-advancing feed cursor before committing any rows', async () => {
    const connector = createGradualConnector({
      fetch: async () => response(feed([row], 'same', true)),
    });
    await expect(connector.backfill(ctx(), { feed: 'users', cursor: 'same' })).rejects.toThrow(
      'non-advancing',
    );
  });
  it('reboots unsupported vendor cursors from the safely drained cycle lower bound', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response({ message: 'invalid cursor: unsupported version' }, 400))
      .mockResolvedValueOnce(response(feed([], undefined)));
    const connector = createGradualConnector({ fetch: fetcher, sleep: async () => {} });
    const context = ctx();
    context.pieceStore = {
      [STATE_KEY]: {
        community: context.config.baseUrl,
        feeds: {
          users: {
            cursor: 'expired',
            serverTimestamp: at,
            recoveryStartTime: '2026-09-13T11:58:00.000Z',
          },
        },
      },
    };
    await connector.backfill(context, null);
    const query = new URL(String(fetcher.mock.calls[1]?.[0])).searchParams;
    expect(query.has('cursor')).toBe(false);
    expect(query.get('startTime')).toBe('2026-09-13T11:58:00.000Z');
  });
  it.each([undefined, '2020-01-01T00:00:00.000Z'])(
    'does not skip old unconsumed history when a bootstrap cursor expires (start=%s)',
    async (startTime) => {
      const oldRow = {
        ...row,
        updatedAt: '2020-01-02T00:00:00.000Z',
        signUpAt: '2020-01-01T00:00:00.000Z',
      };
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(response(feed([oldRow], 'expired-bootstrap', true)))
        .mockResolvedValueOnce(response({ message: 'invalid cursor: unsupported version' }, 400))
        .mockResolvedValueOnce(response(feed([oldRow], 'recovered-bootstrap', true)))
        .mockResolvedValueOnce(response(feed([])));
      const connector = createGradualConnector({ fetch: fetcher, sleep: async () => {} });
      const context = ctx();
      if (startTime) context.config.startTime = startTime;
      const first = await connector.backfill(context, null);
      assertTransientPrivacy(first);
      const resumed = await connector.backfill(
        { ...context, pieceStore: first.pieceStore ?? {} },
        first.nextCursor,
      );
      assertTransientPrivacy(resumed);
      const recoveryQuery = new URL(String(fetcher.mock.calls[2]?.[0])).searchParams;
      expect(recoveryQuery.has('cursor')).toBe(false);
      expect(recoveryQuery.get('startTime')).toBe(startTime ?? null);
      expect(resumed.activities[0]?.externalId).toBe(first.activities[0]?.externalId);
      const during = GradualState.parse(resumed.pieceStore?.[STATE_KEY]).feeds.users;
      expect(during?.recoveryStartTime).toBe(startTime);
      const drained = await connector.backfill(
        { ...context, pieceStore: resumed.pieceStore ?? {} },
        resumed.nextCursor,
      );
      assertTransientPrivacy(drained);
      const after = GradualState.parse(drained.pieceStore?.[STATE_KEY]).feeds.users;
      expect(after?.recoveryStartTime).toBe('2026-09-13T11:58:00.000Z');
    },
  );
  it('safely reboots legacy checkpoints and discards an invalid cursor on empty recovery', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response({ message: 'invalid cursor' }, 400))
      .mockResolvedValueOnce(response(feed([])));
    const connector = createGradualConnector({ fetch: fetcher, sleep: async () => {} });
    const context = ctx();
    context.pieceStore = {
      [STATE_KEY]: {
        community: context.config.baseUrl,
        feeds: { users: { cursor: 'invalid', serverTimestamp: at } },
      },
    };
    const result = await connector.backfill(context, null);
    assertTransientPrivacy(result);
    expect(new URL(String(fetcher.mock.calls[1]?.[0])).searchParams.has('startTime')).toBe(false);
    const checkpoint = GradualState.parse(result.pieceStore?.[STATE_KEY]).feeds.users;
    expect(checkpoint?.cursor).toBeUndefined();
  });
  it('does not pretend tombstones prove cancellation, or last login proves first login', async () => {
    const connector = createGradualConnector({
      fetch: async () =>
        response(
          feed(
            [
              { id: 'gone', removed: true, updatedAt: at, removedAt: at },
              { ...row, lastLoginAt: at },
            ],
            'next',
          ),
        ),
    });
    const result = await connector.backfill(ctx(), null);
    assertTransientPrivacy(result);
    expect(result.stats.tombstones).toBe(1);
    expect(result.activities).toEqual([]);
    expect(result.warnings?.join(' ')).toContain('tombstones');
  });
  it('keeps enrollment completion, cancellation and certificate revocation distinct', () => {
    const enrolled = parseFeedRow(ctx(), 'course-enrollments', {
      ...row,
      courseId: 'course',
      enrolledAt: at,
      completedAt: at,
      terminatedAt: at,
      activeStatus: 'RESET',
    });
    expect(enrolled?.activities.map((a) => a.type)).toEqual([
      'gradual.course_enrolled',
      'gradual.course_completed',
      'gradual.course_enrollment_terminated',
    ]);
    const cert = parseFeedRow(ctx(), 'course-certificates', {
      ...row,
      certificateId: 'cert',
      issuedAt: at,
      revokedAt: at,
      certificateStatus: 'Revoked',
      revocationReason: 'private',
    });
    expect(cert?.activities.map((a) => a.type)).toEqual([
      'gradual.certificate_issued',
      'gradual.certificate_revoked',
    ]);
    expect(JSON.stringify(cert)).not.toContain('private');
  });
  it('uses API canonical event URL for poll/webhook dedupe and does not equate registration with attendance', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        response(
          feed(
            [{ ...row, eventId: 'e1', registeredAt: at, checkedInAt: at, joinedAt: '' }],
            'next',
          ),
        ),
      )
      .mockResolvedValueOnce(
        response({ eventUrl: 'https://community.example.com/home/events/launch' }),
      );
    const connector = createGradualConnector({ fetch: fetcher, sleep: async () => {} });
    const result = await connector.backfill(ctx(), { feed: 'event-attendees' });
    assertTransientPrivacy(result);
    expect(result.activities.map((a) => a.type)).toEqual([
      'gradual.event_registered',
      'gradual.event_checked_in',
    ]);
    const hook = parseGradualEvent(ctx(), {
      ...row,
      type: 'userRegistersForEvent',
      dateOfRegistration: at,
      eventUrl: 'https://community.example.com/home/events/launch',
    });
    expect(result.activities[0]?.externalId).toBe(hook.activities[0]?.externalId);
  });
});

describe('Gradual transport', () => {
  it('uses static credentials, refuses redirects and has an abort deadline', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => response({}));
    await new GradualClient(ctx(), { fetch: fetcher }).get('spaces');
    const init = fetcher.mock.calls[0]?.[1] as RequestInit;
    expect(init.headers).toMatchObject({ authorization: 'Bearer secret', 'x-client-id': 'client' });
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
  it('defers vendor 429 without sleeping or losing a checkpoint', async () => {
    const sleep = vi.fn();
    const context = { ...ctx(), deferRateLimits: true };
    const client = new GradualClient(context, {
      fetch: async () => response({ secret: 'do-not-print' }, 429, { 'retry-after': '17' }),
      sleep,
    });
    await expect(client.get('spaces')).rejects.toMatchObject({ retryAfterSeconds: 17 });
    expect(sleep).not.toHaveBeenCalled();
  });
  it('persists a successful exhausted daily quota and defers the next process', async () => {
    const now = Date.parse(at);
    const reset = now + 3600_000;
    const connector = createGradualConnector({
      now: () => now,
      fetch: async () =>
        response(feed([], undefined), 200, {
          'x-ratelimit-daily-remaining': '0',
          'x-ratelimit-daily-reset': String(reset / 1000),
        }),
    });
    const result = await connector.backfill(ctx(), null);
    assertTransientPrivacy(result);
    expect(result.pieceStore?.['gradual:nextRequestAt']).toBe(reset);
    await expect(
      connector.backfill({ ...ctx(), pieceStore: result.pieceStore ?? {} }, result.nextCursor),
    ).rejects.toBeInstanceOf(ConnectorRateLimitError);
  });
  it('sanitizes unauthorized responses and rejects a changed tenant checkpoint', async () => {
    const client = new GradualClient(ctx(), {
      fetch: async () => response({ message: 'secret credential' }, 401),
    });
    await expect(client.get('spaces')).rejects.toThrow('HTTP 401');
    const context = ctx();
    context.pieceStore = { [STATE_KEY]: { community: 'https://elsewhere.example.com', feeds: {} } };
    await expect(createGradualConnector().backfill(context, null)).rejects.toThrow(
      'community changed',
    );
  });
  it('keeps polling and keys accounts as before when baseUrl is respelled with www.', async () => {
    // The engine accepts this update as the same community.
    const first = ctx();
    const respelled: ConnectorContext<GradualConfig> = {
      ...ctx(),
      config: GradualConfig.parse({ baseUrl: 'https://www.community.example.com' }),
      pieceStore: { [STATE_KEY]: { community: first.config.baseUrl, feeds: {} } },
    };
    const connector = createGradualConnector({ fetch: async () => response(feed([row])) });
    const before = await connector.backfill(first, null);
    const after = await connector.backfill(respelled, null);
    expect(after.fragments.map((f) => f.externalId)).toEqual(
      before.fragments.map((f) => f.externalId),
    );
    expect(after.fragments[0]?.externalId).toBe('community.example.com:u1');
    expect(after.activities.map((a) => a.externalId)).toEqual(
      before.activities.map((a) => a.externalId),
    );
    const payload = {
      ...row,
      type: 'userJoinedClub',
      dateOfClubMembershipChange: at,
      clubName: 'c',
    };
    const hooked = await connector.handleWebhook?.(respelled, request(payload));
    expect(hooked?.fragments[0]?.externalId).toBe('community.example.com:u1');
  });
  it('pins a webhook-first community and preserves existing feed checkpoints', async () => {
    const connector = createGradualConnector();
    const payload = {
      ...row,
      type: 'userJoinedClub',
      dateOfClubMembershipChange: at,
      clubName: 'c',
    };
    const first = await connector.handleWebhook?.(ctx(), request(payload));
    expect(first?.pieceStore?.[STATE_KEY]).toEqual({ community: ctx().config.baseUrl, feeds: {} });
    const stored = {
      ...first?.pieceStore,
      [STATE_KEY]: {
        community: ctx().config.baseUrl,
        feeds: { users: { cursor: 'keep-this-cursor', serverTimestamp: at } },
      },
      'gradual:nextRequestAt': at,
    };
    const next = await connector.handleWebhook?.(
      {
        ...ctx(),
        config: GradualConfig.parse({ baseUrl: 'https://www.community.example.com' }),
        pieceStore: stored,
      },
      request(payload),
    );
    expect(next?.pieceStore).toEqual(stored);
    expect(next?.fragments.map((f) => f.externalId)).toEqual(
      first?.fragments.map((f) => f.externalId),
    );
    expect(next?.activities.map((a) => a.externalId)).toEqual(
      first?.activities.map((a) => a.externalId),
    );
  });
});

describe('Gradual review regressions', () => {
  it('bounds successful/error response JSON and sanitizes network failures', async () => {
    const leaking = new GradualClient(ctx(), {
      fetch: async () => {
        throw new Error('secret credential echoed');
      },
    });
    await expect(leaking.get('spaces')).rejects.toThrow('Gradual request failed');
    for (const response of [
      new Response('private secret not JSON'),
      new Response('x'.repeat(4 * 1024 * 1024 + 1)),
    ]) {
      const api = new GradualClient(ctx(), { fetch: async () => response });
      await expect(api.get('spaces')).rejects.toThrow('invalid or oversized JSON');
    }
  });
  it('caps overflowing quota and retry headers instead of persisting invalid scheduler dates', async () => {
    const context = { ...ctx(), deferRateLimits: true };
    const now = Date.parse(at);
    const api = new GradualClient(context, {
      now: () => now,
      fetch: async () =>
        response({}, 429, {
          'retry-after': '99999999999999999999',
          'x-ratelimit-daily-remaining': '0',
          'x-ratelimit-daily-reset': 'Infinity',
        }),
    });
    await expect(api.get('spaces')).rejects.toMatchObject({ retryAfterSeconds: 86400 });
    const quota = new GradualClient(context, {
      now: () => now,
      fetch: async () =>
        response({}, 200, {
          'x-ratelimit-daily-remaining': '0',
          'x-ratelimit-daily-reset': '99999999999999999999',
        }),
    });
    await quota.get('spaces');
    expect(quota.checkpoint()).toBe(now + 86400_000);
  });
  it('keeps the newest change even within a millisecond and refuses a conflicting tie', async () => {
    const old = { ...row, updatedAt: '2026-09-13T12:00:00.123456Z' };
    const newer = { ...row, displayName: 'New', updatedAt: '2026-09-13T12:00:00.123457Z' };
    const run = (rows: unknown[]) =>
      createGradualConnector({ fetch: async () => response(feed(rows)) }).backfill(ctx(), null);
    for (const rows of [
      [old, newer],
      [newer, old],
    ]) {
      const result = await run(rows);
      expect(result.fragments.filter((f) => f.field === 'name').map((f) => f.value)).toEqual([
        'New',
      ]);
    }
    await expect(run([old, { ...old, displayName: 'Other' }])).rejects.toThrow(
      'conflicting versions',
    );
  });
  it('rejects duplicate or oversized feed pages before advancing a checkpoint', async () => {
    for (const rows of [
      [row, row],
      [row, { ...row, id: 'u2' }],
    ]) {
      const context = { ...ctx(), config: { ...ctx().config, pageSize: 1 } };
      const connector = createGradualConnector({ fetch: async () => response(feed(rows, 'next')) });
      await expect(connector.backfill(context, null)).rejects.toThrow('inconsistent');
    }
  });
  it('sanitizes malformed webhook JSON after valid authentication', async () => {
    const rawBody = 'private secret not JSON';
    const timestamp = String(Date.parse(at) / 1000);
    const signature = createHmac('sha256', 'hook-secret')
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');
    await expect(
      createGradualConnector().handleWebhook?.(ctx(), {
        ...request({}),
        rawBody,
        headers: { 'Gradual-Signature': `t=${timestamp},v0=${signature}` },
      }),
    ).rejects.toThrow('Gradual webhook contains invalid JSON');
  });
});

describe('Gradual documented identifier aliases', () => {
  it('skips member envelope/actor mismatches without combining two people', async () => {
    // Throwing on an ambiguous actor would strand this and subsequent feeds.
    const connector = createGradualConnector({
      fetch: async () => response(feed([{ ...row, userId: 'different-person' }], 'next')),
    });
    const page = await connector.backfill(ctx(), null);
    assertTransientPrivacy(page);
    expect(page.fragments).toEqual([]);
    expect(page.activities).toEqual([]);
    expect(page.stats.skipped).toBe(1);
    expect((page.warnings ?? []).join(' ')).toContain('conflicting immutable');
  });
  it('skips attendee envelope aliases but still refuses event-detail mismatches', async () => {
    const attendee = { ...row, id: 'a1', attendeeId: 'a2', eventId: 'e1', registeredAt: at };
    const badAlias = createGradualConnector({
      fetch: async () => response(feed([attendee], 'next')),
    });
    const skipped = await badAlias.backfill(ctx(), { feed: 'event-attendees' });
    assertTransientPrivacy(skipped);
    expect(skipped.activities).toEqual([]);
    expect(skipped.stats.skipped).toBe(1);
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response(feed([{ ...attendee, attendeeId: 'a1' }], 'next')))
      .mockResolvedValueOnce(
        response({ eventId: 'e2', eventUrl: 'https://community.example.com/event' }),
      );
    const badEvent = createGradualConnector({ fetch: fetcher, sleep: async () => {} });
    await expect(badEvent.backfill(ctx(), { feed: 'event-attendees' })).rejects.toThrow(
      'different event',
    );
  });
});

/**
 * One unusable row must cost that row, not the feed it arrived on and the three
 * feeds behind it. `backfill.ts` wraps a connector throw as a `ConnectorError`
 * that `backfill-jobs.ts` does not retry, so the cursor never advances and the
 * same page replays forever.
 */
describe('Gradual stranded rows are skipped and counted, never fatal', () => {
  it('ingests the rest of a page when one row has a malformed timestamp', async () => {
    const bad = { ...row, id: 'u2', userId: 'u2', updatedAt: 'yesterday' };
    const connector = createGradualConnector({
      fetch: async () => response(feed([row, bad], 'c1')),
    });
    const page = await connector.backfill(ctx(), null);
    assertTransientPrivacy(page);
    expect(page.stats.rows).toBe(2);
    expect(page.stats.skipped).toBe(1);
    expect((page.warnings ?? []).join(' ')).toContain('missing its envelope');
    expect(page.fragments.some((f) => f.externalId.endsWith(':u1'))).toBe(true);
    expect(page.nextCursor).toMatchObject({ feed: 'event-attendees' });
  });

  it('drops two id-less rows on one page as it drops one', async () => {
    const connector = createGradualConnector({
      fetch: async () =>
        response(
          feed(
            [
              { ...row, id: undefined },
              { ...row, id: undefined, userId: 'u2' },
              { ...row, id: 'u3', userId: 'u3' },
            ],
            'c1',
          ),
        ),
    });
    const page = await connector.backfill(ctx(), null);
    assertTransientPrivacy(page);
    expect(page.stats.skipped).toBe(2);
    expect(page.fragments.some((f) => f.externalId.endsWith(':u3'))).toBe(true);
    expect(page.nextCursor).toMatchObject({ feed: 'event-attendees' });
  });

  it('ingests the rest of an attendees page when one row is anonymised', async () => {
    // An anonymised-but-live attendee can lack a `userId`.
    const good = { ...row, id: 'a1', attendeeId: 'a1', eventId: 'e1', registeredAt: at };
    const anon = { ...good, id: 'a2', attendeeId: 'a2', userId: undefined };
    const connector = createGradualConnector({
      fetch: async (input: Parameters<typeof fetch>[0]) =>
        String(input).includes('/events/')
          ? response({ eventId: 'e1', eventUrl: 'https://community.example.com/e1' })
          : response(feed([good, anon], 'c1')),
      sleep: async () => {},
    });
    const page = await connector.backfill(ctx(), { feed: 'event-attendees' });
    assertTransientPrivacy(page);
    expect(page.stats.skipped).toBe(1);
    expect(page.activities.map((a) => a.type)).toEqual(['gradual.event_registered']);
    expect(page.nextCursor).toMatchObject({ feed: 'course-enrollments' });
  });

  it('skips the attendees of an event with no canonical URL, once', async () => {
    const attendee = (id: string) => ({
      ...row,
      id,
      attendeeId: id,
      eventId: 'e1',
      registeredAt: at,
    });
    const calls: string[] = [];
    const connector = createGradualConnector({
      fetch: async (input: Parameters<typeof fetch>[0]) => {
        calls.push(String(input));
        return String(input).includes('/events/')
          ? response({ eventId: 'e1' })
          : response(feed([attendee('a1'), attendee('a2')], 'c1'));
      },
      sleep: async () => {},
    });
    const page = await connector.backfill(ctx(), { feed: 'event-attendees' });
    assertTransientPrivacy(page);
    expect(page.stats.skipped).toBe(2);
    expect((page.warnings ?? []).join(' ')).toContain('canonical eventUrl');
    // Remembered, so the second attendee does not re-fetch the same bad event.
    expect(calls.filter((call) => call.includes('/events/'))).toHaveLength(1);
  });

  it('skips the attendees of an event Gradual no longer serves, and retries a 5xx', async () => {
    const attendee = (id: string) => ({
      ...row,
      id,
      attendeeId: id,
      eventId: 'e1',
      registeredAt: at,
    });
    const make = (status: number, calls: string[]) =>
      createGradualConnector({
        fetch: async (input: Parameters<typeof fetch>[0]) => {
          calls.push(String(input));
          return String(input).includes('/events/')
            ? response({ message: 'not found' }, status)
            : response(feed([attendee('a1'), attendee('a2')], 'c1'));
        },
        sleep: async () => {},
      });
    const calls: string[] = [];
    const page = await make(404, calls).backfill(ctx(), { feed: 'event-attendees' });
    assertTransientPrivacy(page);
    expect(page.stats.skipped).toBe(2);
    expect(calls.filter((call) => call.includes('/events/'))).toHaveLength(1);
    expect(page.nextCursor).toMatchObject({ feed: 'course-enrollments' });
    await expect(make(500, []).backfill(ctx(), { feed: 'event-attendees' })).rejects.toBeInstanceOf(
      GradualApiError,
    );
  });

  it('resumes from the saved checkpoint with no gap and no duplicate', async () => {
    const pages = [
      feed([row, { ...row, id: 'u2', userId: 'u2', updatedAt: 'yesterday' }], 'c1', true),
      feed([{ ...row, id: 'u3', userId: 'u3' }], 'c2'),
    ];
    const cursors: (string | null)[] = [];
    let call = 0;
    const connector = createGradualConnector({
      fetch: async (input: Parameters<typeof fetch>[0]) => {
        cursors.push(new URL(String(input)).searchParams.get('cursor'));
        return response(pages[call++] ?? feed([]));
      },
      sleep: async () => {},
    });
    const context = ctx();
    const first = await connector.backfill(context, null);
    assertTransientPrivacy(first);
    const second = await connector.backfill(
      { ...context, pieceStore: first.pieceStore ?? {} },
      first.nextCursor,
    );
    assertTransientPrivacy(second);
    // Skipping the bad row must neither rewind the cursor nor skip past `u3`.
    expect(cursors).toEqual([null, 'c1']);
    const ingested = [...first.fragments, ...second.fragments].map((f) => f.externalId);
    expect(new Set(ingested).size).toBe(2);
    expect(ingested.some((id) => id.endsWith(':u3'))).toBe(true);
  });
});

/**
 * `prepareConnectionWebhook` gates the webhook-URL endpoint on
 * the pair `verifyWebhook && webhookSecretKey` (`packages/engine/src/hookdeck.ts`).
 * Declaring the first without the second is a connector whose setup instructions
 * tell an operator to set a destination URL and whose product then answers
 * `status: 'unsupported'` when they ask for one.
 */
describe('Gradual declares the webhook secret it verifies against', () => {
  it('pairs verifyWebhook with webhookSecretKey', () => {
    const connector = createGradualConnector();
    expect(connector.verifyWebhook).toBeTypeOf('function');
    expect(connector.webhookSecretKey).toBe('webhookSecret');
  });
});

describe('Gradual: dedupe keys, degradation and the webhook anchor', () => {
  const eventRow = (eventUrl: string) => ({
    id: 'a1',
    userId: 'u1',
    attendeeId: 'a1',
    eventId: 'e1',
    eventUrl,
    registeredAt: at,
    updatedAt: at,
    removed: false,
  });

  /**
   * The `events/{id}` round-trip in `backfill` exists only to obtain this URL so
   * poll and webhook agree on one `externalId`. Hashing the raw string would
   * make a trailing slash or a campaign tail produce different keys.
   */
  it('keys an event activity on the canonical URL, not the spelling', () => {
    const key = (url: string) =>
      parseFeedRow(ctx(), 'event-attendees', eventRow(url))?.activities.find(
        (a) => a.type === 'gradual.event_registered',
      )?.externalId;
    const canonical = key('https://community.example.com/events/e1');
    expect(canonical).toBeTypeOf('string');
    expect(key('https://community.example.com/events/e1/')).toBe(canonical);
    expect(key('https://community.example.com/events/e1?utm_source=newsletter')).toBe(canonical);
    expect(key('HTTPS://Community.Example.com/events/e1')).toBe(canonical);
    expect(key('https://community.example.com/events/e2')).not.toBe(canonical);
  });

  it('keeps event selectors distinct and ignores campaign tags for query-based events', () => {
    const key = (q: string) =>
      parseFeedRow(ctx(), 'event-attendees', eventRow(`https://community.example.com/events?${q}`))
        ?.activities[0]?.externalId;
    expect(key('eventId=A')).not.toBe(key('eventId=B'));
    expect(key('id=A')).toBe(key('utm_source=email&id=A'));
    expect(key('eventId=A')).toBe(key('eventId=A&utm_campaign=spring'));
    expect(key('eventId=A')).not.toBe(key('eventId=a'));
  });
  it('uses the enrollment name in both streams and respects an explicit display name', () => {
    const common = {
      userId: 'u1',
      courseId: 'c1',
      enrolleeDisplayName: ' June Hall ',
      enrolleeEmail: 'june@example.test',
    };
    const poll = parseFeedRow(ctx(), 'course-enrollments', {
      ...common,
      id: 'e1',
      updatedAt: at,
      enrolledAt: at,
    });
    const hook = { ...common, type: 'userEnrollsInCourse', dateOfEnrollment: at };
    expect(parseGradualEvent(ctx(), hook).fragments).toEqual(poll?.fragments);
    expect(parseGradualEvent(ctx(), { ...hook, displayName: 'June' }).fragments).toContainEqual(
      expect.objectContaining({ field: 'name', value: 'June' }),
    );
  });

  /** An opaque resource id is not a URL and is hashed exactly as it arrives. */
  it('leaves an opaque resource id alone', () => {
    const keys = ['course-1', 'course-1/'].map(
      (courseId) =>
        parseFeedRow(ctx(), 'course-enrollments', {
          id: 'c1',
          userId: 'u1',
          courseId,
          enrolledAt: at,
          updatedAt: at,
          removed: false,
        })?.activities[0]?.externalId,
    );
    expect(keys[0]).not.toBe(keys[1]);
  });

  /**
   * A final page may omit its next cursor. The `resume` fallback preserves
   * the checkpoint so the next cycle can continue from it.
   */
  it.each([undefined, null])('accepts a final page with nextCursor=%s', async (nextCursor) => {
    const connector = createGradualConnector({
      fetch: vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.pathname.endsWith('/token'))
          return response({ access_token: 't', expires_in: 900 });
        return response({ ...feed([row]), nextCursor });
      }) as unknown as typeof fetch,
    });
    const page = await connector.backfill(ctx(), { feed: 'users' });
    assertTransientPrivacy(page);
    expect(page.activities.length + page.fragments.length).toBeGreaterThan(0);
    expect(page.nextCursor).not.toBeNull();
    expect(page.nextCursor).not.toMatchObject({ feed: 'users' });
  });

  /**
   * `profile()` returns nothing when a payload carries none of its keys.
   * Without an anchor, a valid signed delivery would reference an identity
   * nothing creates, so both polling and webhooks must establish the account.
   */
  it('anchors a webhook that names only an actor id', () => {
    const parsed = parseGradualEvent(ctx(), {
      type: 'userJoinedClub',
      id: 'w1',
      userId: 'u9',
      clubName: 'Rustaceans',
      dateOfClubMembershipChange: at,
    });
    expect(parsed.activities).toHaveLength(1);
    const anchor = parsed.fragments.find(
      (f) => f.externalId === parsed.activities[0]?.identityExternalId,
    );
    expect(anchor).toMatchObject({ field: 'handle', value: 'u9', verified: false });
  });

  it('reads attendeeEmail on a webhook as the actor address', () => {
    const parsed = parseGradualEvent(ctx(), {
      type: 'userRegistersForEvent',
      id: 'w2',
      userId: 'u9',
      attendeeEmail: 'ada@example.com',
      eventUrl: 'https://community.example.com/events/e1',
      dateOfRegistration: at,
    });
    expect(parsed.fragments.filter((f) => f.field === 'email').map((f) => f.value)).toEqual([
      'ada@example.com',
    ]);
  });

  it('keeps the original signup key and join spelling for dates without seconds', () => {
    const signup = (signUpAt?: string) =>
      parseFeedRow(ctx(), 'users', { ...row, id: '701', userId: '701', signUpAt });
    const parsed = signup('2026-02-20T09:10Z');
    // The key returned by the pre-precision reader for this user and minute.
    const externalId = '143fe1e7ed0f57ff29844df4d538086ee7b8604e575a948b811708d2c42825df';
    expect(parsed?.activities).toMatchObject([
      { externalId, occurredAt: '2026-02-20T09:10:00.000Z' },
    ]);
    expect(parsed?.fragments.find((f) => f.field === 'joined_at')?.value).toBe(
      '2026-02-20T09:10:00.000Z',
    );
    expect(
      parseGradualEvent(ctx(), {
        type: 'newUserIsCreated',
        userId: '701',
        dateOfSignUp: '2026-02-20T09:10Z',
      }).activities[0]?.externalId,
    ).toBe(externalId);
    expect(signup('2026-02-20T09:10:00+0000')?.activities).toEqual([]);
    expect(signup()).toMatchObject({ activities: [], invalidTimes: 0 });
  });

  it('hashes the original signup milliseconds before trimming long fractions', () => {
    const signUpAt = '2026-02-20T09:10:11.00123000000000Z';
    const parsed = parseFeedRow(ctx(), 'users', { ...row, signUpAt });
    const legacy = new Date(signUpAt).toISOString();
    const control = parseFeedRow(ctx(), 'users', { ...row, signUpAt: legacy });
    expect(parsed?.activities[0]?.occurredAt).toBe('2026-02-20T09:10:11.00123Z');
    expect(parsed?.activities[0]?.externalId).toBe(control?.activities[0]?.externalId);
    expect(parsed?.fragments.find((f) => f.field === 'joined_at')?.value).toBe(legacy);
  });

  /** A `javascript:` LinkedIn slot is not a URL and is not stored as one. */
  it('refuses a profile URL that is not http', () => {
    const parsed = parseFeedRow(ctx(), 'users', {
      ...row,
      userLinkedIn: 'javascript:alert(1)',
      userAvatarUrl: 'https://cdn.example.com/a.png',
    });
    const fields = parsed?.fragments.map((f) => f.field) ?? [];
    expect(fields).not.toContain('url');
    expect(fields).toContain('avatar_url');
  });
});

it('honors the current change-feed start time after resuming an older cursor', async () => {
  const fetch = vi.fn(async () => response(feed([row])));
  const connector = createGradualConnector({ fetch, sleep: async () => {} });
  const context = ctx();
  context.config.startTime = '2026-10-01T00:00:00Z';
  const page = await connector.backfill(context, { feed: 'users', cursor: 'saved-page' });
  expect(page.fragments).toEqual([]);
  expect(page.activities).toEqual([]);
  expect(page.stats.skipped).toBe(1);
});
