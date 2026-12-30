import {
  type ActivityEvent,
  BackfillPage,
  type ConnectorContext,
  type IdentityFragment,
} from '@ocmgr/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { ApiClient, createDiscordConnector, DiscordConfig, DiscordCursor } from '../src/index.js';
import { fakeConfig, fakeCredentials, fakeDiscord } from './fake-discord.js';

describe('discord contract', () => {
  let fake: Awaited<ReturnType<typeof fakeDiscord>>;
  let ctx: ConnectorContext<DiscordConfig>;
  beforeAll(async () => {
    fake = await fakeDiscord();
    ctx = {
      connectionId: 'connection',
      ingestRunId: 'run',
      config: DiscordConfig.parse({ ...fakeConfig, baseUrl: fake.baseUrl }),
      credentials: fakeCredentials,
      now: () => '2026-01-01T00:00:00Z',
    };
  });
  afterAll(async () => {
    await fake?.close();
  });
  const make = () => createDiscordConnector({ sleep: async () => {} });
  it('keys joins by instant, including fractions beyond milliseconds', async () => {
    const join = async (joined_at: string) => {
      const connector = createDiscordConnector({
        fetch: async () => Response.json([{ user: { id: '7', username: 'Ada' }, joined_at }]),
      });
      return (await connector.backfill(ctx, null)).activities[0];
    };
    const first = await join('2026-01-01T01:00:00.123450+01:00');
    expect(first?.occurredAt).toBe('2026-01-01T00:00:00.12345Z');
    expect(first?.externalId).toBe((await join('2026-01-01T00:00:00.12345Z'))?.externalId);
    expect(first?.externalId).not.toBe((await join('2026-01-01T00:00:00.123451Z'))?.externalId);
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
    let cursor: DiscordCursor | null = null;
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
        const persisted = DiscordCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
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
    expect(
      ids.every((f) => f.source === 'discord' && f.verified === false && f.ingestRunId === 'run'),
    ).toBe(true);

    expect(
      events
        .filter((e) => e.type === 'message')
        .every((e) => e.payload.title === undefined && e.payload.channel_name === 'general'),
    ).toBe(true);
  });
  it('honours fractional retry and per-route reset delays without exposing error bodies', async () => {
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
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([250, 750]);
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
