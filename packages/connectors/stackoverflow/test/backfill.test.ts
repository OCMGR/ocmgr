import {
  type ActivityEvent,
  BackfillPage,
  type ConnectorContext,
  type IdentityFragment,
} from '@ocmgr/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { ApiClient, StackoverflowConfig, StackoverflowCursor } from '../src/index.js';
import {
  fakeConfig,
  fakeCredentials,
  fakeStackoverflow,
  pagingConnector,
} from './fake-stackoverflow.js';

describe('stackoverflow contract', () => {
  let fake: Awaited<ReturnType<typeof fakeStackoverflow>>;
  let ctx: ConnectorContext<StackoverflowConfig>;
  beforeAll(async () => {
    fake = await fakeStackoverflow();
    ctx = {
      connectionId: 'connection',
      ingestRunId: 'run',
      config: StackoverflowConfig.parse({ ...fakeConfig, baseUrl: fake.baseUrl }),
      credentials: fakeCredentials,
      now: () => '2026-01-01T00:00:00Z',
    };
  });
  afterAll(async () => {
    await fake?.close();
  });
  const make = () => pagingConnector({ sleep: async () => {} });
  it('verifies credentials and discovers the selected population', async () => {
    expect((await make().verify(ctx)).ok).toBe(true);
    expect(await make().discover(ctx)).toBeTruthy();
    const bad = await make().verify({
      ...ctx,
      credentials: Object.fromEntries(Object.keys(fakeCredentials).map((key) => [key, 'bad'])),
    });
    expect(bad.ok).toBe(false);
    expect(bad.details.hint).toBeTruthy();
    // The application key is optional, so a workspace without one must still
    // come out green — with the quota it is actually running on in `details`.
    const unkeyed = await make().verify({ ...ctx, credentials: {} });
    expect(unkeyed.ok).toBe(true);
    expect(unkeyed.details).toMatchObject({ keyed: false });
    expect(typeof unkeyed.details.quota_remaining).toBe('number');
  });
  it('resumes every page in a new connector instance and omits message bodies', async () => {
    let cursor: StackoverflowCursor | null = null;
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
        const persisted = StackoverflowCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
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
    expect(events.every((event) => event.body === 'PRIVATE MESSAGE TEXT')).toBe(true);
    // The real withbody answer response omits link; derive the stable answer URL.
    for (const answer of events.filter((event) => event.type === 'answer')) {
      expect(answer.ref).toBe(`https://stackoverflow.com/a/${answer.externalId.split(':')[1]}`);
    }
    expect(
      ids.every(
        (f) => f.source === 'stackoverflow' && f.verified === false && f.ingestRunId === 'run',
      ),
    ).toBe(true);
    expect(ids.some((f) => f.field === 'xref' && f.value === 'github:ada')).toBe(true);
    expect(ids.some((f) => f.field === 'handle')).toBe(false);
    expect(
      events
        .filter((e) => e.type === 'answer')
        .every((e) => String(e.payload.title).startsWith('Question')),
    ).toBe(true);
  });
  it.each([undefined, 'https://stackoverflow.com/questions/1/title/2#2'])(
    'uses a canonical answer fallback while preserving a supplied link: %s',
    async (link) => {
      const connector = pagingConnector({
        fetch: async (input) =>
          new Response(
            JSON.stringify({
              items: String(input).includes('/answers')
                ? [
                    {
                      answer_id: 2,
                      question_id: 1,
                      creation_date: 1700000100,
                      owner: { user_id: 7 },
                      ...(link ? { link } : {}),
                    },
                  ]
                : [],
              has_more: false,
              quota_remaining: 999,
            }),
          ),
      });
      const result = await connector.backfill(
        ctx,
        StackoverflowCursor.parse({
          scope: JSON.stringify([
            ctx.config.baseUrl,
            ctx.config.tags,
            ctx.config.fromdate,
            ctx.config.pageSize,
          ]),
          tag: 0,
          page: 1,
          stream: 'answers',
          answerPage: 1,
          questions: [{ id: 1, title: 'Question one' }],
          moreQuestions: false,
        }),
      );
      expect(result.activities[0]).toMatchObject({
        externalId: 'answer:2',
        ref: link ?? 'https://stackoverflow.com/a/2',
        payload: { question_id: 1 },
      });
    },
  );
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
  it('honours Stack Exchange backoff and refuses to continue on exhausted quota', async () => {
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const api = new ApiClient(
      'https://example.test',
      {},
      { sleep, fetch: async () => new Response('{"backoff":2,"quota_remaining":0}') },
    );
    await expect(api.request('/test')).rejects.toThrow('quota exhausted');
    expect(sleep).toHaveBeenCalledWith(2000, undefined);
  });
});
