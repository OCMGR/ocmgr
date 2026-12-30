import {
  type ActivityEvent,
  BackfillPage,
  type ConnectorContext,
  type IdentityFragment,
} from '@ocmgr/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { ApiClient, createMeetupConnector, MeetupConfig, MeetupCursor } from '../src/index.js';
import { fakeConfig, fakeCredentials, fakeMeetup } from './fake-meetup.js';

describe('meetup contract', () => {
  let fake: Awaited<ReturnType<typeof fakeMeetup>>;
  let ctx: ConnectorContext<MeetupConfig>;
  beforeAll(async () => {
    fake = await fakeMeetup();
    ctx = {
      connectionId: 'connection',
      ingestRunId: 'run',
      config: MeetupConfig.parse({ ...fakeConfig, baseUrl: fake.baseUrl }),
      credentials: fakeCredentials,
      now: () => '2026-01-01T00:00:00Z',
    };
  });
  afterAll(async () => {
    await fake?.close();
  });
  const make = () => createMeetupConnector({ sleep: async () => {} });
  it('emits hosts through the exact start cutoff, including equivalent offsets', async () => {
    const edges = [
      '2026-01-01T00:00:00.123455Z',
      '2026-01-01T02:00:00.123456+02:00',
      '2026-01-01T00:00:00.123457Z',
      'unknown',
    ].map((dateTime, i) => ({
      node: {
        id: String(i + 1),
        title: 'Meetup',
        eventUrl: `https://www.meetup.com/group/events/${i + 1}`,
        dateTime,
        eventHosts: [{ member: { id: '7', name: 'Ada' } }],
      },
    }));
    const connector = createMeetupConnector({
      fetch: async () =>
        Response.json({
          data: {
            groupByUrlname: {
              events: { edges, pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        }),
    });
    const page = await connector.backfill(
      {
        ...ctx,
        config: { ...ctx.config, pageSize: edges.length },
        now: () => '2026-01-01T00:00:00.123456Z',
      },
      MeetupCursor.parse({
        stream: 'events',
        scope: JSON.stringify([ctx.config.baseUrl, ctx.config.urlname]),
      }),
    );
    expect(page.activities.map((a) => a.externalId)).toEqual(['host:1:7', 'host:2:7']);
    expect(page.nextCursor?.events).toHaveLength(edges.length);
  });

  it('verifies credentials and discovers the selected population', async () => {
    expect((await make().verify(ctx)).ok).toBe(true);
    expect(await make().discover(ctx)).toBeTruthy();
    const bad = await make().verify({
      ...ctx,
      credentials: Object.fromEntries(Object.keys(fakeCredentials).map((key) => [key, 'bad'])),
    });
    expect(bad.ok).toBe(false);
    expect(bad.details.hint).toBeTruthy();
  });
  it('resumes every page in a new connector instance and omits message bodies', async () => {
    let cursor: MeetupCursor | null = null;
    const ids: IdentityFragment[] = [];
    const events: ActivityEvent[] = [];
    let pages = 0;
    do {
      const page = await make().backfill(ctx, cursor);
      expect(BackfillPage.safeParse(page).success).toBe(true);
      assertTransientPrivacy(page);
      expect(JSON.stringify(page)).not.toContain('body_html');
      ids.push(...page.fragments);
      events.push(...page.activities);
      if (page.nextCursor) {
        const persisted = MeetupCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
        const replay = await make().backfill(ctx, cursor);
        assertTransientPrivacy(replay);
        expect(replay).toEqual(page);
        cursor = persisted;
      } else cursor = null;
      pages++;
      expect(pages).toBeLessThan(40);
    } while (cursor);
    expect(pages).toBeGreaterThan(3);
    expect(new Set(ids.map((f) => f.externalId))).toEqual(new Set(['7']));
    expect(new Set(events.map((e) => e.externalId)).size).toBe(events.length);
    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(events.filter((event) => event.body !== undefined).map((event) => event.body)).toEqual([
      'ok & fine',
      'ok & fine',
    ]);
    expect(
      ids.every((f) => f.source === 'meetup' && f.verified === false && f.ingestRunId === 'run'),
    ).toBe(true);
  });
  it('speaks the live gql-ext schema: bare first/after, member nodes, past events', async () => {
    // The gql-ext schema rejects `input: {first, after}` as an unknown argument;
    // `Group.events` with no status returns upcoming events only.
    fake.requests.length = 0;
    let cursor: MeetupCursor | null = null;
    do cursor = (await make().backfill(ctx, cursor)).nextCursor;
    while (cursor);
    await make().verify(ctx);
    const queries = fake.requests.map((r) => r.body.query ?? '');
    expect(queries.some((q) => q.includes('input:'))).toBe(false);
    expect(queries.some((q) => q.includes('memberId'))).toBe(false);
    expect(queries.filter((q) => q.includes('events('))).not.toHaveLength(0);
    for (const q of queries.filter((q) => q.includes('events(')))
      expect(q).toContain('filter: {status: [ACTIVE, PAST]}');
    expect(queries.find((q) => q.includes('memberships(first: $first'))).toMatch(
      /edges \{ node \{ id name/,
    );
  });
  it('honours fractional HTTP retry delays without exposing error bodies', async () => {
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ retry_after: 0.25 }), {
          status: 429,
          headers: { 'Retry-After': '0.25' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('{}', {
          headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '0.75' },
        }),
      );
    const api = new ApiClient('https://example.test', {}, { sleep, fetch: fetcher });
    await api.request('/test');
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([250]);
    const denied = new ApiClient(
      'https://example.test',
      {},
      { fetch: async () => new Response('{"message":"SECRET"}', { status: 401 }) },
    );
    await expect(denied.request('/test')).rejects.not.toThrow('SECRET');
  });
  it('ignores foreign Stack Exchange backoff, error and quota fields', async () => {
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const api = new ApiClient(
      'https://example.test',
      {},
      {
        sleep,
        fetch: async () => new Response('{"backoff":2,"error_id":123,"quota_remaining":0}'),
      },
    );
    await expect(api.request('/test')).resolves.toMatchObject({ quota_remaining: 0 });
    expect(sleep).not.toHaveBeenCalled();
  });
});
